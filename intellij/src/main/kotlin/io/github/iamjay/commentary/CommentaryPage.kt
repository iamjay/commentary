package io.github.iamjay.commentary

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.intellij.openapi.Disposable
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.application.ModalityState
import com.intellij.openapi.diagnostic.logger
import com.intellij.openapi.util.Disposer
import com.intellij.ui.jcef.JBCefBrowser
import com.intellij.ui.jcef.JBCefBrowserBase
import com.intellij.ui.jcef.JBCefJSQuery
import org.cef.browser.CefBrowser
import org.cef.browser.CefFrame
import org.cef.handler.CefLoadHandlerAdapter
import java.util.UUID
import javax.swing.JComponent

/** What draws the book. The messages are listed in web/commentary.js. */
interface CommentaryView : Disposable {
   fun send(type: String, fill: JsonObject.() -> Unit = {})
}

/** The shared web page in an embedded browser. */
class CommentaryPage(private val onMessage: (JsonObject) -> Unit) : CommentaryView {
   private val browser = JBCefBrowser()
   private val query = JBCefJSQuery.create(browser as JBCefBrowserBase)
   private val waiting = mutableListOf<String>()
   private var loaded = false
   private var disposed = false

   val component: JComponent get() = browser.component

   init {
      Disposer.register(this, browser)
      Disposer.register(browser, query)
      query.addHandler { text ->
         later { receive(text) }
         null
      }
      browser.jbCefClient.addLoadHandler(object : CefLoadHandlerAdapter() {
         override fun onLoadEnd(cef: CefBrowser, frame: CefFrame, status: Int) {
            if (!frame.isMain) return
            cef.executeJavaScript(
               "window.commentaryHost = { post: message => { const text = JSON.stringify(message); ${query.inject("text")} } };", cef.url, 0)
            later {
               loaded = true
               waiting.forEach(::run)
               waiting.clear()
            }
         }
      }, browser.cefBrowser)
      browser.loadHTML(html())
   }

   private fun later(action: () -> Unit) =
      ApplicationManager.getApplication().invokeLater({ if (!disposed) action() }, ModalityState.nonModal())

   private fun receive(text: String) = try {
      onMessage(JsonParser.parseString(text).asJsonObject)
   }
   catch (e: RuntimeException) {
      logger<CommentaryPage>().error("Bad message from the commentary page", e)
   }

   override fun send(type: String, fill: JsonObject.() -> Unit) {
      // Gson escapes the characters that JSON allows in a string and JavaScript does not.
      val script = "commentary.receive(${JsonObject().apply { addProperty("type", type) }.apply(fill)})"
      if (loaded) run(script) else waiting += script
   }

   private fun run(script: String) = browser.cefBrowser.executeJavaScript(script, browser.cefBrowser.url, 0)

   override fun dispose() {
      disposed = true
   }

   private fun html(): String {
      val nonce = UUID.randomUUID().toString()
      val policy = "default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-$nonce'"
      return resource("index.html")
         .replace("<!--csp-->", """<meta http-equiv="Content-Security-Policy" content="$policy">""")
         .replace(Regex("""<link rel="stylesheet" href="([^"]+)">""")) { "<style>${resource(it.groupValues[1])}</style>" }
         .replace(Regex("""<script src="([^"]+)"></script>""")) { """<script nonce="$nonce">${resource(it.groupValues[1])}</script>""" }
   }

   private fun resource(name: String) =
      checkNotNull(javaClass.getResourceAsStream("/web/$name")) { "The plugin was built without web/$name" }
         .use { it.readBytes().decodeToString() }
}
