package io.github.iamjay.commentary

import com.intellij.icons.AllIcons
import com.intellij.openapi.Disposable
import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.editor.Document
import com.intellij.openapi.editor.event.DocumentEvent
import com.intellij.openapi.editor.event.DocumentListener
import com.intellij.openapi.editor.impl.DocumentMarkupModel
import com.intellij.openapi.editor.markup.GutterIconRenderer
import com.intellij.openapi.editor.markup.HighlighterLayer
import com.intellij.openapi.editor.markup.HighlighterTargetArea
import com.intellij.openapi.editor.markup.LineMarkerRendererEx
import com.intellij.openapi.editor.markup.RangeHighlighter
import com.intellij.openapi.editor.markup.TextAttributes
import com.intellij.openapi.editor.Editor
import com.intellij.openapi.fileEditor.FileDocumentManager
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.util.IconLoader
import com.intellij.openapi.vfs.LocalFileSystem
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.ui.JBColor
import com.intellij.util.ui.JBUI
import java.awt.Color
import java.awt.Graphics
import java.awt.Rectangle
import java.nio.file.Path

/**
 * The marks one commentary makes in the source: a gutter icon at each entry, and a tint
 * over the lines being read. Marks live in the document, so every editor of a file shows
 * them, and they move as the user types. Use on the event thread only.
 */
