package net.fstab.tachiai.platform.media

import net.fstab.tachiai.core.FeedSample
import net.fstab.tachiai.core.FeedSide
import net.fstab.tachiai.core.LiveCatchUpAction
import net.fstab.tachiai.core.LiveCatchUpEvent
import net.fstab.tachiai.core.LiveCatchUpResult
import net.fstab.tachiai.core.LiveCatchUpState
import net.fstab.tachiai.core.LiveCatchUpStep
import net.fstab.tachiai.core.LiveCatchUpUpdate
import net.fstab.tachiai.core.SeekReply
import net.fstab.tachiai.core.TransactionResumeStart
import net.fstab.tachiai.core.TransportCheck
import net.fstab.tachiai.core.ViewerStatus
import net.fstab.tachiai.core.liveCatchUpNext
import net.fstab.tachiai.core.liveCatchUpPlan

// What a catch-up's owner (the pair, or the single-feed controller) does for
// the shared core's steps.
internal interface NativeLiveRecoveryHost {
    // Whether the owner still owns the transport at this step (null: starting).
    fun current(step: LiveCatchUpStep?): Boolean
    // Before each step is carried out.
    fun step(state: LiveCatchUpState) {}
    // A pair's requested offset no longer holds once its feed is sought.
    fun beforeDispatch() {}
    fun focus(): Boolean
    fun pause()
    fun status(value: ViewerStatus)
    // A settled pair resumes through the shared resume transaction.
    fun resume(start: TransactionResumeStart) {}
}

// Back to live's steps are the shared core's (liveCatchUpNext, #1299); this
// borrows one or two actual participants and carries them out. No
// player/session lifetime ownership, provider reads, absolute live-edge
// estimate, retry or automatic Play.
internal class NativeLiveRecovery(
    participants: List<Pair<NativeMixedSide, NativePairMember>>,
    private val clockMs: () -> Long,
    private val admission: (NativePairMember) -> Boolean,
) {
    private val participants = participants.toList()
    init { require(this.participants.size in 1..2) }
    private class Pending(var state: LiveCatchUpState, val baselineMs: Long)
    private var pending: Pending? = null
    private var generation = 0L
    val busy: Boolean get() = pending != null
    // The check after the last step, for the owner's own wording.
    var lastCheck: TransportCheck? = null
        private set
    private fun admitted() = participants.all { (_, member) -> try { admission(member) } catch (_: Exception) { false } }
    private fun member(side: FeedSide): NativePairMember? = participants.firstOrNull { it.first.core() == side }?.second
    private fun snapshot(member: NativePairMember?): NativeTimingSnapshot? =
        try { member?.timingSnapshot() } catch (_: Exception) { null }
    private fun samples(): List<FeedSample> = participants.map { (side, member) -> FeedSample(side.core(), snapshot(member)?.core()) }
    private fun held(expectedGeneration: Long): Boolean {
        var result = true
        for ((_, participant) in participants) {
            if (generation != expectedGeneration) return false
            val accepted = try { participant.setTimingPlaying(false) } catch (_: Exception) { false }
            if (generation != expectedGeneration) return false
            if (!accepted) result = false
        }
        return result
    }
    private fun elapsed(baselineMs: Long): Long =
        try { Math.subtractExact(clockMs(), baselineMs) } catch (_: ArithmeticException) { Long.MAX_VALUE }

    fun plan(selected: NativePairMember): NativeSeekPlan {
        val began = generation
        val side = participants.firstOrNull { it.second === selected }?.first
        if (busy || side == null || !admitted()) return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        val values = samples()
        val allowed = admitted()
        if (generation != began || !allowed) return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        return liveCatchUpPlan(values, side.core()).platformPlan()
    }

    // Back to live for `side`; returns the core's last update (Started or Finish).
    fun start(side: NativeMixedSide, busy: Boolean, available: Boolean, canceledBuild: NativeMixedSide?,
        host: NativeLiveRecoveryHost): LiveCatchUpUpdate {
        val baseline = clockMs()
        val began = generation
        val first = liveCatchUpNext(null, LiveCatchUpEvent.Start(side.core(), participants.map { it.first.core() },
            busy, available, canceledBuild?.core(), TransportCheck(host.current(null) && generation == began,
                admitted(), elapsed(baseline)).also { lastCheck = it }))
        return drive(first, host, began, baseline)
    }

    // Polls a started catch-up; null when none is pending.
    fun poll(host: NativeLiveRecoveryHost): LiveCatchUpUpdate? {
        val transaction = pending ?: return null
        val began = generation
        val check = TransportCheck(generation == began && host.current(transaction.state.step), admitted(),
            elapsed(transaction.baselineMs))
        return drive(liveCatchUpNext(transaction.state, LiveCatchUpEvent.Poll(check)), host, began, transaction.baselineMs)
    }

    private fun drive(first: LiveCatchUpUpdate, host: NativeLiveRecoveryHost, startedGeneration: Long,
        baselineMs: Long): LiveCatchUpUpdate {
        var began = startedGeneration
        var update = first
        fun check(state: LiveCatchUpState) =
            TransportCheck(generation == began && host.current(state.step), admitted(), elapsed(baselineMs))
                .also { lastCheck = it }
        while (true) {
            val state = update.state
            // The dispatch was accepted: the catch-up is published.
            if (state.result is LiveCatchUpResult.Started && generation == began) {
                when (state.step) {
                    LiveCatchUpStep.READING_PEER, LiveCatchUpStep.PENDING, LiveCatchUpStep.POLL_READING,
                    LiveCatchUpStep.STOPPING -> pending?.also { it.state = state } ?: run { pending = Pending(state, baselineMs) }
                    else -> pending = null
                }
            }
            val action = update.action
            if (action is LiveCatchUpAction.Finish && action.pause) host.pause()
            update.status?.let(host::status)
            host.step(state)
            val event = when (action) {
                is LiveCatchUpAction.Read -> {
                    val feeds = action.sides.map { FeedSample(it, snapshot(member(it))?.core()) }
                    LiveCatchUpEvent.Read(feeds, check(state))
                }
                LiveCatchUpAction.Hold -> {
                    // Polling stops: the catch-up ends before its participants are held.
                    if (state.step == LiveCatchUpStep.STOPPING) { cancel(); began = generation }
                    val held = held(began)
                    LiveCatchUpEvent.Held(held, check(state))
                }
                is LiveCatchUpAction.SeekDefault -> {
                    host.beforeDispatch()
                    val accepted = try { checkNotNull(member(action.side)).seekLiveDefault() }
                        catch (_: Exception) { NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE) }
                    LiveCatchUpEvent.SoughtDefault(SeekReply(accepted.outcome.core(), accepted.targetMs), check(state))
                }
                is LiveCatchUpAction.Play -> {
                    val accepted = try { checkNotNull(member(action.side)).setTimingPlaying(true) }
                        catch (_: Exception) { false }
                    LiveCatchUpEvent.Played(accepted, check(state))
                }
                LiveCatchUpAction.Focus -> LiveCatchUpEvent.Focused(host.focus(), check(state))
                is LiveCatchUpAction.Started, LiveCatchUpAction.Wait -> return update
                is LiveCatchUpAction.Resume -> { host.resume(action.start); return update }
                is LiveCatchUpAction.Finish -> return update
            }
            update = liveCatchUpNext(update.state, event)
        }
    }

    fun cancel() { pending = null; generation++ }
}

internal fun SeekReply.native() = NativeSeekPlan(outcome.native(), targetMs)
