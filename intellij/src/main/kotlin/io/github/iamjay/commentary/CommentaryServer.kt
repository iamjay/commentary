package io.github.iamjay.commentary

import com.google.gson.GsonBuilder
import com.google.gson.JsonObject
import com.intellij.ide.plugins.PluginManagerCore
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.EDT
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.application.asContextElement
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.service
import com.intellij.openapi.diagnostic.logger
import com.intellij.openapi.extensions.PluginId
import com.intellij.openapi.project.Project
import com.intellij.openapi.project.ProjectManager
import com.intellij.openapi.startup.ProjectActivity
import com.intellij.openapi.wm.IdeFocusManager
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import java.io.IOException
import java.net.BindException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.nio.file.FileAlreadyExistsException
import java.nio.file.Files
import java.nio.file.InvalidPathException
import java.nio.file.Path
import java.nio.file.attribute.PosixFilePermissions
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import kotlin.time.Duration.Companion.seconds

class CommentaryStartup : ProjectActivity {
   override suspend fun execute(project: Project) {
      withContext(Dispatchers.IO) { service<CommentaryServer>().start() }
   }
}

/**
 * The MCP server Claude Code connects to: `http://127.0.0.1:41977/mcp`. The port is fixed
 * and the token is kept, because Claude Code is told both once. FORMAT.md lists the tools.
 */
@Service
class CommentaryServer : Disposable {
   private var server: HttpServer? = null
   private var threads: ExecutorService? = null
   private var token = ""

   private val mcp = Mcp(
      "commentary",
      PluginManagerCore.getPlugin(PluginId.getId("io.github.iamjay.commentary"))?.version ?: "dev",
      "Shows commentaries, books that explain code, beside the source in the user's IDE. " +
         "While the user is reading one, call `where` before answering a question about \"this\" or \"here\".",
      listOf(
         Tool("open", "Open a commentary",
            "Show a commentary file beside the source in the IDE. It opens in the project that holds the file's repository. " +
               "Reports entries whose source has moved or changed since the commentary was written. " +
               "An open commentary reloads by itself when its file changes, so there is no need to open it again.",
            listOf(
               Tool.Parameter("path", "Absolute path of the .commentary.json file", required = true),
               Tool.Parameter("at", "Id of the chapter or entry to start at", required = false)),
            readOnly = false, run = ::open),
         Tool("goto", "Go to a passage",
            "Move both the open commentary and the editor to a chapter or an entry. This moves what the user is looking at, " +
               "so use it when they ask, or when you are pointing at that passage.",
            listOf(
               Tool.Parameter("id", "Id of the chapter or entry", required = true),
               Tool.Parameter("path", "Absolute path of the commentary, when several projects have one open", required = false)),
            readOnly = false, run = ::goTo),
         Tool("where", "See what the user is reading",
            "What the user is reading in the IDE: the chapter and entry of the commentary, the file and line of the caret, and the " +
               "selected text. The project used last comes first. Lines are current ones, even if the source has moved.",
            emptyList(), readOnly = true, run = { where() })))

   val port: Int? get() = server?.address?.port

   @Synchronized
   fun start() {
      if (server != null) return
      val wanted = Integer.getInteger("commentary.port", PORT)
      try {
         token = token()
         threads = Executors.newFixedThreadPool(2) { Thread(it, "Commentary MCP server").apply { isDaemon = true } }
         server = HttpServer.create(InetSocketAddress(InetAddress.getByName("127.0.0.1"), wanted), 0).apply {
            createContext("/mcp", ::handle)
            executor = threads
            start()
         }
      }
      catch (e: IOException) {
         stop()
         val why = if (e is BindException) "Port $wanted is taken, perhaps by another IDE with this plugin." else e.toString()
         logger<CommentaryServer>().warn("Claude Code cannot reach the Commentary plugin: $why", e)
         NotificationGroupManager.getInstance().getNotificationGroup("Commentary")
            .createNotification("Claude Code cannot reach this IDE", "$why You can still open commentaries from the Tools menu.", NotificationType.WARNING)
            .notify(null)
      }
   }

