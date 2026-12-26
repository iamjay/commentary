package io.github.iamjay.commentary

import com.intellij.openapi.actionSystem.ActionManager
import com.intellij.openapi.actionSystem.ActionUpdateThread
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.actionSystem.CommonDataKeys
import com.intellij.openapi.fileChooser.FileChooser
import com.intellij.openapi.fileChooser.FileChooserDescriptorFactory
import com.intellij.openapi.project.DumbAware
import com.intellij.openapi.project.DumbAwareAction
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.vfs.VirtualFile
import com.intellij.openapi.wm.ToolWindow
import com.intellij.openapi.wm.ToolWindowFactory
import com.intellij.ui.components.JBLabel
import com.intellij.ui.content.ContentFactory
import com.intellij.ui.jcef.JBCefApp
import java.io.IOException
import javax.swing.SwingConstants

class CommentaryToolWindowFactory : ToolWindowFactory, DumbAware {
   override fun createToolWindowContent(project: Project, toolWindow: ToolWindow) {
      if (!JBCefApp.isSupported()) {
         val sorry = JBLabel("This IDE runs without its embedded browser (JCEF), which Commentary needs.", SwingConstants.CENTER)
         toolWindow.contentManager.addContent(ContentFactory.getInstance().createContent(sorry, null, false))
         return
      }
      val service = CommentaryService.of(project)
      val page = CommentaryPage(service::receive)
      val content = ContentFactory.getInstance().createContent(page.component, null, false)
      Disposer.register(content, page)
      toolWindow.contentManager.addContent(content)
      val actions = ActionManager.getInstance()
      toolWindow.setTitleActions(listOf("Commentary.Previous", "Commentary.Next", "Commentary.Back").map(actions::getAction))
      service.restore()
      service.attach(page)
   }
}

private fun open(project: Project, file: VirtualFile) {
   val service = CommentaryService.of(project)
   val path = file.toNioPath()
   try {
      service.open(path)
   }
   catch (e: CommentaryFormatException) {
      service.warn(path, e)
   }
   catch (e: IOException) {
      service.warn(path, e)
   }
}

class OpenAction : DumbAwareAction() {
   override fun actionPerformed(e: AnActionEvent) {
      val project = e.project ?: return
      val json = FileChooserDescriptorFactory.createSingleFileDescriptor("json").withTitle("Open Commentary")
      FileChooser.chooseFile(json, project, null) { open(project, it) }
   }

   override fun update(e: AnActionEvent) {
      e.presentation.isEnabled = e.project != null
   }

   override fun getActionUpdateThread() = ActionUpdateThread.BGT
}

class OpenFileAction : DumbAwareAction() {
   override fun actionPerformed(e: AnActionEvent) {
      open(e.project ?: return, e.getData(CommonDataKeys.VIRTUAL_FILE) ?: return)
   }

   override fun update(e: AnActionEvent) {
      val file = e.getData(CommonDataKeys.VIRTUAL_FILE)
      e.presentation.isEnabledAndVisible = e.project != null && file != null && file.isInLocalFileSystem && file.name.endsWith(".commentary.json")
   }

   override fun getActionUpdateThread() = ActionUpdateThread.BGT
}

abstract class MoveAction(private val by: Int) : DumbAwareAction() {
   override fun actionPerformed(e: AnActionEvent) {
      val service = CommentaryService.of(e.project ?: return)
      service.neighbour(by)?.let { service.goTo(it.id) }
   }

   override fun update(e: AnActionEvent) {
      e.presentation.isEnabled = e.project?.let { CommentaryService.of(it).neighbour(by) } != null
   }

   override fun getActionUpdateThread() = ActionUpdateThread.EDT
}

class NextAction : MoveAction(1)
class PreviousAction : MoveAction(-1)
class BackAction : MoveAction(0)
