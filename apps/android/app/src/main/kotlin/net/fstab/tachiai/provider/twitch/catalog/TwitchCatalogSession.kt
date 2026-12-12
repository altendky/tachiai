package net.fstab.tachiai.provider.twitch.catalog

import java.io.IOException
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import net.fstab.tachiai.platform.network.ProviderTransportEvidence
import net.fstab.tachiai.core.TwitchAuthFailure
import net.fstab.tachiai.core.TwitchSessionEvent
import net.fstab.tachiai.core.TwitchValidationPlan
import net.fstab.tachiai.core.TwitchValidationProof
import net.fstab.tachiai.core.TwitchValidationStatus
import net.fstab.tachiai.core.TwitchValidatedExpiry
import net.fstab.tachiai.core.twitchAdmissionDeadlineMs
import net.fstab.tachiai.core.twitchAuthFailureReconnects
import net.fstab.tachiai.core.twitchRefreshAcceptance
import net.fstab.tachiai.core.twitchSessionOutcome
import net.fstab.tachiai.core.twitchSignInRevokes
import net.fstab.tachiai.core.twitchValidationPlan
import net.fstab.tachiai.core.twitchValidationProof
import net.fstab.tachiai.core.twitchValidationStatus
import net.fstab.tachiai.core.twitchValidatedExpiry
import net.fstab.tachiai.platform.network.providerTransportEvidence
import net.fstab.tachiai.provider.twitch.TWITCH_ACCOUNT_POLICY

