package net.fstab.tachiai.feature.connections

import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import net.fstab.tachiai.core.CatalogNavigationEvent
import net.fstab.tachiai.core.CatalogNotice
import net.fstab.tachiai.core.CatalogNavigationOutcome
import net.fstab.tachiai.core.CatalogPageEvent
import net.fstab.tachiai.core.CatalogPageFailure
import net.fstab.tachiai.core.CatalogPageOutcome
import net.fstab.tachiai.core.CatalogPageState
import net.fstab.tachiai.core.CatalogRetryAction
import net.fstab.tachiai.core.CatalogRetryState
import net.fstab.tachiai.core.CatalogSearchInput
import net.fstab.tachiai.core.catalogAccessFailure
import net.fstab.tachiai.core.catalogAddRefusal
import net.fstab.tachiai.core.catalogListingAccess
import net.fstab.tachiai.core.catalogRetryAction
import net.fstab.tachiai.core.catalogSearchInput
import net.fstab.tachiai.core.catalogBackLine
import net.fstab.tachiai.core.catalogChildHeadingText
import net.fstab.tachiai.core.catalogNoticeText
import net.fstab.tachiai.model.linkInput
import net.fstab.tachiai.core.render
import net.fstab.tachiai.platform.diagnostics.*
import net.fstab.tachiai.presentation.*
import net.fstab.tachiai.provider.catalog.*

internal const val DISCOVERY_ALL_TAB = "@all"

internal data class StreamLinkState(
    val loading: Boolean = false,
    val entry: CatalogEntry? = null,
    val failure: CatalogResult.Failure? = null,
    val message: String? = null,
    val saving: Boolean = false,
)

internal data class StreamManagementState(
    val instance: ProviderInstance,
    val configured: List<ConfiguredSource>? = null,
    val capabilities: CatalogCapabilities? = null,
    val query: CatalogQuery = CatalogQuery(),
    val entries: List<CatalogEntry> = emptyList(),
    val nextCursor: String? = null,
    // The next page being read as the user nears the end (#1179), and why the
    // last one failed: the shared core's paging. Rows stay usable meanwhile.
    val pageRequest: String? = null,
    val pageFailure: CatalogPageFailure? = null,
    val loading: Boolean = false,
    val saving: Boolean = false,
    val storageFailed: Boolean = false,
    val failure: CatalogResult.Failure? = null,
    val message: String? = null,
    val catalogNotice: String? = null,
    val privacyRevision: Long = 0,
    val resultsTruncated: Boolean = false,
    val discoveryContextId: Long = 0,
    val retainedDiscoveryContextIds: List<Long> = emptyList(),
    val childHeading: String? = null,
    // The browsed parent's provider title inside childHeading, for display translation only.
    val childTitle: String? = null,
    val navigationBackLabel: String? = null,
    val selectedTabId: String? = null,
    val link: StreamLinkState? = null,
    // A browsed parent's provider child groups (#622) and the one listed.
    val childGroups: List<CatalogChildGroup> = emptyList(),
    val childGroup: String? = null,
)

// Activity/controller recreation keeps accepted writes visible in this process.
// The returning Activity waits before finish, including when its parent picker
// lives in another process. Process death preserves only committed records.
internal object StreamManagementWrites {
    private val lock = Any()
    private val jobs = mutableMapOf<String, MutableSet<Job>>()
    fun track(instanceId: String, job: Job) {
        synchronized(lock) { jobs.getOrPut(instanceId) { mutableSetOf() }.add(job) }
        job.invokeOnCompletion { synchronized(lock) {
            jobs[instanceId]?.let { it.remove(job); if (it.isEmpty()) jobs.remove(instanceId) }
        } }
    }
    fun pending(instanceId: String): List<Job> = synchronized(lock) { jobs[instanceId]?.toList().orEmpty() }
    suspend fun await(instanceId: String) {
        while (true) {
            val pending = pending(instanceId)
            if (pending.isEmpty()) return
            pending.forEach { it.join() }
        }
    }
}

