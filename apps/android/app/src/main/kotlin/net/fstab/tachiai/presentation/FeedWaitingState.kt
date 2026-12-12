package net.fstab.tachiai.presentation

import kotlin.random.Random
import net.fstab.tachiai.core.FeedWaitingEvent
import net.fstab.tachiai.core.FeedWaitingOutcome
import net.fstab.tachiai.core.FeedWaitingSignal as CoreWaitingSignal
import net.fstab.tachiai.core.feedFailureRateLimited
import net.fstab.tachiai.core.feedFailureTransientWhileWaiting
import net.fstab.tachiai.core.FeedProvider
import net.fstab.tachiai.core.feedWaitingApply
import net.fstab.tachiai.core.feedWaitingLookup
import net.fstab.tachiai.core.feedWaitingSignal
import net.fstab.tachiai.core.FeedWaitingKind as CoreWaitingKind
import net.fstab.tachiai.core.FeedWaitingState as CoreWaitingState

// What a feed is waiting for (#587). A channel can go live at any time; an
// occurrence (an exact scheduled broadcast) cannot start before its start time.
internal enum class FeedWaitingKind { CHANNEL, OCCURRENCE }

internal fun FeedWaitingKind.toCore(): CoreWaitingKind = CoreWaitingKind.valueOf(name)

// notOpen: the provider isn't opening a channel for viewing (#632), which the
// pane names separately from a channel between programs.
internal data class FeedWaitingSignal(val kind: FeedWaitingKind, val startEpochMs: Long? = null, val notOpen: Boolean = false) {
    init { require(startEpochMs == null || startEpochMs in 1..MAX_SCHEDULED_START_EPOCH_MS) }
    fun toCore() = CoreWaitingSignal(kind.toCore(), startEpochMs, notOpen)
}

// Only a provider's own "not live yet" or "live show ended" signals lead to
// waiting. An occurrence (slot or replay) that ended keeps its ended state.
internal fun PrototypeFeedFailure.waitingSignal(channel: Boolean): FeedWaitingSignal? =
    feedWaitingSignal(toCore(), channel)?.let { FeedWaitingSignal(FeedWaitingKind.valueOf(it.kind.name), it.startEpochMs, it.notOpen) }

// Whether a failure observed during a waiting check is a passing problem
// that waiting may ride out. Account, login, route, policy, licensing and
// cleanup refusals need the user and leave waiting at once.
internal fun PrototypeFeedFailure.transientWhileWaiting(): Boolean = feedFailureTransientWhileWaiting(toCore())

internal fun PrototypeFeedFailure.rateLimited(): Boolean = feedFailureRateLimited(toCore())

// The core's jitter sample scale: a sample of FEED_JITTER_SCALE delays a check
// by a tenth of its interval, the most jitter adds.
internal val FEED_JITTER_SCALE = net.fstab.tachiai.core.feedWaitingJitterScale()

internal enum class FeedWaitingTransientResult { WAITING, GAVE_UP, NOT_WAITING }

internal class FeedWaitingCheck internal constructor(internal val id: Long) {
    override fun toString() = "FeedWaitingCheck"
}

// Presentation-thread state for the shared core's waiting policy (#587): when
// to check again, what is known about the start, and when to give up after
// repeated passing failures. The caller proves slot, lifecycle and playback
// ownership before each check. Elapsed time schedules checks; wall time only
// places a known start. jitter returns a sample from 0 to FEED_JITTER_SCALE.
internal class FeedWaitingState(private val jitter: () -> Long = { Random.nextLong(FEED_JITTER_SCALE + 1) }) {
    private var state: CoreWaitingState? = null

    private fun apply(event: FeedWaitingEvent): FeedWaitingOutcome {
        val applied = feedWaitingApply(state, listOf(event))
        state = applied.state
        return applied.outcomes.single()
    }
    private fun answer(event: FeedWaitingEvent) = (apply(event) as FeedWaitingOutcome.Answer).value

