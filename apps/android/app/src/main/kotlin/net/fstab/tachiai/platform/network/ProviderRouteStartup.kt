package net.fstab.tachiai.platform.network

import java.util.IdentityHashMap
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import net.fstab.tachiai.core.AttemptOutcome
import net.fstab.tachiai.core.OwnerRead
import net.fstab.tachiai.core.RouteEffect
import net.fstab.tachiai.core.RouteEngineState
import net.fstab.tachiai.core.RouteEvent
import net.fstab.tachiai.core.RouteSettings
import net.fstab.tachiai.core.RouteStartupPhase
import net.fstab.tachiai.core.ScopeOutcome
import net.fstab.tachiai.core.StartupRejection
import net.fstab.tachiai.core.WalkMode
import net.fstab.tachiai.core.FailureRoute
import net.fstab.tachiai.core.ProviderStartupFailure as CoreStartupFailure
import net.fstab.tachiai.core.routeStartupStopReplaces
import net.fstab.tachiai.core.routeStartupTerminalPhase
import net.fstab.tachiai.core.startupRejectionRetryable
import net.fstab.tachiai.presentation.MAX_PROVIDER_ROUTES
import net.fstab.tachiai.presentation.PrototypeFailureRoute
import net.fstab.tachiai.presentation.SourceRouteChoice
import net.fstab.tachiai.presentation.toCore

internal enum class ProviderStartupFailure {
    TRANSPORT, CONFIGURATION_UNAVAILABLE, CHOICE_REQUIRED, AUTHENTICATION, ENTITLEMENT, DRM, TLS,
    REGION, HTTP, RATE_LIMITED, MALFORMED, UNKNOWN, CANCELLED, DEADLINE, REVOKED, CLEANUP_UNCONFIRMED,
}

// A startup that selected no route. It keeps its closed rejection and the
// user's route choice it last tried (or the first configured one) only for
// that feed's failure text and diagnostics.
internal class ProviderStartupStopped(val rejection: ProviderStartupRejection, val route: SourceRouteChoice?) :
    IllegalStateException("Provider startup stopped: ${rejection.reason.name}")

// The configured route a startup last tried, or its first configured route.
internal fun ProviderRoutePoolSnapshot.attemptedRoute(progress: ProviderStartupProgress): SourceRouteChoice? =
    (candidates.getOrNull(progress.ordinal - 1) ?: candidates.firstOrNull())?.choice

internal data class ProviderStartupRejection(val reason: ProviderStartupFailure,
    val transport: ProviderTransportEvidence? = null) {
    // Whether a walk may try the next route: the shared core's rule (R3).
    val retryable get() = startupRejectionRetryable(toCore())
}

// cancel only signals. Closing and joining resources belongs to the calling
// worker. The receipt must remain false after any unconfirmed close attempt.
internal interface ProviderStartupLease {
    fun cancel()
    fun closeAndConfirm(): Boolean
}

internal sealed interface ProviderStartupAttempt<out T> {
    class Admitted<T>(val value: T, val lease: ProviderStartupLease? = null) : ProviderStartupAttempt<T> {
        override fun toString() = "ProviderStartupAttempt.Admitted(redacted)"
    }
    data class Rejected(val failure: ProviderStartupRejection) : ProviderStartupAttempt<Nothing>
    data object RequiresMutation : ProviderStartupAttempt<Nothing>
}

internal sealed interface ProviderStartupResult<out T> {
    class Ready<T>(val owner: ProviderEffectiveRoute, val value: T) : ProviderStartupResult<T> {
        override fun toString() = "ProviderStartupResult.Ready(redacted)"
    }
    class HeldForMutation(val owner: ProviderEffectiveRoute) : ProviderStartupResult<Nothing> {
        override fun toString() = "ProviderStartupResult.HeldForMutation(redacted)"
    }
    data class Failed(val failure: ProviderStartupRejection) : ProviderStartupResult<Nothing>
}

