package io.github.iamjay.commentary

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class McpTest {
   private val mcp = Mcp("test", "1", "Read this.", listOf(
      Tool("echo", "Echo", "Says it back", listOf(Tool.Parameter("text", "What", true), Tool.Parameter("more", "Also", false)), true) {
         it.text("text")!!.also { text -> if (text == "fail") throw ToolFailure("It failed.") }
      }))

   private fun send(body: String, vararg headers: Pair<String, String>, method: String = "POST"): Mcp.Reply {
      val given = headers.toMap()
      return mcp.handle(method, given::get) { body }
   }

   private fun legacy(rpc: String, params: String = "{}", vararg headers: Pair<String, String>) =
      send("""{"jsonrpc":"2.0","id":7,"method":"$rpc","params":$params}""", *headers)

   private val meta = """"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}"""

   private fun modern(rpc: String, rest: String = "", vararg headers: Pair<String, String>) =
      send("""{"jsonrpc":"2.0","id":"a","method":"$rpc","params":{$rest$meta}}""",
         "MCP-Protocol-Version" to "2026-07-28", "Mcp-Method" to rpc, *headers)

   private val Mcp.Reply.result: JsonObject get() = body!!.getAsJsonObject("result")
   private val Mcp.Reply.code: Int get() = body!!.getAsJsonObject("error").get("code").asInt
   private fun check(status: Int, code: Int, reply: Mcp.Reply) = assertEquals(status to code, reply.status to reply.code)

   @Test
   fun `an older client shakes hands, lists and calls`() {
      for (version in Mcp.LEGACY) {
         val hello = legacy("initialize", """{"protocolVersion":"$version","capabilities":{},"clientInfo":{"name":"c","version":"1"}}""")
         assertEquals(version, hello.result.text("protocolVersion"))
         assertEquals(7, hello.body!!.get("id").asInt)
      }
      assertEquals("2025-11-25", legacy("initialize", """{"protocolVersion":"2024-11-05"}""").result.text("protocolVersion"))
      assertEquals(202, send("""{"jsonrpc":"2.0","method":"notifications/initialized"}""").status)

      val version = "MCP-Protocol-Version" to "2025-11-25"
      val tool = legacy("tools/list", "{}", version).result.getAsJsonArray("tools").single().asJsonObject
      assertEquals(JsonParser.parseString("""{"type":"object","properties":{"text":{"type":"string","description":"What"},
         "more":{"type":"string","description":"Also"}},"required":["text"],"additionalProperties":false}"""), tool.get("inputSchema"))
      val said = legacy("tools/call", """{"name":"echo","arguments":{"text":"hi"}}""", version).result
      assertEquals("""[{"type":"text","text":"hi"}]""", said.get("content").toString())
      check(200, -32601, legacy("resources/list", "{}", version))
      check(400, -32022, legacy("tools/list", "{}", "MCP-Protocol-Version" to "1999-01-01"))
   }

   @Test
   fun `a current client discovers, lists and calls without a handshake`() {
      val found = modern("server/discover")
      assertEquals(200, found.status)
      assertEquals("a", found.body!!.get("id").asString)
      assertEquals("2026-07-28", found.result.getAsJsonArray("supportedVersions")[0].asString)
      for (reply in listOf(found, modern("tools/list"))) {
         assertTrue(listOf("resultType", "ttlMs", "cacheScope").all(reply.result::has))
      }
      val said = modern("tools/call", """"name":"echo","arguments":{"text":"hi"},""", "Mcp-Name" to "echo").result
      assertEquals("complete", said.text("resultType"))
      assertEquals("""[{"type":"text","text":"hi"}]""", said.get("content").toString())
      assertEquals(200, modern("tools/call", """"name":"echo","arguments":{"text":"hi"},""", "Mcp-Name" to "=?base64?ZWNobw==?=").status)
   }

   @Test
   fun `a current client's mistakes get the errors the specification names`() {
      check(404, -32601, modern("ping"))
      check(400, -32020, modern("tools/call", """"name":"echo","""))
      check(400, -32020, modern("tools/call", """"name":"echo",""", "Mcp-Name" to "other"))
      check(400, -32602, modern("tools/call", """"name":"other",""", "Mcp-Name" to "other"))
      check(400, -32020, modern("tools/list", "", "Mcp-Method" to "tools/call"))
      check(400, -32020, send("""{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{$meta}}"""))
      check(400, -32602, send("""{"jsonrpc":"2.0","id":1,"method":"tools/list"}""",
         "MCP-Protocol-Version" to "2026-07-28", "Mcp-Method" to "tools/list"))
      val future = send("""{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{${meta.replace("2026-07-28", "2030-01-01")}}}""",
         "MCP-Protocol-Version" to "2030-01-01", "Mcp-Method" to "tools/list")
      check(400, -32022, future)
      assertEquals("2030-01-01", future.body!!.getAsJsonObject("error").getAsJsonObject("data").text("requested"))
   }

   @Test
   fun `a failed tool is a result Claude can read, not a protocol error`() {
      for ((arguments, expected) in listOf("""{"text":"fail"}""" to "It failed.", "{}" to "text must be", """{"text":"x","more":3}""" to "more must be")) {
         val result = legacy("tools/call", """{"name":"echo","arguments":$arguments}""").result
         assertTrue(result.get("isError").asBoolean)
         assertTrue(expected in result.get("content").toString())
      }
   }

   @Test
   fun `web pages, streams and junk are turned away`() {
      val ping = """{"jsonrpc":"2.0","id":1,"method":"ping"}"""
      assertEquals(403, send(ping, "Origin" to "https://evil.example").status)
      assertEquals(403, send(ping, "Origin" to "null").status)
      assertEquals(200, send(ping, "Origin" to "http://localhost:3000").status)
      assertEquals(405, send("", method = "GET").status)
      assertEquals(405, send("", method = "DELETE").status)
      check(400, -32700, send("{"))
      check(400, -32600, send("[$ping]"))
      assertNull(send("""{"jsonrpc":"2.0","method":"notifications/cancelled"}""").body)
   }
}
