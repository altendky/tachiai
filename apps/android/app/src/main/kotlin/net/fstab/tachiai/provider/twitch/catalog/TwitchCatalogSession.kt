package net.fstab.tachiai.provider.twitch.catalog

import java.io.IOException
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import net.fstab.tachiai.platform.network.ProviderTransportEvidence
import net.fstab.tachiai.core.TwitchAuthFailure
import net.fstab.tachiai.core.TwitchSessionEvent
import net.fstab.tachiai.core.TwitchUpkeepAction
import net.fstab.tachiai.core.TwitchUpkeepAnswer
import net.fstab.tachiai.core.TwitchUpkeepEnd
import net.fstab.tachiai.core.TwitchUpkeepEvent
import net.fstab.tachiai.core.TwitchUpkeepMoment
import net.fstab.tachiai.core.TwitchUpkeepOperation
import net.fstab.tachiai.core.TwitchUpkeepRecord
import net.fstab.tachiai.core.TwitchUpkeepStage
import net.fstab.tachiai.core.TwitchUpkeepState
import net.fstab.tachiai.core.TwitchValidationProof
import net.fstab.tachiai.core.TwitchValidatedExpiry
import net.fstab.tachiai.core.twitchAdmissionDeadlineMs
import net.fstab.tachiai.core.twitchSessionOutcome
import net.fstab.tachiai.core.twitchSignInRevokes
import net.fstab.tachiai.core.twitchUpkeepApply
import net.fstab.tachiai.core.twitchValidationProof
import net.fstab.tachiai.core.twitchValidatedExpiry
import net.fstab.tachiai.platform.network.providerTransportEvidence
import net.fstab.tachiai.provider.twitch.DeviceAuthResponse
import net.fstab.tachiai.provider.twitch.TWITCH_ACCOUNT_POLICY


internal fun twitchCatalogValidationProof(validatedMs: Long, deadlineMs: Long, nowMs: Long) =
    twitchValidationProof(validatedMs, deadlineMs, nowMs)

// The provider-stated expiry a validation leaves (the shared core's rule,
// #1552), or null when it has passed. Past the range it is refused like
// Math.addExact.
internal fun twitchCatalogValidatedExpiry(tokenDeadlineMs: Long?, validationStartedMs: Long,
    validationLifetimeMs: Long?, nowMs: Long, nowWallMs: Long): TwitchValidatedExpiry.Current? =
    when (val expiry = twitchValidatedExpiry(tokenDeadlineMs, validationStartedMs, validationLifetimeMs, nowMs, nowWallMs)) {
        null -> throw ArithmeticException("long overflow")
        TwitchValidatedExpiry.Expired -> null
        is TwitchValidatedExpiry.Current -> expiry
    }
internal enum class TwitchCatalogSessionState {
    MISSING, UNVERIFIED, CONNECTED, PAUSED, TEMPORARY_FAILURE,
    RECONNECT_REQUIRED, STORAGE_FAILURE, SUPERSEDED,
}
internal enum class TwitchCatalogIdleViewerAdmission { ADMITTED, MAINTENANCE_REQUIRED, REFUSED }
internal data class TwitchCatalogSessionSummary(
    val state: TwitchCatalogSessionState,
    val failure: TwitchCatalogAuthFailure? = null,
    val expiresAtMs: Long? = null,
)
internal class TwitchCatalogSessionResult(
    val summary: TwitchCatalogSessionSummary,
    val lease: TwitchCatalogLease? = null,
    internal val validationStartedMs: Long? = null,
    internal val ownedMarker: TwitchCatalogStoredGrant? = null,
    internal val transportFailure: ProviderTransportEvidence? = null,
    internal val requiresAuthorization: Boolean = false,
    // Connect: why an approved sign-in was not kept. The summary is the
    // saved account's.
    internal val signInFailure: TwitchAuthFailure? = null,
    // Forget: whether Twitch confirmed its revocation, or none was needed.
    internal val revocationConfirmed: Boolean = true,
) {
    override fun toString() = "TwitchCatalogSessionResult($summary, redacted)"
}
internal class TwitchCatalogLease internal constructor(
    internal val grant: TwitchCatalogStoredGrant,
    internal val localRevision: Long,
    internal val deadlineMs: Long,
) {
    val accessToken: String get() = checkNotNull(grant.credentials).accessToken
    val userId: String get() = checkNotNull(grant.userId)
    val scopes: Set<String> get() = setOf(TWITCH_CATALOG_SCOPE)
    override fun toString() = "TwitchCatalogLease(redacted)"
}

// RAM-only proof of one completed read-only validation. Each consumer creates
// its own local lease; neither credentials nor this receipt enter saved state.
internal class TwitchCatalogReadOnlyValidation internal constructor(
    internal val instanceId: String,
    internal val ownerProof: String,
    internal val grant: TwitchCatalogStoredGrant,
    internal val validatedAtMs: Long,
    internal val deadlineMs: Long,
    private val sourceMemoryCurrent: () -> Boolean,
) {
    internal fun sourceCurrent() = runCatching(sourceMemoryCurrent).getOrDefault(false)
    override fun toString() = "TwitchCatalogReadOnlyValidation(redacted)"
}

private fun sameReadOnlyGrant(expected: TwitchCatalogStoredGrant, current: TwitchCatalogStoredGrant?): Boolean =
    current != null && expected.state == current.state && expected.generation == current.generation &&
        expected.revision == current.revision && expected.userId == current.userId &&
        expected.savedAtMs == current.savedAtMs && expected.expiresAtMs == current.expiresAtMs &&
        expected.credentials?.accessToken == current.credentials?.accessToken &&
        expected.credentials?.refreshToken == current.credentials?.refreshToken &&
        expected.credentials?.expiresInMs == current.credentials?.expiresInMs

