package net.fstab.tachiai.platform.web

import android.os.SystemClock
import android.util.Log
import net.fstab.tachiai.BuildConfig
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.platform.NATIVE_HOST_LIMITS
import net.fstab.tachiai.platform.diagnostics.diagnosticMessage
import net.fstab.tachiai.platform.diagnostics.logTag
import net.fstab.tachiai.provider.BrowserResourceCategory

internal enum class ResourceEventKind { REQUEST_OBSERVED, NETWORK_ERROR, HTTP_ERROR, LIMIT_REACHED }

// No request/response objects, URLs, strings from the provider, or success claims.
internal data class ResourceDiagnosticEvent(
    val popupId: Int,
    val kind: ResourceEventKind,
    val category: BrowserResourceCategory?,
    val elapsedMs: Long,
    val platformCode: Int? = null,
) {
    init {
        require(popupId > 0 && elapsedMs >= 0)
        require((category == null) == (kind == ResourceEventKind.LIMIT_REACHED))
        require((platformCode != null) == (kind == ResourceEventKind.NETWORK_ERROR || kind == ResourceEventKind.HTTP_ERROR))
    }

    // The shared core's closed line (#1330).
    fun fixedMessage(): String = diagnosticMessage(DiagnosticTag.BROWSER_RESOURCE, DiagnosticKey.POPUP to popupId,
        DiagnosticKey.EVENT to kind, DiagnosticKey.ELAPSED_MS to elapsedMs, DiagnosticKey.CATEGORY to category,
        DiagnosticKey.CODE to platformCode)
}

internal class BrowserResourceDiagnostics(
    private val popupId: Int,
    enabled: Boolean,
    debug: Boolean = BuildConfig.DEBUG,
    private val clock: () -> Long = SystemClock::elapsedRealtime,
    private val sink: (String) -> Unit = { Log.d(DiagnosticTag.BROWSER_RESOURCE.logTag, it) },
) {
    private val enabled = enabled && debug
    private val openedAt = if (this.enabled) clock() else 0L
    private val budget = NativeDiagnosticBudget<Triple<ResourceEventKind, BrowserResourceCategory, Int?>>(NATIVE_HOST_LIMITS.browserResourceEvents)
    private var closed = false

    // shouldInterceptRequest runs off the UI thread; synchronize both the budget
    // and close guard. No post captures a provider URL or accumulates a queue.
    @Synchronized
    fun record(category: BrowserResourceCategory?, kind: ResourceEventKind, code: Int? = null) {
        if (!enabled || closed || category == null) return
        val event = ResourceDiagnosticEvent(popupId, kind, category, (clock() - openedAt).coerceAtLeast(0), code)
        if (budget.admit(Triple(kind, category, code))) sink(event.fixedMessage())
        if (budget.takeLimitMarker()) {
            sink(ResourceDiagnosticEvent(popupId, ResourceEventKind.LIMIT_REACHED, null, event.elapsedMs).fixedMessage())
        }
    }

    @Synchronized
    fun close() { closed = true }
}
