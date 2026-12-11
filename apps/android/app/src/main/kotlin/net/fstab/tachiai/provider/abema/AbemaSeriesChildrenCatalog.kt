package net.fstab.tachiai.provider.abema

import java.util.UUID
import java.util.concurrent.atomic.AtomicReference
import net.fstab.tachiai.core.AbemaReplayLengthRead
import net.fstab.tachiai.core.AbemaReplayLengthRunEvent
import net.fstab.tachiai.core.AbemaReplayLengthRunsResult
import net.fstab.tachiai.core.AbemaSeriesRequest
import net.fstab.tachiai.core.AbemaSeriesStep
import net.fstab.tachiai.core.CatalogResourceKey
import net.fstab.tachiai.core.abemaReplayLengthRunsApply
import net.fstab.tachiai.core.abemaReplayLengthRunsStart
import net.fstab.tachiai.core.abemaSeriesRequest
import net.fstab.tachiai.core.abemaSeriesStep
import net.fstab.tachiai.feature.connections.page
import net.fstab.tachiai.presentation.coreKey
import net.fstab.tachiai.provider.catalog.*

// Only explicit series children; public/account discovery remains with its
// delegate. No collection is resolved into an implicit playable episode.
internal class AbemaSeriesChildrenCatalog(
    private val delegate: ProviderCatalog,
    private val transportFactory: ((canRequest: () -> Boolean) -> AbemaSeriesTransport)?,
    private val canPublish: () -> Boolean = { true },
    // Replay lengths of listed finished broadcasts (#672), on the same runtime.
    private val replayTransportFactory: ((canRequest: () -> Boolean) -> AbemaReplayLengthTransport)? = null,
) : ProviderCatalog by delegate {
    init { require(delegate.providerId.value == "abema" && net.fstab.tachiai.presentation.validProviderInstanceId(delegate.instanceId)) }
    // A continuation the shared core planned (#991), bound to its parent.
    private class Cursor(val parent: CatalogResource, val request: AbemaSeriesRequest,
        val revision: Long, val seen: List<CatalogResourceKey>, val groups: List<AbemaSeriesGroup>)
    private val lock = Any()
    private val operation = Any()
    private val active = AtomicReference<AbemaSeriesTransport?>()
    private val replayActive = AtomicReference<AbemaReplayLengthTransport?>()
    private val cursors = linkedMapOf<String, Cursor>()
    private var revision = 0L
    @Volatile private var closed = false
    @Volatile private var poisoned = false
    companion object { private val retained = java.util.concurrent.ConcurrentLinkedQueue<Any>() }
    private fun admitted(local: Long) = !closed && !poisoned && synchronized(lock) { revision == local }
    private fun current(local: Long) = admitted(local) &&
        (try { canPublish() } catch (_: Throwable) { false }) && admitted(local)
    private fun clear() = synchronized(lock) { revision++; cursors.clear() }
    override fun capabilities(): CatalogCapabilities {
        val base = delegate.capabilities()
        val local = synchronized(lock) { revision }
        val access = if (transportFactory != null && current(local)) CatalogAccess.AVAILABLE else CatalogAccess.NOT_VERIFIED
        return base.copy(children = if (current(local) && (transportFactory != null || base.children == CatalogAccess.AVAILABLE))
            CatalogAccess.AVAILABLE else CatalogAccess.NOT_VERIFIED,
            childrenTitle = "Browse", childrenHeadingPrefix = "From",
            childCapabilities = base.childCapabilities.filterNot { it.kind in setOf("series", "season") && it.intent == CatalogIntent.COLLECTION }
                .map { if (base.children == CatalogAccess.AVAILABLE) it else it.copy(access = base.children) } +
                listOf("series", "season").map { ABEMA_CATALOG_LABELS.children(it, access) })
    }
    override fun browse(query: CatalogQuery): CatalogResult<CatalogPage> {
        val parent = query.parent ?: run { clear(); return delegate.browse(query) }
        if (parent.providerId != providerId || parent.kind !in setOf("series", "season") || parent.intent != CatalogIntent.COLLECTION) {
            clear(); return delegate.browse(query)
        }
        // The shared core checks the parent, its season and the group (#991).
        if (query.collectionId != null || query.search != null || abemaSeriesRequest(parent.coreKey(), query.group, null) == null)
            return CatalogResult.Failure(CatalogFailure.INVALID_INPUT)
        return synchronized(operation) {
            val local = synchronized(lock) { revision }
            if (!current(local)) { clear(); return@synchronized CatalogResult.Failure(CatalogFailure.ACCESS_REQUIRED) }
            val factory = transportFactory ?: return@synchronized CatalogResult.Failure(CatalogFailure.NOT_VERIFIED)
            val saved = synchronized(lock) {
                if (query.cursor == null) { cursors.clear(); null }
                else cursors.remove(query.cursor)
            }
            if (query.cursor != null && (saved == null || saved.parent != parent || saved.revision != local))
                return@synchronized CatalogResult.Failure(CatalogFailure.INVALID_INPUT)
            // ABEMA's own series page lists each episode group newest first (#622),
            // so every surface uses that order whatever the generic query asks.
            val request = abemaSeriesRequest(parent.coreKey(), query.group, saved?.request)
                ?: return@synchronized CatalogResult.Failure(CatalogFailure.INVALID_INPUT)
            var transport: AbemaSeriesTransport? = null
            var cleanup = true
            val result = try {
                transport = factory { current(local) }
                active.set(transport)
                if (!current(local)) CatalogResult.Failure(CatalogFailure.ACCESS_REQUIRED) else transport.fetch(request.page())
            } catch (_: Throwable) { CatalogResult.Failure(CatalogFailure.TEMPORARY) }
            finally {
                try { transport?.close() } catch (_: Throwable) {
                    cleanup = false; poisoned = true; closed = true; clear()
                    retained.add(this); transport?.let(retained::add)
                }
                if (cleanup) active.compareAndSet(transport, null)
            }
            if (!cleanup) return@synchronized CatalogResult.Failure(CatalogFailure.TEMPORARY)
            if (!current(local)) { clear(); return@synchronized CatalogResult.Failure(CatalogFailure.ACCESS_REQUIRED) }
            val page = when (result) {
                is CatalogResult.Failure -> return@synchronized result
                is CatalogResult.Value -> result.value
            }
            // The shared core checks the answer, drops rows already shown (a
            // newest-first group can gain items between pages, as a new
            // broadcast during a tournament) and plans the continuation (#991).
            val step = when (val planned = abemaSeriesStep(request, page.answer(), saved?.seen.orEmpty())) {
                is AbemaSeriesStep.Refused -> { clear(); return@synchronized CatalogResult.Failure(planned.failure.catalog()) }
                is AbemaSeriesStep.Listed -> planned
            }
            val fresh = step.fresh.map { page.entries[it] }
            val continuation = step.next
            val next = if (continuation != null) UUID.randomUUID().toString() else null
            // Continuations repeat the first page's group list for the caller.
            val groups = page.groups ?: saved?.groups.orEmpty()
            val admitted = synchronized(lock) {
                if (closed || poisoned || revision != local) false else {
                if (next != null && continuation != null) {
                    cursors[next] = Cursor(parent, continuation, local, step.seen, groups)
                    while (cursors.size > ABEMA_SERIES_LIMITS.cursors) cursors.remove(cursors.keys.first())
                }
                true }
            }
            if (!admitted) return@synchronized CatalogResult.Failure(CatalogFailure.ACCESS_REQUIRED)
            if (!current(local)) { clear(); return@synchronized CatalogResult.Failure(CatalogFailure.ACCESS_REQUIRED) }
            CatalogResult.Value(CatalogPage(fresh, next, groups.map { CatalogChildGroup(it.id, it.name) }, page.groupId))
        }
    }
    // Listed broadcasts only; continuations and their cursors are untouched.
    override fun replayLengths(resources: List<CatalogResource>, canContinue: () -> Boolean): CatalogResult<Map<CatalogResource, Long>> {
        // The shared core checks the broadcasts and plans the runs (#991).
        val start = abemaReplayLengthRunsStart(resources.map { it.coreKey() })
            ?: return CatalogResult.Failure(CatalogFailure.INVALID_INPUT)
        val slots = start.slots.map { AbemaSlotRequest(it.channelId, it.slotId) }
        return synchronized(operation) {
            val local = synchronized(lock) { revision }
            if (!current(local)) return@synchronized CatalogResult.Failure(CatalogFailure.ACCESS_REQUIRED)
            val factory = replayTransportFactory ?: return@synchronized CatalogResult.Failure(CatalogFailure.UNSUPPORTED)
            var transport: AbemaReplayLengthTransport? = null
            var cleanup = true
            val result: CatalogResult<Map<CatalogResource, Long>> = try {
                transport = factory { current(local) && canContinue() }
                replayActive.set(transport)
                // A run reads what its time limit allows and reports the rest
                // unread; a few more runs finish one listing page. The shared
                // core plans the runs and keeps lengths already read even if
                // a later run fails (#991).
                var runs = start
                var failure: CatalogResult.Failure? = null
                while (runs.result == null) {
                    // Checked after publishing the transport, so a concurrent
                    // cancelReplayLengths either sees it or is seen here.
                    val event = if (!canContinue()) CatalogResult.Failure(CatalogFailure.TEMPORARY)
                    else if (!current(local)) CatalogResult.Failure(CatalogFailure.ACCESS_REQUIRED)
                    else {
                        val request = AbemaReplayLengthRequest(runs.pending.map { slots[it] })
                        when (val reply = transport.fetch(request)) {
                            is CatalogResult.Failure -> reply
                            is CatalogResult.Value -> {
                                runs = abemaReplayLengthRunsApply(runs, AbemaReplayLengthRunEvent.Read(
                                    request.slots.mapIndexedNotNull { index, slot ->
                                        reply.value.seconds[slot.resource]?.let { AbemaReplayLengthRead(index, it) }
                                    }, reply.value.unread.size))
                                null
                            }
                        }
                    }
                    if (event != null) {
                        failure = event
                        runs = abemaReplayLengthRunsApply(runs, AbemaReplayLengthRunEvent.Failed(event.reason.page()))
                    }
                }
                when (val ended = checkNotNull(runs.result)) {
                    is AbemaReplayLengthRunsResult.Lengths -> CatalogResult.Value(ended.lengths.associate { resources[it.index] to it.seconds })
                    // The failed run's own answer, with any retry time it gave.
                    is AbemaReplayLengthRunsResult.Failed -> failure ?: CatalogResult.Failure(ended.failure.catalog())
                }
            } catch (_: Throwable) { CatalogResult.Failure(CatalogFailure.TEMPORARY) }
            finally {
                try { transport?.close() } catch (_: Throwable) {
                    cleanup = false; poisoned = true; closed = true; clear()
                    retained.add(this); transport?.let(retained::add)
                }
                if (cleanup) replayActive.compareAndSet(transport, null)
            }
            if (!cleanup) return@synchronized CatalogResult.Failure(CatalogFailure.TEMPORARY)
            if (!current(local)) return@synchronized CatalogResult.Failure(CatalogFailure.ACCESS_REQUIRED)
            result
        }
    }
    override fun cancelReplayLengths() {
        val transport = replayActive.get()
        try { transport?.cancelActiveRequest() } catch (_: Throwable) {
            poisoned = true; retained.add(this); transport?.let(retained::add)
        }
    }
    override fun lookup(input: String): CatalogResult<CatalogEntry> { clear(); return delegate.lookup(input) }
    override fun refresh(resource: CatalogResource): CatalogResult<CatalogEntry> { clear(); return delegate.refresh(resource) }
    override fun resolve(resource: CatalogResource): CatalogResult<CatalogPlaybackResource> { clear(); return delegate.resolve(resource) }
    override fun close() {
        closed = true; clear()
        val transport = active.get()
        try { transport?.cancelActiveRequest() } catch (_: Throwable) {
            poisoned = true; retained.add(this); transport?.let(retained::add)
        }
        cancelReplayLengths()
        delegate.close()
    }
    override fun toString() = "AbemaSeriesChildrenCatalog(redacted)"
}