// Blocking worker methods use only the owner's currently selected route. The
// The shared coordinator schedules admitted foreground validation; Android
// supplies scheduling/worker adapters and canCommit owner rereads.
// Lifecycle invalidation is immediate and does not wait for HTTP or file locks.
internal class TwitchCatalogSession(
    private val store: TwitchCatalogGrantStore,
    private val transportFactory: (() -> Boolean) -> TwitchCatalogTransport,
    private val wallMs: () -> Long = System::currentTimeMillis,
    private val monotonicMs: () -> Long = { System.nanoTime() / 1_000_000 },
    private val canCommit: () -> Boolean = { true },
    private val maintenance: TwitchCatalogMaintenanceCoordinator? = null,
    private val canParticipate: () -> Boolean = { true },
) : AutoCloseable {
    init { require(maintenance == null || maintenance.store === store) }
    val instanceId: String get() = store.instanceId
    private val operationLock = Any()
    private val localRevision = AtomicLong()
    private val active = AtomicReference<TwitchCatalogTransport?>()
    private val attachment = AtomicReference<TwitchCatalogMaintenanceCoordinator.Attachment?>()
    private val observerLock = Any()
    private val observers = mutableSetOf<() -> Unit>()
    private var ownedMarker: TwitchCatalogStoredGrant? = null
    // The revision of the pair whose refresh may no longer be stopped without
    // losing the sign-in (the core's `finishing`): its requests outlive Cancel,
    // leaving the foreground, close and the route's owner; only a replaced or
    // forgotten record ends them.
    private val finishLock = Any()
    @Volatile private var finishingRevision: Long? = null
    private fun isFinishing() = finishingRevision?.let(store::isRevisionCurrent) == true
    // The request that may be stopped, taken in one step with that: a refresh
    // that begins next has a transport of its own.
    private fun takeStoppable(): TwitchCatalogTransport? = synchronized(finishLock) {
        if (isFinishing()) null else active.getAndSet(null)
    }
    // When the lease's pair was validated.
    private var leaseValidatedMs: Long? = null
    @Volatile internal var cleanupUncertain = false
        private set
    private val retainedTransports = mutableListOf<TwitchCatalogTransport>()
    private fun retainUncertain(transport: TwitchCatalogTransport) {
        cleanupUncertain = true
        synchronized(retainedTransports) { if (retainedTransports.none { it === transport }) retainedTransports.add(transport) }
    }
    @Volatile private var foreground = true
    @Volatile private var closed = false
    @Volatile private var lease: TwitchCatalogLease? = null
    @Volatile private var viewerPredecessor: TwitchCatalogLease? = null
    @Volatile private var viewerAdoptionStartedMs = 0L
    @Volatile private var lastSummary = TwitchCatalogSessionSummary(TwitchCatalogSessionState.UNVERIFIED)
    @Volatile private var observedGeneration: String? = null
    @Volatile private var clearRevision: Long? = null
    @Volatile private var clearGeneration: String? = null
    @Volatile private var readOnlyValidation: TwitchCatalogSessionResult? = null

    private fun endLocalLease() {
        localRevision.incrementAndGet()
        readOnlyValidation = null
        viewerPredecessor = null
        lease = null
        attachment.getAndSet(null)?.close()
        takeStoppable()?.let {
            try { it.close() } catch (error: Throwable) { retainUncertain(it); throw error }
        }
    }

    fun setForeground(value: Boolean) {
        if (foreground == value) return
        foreground = value
        endLocalLease()
        if (value) attach()
        lastSummary = TwitchCatalogSessionSummary(if (value) TwitchCatalogSessionState.UNVERIFIED else TwitchCatalogSessionState.PAUSED)
    }

    fun invalidate() {
        clearRevision = store.invalidate()
        // Read after it: a sign-in saved before it has set its generation.
        clearGeneration = lease?.grant?.generation ?: observedGeneration
        endLocalLease()
        lastSummary = TwitchCatalogSessionSummary(TwitchCatalogSessionState.SUPERSEDED)
    }

    override fun close() {
        closed = true
        synchronized(observerLock) { observers.clear() }
        endLocalLease()
        lastSummary = TwitchCatalogSessionSummary(TwitchCatalogSessionState.SUPERSEDED)
    }

    private fun allowed(local: Long, revision: Long): Boolean =
        !closed && foreground && local == localRevision.get() && store.isRevisionCurrent(revision) &&
            maintenance?.canPublishLocally != false && canCommit()

    private fun requireReconnect(grant: TwitchCatalogStoredGrant) {
        // Adopt only the marker atomically returned by our own mutation. A
        // superseding account keeps its generation and the Forget guard intact.
        store.requireReconnect(grant)?.let { observedGeneration = it.generation; ownedMarker = it }
    }

    private fun stopped(): TwitchCatalogSessionResult = TwitchCatalogSessionResult(TwitchCatalogSessionSummary(
        if (!foreground && !closed) TwitchCatalogSessionState.PAUSED else TwitchCatalogSessionState.SUPERSEDED))

    private fun result(state: TwitchCatalogSessionState, failure: TwitchCatalogAuthFailure? = null,
        expiresAtMs: Long? = null, value: TwitchCatalogLease? = null,
        validationStartedMs: Long? = null): TwitchCatalogSessionResult {
        lease = value
        leaseValidatedMs = validationStartedMs
        return TwitchCatalogSessionResult(TwitchCatalogSessionSummary(state, failure, expiresAtMs).also { lastSummary = it },
            value, validationStartedMs, if (value == null) ownedMarker else null)
    }

    private fun storeFailure(error: TwitchCatalogStoreException): TwitchCatalogSessionResult =
        outcome(TwitchSessionEvent.StorageFailed(error.failure == TwitchCatalogStoreFailure.CLIENT_MISMATCH))

    private fun outcome(event: TwitchSessionEvent): TwitchCatalogSessionResult =
        twitchCatalogSessionSummary(event).let { result(it.state, it.failure) }

    fun readSummary(): TwitchCatalogSessionSummary = synchronized(operationLock) {
        if (closed) return@synchronized TwitchCatalogSessionSummary(TwitchCatalogSessionState.SUPERSEDED)
        if (!foreground) return@synchronized TwitchCatalogSessionSummary(TwitchCatalogSessionState.PAUSED)
        try {
            lease?.let { if (isCurrent(it)) return@synchronized lastSummary }
            lease = null
            val grant = store.read()
            observedGeneration = grant?.generation
            if (lastSummary.state == TwitchCatalogSessionState.STORAGE_FAILURE ||
                lastSummary.state == TwitchCatalogSessionState.TEMPORARY_FAILURE) return@synchronized lastSummary
            summary(grant)
        } catch (error: TwitchCatalogStoreException) {
            storeFailure(error).summary
        }
    }

    private fun summary(grant: TwitchCatalogStoredGrant?): TwitchCatalogSessionSummary = TwitchCatalogSessionSummary(
        when (grant?.state) {
            null, TwitchCatalogGrantState.CLEARED -> TwitchCatalogSessionState.MISSING
            TwitchCatalogGrantState.READY -> if (store.isRevisionCurrent(grant.revision))
                TwitchCatalogSessionState.UNVERIFIED else TwitchCatalogSessionState.SUPERSEDED
            TwitchCatalogGrantState.RECONNECT, TwitchCatalogGrantState.REFRESHING -> TwitchCatalogSessionState.RECONNECT_REQUIRED
        })

    // Connect and Forget replace the saved record and ask Twitch to revoke the
    // access token it held, in the shared core's order (twitch_upkeep_apply,
    // #1605; decision Q4): Connect first attempts a token an earlier
    // transition left, and a local copy goes whether or not Twitch confirmed.
    // [write] answers whether it replaced the record; without one this returns
    // the state that waits to replace it. A storage failure that ended the
    // operation is thrown.
    private fun replaceRecord(operation: TwitchUpkeepOperation, waiting: TwitchUpkeepState?, canRequest: () -> Boolean,
        write: (() -> Boolean)?): TwitchUpkeepState {
        var token: String? = null
        var failure: TwitchCatalogStoreException? = null
        var state = waiting
        var action: TwitchUpkeepAction = TwitchUpkeepAction.Replace
        fun apply(event: TwitchUpkeepEvent) = twitchUpkeepApply(state, listOf(event)).let { state = it.state; action = it.actions.single() }
        if (waiting == null) apply(TwitchUpkeepEvent.Start(moment(localRevision.get()), operation))
        while (true) {
            val event = try {
                when (val step = action) {
                    TwitchUpkeepAction.ReadRetiring -> TwitchUpkeepEvent.Retiring(store.retiringAccessToken().also { token = it } != null)
                    TwitchUpkeepAction.Revoke -> TwitchUpkeepEvent.Revoked(revoke(checkNotNull(token), canRequest))
                    TwitchUpkeepAction.SaveRetired -> {
                        store.dropRetiringAccessToken(checkNotNull(token))
                        TwitchUpkeepEvent.Saved(moment(localRevision.get()))
                    }
                    TwitchUpkeepAction.Replace -> {
                        if (write == null) return checkNotNull(state)
                        if (write()) TwitchUpkeepEvent.Saved(moment(localRevision.get()))
                        else TwitchUpkeepEvent.Changed(moment(localRevision.get()))
                    }
                    is TwitchUpkeepAction.Ended -> {
                        if (step.end is TwitchUpkeepEnd.Failed) throw checkNotNull(failure)
                        return checkNotNull(state)
                    }
                    else -> error("The record's replacement stopped")
                }
            } catch (error: TwitchCatalogStoreException) {
                if (failure === error) throw error
                failure = error
                TwitchUpkeepEvent.StorageFailed(error.failure == TwitchCatalogStoreFailure.CLIENT_MISMATCH)
            }
            apply(event)
        }
    }

    // Whether Twitch confirmed the revocation (HTTP 200, as on the web).
    private fun revoke(token: String, canRequest: () -> Boolean): Boolean = try {
        val transport = transportFactory(canRequest)
        // Registered so ending the local lease also ends the request.
        val registered = active.compareAndSet(null, transport)
        try { transport.revoke(token).status == 200 }
        finally {
            if (registered) active.compareAndSet(transport, null)
            try { transport.close() } catch (error: Throwable) { retainUncertain(transport); throw error }
        }
    } catch (_: Exception) { false }

    // A Connect that ended without keeping the access token its poll was
    // issued asks Twitch to revoke it (the shared core's
    // twitch_sign_in_revokes, #1245): never the saved account's token, best
    // effort, and its answer is not shown. Only the store read holds the
    // operation lock.
    fun revokeUnsaved(accessToken: String) {
        if (closed) return
        val saved = try { synchronized(operationLock) { store.read()?.credentials?.accessToken == accessToken } }
            catch (_: Exception) { return }
        if (!twitchSignInRevokes(true, saved)) return
        val transport = try { transportFactory { !closed } } catch (_: Exception) { return }
        try { transport.revoke(accessToken) } catch (_: Exception) { }
        finally { try { transport.close() } catch (_: Throwable) { retainUncertain(transport) } }
    }

    // A sign-in leaves the saved account as it is, and in use, until Twitch
    // accepted the new one (#1618).
    fun beginConnection(): TwitchCatalogConnectionAttempt = synchronized(operationLock) {
        try {
            val attempt = store.beginConnection()
            attempt.upkeep = replaceRecord(TwitchUpkeepOperation.Connect, null,
                { !closed && foreground && store.isConnecting(attempt) }, write = null)
            clearRevision = null; clearGeneration = null
            attempt
        } catch (error: TwitchCatalogStoreException) {
            storeFailure(error)
            throw error
        }
    }

    // Whether the sign-in may still be accepted here.
    private fun connecting(local: Long, attempt: TwitchCatalogConnectionAttempt): Boolean =
        !closed && foreground && local == localRevision.get() && store.isConnecting(attempt) &&
            maintenance?.canPublishLocally != false && canCommit()

    // Twitch approved the sign-in but it is not kept; the saved account stays.
    private fun notAccepted(failure: TwitchAuthFailure): TwitchCatalogSessionResult = readSummary().let {
        TwitchCatalogSessionResult(it, lease, signInFailure = failure)
    }

    // [wanted]: whether the user still wants the sign-in, asked just before
    // its save. One cancelled while it waited for the record changes nothing.
    fun accept(approved: TwitchCatalogAuthorizationResult.Approved, attempt: TwitchCatalogConnectionAttempt,
        wanted: () -> Boolean = { true }): TwitchCatalogSessionResult =
        synchronized(operationLock) {
            val local = localRevision.get()
            var grant: TwitchCatalogStoredGrant? = null
            try {
                if (!connecting(local, attempt)) return@synchronized stopped()
                val now = monotonicMs()
                val saved = wallMs()
                // The sign-in's stated expiry, saved on the wall clock (the
                // shared core's rule, #1552). Without any provider-stated
                // lifetime the grant has no bound until Twitch rejects it;
                // Tachiai adds none (2026-12-02).
                val expiry = twitchCatalogValidatedExpiry(approved.providerDeadlineMs, approved.validatedAtMs ?: now,
                    null, now, saved) ?: return@synchronized notAccepted(TwitchAuthFailure.EXPIRED)
                if (approved.validatedAtMs != null && approved.validatedAtMs > now)
                    return@synchronized notAccepted(TwitchAuthFailure.INVALID_RESPONSE)
                val providerUntil = expiry.providerExpiresAtWallMs
                val bounded = listOfNotNull(expiry.providerDeadlineMs?.let { it - now },
                    approved.credentials.expiresInMs, approved.validation.expiresInMs).minOrNull()
                val replacement = TwitchCatalogReplacement(approved.credentials, approved.validation,
                    bounded, providerUntil, saved)
                fun timely() = monotonicMs() < approved.deadlineMs && wallMs() >= saved &&
                    wallMs() < (providerUntil ?: Long.MAX_VALUE)
                try {
                    replaceRecord(TwitchUpkeepOperation.Connect, checkNotNull(attempt.upkeep),
                        { !closed && foreground }) {
                        grant = store.commitConnection(attempt, replacement,
                            onSaved = { lease = null; observedGeneration = it },
                            canCommit = { connecting(local, attempt) && timely() && wanted() })
                        // The new pair ends this session's use of the old one.
                        if (grant != null) endLocalLease()
                        grant != null
                    }
                } catch (error: TwitchCatalogStoreException) {
                    // The new pair is saved, with the old token still to be dropped.
                    if (grant == null) throw error
                }
                val accepted = grant ?: return@synchronized if (timely() || !wanted()) stopped() else notAccepted(TwitchAuthFailure.EXPIRED)
                // Leaving the app, or closing, ended the lease only.
                val current = localRevision.get()
                if (!allowed(current, accepted.revision)) return@synchronized stopped()
                val validatedAt = approved.validatedAtMs ?: return@synchronized result(TwitchCatalogSessionState.UNVERIFIED)
                connected(accepted, current, expiry.freshUntilMs, validatedAt)
            } catch (error: TwitchCatalogStoreException) {
                // Nothing was saved, so the saved account is as it was.
                if (grant == null) throw error
                storeFailure(error)
            } catch (error: TwitchCatalogAuthException) {
                notAccepted(error.failure.core())
            }
        }

    fun forget(): TwitchCatalogSessionResult {
        endLocalLease()
        return try {
            // A superseded Forget leaves the newer record exactly as it is, and
            // a record still holding the forgotten token has not been forgotten.
            val ended = replaceRecord(TwitchUpkeepOperation.Forget(keepsToken = true), null, { !closed }) {
                store.forget(clearRevision, clearGeneration).also {
                    if (it) { clearRevision = null; clearGeneration = null; observedGeneration = null }
                }
            }
            if (!ended.replaced) return stopped()
            result(TwitchCatalogSessionState.MISSING).let {
                TwitchCatalogSessionResult(it.summary, it.lease, it.validationStartedMs, it.ownedMarker, it.transportFailure,
                    it.requiresAuthorization, revocationConfirmed = ended.revocationConfirmed)
            }
        } catch (error: TwitchCatalogStoreException) {
            storeFailure(error)
        }
    }

    // A consumer must repeat this worker check immediately before using a token;
    // it includes the durable generation, not just a process-local revision.
    fun isCurrent(value: TwitchCatalogLease): Boolean =
        lease === value && monotonicMs() < value.deadlineMs &&
            allowed(value.localRevision, value.grant.revision) && store.isStoredCurrent(value.grant)

    // One worker admission only: choose idle before fresh owner work. A flight
    // or receipt appearing during owner/grant I/O returns to the unchanged
    // waiting/adoption path rather than reusing an earlier owner observation.
    fun admitIdleViewer(value: TwitchCatalogLease, canRead: () -> Boolean): TwitchCatalogIdleViewerAdmission =
        synchronized(operationLock) {
            fun local() = canRead() && isLocallyCurrent(value)
            fun work(): TwitchCatalogMaintenanceCoordinator.ViewerMaintenanceState {
                val coordinator = maintenance ?: return TwitchCatalogMaintenanceCoordinator.ViewerMaintenanceState.IDLE
                val attached = attachment.get() ?: return TwitchCatalogMaintenanceCoordinator.ViewerMaintenanceState.REFUSED
                return coordinator.viewerMaintenanceState(attached, value.grant)
            }
            fun nonIdle(state: TwitchCatalogMaintenanceCoordinator.ViewerMaintenanceState) = when (state) {
                TwitchCatalogMaintenanceCoordinator.ViewerMaintenanceState.IDLE -> TwitchCatalogIdleViewerAdmission.REFUSED
                TwitchCatalogMaintenanceCoordinator.ViewerMaintenanceState.WORK -> TwitchCatalogIdleViewerAdmission.MAINTENANCE_REQUIRED
                TwitchCatalogMaintenanceCoordinator.ViewerMaintenanceState.REFUSED -> TwitchCatalogIdleViewerAdmission.REFUSED
            }
            if (!local()) return@synchronized TwitchCatalogIdleViewerAdmission.REFUSED
            val initial = work()
            if (initial != TwitchCatalogMaintenanceCoordinator.ViewerMaintenanceState.IDLE) return@synchronized nonIdle(initial)
            if (!local() || !allowed(value.localRevision, value.grant.revision) || !local())
                return@synchronized TwitchCatalogIdleViewerAdmission.REFUSED
            val afterOwner = work()
            if (afterOwner != TwitchCatalogMaintenanceCoordinator.ViewerMaintenanceState.IDLE)
                return@synchronized nonIdle(afterOwner)
            if (!local()) return@synchronized TwitchCatalogIdleViewerAdmission.REFUSED
            val stored = store.isStoredCurrent(value.grant)
            if (!local()) return@synchronized TwitchCatalogIdleViewerAdmission.REFUSED
            val afterRecord = work()
            if (afterRecord != TwitchCatalogMaintenanceCoordinator.ViewerMaintenanceState.IDLE)
                return@synchronized nonIdle(afterRecord)
            if (stored && local()) TwitchCatalogIdleViewerAdmission.ADMITTED else TwitchCatalogIdleViewerAdmission.REFUSED
        }

    // Queued UI publication only: no owner callback, protected store or HTTP.
    // This supplements, never replaces, worker-side durable ownership checks.
    fun isLocallyCurrent(value: TwitchCatalogLease): Boolean =
        lease === value && !closed && foreground && canParticipate() && maintenance?.canPublishLocally != false &&
            value.localRevision == localRevision.get() &&
            monotonicMs() < value.deadlineMs && store.isRevisionCurrent(value.grant.revision)

    fun hasLocallyCurrentLease(): Boolean = lease?.let(::isLocallyCurrent) == true

    // Viewer publication can overlap the worker's final successor admission.
    // Its exact predecessor remains a local UI gate only, bounded by the old
    // deadline; worker/token admission above still requires the current lease.
    fun isLocallyCurrentForViewer(value: TwitchCatalogLease): Boolean =
        (lease === value || (lease != null && viewerPredecessor === value)) &&
            !closed && foreground && canParticipate() && maintenance?.canPublishLocally != false &&
            value.localRevision == localRevision.get() && monotonicMs().let {
                it < value.deadlineMs && (viewerPredecessor !== value || it >= viewerAdoptionStartedMs)
            } &&
            store.isRevisionCurrent(value.grant.revision)

    private fun <T> withTransport(owned: () -> Boolean,
        requestAdmission: () -> Boolean = { true }, action: (TwitchCatalogTransport) -> T): T {
        fun requireRequestAdmission() {
            if (!requestAdmission()) throw TwitchCatalogAuthException(TwitchCatalogAuthFailure.EXPIRED)
        }
        check(owned())
        requireRequestAdmission()
        val transport = transportFactory { owned() && requestAdmission() }
        check(active.compareAndSet(null, transport))
        try {
            check(owned())
            requireRequestAdmission()
            return action(transport)
        } finally {
            active.compareAndSet(transport, null)
            try { transport.close() } catch (error: Throwable) { retainUncertain(transport); throw error }
        }
    }

    private fun connected(grant: TwitchCatalogStoredGrant, local: Long, validationDeadline: Long,
        validationStartedMs: Long? = null, enroll: Boolean = true,
        admission: () -> Boolean = { true }): TwitchCatalogSessionResult {
        if (!allowed(local, grant.revision)) return stopped()
        if (!store.isStoredCurrent(grant)) {
            return if (store.isStoredPairCurrent(grant))
                outcome(TwitchSessionEvent.Expired) else stopped()
        }
        // Null: Twitch stated no expiry, so only hourly validation bounds the lease.
        val remaining = grant.expiresAtMs?.let { it - wallMs() }
        if (wallMs() < checkNotNull(grant.savedAtMs) || remaining != null && remaining <= 0)
            return outcome(TwitchSessionEvent.Expired)
        val now = monotonicMs()
        val deadline = minOf(remaining?.let { Math.addExact(now, it) } ?: Long.MAX_VALUE, validationDeadline)
        if (deadline <= now) return outcome(TwitchSessionEvent.Unverified(false))
        val value = TwitchCatalogLease(grant, local, deadline)
        observedGeneration = grant.generation
        if (!admission()) return outcome(TwitchSessionEvent.Expired)
        val connected = result(TwitchCatalogSessionState.CONNECTED, expiresAtMs = grant.expiresAtMs, value = value,
            validationStartedMs = validationStartedMs)
        if (enroll) consumerAttachment(local)?.let { attached ->
            attached.enroll(grant)
            if (validationStartedMs != null) attached.seedValidated(grant, validationStartedMs, deadline)
        }
        return connected
    }

    private fun consumerAttachment(local: Long): TwitchCatalogMaintenanceCoordinator.Attachment? {
        val coordinator = maintenance ?: return null
        repeat(2) {
            if (closed || !foreground || localRevision.get() != local) return null
            val previous = attachment.get()
            previous?.takeIf { it.isOpen && it.live() }?.let { return it }
            val revision = store.revision()
            val created = coordinator.attach(
                live = { !closed && foreground && localRevision.get() == local && canParticipate() },
                revisionCurrent = { store.isRevisionCurrent(revision) },
                onMaintenance = {
                    val snapshot = synchronized(observerLock) { if (closed) emptyList() else observers.toList() }
                    snapshot.forEach { runCatching(it) }
                },
            )
            if (attachment.compareAndSet(previous, created)) {
                previous?.close()
                if (!closed && foreground && localRevision.get() == local) return created
                attachment.compareAndSet(created, null)
                created.close()
                return null
            }
            created.close()
        }
        return null
    }

    // Optional eager foreground registration: process-local signals only.
    fun attach() { if (!closed && foreground) consumerAttachment(localRevision.get()) }

    // Registration and signals contain no grant values or protected reads.
    // The coordinator's injected dispatcher enqueues signals outside producers.
    fun observeMaintenance(callback: () -> Unit): AutoCloseable {
        synchronized(observerLock) { if (!closed) observers.add(callback) }
        return AutoCloseable { synchronized(observerLock) { observers.remove(callback) } }
    }

    // Worker-only: consume published proof or a separate temporary status hint,
    // without starting/waiting for maintenance. Positive adoption retains the
    // old lease's bounds; status alone never changes authenticated freshness.
    fun adoptAvailableMaintenance(admissionStartedMs: Long = monotonicMs()): TwitchCatalogSessionResult? = synchronized(operationLock) {
        val previous = lease ?: return@synchronized null
        val attached = attachment.get() ?: return@synchronized null
        val coordinator = maintenance ?: return@synchronized null
        val outcome = attached.successor(previous.grant)
        fun admitted(): Boolean = !closed && foreground && previous.localRevision == localRevision.get() &&
            canParticipate() && coordinator.canPublishLocally &&
            (outcome?.grant == null || store.isRevisionCurrent(previous.grant.revision) &&
                monotonicMs() < previous.deadlineMs)
        var adopted: TwitchCatalogSessionResult? = null
        if (outcome != null) {
            if (!admitted()) return@synchronized stopped()
            val applied = applyMaintenance(outcome.forAdmission(admissionStartedMs), previous.localRevision, attached, ::admitted)
            adopted = applied
            if (applied.lease == null) return@synchronized applied
        }
        val value = lease ?: return@synchronized adopted
        val hint = attached.temporary(value.grant) ?: return@synchronized adopted
        fun inBudget(): Boolean = twitchAdmissionDeadlineMs(admissionStartedMs)?.let { deadline ->
            monotonicMs().let { it >= admissionStartedMs && it < deadline }
        } == true
        fun late(): TwitchCatalogSessionResult? {
            if (adopted == null) return null
            lease = null; attachment.compareAndSet(attached, null); attached.close()
            return outcome(TwitchSessionEvent.Unanswered)
        }
        fun current(): Boolean = !closed && foreground && value.localRevision == localRevision.get() &&
            canParticipate() && coordinator.canPublishLocally &&
            allowed(value.localRevision, value.grant.revision)
        if (!inBudget()) return@synchronized late()
        if (!current() || !inBudget()) return@synchronized if (inBudget()) null else late()
        // A positive receipt just performed these protected checks. A hint on
        // its own must independently match the current durable pair and owner.
        if (adopted == null) {
            try { if (!store.isStoredPairCurrent(value.grant)) return@synchronized null }
            catch (error: TwitchCatalogStoreException) { return@synchronized storeFailure(error) }
            if (!inBudget()) return@synchronized late()
            if (!current() || !inBudget()) return@synchronized if (inBudget()) null else late()
        }
        if (!attached.consumeTemporary(hint)) return@synchronized adopted
        if (!inBudget()) return@synchronized late()
        // Status alone is not a grant/lease replacement. Keep the still-valid
        // positive proof and its unchanged deadline for every other consumer.
        TwitchCatalogSessionResult(hint.summary)
    }

    private fun applyMaintenance(outcome: TwitchCatalogMaintenanceOutcome, local: Long,
        attached: TwitchCatalogMaintenanceCoordinator.Attachment,
        admission: () -> Boolean = { true }, onCommitted: () -> Unit = {}): TwitchCatalogSessionResult {
        fun inBudget(): Boolean {
            if (!admission()) return false
            val now = monotonicMs()
            if (outcome.grant != null) {
                val validated = outcome.validationStartedMs ?: return false
                val deadline = outcome.validationDeadlineMs ?: return false
                if (twitchCatalogValidationProof(validated, deadline, now) == TwitchValidationProof.INVALID) return false
            }
            return outcome.admissionDeadlineMs?.let { deadline ->
                now >= checkNotNull(outcome.admissionStartedMs) && now < deadline
            } ?: true
        }
        fun reject(state: TwitchCatalogSessionState = TwitchCatalogSessionState.SUPERSEDED,
            failure: TwitchCatalogAuthFailure? = null): TwitchCatalogSessionResult {
            lease = null
            attachment.compareAndSet(attached, null)
            attached.close()
            return result(state, failure)
        }
        fun timedOut(): TwitchCatalogSessionResult =
            twitchCatalogSessionSummary(TwitchSessionEvent.Unanswered).let { reject(it.state, it.failure) }
        if (closed || !foreground || local != localRevision.get() || !canParticipate()) return stopped()
        if (!inBudget()) return timedOut()
        if (outcome.summary.state in setOf(TwitchCatalogSessionState.SUPERSEDED, TwitchCatalogSessionState.PAUSED))
            return stopped()
        val target = outcome.grant
        if (target != null) {
            try {
                if (!allowed(local, target.revision)) return reject()
                if (!inBudget()) return timedOut()
                val current = store.read() ?: return reject()
                if (!inBudget()) return timedOut()
                if (!TwitchCatalogMaintenanceOrigin(target).matches(current)) return reject()
                val result = connected(current, local, checkNotNull(outcome.validationDeadlineMs),
                    checkNotNull(outcome.validationStartedMs), enroll = false)
                if (!inBudget()) return timedOut()
                if (result.lease != null) {
                    if (!allowed(local, current.revision) || !canParticipate()) return reject()
                    if (!inBudget()) return timedOut()
                    if (!store.isStoredCurrent(current)) return reject()
                    if (!inBudget()) return timedOut()
                    if (!allowed(local, current.revision) || !canParticipate()) return reject()
                    if (!inBudget()) return timedOut()
                    // No protected reads remain after this point. Attachment
                    // origin and the provisional session lease now commit as
                    // one adoption; cancellation must not restore its old lease.
                    onCommitted()
                    attached.enroll(current, outcome)
                }
                attached.consume(outcome)
                if (!inBudget()) return timedOut()
                return result
            } catch (error: TwitchCatalogStoreException) {
                attachment.compareAndSet(attached, null)
                attached.close()
                return storeFailure(error)
            }
        }
        val marker = outcome.ownedMarker
        try {
            if (marker != null) {
                val current = store.read() ?: return stopped()
                if (current.generation != marker.generation || current.state != marker.state ||
                    !allowed(local, current.revision)) return stopped()
                observedGeneration = marker.generation
            } else if (outcome.origin?.let { !store.isRevisionCurrent(it.revision) } == true || !canCommit()) return stopped()
        } catch (error: TwitchCatalogStoreException) { return storeFailure(error) }
        if (!inBudget()) return timedOut()
        attached.consume(outcome)
        return result(outcome.summary.state, outcome.summary.failure, outcome.summary.expiresAtMs)
    }

    // Continuity is explicit and worker-only. A newer record alone is never a
    // successor proof, and a stale unauthorized callback never uses this seam.
    fun adoptSuccessor(expectedLease: TwitchCatalogLease, waitForExistingFlight: Boolean = false,
        admissionStartedMs: Long = monotonicMs()): TwitchCatalogSessionResult? {
        val began = admissionStartedMs
        return synchronized(operationLock) {
            if (lease !== expectedLease || closed || !foreground || localRevision.get() != expectedLease.localRevision)
                return@synchronized if (waitForExistingFlight) stopped() else null
            if (waitForExistingFlight && maintenance == null) return@synchronized null
            val attached = attachment.get() ?: return@synchronized if (waitForExistingFlight) stopped() else null
            if (waitForExistingFlight) {
                val coordinator = maintenance ?: return@synchronized null
                throwIfTwitchCatalogReadCancelled()
                val previousSummary = lastSummary
                val previousObservedGeneration = observedGeneration
                var committed = false
                // After connected() constructs the target lease, identity has
                // changed intentionally. The old epoch/time admission
                // must nevertheless survive every protected read and return.
                fun oldAdmission(): Boolean {
                    // After attachment enrollment, finish the same bounded
                    // memory/time checks with the interrupt still preserved.
                    if (!committed) throwIfTwitchCatalogReadCancelled()
                    return !closed && foreground &&
                    localRevision.get() == expectedLease.localRevision && canParticipate() &&
                    coordinator.canPublishLocally &&
                    store.isRevisionCurrent(expectedLease.grant.revision) &&
                    monotonicMs().let { it >= began && it < expectedLease.deadlineMs }
                }
                viewerAdoptionStartedMs = began
                viewerPredecessor = expectedLease
                var admitted = false
                try {
                    val successor = coordinator.awaitSuccessor(attached, expectedLease.grant, began, ::oldAdmission)
                        ?: return@synchronized null
                    // An interrupted waiter has no maintenance failure proof.
                    // Do not consume it or detach the shared healthy lease.
                    throwIfTwitchCatalogReadCancelled()
                    val result = applyMaintenance(successor, expectedLease.localRevision, attached, ::oldAdmission,
                        onCommitted = { committed = true })
                    admitted = result.lease != null
                    return@synchronized result
                } catch (error: TwitchCatalogReadCancelled) {
                    // connected() may have constructed a provisional successor
                    // before a later protected read was canceled. Retain the
                    // predecessor for a fresh worker's full durable admission.
                    if (!committed && !closed && foreground && localRevision.get() == expectedLease.localRevision &&
                        attachment.get() === attached) {
                        lease = expectedLease
                        lastSummary = previousSummary
                        observedGeneration = previousObservedGeneration
                    }
                    throw error
                } finally { if (!admitted) viewerPredecessor = null }
            }
            val successor = attached.successor(expectedLease.grant) ?: return@synchronized null
            applyMaintenance(successor.forAdmission(began), expectedLease.localRevision, attached)
        }
    }

    // The user cancelled this session's check (#1618): its request stops,
    // unless another consumer waits for it or it became a refresh that only
    // finishing keeps. A check begun afterwards is not affected.
    fun cancelCheck() {
        attachment.getAndSet(null)?.cancel()
        if (maintenance == null) takeStoppable()?.let {
            try { it.close() } catch (error: Throwable) { retainUncertain(it); throw error }
        }
    }

    // [wanted]: whether the caller still wants this check. A cancelled one
    // leaves the session as it was before it.
    fun validate(force: Boolean = false, wanted: () -> Boolean = { true }): TwitchCatalogSessionResult {
        val began = monotonicMs()
        return synchronized(operationLock) { validateWanted(force, began, wanted) }
    }

    private fun validateWanted(force: Boolean, began: Long, wanted: () -> Boolean): TwitchCatalogSessionResult {
        val previous = lease
        val validated = leaseValidatedMs
        val summary = lastSummary
        val result = checkNow(force, began, wanted)
        if (wanted() || result.lease != null) return result
        lastSummary = summary
        lease = previous
        if (previous != null && isLocallyCurrent(previous)) {
            leaseValidatedMs = validated
            consumerAttachment(previous.localRevision)?.let {
                it.enroll(previous.grant)
                if (validated != null) it.seedValidated(previous.grant, validated, previous.deadlineMs)
            }
        }
        return stopped()
    }

    private fun checkNow(force: Boolean, began: Long, wanted: () -> Boolean): TwitchCatalogSessionResult {
        val coordinator = maintenance ?: return validateInternal(force, wanted = wanted)
        val local = localRevision.get()
        if (closed || !foreground) return stopped()
        if (!force) lease?.let {
            if (isCurrent(it)) return TwitchCatalogSessionResult(lastSummary, it)
            val attached = attachment.get()
            if (attached != null) attached.successor(it.grant)?.let { receipt ->
                return applyMaintenance(receipt.forAdmission(began), local, attached)
            }
        }
        val attached = consumerAttachment(local) ?: return stopped()
        lease = null
        if (!wanted()) return stopped()
        return applyMaintenance(coordinator.maintain(attached, force = force, began = began), local, attached)
    }

    // Startup may retry only a read-only validation of the existing grant. It
    // must never migrate refresh/device authorization to another candidate.
    // Enrolment starts only after the caller accepts this candidate's result.
    fun validateReadOnly(): TwitchCatalogSessionResult = synchronized(operationLock) {
        validateInternal(force = true, allowRefresh = false, enroll = false).also { readOnlyValidation = it }
    }

    fun exportReadOnlyValidation(result: TwitchCatalogSessionResult, ownerProof: String): TwitchCatalogReadOnlyValidation? =
        synchronized(operationLock) {
            if (!ownerProof.matches(Regex("[a-f0-9]{64}")) || readOnlyValidation !== result) return@synchronized null
            val accepted = result.lease ?: return@synchronized null
            val started = result.validationStartedMs ?: return@synchronized null
            try {
                if (!isCurrent(accepted) || !sameReadOnlyGrant(accepted.grant, store.read()) ||
                    started < 0 || monotonicMs() < started) return@synchronized null
                val receipt = TwitchCatalogReadOnlyValidation(instanceId, ownerProof, accepted.grant, started, accepted.deadlineMs,
                    { isLocallyCurrent(accepted) })
                if (!isCurrent(accepted) || !sameReadOnlyGrant(accepted.grant, store.read()) ||
                    !allowed(accepted.localRevision, accepted.grant.revision) ||
                    !receipt.sourceCurrent() || monotonicMs() < started) null else receipt
            } catch (_: Throwable) { null }
        }

    // Worker-only adoption into a fresh consumer. Reconciliation brackets all
    // protected work and preserves the source's original monotonic deadline.
    // A foreign route, rotated grant or closed source never starts HTTP here.
    fun adoptReadOnlyValidation(receipt: TwitchCatalogReadOnlyValidation,
        expectedOwnerProof: String): TwitchCatalogSessionResult? = synchronized(operationLock) {
        if (receipt.instanceId != instanceId || receipt.ownerProof != expectedOwnerProof ||
            !expectedOwnerProof.matches(Regex("[a-f0-9]{64}")) || lease != null || localRevision.get() != 0L ||
            lastSummary.state != TwitchCatalogSessionState.UNVERIFIED || readOnlyValidation != null) return@synchronized null
        val local = localRevision.get()
        fun timeCurrent(): Boolean {
            val now = monotonicMs(); val wall = wallMs()
            return twitchCatalogValidationProof(receipt.validatedAtMs, receipt.deadlineMs, now) == TwitchValidationProof.CURRENT &&
                wall >= checkNotNull(receipt.grant.savedAtMs) && receipt.grant.expiresAtMs.let { it == null || wall < it }
        }
        fun current(): Boolean {
            val grant = receipt.grant
            return receipt.sourceCurrent() && timeCurrent() &&
                grant.state == TwitchCatalogGrantState.READY &&
                canParticipate() && allowed(local, grant.revision) && store.isStoredCurrent(grant) &&
                sameReadOnlyGrant(grant, store.read()) &&
                receipt.sourceCurrent() && canParticipate() && allowed(local, grant.revision) && timeCurrent()
        }
        try {
            if (!current()) return@synchronized null
            val adopted = connected(receipt.grant, local, receipt.deadlineMs, receipt.validatedAtMs,
                enroll = false, admission = ::current)
            val accepted = adopted.lease ?: return@synchronized null
            if (!current() || !enrollReadOnlyValidation(adopted) || !current() ||
                !isLocallyCurrent(accepted) || !receipt.sourceCurrent() || !timeCurrent()) {
                endLocalLease()
                result(TwitchCatalogSessionState.SUPERSEDED)
                return@synchronized null
            }
            adopted
        } catch (_: Throwable) {
            runCatching { endLocalLease() }.onFailure { cleanupUncertain = true }
            result(TwitchCatalogSessionState.SUPERSEDED)
            null
        }
    }

    fun enrollReadOnlyValidation(result: TwitchCatalogSessionResult): Boolean = synchronized(operationLock) {
        val accepted = result.lease ?: return@synchronized false
        val started = result.validationStartedMs ?: return@synchronized false
        if (!isCurrent(accepted)) return@synchronized false
        consumerAttachment(accepted.localRevision)?.let {
            it.enroll(accepted.grant)
            it.seedValidated(accepted.grant, started, accepted.deadlineMs)
        }
        true
    }

    internal fun maintainExpected(expected: TwitchCatalogMaintenanceOrigin?, unauthorized: Boolean,
        onOrigin: (TwitchCatalogStoredGrant?) -> Unit, onValidation: (Long) -> Unit,
        onRefresh: () -> Unit, onFinishing: (Boolean) -> Unit): TwitchCatalogSessionResult =
        validateInternal(true, expected, unauthorized, onOrigin, onValidation, onRefresh, onFinishing)

    private fun validateInternal(force: Boolean = false, expected: TwitchCatalogMaintenanceOrigin? = null,
        unauthorized: Boolean = false, onOrigin: (TwitchCatalogStoredGrant?) -> Unit = {},
        onValidation: (Long) -> Unit = {}, onRefresh: () -> Unit = {}, onFinishing: (Boolean) -> Unit = {},
        began: Long = monotonicMs(), allowRefresh: Boolean = true,
        enroll: Boolean = true, wanted: () -> Boolean = { true }): TwitchCatalogSessionResult = synchronized(operationLock) {
        ownedMarker = null
        if (closed || !foreground) return@synchronized stopped()
        if (!force) try {
            lease?.let { if (isCurrent(it)) return@synchronized TwitchCatalogSessionResult(lastSummary, it) }
        } catch (error: TwitchCatalogStoreException) { return@synchronized storeFailure(error) }
        lease = null
        Check(localRevision.get(), expected, unauthorized, onOrigin, onValidation, onRefresh, onFinishing, allowRefresh, enroll, wanted).run(began)
    }

    fun onUnauthorized(value: TwitchCatalogLease): TwitchCatalogSessionResult {
        val began = monotonicMs()
        return synchronized(operationLock) {
            val local = localRevision.get()
            if (lease !== value || !allowed(local, value.grant.revision)) return@synchronized stopped()
            maintenance?.let { coordinator ->
                val attached = consumerAttachment(local) ?: return@synchronized stopped()
                val outcome = coordinator.maintain(attached, unauthorized = TwitchCatalogMaintenanceOrigin(value.grant), began = began)
                return@synchronized applyMaintenance(outcome, local, attached)
            }
            ownedMarker = null
            lease = null
            Check(local, TwitchCatalogMaintenanceOrigin(value.grant), unauthorized = true).run(began)
        }
    }

    private fun moment(local: Long, current: Boolean = true, finishing: Boolean = false, wanted: Boolean = true): TwitchUpkeepMoment {
        val open = finishing || wanted && !closed && foreground && local == localRevision.get()
        return TwitchUpkeepMoment(monotonicMs(), wallMs(), open, open && current)
    }

    // One check of the saved account. The shared core (twitch_upkeep_apply,
    // #1605) orders its requests and the writes between them, and says what
    // each answer and failure means; the requests, the record, its lock and
    // every token stay here. The caller holds the operation lock.
    private inner class Check(
        private val local: Long,
        private val expected: TwitchCatalogMaintenanceOrigin?,
        private val unauthorized: Boolean,
        private val onOrigin: (TwitchCatalogStoredGrant?) -> Unit = {},
        private val onValidation: (Long) -> Unit = {},
        private val onRefresh: () -> Unit = {},
        private val onFinishing: (Boolean) -> Unit = {},
        private val allowRefresh: Boolean = true,
        private val enroll: Boolean = true,
        private val wanted: () -> Boolean = { true },
    ) {
        private var state: TwitchUpkeepState? = null
        private var grant: TwitchCatalogStoredGrant? = null
        private var token: TwitchCatalogTokenGrant? = null
        private var validation: TwitchCatalogValidation? = null
        private var adopted: TwitchCatalogSessionResult? = null
        private var transportFailure: ProviderTransportEvidence? = null
        private var retiring: String? = null

        private fun pair() = checkNotNull(grant)
        private fun finishing() = state?.finishing == true

        // Whether the pair is still this session's. While the core finishes a
        // refresh, Cancel, leaving the foreground and the route's owner don't
        // count: its requests keep the route they began with.
        private fun owned(): Boolean = if (finishing()) store.isRevisionCurrent(pair().revision)
            else wanted() && allowed(local, pair().revision)
        private fun now(current: Boolean = true) = moment(local, current, finishing(), wanted())

        // Asks the owner whether the pair is still this session's, then reads the clocks.
        private fun at(): TwitchUpkeepMoment = owned().let(::now)

        private fun apply(event: TwitchUpkeepEvent): TwitchUpkeepAction {
            val before = finishing()
            val applied = twitchUpkeepApply(state, listOf(event)).also { state = it.state }
            finishing().let {
                synchronized(finishLock) { finishingRevision = if (it) pair().revision else null }
                if (it != before) onFinishing(it)
            }
            return applied.actions.single()
        }

        fun run(began: Long): TwitchCatalogSessionResult = try { steps(began) } finally {
            synchronized(finishLock) { finishingRevision = null }
        }

        private fun steps(began: Long): TwitchCatalogSessionResult {
            var action = apply(TwitchUpkeepEvent.Start(now().copy(nowMs = began),
                TwitchUpkeepOperation.Check(unauthorized, allowRefresh)))
            while (true) {
                action = when (val step = action) {
                    is TwitchUpkeepAction.Ended -> return ended(step.end)
                    TwitchUpkeepAction.ReadForRefresh -> guarded { onRefresh(); exclusive(step) }
                    TwitchUpkeepAction.ReadForExpiry -> guarded { exclusive(step) }
                    else -> guarded { perform(step, null) }
                }
            }
        }

        private fun exclusive(first: TwitchUpkeepAction): TwitchUpkeepAction = store.exclusive(pair()) { held ->
            var action = guarded { perform(first, held) }
            while (checkNotNull(state).locked) action = guarded { perform(action, held) }
            action
        }

        // A step that failed is told to the core as it stood before the step: a
        // storage failure, or no answer. After a refresh request the credential
        // may be consumed, and the core never retries the old pair.
        private fun guarded(step: () -> TwitchUpkeepAction): TwitchUpkeepAction {
            val entered = state
            fun unanswered(late: Boolean = false): TwitchUpkeepAction {
                state = entered
                return apply(TwitchUpkeepEvent.Unanswered(now(), late))
            }
            return try { step() }
            catch (error: TwitchCatalogStoreException) {
                state = entered
                apply(TwitchUpkeepEvent.StorageFailed(error.failure == TwitchCatalogStoreFailure.CLIENT_MISMATCH))
            } catch (_: TwitchCatalogAuthException) {
                // The transport was ready too late for the request.
                unanswered(late = true)
            } catch (error: IOException) {
                transportFailure = providerTransportEvidence(error)
                unanswered()
            } catch (error: java.util.concurrent.CancellationException) {
                lease = null
                throw error
            } catch (_: Exception) { unanswered() }
        }

        private fun perform(action: TwitchUpkeepAction, held: TwitchCatalogGrantStore.Held?): TwitchUpkeepAction = when (action) {
            TwitchUpkeepAction.Read -> {
                val stored = store.read()
                if (expected != null && (stored == null || !expected.matches(stored)))
                    apply(TwitchUpkeepEvent.Record(now(), TwitchUpkeepRecord.Changed))
                else {
                    onOrigin(stored)
                    grant = stored
                    observedGeneration = stored?.generation
                    when (stored?.state) {
                        null, TwitchCatalogGrantState.CLEARED -> apply(TwitchUpkeepEvent.Record(now(), TwitchUpkeepRecord.Missing))
                        TwitchCatalogGrantState.READY -> apply(TwitchUpkeepEvent.Record(at(), record(stored)))
                        else -> apply(TwitchUpkeepEvent.Record(now(), TwitchUpkeepRecord.Marker))
                    }
                }
            }
            TwitchUpkeepAction.Validate -> {
                onValidation(checkNotNull(state).startedMs)
                apply(answered { withTransport(::owned) { it.validate(checkNotNull(pair().credentials).accessToken) } })
            }
            TwitchUpkeepAction.Confirm -> apply(TwitchUpkeepEvent.Record(at(),
                if (store.isStoredPairCurrent(pair())) record(pair()) else TwitchUpkeepRecord.Changed))
            TwitchUpkeepAction.ReadForExpiry, TwitchUpkeepAction.ReadForRefresh -> {
                val current = checkNotNull(held).read()?.also { grant = it }
                apply(TwitchUpkeepEvent.Record(at(), current?.let(::record) ?: TwitchUpkeepRecord.Changed))
            }
            is TwitchUpkeepAction.SaveExpiry -> saved { grant = checkNotNull(held).saveExpiry(pair(), action.expiresAtWallMs) }
            TwitchUpkeepAction.SaveRefreshMarker -> saved { checkNotNull(held).saveRefreshMarker() }
            TwitchUpkeepAction.Refresh -> refresh()
            // Closing the transport may have taken the refresh's owner.
            is TwitchUpkeepAction.SaveRefreshed -> at().takeUnless { it.current }?.let {
                apply(TwitchUpkeepEvent.Changed(it))
            } ?: saved {
                val accepted = checkNotNull(validation)
                val credentials = checkNotNull(token).validatedCredentials(accepted)
                grant = checkNotNull(held).saveRefreshed(TwitchCatalogReplacement(credentials, accepted,
                    listOfNotNull(action.expiresAtWallMs?.let { it - action.savedAtWallMs }, credentials.expiresInMs,
                        accepted.expiresInMs).minOrNull(),
                    action.expiresAtWallMs, action.savedAtWallMs))
            }
            TwitchUpkeepAction.SaveReconnect -> saved { requireReconnect(pair()) }
            is TwitchUpkeepAction.Adopt -> {
                adopted = connected(pair(), local, action.freshUntilMs, action.validatedAtMs, enroll = enroll)
                apply(TwitchUpkeepEvent.Adopted(now()))
            }
            TwitchUpkeepAction.ReadRetiring -> {
                retiring = store.retiringAccessToken()
                apply(TwitchUpkeepEvent.Retiring(retiring != null))
            }
            // A token left by an interrupted replacement. One this session
            // stopped asking about stays for the next check.
            TwitchUpkeepAction.Revoke -> {
                val confirmed = revoke(checkNotNull(retiring), ::owned)
                if (confirmed || owned()) apply(TwitchUpkeepEvent.Revoked(confirmed))
                else apply(TwitchUpkeepEvent.Unanswered(now(), false))
            }
            TwitchUpkeepAction.SaveRetired -> {
                store.dropRetiringAccessToken(checkNotNull(retiring))
                apply(at().let { if (it.current) TwitchUpkeepEvent.Saved(it) else TwitchUpkeepEvent.Changed(it) })
            }
            else -> error("The check stopped")
        }

        private fun record(pair: TwitchCatalogStoredGrant) =
            TwitchUpkeepRecord.Ready(checkNotNull(pair.savedAtMs), pair.expiresAtMs)

        private fun saved(write: () -> Unit): TwitchUpkeepAction = apply(
            try { write(); TwitchUpkeepEvent.Saved(at()) }
            catch (error: TwitchCatalogAuthException) { TwitchUpkeepEvent.Refused(at(), error.failure.core()) })

        // Both requests share one transport, closed before the new pair is saved.
        private fun refresh(): TwitchUpkeepAction = withTransport(::owned, ::inBudget) { transport ->
            val next = apply(inTime { transport.refresh(checkNotNull(pair().credentials).refreshToken) })
            if (next != TwitchUpkeepAction.ValidateRefreshed) return@withTransport next
            onValidation(checkNotNull(state).startedMs)
            apply(inTime { transport.validate(checkNotNull(token).accessToken) })
        }

        private fun inTime(request: () -> DeviceAuthResponse): TwitchUpkeepEvent {
            val expires = checkNotNull(state).tokenDeadlineMs
            return if (!inBudget() || expires != null && monotonicMs() >= expires) TwitchUpkeepEvent.Unanswered(now(), true)
                else answered(request)
        }

        // The refresh's time limit, which a check without one has not passed.
        private fun inBudget(): Boolean {
            val state = checkNotNull(state)
            return state.deadlineMs?.let { monotonicMs() in state.beganMs until it } ?: true
        }

        // A request's answer, read for the core. Its tokens and user stay here.
        private fun answered(request: () -> DeviceAuthResponse): TwitchUpkeepEvent {
            var status = 200
            val answer = try {
                val response = request()
                status = response.status
                TwitchUpkeepAnswer.Accepted(
                    if (checkNotNull(state).stage == TwitchUpkeepStage.REFRESHING) parseTwitchCatalogToken(response).also { token = it }.expiresInMs
                    else parseTwitchCatalogValidation(response, pair().userId).also { validation = it }.expiresInMs)
            } catch (error: TwitchCatalogAuthException) { TwitchUpkeepAnswer.Failed(error.failure.core()) }
            return TwitchUpkeepEvent.Answer(at(), status, answer)
        }

        private fun ended(end: TwitchUpkeepEnd): TwitchCatalogSessionResult = when (end) {
            TwitchUpkeepEnd.Adopted -> checkNotNull(adopted)
            is TwitchUpkeepEnd.NoPair -> TwitchCatalogSessionResult(result(TwitchCatalogSessionState.valueOf(end.state.name)).summary,
                requiresAuthorization = !allowRefresh)
            is TwitchUpkeepEnd.Failed -> when (val event = end.event) {
                is TwitchSessionEvent.Unverified -> TwitchCatalogSessionResult(twitchCatalogSessionSummary(event), requiresAuthorization = true)
                TwitchSessionEvent.Unanswered -> outcome(event).let {
                    if (transportFailure == null) it else TwitchCatalogSessionResult(it.summary, transportFailure = transportFailure)
                }
                else -> outcome(event)
            }
            else -> stopped()
        }
    }

    override fun toString() = "TwitchCatalogSession(redacted)"
}

// How an event leaves the saved account: the shared core's table (#1491).
internal fun twitchCatalogSessionSummary(event: TwitchSessionEvent): TwitchCatalogSessionSummary =
    twitchSessionOutcome(event).let {
        TwitchCatalogSessionSummary(TwitchCatalogSessionState.valueOf(it.state.name),
            it.failure?.let { failure -> TwitchCatalogAuthFailure.valueOf(failure.name) })
    }

internal fun TwitchCatalogAuthFailure.core() = TwitchAuthFailure.valueOf(name)
