package net.fstab.tachiai.provider.abema.account

import net.fstab.tachiai.platform.diagnostics.diagnosticFields
import net.fstab.tachiai.core.AbemaApprovalProfileChoice
import net.fstab.tachiai.core.AbemaRenewalFact
import net.fstab.tachiai.core.AbemaRenewalMethod
import net.fstab.tachiai.core.abemaRenewalMethod
import net.fstab.tachiai.core.DiagnosticKey
import android.app.Service
import android.content.Context
import android.content.Intent
import android.net.Network
import android.os.*
import android.os.Process
import java.util.UUID
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.ConcurrentHashMap
import net.fstab.tachiai.core.abemaRenewalLeadReached as leadReached
import net.fstab.tachiai.presentation.validProviderInstanceId
import net.fstab.tachiai.provider.abema.AbemaCatalogRouteOwner
import net.fstab.tachiai.platform.network.AndroidNetworkEgress
import net.fstab.tachiai.platform.network.RouteNetworkEgress

// The renewal operation for a saved grant (#1989): the shared core's method,
// by whether the record keeps a TV sign-in's device session.
internal fun <O> abemaRenewalOperationFor(record: AbemaStoredAccount, device: () -> O, browser: () -> O): O =
    when (abemaRenewalMethod(record.deviceSession)) {
        AbemaRenewalMethod.DEVICE_SESSION -> device()
        AbemaRenewalMethod.BROWSER -> browser()
    }

// RAM-only capability captured once for an operation. Each resource gets a
// fresh scope, while all scopes retain this exact Network and original deadline.
internal class AbemaRenewalNetwork(val network: Network, val deadlineElapsedMs: Long) {
    private val deadlineNanos = Math.multiplyExact(deadlineElapsedMs, 1_000_000L)
    init { require(deadlineElapsedMs > 0) }

    fun egressFactory(create: (Network, Long) -> RouteNetworkEgress = { selected, deadline ->
        AndroidNetworkEgress(selected, deadline)
    }): () -> RouteNetworkEgress = { create(network, deadlineNanos) }

    override fun toString() = "AbemaRenewalNetwork(private capability hidden)"
}

internal object AbemaReadinessIpc {
    const val CHECK = 1
    const val RESULT = 2
    const val CANCEL = 3
    val LIMIT_MS = ABEMA_ACCOUNT_LIMITS.renewalMs
    class Request(val nonce: String, val instance: String, val ownerProof: String, val sequence: Long, val deadline: Long) {
        override fun toString() = "AbemaReadinessRequest(redacted)"
    }
    fun request(data: Bundle, sendingUid: Int, ownUid: Int, now: Long): Request? = runCatching {
        if (data.size() != 5) return null
        @Suppress("DEPRECATION") val fields = data.keySet().associateWith { data.get(it) }
        decode(fields, sendingUid, ownUid, now)
    }.getOrNull()
    fun decode(fields: Map<String, Any?>, sendingUid: Int, ownUid: Int, now: Long): Request? {
        if (sendingUid < 0 || ownUid < 0 || sendingUid != ownUid ||
            fields.keys != setOf("nonce", "instance", "proof", "sequence", "deadline")) return null
        val nonce = fields["nonce"] as? String ?: return null
        val instance = fields["instance"] as? String ?: return null
        val proof = fields["proof"] as? String ?: return null
        val sequence = fields["sequence"] as? Long ?: return null
        val deadline = fields["deadline"] as? Long ?: return null
        if (!nonce.matches(Regex("[a-f0-9]{32}")) || !validProviderInstanceId(instance) ||
            !proof.matches(Regex("[a-f0-9]{64}")) || sequence < 1 ||
            now < 0 || deadline <= now || deadline - now > LIMIT_MS) return null
        return Request(nonce, instance, proof, sequence, deadline)
    }
    fun decodeResponse(fields: Map<String, Any?>, nonce: String, sequence: Long): AbemaRenewalReadinessCoordinator.Decision? {
        if (fields["nonce"] != nonce || fields["sequence"] != sequence) return null
        val status = (fields["status"] as? String)?.let {
            AbemaRenewalReadinessCoordinator.Status.entries.singleOrNull { value -> value.name == it }
        } ?: return null
        if (fields.keys != if (status == AbemaRenewalReadinessCoordinator.Status.LAUNCH)
                setOf("nonce", "sequence", "status", "ticket") else setOf("nonce", "sequence", "status")) return null
        val ticket = if (status == AbemaRenewalReadinessCoordinator.Status.LAUNCH)
            (fields["ticket"] as? String)?.takeIf { it.matches(Regex("[a-f0-9]{32}")) } ?: return null else null
        return AbemaRenewalReadinessCoordinator.Decision(status, ticket)
    }
    fun cancelStaleLaunch(fields: Map<String, Any?>, nonce: String, sequence: Long,
        sendingUid: Int, ownUid: Int, cancel: (String) -> Unit): Boolean {
        if (sendingUid < 0 || ownUid < 0 || sendingUid != ownUid) return false
        val decision = decodeResponse(fields, nonce, sequence) ?: return false
        if (decision.status != AbemaRenewalReadinessCoordinator.Status.LAUNCH) return false
        cancel(checkNotNull(decision.ticket))
        return true
    }
    fun response(request: Request, decision: AbemaRenewalReadinessCoordinator.Decision) = Bundle().apply {
        putString("nonce", request.nonce); putLong("sequence", request.sequence)
        putString("status", decision.status.name)
        decision.ticket?.let { putString("ticket", it) }
    }
}

