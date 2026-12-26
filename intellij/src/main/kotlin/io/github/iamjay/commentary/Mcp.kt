package io.github.iamjay.commentary

import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.google.gson.JsonPrimitive
import java.net.URI
import java.util.Base64

/** Something Claude Code can ask for. [run] returns the text to show Claude, or throws [ToolFailure]. */
class Tool(
   val name: String,
   val title: String,
   val description: String,
   val parameters: List<Parameter>,
   val readOnly: Boolean,
   val run: (JsonObject) -> String
) {
   class Parameter(val name: String, val description: String, val required: Boolean)
}

class ToolFailure(message: String) : Exception(message)

/**
 * The server side of MCP over Streamable HTTP, for tools only, answering with plain JSON.
 *
 * Revision 2026-07-28 has no handshake: each request names its version. Earlier revisions
 * open with `initialize`. Both are served here, and neither needs a session. A request is
 * taken as modern when it carries anything only the modern revision has.
 */
class Mcp(private val name: String, private val version: String, private val instructions: String, private val tools: List<Tool>) {
   class Reply(val status: Int, val body: JsonObject?)

   private class RpcError(val status: Int, val code: Int, message: String, val data: JsonObject? = null) : Exception(message)

   fun handle(method: String, header: (String) -> String?, body: () -> String): Reply {
      if (!trusted(header("Origin"))) return Reply(403, null)
      if (method != "POST") return Reply(405, null)   // no event streams, no sessions to delete

      val message = try {
         JsonParser.parseString(body()) as? JsonObject
      }
      catch (_: RuntimeException) {
         return Reply(400, failure(null, PARSE_ERROR, "Parse error"))
      } ?: return Reply(400, failure(null, INVALID_REQUEST, "Expected one JSON-RPC message"))

      val id = message.get("id")
      return try {
         val rpc = message.text("method") ?: throw RpcError(400, INVALID_REQUEST, "method is missing")
         if (id == null) return Reply(202, null)   // a notification, and none of them concern us
         val params = message.get("params") as? JsonObject ?: JsonObject()
         val meta = params.get("_meta") as? JsonObject
         val modern = meta?.has(VERSION_KEY) == true || header("Mcp-Method") != null || header(VERSION_HEADER) == MODERN
         val result = if (modern) modern(rpc, params, meta, header) else legacy(rpc, params, header)
         Reply(200, envelope(id).apply { add("result", result) })
      }
      catch (e: RpcError) {
         Reply(e.status, failure(id, e.code, e.message!!, e.data))
      }
   }

   /** Browsers send Origin, and a web page has no business here. Claude Code sends none. */
   private fun trusted(origin: String?): Boolean = origin == null || try {
      URI(origin).host in setOf("127.0.0.1", "localhost", "[::1]")
   }
   catch (_: Exception) {
      false
   }

   // ---- 2026-07-28 -------------------------------------------------------------------

   private fun modern(rpc: String, params: JsonObject, meta: JsonObject?, header: (String) -> String?): JsonObject {
      fun mustMatch(name: String, expected: String?) {
         val given = header(name) ?: throw RpcError(400, HEADER_MISMATCH, "Header mismatch: $name is missing")
         if (decoded(given) != expected) throw RpcError(400, HEADER_MISMATCH, "Header mismatch: $name is '$given' but the body says '$expected'")
      }
      val asked = meta?.text(VERSION_KEY) ?: throw RpcError(400, INVALID_PARAMS, "_meta is missing $VERSION_KEY")
      mustMatch(VERSION_HEADER, asked)
      if (asked != MODERN) throw unsupported(asked)
      if (meta.get(CAPABILITIES_KEY) !is JsonObject) throw RpcError(400, INVALID_PARAMS, "_meta is missing $CAPABILITIES_KEY")
      mustMatch("Mcp-Method", rpc)
      if (rpc == "tools/call") mustMatch("Mcp-Name", params.text("name"))

      return when (rpc) {
         "server/discover" -> JsonObject().apply {
            add("supportedVersions", JsonArray().apply { VERSIONS.forEach(::add) })
            add("capabilities", capabilities())
            addProperty("instructions", instructions)
            cacheable()
         }
         "tools/list" -> list().apply { cacheable() }
         "tools/call" -> call(params, unknownStatus = 400)
         else -> throw RpcError(404, METHOD_NOT_FOUND, "Method not found: $rpc")
      }.apply {
         addProperty("resultType", "complete")
         add("_meta", JsonObject().apply { add("io.modelcontextprotocol/serverInfo", info()) })
      }
   }

   private fun JsonObject.cacheable() {
      addProperty("ttlMs", 60_000)   // a plugin update can change the tools
      addProperty("cacheScope", "private")
   }