internal class StreamManagementController(
    private val instance: ProviderInstance,
    private val catalog: ProviderCatalog,
    private val store: ConfiguredSourceStore,
    private val legacy: () -> List<ConfiguredSource>,
    private val scope: CoroutineScope,
    private val io: CoroutineDispatcher = Dispatchers.IO,
    private val diagnostics: FailureReporter = FailureReporter.NONE,
    notice: String? = null,
    private val clockMs: () -> Long = System::currentTimeMillis,
    lengthCache: ReplayLengthCache = ReplayLengthCache.session,
) : AutoCloseable {
    private companion object { val privacyRevisions = AtomicLong(); val discoveryContexts = AtomicLong() }
    init {
        require(catalog.instanceId == instance.id && catalog.providerId ==
            ProviderId(instance.service.name.lowercase(java.util.Locale.ROOT)))
    }
    private val stateLock = Any()
    private val mutableState = MutableStateFlow(StreamManagementState(instance, catalogNotice = notice,
        privacyRevision = privacyRevisions.incrementAndGet(), discoveryContextId = discoveryContexts.incrementAndGet()))
    val state: StateFlow<StreamManagementState> = mutableState
    private val browseRevision = AtomicLong()
    private val mutationRevision = AtomicLong()
    private val linkRevision = AtomicLong()
    private val catalogCalls = Mutex()
    private val writes = CoroutineScope(SupervisorJob() + io)
    private var browseJob: Job? = null
    private var linkJob: Job? = null
    private var lastLookup: String? = null
    private var lastRefreshId: String? = null
    private var initialQueryChosen = false
    private data class DiscoveryFrame(val id: Long, val query: CatalogQuery, val entries: List<CatalogEntry>,
        val nextCursor: String?, val resultsTruncated: Boolean, val heading: String?, val title: String?, val backLabel: String?,
        val failure: CatalogResult.Failure?, val pageFailure: CatalogPageFailure?, val lookup: String?,
        val childGroups: List<CatalogChildGroup>, val childGroup: String?)
    private val parents = ArrayDeque<DiscoveryFrame>()
    private val roots = linkedMapOf<String, DiscoveryFrame>()
    private val staleContinuations = mutableSetOf<Long>()
    @Volatile private var closed = false
    // Replay lengths (#672), as on the picker's Episodes: a browsed parent's
    // listed finished broadcasts show their real length when it arrives in the
    // background. Navigation and every other catalog call come first; they end
    // a running request, and its broadcasts are asked again after them.
    private val lengths = ReplayLengthRequests(lengthCache) // stateLock
    // Configured broadcasts without a saved real length (#713) are asked after
    // the shown listing, once per screen visit, and the lengths are saved with
    // their items. A listing reload does not ask them again.
    private val configuredLengths = ReplayLengthRequests(lengthCache) // stateLock
    private val lengthsRun = AtomicLong()
    private var lengthsActive = 0L // stateLock; the current request's run, if any.
    private var lengthsWrite: Job? = null // stateLock
    private var lengthsWriteAgain = false // stateLock
    private var foregroundCalls = 0 // stateLock
    @Volatile var pendingMutation: Job? = null
        private set

    private fun publish(change: (StreamManagementState) -> StreamManagementState) = synchronized(stateLock) {
        if (!closed) mutableState.value = change(mutableState.value)
    }
    private fun publishBrowse(revision: Long, change: (StreamManagementState) -> StreamManagementState) = publish {
        if (current(revision)) change(it) else it
    }
    private fun retainedIds(currentId: Long = state.value.discoveryContextId) =
        (roots.values.map { it.id } + parents.map { it.id }).distinct().filterNot { it == currentId }
    private fun frame(snapshot: StreamManagementState) = DiscoveryFrame(snapshot.discoveryContextId,
        snapshot.query, snapshot.entries.toList(), snapshot.nextCursor, snapshot.resultsTruncated,
        snapshot.childHeading, snapshot.childTitle, snapshot.navigationBackLabel, snapshot.failure, snapshot.pageFailure, lastLookup,
        snapshot.childGroups, snapshot.childGroup)
    private fun shownListing(snapshot: StreamManagementState) = catalogShownListing(snapshot.selectedTabId, snapshot.query,
        lastLookup, snapshot.loading, snapshot.entries.isNotEmpty(), parents.firstOrNull()?.let { catalogListingKind(it.query, it.lookup) })
    private fun navigate(event: CatalogNavigationEvent) = catalogNavigation(parents.size, roots.keys, event).outcomes.single()
    // Keeps the shown tab's root listing as the core decided: the first Back
    // step under a child list, otherwise the shown listing.
    private fun keepRoot(snapshot: StreamManagementState, kept: Boolean, evicted: List<String>) {
        if (kept) {
            val tab = checkNotNull(snapshot.selectedTabId)
            val root = if (snapshot.query.parent != null) parents.first() else frame(snapshot)
            roots.remove(tab)
            roots[tab] = root
        }
        evicted.forEach(roots::remove)
    }
    private fun retainRoot() = synchronized(stateLock) {
        val snapshot = state.value
        val left = navigate(CatalogNavigationEvent.Leave(shownListing(snapshot))) as CatalogNavigationOutcome.Left
        keepRoot(snapshot, left.kept, left.evicted)
    }
    private fun resetNavigation(clearRoots: Boolean = true) = synchronized(stateLock) {
        parents.clear()
        if (clearRoots) roots.clear()
        if (clearRoots) staleContinuations.clear()
        val id = discoveryContexts.incrementAndGet()
        publish { it.copy(discoveryContextId = id, retainedDiscoveryContextIds = retainedIds(id),
            childHeading = null, childTitle = null, navigationBackLabel = null, childGroups = emptyList(), childGroup = null) }
    }
    private fun current(revision: Long) = !closed && browseRevision.get() == revision
    private fun cancelBrowse() { browseRevision.incrementAndGet(); browseJob?.cancel(); browseJob = null; stopLengths() }
    private fun cancelLink() { linkRevision.incrementAndGet(); linkJob?.cancel(); linkJob = null }
    private fun valid(entries: List<CatalogEntry>): List<CatalogEntry> = entries.also {
        check(it.all { entry -> entry.resource.providerId == catalog.providerId })
    }
    // Provider adapters may discard opaque continuations whenever another
    // query or lookup runs. Retained rows are safe to show, but their cursors
    // must be rebuilt before requesting another page.
    private suspend fun <T> catalogCall(action: () -> T): T {
        synchronized(stateLock) { foregroundCalls++ }
        stopLengths()
        try { return lockedCall(action) } finally { synchronized(stateLock) { foregroundCalls-- }; fetchLengths() }
    }
    private suspend fun <T> lockedCall(action: () -> T): T = withContext(io) {
        catalogCalls.withLock {
            synchronized(stateLock) {
                staleContinuations.retainAll(retainedIds() + state.value.discoveryContextId)
                staleContinuations.add(state.value.discoveryContextId)
                staleContinuations.addAll(retainedIds())
            }
            action()
        }
    }
    // Ends a running length request early; the catalog call waiting behind it then proceeds.
    private fun stopLengths() {
        val running = synchronized(stateLock) { lengthsRun.incrementAndGet(); (lengthsActive != 0L).also { lengthsActive = 0 } }
        if (running) runCatching { catalog.cancelReplayLengths() }
    }
    // Browse episodes: a browsed collection's listing, like the picker's Episodes.
    private fun episodes(snapshot: StreamManagementState) = snapshot.query.parent?.intent == CatalogIntent.COLLECTION
    // One page of the shown episode listing's broadcasts at a time, once it has
    // loaded and no other catalog call is pending, then configured broadcasts
    // without a saved length. Known lengths apply at once.
    // Replay lengths leave continuations untouched, so this skips catalogCall.
    private fun fetchLengths(): Unit = synchronized(stateLock) {
        val snapshot = state.value
        if (closed || foregroundCalls > 0 || snapshot.loading) return
        val listing = episodes(snapshot)
        val shown = if (listing) snapshot.entries.map(lengths.cache::withLength) else snapshot.entries
        if (shown != snapshot.entries) publish { it.copy(entries = shown) }
        storeLengths()
        if (lengthsActive != 0L) return
        val listed = if (listing) lengths.next(shown) else emptyList()
        val owner = if (listed.isEmpty() && !snapshot.storageFailed) configuredLengths else lengths
        val asked = if (owner === lengths) listed
            else configuredLengths.next(snapshot.configured.orEmpty().filter { it.replayLengthSeconds == null }.map { it.entry })
        if (asked.isEmpty()) return
        val run = lengthsRun.incrementAndGet()
        lengthsActive = run
        val current = { !closed && lengthsRun.get() == run }
        scope.launch {
            var result: CatalogResult<Map<CatalogResource, Long>>? = null
            try {
                result = withContext(io) { catalogCalls.withLock { if (current()) catalog.replayLengths(asked, current) else null } }
            } catch (_: CancellationException) {
            } catch (_: Exception) { result = CatalogResult.Failure(CatalogFailure.TEMPORARY) }
            val completed = current()
            val next = synchronized(stateLock) {
                if (lengthsActive == run) lengthsActive = 0
                if (closed) return@launch
                owner.finished(asked, result, completed).also {
                    if (result is CatalogResult.Value) publish {
                        if (episodes(it)) it.copy(entries = it.entries.map(lengths.cache::withLength)) else it
                    }
                }
            }
            if (next || !completed) fetchLengths() else if (result is CatalogResult.Value) storeLengths()
        }
    }
    // Saves known real lengths of configured broadcasts that lack one, in the
    // background and without the saving state; one write at a time. Shown
    // items take the saved lengths without replacing a newer list.
    private fun storeLengths(): Unit = synchronized(stateLock) {
        val snapshot = state.value
        if (closed || snapshot.storageFailed) return
        val known = snapshot.configured.orEmpty().filter { it.replayLengthSeconds == null }
            .mapNotNull { source -> lengths.cache[source.entry.resource]?.let { source.entry.resource to it } }.toMap()
        if (known.isEmpty()) return
        if (lengthsWrite != null) { lengthsWriteAgain = true; return }
        val write = writes.launch(start = CoroutineStart.LAZY) {
            try {
                val saved = store.recordReplayLengths(known, legacy).associateBy { it.id }
                publish { current -> current.copy(configured = current.configured?.map { source ->
                    saved[source.id]?.takeIf { source.replayLengthSeconds == null && it.entry.resource == source.entry.resource }
                        ?.replayLengthSeconds?.let { source.copy(replayLengthSeconds = it) } ?: source
                }) }
            } catch (error: Exception) {
                diagnostics.report(FailureStage.CONFIGURED_SOURCES_WRITE, error)
            } finally {
                val again = synchronized(stateLock) { lengthsWrite = null; lengthsWriteAgain.also { lengthsWriteAgain = false } }
                if (again) storeLengths()
            }
        }
        lengthsWrite = write
        StreamManagementWrites.track(instance.id, write)
        write.start()
    }
    private fun clearDiscovery(failure: CatalogResult.Failure, keepCapabilities: Boolean = false, keepLink: Boolean = false) {
        lastLookup = null
        lastRefreshId = null
        if (!keepLink) cancelLink()
        resetNavigation()
        publish { it.copy(entries = emptyList(), nextCursor = null, pageRequest = null, pageFailure = null,
            query = CatalogQuery(collectionId = it.query.collectionId), capabilities = if (keepCapabilities) it.capabilities else null,
            failure = failure, loading = false, resultsTruncated = false, privacyRevision = privacyRevisions.incrementAndGet(),
            link = if (keepLink) it.link else null) }
    }
    private fun failed(result: CatalogResult.Failure, keepCapabilities: Boolean = false, revision: Long? = null,
        cursor: String? = null, paging: CatalogPageState? = null) = synchronized(stateLock) {
        if (revision != null && !current(revision)) return@synchronized
        if (catalogFailureClears(result.reason, cursor, paging)) clearDiscovery(result, keepCapabilities)
        else publish { it.copy(failure = result) }
    }
    // The next page failed, directly or while its listing was rebuilt
    // (`paging`): the core keeps the shown entries and waits for a retry,
    // unless the failure clears discovery.
    private fun pageFailed(result: CatalogResult.Failure, keepCapabilities: Boolean, revision: Long, cursor: String?,
        paging: CatalogPageState? = null) = synchronized(stateLock) {
        if (!current(revision)) return@synchronized
        val (applied, outcome) = catalogPage(paging ?: state.value.paging(), CatalogPageEvent.Failed(result.reason.page(), cursor))
        if (outcome == CatalogPageOutcome.Cleared) clearDiscovery(result, keepCapabilities)
        else publish { it.copy(failure = result, pageRequest = applied.requested, pageFailure = applied.failed) }
    }

    fun load() {
        if (closed || state.value.saving) return
        val reloadQuery = synchronized(stateLock) {
            val snapshot = state.value
            when {
                snapshot.query.parent == null -> snapshot.query.copy(cursor = null)
                snapshot.selectedTabId != null -> CatalogQuery(collectionId = snapshot.selectedTabId.takeUnless { it == DISCOVERY_ALL_TAB })
                else -> parents.firstOrNull()?.query?.copy(cursor = null) ?: CatalogQuery()
            }
        }
        cancelBrowse()
        cancelLink()
        resetNavigation()
        val revision = browseRevision.get()
        lastLookup = null
        lastRefreshId = null
        publish { it.copy(loading = true, storageFailed = false, capabilities = null, message = null, failure = null,
            entries = emptyList(), nextCursor = null, pageRequest = null, pageFailure = null,
            query = CatalogQuery(collectionId = it.query.collectionId),
            resultsTruncated = false, privacyRevision = privacyRevisions.incrementAndGet(), link = null) }
        browseJob = scope.launch {
            var stage = FailureStage.CONFIGURED_SOURCES_READ
            try {
                StreamManagementWrites.await(instance.id)
                val configured = withContext(io) { store.read(legacy) }
                if (!current(revision)) return@launch
                publishBrowse(revision) { it.copy(configured = configured) }
                stage = FailureStage.CATALOG_LOAD
                val capabilities = catalogCall { catalog.capabilities() }
                if (!current(revision)) return@launch
                val query = if (initialQueryChosen) reloadQuery
                    else CatalogQuery(collectionId = capabilities.initialCollectionId)
                initialQueryChosen = true
                publishBrowse(revision) { it.copy(capabilities = capabilities, query = query, entries = emptyList(), nextCursor = null,
                    pageRequest = null, pageFailure = null, resultsTruncated = false, selectedTabId = if (query.search != null) null else query.collectionId ?: DISCOVERY_ALL_TAB) }
                browseCurrent(revision, query, false)
            } catch (_: CancellationException) {
                // Query cancellation never changes persisted configured entries.
            } catch (error: Exception) {
                if (current(revision)) {
                    val storage = stage == FailureStage.CONFIGURED_SOURCES_READ
                    diagnostics.report(stage, error)
                    publishBrowse(revision) { it.copy(storageFailed = storage, failure = if (storage) null else
                        CatalogResult.Failure(CatalogFailure.TEMPORARY),
                        message = if (storage) catalogNoticeText(CatalogNotice.STREAMS_UNREADABLE).render() else null) }
                }
            } finally { publishBrowse(revision) { it.copy(loading = false) }; fetchLengths() }
        }
    }

    // The query's list access and its refusal are the shared core's (#1555).
    private fun access(query: CatalogQuery): CatalogAccess {
        val capabilities = state.value.capabilities
        val listed = capabilities?.let { when {
            query.parent != null -> it.childrenFor(query.parent, catalog.providerId)?.access
            query.collectionId != null -> it.collections.singleOrNull { collection -> collection.id == query.collectionId }?.access
            query.search != null -> it.search
            else -> it.browse
        } }
        return catalogListingAccess(capabilities != null, listed?.core()).android()
    }
    private fun unavailable(access: CatalogAccess) =
        CatalogResult.Failure(checkNotNull(catalogAccessFailure(access.core())).catalog())
    private suspend fun browseCurrent(revision: Long, query: CatalogQuery, append: Boolean) {
        val permission = access(query)
        val result = if (permission == CatalogAccess.AVAILABLE) catalogCall { catalog.browse(query) }
            else unavailable(permission)
        if (!current(revision)) return
        val cursor = query.cursor.takeIf { append }
        when (result) {
            is CatalogResult.Value -> {
                val entries = valid(result.value.entries)
                var repeated = false
                publishBrowse(revision) {
                    val shown = if (append) it.entries else emptyList()
                    val (paging, outcome) = catalogPage(if (append) it.paging() else catalogPageState(shown, null, false),
                        CatalogPageEvent.Page(cursor, entries.pageKeys(), result.value.nextCursor))
                    if (outcome !is CatalogPageOutcome.Listed) {
                        repeated = true
                        // The core failed the next page as temporary; its rows stay.
                        return@publishBrowse if (append) it.withPaging(paging)
                            .copy(failure = CatalogResult.Failure(CatalogFailure.TEMPORARY)) else it
                    }
                    staleContinuations.remove(it.discoveryContextId)
                    it.withPaging(paging).copy(entries = outcome.entries.resolve(shown, entries),
                        failure = if (append) it.failure else null,
                        childGroups = if (query.parent != null) result.value.groups else emptyList(),
                        childGroup = if (query.parent != null) result.value.group else null)
                }
                // The provider repeated the continuation it was sent.
                check(append || !repeated)
            }
            is CatalogResult.Failure -> if (append) pageFailed(result, permission != CatalogAccess.AVAILABLE, revision, cursor)
                else failed(result, keepCapabilities = permission != CatalogAccess.AVAILABLE, revision = revision, cursor = cursor)
        }
    }

    private fun browse(query: CatalogQuery, preserveContext: Boolean = false) {
        if (closed || state.value.saving || state.value.configured == null || state.value.storageFailed || state.value.link != null) return
        lastLookup = null
        lastRefreshId = null
        initialQueryChosen = true
        cancelBrowse()
        synchronized(stateLock) { lengths.reset() }
        if (!preserveContext) {
            retainRoot()
            resetNavigation(clearRoots = false)
        }
        val revision = browseRevision.get()
        publish { it.copy(query = query.copy(cursor = null), loading = true, failure = null, message = null,
            entries = emptyList(), nextCursor = null, pageRequest = null, pageFailure = null, resultsTruncated = false,
            selectedTabId = if (!preserveContext && query.search != null) null else it.selectedTabId,
            // A group switch keeps the parent's tabs with the requested one selected.
            childGroups = if (query.parent != null && query.group != null) it.childGroups else emptyList(),
            childGroup = query.group) }
        browseJob = scope.launch {
            try { browseCurrent(revision, query, false) }
            catch (_: CancellationException) { }
            catch (error: Exception) {
                if (current(revision)) { diagnostics.report(FailureStage.CATALOG_LOAD, error)
                    publishBrowse(revision) { it.copy(failure = CatalogResult.Failure(CatalogFailure.TEMPORARY)) } }
            } finally { publishBrowse(revision) { it.copy(loading = false) }; fetchLengths() }
        }
    }
    private fun selectTab(id: String, query: CatalogQuery) = synchronized(stateLock) {
        val snapshot = state.value
        if (closed || snapshot.saving || snapshot.configured == null || snapshot.storageFailed || snapshot.link != null) return@synchronized
        val outcome = navigate(CatalogNavigationEvent.SelectTab(id, shownListing(snapshot)))
        if (outcome == CatalogNavigationOutcome.Reload) {
            browse(query, preserveContext = true)
            return@synchronized
        }
        when (outcome) {
            is CatalogNavigationOutcome.Restore -> keepRoot(snapshot, outcome.kept, outcome.evicted)
            is CatalogNavigationOutcome.Load -> keepRoot(snapshot, outcome.kept, outcome.evicted)
            else -> error("Unexpected tab selection")
        }
        cancelBrowse()
        parents.clear()
        lastLookup = null
        lastRefreshId = null
        initialQueryChosen = true
        val cached = if (outcome is CatalogNavigationOutcome.Restore) roots.getValue(id) else null
        if (cached != null) {
            publish { it.copy(selectedTabId = id, query = cached.query, entries = cached.entries,
                nextCursor = cached.nextCursor, resultsTruncated = cached.resultsTruncated,
                pageRequest = null, pageFailure = cached.pageFailure,
                discoveryContextId = cached.id, retainedDiscoveryContextIds = retainedIds(cached.id),
                childHeading = null, childTitle = null, navigationBackLabel = null, failure = cached.failure, loading = false, message = null,
                childGroups = emptyList(), childGroup = null) }
        } else {
            resetNavigation(clearRoots = false)
            publish { it.copy(selectedTabId = id) }
            browse(query, preserveContext = true)
        }
    }
    fun all() = selectTab(DISCOVERY_ALL_TAB, CatalogQuery())
    fun search(text: String) {
        lastRefreshId = null
        // The shared core trims and checks the search (#1555).
        val query = (catalogSearchInput(text) as? CatalogSearchInput.Search)?.let { CatalogQuery(search = it.text) }
        if (query == null) publish { it.copy(failure = CatalogResult.Failure(CatalogFailure.INVALID_INPUT)) } else browse(query)
    }
    fun collection(id: String) = selectTab(id, CatalogQuery(collectionId = id))
    fun children(resource: CatalogResource) {
        lastRefreshId = null
        if (resource.providerId != catalog.providerId) { publish { it.copy(failure = CatalogResult.Failure(CatalogFailure.INVALID_INPUT)) }; return }
        val snapshot = state.value
        if (closed || snapshot.loading || snapshot.saving || snapshot.configured == null || snapshot.storageFailed || snapshot.link != null) return
        synchronized(stateLock) {
            if (navigate(CatalogNavigationEvent.OpenChildren) == CatalogNavigationOutcome.TooDeep) {
                publish { it.copy(failure = CatalogResult.Failure(CatalogFailure.INVALID_INPUT)) }
                return
            }
            parents.addLast(frame(snapshot))
            val known = (snapshot.entries.firstOrNull { it.resource == resource } ?:
                snapshot.configured.firstOrNull { it.entry.resource == resource }?.entry)?.title
            val title = known ?: resource.identity
            val kind = catalogListingKind(snapshot.query, lastLookup)
            val label = catalogBackLine(kind, when {
                snapshot.query.parent != null -> snapshot.childHeading
                snapshot.query.collectionId != null -> snapshot.capabilities?.collections?.firstOrNull { it.id == snapshot.query.collectionId }?.title
                else -> snapshot.capabilities?.browseTitle
            })
            val id = discoveryContexts.incrementAndGet()
            publish { it.copy(discoveryContextId = id, retainedDiscoveryContextIds = retainedIds(id),
                childHeading = catalogChildHeadingText(snapshot.capabilities?.childrenFor(resource, catalog.providerId)?.headingPrefix, title).render(),
                childTitle = known, navigationBackLabel = label.render(),
                childGroups = emptyList(), childGroup = null) }
        }
        browse(CatalogQuery(parent = resource), preserveContext = true)
    }
    // Lists another of the browsed parent's provider groups (#622). Like a
    // Find streams tab it replaces this listing without adding a Back step.
    fun childGroup(id: String) = synchronized(stateLock) {
        val snapshot = state.value
        val parent = snapshot.query.parent ?: return@synchronized
        if (id == snapshot.childGroup || snapshot.childGroups.none { it.id == id }) return@synchronized
        browse(CatalogQuery(parent = parent, newest = snapshot.query.newest, group = id), preserveContext = true)
    }
    fun back(): Boolean = synchronized(stateLock) {
        if (closed || state.value.link != null) return@synchronized false
        val frame = parents.removeLastOrNull() ?: return@synchronized false
        cancelBrowse()
        lastLookup = frame.lookup
        lastRefreshId = null
        publish { it.copy(query = frame.query, entries = frame.entries, nextCursor = frame.nextCursor,
            pageRequest = null, pageFailure = frame.pageFailure, resultsTruncated = frame.resultsTruncated, childHeading = frame.heading, childTitle = frame.title, navigationBackLabel = frame.backLabel,
            discoveryContextId = frame.id, retainedDiscoveryContextIds = retainedIds(frame.id), failure = frame.failure, loading = false,
            childGroups = frame.childGroups, childGroup = frame.childGroup) }
        fetchLengths()
        true
    }
    // The user is near the end of the listing (#1179): the shared core decides
    // whether to read the next page now; it reads each page once.
    fun more() = nextPage(CatalogPageEvent.NearEnd)
    // Retries the failed next page in place.
    fun retryPage() = nextPage(CatalogPageEvent.RetryPage)
    private fun nextPage(event: CatalogPageEvent) = synchronized(stateLock) {
        val snapshot = state.value
        if (closed || snapshot.loading || snapshot.saving || snapshot.link != null || snapshot.storageFailed ||
            snapshot.configured == null) return@synchronized
        if (event == CatalogPageEvent.RetryPage) snapshot.failure?.retryAtEpochMs?.let { if (clockMs() < it) return@synchronized }
        val (paging, outcome) = catalogPage(snapshot.paging(), event)
        if (outcome !is CatalogPageOutcome.Request) return@synchronized
        val stale = snapshot.discoveryContextId in staleContinuations
        cancelBrowse()
        val revision = browseRevision.get()
        // Rows stay usable while the page is read; another listing or action
        // cancels it. A retry replaces the failure it shows.
        publish { it.withPaging(paging).copy(failure = if (event == CatalogPageEvent.RetryPage) null else it.failure) }
        browseJob = scope.launch {
            try {
                if (stale) rebuild(revision, snapshot.query, paging)
                else browseCurrent(revision, snapshot.query.copy(cursor = outcome.cursor), true)
            } catch (_: CancellationException) { }
            catch (error: Exception) {
                if (current(revision)) {
                    diagnostics.report(FailureStage.CATALOG_LOAD, error)
                    pageFailed(CatalogResult.Failure(CatalogFailure.TEMPORARY), false, revision, null)
                }
            } finally { fetchLengths() }
        }
    }
    // Reads a listing whose continuation may be discarded from its first page
    // again; the shown rows stay until the core lists more of them.
    private suspend fun rebuild(revision: Long, shownQuery: CatalogQuery, requested: CatalogPageState) {
        var query = shownQuery.copy(cursor = null)
        var paging = requested
        var rebuilt = emptyList<CatalogEntry>()
        while (current(revision)) {
            val permission = access(query)
            val result = if (permission == CatalogAccess.AVAILABLE) catalogCall { catalog.browse(query) } else unavailable(permission)
            if (!current(revision)) return
            when (result) {
                is CatalogResult.Failure -> {
                    pageFailed(result, permission != CatalogAccess.AVAILABLE, revision, query.cursor, paging)
                    return
                }
                is CatalogResult.Value -> {
                    val entries = valid(result.value.entries)
                    val (applied, outcome) = catalogPage(paging,
                        CatalogPageEvent.RebuildPage(query.cursor, entries.pageKeys(), result.value.nextCursor))
                    paging = applied
                    when (outcome) {
                        is CatalogPageOutcome.RebuildNext -> {
                            rebuilt = outcome.entries.resolve(rebuilt, entries)
                            query = query.copy(cursor = outcome.cursor)
                        }
                        is CatalogPageOutcome.Listed -> {
                            val listed = outcome.entries.resolve(rebuilt, entries)
                            publishBrowse(revision) {
                                staleContinuations.remove(it.discoveryContextId)
                                it.withPaging(applied).copy(entries = listed,
                                    childGroups = if (query.parent != null) result.value.groups else emptyList(),
                                    childGroup = if (query.parent != null) result.value.group else null)
                            }
                            return
                        }
                        // A repeated continuation or the page limit: the core
                        // failed the next page as temporary.
                        else -> {
                            publishBrowse(revision) {
                                it.withPaging(applied).copy(failure = CatalogResult.Failure(CatalogFailure.TEMPORARY))
                            }
                            return
                        }
                    }
                }
            }
        }
    }
    // What Retry does is the shared core's (#1555).
    fun retry() {
        if (closed) return
        val snapshot = state.value
        val refreshId = lastRefreshId
        val lookup = lastLookup
        val stale = synchronized(stateLock) { snapshot.nextCursor != null && snapshot.discoveryContextId in staleContinuations }
        val action = catalogRetryAction(CatalogRetryState(busy = snapshot.loading || snapshot.saving,
            waiting = snapshot.failure?.retryAtEpochMs?.let { clockMs() < it } == true,
            streamsRead = snapshot.configured != null, streamsUnreadable = snapshot.storageFailed,
            refreshFailed = refreshId != null, capabilitiesKnown = snapshot.capabilities != null,
            lookupFailed = lookup != null, pageFailed = snapshot.pageFailure != null, continuationStale = stale))
        when (action) {
            null -> Unit
            CatalogRetryAction.LOAD -> load()
            CatalogRetryAction.REFRESH -> refresh(checkNotNull(refreshId))
            CatalogRetryAction.LOOKUP -> lookup(checkNotNull(lookup))
            CatalogRetryAction.RETRY_PAGE -> retryPage()
            CatalogRetryAction.NEXT_PAGE -> more()
            CatalogRetryAction.RELOAD -> browse(snapshot.query, preserveContext = true)
        }
    }

    fun lookup(input: String) {
        if (closed || state.value.loading || state.value.saving || state.value.configured == null || state.value.storageFailed || state.value.link != null) return
        lastRefreshId = null
        if (!wellFormedUtf16(input) || linkInput(input) == null) {
            publish { it.copy(failure = CatalogResult.Failure(CatalogFailure.INVALID_INPUT)) }; return
        }
        cancelBrowse(); val revision = browseRevision.get()
        resetNavigation()
        lastLookup = input
        publish { it.copy(query = CatalogQuery(collectionId = it.query.collectionId), loading = true, failure = null, entries = emptyList(), nextCursor = null, pageRequest = null, pageFailure = null, message = null,
            resultsTruncated = false, selectedTabId = null) }
        browseJob = scope.launch {
            try {
                val permission = state.value.capabilities?.lookup ?: CatalogAccess.NOT_VERIFIED
                val result = if (permission == CatalogAccess.AVAILABLE) catalogCall { catalog.lookup(input) } else unavailable(permission)
                if (current(revision)) when (result) {
                    is CatalogResult.Value -> publishBrowse(revision) { it.copy(entries = valid(listOf(result.value))) }
                    is CatalogResult.Failure -> failed(result, keepCapabilities = permission != CatalogAccess.AVAILABLE, revision = revision)
                }
            } catch (_: CancellationException) { }
            catch (error: Exception) { if (current(revision)) { diagnostics.report(FailureStage.CATALOG_LOAD, error)
                publishBrowse(revision) { it.copy(failure = CatalogResult.Failure(CatalogFailure.TEMPORARY)) } } }
            finally { publishBrowse(revision) { it.copy(loading = false) } }
        }
    }

    fun openLink() = synchronized(stateLock) {
        val snapshot = state.value
        if (closed || snapshot.loading || snapshot.saving || snapshot.storageFailed || snapshot.configured == null ||
            snapshot.link != null || snapshot.capabilities?.lookup == null || snapshot.capabilities.lookup == CatalogAccess.UNSUPPORTED) return@synchronized
        cancelLink()
        publish { it.copy(link = StreamLinkState()) }
    }

    fun dismissLink() = synchronized(stateLock) {
        if (state.value.link?.saving == true) return@synchronized
        cancelLink()
        publish { it.copy(link = null) }
    }

    fun editLink() = synchronized(stateLock) {
        val dialog = state.value.link ?: return@synchronized
        if (closed || state.value.saving || dialog.loading || dialog.saving) return@synchronized
        cancelLink()
        publish { it.copy(link = StreamLinkState()) }
    }

    private fun currentLink(revision: Long) = !closed && linkRevision.get() == revision && state.value.link != null
    private fun publishLink(revision: Long, change: (StreamLinkState) -> StreamLinkState) = publish {
        if (currentLink(revision)) it.copy(link = change(checkNotNull(it.link))) else it
    }

    fun resolveLink(input: String) = synchronized(stateLock) {
        val snapshot = state.value
        val dialog = snapshot.link ?: return@synchronized
        if (closed || snapshot.loading || snapshot.saving || dialog.saving || snapshot.storageFailed || snapshot.configured == null) return@synchronized
        dialog.failure?.retryAtEpochMs?.let { if (clockMs() < it) return@synchronized }
        cancelLink()
        val revision = linkRevision.get()
        // The model's rule: the trimmed input, or null when it is refused.
        val normalized = if (wellFormedUtf16(input)) linkInput(input) else null
        if (normalized == null) {
            publishLink(revision) { StreamLinkState(failure = CatalogResult.Failure(CatalogFailure.INVALID_INPUT)) }
            return@synchronized
        }
        publishLink(revision) { StreamLinkState(loading = true) }
        linkJob = scope.launch {
            try {
                val permission = state.value.capabilities?.lookup ?: CatalogAccess.NOT_VERIFIED
                val result = if (permission == CatalogAccess.AVAILABLE)
                    catalogCall { catalog.lookup(normalized) } else unavailable(permission)
                synchronized(stateLock) {
                    if (!currentLink(revision)) return@synchronized
                    when (result) {
                        is CatalogResult.Value -> publishLink(revision) {
                            if (result.value.resource.providerId == catalog.providerId) StreamLinkState(entry = result.value)
                            else StreamLinkState(failure = CatalogResult.Failure(CatalogFailure.INVALID_INPUT))
                        }
                        is CatalogResult.Failure -> {
                            if (catalogFailureClears(result.reason))
                                clearDiscovery(result, keepCapabilities = permission != CatalogAccess.AVAILABLE, keepLink = true)
                            publishLink(revision) { StreamLinkState(failure = result) }
                        }
                    }
                }
            } catch (_: CancellationException) {
                // Dismissal and supersession never publish a late resolution.
            } catch (error: Exception) {
                if (currentLink(revision)) {
                    diagnostics.report(FailureStage.CATALOG_LOAD, error)
                    publishLink(revision) { StreamLinkState(failure = CatalogResult.Failure(CatalogFailure.TEMPORARY)) }
                }
            } finally { publishLink(revision) { it.copy(loading = false) } }
        }
    }

    fun addLink() = synchronized(stateLock) {
        val snapshot = state.value
        val dialog = snapshot.link ?: return@synchronized
        val entry = dialog.entry ?: return@synchronized
        if (closed || snapshot.loading || snapshot.saving || dialog.loading || dialog.saving || snapshot.storageFailed || snapshot.configured == null) return@synchronized
        val message = catalogAddRefusal(snapshot.configured.any { it.entry.resource == entry.resource },
            snapshot.configured.size >= MAX_CONFIGURED_SOURCES, entry.resource.providerId != catalog.providerId)
            ?.let { catalogNoticeText(it).render() }
        if (message != null) { publish { it.copy(link = dialog.copy(message = message)) }; return@synchronized }
        val revision = linkRevision.get()
        mutate(expectedLinkRevision = revision) { store.add(entry, knownReplayLength(entry.resource), legacy) }
        Unit
    }

    // Public share entries are already normalized at the share boundary. This
    // only presents a preview; explicit Add remains the sole persistent action.
    fun preview(entry: CatalogEntry): Boolean {
        val currentState = state.value
        if (closed || currentState.loading || currentState.saving || currentState.configured == null || currentState.storageFailed ||
            currentState.capabilities?.lookup != CatalogAccess.AVAILABLE || currentState.link != null) return false
        if (entry.resource.providerId != catalog.providerId) return false
        cancelBrowse()
        resetNavigation()
        lastLookup = null
        lastRefreshId = null
        initialQueryChosen = true
        var previewed = false
        publish {
            previewed = true
            it.copy(query = CatalogQuery(), entries = listOf(entry), nextCursor = null, pageRequest = null, pageFailure = null,
                failure = null, message = null, resultsTruncated = false, privacyRevision = it.privacyRevision + 1,
                selectedTabId = null)
        }
        return previewed
    }

    fun refresh(id: String) {
        val snapshot = state.value
        if (closed || snapshot.loading || snapshot.saving || snapshot.configured == null || snapshot.storageFailed || snapshot.link != null) return
        snapshot.failure?.retryAtEpochMs?.let { if (clockMs() < it) return }
        val source = snapshot.configured.singleOrNull { it.id == id }
        if (source == null || source.instanceId != instance.id || source.entry.resource.providerId != catalog.providerId) {
            lastRefreshId = null
            publish { it.copy(failure = CatalogResult.Failure(CatalogFailure.INVALID_INPUT)) }
            return
        }
        val permission = snapshot.capabilities?.refresh ?: CatalogAccess.NOT_VERIFIED
        if (permission != CatalogAccess.AVAILABLE) {
            lastRefreshId = null
            failed(unavailable(permission), keepCapabilities = true)
            return
        }
        cancelBrowse(); val revision = browseRevision.get()
        resetNavigation()
        lastLookup = null
        lastRefreshId = id
        publish { it.copy(loading = true, failure = null, message = null, entries = emptyList(), nextCursor = null, pageRequest = null, pageFailure = null,
            query = CatalogQuery(collectionId = it.query.collectionId), resultsTruncated = false,
            privacyRevision = privacyRevisions.incrementAndGet()) }
        browseJob = scope.launch {
            try {
                val result = catalogCall { catalog.refresh(source.entry.resource) }
                if (!current(revision)) return@launch
                when (result) {
                    is CatalogResult.Value -> {
                        check(result.value.resource == source.entry.resource)
                        // Close/supersession before this boundary discards retrieval.
                        // An accepted write then owns its independent lifecycle and
                        // the store rereads the latest UUID/order/quality atomically.
                        // A missing real length is asked again after the refresh.
                        val resource = result.value.resource
                        synchronized(stateLock) { configuredLengths.retry(resource) }
                        mutate(refreshId = id, expectedBrowseRevision = revision) {
                            store.refresh(id, result.value, knownReplayLength(resource), legacy)
                        }
                    }
                    is CatalogResult.Failure -> failed(result, revision = revision)
                }
            } catch (_: CancellationException) { }
            catch (error: Exception) {
                if (current(revision)) {
                    diagnostics.report(FailureStage.CATALOG_LOAD, error)
                    publishBrowse(revision) { it.copy(failure = CatalogResult.Failure(CatalogFailure.TEMPORARY)) }
                }
            } finally { publishBrowse(revision) { it.copy(loading = false) }; fetchLengths() }
        }
    }
    // A broadcast's real length already read this session, if any.
    private fun knownReplayLength(resource: CatalogResource) =
        lengths.cache[resource]?.takeIf { resource.intent == CatalogIntent.BROADCAST }

    private fun mutate(refreshId: String? = null, expectedBrowseRevision: Long? = null,
        expectedLinkRevision: Long? = null, action: () -> List<ConfiguredSource>): Job? {
        val job = synchronized(stateLock) {
            if (closed || state.value.saving || state.value.configured == null || state.value.storageFailed ||
                expectedBrowseRevision == null && state.value.loading ||
                expectedBrowseRevision != null && !current(expectedBrowseRevision) ||
                expectedLinkRevision == null && state.value.link != null ||
                expectedLinkRevision != null && !currentLink(expectedLinkRevision)) return null
            if (refreshId == null) lastRefreshId = null
            val revision = mutationRevision.incrementAndGet()
            publish { it.copy(saving = true, loading = if (expectedBrowseRevision != null) false else it.loading, message = null,
                link = if (expectedLinkRevision != null) it.link?.copy(saving = true, message = null) else it.link) }
            // Track acceptance under the close gate, but start disk work only
            // after releasing it. Accepted writes survive Activity destruction.
            val accepted = writes.launch(start = CoroutineStart.LAZY) {
                try {
                    val configured = action()
                    if (!closed && mutationRevision.get() == revision) publish {
                        if (refreshId != null) lastRefreshId = null
                        it.copy(configured = configured, failure = if (refreshId != null) null else it.failure,
                            message = null, link = if (expectedLinkRevision != null && currentLink(expectedLinkRevision)) null else it.link) }
                    // An added or refreshed broadcast may still need its real length.
                    fetchLengths()
                } catch (error: Exception) {
                    diagnostics.report(FailureStage.CONFIGURED_SOURCES_WRITE, error)
                    if (!closed && mutationRevision.get() == revision)
                        publish { it.copy(failure = if (refreshId != null) CatalogResult.Failure(CatalogFailure.TEMPORARY) else it.failure,
                            message = if (expectedLinkRevision == null) catalogNoticeText(CatalogNotice.STREAMS_SAVE_FAILED).render() else it.message,
                            link = if (expectedLinkRevision != null && currentLink(expectedLinkRevision))
                                it.link?.copy(saving = false, message = catalogNoticeText(CatalogNotice.STREAM_SAVE_FAILED).render()) else it.link) }
                } finally {
                    if (!closed && mutationRevision.get() == revision) publish { it.copy(saving = false) }
                    if (closed) writes.cancel()
                }
            }
            pendingMutation = accepted; StreamManagementWrites.track(instance.id, accepted)
            accepted
        }
        job.start()
        return job
    }
    fun add(entry: CatalogEntry) {
        if (entry.resource.providerId != catalog.providerId) { publish { it.copy(failure = CatalogResult.Failure(CatalogFailure.INVALID_INPUT)) }; return }
        mutate { store.add(entry, knownReplayLength(entry.resource), legacy) }
    }
    fun remove(id: String) { mutate { store.remove(id, legacy) } }
    fun move(id: String, delta: Int) { mutate { store.move(id, delta, legacy) } }
    fun reorder(ids: List<String>): Job? {
        val requested = ids.toList()
        return mutate { store.reorder(requested, legacy) }
    }
    override fun close() {
        synchronized(stateLock) {
            if (closed) return
            closed = true
            lastLookup = null
            lastRefreshId = null
            parents.clear()
            roots.clear()
            staleContinuations.clear()
            mutableState.value = mutableState.value.let { it.copy(entries = emptyList(), nextCursor = null, pageRequest = null, pageFailure = null,
                capabilities = null, query = CatalogQuery(), failure = null, loading = false,
                resultsTruncated = false, privacyRevision = privacyRevisions.incrementAndGet(), retainedDiscoveryContextIds = emptyList(),
                childHeading = null, childTitle = null, navigationBackLabel = null, selectedTabId = null, link = null,
                childGroups = emptyList(), childGroup = null) }
        }
        cancelBrowse(); cancelLink(); mutationRevision.incrementAndGet()
        // Adapter close can cancel blocking requests; keep it off the UI thread.
        CoroutineScope(io).launch { diagnostics.cleanup(FailureStage.CATALOG_CLOSE) { catalog.close() } }
        if (pendingMutation?.isCompleted != false) writes.cancel()
    }
}