// One renewal scope per account (#635 step 2): the main process's own route
// owner capture contributes only its route pool, so callers that selected
// different candidates of one pool (for example Episodes' first candidate and
// Watch's effective one) join one renewal instead of superseding each other.
// Only a changed grant snapshot or route pool is a different scope.
internal class AbemaRenewalScope private constructor(private val routePool: String, private val snapshot: AbemaAccountSnapshot) {
    companion object {
        fun of(owner: AbemaCatalogRouteOwner, snapshot: AbemaAccountSnapshot) = AbemaRenewalScope(owner.routePoolProof(), snapshot)
    }
    override fun equals(other: Any?): Boolean {
        if (other !is AbemaRenewalScope || routePool != other.routePool || snapshot.revision != other.snapshot.revision) return false
        val a = snapshot.record ?: return false
        val b = other.snapshot.record ?: return false
        return a.grant.userId == b.grant.userId && a.grant.bearer == b.grant.bearer &&
            a.grant.expiresAtMs == b.grant.expiresAtMs && a.acceptedWallMs == b.acceptedWallMs && a.generation == b.generation
    }
    override fun hashCode() = routePool.hashCode() * 31 + snapshot.revision.hashCode()
    override fun toString() = "AbemaRenewalScope(redacted)"
}

// The renewal's route as readiness compares it (#1483): its conflict identity,
// for which the main process holds one route engine, else its configuration.
// The system route has none. Both are non-secret digests kept in RAM only.
internal fun abemaRenewalRoute(owner: AbemaCatalogRouteOwner): String? = owner.profile?.let { profile ->
    net.fstab.tachiai.platform.network.routeConflictKey(profile)?.let { "conflict:$it" }
        ?: "configuration:${net.fstab.tachiai.platform.network.routeConfigurationKey(profile)}"
}

