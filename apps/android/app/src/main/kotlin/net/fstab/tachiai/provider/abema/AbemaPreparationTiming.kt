package net.fstab.tachiai.provider.abema

import java.util.concurrent.atomic.AtomicBoolean
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.platform.diagnostics.diagnosticEventMessage

// Closed phase names for one isolated ABEMA runtime operation. Each marker is a
// fixed phase, an optional closed public-bundle slot and elapsed milliseconds
// since the operation's preparation began, as the shared core's line (#1330):
// `BUNDLE_READY asset=APPLICATION elapsedMs=812`. No identifier, URL, account,
// route, request or response detail is ever part of a marker.
internal enum class AbemaPreparationPhase {
    OWNER_READ, ACCOUNT_ACQUIRED, ROUTE_LEASED,
    BUNDLE_CACHE_HIT, BUNDLE_CACHE_MISS, BUNDLE_DOWNLOADED, BUNDLE_VERIFIED, BUNDLE_READY, BUNDLES_READY,
    FILES_PREPARED, ROUTE_INSTALLED, WEBVIEW_CREATED, PAGE_STARTED, PAGE_LOADED, FIRST_PROVIDER_REQUEST,
}

internal class AbemaPreparationTiming(private val clockMs: () -> Long, private val sink: (String) -> Unit) {
    private val startedMs = clockMs()
    private val firstProviderRequest = AtomicBoolean()

    fun mark(phase: AbemaPreparationPhase, asset: AbemaPublicBundleAsset? = null) {
        val elapsed = (clockMs() - startedMs).coerceAtLeast(0)
        runCatching { sink(diagnosticEventMessage(DiagnosticTag.ABEMA_PREPARATION, phase,
            DiagnosticKey.ASSET to asset, DiagnosticKey.ELAPSED_MS to elapsed)) }
    }

    fun providerRequest() {
        if (firstProviderRequest.compareAndSet(false, true)) mark(AbemaPreparationPhase.FIRST_PROVIDER_REQUEST)
    }

    override fun toString() = "AbemaPreparationTiming(elapsed only)"

    companion object {
        val NONE = AbemaPreparationTiming({ 0L }) {}
    }
}
