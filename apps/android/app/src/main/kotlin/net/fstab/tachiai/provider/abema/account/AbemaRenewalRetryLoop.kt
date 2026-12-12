package net.fstab.tachiai.provider.abema.account

import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.AbemaRenewalRetryConfig
import net.fstab.tachiai.core.AbemaRenewalRetryOutcome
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
// and keep their own ledger policy and Network. The retry rules and each
// instance's retries are the shared core's (#991, #1553): the coordinator
// keeps them under its lock, beside the memo they consult.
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
    private val config = AbemaRenewalRetryConfig(backoffMs, minimumAttemptMs, windowMs)

    fun reserve(instance: String, scope: Any, value: W, deadline: Long, admitted: () -> Boolean,
        construct: (String, W, (AbemaRenewalOperationOutcome) -> Unit) -> O,
        notify: (AbemaRenewalOperationOutcome) -> Unit = {}, retry: Boolean,
    ): AbemaRenewalReservation {
        if (!retry) return admission.reserve(instance, scope, value, deadline, admitted, construct, notify)
        // Only a remembered temporary failure with a confirmed cleanup receipt,
        // or one the coordinator has already forgotten, can continue a loop.
        // Exhausted, the coordinator's remembered result answers ordinarily,
        // keeping its brief replay and a later deliberate Retry.
        val relaunch = when (val outcome = coordinator.retryDecide(config, instance, scope, deadline,
            runCatching(elapsed).getOrNull())) {
            AbemaRenewalRetryOutcome.Wait -> return AbemaRenewalReservation.Observed(AbemaRenewalReadinessCoordinator.Status.WAIT)
            AbemaRenewalRetryOutcome.Stop -> return AbemaRenewalReservation.NoWork(AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE)
            is AbemaRenewalRetryOutcome.Relaunch -> outcome
            AbemaRenewalRetryOutcome.Ordinary, AbemaRenewalRetryOutcome.Done -> null
        }
        val reservation = admission.reserve(instance, scope, value, deadline, admitted, construct, notify,
            relaunch = relaunch != null)
        if (reservation is AbemaRenewalReservation.Owned) {
            // A relaunch counts against the loop; an ordinary launch starts a
            // fresh loop of retries for its own result.
            coordinator.retryStarted(config, instance, scope, relaunch != null)
            if (relaunch != null) log(abemaRenewalLine("RETRY", DiagnosticKey.ATTEMPT to relaunch.attempt,
                DiagnosticKey.REASON to relaunch.reason.android()))
        }
        return reservation
    }

    // The owned admission's authoritative receipt, delivered before the
    // coordinator publishes the terminal status that polling callers read.
    fun completed(work: W, outcome: AbemaRenewalOperationOutcome, ownerCancelled: Boolean) {
        val instance = runCatching { instanceOf(work) }.getOrNull() ?: return
        val scope = runCatching { scopeOf(work) }.getOrNull()
        // An unreadable scope forgets the instance's loop without reading the clock.
        val now = if (scope == null) null else runCatching(elapsed).getOrNull()
        val success = outcome.result == AbemaAutomaticRenewalResult.SUCCESS
        val reason = if (now == null || now < 0 || success) null else abemaRenewalRetryReason(outcome, ownerCancelled)?.core()
        coordinator.retryCompleted(config, instance, scope, now, success, reason)
    }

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
