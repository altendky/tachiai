package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.core.abemaAdmissionChecks
import net.fstab.tachiai.core.abemaAdmissionFeedFailure
import net.fstab.tachiai.presentation.PrototypeFailureReason

// Closed diagnostics only; no account, route, source or exception details.
// The shared core's refusals (#1553).
internal typealias AbemaBootstrapRefusal = net.fstab.tachiai.core.AbemaBootstrapRefusal

// The shared core's reason for a refusal. heldAccount: the refusal came from
// an admitted account's own checks (the account monitor or authorization).
internal fun AbemaBootstrapRefusal.failureReason(timeBounded: Boolean, heldAccount: Boolean = false): PrototypeFailureReason =
    abemaAdmissionFeedFailure(this, timeBounded, heldAccount)

// The caller retains its existing lifetime-check order (including whether a
// deadline precedes ownership checks). Worker callers supply their worker-only
// ownership/account checks instead of the main-thread memory checks. Never
// repeat a protected read merely to diagnose a failed admission. The checks
// run in the shared core's order, each at most once.
internal fun abemaBootstrapRefusal(
    lifetime: () -> AbemaBootstrapRefusal? = { null },
    selection: () -> Boolean = { true },
    route: () -> Boolean = { true },
    account: () -> Boolean = { true },
    availability: () -> Boolean = { true },
    premium: () -> Boolean = { true },
    chase: () -> Boolean = { true },
): AbemaBootstrapRefusal? {
    lifetime()?.let { return it }
    return abemaAdmissionRefusal(heldAccount = false, mapOf(AbemaBootstrapRefusal.SELECTION to selection,
        AbemaBootstrapRefusal.ROUTE to route, AbemaBootstrapRefusal.ACCOUNT to account,
        AbemaBootstrapRefusal.AVAILABILITY to availability, AbemaBootstrapRefusal.PREMIUM to premium,
        AbemaBootstrapRefusal.CHASE to chase))
}

// The first failing check, in the shared core's order. A check the core names
// that the caller does not supply refuses admission.
internal fun abemaAdmissionRefusal(heldAccount: Boolean,
    checks: Map<AbemaBootstrapRefusal, () -> Boolean>): AbemaBootstrapRefusal? =
    abemaAdmissionChecks(heldAccount).firstOrNull { checks[it]?.invoke() != true }