   /** The key Claude Code must show. Made once and shared by every editor that serves commentaries. */
   private fun token(): String {
      val home = System.getProperty("commentary.home")?.let(Path::of) ?: Path.of(System.getProperty("user.home"), ".commentary")
      val file = Files.createDirectories(home).resolve("token")
      try {
         // Created private, not made private afterwards.
         if ("posix" in file.fileSystem.supportedFileAttributeViews()) {
            Files.createFile(file, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")))
         }
         else Files.createFile(file)
         Files.writeString(file, "${UUID.randomUUID()}\n")
      }
      catch (_: FileAlreadyExistsException) {
         // The usual case.
      }
      return Files.readString(file).trim().ifEmpty { throw IOException("$file is empty. Delete it, then restart the IDE.") }
   }

   private fun handle(exchange: HttpExchange) = exchange.use {
      val headers = exchange.requestHeaders
      val reply =
         if (exchange.requestURI.path != "/mcp") Mcp.Reply(404, null)
         else if (!allowed(headers.getFirst("Authorization"))) Mcp.Reply(401, null)
         else try {
            mcp.handle(exchange.requestMethod, headers::getFirst) { exchange.requestBody.readNBytes(1_000_000).decodeToString() }
         }
         catch (e: Exception) {
            logger<CommentaryServer>().error(e)
            Mcp.Reply(500, null)
         }
      val bytes = reply.body?.toString()?.toByteArray()
      if (bytes == null) exchange.sendResponseHeaders(reply.status, -1)
      else {
         exchange.responseHeaders.add("Content-Type", "application/json")
         exchange.sendResponseHeaders(reply.status, bytes.size.toLong())
         exchange.responseBody.write(bytes)
      }
   }

   private fun allowed(given: String?) =
      given != null && MessageDigest.isEqual(given.toByteArray(), "Bearer $token".toByteArray())

   // ---- tools ------------------------------------------------------------------------

   private fun open(arguments: JsonObject): String {
      val path = path(arguments.text("path")!!)
      val commentary = reading(path) { Commentary.read(path) }
      return onEventThread(ModalityState.nonModal()) {
         val project = projectFor(commentary)
         val service = CommentaryService.of(project)
         reading(path) { service.open(path, arguments.text("at")) }
         val placed = service.placements()
         val counts = Status.entries.map { status -> placed.count { it.value.status == status } to status.id }.filter { it.first > 0 }
         buildString {
            append("Open in ${project.basePath}. Entries: ")
            append(counts.joinToString { (n, status) -> "$n $status" }.ifEmpty { "none" }).append('.')
            for (status in listOf(Status.STALE, Status.MISSING)) {
               val ids = placed.filterValues { it.status == status }.keys
               if (ids.isNotEmpty()) append("\n${status.id}: ${ids.joinToString()}")
            }
         }
      }
   }

   private fun goTo(arguments: JsonObject): String {
      val id = arguments.text("id")!!
      val path = arguments.text("path")?.let(::path)
      return onEventThread(ModalityState.nonModal()) {
         val project = projects().firstOrNull {
            val open = CommentaryService.of(it).commentary
            if (path == null) open != null else open?.path == path
         } ?: throw ToolFailure(if (path == null) "No commentary is open." else "$path is not open.")
         val service = CommentaryService.of(project)
         try {
            service.goTo(id)
         }
         catch (e: NoSuchPassageException) {
            throw ToolFailure(e.message!!)
         }
         "At $id in ${project.basePath}."
      }
   }

   // Saying where the reader is changes nothing, so it may be done while a dialog is up.
   private fun where(): String = onEventThread(ModalityState.any()) {
      val places = projects().map { CommentaryService.of(it).where() }
      if (places.isEmpty()) "No project is open." else PRETTY.toJson(places)
   }

   private fun path(text: String): Path = try {
      Path.of(text).takeIf { it.isAbsolute }?.let(::real) ?: throw ToolFailure("path must be absolute.")
   }
   catch (e: InvalidPathException) {
      throw ToolFailure("Not a path: ${e.message}")
   }

   private fun <T> reading(path: Path, action: () -> T): T = try {
      action()
   }
   catch (e: CommentaryFormatException) {
      throw ToolFailure("$path cannot be shown. ${e.message}")
   }
   catch (e: NoSuchPassageException) {
      throw ToolFailure(e.message!!)
   }
   catch (e: IOException) {
      throw ToolFailure("Cannot read $path: ${e.javaClass.simpleName}")
   }

   private fun <T> onEventThread(modality: ModalityState, action: () -> T): T = try {
      runBlocking { withTimeout(15.seconds) { withContext(Dispatchers.EDT + modality.asContextElement()) { action() } } }
   }
   catch (_: TimeoutCancellationException) {
      throw ToolFailure("The IDE is busy or has a dialog open.")
   }

   /** Open projects, the one used last first. */
   private fun projects(): List<Project> {
      val last = IdeFocusManager.getGlobalInstance().lastFocusedFrame?.project
      return ProjectManager.getInstance().openProjects
         .filter { !it.isDisposed && !it.isDefault && it.basePath != null }
         .sortedByDescending { it == last }
   }

   private fun projectFor(commentary: Commentary): Project {
      val open = projects().map { it to real(Path.of(it.basePath!!)) }
      val root = commentary.repository?.let(::real)
      val found =
         if (root != null) {
            open.firstOrNull { (_, base) -> base == root }
               ?: open.filter { (_, base) -> base.startsWith(root) || root.startsWith(base) }.maxByOrNull { (_, base) -> base.nameCount }
         }
         else open.firstOrNull { (_, base) -> commentary.files.values.any { Files.exists(base.resolve(it)) } }
      return found?.first ?: throw ToolFailure(
         "No open project holds ${root ?: "the files of ${commentary.path}"}. " +
            "Open projects: ${open.joinToString { (_, base) -> "$base" }.ifEmpty { "none" }}.")
   }

   private fun real(path: Path): Path = try {
      path.toRealPath()
   }
   catch (_: IOException) {
      path
   }

   private fun stop() {
      server?.stop(0)
      server = null
      threads?.shutdownNow()
      threads = null
   }

   @Synchronized
   override fun dispose() = stop()

   private companion object {
      const val PORT = 41977   // Lions wrote his commentary in 1977
      val PRETTY = GsonBuilder().setPrettyPrinting().disableHtmlEscaping().serializeNulls().create()!!
   }
}
