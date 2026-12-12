package net.fstab.tachiai.provider.abema.account

import net.fstab.tachiai.core.AbemaReadinessStatus
import net.fstab.tachiai.core.AbemaRenewalAdmissionAnswer
import net.fstab.tachiai.core.AbemaRenewalAdmissionEvent
import net.fstab.tachiai.core.AbemaRenewalAdmissionState
import net.fstab.tachiai.core.AbemaRenewalFact
import net.fstab.tachiai.core.AbemaRenewalFacts
import net.fstab.tachiai.core.AbemaRenewalRetryConfig
import net.fstab.tachiai.core.AbemaRenewalRetryOutcome
import net.fstab.tachiai.core.AbemaRenewalRetryReason
import net.fstab.tachiai.core.abemaRenewalAdmissionApply
import net.fstab.tachiai.core.abemaRenewalAdmissionConfig

// The shared core allows one renewal at a time per readiness key. An approval
// process holds one browser at a time, since its WebView proxy override (the
// instance's route) is process-wide, so the key is the approval slot (#1483)
// the renewal's browser runs in: renewals in different slots run at once.
// Renewals over one route take turns too (#1483), so a renewal never takes or
// is refused the route engine another renewal holds.

// Ordinary-process RAM only. The one-shot ticket is the only value crossing
// Activity boundaries; the exact account projection remains private here.
// The shared core's renewal admission (#991, #1553) holds the readiness memo,
// each instance's foreground retries (AbemaRenewalRetryLoop) and the scope of
// each work in one state, changed only under this object's lock. The core
// knows each scope by an opaque id and each work by its number; their
// values, tickets and diagnostics stay here.
internal class AbemaRenewalReadinessCoordinator<T>(private val elapsed: () -> Long,
    private val ticket: () -> String, private val lifetimeMs: Long = abemaRenewalAdmissionConfig().readiness.lifetimeMs,
    private val cooldownMs: Long = abemaRenewalAdmissionConfig().readiness.cooldownMs,
    // A temporary failure is remembered only briefly (#635): long enough to
    // stop a resume loop, short enough that a deliberate Retry starts a fresh
    // renewal instead of replaying the failure for a whole minute.
    private val temporaryCooldownMs: Long = abemaRenewalAdmissionConfig().readiness.temporaryCooldownMs,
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
    // A request's facts as the core decides them (#1553), before its retries
    // and the memo.
    sealed interface Admission {
        data object Proceed : Admission
        // No renewal: nothing is saved or none is due.
        data object Ready : Admission
        // The host's admission was withdrawn while reading a fact.
        data object Deferred : Admission
        class NoWork(val status: Status) : Admission
        // Claimed work's status; with usableServes a usable saved grant answers READY.
        class Observed(val status: Status, val usableServes: Boolean) : Admission
    }
    // What each remembered renewal carries; the shared core decides from its
    // number alone and these follow its works.
    private class Work<T>(val value: T, val ticket: String) {
        var diagnostic: AbemaRenewalDiagnostic? = null
        var producerDiagnostic: AbemaRenewalDiagnostic? = null
    }
    private val config = abemaRenewalAdmissionConfig().let {
        it.copy(readiness = it.readiness.copy(lifetimeMs = lifetimeMs, cooldownMs = cooldownMs,
            temporaryCooldownMs = temporaryCooldownMs))
    }
    private var state: AbemaRenewalAdmissionState? = null
    private val works = mutableMapOf<Long, Work<T>>()
    // Each distinct scope (compared by equals) and its opaque id, while the
    // core's works or retries name it.
    private val scopes = mutableListOf<Pair<Any, String>>()
    private var nextScope = 0L
    private fun scopeId(scope: Any): String =
        scopes.firstOrNull { it.first == scope }?.second ?: "${++nextScope}".also { scopes.add(scope to it) }
    private fun apply(event: AbemaRenewalAdmissionEvent, retry: AbemaRenewalRetryConfig = config.retry): AbemaRenewalAdmissionAnswer {
        val applied = abemaRenewalAdmissionApply(config.copy(retry = retry), state, listOf(event))
        state = applied.state
        val kept = applied.state.works.mapTo(HashSet()) { it.work }
        works.keys.retainAll(kept)
        val named = applied.state.works.mapTo(HashSet()) { it.scope } + applied.state.retries.map { it.scope }
        scopes.removeAll { it.second !in named }
        return applied.answers.single()
    }
    private fun decision(answer: AbemaRenewalAdmissionAnswer) =
        Decision(Status.valueOf((answer as AbemaRenewalAdmissionAnswer.Decision).status.name))
    private fun holds(answer: AbemaRenewalAdmissionAnswer) = (answer as AbemaRenewalAdmissionAnswer.Holds).value
    private fun status(value: AbemaReadinessStatus) = Status.valueOf(value.name)
    private fun matching(instance: String, matches: (T) -> Boolean) =
        state?.works.orEmpty().filter { it.instance == instance }.mapNotNull { scoped ->
            works[scoped.work]?.takeIf { matches(it.value) }?.let { scoped.work }
        }
    private fun workOf(ticket: String) = works.entries.singleOrNull { it.value.ticket == ticket }?.key
    @Synchronized fun check(instance: String, scope: Any, value: T, originalDeadline: Long = Long.MAX_VALUE): Decision {
        val answer = apply(AbemaRenewalAdmissionEvent.Check(instance, keyOf(value), routeOf(value), scopeId(scope), elapsed(),
            originalDeadline)) as AbemaRenewalAdmissionAnswer.Decision
        if (answer.status != AbemaReadinessStatus.LAUNCH) return Decision(status(answer.status))
        val number = checkNotNull(answer.work)
        val nonce = ticket()
        if (!nonce.matches(Regex("[a-f0-9]{32}")) || works.values.any { it.ticket == nonce }) {
            apply(AbemaRenewalAdmissionEvent.CancelUnclaimed(number))
            return Decision(Status.FAILURE)
        }
        works[number] = Work(value, nonce)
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
        val answer = apply(AbemaRenewalAdmissionEvent.Relaunch(instance, keyOf(value), routeOf(value), scopeId(scope), elapsed()))
        if (answer != AbemaRenewalAdmissionAnswer.Proceed) return decision(answer)
        return check(instance, scope, value, originalDeadline)
    }
    // A request's facts in Android's order (#1553): an instance poisoned by an
    // unconfirmed cleanup, then claimed work an observer must join, then the
    // route owner, the record's revision, the record, its consistency, the
    // renewal lead and the snapshot. The core asks for each fact only once the
    // earlier ones passed; fact() reads it outside this lock and answers null
    // when the caller's admission was withdrawn. Claimed work is observed
    // before the owner is read, again before the revision is, and once more if
    // the revision is stale: a publication that made it stale followed its
    // renewal's claim, which is found before a refusal can end the work.
    // A refusal ends the caller's own work (target).
    fun admit(instance: String, poisoned: Boolean, foreground: Boolean, claimed: (T) -> Boolean,
        target: (T) -> Boolean, fact: (AbemaRenewalFact) -> Boolean?): Admission {
        var facts = AbemaRenewalFacts(poisoned, null, null, null, null, null, null)
        while (true) {
            val answer = synchronized(this) {
                apply(AbemaRenewalAdmissionEvent.Admit(instance, facts, matching(instance, claimed), matching(instance, target),
                    foreground, elapsed()))
            }
            when (answer) {
                is AbemaRenewalAdmissionAnswer.Need -> {
                    val value = fact(answer.fact) ?: return Admission.Deferred
                    facts = when (answer.fact) {
                        AbemaRenewalFact.OWNER_CURRENT -> facts.copy(ownerCurrent = value)
                        AbemaRenewalFact.RECORD_CURRENT -> facts.copy(recordCurrent = value)
                        AbemaRenewalFact.RECORD_PRESENT -> facts.copy(recordPresent = value)
                        AbemaRenewalFact.RECORD_CONSISTENT -> facts.copy(recordConsistent = value)
                        AbemaRenewalFact.LEAD_REACHED -> facts.copy(leadReached = value)
                        AbemaRenewalFact.SNAPSHOT_MATCHES -> facts.copy(snapshotMatches = value)
                    }
                }
                AbemaRenewalAdmissionAnswer.Proceed -> return Admission.Proceed
                AbemaRenewalAdmissionAnswer.Ready -> return Admission.Ready
                is AbemaRenewalAdmissionAnswer.NoWork -> return Admission.NoWork(status(answer.status))
                is AbemaRenewalAdmissionAnswer.Observed -> return Admission.Observed(status(answer.status), answer.usableServes)
                else -> return Admission.NoWork(Status.FAILURE)
            }
        }
    }
    // Reading a fact failed (failure null: not an account failure): the
    // core's status, after ending the caller's own work.
    @Synchronized fun fail(instance: String, failure: AbemaAccountFailure?, poisoned: Boolean, target: (T) -> Boolean): Status {
        val answer = apply(AbemaRenewalAdmissionEvent.Fail(instance, failure?.core(), poisoned, matching(instance, target), elapsed()))
        return status((answer as AbemaRenewalAdmissionAnswer.NoWork).status)
    }
    // The readiness retry loop's state (AbemaRenewalRetryLoop) lives here, so
    // its receipts and the memo's results change under one lock.
    @Synchronized fun retryDecide(retry: AbemaRenewalRetryConfig, instance: String, scope: Any, deadline: Long,
        now: Long?): AbemaRenewalRetryOutcome =
        (apply(AbemaRenewalAdmissionEvent.Decide(instance, scopeId(scope), deadline, now), retry) as
            AbemaRenewalAdmissionAnswer.Retry).outcome
    @Synchronized fun retryStarted(retry: AbemaRenewalRetryConfig, instance: String, scope: Any, relaunch: Boolean) {
        apply(AbemaRenewalAdmissionEvent.Started(instance, scopeId(scope), relaunch), retry)
    }
    @Synchronized fun retryCompleted(retry: AbemaRenewalRetryConfig, instance: String, scope: Any?, now: Long?,
        success: Boolean, reason: AbemaRenewalRetryReason?) {
        apply(AbemaRenewalAdmissionEvent.Completed(instance, scope?.let(::scopeId), now, success, reason), retry)
    }
    fun invalidate(instance: String) = invalidate(instance) { true }
    // The debug-only renew-now trigger (#689): work in flight or still holding
    // any approval slot, as check() would answer WAIT for that slot.
    @Synchronized fun busy(): Boolean {
        val keys = (state?.memo?.entries.orEmpty().map { it.profile } + AbemaApprovalSlots.key(0)).distinct()
        return keys.any { holds(apply(AbemaRenewalAdmissionEvent.Busy(it, elapsed()))) }
    }
    @Synchronized fun invalidate(instance: String, matches: (T) -> Boolean) {
        apply(AbemaRenewalAdmissionEvent.Invalidate(instance, matching(instance, matches), elapsed()))
    }
    @Synchronized fun claim(ticket: String): T? {
        val now = elapsed()
        val number = workOf(ticket)
        // An unknown ticket still reads the clock, as the memo would.
        if (!holds(apply(AbemaRenewalAdmissionEvent.Claim(number ?: 0, now))) || number == null) return null
        return works[number]?.value
    }
    @Synchronized fun current(ticket: String): Boolean {
        val now = elapsed()
        val number = workOf(ticket)
        return holds(apply(AbemaRenewalAdmissionEvent.Current(number ?: 0, now))) && number != null
    }
    // An observer must join claimed work before interpreting a record that its
    // CAS has published tentatively. Returning READY or invalidating that ticket
    // in this interval could expose or roll back an unaccepted replacement.
    @Synchronized fun observeClaimed(instance: String, matches: (T) -> Boolean): Decision? {
        val answer = apply(AbemaRenewalAdmissionEvent.ObserveClaimed(instance, matching(instance, matches), elapsed()))
        return (answer as AbemaRenewalAdmissionAnswer.Claimed).status?.let { Decision(status(it)) }
    }
    // Read-only evidence of the existing completion boundary. In particular,
    // do not read the clock, prune entries or turn a published record into READY.
    fun completion(instance: String, matches: (T) -> Boolean): Completion = evidence(instance, matches).completion
    @Synchronized fun evidence(instance: String, matches: (T) -> Boolean): Evidence {
        val found = (apply(AbemaRenewalAdmissionEvent.Evidence(instance, matching(instance, matches))) as
            AbemaRenewalAdmissionAnswer.Evidence).evidence
        val work = found.work?.let(works::get)
        return Evidence(Completion.valueOf(found.completion.name), work?.diagnostic, work?.producerDiagnostic)
    }
    fun finish(ticket: String, success: Boolean) = finish(ticket, if (success) Status.READY else Status.FAILURE)
    @Synchronized fun finish(ticket: String, result: Status, cleanupConfirmed: Boolean = true,
        diagnostic: AbemaRenewalDiagnostic? = null, producerDiagnostic: AbemaRenewalDiagnostic? = null) {
        val now = elapsed()
        val number = workOf(ticket)
        val work = number?.let(works::get)
        val finished = apply(AbemaRenewalAdmissionEvent.Finish(number ?: 0, AbemaReadinessStatus.valueOf(result.name),
            cleanupConfirmed, now)) as AbemaRenewalAdmissionAnswer.Finished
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
        workOf(ticket)?.let { apply(AbemaRenewalAdmissionEvent.CancelUnclaimed(it)) }
    }
    // A claimed renewal cancelled by its owner before its deadline, with
    // confirmed cleanup, did not fail. Forget its terminal result so the same
    // projection may start again; an expired deadline keeps its cooldown.
    @Synchronized fun retireCancelled(ticket: String) {
        workOf(ticket)?.let { apply(AbemaRenewalAdmissionEvent.RetireCancelled(it)) }
    }
    override fun toString() = "AbemaRenewalReadinessCoordinator(redacted)"
}
