package io.github.iamjay.commentary

import com.google.gson.JsonObject
import com.intellij.ide.BrowserUtil
import com.intellij.ide.ui.LafManagerListener
import com.intellij.ide.util.PropertiesComponent
import com.intellij.notification.NotificationGroupManager
import com.intellij.notification.NotificationType
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.EDT
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.service
import com.intellij.openapi.editor.Document
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.editor.EditorFactory
import com.intellij.openapi.editor.LogicalPosition
import com.intellij.openapi.editor.colors.EditorColorsListener
import com.intellij.openapi.editor.colors.EditorColorsManager
import com.intellij.openapi.editor.event.CaretEvent
import com.intellij.openapi.editor.event.CaretListener
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.fileEditor.FileDocumentManagerListener
import com.intellij.openapi.fileEditor.FileEditorManager
import com.intellij.openapi.fileEditor.OpenFileDescriptor
import com.intellij.openapi.fileEditor.impl.text.AsyncEditorLoader
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.openapi.vfs.VirtualFileManager
import com.intellij.openapi.vfs.newvfs.BulkFileListener
import com.intellij.openapi.vfs.newvfs.events.VFileContentChangeEvent
import com.intellij.openapi.vfs.newvfs.events.VFileEvent
import com.intellij.openapi.wm.ToolWindowManager
import com.intellij.ui.ColorUtil
import com.intellij.ui.JBColor
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.IOException
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.FileTime

class NoSuchPassageException(message: String) : Exception(message)

/**
 * Keeps one project's open commentary, its page and the editor in step. Everything but
 * the file polling runs on the event thread.
 */
@Service(Service.Level.PROJECT)
class CommentaryService(private val project: Project, private val scope: CoroutineScope) : Disposable {
   private var page: CommentaryView? = null
   private var marks: SourceMarks? = null
   private var watching: Job? = null
   private var refreshing: Job? = null
   private var moving = false   // the caret is being moved by us, not by the user

   var commentary: Commentary? = null
      private set
   var chapter: String? = null
      private set
   var entry: Entry? = null
      private set

   init {
      EditorFactory.getInstance().eventMulticaster.addCaretListener(object : CaretListener {
         override fun caretPositionChanged(event: CaretEvent) = caretMoved(event.editor)
      }, this)
      val bus = ApplicationManager.getApplication().messageBus.connect(this)
      bus.subscribe(FileDocumentManagerListener.TOPIC, object : FileDocumentManagerListener {
         override fun fileContentReloaded(file: VirtualFile, document: Document) {
            if (marks?.holds(file) == true) placeAgain()
         }
      })
      bus.subscribe(VirtualFileManager.VFS_CHANGES, object : BulkFileListener {
         override fun after(events: List<VFileEvent>) {
            val current = marks ?: return
            if (events.any { it !is VFileContentChangeEvent && current.names(Path.of(it.path)) }) placeAgain()
         }
      })
      bus.subscribe(LafManagerListener.TOPIC, LafManagerListener { sendTheme() })
      bus.subscribe(EditorColorsManager.TOPIC, EditorColorsListener { sendTheme() })
   }

   // ---- opening ----------------------------------------------------------------------

   /** Shows [path], starting at [target] if given. Throws [CommentaryFormatException],
    * [NoSuchPassageException] or [IOException]. */
   fun open(path: Path, target: String? = null) {
      val read = Commentary.read(path)
      if (target != null) requireTarget(read, target)
      install(read, target)
      PropertiesComponent.getInstance(project).setValue(LAST, path.toString())
      ToolWindowManager.getInstance(project).getToolWindow(TOOL_WINDOW)?.show()
      watch(path, modified(path))
      entry?.let { reveal(it, focus = false) }
   }

   private fun install(read: Commentary, target: String?) {
      val same = commentary?.path == read.path
      val keep = entry?.id.takeIf { same }
      marks?.let(Disposer::dispose)
      val root = read.repository ?: Path.of(checkNotNull(project.basePath))
      marks = SourceMarks(project, read, root, ::clicked, ::edited).also { Disposer.register(this, it) }
      commentary = read
      entry = read.entry(target) ?: read.entry(keep)
      chapter = chapter.takeIf { same && it in read.chapters }
      tintEntry()
      sendDocument(same, target)
   }

   /** Opens what was being read when the project was last closed. */
   fun restore() {
      if (commentary != null) return
      val last = PropertiesComponent.getInstance(project).getValue(LAST)?.let(Path::of)?.takeIf(Files::isRegularFile) ?: return
      try {
         install(Commentary.read(last), null)
         watch(last, modified(last))
      }
      catch (e: Exception) {
         if (e !is CommentaryFormatException && e !is IOException) throw e
         warn(last, e)
      }
   }

   /** Claude may be adding to the file while the user reads, so follow it. */
   private fun watch(path: Path, since: FileTime?) {
      watching?.cancel()
      watching = scope.launch(Dispatchers.IO) {
         var seen = since
         while (true) {
            delay(700)
            val now = modified(path)
            if (now == null || now == seen) continue
            seen = now
            val result = runCatching { Commentary.read(path) }
            withContext(Dispatchers.EDT) {
               result.onSuccess { install(it, null) }.onFailure { warn(path, it) }
            }
         }
      }
   }