    val active get() = state?.active == true
    val kind get() = state?.kind?.let { FeedWaitingKind.valueOf(it.name) } ?: FeedWaitingKind.CHANNEL
    val startEpochMs get() = state?.startEpochMs
    // Whether the latest signal was a channel the provider isn't opening (#632).
    val notOpen get() = state?.notOpen == true
    val lastCheckedEpochMs get() = state?.lastCheckedEpochMs
    // A waiting channel's start from its schedule (#560), not a provider "not
    // live yet" signal: it only times checks like a signalled start, from the
    // next scheduling on, and leaves the pane's first line alone.
    val programStartEpochMs get() = state?.programStartEpochMs
    // A fresh waiting period may look up a schedule once; later checks don't.
    val startLookupNeeded get() = state?.startLookupNeeded == true
    // Whether a feed check looks up the start, and whether it counts as
    // looked up for the provider (the shared core's rule, #1557).
    fun lookup(provider: FeedProvider) = feedWaitingLookup(state, provider)
    // An account failure during waiting sends the next check through the
    // provider's account readiness once (#587, decision 14).
    val accountRecheck get() = state?.accountRecheck == true

    // A provider said the show isn't live: enter waiting, or stay in it.
    // lookedUp: the check that produced this signal already asked for a
    // schedule, so later checks in this waiting period don't.
    fun waiting(signal: FeedWaitingSignal, lookedUp: Boolean, nowElapsedMs: Long, nowEpochMs: Long) {
        apply(FeedWaitingEvent.Signal(signal.toCore(), lookedUp, nowElapsedMs, nowEpochMs, jitter()))
    }

    // The single decision for any feed failure (#587): whether the feed waits.
    // transientAccount: the provider's account check failed temporarily (for
    // example a network blip during renewal), which waiting rides out.
    fun failed(failure: PrototypeFeedFailure, channel: Boolean, lookedUp: Boolean,
        nowElapsedMs: Long, nowEpochMs: Long, transientAccount: Boolean = false): Boolean =
        answer(FeedWaitingEvent.Failed(failure.toCore(), channel, lookedUp, nowElapsedMs, nowEpochMs, transientAccount, jitter()))

    // A waiting check failed for a passing reason. GAVE_UP after the limit:
    // the caller then shows the failure as it would without waiting.
    fun transientFailure(rateLimited: Boolean, nowElapsedMs: Long, nowEpochMs: Long): FeedWaitingTransientResult =
        FeedWaitingTransientResult.valueOf((apply(FeedWaitingEvent.TransientFailure(rateLimited, nowElapsedMs, nowEpochMs,
            jitter())) as FeedWaitingOutcome.Transient).result.name)

    fun programStart(epochMs: Long?) { apply(FeedWaitingEvent.ProgramStart(epochMs)) }

    fun takeDue(nowElapsedMs: Long): FeedWaitingCheck? {
        val check = FeedWaitingCheck(nextFeedId())
        val taken = (apply(FeedWaitingEvent.TakeDue(nowElapsedMs, check.id)) as FeedWaitingOutcome.Check).check
        return check.takeIf { taken == it.id }
    }

    fun current(check: FeedWaitingCheck): Boolean = answer(FeedWaitingEvent.Current(check.id))

    // A check was taken but could not run (for example lifecycle or admission
    // was not ready); try again shortly instead of losing the cadence.
    fun deferred(check: FeedWaitingCheck, nowElapsedMs: Long) { apply(FeedWaitingEvent.Deferred(check.id, nowElapsedMs)) }

    // Check again at once without resetting backoff, e.g. after an account
    // failure that readiness may now recover.
    fun recheck(nowElapsedMs: Long) { apply(FeedWaitingEvent.Recheck(nowElapsedMs)) }

    // "Check now": the next ticker pass checks, and the cadence restarts.
    fun checkNow(nowElapsedMs: Long): Boolean = answer(FeedWaitingEvent.CheckNow(nowElapsedMs))

    // The show is live and the feed prepared; the next waiting period may
    // look up a schedule again.
    fun started() { apply(FeedWaitingEvent.Started) }

    fun cancel() { apply(FeedWaitingEvent.Cancel) }
}
