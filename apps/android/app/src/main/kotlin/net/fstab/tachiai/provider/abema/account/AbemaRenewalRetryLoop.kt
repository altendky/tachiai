package net.fstab.tachiai.provider.abema.account

import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.AbemaRenewalRetryConfig
import net.fstab.tachiai.core.AbemaRenewalRetryEvent
import net.fstab.tachiai.core.AbemaRenewalRetryOutcome
import net.fstab.tachiai.core.AbemaRenewalRetryState
import net.fstab.tachiai.core.abemaRenewalRetryApply
import net.fstab.tachiai.core.abemaRenewalRetryReason as coreRetryReason

// Waits before each automatic retry of a foreground readiness renewal (#635).
internal val ABEMA_RENEWAL_RETRY_BACKOFF_MS = ABEMA_RENEWAL_POLICY.retry.backoffMs
// A retry starts only if at least this much of the caller's deadline remains.
internal val ABEMA_RENEWAL_RETRY_MINIMUM_ATTEMPT_MS = ABEMA_RENEWAL_POLICY.retry.minimumAttemptMs

// Main-process RAM only (#635 step 1). When a foreground readiness renewal it
// launched or joined ends with a retryable result, polling callers keep seeing
// WAIT while the same scope (route pool and grant snapshot, #635 step 2)
// relaunches after a short backoff. Every relaunch still passes the caller's
// fresh owner capture, the coordinator's one-renewal-per-device slot and the
// caller's original deadline; nothing extends a limit. Renewal jobs pass retry = false
// and keep their own ledger policy and Network. The retry rules are the shared
// core's (#991); this keeps each instance's loop and its scope.
internal class AbemaRenewalRetryLoop<W, O : AbemaRenewalOwnedOperation>(
    private val coordinator: AbemaRenewalReadinessCoordinator<W>,
    private val admission: AbemaRenewalOwnedAdmission<W, O>,
    private val instanceOf: (W) -> String,
    private val scopeOf: (W) -> Any,
    private val elapsed: () -> Long,
    // Closed constants only.
    private val log: (String) -> Unit = {},
    private val backoffMs: List<Long> = ABEMA_RENEWAL_RETRY_BACKOFF_MS,
    private val minimumAttemptMs: Long = ABEMA_RENEWAL_RETRY_MINIMUM_ATTEMPT_MS,
    // A failure older than this is forgotten rather than retried.
    private val windowMs: Long = ABEMA_RENEWAL_POLICY.retry.windowMs,
) {
    enum class Reason { TEMPORARY_FAILURE, CANCELLED }
    private class Loop(val scope: Any, var state: AbemaRenewalRetryState)
    private sealed interface Verdict {
        data object Ordinary : Verdict
        data object Wait : Verdict
        data object Stop : Verdict
        class Relaunch(val attempt: Int, val reason: Reason) : Verdict
    }
    private val loops = HashMap<String, Loop>()
    private val config = AbemaRenewalRetryConfig(backoffMs, minimumAttemptMs, windowMs)

    // Applies one event to an instance's loop (null: none for this scope),
    // keeping or forgetting it as the core decides.
    private fun apply(instance: String, scope: Any, loop: Loop?, event: AbemaRenewalRetryEvent): AbemaRenewalRetryOutcome {
        val applied = abemaRenewalRetryApply(config, loop?.state, listOf(event))
        val state = applied.state
        if (state == null) loops.remove(instance)
        else if (loop != null) loop.state = state
        else loops[instance] = Loop(scope, state)
        return applied.outcomes.single()
    }

    fun reserve(instance: String, scope: Any, value: W, deadline: Long, admitted: () -> Boolean,
        construct: (String, W, (AbemaRenewalOperationOutcome) -> Unit) -> O,
        notify: (AbemaRenewalOperationOutcome) -> Unit = {}, retry: Boolean,
    ): AbemaRenewalReservation {
        if (!retry) return admission.reserve(instance, scope, value, deadline, admitted, construct, notify)
        // Only a remembered temporary failure with a confirmed cleanup receipt,
        // or one the coordinator has already forgotten, can continue a loop.
        val remembered = coordinator.evidence(instance) { runCatching { scopeOf(it) == scope }.getOrDefault(false) }.completion
        val verdict = if (remembered == AbemaRenewalReadinessCoordinator.Completion.ABSENT ||
            remembered == AbemaRenewalReadinessCoordinator.Completion.TEMPORARY_FAILURE) decide(instance, scope, deadline)
            else Verdict.Ordinary
        val relaunch = when (verdict) {
            Verdict.Wait -> return AbemaRenewalReservation.Observed(AbemaRenewalReadinessCoordinator.Status.WAIT)
            Verdict.Stop -> return AbemaRenewalReservation.NoWork(AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE)
            Verdict.Ordinary -> null
            is Verdict.Relaunch -> verdict
        }
        val reservation = admission.reserve(instance, scope, value, deadline, admitted, construct, notify,
            relaunch = relaunch != null)
        if (reservation is AbemaRenewalReservation.Owned) {
            if (relaunch == null) forget(instance)
            else {
                launched(instance, scope)
                log(abemaRenewalLine("RETRY", DiagnosticKey.ATTEMPT to relaunch.attempt, DiagnosticKey.REASON to relaunch.reason))
            }
        }
        return reservation
    }

    // The owned admission's authoritative receipt, delivered before the
    // coordinator publishes the terminal status that polling callers read.
    @Synchronized fun completed(work: W, outcome: AbemaRenewalOperationOutcome, ownerCancelled: Boolean) {
        val instance = runCatching { instanceOf(work) }.getOrNull() ?: return
        val scope = runCatching { scopeOf(work) }.getOrNull()
        if (scope == null) { loops.remove(instance); return }
        val now = runCatching(elapsed).getOrNull()
        val success = outcome.result == AbemaAutomaticRenewalResult.SUCCESS
        val reason = if (now == null || now < 0 || success) null else abemaRenewalRetryReason(outcome, ownerCancelled)?.core()
        apply(instance, scope, loops[instance]?.takeIf { it.scope == scope },
            AbemaRenewalRetryEvent.Completed(now, success, reason))
    }

    // Exhausted: the coordinator's remembered result answers ordinarily,
    // keeping its brief replay and a later deliberate Retry.
    @Synchronized private fun decide(instance: String, scope: Any, deadline: Long): Verdict {
        val loop = loops[instance]?.takeIf { it.scope == scope } ?: return Verdict.Ordinary
        // Only a remembered failure reads the clock.
        val now = if (loop.state.failedMs == null || loop.state.reason == null) null else runCatching(elapsed).getOrNull()
        return when (val outcome = apply(instance, scope, loop, AbemaRenewalRetryEvent.Decide(now, deadline))) {
            AbemaRenewalRetryOutcome.Wait -> Verdict.Wait
            AbemaRenewalRetryOutcome.Stop -> Verdict.Stop
            is AbemaRenewalRetryOutcome.Relaunch -> Verdict.Relaunch(outcome.attempt, outcome.reason.android())
            AbemaRenewalRetryOutcome.Ordinary, AbemaRenewalRetryOutcome.Done -> Verdict.Ordinary
        }
    }

    @Synchronized private fun launched(instance: String, scope: Any) {
        val loop = loops[instance]?.takeIf { it.scope == scope } ?: return
        apply(instance, scope, loop, AbemaRenewalRetryEvent.Launched)
    }

    // An ordinary launch starts a fresh loop of retries for its own result.
    @Synchronized private fun forget(instance: String) { loops.remove(instance) }

    override fun toString() = "AbemaRenewalRetryLoop(redacted)"
}

// Retried: a temporary failure, including an operation or browser OWNER_CHANGED,
// and a cancellation this caller did not request. Never retried: unconfirmed
// cleanup, a refused clock, or the approval browser refusing admission (for
// example while a manual approval holds it). Other results are final here.
internal fun abemaRenewalRetryReason(outcome: AbemaRenewalOperationOutcome,
    ownerCancelled: Boolean): AbemaRenewalRetryLoop.Reason? {
    val diagnostics = listOfNotNull(outcome.diagnostic, outcome.producerDiagnostic)
    return coreRetryReason(outcome.core(), ownerCancelled,
        diagnostics.any { it.reason == AbemaRenewalDiagnostic.Reason.CLOCK_REFUSED },
        diagnostics.any { it.phase == AbemaRenewalDiagnostic.Phase.ADMISSION && it.reason == AbemaRenewalDiagnostic.Reason.REFUSED },
    )?.android()
}