internal object AndroidAbemaRenewalReadiness {
    class Work(val binding: AbemaAccountConnectionBinding, val owner: AbemaCatalogRouteOwner,
        val expected: AbemaAccountSnapshot, val beganWall: Long, val deadline: Long,
        val network: AbemaRenewalNetwork? = null,
        // Captured once (#1483): its slot keys the readiness work and runs the browser.
        val profile: AbemaApprovalProfileChoice = ABEMA_SHARED_APPROVAL_PROFILE) {
        init { require(network == null || network.deadlineElapsedMs == deadline) }
        override fun toString() = "AbemaRenewalWork(redacted)"
    }
    private val coordinator = AbemaRenewalReadinessCoordinator<Work>(SystemClock::elapsedRealtime,
        { UUID.randomUUID().toString().replace("-", "") }, keyOf = { AbemaApprovalSlots.key(it.profile.slot.toInt()) },
        routeOf = { abemaRenewalRoute(it.owner) })
    private val main = Handler(Looper.getMainLooper())
    // Application-owned operations survive individual readiness Service/Activity
    // observers. Unconfirmed cleanup keeps the actual operation and reservation.
    private val operations = ConcurrentHashMap<String, AbemaRenewalOwnedOperation>()
    private val ownedAdmission = AbemaRenewalOwnedAdmission(coordinator, operations,
        validate = ::workCurrent, dispatch = { action -> main.post(action) },
        elapsed = SystemClock::elapsedRealtime,
        schedulePending = { deadline, action -> main.postDelayed(action, maxOf(0L, deadline - SystemClock.elapsedRealtime())) },
        // A same-account renewal keeps surviving leases: owners adopt the store's
        // direct successor, whose profile/email the operation already verified.
        authoritative = { work, outcome, ownerCancelled ->
            // Every renewal trigger (job or foreground readiness) ends here. Closed constants only.
            logAbemaRenewal(abemaRenewalLine("OPERATION_RESULT", diagnosticFields(DiagnosticKey.RESULT to outcome.result,
                DiagnosticKey.CLEANUP_CONFIRMED to outcome.cleanupConfirmed) + outcome.diagnostic.diagnosticFields()))
            outcome.producerDiagnostic?.let { logAbemaRenewal(abemaRenewalLine("OPERATION_PRODUCER", it.diagnosticFields())) }
            AbemaRenewalForcedAdmission.close()
            retries.completed(work, outcome, ownerCancelled)
            if (outcome.result == AbemaAutomaticRenewalResult.SUCCESS && outcome.cleanupConfirmed)
                work.binding.accepted()
        })
    // Foreground-route callers only (#635 steps 1 and 5): readiness and the
    // pre-expiry timer. The renewal job keeps its ledger policy and Network.
    private val retries: AbemaRenewalRetryLoop<Work, AbemaRenewalOwnedOperation> = AbemaRenewalRetryLoop(coordinator, ownedAdmission,
        instanceOf = { it.owner.instance.id }, scopeOf = { AbemaRenewalScope.of(it.owner, it.expected) },
        elapsed = SystemClock::elapsedRealtime, log = ::logAbemaRenewal)

    fun check(service: Service, target: AbemaReadinessTarget, deadline: Long,
        network: Network? = null): AbemaRenewalReadinessCoordinator.Decision {
        val reservation = reserve(service, target, deadline, network)
        val status = when (reservation) {
            is AbemaRenewalReservation.Owned -> {
                reservation.lease.activate()
                AbemaRenewalReadinessCoordinator.Status.WAIT
            }
            is AbemaRenewalReservation.Observed -> reservation.status
            is AbemaRenewalReservation.NoWork -> reservation.status
            AbemaRenewalReservation.Deferred -> AbemaRenewalReadinessCoordinator.Status.WAIT
        }
        return AbemaRenewalReadinessCoordinator.Decision(status)
    }