internal enum class ProviderStartupPhase {
    IDLE, TRYING, CLEANING, SELECTED, HELD_FOR_MUTATION, FAILED, CANCELLED, EXPIRED, REVOKED, CLEANUP_UNCONFIRMED,
}
// Closed first cause of a scope's unconfirmed cleanup (#764), for diagnostics only.
internal enum class ProviderStartupUncertainty { LEASE_CLEANUP, LEASE_CANCEL, ATTEMPT, LATE_LEASE, QUARANTINED }
// `route` is the route last tried, as the shared core names it: the System
// network or the user's display name of a saved route.
internal data class ProviderStartupProgress(val phase: ProviderStartupPhase, val ordinal: Int, val count: Int,
    val route: FailureRoute? = null, val failure: ProviderStartupFailure? = null, val exhausted: Boolean = false) {
    val label: String? get() = route?.label()
}

internal class ProviderStartupAttemptContext internal constructor(
    val deadlineElapsedMs: Long,
    private val now: () -> Long,
    private val admitted: () -> Boolean,
    private val ownLease: (ProviderStartupLease) -> Unit,
) {
    val remainingMs get() = (deadlineElapsedMs - now()).coerceAtLeast(0)
    // Once an admitted/held owner outlives startup, its retained resources use
    // the scope's lifetime gate rather than the exhausted startup time budget.
    fun canContinue() = admitted()
    fun <T : ProviderStartupLease> own(lease: T): T = lease.also(ownLease)
    override fun toString() = "ProviderStartupAttemptContext(status only)"
}

