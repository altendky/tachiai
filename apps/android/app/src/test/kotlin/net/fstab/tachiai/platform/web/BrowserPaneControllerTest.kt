package net.fstab.tachiai.platform.web

import android.app.Application
import android.webkit.ValueCallback
import android.webkit.WebView
import java.net.URI
import net.fstab.tachiai.BuildConfig
import net.fstab.tachiai.feature.presentation.ABEMA_SUMO_REPLAY_URL
import net.fstab.tachiai.provider.BrowserCommand
import net.fstab.tachiai.provider.ProviderAdapter
import net.fstab.tachiai.provider.abema.AbemaAdapter
import org.junit.Assert.assertEquals
import org.junit.Test

// Every command has a script, so each reaches the page.
private object CommandAdapter : ProviderAdapter by AbemaAdapter {
    override fun scriptFor(command: BrowserCommand, requestedUri: URI, currentUri: URI): String = "send:$command"
}

class BrowserPaneControllerTest {
    private class TestWebView : WebView(Application()) {
        val callbacks = mutableListOf<ValueCallback<String>>()
        override fun getUrl(): String = ABEMA_SUMO_REPLAY_URL
        override fun evaluateJavascript(script: String, resultCallback: ValueCallback<String>?) {
            if (resultCallback != null) callbacks += resultCallback
        }
    }

    private fun controller(view: TestWebView): BrowserPaneController =
        BrowserPaneController(CommandAdapter).apply {
            attach(view, URI(ABEMA_SUMO_REPLAY_URL))
            pageReady()
        }

    @Test
    fun `newer commands suppress old callbacks`() {
        val view = TestWebView()
        val controller = controller(view)
        controller.execute(BrowserCommand.PLAY)
        controller.execute(BrowserCommand.PAUSE)
        view.callbacks[1].onReceiveValue("\"paused\"")
        view.callbacks[0].onReceiveValue("\"playing\"")
        assertEquals("Paused", controller.status)
    }

    @Test
    fun `navigation and detach invalidate callbacks`() {
        val view = TestWebView()
        val controller = controller(view)
        controller.execute(BrowserCommand.PLAY)
        controller.pageLoading()
        view.callbacks[0].onReceiveValue("\"play requested\"")
        assertEquals("Loading provider page", controller.status)
        controller.execute(BrowserCommand.PAUSE)
        controller.detach(view)
        view.callbacks[1].onReceiveValue("\"paused\"")
        assertEquals("Loading provider page", controller.status)
    }

    @Test
    fun `diagnostic reads obey build policy and invalidate stale callbacks`() {
        val view = TestWebView()
        val controller = controller(view)
        var result = "unset"
        if (!BuildConfig.DEBUG) {
            var scriptsRequested = 0
            repeat(2) {
                controller.evaluatePlaybackDiagnostic({ _, _ -> scriptsRequested++; "read" }) { result = it ?: "null" }
                controller.pageLoading()
            }
            assertEquals(0, scriptsRequested)
            assertEquals(0, view.callbacks.size)
            assertEquals("unset", result)
            return
        }
        controller.evaluatePlaybackDiagnostic({ _, _ -> "read" }) { result = it ?: "null" }
        controller.pageLoading()
        view.callbacks[0].onReceiveValue("old document")
        assertEquals("unset", result)
        controller.evaluatePlaybackDiagnostic({ _, _ -> "read" }) { result = it ?: "null" }
        controller.evaluatePlaybackDiagnostic({ _, _ -> "read" }) { result = it ?: "null" }
        view.callbacks[2].onReceiveValue("new")
        view.callbacks[1].onReceiveValue("old")
        assertEquals("new", result)
    }
}
