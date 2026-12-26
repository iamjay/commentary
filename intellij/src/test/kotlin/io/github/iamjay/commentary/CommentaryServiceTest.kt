package io.github.iamjay.commentary

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.intellij.openapi.command.WriteCommandAction
import com.intellij.openapi.editor.Document
import com.intellij.openapi.editor.LogicalPosition
import com.intellij.openapi.editor.impl.DocumentMarkupModel
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.util.io.FileUtil
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.testFramework.HeavyPlatformTestCase
import com.intellij.testFramework.PlatformTestUtil
import com.intellij.testFramework.runInEdtAndGet
import com.intellij.testFramework.runInEdtAndWait
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.PosixFilePermissions
import java.util.concurrent.TimeUnit

/** The service, the marks and the server in a headless IDE. */
class CommentaryServiceTest : HeavyPlatformTestCase() {
   private lateinit var root: Path
   private lateinit var book: Path
   private lateinit var home: Path
   private lateinit var usualHome: String
   private val service get() = CommentaryService.of(project)

   override fun runInDispatchThread() = false

   override fun setUp() {
      super.setUp()
      root = Path.of(project.basePath!!)
      Files.createDirectories(root.resolve(".git"))
      Files.writeString(root.resolve("a.kt"), "fun one() {\n   first()\n}\n\nfun two() {\n   second()\n}\n")
      book = root.resolve("x.commentary.json")
      write("Two")
      home = FileUtil.createTempDirectory("commentary", null).toPath()
      usualHome = System.getProperty("commentary.home")
      System.setProperty("commentary.home", home.toString())
   }

   override fun tearDown() {
      try {
         System.setProperty("commentary.home", usualHome)
      }
      finally {
         super.tearDown()
      }
   }

   private fun write(title: String) {
      Files.writeString(book, """{"format":"commentary/1","title":"$title","files":{"A":"a.kt","Z":"later.kt"},
         "parts":[{"chapters":[{"id":"c","title":"C","blocks":[
            {"type":"entry","id":"one","file":"A","lines":[1,3],"markdown":"1","anchor":{"first":"fun one() {","last":"}"}},
            {"type":"entry","id":"two","file":"A","lines":[5,7],"markdown":"2","anchor":{"first":"fun two() {","last":"}"}},
            {"type":"entry","id":"later","file":"Z","lines":[1,1],"markdown":"3","anchor":{"first":"late","last":"late"}}
         ]}]}]}""")
   }

   private fun document(): Document = runInEdtAndGet {
      FileDocumentManager.getInstance().getDocument(LocalFileSystem.getInstance().refreshAndFindFileByNioFile(root.resolve("a.kt"))!!)!!
   }

   private fun highlighters() = runInEdtAndGet {
      DocumentMarkupModel.forDocument(document(), project, true).allHighlighters.filter {
         it.gutterIconRenderer?.javaClass?.name?.startsWith("io.github.iamjay") == true || it.lineMarkerRenderer?.javaClass?.name?.startsWith("io.github.iamjay") == true
      }
   }

   private fun statuses() = runInEdtAndGet { service.placements() }.values.joinToString(" ") { it.status.id }
   private fun where(): JsonObject = runInEdtAndGet { service.where() }
   private fun JsonObject.at(vararg names: String) = names.fold(this) { o, n -> o.getAsJsonObject(n) }
   private fun eventually(what: String, test: () -> Boolean) {
      val end = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
      while (!test()) {
         assertTrue("Timed out waiting: $what", System.nanoTime() < end)
         Thread.sleep(50)
      }
   }

