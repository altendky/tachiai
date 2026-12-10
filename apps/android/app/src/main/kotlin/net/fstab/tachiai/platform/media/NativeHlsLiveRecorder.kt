package net.fstab.tachiai.platform.media

import net.fstab.tachiai.platform.diagnostics.logTag
import net.fstab.tachiai.platform.diagnostics.diagnosticEventMessage
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.HlsRecorderInput
import net.fstab.tachiai.core.HlsRecorderRefresh
import net.fstab.tachiai.core.HlsRecorderState
import net.fstab.tachiai.core.hlsRecorderReferences
import net.fstab.tachiai.core.hlsRecorderReportDue
import net.fstab.tachiai.core.hlsRecorderRewrite
import android.util.Log
import androidx.media3.common.C
import java.net.URI

// #618: the HLS recorder for a live feed's rewind buffer. A live media playlist
// is a sliding window. This keeps the segments the provider has dropped in the
// playlist the player sees, while the feed's NativeLiveSegmentCache holds their
// bodies, so a held feed can sit further behind live than the provider allows.
// The rules and the recorder's state are the shared core's (#1375,
// hls_recorder_rewrite); this resolves segment references as the player does,
// keeps the state, publishes to the cache and logs.
internal class NativeHlsLiveRecorder(
    private val cache: NativeLiveSegmentCache,
    // Closed, text-free diagnostics: counts, sequence numbers and reasons only,
    // never a playlist or segment URL (they can carry tokens).
    private val log: (String) -> Unit = { Log.d(DiagnosticTag.LIVE_REWIND.logTag, it) },
    private val clockMs: () -> Long = { System.nanoTime() / 1_000_000 },
) {
    // Why listing retained segments stopped at the oldest one listed: the
    // core's HlsRecorderStop.
    internal enum class Stop {
        PREVIOUS_START, NOT_DECLARED, NOT_CACHED, HORIZON, DISCONTINUITY, SIZE, COUNT, SEQUENCE_START,
    }
    // What happened to history that does not join this refresh.
    internal enum class Reset { NONE, RESTARTED_SEQUENCE, NO_OVERLAP }
    internal data class Refresh(val rendition: Int, val providerSegments: Int, val providerCached: Int,
        val retained: Int, val retainedMs: Long, val firstSequence: Long, val discontinuitySequence: Long,
        val stop: Stop, val reset: Reset)
    // The last refresh, for tests and diagnostics.
    @Volatile var lastRefresh: Refresh? = null
        private set
    private var lastLogged: HlsRecorderRefresh? = null
    private var lastLoggedMs: Long? = null

    private val lock = Any()
    private var state = HlsRecorderState(emptyList(), null, 0L, 0)

    // Called with each media playlist's text after provider normalization.
    // Returns the text unchanged when it is not a supported live shape.
    fun rewrite(playlistUri: String, text: String): String = try {
        val references = hlsRecorderReferences(text)
        if (references == null) text else {
            val base = URI(playlistUri)
            val uris = references.map { reference -> base.resolve(reference).also { require(it.isAbsolute) }.toString() }
            synchronized(lock) { rewriteLocked(playlistUri, text, uris) } ?: text
        }
    } catch (_: Exception) { text }

    private fun rewriteLocked(key: String, text: String, uris: List<String>): String? {
        val result = hlsRecorderRewrite(HlsRecorderInput(state, key, text, uris, cache.cachedDeclared(),
            cache.retentionSpanMs()))
        state = result.state
        val publish = result.publish ?: return null
        // Listed segments are consecutive media sequence numbers.
        cache.publish(publish.segments.associate { segment ->
            URI(segment.uri) to NativeLiveSegmentCache.Segment(HLS_PERIOD, 0, C.TRACK_TYPE_DEFAULT, segment.rendition, 0,
                Math.multiplyExact(segment.startMs, 1000L), segment.startMs, segment.endMs, false, segment.sequence)
        }, publish.windowMs, rendition = key)
        result.refresh?.let(::report)
        return result.text
    }

    // Logged when the reason, rendition or reset changes, when the listed
    // history shrinks, and otherwise at most every 10 s (the core's rule).
    private fun report(refresh: HlsRecorderRefresh) {
        lastRefresh = Refresh(refresh.rendition, refresh.providerSegments, refresh.providerCached, refresh.retained,
            refresh.retainedMs, refresh.firstSequence, refresh.discontinuitySequence, Stop.valueOf(refresh.stop.name),
            Reset.valueOf(refresh.reset.name))
        val previous = lastLogged
        val now = clockMs()
        if (!hlsRecorderReportDue(previous, refresh, now, lastLoggedMs)) return
        lastLogged = refresh; lastLoggedMs = now
        val shrank = previous != null && refresh.retained < previous.retained
        val c = cache.diagnostics()
        // Two core lines (#1320): the refresh, then the cache.
        log(diagnosticEventMessage(DiagnosticTag.LIVE_REWIND, "REWRITE", DiagnosticKey.RENDITION to refresh.rendition,
            DiagnosticKey.PROVIDER_SEGMENTS to refresh.providerSegments, DiagnosticKey.PROVIDER_CACHED to refresh.providerCached,
            DiagnosticKey.RETAINED to refresh.retained, DiagnosticKey.RETAINED_MS to refresh.retainedMs,
            DiagnosticKey.FIRST_SEQ to refresh.firstSequence, DiagnosticKey.DISC_SEQ to refresh.discontinuitySequence,
            DiagnosticKey.STOP to Stop.valueOf(refresh.stop.name), DiagnosticKey.RESET to Reset.valueOf(refresh.reset.name),
            DiagnosticKey.SHRANK to shrank))
        log(diagnosticEventMessage(DiagnosticTag.LIVE_REWIND, "REWRITE_CACHE", DiagnosticKey.RENDITION to refresh.rendition,
            DiagnosticKey.CACHE_BYTES to c.bytes, DiagnosticKey.CACHE_BODIES to c.bodies, DiagnosticKey.SPAN_MS to c.spanMs,
            DiagnosticKey.BEHIND_MS to c.behindLiveMs, DiagnosticKey.RECORDED to c.recorded,
            DiagnosticKey.RECORD_SKIPPED to c.recordSkipped, DiagnosticKey.RECORD_FETCH_FAILED to c.recordFetchFailed,
            DiagnosticKey.RECORD_NOT_STORED to c.recordNotStored, DiagnosticKey.EVICTED_HORIZON to c.evictedByHorizon,
            DiagnosticKey.EVICTED_BYTES to c.evictedByBytes, DiagnosticKey.IN_FLIGHT to c.inFlight))
    }

    companion object {
        private const val HLS_PERIOD = "hls"
    }
}