class SourceMarks(
   private val project: Project,
   private val commentary: Commentary,
   private val root: Path,
   private val onEntryClicked: (Entry) -> Unit,
   private val onEdited: () -> Unit
) : Disposable {
   private class Source(val file: VirtualFile, val document: Document)
   private class Mark(val entry: Entry, val placed: Placement, val document: Document?, val highlighter: RangeHighlighter?)

   private val sources = mutableMapOf<String, Source?>()
   private val marks = mutableMapOf<String, Mark>()
   private var tint: Pair<Document, RangeHighlighter>? = null
   private var listening: Disposable? = null

   init {
      install()
   }

   /** Finds every entry again, for when a file was replaced from outside. */
   fun install() {
      clear()
      val lifetime = Disposer.newDisposable(this, "commentary marks").also { listening = it }
      val edited = object : DocumentListener {
         override fun documentChanged(event: DocumentEvent) = onEdited()
      }
      for ((key, path) in commentary.files) {
         val source = find(path)
         sources[key] = source
         source?.document?.addDocumentListener(edited, lifetime)
         val text = source?.document?.let(::linesOf)
         for (entry in commentary.entries.filter { it.file == key }) {
            val placed = place(entry, text)
            marks[entry.id] = Mark(entry, placed, source?.document, source?.document?.let { mark(it, entry, placed) })
         }
      }
   }

   private fun find(path: String): Source? {
      val full = root.resolve(path).normalize()
      if (!full.startsWith(root)) return null
      val file = LocalFileSystem.getInstance().refreshAndFindFileByNioFile(full)?.takeUnless { it.isDirectory } ?: return null
      return FileDocumentManager.getInstance().getDocument(file)?.let { Source(file, it) }
   }

   private fun linesOf(document: Document): List<CharSequence> {
      val text = document.immutableCharSequence
      return (0 until document.lineCount).map { text.subSequence(document.getLineStartOffset(it), document.getLineEndOffset(it)) }
   }

   private fun mark(document: Document, entry: Entry, placed: Placement): RangeHighlighter? {
      val (start, end) = offsets(document, placed.lines) ?: return null
      return DocumentMarkupModel.forDocument(document, project, true)
         .addRangeHighlighter(null, start, end, HighlighterLayer.ADDITIONAL_SYNTAX, HighlighterTargetArea.EXACT_RANGE)
         .apply { gutterIconRenderer = EntryIcon(entry, placed.status, onEntryClicked) }
   }

   private fun offsets(document: Document, lines: Lines): Pair<Int, Int>? =
      if (lines.last > document.lineCount) null
      else document.getLineStartOffset(lines.first - 1) to document.getLineEndOffset(lines.last - 1)

   fun file(key: String): VirtualFile? = sources[key]?.file

   fun path(key: String): String? = commentary.files[key]

   fun holds(file: VirtualFile) = sources.values.any { it?.file == file }

   /** Whether [file] is named by the commentary, even if it did not exist when we last looked. */
   fun names(file: Path) = commentary.files.values.any { root.resolve(it).normalize() == file }

   /** Where the entry is now, after any edits. */
   fun placement(entry: Entry): Placement {
      val mark = marks[entry.id] ?: return Placement(entry.lines, Status.MISSING)
      val highlighter = mark.highlighter?.takeIf { it.isValid } ?: return mark.placed
      val document = highlighter.document
      val now = Lines(document.getLineNumber(highlighter.startOffset) + 1, document.getLineNumber(highlighter.endOffset) + 1)
      val status = if (mark.placed.status == Status.OK && now != entry.lines) Status.MOVED else mark.placed.status
      return Placement(now, status)
   }

   fun placements(): Map<String, Placement> = commentary.entries.associate { it.id to placement(it) }

   /** Where [lines] of the commentary's own version are now, judging by the nearest entry we could find. */
   fun translate(key: String, lines: Lines): Lines {
      val nearest = commentary.entries
         .filter { it.file == key }
         .map { it to placement(it) }
         .filter { (_, placed) -> placed.status == Status.OK || placed.status == Status.MOVED }
         .minByOrNull { (entry, _) ->
            when {
               lines.first in entry.lines -> 0
               else -> minOf(kotlin.math.abs(entry.lines.first - lines.first), kotlin.math.abs(entry.lines.last - lines.first))
            }
         } ?: return lines
      return lines.shifted(nearest.second.lines.first - nearest.first.lines.first)
   }

   /** The entry that says most precisely what [line] of [document] is about. */
   fun entryAt(document: Document, line: Int): Entry? = marks.values
      .filter { it.document === document && it.placed.status != Status.STALE }
      .map { it.entry to placement(it.entry).lines }
      .filter { (_, lines) -> line in lines }
      .minByOrNull { (_, lines) -> lines.size }?.first

   fun tint(key: String?, lines: Lines?) {
      tint?.let { (document, highlighter) -> DocumentMarkupModel.forDocument(document, project, true).removeHighlighter(highlighter) }
      tint = null
      val document = sources[key]?.document ?: return
      val (start, end) = offsets(document, lines ?: return) ?: return
      val highlighter = DocumentMarkupModel.forDocument(document, project, true).addRangeHighlighter(
         start, end, HighlighterLayer.CARET_ROW + 1, TextAttributes(null, TINT, null, null, 0), HighlighterTargetArea.LINES_IN_RANGE)
      highlighter.lineMarkerRenderer = Bar
      tint = document to highlighter
   }

   private fun clear() {
      tint(null, null)
      listening?.let(Disposer::dispose)
      listening = null
      for (mark in marks.values) {
         val highlighter = mark.highlighter ?: continue
         DocumentMarkupModel.forDocument(highlighter.document, project, false)?.removeHighlighter(highlighter)
      }
      marks.clear()
      sources.clear()
   }

   override fun dispose() {
      if (!project.isDisposed) clear()   // a closed project has already dropped its marks
   }

   private object Bar : LineMarkerRendererEx {
      override fun getPosition() = LineMarkerRendererEx.Position.LEFT
      override fun paint(editor: Editor, g: Graphics, r: Rectangle) {
         g.color = BAR
         g.fillRect(r.x, r.y, JBUI.scale(3), r.height)
      }
   }

   private class EntryIcon(val entry: Entry, val status: Status, val clicked: (Entry) -> Unit) : GutterIconRenderer(), DumbAware {
      override fun getIcon() = if (status == Status.STALE) AllIcons.General.Warning else ICON
      override fun getTooltipText() = when (status) {
         Status.STALE -> "Commentary: ${entry.id}. The source has changed since this was written."
         else -> "Commentary: ${entry.id}"
      }
      override fun isNavigateAction() = true
      override fun getClickAction(): AnAction = object : AnAction(), DumbAware {
         override fun actionPerformed(e: AnActionEvent) = clicked(entry)
      }
      override fun equals(other: Any?) = other is EntryIcon && other.entry == entry && other.status == status
      override fun hashCode() = entry.hashCode()
   }

   private companion object {
      val ICON = IconLoader.getIcon("/icons/entry.svg", SourceMarks::class.java)
      val TINT = JBColor(Color(0xE3F2E8), Color(0x1D3427))
      val BAR = JBColor(Color(0x1B6B43), Color(0x7FCFA0))
   }
}
