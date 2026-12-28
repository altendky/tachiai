package net.fstab.tachiai.feature.presentation

import androidx.compose.runtime.mutableStateMapOf
import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import net.fstab.tachiai.core.CatalogEntrySource
import net.fstab.tachiai.core.CollectionEpisodesEvent
import net.fstab.tachiai.core.CollectionEpisodesOutcome
import net.fstab.tachiai.core.CollectionEpisodesPaging
import net.fstab.tachiai.core.collectionEpisodesApply
import net.fstab.tachiai.core.collectionEpisodesFailure
import net.fstab.tachiai.core.collectionEpisodesFailureText
import net.fstab.tachiai.core.render
import net.fstab.tachiai.feature.connections.page
import net.fstab.tachiai.feature.connections.providerData
import net.fstab.tachiai.model.ProviderDataRead
import net.fstab.tachiai.model.StreamReplayLength
import net.fstab.tachiai.model.providerDataListed
import net.fstab.tachiai.model.providerDataReplayLengths
import net.fstab.tachiai.presentation.ConfiguredSource
import net.fstab.tachiai.presentation.coreKey
import net.fstab.tachiai.presentation.model
import net.fstab.tachiai.provider.catalog.*

// One collection's episode list on the main picker (#550), newest first in the
// provider's own order. Pages already loaded stay for the session. groups are
// the provider's episode groups (tabs, #622) in its order, and group the one
// listed; both stay empty/null for collections without groups. status is the
// shared account message (for example renewing) while a first page waits.
internal data class CollectionEpisodesState(
    val entries: List<CatalogEntry> = emptyList(),
    val loading: Boolean = false,
    val loaded: Boolean = false,
    val more: Boolean = false,
    val failure: String? = null,
    val groups: List<CatalogChildGroup> = emptyList(),
    val group: String? = null,
    val status: String? = null,
)

internal interface CollectionEpisodes {
    fun state(source: ConfiguredSource): CollectionEpisodesState
    // more = false (re)loads the current group from the newest page; true
    // appends the next page.
    fun load(source: ConfiguredSource, more: Boolean)
    // Lists another of the collection's groups from its newest page.
    fun selectGroup(source: ConfiguredSource, group: String)
    // The collection's page is shown (true) or left (false). Background work
    // for its listing, such as replay lengths (#672), runs only while shown.
    fun shown(source: ConfiguredSource, visible: Boolean) {}
}

// The shared core's rule and English (#991); a load interrupted by leaving
// the app is temporary.
internal fun collectionEpisodesFailureMessage(reason: CatalogFailure): String =
    collectionEpisodesFailureText(collectionEpisodesFailure(reason.page())).render()