    // The owner must store the returned lease before explicitly activating it.
    // Observers never receive a ticket, operation, transport or cancellation right.
    // leadMs > 0 (the renewal job and pre-expiry timer) admits renewal that
    // close to natural expiry.
    // Foreground readiness keeps treating an unexpired grant as READY, even
    // while an early renewal runs: leases on it follow the renewal's result.
    fun reserve(context: Context, target: AbemaReadinessTarget, deadline: Long,
        network: Network? = null, admitted: () -> Boolean = { true },
        notify: (AbemaRenewalOperationOutcome) -> Unit = {},
        leadMs: Long = 0L,
    ): AbemaRenewalReservation {
        val instance = target.instanceId
        fun permitted() = runCatching(admitted).getOrDefault(false)
        // A caller's own refusal or READY ends only work on its exact candidate;
        // a caller of another candidate in the same pool joined that work instead.
        val ownWork: (Work) -> Boolean = { it.owner.proof() == target.ownerProof }
        // Claimed work on any candidate of the caller's pool is this account's renewal.
        val poolWork: (Work) -> Boolean = { it.owner.inRoutePool(target.ownerProof) }
        return try {
            ownedAdmission.retireExpiredPending()
            if (!permitted()) return AbemaRenewalReservation.Deferred
            fun unexpired(binding: AbemaAccountConnectionBinding, owner: AbemaCatalogRouteOwner,
                snapshot: AbemaAccountSnapshot, wall: Long): Boolean = runCatching {
                val record = snapshot.record
                owner.instance.id == instance && owner.proof() == target.ownerProof && binding.sameOwner(owner) &&
                    binding.store.usable(snapshot.revision) && record != null &&
                    wall >= record.acceptedWallMs && wall < record.grant.expiresAtMs &&
                    decodedAbemaGrant(record.grant.bearer, record.grant.userId, record.acceptedWallMs).expiresAtMs ==
                        record.grant.expiresAtMs
            }.getOrDefault(false)
            // Captured once, when the core first asks for the route owner.
            class Captured(val binding: AbemaAccountConnectionBinding, val owner: AbemaCatalogRouteOwner,
                val snapshot: AbemaAccountSnapshot, val wall: Long, val network: AbemaRenewalNetwork?) {
                val record get() = checkNotNull(snapshot.record)
            }
            var captured: Captured? = null
            // The shared core decides the request's facts in Android's order
            // (#1553); each is read here only once the earlier ones passed.
            val admission = coordinator.admit(instance, AbemaAccountWorkers.poisoned(instance).get(),
                foreground = leadMs == 0L, claimed = poolWork, target = ownWork) { fact ->
                val read = captured
                when (fact) {
                    AbemaRenewalFact.OWNER_CURRENT -> {
                        val capturedNetwork = network?.let { AbemaRenewalNetwork(it, deadline) }
                        val binding = androidAbemaAccountConnectionBinding(context, instance, target.ownerProof,
                            renewalEgressFactory = capturedNetwork?.egressFactory())
                        val owner = binding.owner()
                        val snapshot = binding.store.readSnapshot()
                        captured = Captured(binding, owner, snapshot, System.currentTimeMillis(), capturedNetwork)
                        if (!permitted()) null
                        else owner.instance.id == instance && owner.proof() == target.ownerProof && binding.sameOwner(owner)
                    }
                    AbemaRenewalFact.RECORD_CURRENT -> checkNotNull(read).let { it.binding.store.usable(it.snapshot.revision) }
                    AbemaRenewalFact.RECORD_PRESENT -> if (!permitted()) null else checkNotNull(read).snapshot.record != null
                    AbemaRenewalFact.RECORD_CONSISTENT -> checkNotNull(read).let {
                        it.wall >= it.record.acceptedWallMs && decodedAbemaGrant(it.record.grant.bearer, it.record.grant.userId,
                            it.record.acceptedWallMs).expiresAtMs == it.record.grant.expiresAtMs
                    }
                    // Only the job and timer (leadMs > 0) can use the debug trigger's admission (#689).
                    AbemaRenewalFact.LEAD_REACHED -> checkNotNull(read).let {
                        leadReached(it.record.grant.expiresAtMs, it.wall, leadMs) ||
                            leadMs > 0L && AbemaRenewalForcedAdmission.admits(it.record)
                    }
                    AbemaRenewalFact.SNAPSHOT_MATCHES -> checkNotNull(read).let {
                        abemaRenewalSnapshotMatches(it.snapshot, it.snapshot, it.wall)
                    }
                }
            }
            val read = captured
            when (admission) {
                AbemaRenewalReadinessCoordinator.Admission.Deferred -> return AbemaRenewalReservation.Deferred
                AbemaRenewalReadinessCoordinator.Admission.Ready ->
                    return AbemaRenewalReservation.NoWork(AbemaRenewalReadinessCoordinator.Status.READY)
                is AbemaRenewalReadinessCoordinator.Admission.NoWork -> return AbemaRenewalReservation.NoWork(admission.status)
                // Foreground readiness keeps treating an unexpired grant as
                // READY while claimed work runs; before the owner is captured,
                // a fresh probe reads it.
                is AbemaRenewalReadinessCoordinator.Admission.Observed -> return if (admission.usableServes && (read?.let {
                        unexpired(it.binding, it.owner, it.snapshot, it.wall)
                    } ?: runCatching {
                        val probe = androidAbemaAccountConnectionBinding(context, instance, target.ownerProof)
                        unexpired(probe, probe.owner(), probe.store.readSnapshot(), System.currentTimeMillis())
                    }.getOrDefault(false))) AbemaRenewalReservation.NoWork(AbemaRenewalReadinessCoordinator.Status.READY)
                    else AbemaRenewalReservation.Observed(admission.status)
                AbemaRenewalReadinessCoordinator.Admission.Proceed -> {}
            }
            val (binding, owner, snapshot) = checkNotNull(read).let { Triple(it.binding, it.owner, it.snapshot) }
            // WAIT observes existing work; it never replaces that work's
            // capability/deadline or grants control to this observer. The
            // caller's proof only admits it: binding.owner() above refused a
            // proof that matches no current candidate. The scope is this
            // main-process capture's route pool and grant snapshot. A
            // retryable foreground result relaunches this scope only after
            // this fresh owner capture and its confirmed cleanup.
            retries.reserve(instance, AbemaRenewalScope.of(owner, snapshot),
                Work(binding, owner, snapshot, read.wall, deadline, read.network,
                    runCatching { binding.approvalProfile(interactive = false) }.getOrDefault(ABEMA_SHARED_APPROVAL_PROFILE)),
                deadline, admitted,
                construct = { ticket, work, completed -> createOperation(context.applicationContext, ticket, work, completed) },
                notify = notify, retry = network == null)
        } catch (error: AbemaAccountException) {
            if (!permitted()) return AbemaRenewalReservation.Deferred
            AbemaRenewalReservation.NoWork(coordinator.fail(instance, error.category,
                AbemaAccountWorkers.poisoned(instance).get(), ownWork))
        } catch (_: Throwable) {
            if (!permitted()) AbemaRenewalReservation.Deferred
            else AbemaRenewalReservation.NoWork(coordinator.fail(instance, null, false, ownWork))
        }
    }
    private fun workCurrent(ticket: String, work: Work): Boolean =
        runCatching { work.binding.sameOwner(work.owner) && work.binding.store.usable(work.expected.revision) &&
            System.currentTimeMillis() >= work.beganWall && abemaRenewalSnapshotMatches(work.expected,
                work.binding.store.readSnapshot(), System.currentTimeMillis()) && coordinator.current(ticket) }.getOrDefault(false)
    fun cancelUnclaimed(ticket: String) = coordinator.cancelUnclaimed(ticket)
    // The debug-only renew-now trigger (#689) refuses while this is true.
    fun busy() = coordinator.busy()