   fun `test marks follow an edit and go away with the commentary`() {
      runInEdtAndWait { service.open(book, "two") }
      assertEquals("two gutter icons and one tint", 3, highlighters().size)
      assertEquals("[5,7]", where().at("entry").get("lines").toString())

      runInEdtAndWait { WriteCommandAction.runWriteCommandAction(project) { document().insertString(0, "// new\n") } }
      val entry = where().at("entry")
      assertEquals("[6,8]", entry.get("lines").toString())
      assertEquals("moved", entry.get("status").asString)

      write("Three")
      eventually("the changed file is read") { runInEdtAndGet { service.commentary?.title } == "Three" }
      assertEquals("the reader keeps their place", "two", where().at("entry").get("id").asString)
      assertEquals("old marks are gone", 3, highlighters().size)
      runInEdtAndWait { FileDocumentManager.getInstance().saveAllDocuments() }
   }

   fun `test a broken file leaves the open book alone`() {
      runInEdtAndWait { service.open(book, null) }
      Files.writeString(book, "{ half")
      Thread.sleep(1500)
      assertEquals("Two", runInEdtAndGet { service.commentary?.title })
      write("Fixed")
      eventually("the repaired file is read") { runInEdtAndGet { service.commentary?.title } == "Fixed" }
   }

   fun `test entries are placed again when files change outside`() {
      runInEdtAndWait { service.open(book, null) }
      assertEquals("ok ok missing", statuses())

      Files.writeString(root.resolve("a.kt"), "\n\nfun one() {\n   first()\n}\n\nfun two() {\n   changed()\n   more()\n}\n")
      Files.writeString(root.resolve("later.kt"), "late\n")
      runInEdtAndWait { LocalFileSystem.getInstance().refreshNioFiles(listOf(root.resolve("a.kt"), root.resolve("later.kt"))) }
      eventually("placed again") { statuses() == "moved stale ok" }
   }

   fun `test the page can show code and move the reader`() {
      runInEdtAndWait {
         service.open(book, null)
         service.receive(JsonParser.parseString("""{"type":"show","file":"A","lines":[5,7],"entry":"two","focus":true}""").asJsonObject)
         PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
      }
      val place = where()
      assertEquals("two", place.at("entry").get("id").asString)
      assertEquals("a.kt", place.at("editor").get("path").asString)
      assertEquals(5, place.at("editor").get("line").asInt)

      runInEdtAndWait {
         val editor = FileEditorManager.getInstance(project).selectedTextEditor!!
         editor.selectionModel.setSelection(editor.document.getLineStartOffset(4), editor.document.getLineStartOffset(6))
      }
      val selection = where().at("editor", "selection")
      assertEquals("[5,6]", selection.get("lines").toString())
      assertEquals("fun two() {\n   second()\n", selection.get("text").asString)
   }

