package net.fstab.tachiai.platform.media

import java.io.IOException
import java.net.URI
import java.util.concurrent.atomic.AtomicReference
import net.fstab.tachiai.core.dashAdmissionLimits
import net.fstab.tachiai.core.dashManifestLimits

// The shared core's limits on what one manifest may declare (#1276): media
// segments of one representation, distinct files of the whole manifest and
// their URLs' characters. The browser's player reads the same limits.
internal val DASH_ADMISSION = dashAdmissionLimits()

// The shared core's bounds on one manifest's document and loads (#1276):
// bytes, elements, depth, attributes, periods, representations, base URLs,
// key IDs and loads. The browser's player reads the same limits.
internal val DASH_MANIFEST = dashManifestLimits()

// The core's bounds on a player's manifest loads (#1276), counted when each
// request opens, as the browser's player counts them: a replay's (static)
// manifest at most staticLoads times in all, and a live (dynamic) one at
// most liveLoadsPerMinute times in any minute, since it refreshes for the
// whole session.
internal class DashManifestLoads(
    private val dynamic: Boolean,
    private val clockMs: () -> Long = { System.nanoTime() / 1_000_000 },
) {
    private var loads = 0
    private val recent = ArrayDeque<Long>()

    @Synchronized fun admit(): Boolean {
        if (!dynamic) return ++loads <= DASH_MANIFEST.staticLoads
        val now = clockMs()
        while (recent.isNotEmpty() && recent.first() <= now - 60_000) recent.removeFirst()
        if (recent.size >= DASH_MANIFEST.liveLoadsPerMinute) return false
        recent.addLast(now)
        return true
    }
}

// Exact declared files, not a CDN/directory wildcard. Keep one prior snapshot
// for chunks already selected when a live manifest refresh arrives. Files are
// kept as their URL text, which costs a third of a URI's memory; a request
// matches only the exact text its manifest declared.
internal class DeclaredDashMediaPolicy(
    private val manifest: URI,
    private val allowedMedia: (URI) -> Boolean,
) : AutoCloseable {
    private class Snapshot(val current: Set<String>, val previous: Set<String>, val closed: Boolean = false)
    private val snapshot = AtomicReference(Snapshot(emptySet(), emptySet()))

    fun allows(uri: URI): Boolean {
        val state = snapshot.get()
        if (state.closed) return false
        if (uri == manifest) return true
        val text = uri.toString()
        return text in state.current || text in state.previous
    }

    fun publish(uris: Collection<URI>) = publishDeclared(uris.map(URI::toString))

    // The declared files' URL text, each checked as a URI before any is published.
    fun publishDeclared(uris: Collection<String>) {
        if (uris.size !in 1..DASH_ADMISSION.files || uris.sumOf { it.length.toLong() } > DASH_ADMISSION.urlChars ||
            uris.any { it.length > 2048 || !allowedMedia(URI(it)) })
            throw IOException("Declared media refused")
        val next = uris.toHashSet()
        while (true) {
            val prior = snapshot.get()
            if (prior.closed) throw IOException("Declared media ended")
            if (snapshot.compareAndSet(prior, Snapshot(next, prior.current))) return
        }
    }

    override fun close() { snapshot.set(Snapshot(emptySet(), emptySet(), true)) }
}

// Android-free range seam. Checked arithmetic prevents a hostile index from
// wrapping a range or allocating an unbounded set of URLs.
internal fun declaredDashSegmentNumbers(first: Long, count: Long): LongRange {
    if (first < 0 || count !in 0..DASH_ADMISSION.segments.toLong()) throw IOException("Segment window refused")
    if (count == 0L) return LongRange.EMPTY
    val last = try { Math.addExact(first, count - 1) } catch (_: ArithmeticException) {
        throw IOException("Segment window refused")
    }
    return first..last
}