    // In-process, closed observation only: no readiness request or grant leaves
    // this process, and a different owner/predecessor cannot satisfy the probe.
    fun completion(instance: String, ownerProof: String, expected: AbemaAccountSnapshot): AbemaRenewalReadinessCoordinator.Completion {
        return evidence(instance, ownerProof, expected).completion
    }
    fun evidence(instance: String, ownerProof: String, expected: AbemaAccountSnapshot): AbemaRenewalReadinessCoordinator.Evidence =
        coordinator.evidence(instance) {
            it.owner.inRoutePool(ownerProof) && AbemaRenewalScope.of(it.owner, it.expected) == AbemaRenewalScope.of(it.owner, expected)
        }

    // The renewal job joins only work in flight for its own account scope
    // (#635 step 4): this exact route pool and the job's grant generation. The
    // probe reads RAM evidence only; no Network, ticket or control is shared.
    fun join(context: Context, target: AbemaReadinessTarget,
        generation: AbemaRenewalGeneration): (() -> AbemaRenewalReadinessCoordinator.Evidence)? = runCatching {
        val binding = androidAbemaAccountConnectionBinding(context, target.instanceId, target.ownerProof)
        val owner = binding.owner()
        val snapshot = binding.store.readSnapshot()
        val record = snapshot.record ?: return null
        if (!binding.sameOwner(owner) || AbemaRenewalGeneration(record.generation, record.acceptedWallMs,
                record.grant.expiresAtMs) != generation) return null
        val scope = AbemaRenewalScope.of(owner, snapshot)
        val probe = { coordinator.evidence(target.instanceId) { AbemaRenewalScope.of(it.owner, it.expected) == scope } }
        probe
    }.getOrNull()

    private fun createOperation(context: Context, ticket: String, work: Work,
        completed: (AbemaRenewalOperationOutcome) -> Unit): AbemaRenewalOwnedOperation =
        abemaRenewalOperationFor(checkNotNull(work.expected.record), device = { createDeviceOperation(context, ticket, work, completed) },
            browser = { createBrowserOperation(context, ticket, work, completed) })

    // One renewal request in this process (#1989), with no browser process.
    // The hold still keeps this process, its route and deadlines out of the
    // cached state until the operation completes (#682).
    private fun createDeviceOperation(context: Context, ticket: String, work: Work,
        completed: (AbemaRenewalOperationOutcome) -> Unit): AbemaDeviceRenewalOperation {
        val release = AndroidAbemaRenewalHold.acquire(context, work.deadline)
        val done: (AbemaRenewalOperationOutcome) -> Unit = { outcome -> try { completed(outcome) } finally { release() } }
        return try {
            AbemaDeviceRenewalOperation(work.binding, work.owner, work.expected, work.deadline,
                AbemaAccountWorkers.worker, AbemaAccountWorkers.cancellation,
                { action -> check(main.post(action)) }, { delay, action -> check(main.postDelayed(action, delay)) },
                SystemClock::elapsedRealtime, System::currentTimeMillis, { coordinator.current(ticket) },
                beforeRenewal = { id, deadline, gate ->
                    net.fstab.tachiai.platform.network.ProviderStartupScopeCleanup.awaitReady(id, deadline, gate)
                }, completed = done, completionUnavailable = done)
        } catch (error: Throwable) { release(); throw error }
    }