internal val TWITCH_CATALOG_VALIDATION_INTERVAL_MS = TWITCH_ACCOUNT_POLICY.validationIntervalMs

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
        active.getAndSet(null)?.let {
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
        clearGeneration = lease?.grant?.generation ?: observedGeneration
        clearRevision = store.invalidate()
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

    private fun expired(grant: TwitchCatalogStoredGrant): TwitchCatalogSessionResult {
        return try {
            requireReconnect(grant)
            outcome(TwitchSessionEvent.Expired)
        } catch (error: TwitchCatalogStoreException) { storeFailure(error) }
    }

    private fun requireReconnect(grant: TwitchCatalogStoredGrant) {
        // Adopt only the marker atomically returned by our own mutation. A
        // superseding account keeps its generation and the Forget guard intact.
        store.requireReconnect(grant)?.let { observedGeneration = it.generation; ownedMarker = it }
    }

    private fun observeAbandonment(error: TwitchCatalogAuthException) {
        if (error is TwitchCatalogAbandonedGrantException) {
            observedGeneration = error.marker.generation; ownedMarker = error.marker
        }
    }

    private fun stopped(): TwitchCatalogSessionResult = TwitchCatalogSessionResult(TwitchCatalogSessionSummary(
        if (!foreground && !closed) TwitchCatalogSessionState.PAUSED else TwitchCatalogSessionState.SUPERSEDED))

    private fun result(state: TwitchCatalogSessionState, failure: TwitchCatalogAuthFailure? = null,
        expiresAtMs: Long? = null, value: TwitchCatalogLease? = null,
        validationStartedMs: Long? = null): TwitchCatalogSessionResult {
        lease = value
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

    // Decision Q4: Twitch is asked to revoke the access token a transition
    // left awaiting revocation, and the local copy is then cleared whether or
    // not it confirmed. [bestEffort] does not fail the action on a record that
    // cannot be read. Before Reconnect it attempts one an earlier transition
    // left, which Reconnect would otherwise replace. Answers whether Twitch
    // confirmed it (HTTP 200, as on the web), or none was needed.
    private fun revokeRetiring(canRequest: () -> Boolean, bestEffort: Boolean = false): Boolean =
        try {
            store.revokeRetiring { token ->
                val transport = transportFactory(canRequest)
                // Registered so ending the local lease also ends the request.
                val registered = active.compareAndSet(null, transport)
                try { transport.revoke(token).status == 200 }
                finally {
                    if (registered) active.compareAndSet(transport, null)
                    try { transport.close() } catch (error: Throwable) { retainUncertain(transport); throw error }
                }
            }
        } catch (error: TwitchCatalogStoreException) { if (!bestEffort) throw error; true }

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

    fun beginConnection(): TwitchCatalogConnectionAttempt = synchronized(operationLock) {
        endLocalLease()
        try {
            val canRequest = { !closed && foreground }
            revokeRetiring(canRequest, bestEffort = true)
            store.beginConnection().also {
                clearRevision = null; clearGeneration = null
                observedGeneration = it.generation
                lastSummary = TwitchCatalogSessionSummary(TwitchCatalogSessionState.RECONNECT_REQUIRED)
                // Reconnect revokes the replaced access token (decision Q4).
                revokeRetiring(canRequest)
            }
        } catch (error: TwitchCatalogStoreException) {
            storeFailure(error)
            throw error
        }
    }

    fun accept(approved: TwitchCatalogAuthorizationResult.Approved, attempt: TwitchCatalogConnectionAttempt): TwitchCatalogSessionResult =
        synchronized(operationLock) {
            val local = localRevision.get()
            try {
                if (!allowed(local, attempt.revision)) return@synchronized stopped()
                val now = monotonicMs()
                val saved = wallMs()
                // The sign-in's stated expiry, saved on the wall clock (the
                // shared core's rule, #1552). Without any provider-stated
                // lifetime the grant has no bound until Twitch rejects it;
                // Tachiai adds none (2026-12-02).
                val expiry = twitchCatalogValidatedExpiry(approved.providerDeadlineMs, approved.validatedAtMs ?: now,
                    null, now, saved) ?: return@synchronized outcome(TwitchSessionEvent.Expired)
                if (approved.validatedAtMs != null && approved.validatedAtMs > now)
                    return@synchronized outcome(TwitchSessionEvent.ReplacementFailed(TwitchAuthFailure.INVALID_RESPONSE))
                val providerUntil = expiry.providerExpiresAtWallMs
                val bounded = listOfNotNull(expiry.providerDeadlineMs?.let { it - now },
                    approved.credentials.expiresInMs, approved.validation.expiresInMs).minOrNull()
                val replacement = TwitchCatalogReplacement(approved.credentials, approved.validation,
                    bounded, providerUntil, saved)
                val grant = store.commitConnection(attempt, replacement) {
                    allowed(local, attempt.revision) && monotonicMs() < approved.deadlineMs &&
                        wallMs() >= saved && wallMs() < (providerUntil ?: Long.MAX_VALUE)
                } ?: return@synchronized if (monotonicMs() >= approved.deadlineMs || wallMs() < saved ||
                    wallMs() >= (providerUntil ?: Long.MAX_VALUE))
                        outcome(TwitchSessionEvent.Expired) else stopped()
                observedGeneration = grant.generation
                if (!allowed(local, grant.revision)) return@synchronized stopped()
                val validatedAt = approved.validatedAtMs ?: return@synchronized result(TwitchCatalogSessionState.UNVERIFIED)
                connected(grant, local, expiry.freshUntilMs, validatedAt)
            } catch (error: TwitchCatalogStoreException) {
                storeFailure(error)
            } catch (error: TwitchCatalogAuthException) {
                observeAbandonment(error)
                outcome(TwitchSessionEvent.ReplacementFailed(error.failure.core()))
            }
        }

    fun forget(): TwitchCatalogSessionResult {
        endLocalLease()
        return try {
            // A superseded Forget leaves the newer record exactly as it is.
            if (!store.forget(clearRevision, clearGeneration)) stopped() else {
                clearRevision = null; clearGeneration = null; observedGeneration = null
                // Forget revokes the forgotten access token (decision Q4); a
                // record still holding it has not been forgotten.
                val confirmed = revokeRetiring({ !closed })
                result(TwitchCatalogSessionState.MISSING).let {
                    TwitchCatalogSessionResult(it.summary, it.lease, it.validationStartedMs, it.ownedMarker, it.transportFailure,
                        it.requiresAuthorization, revocationConfirmed = confirmed)
                }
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

    private fun <T> withTransport(local: Long, grant: TwitchCatalogStoredGrant,
        requestAdmission: () -> Boolean = { true }, action: (TwitchCatalogTransport) -> T): T {
        fun requireRequestAdmission() {
            if (!requestAdmission()) throw TwitchCatalogAuthException(TwitchCatalogAuthFailure.EXPIRED)
        }
        check(allowed(local, grant.revision))
        requireRequestAdmission()
        val transport = transportFactory { allowed(local, grant.revision) && requestAdmission() }
        check(active.compareAndSet(null, transport))
        try {
            check(allowed(local, grant.revision))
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

    fun validate(force: Boolean = false): TwitchCatalogSessionResult {
        val coordinator = maintenance ?: return validateInternal(force)
        val began = monotonicMs()
        return synchronized(operationLock) {
            val local = localRevision.get()
            if (closed || !foreground) return@synchronized stopped()
            if (!force) lease?.let {
                if (isCurrent(it)) return@synchronized TwitchCatalogSessionResult(lastSummary, it)
                val attached = attachment.get()
                if (attached != null) attached.successor(it.grant)?.let { receipt ->
                    return@synchronized applyMaintenance(receipt.forAdmission(began), local, attached)
                }
            }
            val attached = consumerAttachment(local) ?: return@synchronized stopped()
            lease = null
            applyMaintenance(coordinator.maintain(attached, force = force, began = began), local, attached)
        }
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
        onRefresh: () -> Unit): TwitchCatalogSessionResult =
        validateInternal(true, expected, unauthorized, onOrigin, onValidation, onRefresh)

    private fun validateInternal(force: Boolean = false, expected: TwitchCatalogMaintenanceOrigin? = null,
        unauthorized: Boolean = false, onOrigin: (TwitchCatalogStoredGrant?) -> Unit = {},
        onValidation: (Long) -> Unit = {}, onRefresh: () -> Unit = {},
        began: Long = monotonicMs(), allowRefresh: Boolean = true,
        enroll: Boolean = true): TwitchCatalogSessionResult = synchronized(operationLock) {
        val local = localRevision.get()
        var observed: TwitchCatalogStoredGrant? = null
        ownedMarker = null
        if (closed || !foreground) return@synchronized stopped()
        try {
            if (!force) lease?.let { if (isCurrent(it)) return@synchronized TwitchCatalogSessionResult(lastSummary, it) }
            lease = null
            val grant = store.read()
            if (expected != null && (grant == null || !expected.matches(grant))) return@synchronized stopped()
            onOrigin(grant)
            observed = grant
            observedGeneration = grant?.generation
            if (grant?.state != TwitchCatalogGrantState.READY) return@synchronized TwitchCatalogSessionResult(
                result(summary(grant).state).summary, requiresAuthorization = !allowRefresh)
            if (!allowed(local, grant.revision)) return@synchronized stopped()
            // A passed provider-stated expiry or a 401 refreshes when admitted.
            // Read-only startup leaves the grant READY for that admitted path.
            when (twitchValidationPlan(checkNotNull(grant.savedAtMs), grant.expiresAtMs, wallMs(), unauthorized, allowRefresh)) {
                TwitchValidationPlan.RECONNECT_REQUIRED -> {
                    requireReconnect(grant)
                    return@synchronized outcome(TwitchSessionEvent.Expired)
                }
                TwitchValidationPlan.AUTHORIZATION_REQUIRED -> return@synchronized TwitchCatalogSessionResult(
                    twitchCatalogSessionSummary(TwitchSessionEvent.Unverified(false)), requiresAuthorization = true)
                TwitchValidationPlan.REFRESH -> return@synchronized refreshed(grant, local, began, onValidation, onRefresh)
                TwitchValidationPlan.VALIDATE -> Unit
            }
            val started = monotonicMs()
            onValidation(started)
            val response = withTransport(local, grant) { it.validate(checkNotNull(grant.credentials).accessToken) }
            if (!allowed(local, grant.revision)) return@synchronized stopped()
            // Only 200 (and 400/401 provider answers) describe the grant. Rate
            // limits, edge refusals, redirects and 5xx never retire a saved pair.
            when (twitchValidationStatus(response.status, allowRefresh)) {
                TwitchValidationStatus.AUTHORIZATION_REQUIRED -> return@synchronized TwitchCatalogSessionResult(
                    twitchCatalogSessionSummary(TwitchSessionEvent.Unverified(true)), requiresAuthorization = true)
                TwitchValidationStatus.REFRESH -> return@synchronized refreshed(grant, local, began, onValidation, onRefresh)
                TwitchValidationStatus.TEMPORARY_FAILURE -> return@synchronized outcome(TwitchSessionEvent.Unanswered)
                TwitchValidationStatus.ANSWERED -> Unit
            }
            val validation = parseTwitchCatalogValidation(response, grant.userId)
            // A positive provider-stated expiry may only tighten the durable
            // bound; a zero answer leaves the stored bound (or its absence).
            // The shared core's rule (#1552).
            val expiry = twitchCatalogValidatedExpiry(null, started, validation.expiresInMs, monotonicMs(), wallMs())
                ?: return@synchronized expired(grant)
            val providerDeadline = expiry.providerDeadlineMs
            val validatedGrant = if (providerDeadline != null) {
                try {
                    store.tightenProviderExpiry(grant, checkNotNull(expiry.providerExpiresAtWallMs)) {
                        allowed(local, grant.revision) && monotonicMs() < providerDeadline
                    } ?: return@synchronized if (monotonicMs() >= providerDeadline)
                        expired(grant) else stopped()
                } catch (error: TwitchCatalogAuthException) {
                    observeAbandonment(error)
                    if (error.failure == TwitchCatalogAuthFailure.EXPIRED) return@synchronized expired(grant)
                    throw error
                }
            } else grant
            connected(validatedGrant, local, expiry.freshUntilMs, started, enroll = enroll)
        } catch (error: TwitchCatalogAuthException) {
            validationFailure(error.failure, local, observed)
        } catch (error: IOException) {
            if (local != localRevision.get() || !foreground || closed) stopped()
            else TwitchCatalogSessionResult(outcome(TwitchSessionEvent.Unanswered).summary,
                transportFailure = providerTransportEvidence(error))
        } catch (error: TwitchCatalogStoreException) {
            storeFailure(error)
        } catch (error: java.util.concurrent.CancellationException) {
            lease = null
            throw error
        } catch (_: Exception) {
            if (local != localRevision.get() || !foreground || closed) stopped()
            else outcome(TwitchSessionEvent.Unanswered)
        }
    }

    private fun validationFailure(failure: TwitchCatalogAuthFailure, local: Long,
        grant: TwitchCatalogStoredGrant?): TwitchCatalogSessionResult {
        if (grant == null || !allowed(local, grant.revision)) return stopped()
        try { if (!store.isStoredPairCurrent(grant)) return stopped() }
        catch (error: TwitchCatalogStoreException) { return storeFailure(error) }
        if (twitchAuthFailureReconnects(failure.core())) {
            try { if (grant.state == TwitchCatalogGrantState.READY) requireReconnect(grant) }
            catch (error: TwitchCatalogStoreException) { return storeFailure(error) }
        }
        return outcome(TwitchSessionEvent.ValidationFailed(failure.core()))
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
            try {
                if (!store.isStoredPairCurrent(value.grant)) return@synchronized stopped()
            } catch (error: TwitchCatalogStoreException) { return@synchronized storeFailure(error) }
            lease = null
            refreshed(value.grant, local, began)
        }
    }

    private fun refreshed(grant: TwitchCatalogStoredGrant, local: Long, began: Long,
        onValidation: (Long) -> Unit = {}, onRefresh: () -> Unit = {}): TwitchCatalogSessionResult {
        var validationDeadline = 0L
        var validationStarted = 0L
        val operationDeadline = twitchAdmissionDeadlineMs(began) ?: began
        fun inBudget(): Boolean = monotonicMs().let { it >= began && it < operationDeadline }
        fun requireBudget() {
            if (!inBudget()) throw TwitchCatalogAuthException(TwitchCatalogAuthFailure.EXPIRED)
        }
        try {
            requireBudget()
            onRefresh()
            val replacement = store.refresh(grant, {
                inBudget() && allowed(local, grant.revision) && inBudget()
            }) { old ->
                withTransport(local, grant, ::inBudget) { transport ->
                    requireBudget()
                    val started = monotonicMs()
                    val response = transport.refresh(old.refreshToken)
                    requireBudget()
                    val token = parseTwitchCatalogToken(response)
                    check(allowed(local, grant.revision))
                    // The shared core's acceptance rule (#1552): the token's
                    // stated expiry, and the budget or that expiry if sooner.
                    val acceptance = twitchRefreshAcceptance(began, started, token.expiresInMs)
                        ?: throw ArithmeticException("long overflow")
                    val acceptanceDeadline = acceptance.acceptanceDeadlineMs
                    val validating = monotonicMs()
                    onValidation(validating)
                    requireBudget()
                    if (monotonicMs() >= acceptanceDeadline) throw TwitchCatalogAuthException(TwitchCatalogAuthFailure.EXPIRED)
                    val validated = transport.validate(token.accessToken)
                    requireBudget()
                    val validation = parseTwitchCatalogValidation(validated, grant.userId)
                    check(allowed(local, grant.revision))
                    if (monotonicMs() >= acceptanceDeadline) throw TwitchCatalogAuthException(TwitchCatalogAuthFailure.EXPIRED)
                    val now = monotonicMs()
                    val wall = wallMs()
                    // The new pair carries only its own provider-stated bound,
                    // anchored at this acceptance; Tachiai adds none
                    // (2026-12-02). The shared core's rule (#1552).
                    val expiry = twitchCatalogValidatedExpiry(acceptance.tokenDeadlineMs, validating,
                        validation.expiresInMs, now, wall)
                        ?: throw TwitchCatalogAuthException(TwitchCatalogAuthFailure.EXPIRED)
                    val credentials = token.validatedCredentials(validation)
                    validationDeadline = expiry.freshUntilMs
                    validationStarted = validating
                    TwitchCatalogReplacement(credentials, validation,
                        listOfNotNull(expiry.providerDeadlineMs?.let { it - now }, credentials.expiresInMs,
                            validation.expiresInMs).minOrNull(),
                        expiry.providerExpiresAtWallMs, wall)
                }
            } ?: return if (!inBudget()) outcome(TwitchSessionEvent.Expired)
                else stopped()
            val connected = connected(replacement, local, validationDeadline, validationStarted,
                admission = { inBudget() })
            if (!inBudget()) return expired(replacement)
            return connected
        } catch (error: TwitchCatalogStoreException) {
            return storeFailure(error)
        } catch (error: java.util.concurrent.CancellationException) {
            lease = null
            throw error
        } catch (error: TwitchCatalogAuthException) {
            observeAbandonment(error)
            return if (local != localRevision.get() || !foreground || closed) stopped()
            else if (error is TwitchCatalogAbandonedGrantException && !allowed(local, grant.revision)) stopped()
            else outcome(TwitchSessionEvent.ReplacementFailed(error.failure.core()))
        } catch (_: Exception) {
            // A refresh request may have consumed its single-use credential.
            // Even a transient/lost response must never retry the old pair.
            return if (local != localRevision.get() || !foreground || closed) stopped()
            else outcome(TwitchSessionEvent.ReplacementFailed(TwitchAuthFailure.NETWORK))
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

private fun TwitchCatalogAuthFailure.core() = TwitchAuthFailure.valueOf(name)
