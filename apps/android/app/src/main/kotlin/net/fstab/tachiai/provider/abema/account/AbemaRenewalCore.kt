package net.fstab.tachiai.provider.abema.account

import net.fstab.tachiai.core.AbemaGrantGeneration
import net.fstab.tachiai.core.AbemaReadinessStatus
import net.fstab.tachiai.core.AbemaRenewalCompletion
import net.fstab.tachiai.core.AbemaRenewalDisposition
import net.fstab.tachiai.core.AbemaRenewalJobRecord
import net.fstab.tachiai.core.AbemaRenewalOutcome
import net.fstab.tachiai.core.AbemaRenewalPlan
import net.fstab.tachiai.core.AbemaRenewalResult
import net.fstab.tachiai.core.AbemaRenewalRetryReason
import net.fstab.tachiai.core.abemaAccountBytes
import net.fstab.tachiai.core.abemaAccountLimits
import net.fstab.tachiai.core.abemaRenewalPolicy

// ABEMA's renewal schedule and the rules that decide when to renew, how
// attempts are counted and retried and what a result means come from the
// shared core (#991). These adapters map Android's records onto its values;
// the ledger, timer, retry loop and jobs keep their storage, keys and effects.
internal val ABEMA_RENEWAL_POLICY = abemaRenewalPolicy()
// The account's time limits: a sign-in, a renewal, a check, one account
// request and one My List read, how often a waiting renewal looks again and
// how long a connected account's section waits before reading its status.
internal val ABEMA_ACCOUNT_LIMITS = abemaAccountLimits()
// The longest account answer read and request body sent (#1374).
internal val ABEMA_ACCOUNT_BYTES = abemaAccountBytes()

internal fun AbemaRenewalGeneration.core() = AbemaGrantGeneration(generation, acceptedWallMs, expiresWallMs)
internal fun AbemaGrantGeneration.android() = AbemaRenewalGeneration(generation, acceptedWallMs, expiresWallMs)

internal fun AbemaRenewalJobDisposition.core() = AbemaRenewalDisposition.valueOf(name)
internal fun AbemaRenewalDisposition.android() = AbemaRenewalJobDisposition.valueOf(name)

internal fun AbemaRenewalJobEntry.plan() = AbemaRenewalPlan(generation.core(), dueWallMs, attempts, earlyAttempts,
    disposition.core())
// The entry keeps its key; the plan supplies everything else.
internal fun AbemaRenewalJobEntry.withPlan(plan: AbemaRenewalPlan, key: AbemaRenewalJobKey = this.key) =
    AbemaRenewalJobEntry(key, plan.generation.android(), plan.dueWallMs, plan.attempts, plan.disposition.android(),
        plan.earlyAttempts)

// The ledger document's entries (abemaRenewalLedgerEncode and Decode).
internal fun AbemaRenewalJobEntry.record() = AbemaRenewalJobRecord(key.instance, key.schedule, key.jobId, plan())
internal fun AbemaRenewalJobRecord.android() = AbemaRenewalJobEntry(AbemaRenewalJobKey(instance, schedule, jobId),
    plan.generation.android(), plan.dueWallMs, plan.attempts, plan.disposition.android(), plan.earlyAttempts)

internal fun AbemaRenewalOperationOutcome.core() = AbemaRenewalOutcome(AbemaRenewalResult.valueOf(result.name), cleanupConfirmed)
internal fun AbemaRenewalResult.android() = AbemaAutomaticRenewalResult.valueOf(name)

internal fun AbemaRenewalReadinessCoordinator.Completion.core() = AbemaRenewalCompletion.valueOf(name)
internal fun AbemaRenewalReadinessCoordinator.Status.core() = AbemaReadinessStatus.valueOf(name)
internal fun AbemaReadinessStatus.android() = AbemaRenewalReadinessCoordinator.Status.valueOf(name)
internal fun AbemaAutomaticRenewalResult.core() = AbemaRenewalResult.valueOf(name)

internal fun AbemaRenewalRetryReason.android() = AbemaRenewalRetryLoop.Reason.valueOf(name)
internal fun AbemaRenewalRetryLoop.Reason.core() = AbemaRenewalRetryReason.valueOf(name)