// One per instance and runtime scope. This synchronous API runs on an existing
// provider worker; it serializes a first real read, not a backend/cache probe.
// Later consumers receive their own response on the sticky route. They never
// reuse another resource's response, nor automatically switch after admission.
//
// The walk, its classification, stops, selection and progress are the shared
// core's (#991 R2): the scope lives in a RouteOwnershipEngine and is driven
// through ScopeWalk -> TryRoute -> AttemptResult. With `settings`, the scope
// lives in the given (process) engine, opens from the engine's settings and
// sends each owner read as a full settings snapshot; a pool that is not the
// captured one revokes it. Without, it keeps a private engine and reports its
// captured pool, or a failed read, from isCurrent. Lease receipts,
// cancellation signalling, cleanup confirmation, the quarantine gate and the
// deadline alarm stay here; unconfirmed cleanup reaches the engine as
// ScopeCleanupUnconfirmed.
//
// `attached` is a playback route switch's walk (#271, R10): the engine opened
// that scope itself and asked for its first attempt. runReadOnly runs the walk
// through the same provider attempts; the selected attempt is reported by
// settle() once the provider helper has accepted it. After the engine drops a
// finished scope, cancellation and cleanup stops are recorded here.
internal class ProviderRouteStartup(
    private val pool: ProviderRoutePoolSnapshot,
    private val deadlineElapsedMs: Long,
    private val nowElapsedMs: () -> Long,
    private val isCurrent: () -> Boolean,
    private val onProgress: (ProviderStartupProgress) -> Unit = {},
    private val scheduleDeadline: (Long, () -> Unit) -> AutoCloseable = { delay, action ->
        val future = alarms.schedule(Runnable { action() }, delay.coerceAtLeast(0), TimeUnit.MILLISECONDS)
        AutoCloseable { future.cancel(false) }
    },
    private val canPublishLocally: () -> Boolean = { true },
    // #271: a playback route switch walks the configured order from the top,
    // skipping routes that already failed during this recovery pass.
    private val skipRouteIdentities: Set<String> = emptySet(),
    private val engine: RouteOwnershipEngine = RouteOwnershipEngine(),
    private val settings: (() -> OwnerRead)? = null,
    private val attached: RouteEffect.TryRoute? = null,
) : AutoCloseable {
    companion object {
        private val alarms = Executors.newSingleThreadScheduledExecutor { task ->
            Thread(task, "provider-startup-deadline").apply { isDaemon = true }
        }
        private val BOUND = setOf(RouteStartupPhase.SELECTED, RouteStartupPhase.HELD_FOR_MUTATION)
        private val TERMINAL = setOf(RouteStartupPhase.FAILED, RouteStartupPhase.CANCELLED, RouteStartupPhase.EXPIRED,
            RouteStartupPhase.REVOKED, RouteStartupPhase.CLEANUP_UNCONFIRMED)
    }
    private class Receipt(val lease: ProviderStartupLease) {
        var cancellationAttempted = false
        var cancellationDone: CompletableFuture<Unit>? = null
        var cancellationFailed = false
        var closeAttempted = false
        var confirmed = false
    }
    private val operation = Any()
    private val lock = engine.lock
    // The engine's id for this startup's scope.
    val scopeId: Long = attached?.scope ?: engine.newId()
    private val caller = RouteCaller.Scope(scopeId)
    // The private engine's settings: the captured instance. A matching owner
    // read re-asserts it; any other read fails.
    private val captured = OwnerRead.Snapshot(RouteSettings(listOf(pool.instanceRoutes())))
    private val leases = IdentityHashMap<ProviderStartupLease, Receipt>()
    private val cleanupFailureObservers = mutableListOf<() -> Unit>()
    private val closed = AtomicBoolean()
    // The engine scope's stop, as the rejection Android reported when it
    // came from an attempt (with its diagnostic transport details).
    private var stopped: ProviderStartupRejection? = null
    private var exhausted = false
    // Rejections Android reported, by the core's value, so a stop keeps
    // Android's diagnostic transport details.
    private val reported = HashMap<StartupRejection, ProviderStartupRejection>()
    // Whether the engine had this scope, and has since dropped it.
    private var seen = false
    private var detached = false
    // An attached walk's first attempt, until runReadOnly takes it, and its
    // selected attempt until settle() reports it.
    private var firstAttempt = attached
    private class Pending(val attempt: Long, val owner: ProviderEffectiveRoute, val admitted: Boolean)
    private var pending: Pending? = null
    @Volatile var selectedRoute: ProviderEffectiveRoute? = null
        private set
    @Volatile var admitted: Boolean = false
        private set
    @Volatile var progress = ProviderStartupProgress(ProviderStartupPhase.IDLE, 0, pool.candidates.size)
        private set
    val cleanupConfirmed get() = synchronized(lock) { leases.isEmpty() }
    private var uncertainty: ProviderStartupUncertainty? = null
    val cleanupUncertainty get() = synchronized(lock) { uncertainty }
    private val owner = object : RouteEffectOwner {
        override fun observe(state: RouteEngineState, effects: List<RouteEffect>) = mirror(state, emptyList(), null, null)
        override fun carry(effects: List<RouteEffect>) { this@ProviderRouteStartup.carry(effects) }
    }

    init {
        require(pool.candidates.size <= MAX_PROVIDER_ROUTES && deadlineElapsedMs >= 0)
        engine.registerScope(scopeId, owner)
        val open = RouteEvent.ScopeOpened(scopeId, pool.configuredInstance.id,
            pool.configuredInstance.service.toRouteService(), deadlineElapsedMs, skipRouteIdentities.toList())
        when {
            attached != null -> {
                // The run may have dropped its switch since asking.
                val present = engine.read { state -> state?.scopes?.any { it.scope == scopeId } == true }
                synchronized(lock) {
                    seen = true
                    if (!present) { detached = true; stopped = ProviderStartupRejection(ProviderStartupFailure.CANCELLED) }
                }
            }
            settings == null -> { step(RouteEvent.SettingsObserved(captured)); step(open) }
            else -> {
                // The scope captures its pool from the settings just read; a
                // failed read or another pool than the caller's revokes it.
                val effects = readStep { read -> listOfNotNull(
                    RouteEvent.SettingsObserved(read).takeIf { read is OwnerRead.Snapshot }, open,
                    RouteEvent.ScopeGate(scopeId, read).takeIf { read is OwnerRead.Failed }) }
                val matches = engine.read { state -> state?.scopes?.firstOrNull { it.scope == scopeId }?.pool?.proof == pool.proof }
                carry(effects + if (matches) emptyList() else step(RouteEvent.ScopeGate(scopeId, OwnerRead.Failed)))
            }
        }
    }

    private fun now() = nowElapsedMs()

    // Apply steps and mirror this scope under the lock. `bound` is the owner
    // an attempt's successful bind selects; `rejection` the attempt's
    // rejection as Android reported it.
    private fun step(event: RouteEvent, nowMs: Long = now(), bound: ProviderEffectiveRoute? = null,
        rejection: ProviderStartupRejection? = null): List<RouteEffect> =
        engine.apply(nowMs, event, caller) { state, effects -> mirror(state, effects, bound, rejection) }

    // A step carrying an owner read: the process's settings read, or this
    // scope's captured pool when isCurrent holds.
    private fun readStep(bound: ProviderEffectiveRoute? = null, rejection: ProviderStartupRejection? = null,
        events: (OwnerRead) -> List<RouteEvent>): List<RouteEffect> {
        val read = settings ?: return engine.apply(now(), events(ownerRead()), caller) { state, effects ->
            mirror(state, effects, bound, rejection)
        }
        return engine.applyRead(::now, read, events, caller) { state, effects -> mirror(state, effects, bound, rejection) }
    }

    private fun mirror(state: RouteEngineState, effects: List<RouteEffect>, bound: ProviderEffectiveRoute?,
        rejection: ProviderStartupRejection?) {
        rejection?.let { reported[it.toCore()] = it }
        val scope = state.scopes.firstOrNull { it.scope == scopeId }
        if (scope == null) { if (seen) detached = true; return }
        seen = true
        val stop = scope.stopped
        // The first stop sticks; only an unconfirmed cleanup replaces it.
        if (stop != null && stop != stopped?.toCore())
            stopped = reported[stop] ?: ProviderStartupRejection(ProviderStartupFailure.valueOf(stop.reason.name))
        // An attempt's own CLEANUP_UNCONFIRMED rejection has no native cause.
        if (stopped?.reason == ProviderStartupFailure.CLEANUP_UNCONFIRMED && uncertainty == null)
            uncertainty = ProviderStartupUncertainty.ATTEMPT
        exhausted = scope.exhausted
        admitted = scope.admitted
        // A bind publishes the selected or held candidate at once.
        val selected = scope.selected
        if (selected != null && effects.any { effect -> effect is RouteEffect.Progress && effect.progress.phase in BOUND })
            selectedRoute = bound ?: pool.resolve(pool.candidates[selected].proof)
    }

    // Carry out a step's effects in order: progress, cancellation signals and
    // the scope's result. The engine's wake-ups are this class's deadline alarm.
    private class Carried(val result: ScopeOutcome?, val attempt: RouteEffect.TryRoute?)
    private fun carry(effects: List<RouteEffect>): Carried {
        var result: ScopeOutcome? = null
        var attempt: RouteEffect.TryRoute? = null
        var stop: ProviderStartupFailure? = null
        for (effect in effects) when (effect) {
            is RouteEffect.Progress -> effect.progress.let {
                val failure = it.failure?.let { reason -> ProviderStartupFailure.valueOf(reason.name) }
                stop = failure?.takeIf { _ -> it.phase in TERMINAL }
                publish(ProviderStartupPhase.valueOf(it.phase.name), it.ordinal, it.route, failure)
            }
            is RouteEffect.CancelAttempts -> {
                if (stop == ProviderStartupFailure.CLEANUP_UNCONFIRMED) notifyCleanupFailure()
                signalCancellation()
            }
            is RouteEffect.ScopeResult -> result = effect.outcome
            is RouteEffect.TryRoute -> attempt = effect
            else -> Unit
        }
        return Carried(result, attempt)
    }

    private fun publish(phase: ProviderStartupPhase, ordinal: Int = progress.ordinal, route: FailureRoute? = progress.route,
        failure: ProviderStartupFailure? = null) {
        val snapshot = synchronized(lock) {
            val terminal = stopped?.reason
            ProviderStartupProgress(terminal?.let(::terminalPhase) ?: phase, ordinal, pool.candidates.size, route,
                terminal ?: failure, exhausted)
                .also { progress = it }
        }
        runCatching { onProgress(snapshot) }
    }

    // The shared core's phase for a stop (route_startup_terminal_phase).
    private fun terminalPhase(reason: ProviderStartupFailure) =
        ProviderStartupPhase.valueOf(routeStartupTerminalPhase(reason.toCore()).name)

    // A stop after the engine dropped this scope (an attached walk that
    // finished, or a closed scope): recorded here with the engine's rule
    // (route_startup_stop_replaces): the first stop sticks, except that an
    // unconfirmed cleanup replaces another once.
    private fun stopDetached(reason: ProviderStartupFailure): Boolean {
        val changed = synchronized(lock) {
            if (!detached) return false
            if (!routeStartupStopReplaces(stopped?.reason?.toCore(), reason.toCore())) false
            else { stopped = ProviderStartupRejection(reason); true }
        }
        if (changed) {
            publish(terminalPhase(reason), failure = reason)
            if (reason == ProviderStartupFailure.CLEANUP_UNCONFIRMED) notifyCleanupFailure()
            signalCancellation()
        }
        return true
    }

    private fun stopUnconfirmed(cause: ProviderStartupUncertainty) {
        synchronized(lock) { if (uncertainty == null) uncertainty = cause }
        if (!stopDetached(ProviderStartupFailure.CLEANUP_UNCONFIRMED)) carry(step(RouteEvent.ScopeCleanupUnconfirmed(scopeId)))
    }

    private fun notifyCleanupFailure() {
        synchronized(lock) { cleanupFailureObservers.toList() }.forEach { runCatching(it) }
    }

    fun observeCleanupFailure(observer: () -> Unit) {
        val uncertain = synchronized(lock) {
            cleanupFailureObservers += observer
            stopped?.reason == ProviderStartupFailure.CLEANUP_UNCONFIRMED
        }
        if (uncertain) runCatching(observer)
    }

    private fun signalCancellation() {
        val pending = synchronized(lock) {
            leases.values.filter { !it.cancellationAttempted && !it.closeAttempted }.onEach {
                it.cancellationAttempted = true; it.cancellationDone = CompletableFuture()
            }.toList()
        }
        pending.forEach { receipt ->
            try {
                if (runCatching { receipt.lease.cancel() }.isFailure) {
                    synchronized(lock) { receipt.cancellationFailed = true }
                    stopUnconfirmed(ProviderStartupUncertainty.LEASE_CANCEL)
                }
            } finally {
                checkNotNull(receipt.cancellationDone).complete(Unit)
            }
        }
    }

    fun cancel() {
        // An attached walk's unsettled selection ends with its walk.
        takePending()?.let { settleRejected(it, ProviderStartupFailure.CANCELLED) }
        if (!stopDetached(ProviderStartupFailure.CANCELLED)) carry(step(RouteEvent.ScopeCancelled(scopeId)))
    }
    fun revoke() {
        // A switch walk's provider helper refused its own selection after the
        // attempt: the walk stops, rather than restarting as for a changed list.
        takePending()?.let { settleRejected(it, ProviderStartupFailure.UNKNOWN) }
        if (!stopDetached(ProviderStartupFailure.REVOKED)) carry(step(RouteEvent.ScopeGate(scopeId, OwnerRead.Failed)))
    }
    private fun failure() = synchronized(lock) { stopped }
    private fun ownerRead(): OwnerRead = if (runCatching(isCurrent).getOrDefault(false)) captured else OwnerRead.Failed
    private fun memoryCurrent(): Boolean {
        if (failure() != null) return false
        // This predicate is a cheap process-memory quarantine gate. Protected
        // pool/profile reconciliation remains confined to current() on workers.
        if (!runCatching(canPublishLocally).getOrDefault(false)) {
            stopUnconfirmed(ProviderStartupUncertainty.QUARANTINED); return false
        }
        // The engine decides the deadline; this only avoids a step per check.
        if (selectedRoute == null && !synchronized(lock) { detached } && now() >= deadlineElapsedMs) carry(step(RouteEvent.Tick))
        return failure() == null
    }
    private fun current(): Boolean {
        if (!memoryCurrent()) return false
        if (!synchronized(lock) { detached }) carry(readStep { read -> listOf(RouteEvent.ScopeGate(scopeId, read)) })
        return memoryCurrent()
    }
    fun canContinue() = memoryCurrent()
    fun checkCurrent() = current()

    private fun own(lease: ProviderStartupLease) {
        synchronized(lock) { leases.getOrPut(lease) { Receipt(lease) } }
        if (failure() != null) signalCancellation()
        // Allocation/registration is worker-only, including a stale callback.
        // Such a callback must finish its late resource's cleanup rather than
        // stranding it after a prior retirement already received its receipt.
        if (closed.get()) synchronized(operation) { cleanup(synchronized(lock) { listOfNotNull(leases[lease]) }) }
    }

    private fun cleanup(values: List<Receipt>): Boolean {
        if (values.isNotEmpty()) publish(ProviderStartupPhase.CLEANING)
        var confirmed = true
        values.forEach { receipt ->
            if (!receipt.closeAttempted) {
                val cancellation = synchronized(lock) { receipt.closeAttempted = true; receipt.cancellationDone }
                // A worker waits for an already-issued signal before freeing
                // its native handle. A lifecycle cancel never waits for close.
                cancellation?.join()
                receipt.confirmed = runCatching { receipt.lease.closeAndConfirm() }.getOrDefault(false) &&
                    synchronized(lock) { !receipt.cancellationFailed }
            }
            if (!receipt.confirmed) confirmed = false
            else synchronized(lock) { leases.remove(receipt.lease) }
        }
        if (!confirmed) stopUnconfirmed(ProviderStartupUncertainty.LEASE_CLEANUP)
        return confirmed
    }

    private fun cleanupAll() = cleanup(synchronized(lock) { leases.values.toList() })
    // An attached walk's own stop is the engine's: a scope it dropped reports
    // its walk as cancelled here.
    private fun failed(): ProviderStartupResult.Failed = ProviderStartupResult.Failed(failure()
        ?: checkNotNull(ProviderStartupRejection(ProviderStartupFailure.CANCELLED).takeIf { attached != null }))

    // A hold without a provider read. Only a revoked mismatch and a hold that
    // stops after it is published close the scope's resources.
    private fun hold(mode: WalkMode, mismatch: Boolean): ProviderStartupResult<Nothing> {
        val result = carry(step(RouteEvent.ScopeWalk(scopeId, mode, OwnerRead.Cancelled))).result
        if (result !is ScopeOutcome.HeldForMutation) {
            if (mismatch) cleanupAll()
            return failed()
        }
        val owner = checkNotNull(selectedRoute)
        if (!current()) { cleanupAll(); return failed() }
        return ProviderStartupResult.HeldForMutation(owner)
    }

    // Known local auth/bootstrap mutation holds the configured first candidate
    // without claiming that any provider response admitted it.
    fun holdFirstForMutation(): ProviderStartupResult<Nothing> = synchronized(operation) {
        if (!current()) { cleanupAll(); return@synchronized failed() }
        hold(WalkMode.HoldFirst, mismatch = false)
    }

    // Recreated transaction scopes may hold an exact candidate from a matched
    // immutable handoff pool. This is not a validated HTTP-success claim.
    fun holdForMutation(expectedProof: String): ProviderStartupResult<Nothing> = synchronized(operation) {
        if (!current()) { cleanupAll(); return@synchronized failed() }
        hold(WalkMode.HoldExact(expectedProof), mismatch = selectedRoute?.let { it.proof != expectedProof } == true)
    }

    private fun takePending(): Pending? = synchronized(lock) { pending.also { pending = null } }

    private fun settleRejected(pending: Pending, reason: ProviderStartupFailure) {
        carry(step(RouteEvent.AttemptResult(scopeId, pending.attempt, AttemptOutcome.Rejected(
            StartupRejection(CoreStartupFailure.valueOf(reason.name), null)), OwnerRead.Cancelled)))
    }

    // An attached walk: report the selected attempt once the provider helper
    // accepted (Ready or HeldForMutation) or refused (Failed) it. The engine
    // re-checks the settings; when it accepts, this scope keeps the owner.
    // Returns whether it did; otherwise the scope is stopped and cleaned up.
    fun settle(result: ProviderStartupResult<*>): Boolean {
        val selection = takePending() ?: return selectedRoute != null && failure() == null
        if (result is ProviderStartupResult.Failed) {
            // The helper's own refusal, except that a revoked selection stops
            // the walk rather than restarting it as a changed list would.
            settleRejected(selection, result.failure.reason.takeUnless { it == ProviderStartupFailure.REVOKED }
                ?: ProviderStartupFailure.UNKNOWN)
            refuseSettled()
            return false
        }
        val outcome = if (selection.admitted) AttemptOutcome.Admitted else AttemptOutcome.RequiresMutation
        var accepted = false
        val instance = pool.configuredInstance.id
        val effects = engine.applyRead(::now, settings ?: ::ownerRead, { read ->
            listOf(RouteEvent.AttemptResult(scopeId, selection.attempt, outcome, read))
        }, caller) { state, routed ->
            mirror(state, routed, null, null)
            // The engine accepted when the switch now holds this candidate.
            accepted = state.runs.any { run ->
                (run.owners + run.switch?.chosen.orEmpty()).any { it.instanceId == instance && it.candidate.proof == selection.owner.proof }
            }
            if (accepted) { selectedRoute = selection.owner; admitted = selection.admitted }
        }
        carry(effects)
        if (accepted && failure() == null) {
            publish(if (selection.admitted) ProviderStartupPhase.SELECTED else ProviderStartupPhase.HELD_FOR_MUTATION,
                selection.owner.candidateProofs.indexOf(selection.owner.proof) + 1,
                PrototypeFailureRoute.of(selection.owner.choice)?.toCore())
            return true
        }
        refuseSettled()
        return false
    }

    private fun refuseSettled() {
        synchronized(lock) { selectedRoute = null; admitted = false }
        if (!stopDetached(ProviderStartupFailure.REVOKED)) carry(step(RouteEvent.ScopeCancelled(scopeId)))
        synchronized(operation) { cleanupAll() }
    }

    fun <T> runReadOnly(attempt: (ProviderEffectiveRoute, ProviderStartupAttemptContext) -> ProviderStartupAttempt<T>): ProviderStartupResult<T> =
        synchronized(operation) {
            if (!current()) { cleanupAll(); return@synchronized failed() }
            val alarm = if (selectedRoute == null) scheduleDeadline((deadlineElapsedMs - nowElapsedMs()).coerceAtLeast(0)) {
                // The alarm is the deadline, whichever clock it ran on.
                if (selectedRoute == null && !synchronized(lock) { detached })
                    carry(step(RouteEvent.Tick, maxOf(nowElapsedMs(), deadlineElapsedMs)))
            } else AutoCloseable {}
            try {
                memoryCurrent()
                val first = synchronized(lock) { firstAttempt.also { firstAttempt = null } }
                var tried = first ?: if (attached != null) null
                    else carry(readStep { read -> listOf(RouteEvent.ScopeWalk(scopeId, WalkMode.ReadOnly, read)) }).attempt
                while (tried != null) {
                    val attemptId = tried.attempt
                    // Every stop ends the walk through its pending attempt.
                    fun end(): ProviderStartupResult<T> {
                        carry(step(RouteEvent.AttemptResult(scopeId, attemptId, AttemptOutcome.Rejected(
                            StartupRejection(CoreStartupFailure.CANCELLED, null)), OwnerRead.Cancelled)))
                        cleanupAll()
                        return failed()
                    }
                    if (!current()) return@synchronized end()
                    val owner = pool.resolve(pool.candidates[tried.candidate.ordinal - 1].proof)
                    val before = synchronized(lock) { leases.values.toList() }
                    val attemptActive = AtomicBoolean(true)
                    val context = ProviderStartupAttemptContext(tried.deadlineMs ?: Long.MAX_VALUE,
                        nowElapsedMs, { attemptActive.get() && memoryCurrent() }, { lease ->
                            own(lease)
                            // Late allocation after a failed attempt's cleanup
                            // cannot be adopted by a newer winning candidate.
                            if (!attemptActive.get() && !closed.get()) stopUnconfirmed(ProviderStartupUncertainty.LATE_LEASE)
                        })
                    val result = try { attempt(owner, context) } catch (error: Throwable) {
                        val evidence = providerTransportEvidence(error)
                        ProviderStartupAttempt.Rejected(ProviderStartupRejection(ProviderStartupFailure.TRANSPORT, evidence))
                    }
                    if (result !is ProviderStartupAttempt.Admitted) attemptActive.set(false)
                    val created = synchronized(lock) { leases.values.filter { it !in before } }
                    val retain = (result as? ProviderStartupAttempt.Admitted)?.lease
                    val registered = retain == null || synchronized(lock) { leases.containsKey(retain) }
                    if (!registered) own(checkNotNull(retain))
                    val retainAllowed = registered && result is ProviderStartupAttempt.Admitted && current()
                    if (!cleanup(created.filterNot { retainAllowed && it.lease === retain })) return@synchronized end()
                    if (!retainAllowed && retain != null && !cleanup(synchronized(lock) { listOfNotNull(leases[retain]) }))
                        return@synchronized end()
                    // An unregistered winner fails closed without another owner read.
                    val rejection = if (!registered) { attemptActive.set(false); ProviderStartupRejection(ProviderStartupFailure.UNKNOWN) }
                        else (result as? ProviderStartupAttempt.Rejected)?.failure
                    if (attached != null && rejection == null) {
                        // The switch learns of its selection in settle().
                        if (!current()) return@synchronized end()
                        synchronized(lock) { pending = Pending(attemptId, owner, result is ProviderStartupAttempt.Admitted) }
                        return@synchronized if (result is ProviderStartupAttempt.Admitted) ProviderStartupResult.Ready(owner, result.value)
                            else ProviderStartupResult.HeldForMutation(owner)
                    }
                    val outcome = when {
                        rejection != null -> AttemptOutcome.Rejected(rejection.toCore())
                        result is ProviderStartupAttempt.Admitted -> AttemptOutcome.Admitted
                        else -> AttemptOutcome.RequiresMutation
                    }
                    val carried = if (registered && memoryCurrent()) carry(readStep(owner, rejection) { read ->
                        listOf(RouteEvent.AttemptResult(scopeId, attemptId, outcome, read))
                    }) else carry(step(RouteEvent.AttemptResult(scopeId, attemptId, outcome, OwnerRead.Cancelled),
                        bound = owner, rejection = rejection))
                    val selected = carried.result
                    if (selected is ScopeOutcome.Ready || selected is ScopeOutcome.HeldForMutation) {
                        if (!current()) { cleanupAll(); return@synchronized failed() }
                        return@synchronized if (result is ProviderStartupAttempt.Admitted) ProviderStartupResult.Ready(owner, result.value)
                            else ProviderStartupResult.HeldForMutation(owner)
                    }
                    tried = carried.attempt
                }
                cleanupAll()
                failed()
            } finally { alarm.close() }
        }

    // Worker only. Cancellation is separately available to lifecycle/main code.
    override fun close() {
        closed.set(true)
        cancel()
        synchronized(operation) { cleanupAll() }
        // The engine forgets the scope; its stop is already published.
        if (!synchronized(lock) { detached }) step(RouteEvent.ScopeClosed(scopeId))
        engine.unregisterScope(scopeId, owner)
    }
    override fun toString() = "ProviderRouteStartup(status only)"
}