// Main-thread state; catalog calls run on the worker. Each collection keeps its
// own catalog, because adapters bind single-use continuations to one listing.
// Each page and replay-length read also goes to record, on the worker, for the
// provider-data store (#1995).
internal class PickerCollectionEpisodes(
    private val worker: Executor,
    private val post: (() -> Unit) -> Unit,
    // Called on main before a first page or Retry, as Watch and Manage streams
    // check the saved account before discovery. It may report progress (shown
    // while loading) and must answer exactly once: null to continue, or the
    // message to show instead of loading.
    private val accountReady: (ConfiguredSource, (String) -> Unit, (String?) -> Unit) -> Unit = { _, _, done -> done(null) },
    lengthCache: ReplayLengthCache = ReplayLengthCache.session,
    private val record: (instanceId: String, reads: List<ProviderDataRead>) -> Unit = { _, _ -> },
    private val wallMs: () -> Long = System::currentTimeMillis,
    private val open: (ConfiguredSource) -> ProviderCatalog,
) : CollectionEpisodes {
    private val states = mutableStateMapOf<String, CollectionEpisodesState>()
    // Main-owned: each collection's listing as the shared core keeps it,
    // with its single-use continuation and latest read.
    private val pagings = mutableMapOf<String, CollectionEpisodesPaging>()
    private val catalogs = mutableMapOf<String, ProviderCatalog>() // Worker-owned.
    private var generation = 0L // Main-owned.
    // Replay lengths (#672): a listed finished broadcast shows its scheduled
    // span until its real length arrives in the background, while its page is
    // shown. Known lengths stay for the app session, shared with Browse
    // episodes; a broadcast without one keeps its span. Attempts are retried
    // only when the listing is reloaded.
    private val lengths = ReplayLengthRequests(lengthCache) // Main-owned.
    private var shownKey: String? = null // Main-owned.
    private val lengthsRun = AtomicLong()
    private val lengthsCatalog = AtomicReference<ProviderCatalog?>()
    private fun key(source: ConfiguredSource) = source.instanceId + "|" + source.entry.resource.kind + "|" + source.entry.resource.identity

    override fun state(source: ConfiguredSource) = states[key(source)] ?: CollectionEpisodesState()

    override fun load(source: ConfiguredSource, more: Boolean) = request(source, CollectionEpisodesEvent.Load(more))

    override fun selectGroup(source: ConfiguredSource, group: String) = request(source, CollectionEpisodesEvent.SelectGroup(group))

    // The shared core's paging rules (#991): each read, its single-use
    // continuation, a tab switch superseding a pending load and which
    // episodes are listed.
    private fun apply(key: String, event: CollectionEpisodesEvent): CollectionEpisodesOutcome {
        val applied = collectionEpisodesApply(pagings[key], listOf(event))
        pagings[key] = applied.state
        return applied.outcomes.single()
    }

    private fun request(source: ConfiguredSource, event: CollectionEpisodesEvent) {
        val key = key(source)
        val read = apply(key, event) as? CollectionEpisodesOutcome.Read ?: return
        if (read.cursor == null) lengths.reset()
        // The listing comes first: a background length run yields to it.
        stopLengths()
        val current = state(source)
        val paging = pagings.getValue(key)
        states[key] = current.copy(entries = if (read.cleared) emptyList() else current.entries, group = paging.group,
            loading = true, more = paging.more, failure = null, status = null)
        val local = generation
        val latest = { local == generation && pagings[key]?.request == read.request }
        // Later pages continue an already admitted listing.
        if (read.cursor != null) browse(source, key, read, latest)
        else accountReady(source, { status ->
            if (latest()) states[key]?.takeIf { it.loading }?.let { states[key] = it.copy(status = status) }
        }) { refused ->
            if (!latest()) return@accountReady
            val previous = states[key] ?: CollectionEpisodesState()
            if (refused == null) {
                states[key] = previous.copy(status = null)
                browse(source, key, read, latest); return@accountReady
            }
            apply(key, CollectionEpisodesEvent.Failed(read.request))
            states[key] = previous.copy(loading = false, loaded = true, more = false, failure = refused, status = null)
        }
    }

    private fun browse(source: ConfiguredSource, key: String, read: CollectionEpisodesOutcome.Read, latest: () -> Boolean) {
        val parent = source.entry.resource
        worker.execute {
            val result = try {
                // A continuation already names its group.
                catalogs.getOrPut(key) { open(source) }.browse(CatalogQuery(parent = parent, cursor = read.cursor, newest = true,
                    group = read.group))
            } catch (_: Throwable) { CatalogResult.Failure(CatalogFailure.TEMPORARY) }
            // A catalog captures its route when opened and can stay refused or
            // poisoned; after any failure the next load opens a fresh one.
            if (result is CatalogResult.Failure) catalogs.remove(key)?.let { runCatching { it.close() } }
            if (result is CatalogResult.Value) recordReads(source.instanceId) {
                result.value.entries.filter { it.resource.providerId == parent.providerId }
                    .map { providerDataListed(it.providerData(source.instanceId), wallMs()) }
            }
            post {
                if (!latest()) return@post
                val previous = states[key] ?: CollectionEpisodesState()
                when (result) {
                    is CatalogResult.Value -> {
                        val page = result.value
                        val listed = apply(key, CollectionEpisodesEvent.Page(read.request, page.entries.map { it.resource.coreKey() },
                            page.nextCursor, page.groups.map { it.id }, page.group)) as? CollectionEpisodesOutcome.Listed ?: return@post
                        val paging = pagings.getValue(key)
                        val entries = page.entries.map(lengths.cache::withLength)
                        states[key] = CollectionEpisodesState(listed.entries.map {
                            when (it) {
                                is CatalogEntrySource.Previous -> previous.entries[it.index]
                                is CatalogEntrySource.Page -> entries[it.index]
                            }
                        }, loaded = true, more = paging.more, groups = page.groups, group = paging.group)
                        fetchLengths(key)
                    }
                    is CatalogResult.Failure -> {
                        if (apply(key, CollectionEpisodesEvent.Failed(read.request)) !is CollectionEpisodesOutcome.FailureShown) return@post
                        states[key] = previous.copy(loading = false, loaded = true, more = false,
                            failure = collectionEpisodesFailureMessage(result.reason), status = null)
                    }
                }
            }
        }
    }

    // Worker thread. A failed read or write of the store changes nothing shown.
    private fun recordReads(instanceId: String, reads: () -> List<ProviderDataRead>) {
        runCatching { reads().takeIf { it.isNotEmpty() }?.let { record(instanceId, it) } }
    }

    override fun shown(source: ConfiguredSource, visible: Boolean) {
        val key = key(source)
        if (visible) { shownKey = key; fetchLengths(key) }
        else if (shownKey == key) { shownKey = null; stopLengths() }
    }

    // Main thread. Ends a running length request; its broadcasts can be tried again.
    private fun stopLengths() {
        lengthsRun.incrementAndGet()
        lengthsCatalog.get()?.let { runCatching { it.cancelReplayLengths() } }
    }

    // Main thread. One page of the shown listing's broadcasts at a time, on
    // the listing's own catalog after any page load already queued.
    private fun fetchLengths(key: String) {
        val state = states[key]
        if (shownKey != key || state == null || state.loading || !state.loaded) return
        val wanted = lengths.next(state.entries)
        if (wanted.isEmpty()) return
        val run = lengthsRun.incrementAndGet()
        val local = generation
        val instanceId = key.substringBefore('|')
        val current = { lengthsRun.get() == run }
        worker.execute {
            val catalog = catalogs[key]
            val result = if (catalog == null) null else try {
                lengthsCatalog.set(catalog)
                if (!current()) null else catalog.replayLengths(wanted, current)
            } catch (_: Throwable) { CatalogResult.Failure(CatalogFailure.TEMPORARY) }
            finally { lengthsCatalog.compareAndSet(catalog, null) }
            if (result is CatalogResult.Value) recordReads(instanceId) {
                providerDataReplayLengths(instanceId, result.value.map { (resource, seconds) ->
                    StreamReplayLength(resource.model(), seconds) }, wallMs())
            }
            post {
                if (local != generation) return@post
                val next = lengths.finished(wanted, result, current())
                if (result is CatalogResult.Value)
                    for ((other, value) in states.toList()) states[other] = value.copy(entries = value.entries.map(lengths.cache::withLength))
                if (next) fetchLengths(key)
            }
        }
    }

    // Ends every listing; loaded pages are discarded with the session.
    fun close() {
        generation++
        stopLengths()
        states.clear(); pagings.clear()
        lengths.reset(); shownKey = null
        worker.execute {
            catalogs.values.forEach { runCatching { it.close() } }
            catalogs.clear()
        }
    }
}
