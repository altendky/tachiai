package net.fstab.tachiai.feature.connections

import java.util.concurrent.atomic.AtomicLong
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import net.fstab.tachiai.core.CatalogPageFailure
import net.fstab.tachiai.core.CatalogResourceKey
import net.fstab.tachiai.core.FindStreamsAnswer
import net.fstab.tachiai.core.FindStreamsCapabilities
import net.fstab.tachiai.core.FindStreamsChildren
import net.fstab.tachiai.core.FindStreamsCollection
import net.fstab.tachiai.core.FindStreamsEffect
import net.fstab.tachiai.core.FindStreamsEntry
import net.fstab.tachiai.core.FindStreamsEvent
import net.fstab.tachiai.core.FindStreamsFailure
import net.fstab.tachiai.core.FindStreamsGroup
import net.fstab.tachiai.core.FindStreamsLengthAnswer
import net.fstab.tachiai.core.FindStreamsQuery
import net.fstab.tachiai.core.FindStreamsSetup
import net.fstab.tachiai.core.FindStreamsState
import net.fstab.tachiai.core.FindStreamsStream
import net.fstab.tachiai.core.FindStreamsUpdate
import net.fstab.tachiai.core.FindStreamsWrite
import net.fstab.tachiai.core.ReplayLength
import net.fstab.tachiai.core.StreamAvailability
import net.fstab.tachiai.core.catalogNoticeText
import net.fstab.tachiai.core.findStreamsNext
import net.fstab.tachiai.core.findStreamsStart
import net.fstab.tachiai.model.linkInput
import net.fstab.tachiai.core.render
import net.fstab.tachiai.model.ProviderDataRead
import net.fstab.tachiai.model.ProviderDataStore
import net.fstab.tachiai.model.StreamField
import net.fstab.tachiai.model.StreamReplayLength
import net.fstab.tachiai.model.providerDataListed
import net.fstab.tachiai.model.providerDataRefreshed
import net.fstab.tachiai.model.providerDataReplayLengths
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
    // No route of the provider works: Retry looks for one (#1709).
    val noRoute: Boolean = false,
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

// The session's records and the controller's, both ways (#1555).
private fun CatalogResourceKey.resource() = CatalogResource(ProviderId(provider), kind, identity, CatalogIntent.valueOf(intent))
internal fun CatalogEntry.core() = FindStreamsEntry(resource.coreKey(), title, StreamAvailability.valueOf(availability.name),
    scheduledStartEpochMs, durationSeconds, broadcastTimes)
private fun FindStreamsEntry.android() = CatalogEntry(key.resource(), title, CatalogAvailability.valueOf(availability.name),
    scheduledStartMs, durationSeconds, broadcastTimes)
private fun ConfiguredSource.core() = FindStreamsStream(id, instanceId, entry.core(), replayLengthSeconds)
private fun CatalogQuery.core() = FindStreamsQuery(collectionId, search, parent?.coreKey(), newest, group)
private fun FindStreamsQuery.android() = CatalogQuery(collection, search, null, parent?.resource(), newest, group)
private fun FindStreamsFailure.android() = CatalogResult.Failure(failure.catalog(), retryAtMs)
private fun CatalogResult.Failure.answer() = FindStreamsAnswer.Failed(reason.page(), retryAtEpochMs)
// A child list's access is its kind's unless the aggregate children access denies it.
private fun CatalogCapabilities.core() = FindStreamsCapabilities(browse.core(), search.core(), lookup.core(), refresh.core(),
    collections.map { FindStreamsCollection(it.id, it.title, it.access.core()) },
    childCapabilities.map { FindStreamsChildren(it.kind, it.intent.name,
        (if (children == CatalogAccess.AVAILABLE) it.access else children).core(), it.headingPrefix) },
    browseTitle, initialCollectionId)