   fun `test the book follows the caret, but not a caret we moved`() {
      val sent = mutableListOf<String>()
      val view = object : CommentaryView {
         override fun send(type: String, fill: JsonObject.() -> Unit) {
            sent += "$type ${JsonObject().apply(fill)}"
         }
         override fun dispose() = Unit
      }
      Files.writeString(book, Files.readString(book).replace("""{"type":"entry","id":"later"""",
         """{"type":"entry","id":"narrow","file":"A","lines":[5,5],"markdown":"n"},{"type":"entry","id":"later""""))
      runInEdtAndWait {
         Disposer.register(testRootDisposable, view)
         service.attach(view)
         service.open(book, null)
         service.goTo("two")
         PlatformTestUtil.dispatchAllEventsInIdeEventQueue()
         sent.clear()
         val caret = FileEditorManager.getInstance(project).selectedTextEditor!!.caretModel
         caret.moveToOffset(0)
         caret.moveToOffset(1)
         service.receive(JsonParser.parseString("""{"type":"reading","chapter":"c","entry":"one"}""").asJsonObject)
         caret.moveToOffset(2)
         caret.moveToLogicalPosition(LogicalPosition(3, 0))   // the blank line belongs to no entry
         caret.moveToLogicalPosition(LogicalPosition(5, 0))
         service.receive(JsonParser.parseString("""{"type":"reading","chapter":"c","entry":"two"}""").asJsonObject)
         caret.moveToLogicalPosition(LogicalPosition(4, 0))   // where both "two" and "narrow" start
      }
      val one = """select {"id":"one","soft":true}"""
      assertEquals(listOf(one, """select {"id":"two","soft":true}"""), sent.distinct())
      assertEquals("two", where().at("entry").get("id").asString)
   }

   fun `test paths may not leave the repository`() {
      Files.writeString(book, Files.readString(book).replace("\"later.kt\"", "\"../../../../../../etc/hosts\""))
      runInEdtAndWait { service.open(book, null) }
      assertEquals("ok ok missing", statuses())
   }

   fun `test Claude can open, move and ask over MCP`() {
      val server = CommentaryServer()
      try {
         server.start()
         val key = home.resolve("token")
         assertEquals("rw-------", PosixFilePermissions.toString(Files.getPosixFilePermissions(key)))
         val token = Files.readString(key).trim()
         assertEquals(401, post(server, "wrong", "{}").statusCode())

         fun call(tool: String, vararg arguments: Pair<String, String>): Pair<Boolean, String> {
            val request = JsonObject().apply {
               addProperty("jsonrpc", "2.0")
               addProperty("id", 1)
               addProperty("method", "tools/call")
               add("params", JsonObject().apply {
                  addProperty("name", tool)
                  add("arguments", JsonObject().apply { arguments.forEach { (name, value) -> addProperty(name, value) } })
               })
            }
            val result = JsonParser.parseString(post(server, token, request.toString()).body()).asJsonObject.getAsJsonObject("result")
            return !result.get("isError").asBoolean to result.getAsJsonArray("content")[0].asJsonObject.get("text").asString
         }

         assertEquals(true to "Open in ${project.basePath}. Entries: 2 ok, 1 missing.\nmissing: later", call("open", "path" to "$book", "at" to "one"))
         assertEquals(true to "At two in ${project.basePath}.", call("goto", "id" to "two"))
         val place = JsonParser.parseString(call("where").second).asJsonArray.single().asJsonObject
         assertEquals("two", place.at("entry").get("id").asString)
         assertEquals(5, place.at("editor").get("line").asInt)

         fun refused(expected: String, answer: Pair<Boolean, String>) {
            assertFalse(answer.second, answer.first)
            assertTrue(answer.second, expected in answer.second)
         }
         refused("no chapter or entry \"nowhere\"", call("goto", "id" to "nowhere"))
         refused("no chapter or entry \"nowhere\"", call("open", "path" to "$book", "at" to "nowhere"))
         refused("path must be given", call("open"))
         refused("must be absolute", call("open", "path" to "x.json"))
         refused("Cannot read", call("open", "path" to "$root/none.json"))
         refused("not valid JSON", call("open", "path" to "${Files.writeString(root.resolve("bad.json"), "{")}"))

         val outside = Files.createDirectories(root.resolveSibling("${root.fileName}-elsewhere")).resolve("y.commentary.json")
         try {
            Files.copy(book, outside)
            assertTrue("a loose file opens where its sources are", call("open", "path" to "$outside").first)
            Files.createDirectories(outside.resolveSibling(".git"))
            refused("No open project holds", call("open", "path" to "$outside"))
         }
         finally {
            FileUtil.delete(outside.parent)
         }

         server.dispose()
         server.start()
         assertEquals("the key outlives a restart", 200, post(server, token, """{"jsonrpc":"2.0","id":1,"method":"ping"}""").statusCode())
      }
      finally {
         server.dispose()
      }
   }

   private fun post(server: CommentaryServer, token: String, body: String): HttpResponse<String> =
      HttpClient.newHttpClient().use {
         it.send(HttpRequest.newBuilder(URI("http://127.0.0.1:${server.port}/mcp")).header("Authorization", "Bearer $token")
            .POST(HttpRequest.BodyPublishers.ofString(body)).build(), HttpResponse.BodyHandlers.ofString())
      }
}
