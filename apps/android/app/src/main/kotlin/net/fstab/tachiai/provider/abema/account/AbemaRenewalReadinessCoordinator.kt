package net.fstab.tachiai.provider.abema.account

import net.fstab.tachiai.core.AbemaReadinessAnswer
import net.fstab.tachiai.core.AbemaReadinessEvent
import net.fstab.tachiai.core.AbemaReadinessMemo
import net.fstab.tachiai.core.AbemaReadinessStatus
import net.fstab.tachiai.core.abemaReadinessApply
import net.fstab.tachiai.core.abemaReadinessConfig
import net.fstab.tachiai.core.abemaReadinessEvidence

// The shared core allows one renewal at a time per readiness key. An approval
// process holds one browser at a time, since its WebView proxy override (the
// instance's route) is process-wide, so the key is the approval slot (#1483)
// the renewal's browser runs in: renewals in different slots run at once.
// Renewals over one route take turns too (#1483), so a renewal never takes or
// is refused the route engine another renewal holds.

// Ordinary-process RAM only. The one-shot ticket is the only value crossing
// Activity boundaries; the exact account projection remains private here.
internal class AbemaRenewalReadinessCoordinator<T>(private val elapsed: () -> Long,
    private val ticket: () -> String, private val lifetimeMs: Long = abemaReadinessConfig().lifetimeMs,
    private val cooldownMs: Long = abemaReadinessConfig().cooldownMs,
    // A temporary failure is remembered only briefly (#635): long enough to
    // stop a resume loop, short enough that a deliberate Retry starts a fresh
    // renewal instead of replaying the failure for a whole minute.
    private val temporaryCooldownMs: Long = abemaReadinessConfig().temporaryCooldownMs,
    // The readiness key of the work's approval slot; slot 0 by default.
    private val keyOf: (T) -> String = { AbemaApprovalSlots.key(0) },
    // The identity of the work's route, if it has one; none by default.
    private val routeOf: (T) -> String? = { null }) {
    // CLEANUP_UNCONFIRMED: this process quarantined the instance after an
    // unconfirmed account cleanup (#783); only a restart clears it.
    enum class Status { READY, LAUNCH, WAIT, FAILURE, TEMPORARY_FAILURE, INTERACTION_REQUIRED, STORAGE_FAILURE, CLEANUP_UNCONFIRMED }
    enum class Completion { ABSENT, PENDING, CLEANUP_UNCONFIRMED, READY, FAILURE, TEMPORARY_FAILURE, INTERACTION_REQUIRED, STORAGE_FAILURE }
    data class Evidence(val completion: Completion, val diagnostic: AbemaRenewalDiagnostic? = null,
        val producerDiagnostic: AbemaRenewalDiagnostic? = null)
    class Decision(val status: Status, val ticket: String? = null) {
        override fun toString() = "AbemaRenewalDecision(${status.name})"
    }
    // What each remembered renewal carries; the shared core's memo (#991)
    // decides from its number alone and these follow its entries.
    private class Work<T>(val instance: String, val scope: Any, val value: T, val ticket: String) {
        var diagnostic: AbemaRenewalDiagnostic? = null
        var producerDiagnostic: AbemaRenewalDiagnostic? = null
    }
    private val config = abemaReadinessConfig().copy(lifetimeMs = lifetimeMs, cooldownMs = cooldownMs,
        temporaryCooldownMs = temporaryCooldownMs)
    private var memo: AbemaReadinessMemo? = null
    private val works = mutableMapOf<Long, Work<T>>()
    private var nextWork = 0L
    private fun apply(event: AbemaReadinessEvent): AbemaReadinessAnswer {
        val applied = abemaReadinessApply(config, memo, listOf(event))
        memo = applied.memo
        val kept = applied.memo.entries.mapTo(HashSet()) { it.work }
        works.keys.retainAll(kept)
        return applied.answers.single()
    }
    private fun decision(answer: AbemaReadinessAnswer) =
        Decision(Status.valueOf((answer as AbemaReadinessAnswer.Decision).status.name))
    private fun holds(answer: AbemaReadinessAnswer) = (answer as AbemaReadinessAnswer.Holds).value
    private fun matching(instance: String, matches: (T) -> Boolean) =
        works.filter { (_, work) -> work.instance == instance && matches(work.value) }.keys.toList()
    private fun sameScope(instance: String, scope: Any) =
        works.filter { (_, work) -> work.instance == instance && work.scope == scope }.keys.toList()
    private fun workOf(ticket: String) = works.entries.singleOrNull { it.value.ticket == ticket }?.key
    @Synchronized fun check(instance: String, scope: Any, value: T, originalDeadline: Long = Long.MAX_VALUE): Decision {
        val number = ++nextWork
        val answer = apply(AbemaReadinessEvent.Check(instance, keyOf(value), routeOf(value), sameScope(instance, scope), elapsed(), originalDeadline, number))
        val decision = decision(answer)
        if (decision.status != Status.LAUNCH) return decision
        val nonce = ticket()
        if (!nonce.matches(Regex("[a-f0-9]{32}")) || works.values.any { it.ticket == nonce }) {
            apply(AbemaReadinessEvent.CancelUnclaimed(number))
            return Decision(Status.FAILURE)
        }
        works[number] = Work(instance, scope, value, nonce)
        return Decision(Status.LAUNCH, nonce)
    }
    // Only the readiness retry loop (#635) calls this, never an ordinary caller:
    // the same exact scope may start again before its temporary failure's
    // replay ends, so the loop's backoff rather than that replay paces it.
    // Only a remembered TEMPORARY_FAILURE whose cleanup receipt was confirmed
    // qualifies; any other remembered or in-flight result answers as check()
    // would. A retry waits for, and never supersedes, other work in its slot
    // or over its route.
    @Synchronized fun relaunch(instance: String, scope: Any, value: T, originalDeadline: Long = Long.MAX_VALUE): Decision {
        val answer = apply(AbemaReadinessEvent.Relaunch(instance, keyOf(value), routeOf(value), sameScope(instance, scope), elapsed()))
        if (answer != AbemaReadinessAnswer.Proceed) return decision(answer)
        return check(instance, scope, value, originalDeadline)
    }
    fun invalidate(instance: String) = invalidate(instance) { true }
    // The debug-only renew-now trigger (#689): work in flight or still holding
    // any approval slot, as check() would answer WAIT for that slot.
    @Synchronized fun busy(): Boolean {
        val keys = (memo?.entries.orEmpty().map { it.profile } + AbemaApprovalSlots.key(0)).distinct()
        return keys.any { holds(apply(AbemaReadinessEvent.Busy(it, elapsed()))) }
    }
    @Synchronized fun invalidate(instance: String, matches: (T) -> Boolean) {
        apply(AbemaReadinessEvent.Invalidate(instance, matching(instance, matches), elapsed()))
    }
    @Synchronized fun claim(ticket: String): T? {
        val now = elapsed()
        val number = workOf(ticket)
        // An unknown ticket still reads the clock, as the memo would.
        if (!holds(apply(AbemaReadinessEvent.Claim(number ?: 0, now))) || number == null) return null
        return works[number]?.value
    }
    @Synchronized fun current(ticket: String): Boolean {
        val now = elapsed()
        val number = workOf(ticket)
        return holds(apply(AbemaReadinessEvent.Current(number ?: 0, now))) && number != null
    }
    // An observer must join claimed work before interpreting a record that its
    // CAS has published tentatively. Returning READY or invalidating that ticket
    // in this interval could expose or roll back an unaccepted replacement.
    @Synchronized fun observeClaimed(instance: String, matches: (T) -> Boolean): Decision? {
        val answer = apply(AbemaReadinessEvent.ObserveClaimed(instance, matching(instance, matches), elapsed()))
        return (answer as AbemaReadinessAnswer.Observed).status?.let { Decision(Status.valueOf(it.name)) }
    }
    // Read-only evidence of the existing completion boundary. In particular,
    // do not read the clock, prune entries or turn a published record into READY.
    fun completion(instance: String, matches: (T) -> Boolean): Completion = evidence(instance, matches).completion
    @Synchronized fun evidence(instance: String, matches: (T) -> Boolean): Evidence {
        val found = abemaReadinessEvidence(memo, instance, matching(instance, matches))
        val work = found.work?.let(works::get)
        return Evidence(Completion.valueOf(found.completion.name), work?.diagnostic, work?.producerDiagnostic)
    }
    fun finish(ticket: String, success: Boolean) = finish(ticket, if (success) Status.READY else Status.FAILURE)
    @Synchronized fun finish(ticket: String, result: Status, cleanupConfirmed: Boolean = true,
        diagnostic: AbemaRenewalDiagnostic? = null, producerDiagnostic: AbemaRenewalDiagnostic? = null) {
        val now = elapsed()
        val number = workOf(ticket)
        val work = number?.let(works::get)
        val finished = apply(AbemaReadinessEvent.Finish(number ?: 0, AbemaReadinessStatus.valueOf(result.name),
            cleanupConfirmed, now)) as AbemaReadinessAnswer.Finished
        if (work == null || !finished.found) return
        // A coordinator deadline may publish its terminal status before the
        // operation finishes cleanup. Retain that operation's first receipt
        // when it releases the claim; never replace an already captured cause.
        if (work.diagnostic == null) work.diagnostic = diagnostic
        if (work.producerDiagnostic == null) work.producerDiagnostic = producerDiagnostic
        work.diagnostic = work.diagnostic?.copy(cleanup = if (finished.cleanupRefused)
            AbemaRenewalDiagnostic.Cleanup.UNCONFIRMED else AbemaRenewalDiagnostic.Cleanup.CONFIRMED)
    }
    @Synchronized fun cancelUnclaimed(ticket: String) {
        // No browser/controller has claimed this work, so no renewal failed.
        // A foreground successor can retry the same projection immediately.
        workOf(ticket)?.let { apply(AbemaReadinessEvent.CancelUnclaimed(it)) }
    }
    // A claimed renewal cancelled by its owner before its deadline, with
    // confirmed cleanup, did not fail. Forget its terminal result so the same
    // projection may start again; an expired deadline keeps its cooldown.
    @Synchronized fun retireCancelled(ticket: String) {
        workOf(ticket)?.let { apply(AbemaReadinessEvent.RetireCancelled(it)) }
    }
    override fun toString() = "AbemaRenewalReadinessCoordinator(redacted)"
}
