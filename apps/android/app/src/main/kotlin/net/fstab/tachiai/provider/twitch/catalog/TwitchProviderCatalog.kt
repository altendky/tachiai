package net.fstab.tachiai.provider.twitch.catalog

import java.util.UUID
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import net.fstab.tachiai.core.TwitchCatalogScope
import net.fstab.tachiai.core.TwitchContinuation
import net.fstab.tachiai.core.TwitchContinuationTake
import net.fstab.tachiai.core.TwitchHelixCursorStep
import net.fstab.tachiai.core.TwitchHelixExactUser
import net.fstab.tachiai.core.TwitchHelixExactVideo
import net.fstab.tachiai.core.TwitchHelixLiveCheck
import net.fstab.tachiai.core.TwitchHelixRetries
import net.fstab.tachiai.core.TwitchHelixStatusPlan
import net.fstab.tachiai.core.TwitchHelixUserKey
import net.fstab.tachiai.core.TwitchLiveIdsState
import net.fstab.tachiai.core.TwitchLiveIdsStep
import net.fstab.tachiai.core.twitchCatalogScope
import net.fstab.tachiai.core.twitchContinuationIssue
import net.fstab.tachiai.core.twitchContinuationTake
import net.fstab.tachiai.core.twitchListingDistinct
import net.fstab.tachiai.core.twitchSearchAvailability
import net.fstab.tachiai.core.twitchHelixCursorStep
import net.fstab.tachiai.core.twitchHelixExactUser
import net.fstab.tachiai.core.twitchHelixExactVideo
import net.fstab.tachiai.core.twitchHelixLiveCheck
import net.fstab.tachiai.core.twitchHelixStatusPlan
import net.fstab.tachiai.core.twitchHelixVideosOwned
import net.fstab.tachiai.core.twitchLiveIdsStep
import net.fstab.tachiai.core.TwitchFollowingStep
import net.fstab.tachiai.core.TwitchHelixQuery
import net.fstab.tachiai.core.twitchFollowingStart
import net.fstab.tachiai.core.twitchFollowingStep
import net.fstab.tachiai.core.TwitchAccountState
import net.fstab.tachiai.core.TwitchAuthFailure
import net.fstab.tachiai.core.twitchCatalogAccess
import net.fstab.tachiai.core.twitchCatalogAccountFailure
import net.fstab.tachiai.core.twitchHelixLimits
import net.fstab.tachiai.core.twitchLiveIdentityConfirmation
import net.fstab.tachiai.presentation.ProviderId
import net.fstab.tachiai.presentation.coreKey
import net.fstab.tachiai.presentation.PrototypeService
import net.fstab.tachiai.presentation.defaultProviderInstanceId
import net.fstab.tachiai.presentation.validProviderInstanceId
import net.fstab.tachiai.platform.network.ProviderTransportEvidence
import net.fstab.tachiai.platform.network.ProviderTransportFailureCarrier
import net.fstab.tachiai.provider.catalog.*
import net.fstab.tachiai.provider.twitch.TwitchAccessCase
import net.fstab.tachiai.provider.twitch.validTwitchPlaybackResource