    private fun createBrowserOperation(context: Context, ticket: String, work: Work,
        completed: (AbemaRenewalOperationOutcome) -> Unit): AbemaAccountRenewalOperation {
        // Keeps this process and the browser process out of the cached state
        // until the operation completes (#682).
        val release = AndroidAbemaRenewalHold.acquire(context, work.deadline)
        val done: (AbemaRenewalOperationOutcome) -> Unit = { outcome -> try { completed(outcome) } finally { release() } }
        return try {
            AbemaAccountRenewalOperation(work.binding, work.owner, work.expected, work.deadline,
                AndroidAbemaRenewalBrowser(context, work.network?.network), AndroidAbemaEmailGrantHandoff.inbox,
                AbemaAccountWorkers.worker, AbemaAccountWorkers.cancellation,
                { action -> check(main.post(action)) }, { delay, action -> check(main.postDelayed(action, delay)) },
                SystemClock::elapsedRealtime, System::currentTimeMillis, { coordinator.current(ticket) },
                beforeApproval = { id, deadline, gate ->
                    net.fstab.tachiai.platform.network.ProviderStartupScopeCleanup.awaitReady(id, deadline, gate)
                }, completed = done,
                completionUnavailable = done, approvalProfile = work.profile)
        } catch (error: Throwable) { release(); throw error }
    }
}

// Same-UID observers initiate/join application-owned renewal. No grant fields
// enter readiness IPC and no Activity is launched automatically.
class AbemaAccountReadinessService : Service() {
    companion object {
        private val workers = ThreadPoolExecutor(2, 2, 0L, TimeUnit.MILLISECONDS,
            ArrayBlockingQueue<Runnable>(32), { task -> Thread(task, "abema-readiness").apply { isDaemon = true } })
    }
    private val main = Handler(Looper.getMainLooper())
    @Volatile private var destroyed = false
    private val delivery = AbemaReadinessTicketDelivery(AndroidAbemaRenewalReadiness::cancelUnclaimed)
    private val messenger = Messenger(object : Handler(Looper.getMainLooper()) {
        override fun handleMessage(message: Message) {
            if (message.sendingUid != Process.myUid()) return
            if (message.what == AbemaReadinessIpc.CANCEL) {
                val data = message.data
                if (data.keySet() != setOf("ticket")) return
                @Suppress("DEPRECATION") val ticket = data.get("ticket") as? String ?: return
                if (ticket.matches(Regex("[a-f0-9]{32}"))) AndroidAbemaRenewalReadiness.cancelUnclaimed(ticket)
                return
            }
            if (destroyed || message.what != AbemaReadinessIpc.CHECK) return
            val request = AbemaReadinessIpc.request(message.data, message.sendingUid, Process.myUid(), SystemClock.elapsedRealtime()) ?: return
            val reply = message.replyTo ?: return
            try { workers.execute {
                val decision = if (destroyed || SystemClock.elapsedRealtime() >= request.deadline)
                    AbemaRenewalReadinessCoordinator.Decision(AbemaRenewalReadinessCoordinator.Status.FAILURE)
                else AndroidAbemaRenewalReadiness.check(this@AbemaAccountReadinessService,
                    AbemaReadinessTarget(request.instance, request.ownerProof), request.deadline)
                if (!delivery.created(decision)) return@execute
                main.post {
                    if (destroyed || SystemClock.elapsedRealtime() >= request.deadline) {
                        delivery.drop(decision); return@post
                    }
                    try { reply.send(Message.obtain().apply {
                        what = AbemaReadinessIpc.RESULT; data = AbemaReadinessIpc.response(request, decision)
                    }); delivery.delivered(decision) } catch (_: Throwable) { delivery.drop(decision) }
                }
            } } catch (_: Throwable) { }
        }
    })
    override fun onBind(intent: Intent?) = messenger.binder
    override fun onDestroy() { destroyed = true; delivery.close(); main.removeCallbacksAndMessages(null); super.onDestroy() }
}