   private fun modified(path: Path): FileTime? = try {
      Files.getLastModifiedTime(path)
   }
   catch (_: IOException) {
      null
   }

   fun warn(path: Path, e: Throwable) {
      NotificationGroupManager.getInstance().getNotificationGroup("Commentary")
         .createNotification("Cannot read ${path.fileName}", e.message ?: e.toString(), NotificationType.WARNING)
         .notify(project)
   }

   // ---- moving -----------------------------------------------------------------------

   private fun requireTarget(commentary: Commentary, target: String) {
      if (commentary.entry(target) == null && target !in commentary.chapters) {
         throw NoSuchPassageException("\"${commentary.title}\" has no chapter or entry \"$target\".")
      }
   }

   /** Goes to a chapter or an entry, in both the book and the source. */
   fun goTo(target: String) {
      requireTarget(checkNotNull(commentary) { "No commentary is open." }, target)
      ToolWindowManager.getInstance(project).getToolWindow(TOOL_WINDOW)?.show()
      page?.send("select") { addProperty("id", target) }
      commentary?.entry(target)?.let {
         read(it)
         reveal(it, focus = false)
      }
   }

   /** The entry [by] places after the current one, or the first or last when none is current. */
   fun neighbour(by: Int): Entry? {
      val entries = commentary?.entries ?: return null
      val at = entries.indexOf(entry)
      return if (at < 0) entries.firstOrNull() else entries.getOrNull(at + by)
   }

   private fun clicked(entry: Entry) {
      ToolWindowManager.getInstance(project).getToolWindow(TOOL_WINDOW)?.show()
      page?.send("select") { addProperty("id", entry.id) }
      read(entry)
   }

   private fun read(now: Entry?) {
      entry = now
      tintEntry()
   }

   private fun tintEntry() {
      val current = entry
      marks?.tint(current?.file, current?.let { marks?.placement(it)?.lines })
   }

   private fun reveal(entry: Entry, focus: Boolean, moveCaret: Boolean = true) {
      val lines = marks?.placement(entry)?.lines ?: return
      reveal(entry.file, lines, focus, moveCaret)
   }

   private fun reveal(key: String, lines: Lines, focus: Boolean, moveCaret: Boolean) {
      val file = marks?.file(key) ?: return
      val line = lines.first - 1
      val manager = FileEditorManager.getInstance(project)
      moving = true
      try {
         val shown = manager.selectedTextEditor?.takeIf { it.virtualFile == file }
         val editor =
            if (moveCaret || focus || shown == null) {
               val at = if (moveCaret) OpenFileDescriptor(project, file, line, 0) else OpenFileDescriptor(project, file)
               manager.openTextEditor(at.setUsePreviewTab(true), focus)
            }
            else shown
         editor?.let { AsyncEditorLoader.performWhenLoaded(it) { scroll(it, line, lines.last - 1) } }
      }
      finally {
         moving = false
      }
   }

   private fun scroll(editor: Editor, first: Int, last: Int) {
      if (editor.isDisposed || last >= editor.document.lineCount) return
      val start = editor.document.getLineStartOffset(first)
      val end = editor.document.getLineEndOffset(last)
      val folded = editor.foldingModel.allFoldRegions.filter { !it.isExpanded && it.startOffset < end && it.endOffset > start }
      if (folded.isNotEmpty()) editor.foldingModel.runBatchFoldingOperation { folded.forEach { it.isExpanded = true } }

      val top = editor.logicalPositionToXY(LogicalPosition(first, 0)).y
      val bottom = editor.logicalPositionToXY(LogicalPosition(last, 0)).y + editor.lineHeight
      val view = editor.scrollingModel.visibleArea
      if (top >= view.y && bottom <= view.y + view.height) return   // all in sight: leave the page still
      // A quarter of the way down shows what leads up to the range, unless it is too long to fit.
      val above = minOf(view.height / 4, maxOf(view.height - (bottom - top), editor.lineHeight * 2))
      editor.scrollingModel.scrollVertically(maxOf(0, top - above))
   }

   private fun caretMoved(editor: Editor) {
      if (moving || editor.project != project) return
      if (editor != FileEditorManager.getInstance(project).selectedTextEditor) return
      val marks = marks ?: return
      val line = editor.caretModel.logicalPosition.line + 1
      // An editor that loads slowly puts the caret on the entry we chose after `moving` has ended.
      // A narrower entry may start on the same line, and must not take over.
      entry?.let { if (marks.file(it.file) == editor.virtualFile && marks.placement(it).lines.first == line) return }
      val found = marks.entryAt(editor.document, line) ?: return
      if (found != entry) page?.send("select") { addProperty("id", found.id); addProperty("soft", true) }
   }

   // ---- the page ---------------------------------------------------------------------

