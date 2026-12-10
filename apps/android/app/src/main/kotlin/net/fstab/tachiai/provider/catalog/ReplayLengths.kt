package net.fstab.tachiai.provider.catalog

import net.fstab.tachiai.core.ReplayLength
import net.fstab.tachiai.core.ReplayLengthCandidate
import net.fstab.tachiai.core.ReplayLengthOutcome
import net.fstab.tachiai.core.ReplayLengthRetry
import net.fstab.tachiai.core.replayLengthAccepted
import net.fstab.tachiai.core.replayLengthFinish
import net.fstab.tachiai.core.replayLengthLimits
import net.fstab.tachiai.core.replayLengthNext
import net.fstab.tachiai.feature.connections.page
import net.fstab.tachiai.presentation.coreKey

// Real replay lengths of listed broadcasts (#672), which a provider may list
// with their scheduled span. Display metadata only, kept in memory for the app
// process, so the picker's Episodes and the provider screen's Browse episodes
// share what either has read. Thread-safe.
// How many lengths are kept, and how ABEMA's are read: the shared core's (#1382).
internal val REPLAY_LENGTH_LIMITS = replayLengthLimits()

internal class ReplayLengthCache(private val capacity: Int = REPLAY_LENGTH_LIMITS.cachedLengths) {
    private val known = object : LinkedHashMap<CatalogResource, Long>(64, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<CatalogResource, Long>) = size > capacity
    }
    operator fun get(resource: CatalogResource): Long? = synchronized(known) { known[resource] }
    // The entry with its known length in place of its listed duration.
    fun withLength(entry: CatalogEntry): CatalogEntry = get(entry.resource)?.let { entry.copy(durationSeconds = it) } ?: entry
    // Keeps only lengths that were asked for and are valid display durations
    // (the shared core's rule, #991).
    fun record(asked: Collection<CatalogResource>, found: Map<CatalogResource, Long>) {
        val lengths = found.entries.toList()
        val kept = replayLengthAccepted(asked.map { it.coreKey() }, lengths.map { ReplayLength(it.key.coreKey(), it.value) })
        synchronized(known) { for (index in kept) known[lengths[index].key] = lengths[index].value }
    }
    companion object { val session = ReplayLengthCache() }
}

// One listing owner's length requests: a page of listed broadcasts at a time,
// each tried once until the listing is reloaded. A broadcast without a length
// (live, upcoming or unreadable) keeps its span. Not thread-safe; the owner
// serializes calls.
internal class ReplayLengthRequests(val cache: ReplayLengthCache) {
    private val tried = mutableSetOf<CatalogResource>()
    // A reloaded listing tries its broadcasts again.
    fun reset() = tried.clear()
    // One broadcast is tried again, for example after Refresh metadata.
    fun retry(resource: CatalogResource) { tried -= resource }
    // The next request, marked tried: up to REPLAY_LENGTH_LIMIT listed
    // broadcasts without a known length (the shared core's choice, #991).
    fun next(entries: List<CatalogEntry>): List<CatalogResource> {
        val resources = entries.map { it.resource }
        val candidates = resources.map { ReplayLengthCandidate(it.coreKey(), cache[it] != null, it in tried) }
        return replayLengthNext(candidates).map { resources[it] }.also { tried += it }
    }
    // Records a request's outcome; result is null when it never reached the
    // provider, and current is false once it was cancelled. Returns true when
    // the owner can ask for the listing's next page of broadcasts. Which
    // broadcasts are tried again is the shared core's rule (#991).
    fun finished(asked: List<CatalogResource>, result: CatalogResult<Map<CatalogResource, Long>>?, current: Boolean): Boolean {
        val outcome = when (result) {
            null -> ReplayLengthOutcome.NotSent
            is CatalogResult.Value -> { cache.record(asked, result.value); ReplayLengthOutcome.Read }
            is CatalogResult.Failure -> ReplayLengthOutcome.Failed(result.reason.page())
        }
        val finish = replayLengthFinish(outcome, current)
        when (finish.retry) {
            ReplayLengthRetry.STAY_TRIED -> {}
            // A cancelled request may have returned only part of its page.
            ReplayLengthRetry.UNKNOWN -> tried -= asked.filter { cache[it] == null }.toSet()
            ReplayLengthRetry.ALL -> tried -= asked.toSet()
        }
        return finish.nextPage
    }
}