   private fun decoded(header: String): String =
      if (header.startsWith("=?base64?") && header.endsWith("?=")) try {
         Base64.getDecoder().decode(header.removePrefix("=?base64?").removeSuffix("?=")).decodeToString()
      }
      catch (_: IllegalArgumentException) {
         header
      }
      else header

   private fun unsupported(asked: String) = RpcError(400, UNSUPPORTED_VERSION, "Unsupported protocol version", JsonObject().apply {
      add("supported", JsonArray().apply { VERSIONS.forEach(::add) })
      addProperty("requested", asked)
   })

   // ---- 2025 revisions ---------------------------------------------------------------

   private fun legacy(rpc: String, params: JsonObject, header: (String) -> String?): JsonObject {
      if (rpc == "initialize") return JsonObject().apply {
         addProperty("protocolVersion", params.text("protocolVersion")?.takeIf { it in LEGACY } ?: LEGACY.first())
         add("capabilities", capabilities())
         add("serverInfo", info())
         addProperty("instructions", instructions)
      }
      header(VERSION_HEADER)?.let { if (it !in LEGACY) throw unsupported(it) }
      return when (rpc) {
         "ping" -> JsonObject()
         "tools/list" -> list()
         "tools/call" -> call(params, unknownStatus = 200)
         else -> throw RpcError(200, METHOD_NOT_FOUND, "Method not found: $rpc")
      }
   }

   // ---- both -------------------------------------------------------------------------

   private fun capabilities() = JsonObject().apply { add("tools", JsonObject()) }

   private fun info() = JsonObject().apply {
      addProperty("name", name)
      addProperty("version", version)
   }

   private fun list() = JsonObject().apply {
      add("tools", JsonArray().apply {
         for (tool in tools) add(JsonObject().apply {
            addProperty("name", tool.name)
            addProperty("title", tool.title)
            addProperty("description", tool.description)
            add("inputSchema", schema(tool))
            add("annotations", JsonObject().apply {
               addProperty("readOnlyHint", tool.readOnly)
               addProperty("destructiveHint", false)
               addProperty("openWorldHint", false)
            })
         })
      })
   }

   private fun schema(tool: Tool) = JsonObject().apply {
      addProperty("type", "object")
      add("properties", JsonObject().apply {
         for (parameter in tool.parameters) add(parameter.name, JsonObject().apply {
            addProperty("type", "string")
            addProperty("description", parameter.description)
         })
      })
      add("required", JsonArray().apply { tool.parameters.filter { it.required }.forEach { add(it.name) } })
      addProperty("additionalProperties", false)
   }

   private fun call(params: JsonObject, unknownStatus: Int): JsonObject {
      val tool = tools.firstOrNull { it.name == params.text("name") }
         ?: throw RpcError(unknownStatus, INVALID_PARAMS, "Unknown tool: ${params.text("name")}")
      val arguments = params.get("arguments") as? JsonObject ?: JsonObject()
      // Bad arguments are reported as a failed call, which Claude sees and can correct.
      val wrong = tool.parameters.firstOrNull { if (arguments.has(it.name)) arguments.text(it.name) == null else it.required }
      val (text, failed) =
         if (wrong != null) "${wrong.name} must be given as a string." to true
         else try {
            tool.run(arguments) to false
         }
         catch (e: ToolFailure) {
            e.message!! to true
         }
      return JsonObject().apply {
         add("content", JsonArray().apply {
            add(JsonObject().apply {
               addProperty("type", "text")
               addProperty("text", text)
            })
         })
         addProperty("isError", failed)
      }
   }

   private fun envelope(id: JsonElement?) = JsonObject().apply {
      addProperty("jsonrpc", "2.0")
      if (id != null) add("id", id)
   }

   private fun failure(id: JsonElement?, code: Int, message: String, data: JsonObject? = null) = envelope(id).apply {
      add("error", JsonObject().apply {
         addProperty("code", code)
         addProperty("message", message)
         if (data != null) add("data", data)
      })
   }

   companion object {
      const val MODERN = "2026-07-28"
      val LEGACY = listOf("2025-11-25", "2025-06-18", "2025-03-26")
      val VERSIONS = listOf(MODERN) + LEGACY

      private const val VERSION_HEADER = "MCP-Protocol-Version"
      private const val VERSION_KEY = "io.modelcontextprotocol/protocolVersion"
      private const val CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities"
      private const val PARSE_ERROR = -32700
      private const val INVALID_REQUEST = -32600
      private const val METHOD_NOT_FOUND = -32601
      private const val INVALID_PARAMS = -32602
      private const val HEADER_MISMATCH = -32020
      private const val UNSUPPORTED_VERSION = -32022
   }
}

/** The string called [name], or null when it is absent or something else. */
fun JsonObject.text(name: String): String? = (get(name) as? JsonPrimitive)?.takeIf { it.isString }?.asString