   fun attach(page: CommentaryView) {
      this.page = page
      Disposer.register(page) { if (this.page === page) this.page = null }
      sendTheme()
      if (commentary == null) page.send("empty") { addProperty("text", "No commentary is open. Ask Claude Code for one, or use Tools | Commentary | Open Commentary…") }
      else sendDocument(same = false, target = entry?.id)
   }

   private fun sendDocument(same: Boolean, target: String?) {
      val commentary = commentary ?: return
      page?.send("load") {
         add("doc", commentary.json)
         add("placements", placementsJson())
         addProperty("same", same)
         if (target != null) addProperty("select", target)
      }
   }

   private fun placementsJson() = JsonObject().apply {
      placements().forEach { (id, placed) ->
         add(id, JsonObject().apply {
            add("lines", placed.lines.toJson())
            addProperty("status", placed.status.id)
         })
      }
   }

   private fun sendTheme() {
      val colors = EditorColorsManager.getInstance().globalScheme
      page?.send("theme") {
         addProperty("dark", ColorUtil.isDark(colors.defaultBackground))
         addProperty("background", ColorUtil.toHtmlColor(colors.defaultBackground))
         addProperty("foreground", ColorUtil.toHtmlColor(JBColor.foreground()))
         addProperty("size", PropertiesComponent.getInstance().getInt(SIZE, 16))
      }
   }

   fun receive(message: JsonObject) {
      when (message.text("type")) {
         "reading" -> {
            chapter = message.text("chapter")
            val now = commentary?.entry(message.text("entry"))
            if (now != entry) read(now)
         }
         "show" -> {
            val focus = message.get("focus")?.asBoolean == true
            val target = commentary?.entry(message.text("entry"))
            if (target != null) {
               read(target)
               reveal(target, focus, moveCaret = focus)
            }
            else {
               val key = message.text("file") ?: return
               val lines = Commentary.lines(message.get("lines"))?.let { marks?.translate(key, it) } ?: return
               marks?.tint(key, lines)
               reveal(key, lines, focus, moveCaret = focus)
            }
         }
         "external" -> message.text("url")?.takeIf { it.startsWith("https://") || it.startsWith("http://") }?.let(BrowserUtil::browse)
         "size" -> PropertiesComponent.getInstance().setValue(SIZE, message.get("size").asInt, 16)
      }
   }

   // ---- edits ------------------------------------------------------------------------

   private fun edited() {
      refreshing?.cancel()
      refreshing = scope.launch(Dispatchers.EDT) {
         delay(400)
         sendPlacements()
      }
   }

   private fun placeAgain() {
      refreshing?.cancel()
      refreshing = scope.launch(Dispatchers.EDT) {
         delay(100)   // a branch switch reloads many files at once
         marks?.install()
         tintEntry()
         sendPlacements()
      }
   }

   private fun sendPlacements() {
      page?.send("placements") { add("placements", placementsJson()) }
   }

   // ---- answers for Claude -----------------------------------------------------------

   fun placements(): Map<String, Placement> = marks?.placements().orEmpty()

   fun where() = JsonObject().apply {
      val open = commentary
      addProperty("project", project.basePath)
      addProperty("commentary", open?.path?.toString())
      addProperty("title", open?.title)
      add("chapter", chapter?.let { id ->
         JsonObject().apply {
            addProperty("id", id)
            addProperty("title", open?.chapters?.get(id))
         }
      })
      add("entry", entry?.let {
         val placed = marks?.placement(it) ?: return@let null
         JsonObject().apply {
            addProperty("id", it.id)
            addProperty("path", open?.files?.get(it.file))
            add("lines", placed.lines.toJson())
            addProperty("status", placed.status.id)
         }
      })
      add("editor", FileEditorManager.getInstance(project).selectedTextEditor?.let(::describe))
   }

   private fun describe(editor: Editor): JsonObject? {
      val file = FileDocumentManager.getInstance().getFile(editor.document) ?: return null
      val root = commentary?.repository ?: project.basePath?.let(Path::of)
      val path = file.fileSystem.getNioPath(file)?.let { if (root != null && it.startsWith(root)) root.relativize(it) else it }
      return JsonObject().apply {
         addProperty("path", path?.toString()?.replace('\\', '/') ?: file.path)
         addProperty("line", editor.caretModel.logicalPosition.line + 1)
         val selection = editor.selectionModel
         val text = selection.selectedText
         add("selection", if (text == null) null else JsonObject().apply {
            val document = editor.document
            val last = maxOf(selection.selectionStart, selection.selectionEnd - 1)
            add("lines", Lines(document.getLineNumber(selection.selectionStart) + 1, document.getLineNumber(last) + 1).toJson())
            addProperty("text", text.take(MAX_SELECTION))
         })
      }
   }

   override fun dispose() = Unit

   companion object {
      const val TOOL_WINDOW = "Commentary"
      private const val LAST = "commentary.last"
      private const val SIZE = "commentary.size"
      private const val MAX_SELECTION = 20_000

      fun of(project: Project): CommentaryService = project.service()
   }
}

private fun Lines.toJson() = com.google.gson.JsonArray().apply { add(first); add(last) }
