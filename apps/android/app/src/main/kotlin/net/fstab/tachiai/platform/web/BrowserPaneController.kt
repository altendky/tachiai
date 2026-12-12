package net.fstab.tachiai.platform.web

import android.webkit.WebView
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.net.URI
import net.fstab.tachiai.provider.BrowserCommand
import net.fstab.tachiai.provider.ProviderAdapter
import net.fstab.tachiai.BuildConfig
import net.fstab.tachiai.core.BrowserPaneStatus
import net.fstab.tachiai.core.browserPaneStatusText
import net.fstab.tachiai.core.render

// The pane's status lines, as the shared core words them (#1382).
private fun BrowserPaneStatus.text(): String = browserPaneStatusText(this).render()

class BrowserPaneController internal constructor(
    private val adapter: ProviderAdapter,
) {
    private var webView: WebView? = null
    private var requestedUri: URI? = null
    private var recreate: (() -> Unit)? = null
    private var nextRequestId = 0L
    private var diagnosticEpoch = 0L
    private var diagnosticRequest = 0L
    private var pending: Long? = null

    var status by mutableStateOf(BrowserPaneStatus.Loading.text())
        private set

    internal fun attach(webView: WebView, requestedUri: URI) {
        invalidateCommands()
        this.webView = webView
        this.requestedUri = requestedUri
    }

    internal fun detach(webView: WebView) {
        if (this.webView === webView) {
            invalidateCommands()
            this.webView = null
            requestedUri = null
        }
    }

    internal fun setRecreate(block: (() -> Unit)?) {
        recreate = block
    }

    internal fun pageReady() {
        status = BrowserPaneStatus.Ready.text()
    }

    internal fun pageLoading() {
        invalidateCommands()
        status = BrowserPaneStatus.Loading.text()
    }

    internal fun pageFailed(detail: String) {
        invalidateCommands()
        status = BrowserPaneStatus.Failed(detail).text()
    }

    internal fun rendererGone() {
        status = BrowserPaneStatus.RendererGone.text()
    }

    internal fun pause() = webView?.onPause()

    internal fun resume() = webView?.onResume()

    // Debug feature only. The adapter and caller both validate the playback route;
    // no native bridge or browser-debugging endpoint is exposed to provider pages.
    internal fun evaluatePlaybackDiagnostic(
        scriptFor: (URI, URI) -> String?,
        onResult: (String?) -> Unit,
    ) {
        if (!BuildConfig.DEBUG) return
        val view = webView ?: return
        val requested = requestedUri ?: return
        val current = view.url?.let(::parseUri) ?: return
        if (!adapter.isDiagnosticRouteAllowed(current)) return
        val script = scriptFor(requested, current) ?: return
        val epoch = diagnosticEpoch
        val ticket = ++diagnosticRequest
        view.evaluateJavascript(script) { result ->
            if (webView === view && diagnosticEpoch == epoch && diagnosticRequest == ticket &&
                view.url?.let(::parseUri) == current) {
                onResult(result?.takeIf { it.length <= 8192 })
            }
        }
    }

    fun execute(command: BrowserCommand) {
        val requestId = ++nextRequestId
        pending = requestId
        val view = webView ?: run {
            status = BrowserPaneStatus.SurfaceUnavailable.text()
            return
        }
        val uri = view.url?.let(::parseUri) ?: run {
            status = BrowserPaneStatus.ControlsUnavailable.text()
            return
        }
        val requested = requestedUri ?: run {
            status = BrowserPaneStatus.ControlsUnavailable.text()
            return
        }
        val script = adapter.scriptFor(command, requested, uri) ?: run {
            status = BrowserPaneStatus.ControlsUnavailable.text()
            return
        }
        view.evaluateJavascript(script) { result ->
            if (this.webView !== view || pending != requestId) return@evaluateJavascript
            status = describeOutcome(result?.trim('"'))
        }
    }

    private fun invalidateCommands() {
        diagnosticEpoch += 1
        pending = null
    }

    private fun describeOutcome(outcome: String?): String = BrowserPaneStatus.Outcome(outcome).text()

    fun recover() {
        invalidateCommands()
        webView?.reload() ?: recreate?.invoke()
        status = BrowserPaneStatus.Reloading.text()
    }

    private fun parseUri(value: String): URI? = runCatching { URI(value) }.getOrNull()
}