// Find streams for one provider instance: the shared core's session (#1555)
// decides every listing, Back step, kept tab, rebuild, retry, replay-length
// request and which actions wait; this controller reads and writes for it and
// publishes its state. Every provider read also goes through the provider-data
// store (#1995), and rows on screen take the store's newer reads.
internal class StreamManagementController(
    private val instance: ProviderInstance,
    @Volatile private var catalog: ProviderCatalog,
    private val store: ConfiguredSourceStore,
    private val legacy: () -> List<ConfiguredSource>,
    private val scope: CoroutineScope,
    private val io: CoroutineDispatcher = Dispatchers.IO,
    private val diagnostics: FailureReporter = FailureReporter.NONE,
    private val notice: String? = null,
    private val clockMs: () -> Long = System::currentTimeMillis,
    private val lengthCache: ReplayLengthCache = ReplayLengthCache.session,
    private val providerData: ProviderDataFile? = null,
) : AutoCloseable {
    // Each controller counts its privacy revisions and listing contexts above
    // every earlier controller's.
    private companion object { val revisions = AtomicLong(); const val SPAN = 1L shl 32 }
    init {
        require(catalog.instanceId == instance.id && catalog.providerId ==
            ProviderId(instance.service.name.lowercase(java.util.Locale.ROOT)))
    }
    private val stateLock = Any()
    @Volatile private var session: FindStreamsState = revisions.addAndGet(SPAN).let { base ->
        findStreamsStart(FindStreamsSetup(catalog.providerId.value, instance.id, DISCOVERY_ALL_TAB,
            MAX_CONFIGURED_SOURCES, base, base))
    }
    // The configured streams and capabilities the session last accepted, with
    // what only this platform shows (quality, labels).
    private var configured: List<ConfiguredSource>? = null // stateLock
    private var capabilities: CatalogCapabilities? = null // stateLock
    private val mutableState = MutableStateFlow(render(session))
    val state: StateFlow<StreamManagementState> = mutableState
    private val catalogCalls = Mutex()
    private val writes = CoroutineScope(SupervisorJob() + io)
    private val jobs = mutableMapOf<Long, Job>() // stateLock
    // Work started after the state lock is released: writes.
    private val after = mutableListOf<() -> Unit>() // stateLock
    private var depth = 0 // stateLock
    private var written: Job? = null // stateLock; the write the last event started
    @Volatile private var closed = false
    // Looks for a working route again and gives the catalog on it.
    private var findRoute: suspend () -> ProviderCatalog? = { null }
    @Volatile var pendingMutation: Job? = null
        private set
    private var observing: Job? = null // stateLock

    private fun render(s: FindStreamsState) = StreamManagementState(instance,
        configured = if (s.streams != null) configured else null,
        capabilities = if (s.capabilities != null) capabilities else null,
        query = s.shown.query.android(), entries = s.shown.entries.map { it.android() }, nextCursor = s.shown.nextCursor,
        pageRequest = s.shown.requested, pageFailure = s.shown.pageFailure, loading = s.loading, saving = s.saving,
        storageFailed = s.streamsUnreadable, failure = s.shown.failure?.android(),
        message = s.notice?.let { catalogNoticeText(it).render() }, catalogNotice = notice, privacyRevision = s.privacy,
        resultsTruncated = s.shown.truncated, discoveryContextId = s.shown.id,
        retainedDiscoveryContextIds = (s.roots.map { it.listing.id } + s.parents.map { it.id }).distinct().filterNot { it == s.shown.id },
        childHeading = s.shown.heading, childTitle = s.shown.title, navigationBackLabel = s.shown.backLabel?.render(),
        selectedTabId = s.tab,
        link = s.link?.let { StreamLinkState(it.loading, it.entry?.android(), it.failure?.android(),
            it.notice?.let { notice -> catalogNoticeText(notice).render() }, it.saving) },
        childGroups = s.shown.groups.map { CatalogChildGroup(it.id, it.title) }, childGroup = s.shown.group,
        noRoute = s.noRoute)

    // One event: the session's next state, published, then its effects.
    // `adopt` keeps this platform's copy of an answer the session accepted.
    private fun apply(event: FindStreamsEvent, adopt: () -> Unit = {}): FindStreamsUpdate {
        val started = mutableListOf<() -> Unit>()
        val update = synchronized(stateLock) {
            depth++
            try {
                val wasClosed = session.closed
                val update = findStreamsNext(session, event)
                session = update.state
                if (update.accepted) adopt()
                update.effects.forEach(::perform)
                if (!wasClosed) mutableState.value = render(session)
                update
            } finally {
                if (--depth == 0) { started += after; after.clear() }
            }
        }
        started.forEach { it() }
        return update
    }

    private fun perform(effect: FindStreamsEffect) {
        when (effect) {
            is FindStreamsEffect.FindRoute -> read(effect.call) {
                val found = findRoute()
                if (found != null) use(found)
                FindStreamsAnswer.Route(found != null) to {}
            }
            is FindStreamsEffect.ReadStreams -> read(effect.call, FailureStage.CONFIGURED_SOURCES_READ, FindStreamsAnswer.Unreadable) {
                StreamManagementWrites.await(instance.id)
                val read = withContext(io) {
                    // The store first: the streams read after it are never newer than it.
                    providerData?.let { runCatching { it.load() } }
                    store.read(legacy)
                }
                FindStreamsAnswer.Streams(read.map { it.core() }) to { configured = read }
            }
            is FindStreamsEffect.ReadCapabilities -> read(effect.call) {
                val read = catalogCall { catalog.capabilities() }
                FindStreamsAnswer.Capabilities(read.core()) to { capabilities = read }
            }
            is FindStreamsEffect.Browse -> read(effect.call) {
                val query = effect.query.android().copy(cursor = effect.cursor)
                when (val result = catalogCall { catalog.browse(query) }) {
                    is CatalogResult.Value -> FindStreamsAnswer.Page(valid(result.value.entries).also { recordListed(it) }.map { it.core() },
                        result.value.nextCursor, result.value.groups.map { FindStreamsGroup(it.id, it.title) }, result.value.group)
                    is CatalogResult.Failure -> result.answer()
                } to {}
            }
            is FindStreamsEffect.Lookup -> {
                // A listed lookup's entry must be this provider's; the link dialog refuses another's itself.
                val listed = session.linkCall != effect.call
                read(effect.call) {
                    when (val result = catalogCall { catalog.lookup(effect.input) }) {
                        is CatalogResult.Value -> FindStreamsAnswer.Entry((if (listed) valid(listOf(result.value)).single() else result.value)
                            .also { recordListed(listOf(it)) }.core())
                        is CatalogResult.Failure -> result.answer()
                    } to {}
                }
            }
            is FindStreamsEffect.Refresh -> read(effect.call) {
                val resource = effect.key.resource()
                when (val result = catalogCall { catalog.refresh(resource) }) {
                    is CatalogResult.Value -> {
                        check(result.value.resource == resource)
                        val entry = result.value
                        record { listOf(providerDataRefreshed(entry.providerData(instance.id),
                            entry.unread.map { StreamField.valueOf(it.name) }, clockMs())) }
                        FindStreamsAnswer.Refreshed(result.value.core(), result.value.unread)
                    }
                    is CatalogResult.Failure -> result.answer()
                } to {}
            }
            is FindStreamsEffect.Cancel -> jobs.remove(effect.call)?.cancel()
            is FindStreamsEffect.Write -> write(effect)
            is FindStreamsEffect.LookUpLengths -> apply(FindStreamsEvent.KnownLengths(effect.keys.mapNotNull { key ->
                lengthCache[key.resource()]?.let { ReplayLength(key, it) }
            }))
            is FindStreamsEffect.ReadLengths -> readLengths(effect.run, effect.keys.map { it.resource() })
            // Ends a running length request early, before another may start;
            // the catalog call waiting behind it then proceeds.
            FindStreamsEffect.CancelLengths -> runCatching { catalog.cancelReplayLengths() }
            is FindStreamsEffect.CacheLengths -> effect.lengths.associate { it.key.resource() to it.seconds }
                .let { lengthCache.record(it.keys, it) }
            is FindStreamsEffect.StoreLengths -> storeLengths(effect.lengths.associate { it.key.resource() to it.seconds })
            is FindStreamsEffect.StreamLengths -> configured = configured?.map { source ->
                effect.lengths.firstOrNull { it.id == source.id }?.let { source.copy(replayLengthSeconds = it.seconds) } ?: source
            }
        }
    }

    // The catalog on a route found again takes the refused one's place.
    private fun use(found: ProviderCatalog) {
        val unused = synchronized(stateLock) { if (closed) found else catalog.also { catalog = found } }
        close(unused)
    }
    // Adapter close can cancel blocking requests; keep it off the UI thread.
    private fun close(unused: ProviderCatalog) {
        CoroutineScope(io).launch { diagnostics.cleanup(FailureStage.CATALOG_CLOSE) { unused.close() } }
    }

    private fun valid(entries: List<CatalogEntry>): List<CatalogEntry> = entries.also {
        check(it.all { entry -> entry.resource.providerId == catalog.providerId })
    }
    // Provider adapters may discard opaque continuations whenever another
    // query or lookup runs; the session marks them and rebuilds.
    private suspend fun <T> catalogCall(action: () -> T): T = withContext(io) { catalogCalls.withLock { action() } }

    // A provider read goes through the provider-data store's one merge
    // (#1995) before the session sees it, so a stream saved from the read is
    // never newer than the store; the store's newer reads are then saved into
    // this instance's streams. The store is a cache: a failed read or write of
    // it changes nothing shown and is not a catalog failure.
    private suspend fun record(reads: () -> List<ProviderDataRead>) {
        val data = providerData ?: return
        withContext(io) {
            try {
                val list = reads()
                if (list.isNotEmpty()) data.merge(list) { store.mergeProviderData(it) }
            } catch (error: CancellationException) { throw error } catch (_: Exception) { }
        }
    }
    // Another provider's entry, which only the link dialog may show, is not this instance's.
    private suspend fun recordListed(entries: List<CatalogEntry>) {
        record { entries.filter { it.resource.providerId == catalog.providerId }
            .map { providerDataListed(it.providerData(instance.id), clockMs()) } }
    }

    // The store changed (#1995): rows on screen take its newer reads by the
    // shared model's rule, as the stored streams already have.
    private fun providerDataChanged(data: ProviderDataStore) {
        synchronized(stateLock) {
            if (closed || session.streams == null) return
            val merged = store.withProviderData(configured ?: return, data) ?: return
            configured = merged
            apply(FindStreamsEvent.StreamsChanged(merged.map { it.core() }))
        }
    }

    // A read answers the session once: its result, a thrown error as a
    // temporary failure (or `thrown`) and a stopped read as cancelled.
    private fun read(call: Long, stage: FailureStage = FailureStage.CATALOG_LOAD,
        thrown: FindStreamsAnswer = FindStreamsAnswer.Failed(CatalogPageFailure.TEMPORARY, null),
        work: suspend () -> Pair<FindStreamsAnswer, () -> Unit>) {
        jobs[call] = scope.launch(start = CoroutineStart.ATOMIC) {
            val (answer, adopt) = try { work() }
                catch (_: CancellationException) { FindStreamsAnswer.Cancelled to {} }
                catch (error: Exception) {
                    val current = synchronized(stateLock) { session.read?.call == call || session.linkCall == call }
                    if (current && !closed) diagnostics.report(stage, error)
                    thrown to {}
                }
            synchronized(stateLock) { jobs.remove(call) }
            apply(FindStreamsEvent.Answer(call, answer), adopt)
        }
    }

    // Replay lengths (#672): background requests the session schedules once
    // no other catalog call runs. They leave continuations untouched.
    private fun readLengths(run: Long, asked: List<CatalogResource>) {
        val current = { !closed && session.lengths.run == run }
        scope.launch(start = CoroutineStart.ATOMIC) {
            var result: CatalogResult<Map<CatalogResource, Long>>? = null
            try {
                result = withContext(io) { catalogCalls.withLock { if (current()) catalog.replayLengths(asked, current) else null } }
            } catch (_: CancellationException) {
            } catch (_: Exception) { result = CatalogResult.Failure(CatalogFailure.TEMPORARY) }
            (result as? CatalogResult.Value)?.value?.let { lengths ->
                record { providerDataReplayLengths(instance.id, lengths.map { (resource, seconds) ->
                    StreamReplayLength(resource.model(), seconds) }, clockMs()) }
            }
            apply(FindStreamsEvent.LengthsAnswered(run, when (result) {
                null -> FindStreamsLengthAnswer.NotSent
                is CatalogResult.Value -> FindStreamsLengthAnswer.Read(result.value.map { (resource, seconds) ->
                    ReplayLength(resource.coreKey(), seconds) })
                is CatalogResult.Failure -> FindStreamsLengthAnswer.Failed(result.reason.page())
            }))
        }
    }

    // Saves known real lengths of configured broadcasts, in the background and
    // without the saving state.
    private fun storeLengths(known: Map<CatalogResource, Long>) {
        val write = writes.launch(start = CoroutineStart.LAZY) {
            var saved: List<ConfiguredSource>? = null
            try { saved = store.recordReplayLengths(known, legacy) }
            catch (error: Exception) { diagnostics.report(FailureStage.CONFIGURED_SOURCES_WRITE, error) }
            apply(FindStreamsEvent.LengthsStored(saved?.map { it.core() }))
        }
        StreamManagementWrites.track(instance.id, write)
        after += { write.start() }
    }

    // A broadcast's real length already read this session, if any.
    private fun knownReplayLength(key: CatalogResourceKey?) = key?.let { lengthCache[it.resource()] }

    // Track acceptance under the close gate, but start disk work only after
    // releasing it. Accepted writes survive Activity destruction.
    private fun write(effect: FindStreamsEffect.Write) {
        val length = knownReplayLength(effect.lengthOf)
        val accepted = writes.launch(start = CoroutineStart.LAZY) {
            try {
                val saved = when (val write = effect.write) {
                    is FindStreamsWrite.Add -> store.add(write.entry.android(), length, legacy)
                    is FindStreamsWrite.Remove -> store.remove(write.id, legacy)
                    is FindStreamsWrite.Move -> store.move(write.id, write.delta, legacy)
                    is FindStreamsWrite.Reorder -> store.reorder(write.ids, legacy)
                    is FindStreamsWrite.Refresh -> store.refresh(write.id, write.entry.android(), write.unread, length, legacy)
                }
                apply(FindStreamsEvent.Written(effect.mutation, saved.map { it.core() })) { configured = saved }
            } catch (error: Exception) {
                diagnostics.report(FailureStage.CONFIGURED_SOURCES_WRITE, error)
                apply(FindStreamsEvent.Written(effect.mutation, null))
            } finally {
                if (closed) writes.cancel()
            }
        }
        pendingMutation = accepted; StreamManagementWrites.track(instance.id, accepted)
        written = accepted
        after += { accepted.start() }
    }
    // Starts a write when the session accepts it.
    private fun mutate(event: FindStreamsEvent): Job? {
        val update = apply(event)
        return if (update.accepted) synchronized(stateLock) { written } else null
    }

    fun load() {
        val data = providerData
        if (data != null) synchronized(stateLock) {
            if (observing == null && !closed) observing = scope.launch { data.state.collect { providerDataChanged(it) } }
        }
        apply(FindStreamsEvent.Load)
    }
    // No route of the provider worked, so Retry has [find] look for one.
    fun noRoute(find: suspend () -> ProviderCatalog?) { findRoute = find; apply(FindStreamsEvent.NoRoute) }
    fun all() { apply(FindStreamsEvent.SelectTab(DISCOVERY_ALL_TAB)) }
    // The shared core trims and checks the search (#1555).
    fun search(text: String) { apply(FindStreamsEvent.Search(text)) }
    fun collection(id: String) { apply(FindStreamsEvent.SelectTab(id)) }
    fun children(resource: CatalogResource) { apply(FindStreamsEvent.Children(resource.coreKey())) }
    // Lists another of the browsed parent's provider groups (#622). Like a
    // Find streams tab it replaces this listing without adding a Back step.
    fun childGroup(id: String) { apply(FindStreamsEvent.ChildGroup(id)) }
    fun back(): Boolean = apply(FindStreamsEvent.Back).accepted
    // The user is near the end of the listing (#1179): the shared core decides
    // whether to read the next page now; it reads each page once.
    fun more() { apply(FindStreamsEvent.NearEnd) }
    // Retries the failed next page in place.
    fun retryPage() { apply(FindStreamsEvent.RetryPage(clockMs())) }
    // What Retry does is the shared core's (#1555).
    fun retry() { apply(FindStreamsEvent.Retry(clockMs())) }
    fun lookup(input: String) { apply(FindStreamsEvent.Lookup(input, wellFormedUtf16(input) && linkInput(input) != null)) }
    fun openLink() { apply(FindStreamsEvent.OpenLink) }
    fun dismissLink() { apply(FindStreamsEvent.DismissLink) }
    fun editLink() { apply(FindStreamsEvent.EditLink) }
    // The model's rule: the trimmed input, or null when it is refused.
    fun resolveLink(input: String) {
        apply(FindStreamsEvent.ResolveLink(if (wellFormedUtf16(input)) linkInput(input) else null, clockMs()))
    }
    fun addLink() { mutate(FindStreamsEvent.AddLink) }
    // Public share entries are already normalized at the share boundary. This
    // only presents a preview; explicit Add remains the sole persistent action.
    fun preview(entry: CatalogEntry): Boolean = apply(FindStreamsEvent.Preview(entry.core())).accepted
        .also { shown -> if (shown && providerData != null) scope.launch { recordListed(listOf(entry)) } }
    fun refresh(id: String) { apply(FindStreamsEvent.Refresh(id, clockMs())) }
    fun add(entry: CatalogEntry) { mutate(FindStreamsEvent.Add(entry.core())) }
    fun remove(id: String) { mutate(FindStreamsEvent.Remove(id)) }
    fun move(id: String, delta: Int) { mutate(FindStreamsEvent.Move(id, delta)) }
    fun reorder(ids: List<String>): Job? = mutate(FindStreamsEvent.Reorder(ids.toList()))
    override fun close() {
        synchronized(stateLock) { if (closed) return; closed = true; observing?.cancel() }
        apply(FindStreamsEvent.Close)
        close(catalog)
        if (pendingMutation?.isCompleted != false) writes.cancel()
    }
}