// Supported, account-backed discovery and transient live identity preparation.
// Native entitlement stays separate; no login, cursor or provider URL is saved.
// The shared core decides what each answer's status means, when a listing may
// continue and whether a page answers its request (#991); this adapter keeps
// the grant, the continuations and the requests.
internal class TwitchProviderCatalog(
    override val instanceId: String,
    private val session: TwitchCatalogSession,
    private val transportFactory: (canRequest: () -> Boolean) -> TwitchHelixTransport,
    private val canPublish: () -> Boolean = { true },
    private val wallMs: () -> Long = System::currentTimeMillis,
    private val waitMs: (Long) -> Unit = Thread::sleep,
    private val canPublishLocally: () -> Boolean = { true },
    // After a cancelled check (#1618) the lists' access comes from the saved
    // account alone.
    private val checksAccount: Boolean = true,
) : ProviderCatalog, TwitchLiveIdentityResolver {
    init {
        require(validProviderInstanceId(instanceId))
        require(instanceId != defaultProviderInstanceId(PrototypeService.ABEMA))
        require(session.instanceId == instanceId)
    }
    override val providerId = ProviderId("twitch")
    private val operationLock = Any()
    private val cursorLock = Any()
    private val identityLock = Any()
    private val identities = linkedMapOf<TwitchLiveIdentity, LiveHandle>()
    private val revision = AtomicLong()
    private val active = AtomicReference<TwitchHelixTransport?>()
    @Volatile private var closed = false
    private var cursorGeneration: String? = null
    private var authorizedBefore = false
    // The shared core keeps each continuation's listing, owner and cursor
    // and forgets the oldest past its limit (#1552).
    private var continuations = emptyList<TwitchContinuation>()
    private class Abort(val failure: CatalogFailure, val retryAt: Long? = null,
        val transport: ProviderTransportEvidence? = null) : Exception(failure.name)
    private class Restart(val lease: TwitchCatalogLease) : Exception("AUTHORIZATION_CHANGED")
    private class RetryBudget(var refreshed: Boolean = false, var retriedService: Boolean = false)
    private class Context(val localRevision: Long, val lease: TwitchCatalogLease, val budget: RetryBudget)
    private class LiveHandle(val context: Context, var confirming: Boolean = false, var confirmed: Boolean = false)
    private companion object {
        val MAX_LIVE_HANDLES = twitchHelixLimits().maxLiveIdentities
        val MAX_LIVE_IDS = twitchHelixLimits().maxIds
    }

    private fun available(): Boolean = !closed && try { canPublish() } catch (_: Exception) { false }
    private fun current(context: Context): Boolean = available() && context.localRevision == revision.get() &&
        try { session.isCurrent(context.lease) } catch (_: Exception) { false }
    private fun requireCurrent(context: Context) { if (!current(context)) throw Abort(CatalogFailure.ACCESS_REQUIRED) }
    private fun accessFailure(summary: TwitchCatalogSessionSummary): CatalogFailure =
        twitchCatalogAccountFailure(TwitchAccountState.valueOf(summary.state.name)).catalog()
    // A validation or refresh that never reached Twitch keeps its evidence (#271).
    private fun accessAbort(result: TwitchCatalogSessionResult): Abort = accessFailure(result.summary).let { failure ->
        Abort(failure, transport = result.transportFailure.takeIf { failure == CatalogFailure.TEMPORARY })
    }
    private fun clearContinuations() {
        synchronized(cursorLock) {
            continuations = emptyList()
            cursorGeneration = null
        }
        synchronized(identityLock) { identities.clear() }
    }
    private fun selectGeneration(lease: TwitchCatalogLease) = synchronized(cursorLock) {
        if (closed) throw Abort(CatalogFailure.ACCESS_REQUIRED)
        authorizedBefore = true
        if (cursorGeneration != lease.grant.generation) {
            continuations = emptyList()
            cursorGeneration = lease.grant.generation
            synchronized(identityLock) { identities.clear() }
        }
    }

    override fun capabilities(): CatalogCapabilities = synchronized(operationLock) {
        val access = if (!available()) CatalogAccess.NOT_VERIFIED else try {
            val result = if (checksAccount) session.validate()
                else TwitchCatalogSessionResult(session.readSummary())
            when {
                !available() -> CatalogAccess.NOT_VERIFIED
                result.lease != null && session.isCurrent(result.lease) -> {
                    selectGeneration(result.lease)
                    CatalogAccess.AVAILABLE
                }
                // The shared core's rule (twitch_catalog_access, #1382).
                else -> twitchCatalogAccess(TwitchAccountState.valueOf(result.summary.state.name),
                    result.summary.failure?.let { TwitchAuthFailure.valueOf(it.name) }).catalog()
            }
        } catch (_: Exception) { CatalogAccess.NOT_VERIFIED }
        if (access != CatalogAccess.AVAILABLE) clearContinuations()
        CatalogCapabilities(browse = access, search = access, lookup = access, children = access, refresh = access,
            playback = CatalogAccess.NOT_VERIFIED,
            collections = listOf(TWITCH_CATALOG_LABELS.collection("following", access),
                TWITCH_CATALOG_LABELS.collection("history", CatalogAccess.NOT_VERIFIED)),
            browseTitle = TWITCH_CATALOG_LABELS.browseTitle, initialCollectionId = TWITCH_CATALOG_LABELS.initialCollection,
            childCapabilities = listOf(TWITCH_CATALOG_LABELS.children("broadcaster", access)))
    }

    private fun <T> operation(required: Context? = null, work: (Context) -> T): CatalogResult<T> = synchronized(operationLock) {
        try {
            if (!available()) throw Abort(if (closed || synchronized(cursorLock) { authorizedBefore })
                CatalogFailure.ACCESS_REQUIRED else CatalogFailure.TEMPORARY)
            val local = revision.get()
            // Confirmation must keep its original lease and retry budget. Do
            // not validate/refresh an expired handle into a different admission.
            required?.let(::requireCurrent)
            var lease = required?.lease ?: session.validate().let { authorization ->
                authorization.lease ?: throw accessAbort(authorization)
            }
            selectGeneration(lease)
            val budget = required?.budget ?: RetryBudget()
            while (true) {
                val context = Context(local, lease, budget)
                requireCurrent(context)
                try {
                    val value = work(context)
                    requireCurrent(context)
                    return@synchronized CatalogResult.Value(value)
                } catch (restart: Restart) {
                    if (required != null) throw Abort(CatalogFailure.ACCESS_REQUIRED)
                    lease = restart.lease
                    selectGeneration(lease)
                } catch (error: Exception) {
                    // Transport cancellation can arrive before its response
                    // guard. A stale account/owner must clear discovery even
                    // when that exchange fails instead of returning metadata.
                    requireCurrent(context)
                    throw error
                }
            }
            @Suppress("UNREACHABLE_CODE") error("Unreachable")
        } catch (abort: Abort) {
            if (abort.failure == CatalogFailure.ACCESS_REQUIRED) clearContinuations()
            CatalogResult.Failure(abort.failure, abort.retryAt, abort.transport)
        } catch (error: TwitchHelixException) {
            CatalogResult.Failure(if (error.failure == TwitchHelixFailure.INVALID_INPUT)
                CatalogFailure.INVALID_INPUT else CatalogFailure.TEMPORARY)
        } catch (error: Exception) {
            // #271: a Helix request that failed before Twitch answered keeps
            // its transport evidence for the feed's classification.
            CatalogResult.Failure(CatalogFailure.TEMPORARY, null, (error as? ProviderTransportFailureCarrier)?.transportFailure)
        }
    }

    private fun execute(context: Context, request: TwitchHelixRequest): TwitchHelixResponse {
        while (true) {
            requireCurrent(context)
            val transport = transportFactory { current(context) }
            if (!active.compareAndSet(null, transport)) {
                transport.close()
                throw Abort(CatalogFailure.TEMPORARY)
            }
            val response = try {
                requireCurrent(context)
                transport.execute(context.lease.accessToken, request)
            } finally {
                active.compareAndSet(transport, null)
                transport.close()
            }
            requireCurrent(context)
            val plan = twitchHelixStatusPlan(request.operation, response.status, response.retryAtEpochMs,
                TwitchHelixRetries(context.budget.refreshed, context.budget.retriedService), wallMs())
            when (plan) {
                is TwitchHelixStatusPlan.Read -> return response
                is TwitchHelixStatusPlan.Refresh -> {
                    context.budget.refreshed = true
                    val refreshed = session.onUnauthorized(context.lease)
                    val lease = refreshed.lease ?: throw accessAbort(refreshed)
                    if (!available() || revision.get() != context.localRevision || !session.isCurrent(lease))
                        throw Abort(CatalogFailure.ACCESS_REQUIRED)
                    // Restart the complete operation: do not mix a preceding
                    // Following/user page with a new grant's status metadata.
                    throw Restart(lease)
                }
                is TwitchHelixStatusPlan.Retry -> {
                    context.budget.retriedService = true
                    requireCurrent(context); waitMs(plan.afterMs); requireCurrent(context)
                }
                is TwitchHelixStatusPlan.Failed -> throw Abort(plan.failure.catalog(), plan.retryAtMs)
            }
        }
    }

    // The listing a query asks for is the shared core's rule (#1552).
    private fun scope(query: CatalogQuery): TwitchCatalogScope =
        when (val scope = twitchCatalogScope(query.collectionId, query.search, query.parent?.coreKey())) {
            is TwitchCatalogScope.Invalid -> throw Abort(CatalogFailure.INVALID_INPUT)
            is TwitchCatalogScope.Unsupported -> throw Abort(CatalogFailure.UNSUPPORTED)
            is TwitchCatalogScope.NotVerified -> throw Abort(CatalogFailure.NOT_VERIFIED)
            else -> scope
        }
    // A continuation is this instance's, under the grant generation that read it.
    private fun owner(context: Context) = "$instanceId\n${context.lease.grant.generation}"
    private fun cursor(context: Context, scope: TwitchCatalogScope, handle: String?): TwitchContinuation? = synchronized(cursorLock) {
        if (closed || context.localRevision != revision.get()) throw Abort(CatalogFailure.ACCESS_REQUIRED)
        if (handle == null) return@synchronized null
        when (val taken = twitchContinuationTake(continuations, handle, scope, owner(context))) {
            is TwitchContinuationTake.Refused -> throw Abort(CatalogFailure.INVALID_INPUT)
            is TwitchContinuationTake.Taken -> { continuations = taken.continuations; taken.continuation }
        }
    }
    private fun page(context: Context, scope: TwitchCatalogScope, previous: TwitchContinuation?, entries: List<CatalogEntry>, rawNext: String?): CatalogPage {
        requireCurrent(context)
        val next = when (val step = twitchHelixCursorStep(previous?.visited ?: emptyList(), rawNext)) {
            is TwitchHelixCursorStep.End -> null
            is TwitchHelixCursorStep.Refused -> throw Abort(CatalogFailure.TEMPORARY)
            is TwitchHelixCursorStep.Next -> {
                val handle = UUID.randomUUID().toString()
                synchronized(cursorLock) {
                    if (closed || context.localRevision != revision.get()) throw Abort(CatalogFailure.ACCESS_REQUIRED)
                    continuations = twitchContinuationIssue(continuations,
                        TwitchContinuation(handle, scope, owner(context), checkNotNull(rawNext), step.visited))
                }
                handle
            }
        }
        // Each entry once, by the shared core's key (#1552).
        return CatalogPage(twitchListingDistinct(entries.map { it.resource.coreKey() }).map { entries[it] }, next)
    }

    // No supported account-history path has been established. Reject it before
    // catalog validation/refresh or any metadata request, regardless of grant.
    override fun browse(query: CatalogQuery): CatalogResult<CatalogPage> = if (query.collectionId == "history")
        CatalogResult.Failure(CatalogFailure.NOT_VERIFIED) else operation { context ->
        val scope = scope(query)
        val cursor = cursor(context, scope, query.cursor)
        when (scope) {
            is TwitchCatalogScope.Videos -> {
                val videos = parseTwitchVideos(execute(context, TwitchHelixRequest.videos(scope.broadcasterId, cursor?.cursor)))
                if (!twitchHelixVideosOwned(videos.videoPage(), scope.broadcasterId)) throw Abort(CatalogFailure.TEMPORARY)
                page(context, scope, cursor, videos.items.map(::videoEntry), videos.nextCursor)
            }
            // Read whole and sorted, so it offers no continuation (#1178).
            is TwitchCatalogScope.Following -> page(context, scope, cursor, following(context), null)
            is TwitchCatalogScope.Search -> {
                val found = parseTwitchSearch(execute(context, TwitchHelixRequest.search(scope.query, cursor?.cursor)))
                page(context, scope, cursor, found.items.map {
                    broadcasterEntry(it, CatalogAvailability.valueOf(twitchSearchAvailability(it.live).name))
                }, found.nextCursor)
            }
            else -> {
                val live = parseTwitchStreams(execute(context, TwitchHelixRequest.streams(after = cursor?.cursor)))
                page(context, scope, cursor, live.items.map { broadcasterEntry(it.broadcaster, CatalogAvailability.LIVE) }, live.nextCursor)
            }
        }
    }

    // The shared core plans the reads and orders the listing: live channels
    // first, then offline ones, each by name (#1178).
    private fun following(context: Context): List<CatalogEntry> {
        var state = twitchFollowingStart(context.lease.userId)
        while (true) {
            val response = execute(context, TwitchHelixRequest.of(state.request))
            val answer = if (state.request is TwitchHelixQuery.Following) twitchFollowingPage(response)
                else twitchFollowedStreamsPage(response)
            when (val step = twitchFollowingStep(state, answer)) {
                is TwitchFollowingStep.Request -> state = step.state
                is TwitchFollowingStep.Done -> return step.channels.map {
                    broadcasterEntry(TwitchCatalogBroadcaster(it.id, it.login, it.name),
                        if (it.live == true) CatalogAvailability.LIVE else CatalogAvailability.OFFLINE)
                }
                TwitchFollowingStep.Refused -> throw Abort(CatalogFailure.TEMPORARY)
            }
        }
    }

    private fun liveIds(context: Context, ids: List<String>): Set<String> {
        if (ids.isEmpty()) return emptySet()
        var state: TwitchLiveIdsState? = null
        var after: String? = null
        while (true) {
            val streams = parseTwitchStreams(execute(context, TwitchHelixRequest.streams(userIds = ids, after = after)))
            when (val step = twitchLiveIdsStep(ids, state, streams.streamPage())) {
                is TwitchLiveIdsStep.Done -> return step.found.toSet()
                is TwitchLiveIdsStep.Refused -> throw Abort(CatalogFailure.TEMPORARY)
                is TwitchLiveIdsStep.Next -> { state = step.state; after = step.after }
            }
        }
    }
    private fun broadcasterEntry(value: TwitchCatalogBroadcaster, availability: CatalogAvailability) =
        CatalogEntry(CatalogResource(providerId, "broadcaster", value.id, CatalogIntent.CHANNEL), value.name, availability)
    private fun videoEntry(value: TwitchCatalogVideo) =
        CatalogEntry(CatalogResource(providerId, "video", value.id, CatalogIntent.VIDEO), value.title, CatalogAvailability.AVAILABLE,
            durationSeconds = value.durationSeconds)
    private fun exactUser(context: Context, input: TwitchCatalogPublicInput): TwitchCatalogBroadcaster? {
        val (request, key) = when (input) {
            is TwitchCatalogPublicInput.BroadcasterId ->
                TwitchHelixRequest.usersById(listOf(input.id)) to TwitchHelixUserKey.Id(input.id)
            is TwitchCatalogPublicInput.Login -> TwitchHelixRequest.userByLogin(input.login) to TwitchHelixUserKey.Login(input.login)
            else -> throw Abort(CatalogFailure.INVALID_INPUT)
        }
        val users = parseTwitchUsers(execute(context, request))
        return when (twitchHelixExactUser(users.broadcasterPage(), key)) {
            is TwitchHelixExactUser.Found -> users.items.single()
            is TwitchHelixExactUser.Missing -> null
            is TwitchHelixExactUser.Refused -> throw Abort(CatalogFailure.TEMPORARY)
        }
    }
    private fun exactVideo(context: Context, id: String): TwitchCatalogVideo? {
        val videos = parseTwitchVideos(execute(context, TwitchHelixRequest.video(id)))
        return when (twitchHelixExactVideo(videos.videoPage(), id)) {
            is TwitchHelixExactVideo.Found -> videos.items.single()
            is TwitchHelixExactVideo.Missing -> null
            is TwitchHelixExactVideo.Refused -> throw Abort(CatalogFailure.TEMPORARY)
        }
    }

    private fun exactBroadcasterEntry(context: Context, user: TwitchCatalogBroadcaster): CatalogEntry {
        val availability = if (user.id in liveIds(context, listOf(user.id))) CatalogAvailability.LIVE else CatalogAvailability.OFFLINE
        val response = execute(context, TwitchHelixRequest.schedule(user.id, wallMs()))
        val scheduledStart = parseTwitchScheduleStart(response, user.id, wallMs())
        return broadcasterEntry(user, availability).copy(scheduledStartEpochMs = scheduledStart)
    }

    override fun lookup(input: String): CatalogResult<CatalogEntry> {
        val parsed = try { parseTwitchCatalogPublicInput(input) }
        catch (_: TwitchHelixException) { return CatalogResult.Failure(CatalogFailure.INVALID_INPUT) }
        return operation { context -> when (parsed) {
            is TwitchCatalogPublicInput.VideoId -> exactVideo(context, parsed.id)?.let(::videoEntry) ?: throw Abort(CatalogFailure.NOT_FOUND)
            else -> {
                val user = exactUser(context, parsed) ?: throw Abort(CatalogFailure.NOT_FOUND)
                exactBroadcasterEntry(context, user)
            }
        } }
    }

    private fun broadcaster(resource: CatalogResource) = resource.providerId == providerId && resource.kind == "broadcaster" &&
        resource.intent == CatalogIntent.CHANNEL && validTwitchCatalogId(resource.identity)
    private fun video(resource: CatalogResource) = resource.providerId == providerId && resource.kind == "video" &&
        resource.intent == CatalogIntent.VIDEO && validTwitchCatalogId(resource.identity)
    override fun refresh(resource: CatalogResource): CatalogResult<CatalogEntry> = operation { context ->
        when {
            resource.providerId != providerId -> throw Abort(CatalogFailure.INVALID_INPUT)
            broadcaster(resource) -> {
                val user = exactUser(context, TwitchCatalogPublicInput.BroadcasterId(resource.identity))
                if (user == null) CatalogEntry(resource, twitchUnavailableTitle(resource), CatalogAvailability.UNAVAILABLE)
                else exactBroadcasterEntry(context, user)
            }
            video(resource) -> exactVideo(context, resource.identity)?.let(::videoEntry)
                ?: CatalogEntry(resource, twitchUnavailableTitle(resource), CatalogAvailability.UNAVAILABLE)
            resource.kind == "channel" -> throw Abort(CatalogFailure.NOT_VERIFIED)
            else -> throw Abort(CatalogFailure.UNSUPPORTED)
        }
    }
    // The picker's live status (#1223): one live read of up to 100
    // broadcasters, following its pages as Refresh's check does.
    override fun liveIds(ids: List<String>): CatalogResult<Set<String>> {
        if (ids.isEmpty() || ids.size > MAX_LIVE_IDS || ids.any { !validTwitchCatalogId(it) }) return CatalogResult.Failure(CatalogFailure.INVALID_INPUT)
        return operation { context -> liveIds(context, ids.distinct()) }
    }
    override fun liveLogin(login: String): CatalogResult<String?> {
        if (!validTwitchCatalogLogin(login)) return CatalogResult.Failure(CatalogFailure.INVALID_INPUT)
        return operation { context -> exactUser(context, TwitchCatalogPublicInput.Login(login))?.id }
    }
    override fun resolve(resource: CatalogResource): CatalogResult<CatalogPlaybackResource> =
        CatalogResult.Failure(if (resource.providerId != providerId) CatalogFailure.INVALID_INPUT else CatalogFailure.NOT_VERIFIED)

    private fun memoryCurrent(context: Context): Boolean = !closed && context.localRevision == revision.get() &&
        session.isLocallyCurrent(context.lease)
    private fun locallyCurrent(context: Context): Boolean =
        (try { canPublishLocally() } catch (_: Exception) { false }) && memoryCurrent(context)

    override fun begin(resource: CatalogResource): CatalogResult<TwitchLiveIdentity> {
        if (!broadcaster(resource)) return CatalogResult.Failure(
            if (resource.providerId != providerId) CatalogFailure.INVALID_INPUT else CatalogFailure.UNSUPPORTED)
        return operation { context ->
            val user = exactUser(context, TwitchCatalogPublicInput.BroadcasterId(resource.identity))
                ?: throw Abort(CatalogFailure.NOT_FOUND)
            if (!validTwitchPlaybackResource(TwitchAccessCase.LIVE, user.login)) throw Abort(CatalogFailure.UNSUPPORTED)
            val streams = parseTwitchStreams(execute(context, TwitchHelixRequest.streams(listOf(user.id))))
            // One exact live row proves presence; an empty page with a cursor cannot prove absence.
            when (twitchHelixLiveCheck(streams.streamPage(), user.id, user.login)) {
                TwitchHelixLiveCheck.LIVE -> Unit
                TwitchHelixLiveCheck.OFFLINE -> throw Abort(CatalogFailure.NOT_FOUND)
                TwitchHelixLiveCheck.REFUSED -> throw Abort(CatalogFailure.TEMPORARY)
            }
            requireCurrent(context)
            val identity = TwitchLiveIdentity(resource, user.login)
            if (!locallyCurrent(context)) throw Abort(CatalogFailure.ACCESS_REQUIRED)
            synchronized(identityLock) {
                if (!memoryCurrent(context)) throw Abort(CatalogFailure.ACCESS_REQUIRED)
                identities.entries.removeAll { !session.isLocallyCurrent(it.value.context.lease) }
                if (identities.size >= MAX_LIVE_HANDLES) identities.remove(identities.keys.first())
                identities[identity] = LiveHandle(context)
            }
            identity
        }
    }

    override fun confirm(identity: TwitchLiveIdentity): CatalogResult<Unit> {
        val handle = synchronized(identityLock) {
            identities[identity]?.takeUnless { it.confirming || it.confirmed }?.also { it.confirming = true }
        } ?: return CatalogResult.Failure(CatalogFailure.INVALID_INPUT)
        var admitted = false
        try {
            val result = operation(required = handle.context) {
                requireCurrent(handle.context)
                val users = try {
                    parseTwitchUsers(execute(handle.context, TwitchHelixRequest.userByLogin(identity.login)))
                } catch (_: Restart) {
                    // A repaired catalog grant cannot admit the old native source.
                    throw Abort(CatalogFailure.ACCESS_REQUIRED)
                }
                val user = twitchHelixExactUser(users.broadcasterPage(), TwitchHelixUserKey.Login(identity.login))
                if (user !is TwitchHelixExactUser.Found) throw Abort(CatalogFailure.NOT_FOUND)
                twitchLiveIdentityConfirmation(identity.resource.identity, user.user.id)?.let { throw Abort(it.catalog()) }
                requireCurrent(handle.context)
                if (!locallyCurrent(handle.context)) throw Abort(CatalogFailure.ACCESS_REQUIRED)
                synchronized(identityLock) {
                    if (identities[identity] !== handle || !memoryCurrent(handle.context)) throw Abort(CatalogFailure.ACCESS_REQUIRED)
                    handle.confirmed = true
                }
                Unit
            }
            admitted = result is CatalogResult.Value
            return result
        } finally {
            synchronized(identityLock) {
                if (!admitted) identities.remove(identity)
                handle.confirming = false
            }
        }
    }

    override fun canPublish(identity: TwitchLiveIdentity): Boolean {
        val context = synchronized(identityLock) { identities[identity]?.takeIf { it.confirmed }?.context } ?: return false
        val current = locallyCurrent(context)
        if (!current) synchronized(identityLock) { identities.remove(identity) }
        return current
    }

    override fun close() {
        if (closed) return
        closed = true; revision.incrementAndGet()
        clearContinuations()
        try {
            active.getAndSet(null)?.let { transport ->
                try { transport.cancelActiveRequest() } finally { transport.close() }
            }
        } finally { session.close() }
    }
    override fun toString() = "TwitchProviderCatalog(redacted)"
}

// Tachiai's own titles when Twitch no longer returns the item (#643: never translated).
internal fun twitchUnavailableTitle(resource: CatalogResource): String =
    net.fstab.tachiai.core.twitchUnavailableTitle(resource.kind == "video", resource.identity)

// Tachiai's own title for a public video link imported without metadata (#643: never translated).
internal fun twitchUncheckedVideoTitle(id: String): String = net.fstab.tachiai.core.twitchUncheckedVideoTitle(id)
