package net.fstab.tachiai.platform.media

import android.os.Build
import android.os.SharedMemory
import net.fstab.tachiai.core.LiveCacheOperation
import net.fstab.tachiai.core.LiveCacheOutcome
import net.fstab.tachiai.core.LiveCacheWork
import net.fstab.tachiai.core.LiveDeclaredSegment
import net.fstab.tachiai.core.dashLiveWindowExtensionMs
import net.fstab.tachiai.core.liveCacheIndexApply
import net.fstab.tachiai.core.liveCacheIndexNew
import net.fstab.tachiai.core.liveCacheLimits
import java.net.URI
import java.nio.ByteBuffer
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

// #568: an in-memory rewind buffer for one live feed. It keeps the media this
// player fetched, plus segments of the rendition in use that would leave the
// provider's window before the player reaches them, so a held feed can sit
// further behind live than the provider allows. Bodies live in shared memory
// outside the Java heap (a direct buffer where that is unavailable),
// are bounded by time and bytes, are never written, exported or logged, and are
// discarded with the player. #618: it is provider-general. A format-specific
// recorder (the DASH manifest parser, or NativeHlsLiveRecorder) declares the
// segments; the span follows liveRewindSpanMs. The rules (#1375) and the
// declared-segment index with its selections (#1497) are the shared core's
// (LiveCacheIndex); this holds the bodies and the recording queue, and tells
// the index, by an id per URI, only what changed.
internal class NativeLiveSegmentCache(
    private val maxBytes: Long = LIVE_CACHE.maxBytes,
    // A segment this close to leaving the provider's window is fetched by the
    // cache if the player has not fetched it yet. A short window (Twitch's
    // ~30 s) is recorded once a segment is a quarter of the window old, so a
    // player near live has fetched it already and the queue has the rest of
    // the window to catch up.
    private val recordMarginMs: Long = LIVE_CACHE.recordMarginMs,
    // Two recordings at a time, so one slow response does not hold the queue
    // past a short window.
    private val executor: ExecutorService = Executors.newFixedThreadPool(LIVE_CACHE.recordingThreads) { task ->
        Thread(task, "native-live-segment-cache").apply { isDaemon = true }
    },
) : AutoCloseable {
    // What the manifest or playlist declared a URI to be. Times are on one
    // content clock per feed (Unix ms for DASH). HLS uses one period and
    // adaptation, with each media playlist as a rendition.
    internal data class Segment(
        val periodKey: String, val adaptationIndex: Int, val track: Int,
        val representationId: String, val bandwidth: Int,
        val startUs: Long, val absoluteStartMs: Long, val absoluteEndMs: Long, val initialization: Boolean,
        // HLS media sequence number, shared by every rendition; -1 for DASH.
        val sequence: Long = -1,
    )

    // A read of a cached body. Close it when done; an evicted body is freed
    // only after its last reader closes.
    internal class Lease(val body: ByteBuffer, private val release: () -> Unit) : AutoCloseable {
        private var closed = false
        override fun close() { if (!closed) { closed = true; release() } }
    }

    private class Stored(val size: Int, val memory: SharedMemory?, val buffer: ByteBuffer) {
        var readers = 0
        var dropped = false
        fun free() {
            // Shared memory exists only where it was created (API 27+).
            if (Build.VERSION.SDK_INT >= 27) memory?.let { SharedMemory.unmap(buffer); it.close() }
        }
    }

    // A declared URI's id in the core's index, and what it was declared as
    // (to send the index only new or changed declarations).
    private class Declared(val id: Long, val segment: Segment)

    private val lock = Any()
    private val index = liveCacheIndexNew(maxBytes, recordMarginMs)
    private val declared = HashMap<URI, Declared>()
    private val uris = HashMap<Long, URI>()
    private var nextId = 0L
    private val bodies = LinkedHashMap<URI, Stored>()
    private var storedBytes = 0L
    // Recordings in flight, with their ids: an id outlives a declaration that
    // leaves while it is recorded, and returns if the URI is declared again.
    private val inFlight = HashMap<URI, Long>()
    // Closed counters for diagnostics; no identifiers.
    private var recordedCount = 0L
    private var recordSkipped = 0L
    private var recordFetchFailed = 0L
    private var recordNotStored = 0L
    private var evictedByHorizon = 0L
    private var evictedByBytes = 0L
    // The provider's window as last published.
    private var providerWindowMs = 0L
    // #618: the feed's current distance behind live, from its player.
    @Volatile private var behindLiveMs = 0L
    @Volatile private var fetcher: ((URI) -> Unit)? = null
    @Volatile private var closed = false

    val bytes: Long get() = synchronized(lock) { storedBytes }

    // Recording outcomes: recorded; skipped because the segment was no longer
    // declared when its turn came; the fetch failed (network, HTTP, admission
    // or cancellation); or it completed but was not kept (no longer declared,
    // evicted on arrival, or an incomplete body).
    internal data class Diagnostics(val bytes: Long, val bodies: Int, val spanMs: Long, val behindLiveMs: Long,
        val recorded: Long, val recordSkipped: Long, val recordFetchFailed: Long, val recordNotStored: Long,
        val evictedByHorizon: Long, val evictedByBytes: Long, val inFlight: Int)

    // Counts and sizes only, for closed diagnostics.
    fun diagnostics(): Diagnostics = synchronized(lock) {
        Diagnostics(storedBytes, bodies.size, liveRewindSpanMs(providerWindowMs, behindLiveMs), behindLiveMs,
            recordedCount, recordSkipped, recordFetchFailed, recordNotStored, evictedByHorizon, evictedByBytes,
            inFlight.size)
    }

    // The player supplies its own bounded, policy-checked media transport.
    fun attach(fetch: (URI) -> Unit) { fetcher = fetch }

    // The player reports how far behind live it is; the next refresh resizes.
    fun setBehindLiveMs(value: Long) { behindLiveMs = value.coerceAtLeast(0) }

    // How much history to keep behind the newest declared media.
    fun retentionSpanMs(): Long = synchronized(lock) { liveRewindSpanMs(providerWindowMs, behindLiveMs) }

    // How far beyond a provider window of this size the manifest may reach.
    fun retentionBeyondWindowMs(windowMs: Long): Long =
        liveRewindSpanMs(windowMs, behindLiveMs) - maxOf(0L, windowMs)

    // How far a live DASH manifest's window of this size is widened (the
    // core's dash_live_window_extension_ms): the retention beyond it and slack.
    fun windowExtensionMs(windowMs: Long): Long = dashLiveWindowExtensionMs(windowMs, behindLiveMs)

    // Called by the recorder with every URI it declared this refresh. A
    // recorder that declares one rendition per refresh (HLS) names it, so other
    // renditions' declarations stay until they age out.
    fun publish(segments: Map<URI, Segment>, windowMs: Long, rendition: String? = null) {
        val work = synchronized(lock) {
            if (closed) return
            providerWindowMs = maxOf(0L, windowMs)
            val departed = declared.entries.filter { it.key !in segments }.map { it.value.id }
            val added = ArrayList<LiveDeclaredSegment>()
            for ((uri, segment) in segments) {
                val known = declared[uri]
                if (known?.segment == segment) continue
                val id = known?.id ?: inFlight[uri] ?: nextId++
                declared[uri] = Declared(id, segment)
                uris[id] = uri
                added += LiveDeclaredSegment(id, segment.periodKey, segment.adaptationIndex, segment.track,
                    segment.representationId, segment.bandwidth, segment.startUs, segment.absoluteStartMs,
                    segment.absoluteEndMs, segment.initialization, segment.sequence)
            }
            val outcome = applyLocked(LiveCacheOperation.Publish(added, departed, windowMs, rendition, behindLiveMs,
                fetcher != null)) as LiveCacheOutcome.Work
            workLocked(outcome.work)
        }
        work.forEach { (uri, id) -> schedule(uri, id) }
    }

    // Leases a cached body; noting it as the player's own request.
    fun lease(uri: URI, player: Boolean): Lease? = synchronized(lock) {
        if (closed) return null
        if (player) notePlayerLocked(uri)
        val stored = bodies[uri] ?: return null
        stored.readers++
        Lease(stored.buffer.duplicate().asReadOnlyBuffer().also { it.position(0).limit(stored.size) }) {
            synchronized(lock) { stored.readers--; if (stored.dropped && stored.readers == 0) stored.free() }
        }
    }

    fun notePlayerRequest(uri: URI) { synchronized(lock) { if (!closed) notePlayerLocked(uri) } }

    fun accepts(uri: URI): Boolean = synchronized(lock) { !closed && uri in declared }

    fun cached(uri: URI): Boolean = synchronized(lock) { !closed && uri in bodies }

    // The declared URIs whose bodies are cached, as declared.
    fun cachedDeclared(): List<String> = synchronized(lock) {
        if (closed) emptyList() else declared.keys.filter { it in bodies }.map(URI::toString)
    }

    // #711: while the feed plays older than (or within 10 s of) the start of
    // the provider's window, the rendition recorded for this track type; the
    // player stays on it. Null near live, where adaptive selection is free.
    fun recordedRendition(trackType: Int): NativeRecordedRendition? = synchronized(lock) {
        if (closed) return null
        val outcome = applyLocked(LiveCacheOperation.RecordedRendition(trackType, behindLiveMs))
        (outcome as LiveCacheOutcome.Rendition).rendition?.let { NativeRecordedRendition(it.id, it.bandwidth) }
    }

    fun put(uri: URI, body: ByteArray) {
        if (body.isEmpty() || body.size > maxBytes) return
        synchronized(lock) { if (closed || uri !in declared || uri in bodies) return }
        val stored = store(body)
        synchronized(lock) {
            val id = declared[uri]?.id
            if (closed || id == null || uri in bodies) { stored.free(); return }
            val outcome = applyLocked(LiveCacheOperation.Stored(id, body.size.toLong(), behindLiveMs))
                as LiveCacheOutcome.Stored
            if (!outcome.kept) { stored.free(); return }
            bodies[uri] = stored
            storedBytes += body.size
            workLocked(outcome.work)
        }
    }

    private fun store(body: ByteArray): Stored {
        if (Build.VERSION.SDK_INT >= 27) {
            val memory = SharedMemory.create(null, body.size)
            try {
                val writable = memory.mapReadWrite()
                try { writable.put(body) } finally { SharedMemory.unmap(writable) }
                return Stored(body.size, memory, memory.mapReadOnly())
            } catch (error: Throwable) { memory.close(); throw error }
        }
        return Stored(body.size, null, ByteBuffer.allocateDirect(body.size).put(body).also { it.flip() })
    }

    private fun dropLocked(stored: Stored) {
        storedBytes -= stored.size
        stored.dropped = true
        if (stored.readers == 0) stored.free()
    }

    // Start times (µs within the period) of cached segments of the rendition in
    // use for this adaptation set. The manifest keeps only these past the
    // provider's window.
    fun cachedStartsUs(periodKey: String, adaptationIndex: Int): Set<Long> = synchronized(lock) {
        if (closed) return emptySet()
        (applyLocked(LiveCacheOperation.CachedStarts(periodKey, adaptationIndex)) as LiveCacheOutcome.Starts)
            .startsUs.toSet()
    }

    // A period the provider dropped stays only while everything the player
    // would need from it is cached.
    fun periodRetainable(periodKey: String): Boolean = synchronized(lock) {
        !closed && (applyLocked(LiveCacheOperation.PeriodRetainable(periodKey)) as LiveCacheOutcome.Retainable)
            .retainable
    }

    override fun close() {
        synchronized(lock) {
            if (closed) return
            closed = true
            bodies.values.forEach(::dropLocked)
            bodies.clear(); declared.clear(); uris.clear(); inFlight.clear(); storedBytes = 0
            index.close()
        }
        fetcher = null
        executor.shutdownNow()
    }

    private fun notePlayerLocked(uri: URI) {
        val id = declared[uri]?.id ?: return
        applyLocked(LiveCacheOperation.PlayerRequest(id))
    }

    private fun applyLocked(operation: LiveCacheOperation): LiveCacheOutcome =
        liveCacheIndexApply(index, listOf(operation)).single()

    // Drops the bodies the index evicted, forgets what it no longer declares
    // and returns the recordings it asked for, now in flight.
    private fun workLocked(work: LiveCacheWork): List<Pair<URI, Long>> {
        fun evict(id: Long) { uris[id]?.let(bodies::remove)?.let(::dropLocked) }
        work.evictedByHorizon.forEach { evict(it); evictedByHorizon++ }
        // Over the byte cap, the oldest media by content time goes first, not
        // by arrival: backfill records older segments after newer ones (#618).
        work.evictedByBytes.forEach { evict(it); evictedByBytes++ }
        for (id in work.forgotten) {
            val uri = uris.remove(id) ?: continue
            if (declared[uri]?.id == id) declared.remove(uri)
        }
        return work.record.mapNotNull { id -> uris[id]?.let { uri -> inFlight[uri] = id; uri to id } }
    }

    private fun schedule(uri: URI, id: Long) {
        try {
            executor.execute {
                var skipped = false
                var failed = false
                // A segment that left the manifest while queued is no longer
                // declared media: don't even ask for it (#618).
                try { if (!closed && accepts(uri)) fetcher?.invoke(uri) else skipped = true }
                catch (_: Exception) { failed = true /* A missed recording only narrows the window. */ }
                finally { synchronized(lock) {
                    if (inFlight.remove(uri) != null && !closed) applyLocked(LiveCacheOperation.RecordingDone(id))
                    when {
                        uri in bodies -> recordedCount++
                        skipped -> recordSkipped++
                        failed -> recordFetchFailed++
                        else -> recordNotStored++
                    }
                } }
            }
        } catch (_: RejectedExecutionException) { synchronized(lock) {
            if (inFlight.remove(uri) != null && !closed) applyLocked(LiveCacheOperation.RecordingDone(id))
        } }
    }
}

private val LIVE_CACHE = liveCacheLimits()
