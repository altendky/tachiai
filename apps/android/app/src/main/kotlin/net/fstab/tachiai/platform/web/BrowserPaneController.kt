package net.fstab.tachiai.platform.web

import android.webkit.WebView
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import java.net.URI
import net.fstab.tachiai.presentation.PaneId
import net.fstab.tachiai.provider.BrowserCommand
import net.fstab.tachiai.provider.ProviderAdapter
import net.fstab.tachiai.BuildConfig
import net.fstab.tachiai.core.BrowserPaneStatus
import net.fstab.tachiai.core.browserCommandPoll
import net.fstab.tachiai.core.browserPaneStatusText
import net.fstab.tachiai.core.render

// The pane's status lines and acknowledgment wait, as the shared core words and
// times them (#1382).
private fun BrowserPaneStatus.text(): String = browserPaneStatusText(this).render()
private val COMMAND_POLL = browserCommandPoll()

class BrowserPaneController internal constructor(
    private val adapter: ProviderAdapter,
) {
    private var webView: WebView? = null
    private var requestedUri: URI? = null
    private var recreate: (() -> Unit)? = null
    private var nextRequestId = 0L
    private var diagnosticEpoch = 0L
    private var diagnosticRequest = 0L
    private val pending = mutableMapOf<PaneId?, Long>()
    private var paneStatuses by mutableStateOf<Map<PaneId, String>>(emptyMap())

    var status by mutableStateOf(BrowserPaneStatus.Loading.text())
        private set

    internal var latestPopupEvent by mutableStateOf<PopupDiagnosticEvent?>(null)
        private set
    internal var lastPopupFailure by mutableStateOf<PopupDiagnosticEvent?>(null)
        private set
    private var latestPopupId = 0

    internal fun recordPopupEvent(event: PopupDiagnosticEvent) {
        logPopupEvent(event)
        if (event.popupId < latestPopupId) return
        latestPopupId = event.popupId
        latestPopupEvent = event
        if (event.kind == PopupEventKind.OPENED) {
            lastPopupFailure = null
        }
        if (event.kind.failure) lastPopupFailure = event
    }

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

    fun statusFor(pane: PaneId): String = paneStatuses[pane] ?: status

    fun execute(command: BrowserCommand, pane: PaneId? = null) {
        val requestId = ++nextRequestId
        pending[pane] = requestId
        val view = webView ?: run {
            updateStatus(pane, BrowserPaneStatus.SurfaceUnavailable.text())
            return
        }
        val uri = view.url?.let(::parseUri) ?: run {
            updateStatus(pane, BrowserPaneStatus.ControlsUnavailable.text())
            return
        }
        val requested = requestedUri ?: run {
            updateStatus(pane, BrowserPaneStatus.ControlsUnavailable.text())
            return
        }
        val targeted = pane?.let { adapter.scriptForPane(it, command, requestId, requested, uri) }
        val script = if (pane == null) adapter.scriptFor(command, requested, uri) else targeted?.send
        if (script == null) {
            updateStatus(pane, BrowserPaneStatus.ControlsUnavailable.text())
            return
        }
        view.evaluateJavascript(script) { result ->
            if (this.webView !== view || pending[pane] != requestId) return@evaluateJavascript
            if (result == "\"pending\"" && targeted?.poll != null) {
                updateStatus(pane, BrowserPaneStatus.AwaitingAcknowledgment.text())
                pollResult(view, pane, requestId, targeted.poll, COMMAND_POLL.attempts.toInt())
                return@evaluateJavascript
            }
            val outcome = result?.trim('"')
            updateStatus(pane, describeOutcome(outcome))
        }
    }

    private fun pollResult(view: WebView, pane: PaneId?, requestId: Long, script: String, remaining: Int) {
        view.postDelayed({
            if (this.webView !== view || pending[pane] != requestId) return@postDelayed
            view.evaluateJavascript(script) { result ->
                if (this.webView !== view || pending[pane] != requestId) return@evaluateJavascript
                if (result == null || result == "null") {
                    if (remaining > 1) pollResult(view, pane, requestId, script, remaining - 1)
                    else updateStatus(pane, BrowserPaneStatus.NotAcknowledged.text())
                } else {
                    updateStatus(pane, describeOutcome(result.trim('"')))
                }
            }
        }, COMMAND_POLL.intervalMs.toLong())
    }

    private fun updateStatus(pane: PaneId?, value: String) {
        if (pane == null) status = value else paneStatuses = paneStatuses + (pane to value)
    }

    private fun invalidateCommands() {
        diagnosticEpoch += 1
        pending.clear()
        paneStatuses = emptyMap()
    }

    private fun describeOutcome(outcome: String?): String = BrowserPaneStatus.Outcome(outcome).text()

    fun recover() {
        invalidateCommands()
        webView?.reload() ?: recreate?.invoke()
        status = BrowserPaneStatus.Reloading.text()
    }

    private fun parseUri(value: String): URI? = runCatching { URI(value) }.getOrNull()
}
