package net.fstab.tachiai.platform.media

import net.fstab.tachiai.core.DelayBuildAction
import net.fstab.tachiai.core.DelayBuildCancel
import net.fstab.tachiai.core.DelayBuildCheck
import net.fstab.tachiai.core.DelayBuildEnding
import net.fstab.tachiai.core.DelayBuildEvent
import net.fstab.tachiai.core.DelayBuildPlan
import net.fstab.tachiai.core.DelayBuildState
import net.fstab.tachiai.core.DelayBuildUpdate
import net.fstab.tachiai.core.FeedSample
import net.fstab.tachiai.core.FeedSide
import net.fstab.tachiai.core.LiveCatchUpAction
import net.fstab.tachiai.core.LiveCatchUpState
import net.fstab.tachiai.core.LiveCatchUpStep
import net.fstab.tachiai.core.OldestResumePlan
import net.fstab.tachiai.core.PairMoveAction
import net.fstab.tachiai.core.PairMoveEvent
import net.fstab.tachiai.core.PairMoveKind
import net.fstab.tachiai.core.PairMoveState
import net.fstab.tachiai.core.PairMoveUpdate
import net.fstab.tachiai.core.PlayAction
import net.fstab.tachiai.core.PlayEvent
import net.fstab.tachiai.core.PlayState
import net.fstab.tachiai.core.PlayStep
import net.fstab.tachiai.core.PlayUpdate
import net.fstab.tachiai.core.TimingStepAction
import net.fstab.tachiai.core.TimingStepEvent
import net.fstab.tachiai.core.TimingStepKind
import net.fstab.tachiai.core.TimingStepState
import net.fstab.tachiai.core.TransactionResumeAction
import net.fstab.tachiai.core.TransactionResumeEvent
import net.fstab.tachiai.core.TransactionResumeStart
import net.fstab.tachiai.core.TransportCheck
import net.fstab.tachiai.core.ViewerStatus
import net.fstab.tachiai.core.ViewerStatusScope
import net.fstab.tachiai.core.ViewerTransportMode
import net.fstab.tachiai.core.delayBuildNext
import net.fstab.tachiai.core.delayBuildRestoredView
import net.fstab.tachiai.core.pairMoveNext
import net.fstab.tachiai.core.playNext
import net.fstab.tachiai.core.timingSettlement
import net.fstab.tachiai.core.timingStepNext
import net.fstab.tachiai.core.transactionResumeNext
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.viewerStatusText

internal enum class NativeMixedSide { A, B }

// A foreground comparison of unrelated sources. This records user adjustments,
// never an offset obtained by subtracting the providers' unrelated clocks.
internal class NativeMixedPair(
    val a: NativePairMember,
    val b: NativePairMember,
    private val acquireFocus: () -> Boolean,
    private val releaseFocus: () -> Unit,
    private val clockMs: () -> Long = { System.nanoTime() / 1_000_000 },
    private val requireCurrentLiveWindowOnPlay: Boolean = false,
    private val admission: (NativePairMember) -> Boolean = { true },
    initialAdjustmentValid: Boolean = true,
    // A pair formed around a feed that is already playing does not claim to
    // be paused (#737).
    initialStatus: ViewerStatus? = null,
) : AutoCloseable {
    // The Status panel's line; the shared core words it (#991).
    var statusMessage: ViewerStatus = initialStatus ?: ViewerStatus.Prepared
        private set
    val status: String get() = viewerStatusText(statusMessage).render()
    // Positive = A requested later relative to B, not measured synchronization.
    var requestedAdjustmentMs = 0L
        private set
    var requestedAdjustmentValid = initialAdjustmentValid
        private set
    var busy = false
        private set
    var cleanupFailed = false
        private set
    private var closed = false
    private var polling = false
    var lastTimingSettlement: NativeTimingSettlement? = null
        private set
    // Identity changes only at an SDK dispatch boundary, never for a preflight
    // refusal. No provider identity or reusable authority is stored here.
    var lastTimingAttempt: Any? = null
        private set
    private var generation = 0L
    // A Timing step, direct shift or marked alignment settling: the shared
    // core's steps (timingStepNext, #1377).
    private class TimingPending(var state: TimingStepState, val startedMs: Long, val generation: Long)
    private var timingPending: TimingPending? = null
    private class RecoveryPending(val generation: Long)
    private var recoveryPending: RecoveryPending? = null
    // A skip or scrub moving both feeds by one amount (#655, live #660). It
    // keeps the relative offset, so it records no timing settlement.
    // Its settle polls and resume are the shared core's steps (#1299).
    private class SkipPending(val targets: List<NativeSkipTarget>, val startedMs: Long, val generation: Long,
        val toleranceMs: Long, val statusBefore: ViewerStatus, var state: PairMoveState)
    private var skipPending: SkipPending? = null
    var lastSkipPlan: NativePairSkipPlan? = null
        private set
    // Building delay (#618): one feed held on its frame while the other plays
    // on. The session is the shared core's (delayBuildNext, #1558).
    private class DelayBuild(var state: DelayBuildState, val generation: Long)
    private var delayPending: DelayBuild? = null
    // The held feed and the countdown to its resume, for its pane.
    val delayBuild: NativeDelayBuildState? get() = delayPending?.state?.let {
        NativeDelayBuildState(it.side.native(), it.remainingMs, it.totalMs)
    }
    var lastDelayBuildEnd: NativeDelayBuildEnd? = null
        private set
    var lastDelayBuildPlan: NativeDelayBuildPlan? = null
        private set
    private val recovery = NativeLiveRecovery(listOf(NativeMixedSide.A to a, NativeMixedSide.B to b), clockMs,
        { !closed && admission(it) })
    var lastRelativePlan: NativeRelativeNudgePlan? = null
        private set
    var lastAlignmentPlan: NativeAlignmentPlan? = null
        private set

    private fun member(side: NativeMixedSide) = if (side == NativeMixedSide.A) a else b
    private fun snapshot(member: NativePairMember): NativeTimingSnapshot? =
        try { member.timingSnapshot() } catch (_: Exception) { null }
    private fun playing(member: NativePairMember, value: Boolean): Boolean =
        try { member.setTimingPlaying(value) } catch (_: Exception) { false }
    private fun samples(): List<FeedSample> =
        mapOf(NativeMixedSide.A to snapshot(a), NativeMixedSide.B to snapshot(b)).core()
    private fun seeked(side: NativeMixedSide, targetMs: Long): NativeSeekPlan =
        try { member(side).seekToMs(targetMs) } catch (_: Exception) { NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE) }
    private fun timingAdmitted(expected: Long): Boolean = !closed && generation == expected && listOf(a, b).all {
        try { admission(it) } catch (_: Exception) { false }
    } && !closed && generation == expected


    fun pause(): Boolean {
        if (closed) return false
        // Pause cancels a building delay; the held feed returns to its
        // previous relationship and both stay paused (#618).
        val build = delayPending
        val feeds = build?.let { samples() }
        generation++
        val began = generation
        val ended = build?.let { endDelayBuild(it, DelayBuildEnding.PAUSE, checkNotNull(feeds)) }
        // A canceled step: whether the requested total still stands is the
        // shared core's (a marked alignment's seeks may have moved either feed).
        timingPending?.let { pending ->
            timingStepNext(pending.state, TimingStepEvent.Canceled).adjustmentValid?.let { requestedAdjustmentValid = it }
        }
        timingPending = null
        recoveryPending = null
        // Both skip seeks were dispatched together; cancelling only their resume
        // leaves the relative offset as it was.
        skipPending = null
        recovery.cancel()
        busy = false
        val pa = playing(a, false)
        if (closed || generation != began) return false
        val pb = playing(b, false)
        if (closed || generation != began) return false
        statusMessage = if (!pa || !pb) ViewerStatus.PauseRefused(PAIR)
            else ended?.takeIf { it.canceled }?.status ?: ViewerStatus.Paused
        return pa && pb
    }

    fun focusLost() {
        if (closed) return
        val paused = pause()
        statusMessage = ViewerStatus.FocusLost(PAIR, paused)
    }

    // Play's steps are the shared core's (playNext, #1558): the controller's
    // admission is checked as it begins and again once focus is held.
    // `onStaleLive` carries on from the core's update once a stale feed is to
    // be retired; that callback can detach or close this pair.
    fun play(playAdmission: () -> Boolean = { true }, onStaleLive: ((PlayUpdate) -> Boolean)? = null): Boolean {
        if (closed) return false
        fun admittedNow() = try { playAdmission() } catch (_: Exception) { false }
        var began = generation
        val first = playNext(null, PlayEvent.Start(ViewerTransportMode.Pair, admittedNow(), busy,
            requireCurrentLiveWindowOnPlay, isolates = onStaleLive != null))
        val update = drivePlay(first, object : NativePlayHost {
            override fun pause() = this@NativeMixedPair.pause()
            override fun read() = samples()
            override fun admit(state: PlayState) = if (state.step != PlayStep.RESUME_ADMITTING)
                PlayEvent.Admitted(current = true, admitted = admittedNow())
            else {
                began = generation
                val admitted = timingAdmitted(began)
                PlayEvent.Admitted(!closed && generation == began, admitted)
            }
            override fun seek(state: PlayState, side: FeedSide, targetMs: Long): PlayEvent.Sought {
                if (state.done == 0L) {
                    lastOldestResume = state.resumed
                    lastTimingAttempt = Any()
                }
                val accepted = seeked(side.native(), targetMs)
                val admitted = timingAdmitted(began)
                return PlayEvent.Sought(accepted.outcome.core(), accepted.targetMs, !closed && generation == began, admitted)
            }
            override fun focus() = try { acquireFocus() } catch (_: Exception) { false }
            override fun play(sides: List<FeedSide>) = sides.map { playing(member(it.native()), true) }.all { it }
            override fun status(value: ViewerStatus) { statusMessage = value }
            override fun adjustmentValid(value: Boolean) { requestedAdjustmentValid = value }
        })
        if (update.state.step == PlayStep.ISOLATE_ADMITTING) return onStaleLive?.invoke(update) == true
        return (update.action as? PlayAction.Finish)?.played == true
    }

    // A retried feed joined the still-playing peer outside this pair's Play;
    // its owner reports that transport here so the status is current (#737).
    fun rejoined(message: ViewerStatus) {
        if (!closed) statusMessage = message
    }

    // The last Play that moved a feed to its oldest recorded point (#618).
    var lastOldestResume: OldestResumePlan? = null
        private set

    fun setVolume(side: NativeMixedSide, volume: Float): Boolean {
        if (closed || !volume.isFinite() || volume !in 0f..1f) return false
        return try { member(side).setVolume(volume) } catch (_: Exception) { false }
    }

    // A direct shift of one feed, without the full-step check.
    fun shift(side: NativeMixedSide, deltaMs: Long): NativeSeekPlan {
        if (closed) return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        // A newer timing command cancels any previous automatic restoration.
        if (busy && !pause()) return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        if (!timingAdmitted(generation)) return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        return timingStep(TimingStepKind.Shift(side.core(), deltaMs))
    }

    // A Timing step: one full step for the feed with more room. Exactly one
    // dispatch; the other feed is never tried after an uncertain one.
    fun shiftRelative(deltaMs: Long): NativeSeekPlan {
        lastRelativePlan = null
        if (closed || busy) {
            if (!closed) statusMessage = ViewerStatus.TimingBusy
            return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        }
        lastDelayBuildPlan = null
        return timingStep(TimingStepKind.Nudge(deltaMs))
    }

    // A Timing step, direct shift or marked alignment: the shared core plans
    // it, may build a delay instead (#618), holds both, confirms each target
    // and seeks it; the poll then settles it (timingStepNext, #1377). This
    // holds, seeks and reports what the players did.
    private fun timingStep(kind: TimingStepKind): NativeSeekPlan {
        val unavailable = NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        val began = generation
        var expected = began
        fun owned() = !closed && generation == expected
        fun current() = owned() && timingAdmitted(expected)
        fun sampled() = mapOf(NativeMixedSide.A to snapshot(a), NativeMixedSide.B to snapshot(b)).core()
        val before = sampled()
        if (kind !is TimingStepKind.Nudge && !timingAdmitted(began)) return unavailable
        var update = timingStepNext(null, TimingStepEvent.Start(kind, before, requestedAdjustmentMs,
            requestedAdjustmentValid, delayBuild = true))
        while (true) {
            update.state.nudge?.let { lastRelativePlan = it.native() }
            update.state.delayBuild?.let { lastDelayBuildPlan = it.native() }
            if (owned()) update.state.alignment?.let { lastAlignmentPlan = it.native() }
            update.adjustmentValid?.let { requestedAdjustmentValid = it }
            val event = when (val action = update.action) {
                TimingStepAction.Sample -> {
                    if (!timingAdmitted(began)) return unavailable
                    val now = sampled()
                    TimingStepEvent.Sampled(now, timingAdmitted(began))
                }
                TimingStepAction.Hold -> {
                    if (!timingAdmitted(began)) return unavailable
                    expected = began + 1
                    if (!pause() || !owned()) TimingStepEvent.HoldRefused
                    else TimingStepEvent.Held(sampled(), timingAdmitted(expected))
                }
                is TimingStepAction.ReadTarget -> {
                    busy = true
                    if (!current()) TimingStepEvent.Lost
                    else TimingStepEvent.TargetRead(snapshot(member(action.side.native()))?.core(), current())
                }
                is TimingStepAction.Seek -> {
                    busy = true
                    lastTimingAttempt = Any()
                    val accepted = try { member(action.side.native()).seekToMs(action.targetMs) }
                        catch (_: Exception) { unavailable }
                    if (!current()) TimingStepEvent.Lost
                    else TimingStepEvent.Sought(accepted.outcome.core(), accepted.targetMs)
                }
                is TimingStepAction.Settle -> {
                    val started = clockMs()
                    if (!current()) TimingStepEvent.Lost
                    else {
                        requestedAdjustmentMs = action.requestedMs
                        action.adjustmentValid?.let { requestedAdjustmentValid = it }
                        timingPending = TimingPending(update.state, started, expected)
                        busy = true
                        statusMessage = action.status
                        return action.result.native()
                    }
                }
                is TimingStepAction.BuildDelay -> return startDelayBuild(action.plan, action.requestedMs)
                is TimingStepAction.Finish -> {
                    val outcome = action.outcome
                    if (!outcome.held) {
                        if (!closed) outcome.status?.let { statusMessage = it }
                    } else if (owned()) {
                        if (outcome.pause) pause()
                        outcome.status?.let { statusMessage = it }
                    }
                    return outcome.result.native()
                }
                else -> return unavailable
            }
            update = timingStepNext(update.state, event)
        }
    }

    // Building delay (#618): the shared core holds the feed to delay on the
    // oldest frame its history reaches while the other feed and its audio play
    // on, and resumes it once the shortfall is built (delayBuildNext, #1558).
    private fun startDelayBuild(plan: DelayBuildPlan, requestedMs: Long): NativeSeekPlan {
        val start = delayBuildNext(null, DelayBuildEvent.Start(plan, requestedMs, requestedAdjustmentMs,
            delayCheck(generation) { true }))
        if (start.action is DelayBuildAction.Hold) {
            generation++
            lastTimingAttempt = Any()
        }
        val expected = generation
        val update = driveDelayBuild(null, start) { delayCheck(expected) { true } }
        if (update.action !is DelayBuildAction.Building) return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        delayPending = DelayBuild(update.state, expected)
        busy = true
        return NativeSeekPlan(NativeSeekOutcome.REQUESTED)
    }

    private fun delayCheck(expected: Long, owns: () -> Boolean): DelayBuildCheck {
        val admitted = timingAdmitted(expected) && owns()
        return DelayBuildCheck(!closed && generation == expected && owns(), admitted, clockMs())
    }

    // Carries out a building delay's steps until it waits or is over. `build`
    // is the one published, if any.
    private fun driveDelayBuild(build: DelayBuild?, first: DelayBuildUpdate, check: () -> DelayBuildCheck): DelayBuildUpdate {
        var update = first
        while (true) {
            build?.state = update.state
            update.end?.let { end ->
                if (build != null && delayPending === build) { delayPending = null; busy = false }
                lastDelayBuildEnd = end.native()
            }
            update.adjustmentMs?.let { requestedAdjustmentMs = it }
            update.adjustmentValid?.let { requestedAdjustmentValid = it }
            update.settlementDeltaMs?.let(::recordSettlement)
            update.status?.let { if (!closed) statusMessage = it }
            val event = when (val action = update.action) {
                is DelayBuildAction.Hold -> {
                    val held = playing(member(action.side.native()), false)
                    DelayBuildEvent.Held(held, check())
                }
                is DelayBuildAction.Read -> {
                    val feeds = listOf(action.held, action.peer).map { FeedSample(it, snapshot(member(it.native()))?.core()) }
                    DelayBuildEvent.Read(feeds, check())
                }
                // The resume's seek also gives Media3's live speed control the
                // built delay as its target, so it does not play the feed
                // faster to catch up (#618).
                is DelayBuildAction.Seek -> {
                    val accepted = seeked(action.side.native(), action.targetMs)
                    DelayBuildEvent.Sought(accepted.outcome.core(), accepted.targetMs, check())
                }
                is DelayBuildAction.Play -> {
                    val accepted = playing(member(action.side.native()), true)
                    DelayBuildEvent.Played(accepted, check())
                }
                DelayBuildAction.Pause -> DelayBuildEvent.Paused(pause())
                DelayBuildAction.Refused, DelayBuildAction.Building, DelayBuildAction.Wait, is DelayBuildAction.Adjusted,
                DelayBuildAction.Ended -> return update
            }
            update = delayBuildNext(update.state, event)
        }
    }

    // A Timing step while a delay builds adjusts it (user, 2026-11-25): the
    // shared core decides (#1495).
    fun adjustDelayBuild(deltaMs: Long): NativeDelayBuildAdjustment {
        val build = delayPending ?: return NativeDelayBuildAdjustment.NOT_BUILDING
        if (closed) return NativeDelayBuildAdjustment.UNAVAILABLE
        val update = driveDelayBuild(build, delayBuildNext(build.state, DelayBuildEvent.Adjust(deltaMs, samples()))) {
            buildCheck(build)
        }
        val adjusted = update.action as? DelayBuildAction.Adjusted ?: return NativeDelayBuildAdjustment.UNAVAILABLE
        if (adjusted.resume) poll()
        return NativeDelayBuildAdjustment.valueOf(adjusted.adjustment.name)
    }

    private fun buildCheck(build: DelayBuild) = delayCheck(build.generation) { delayPending === build }

    // Ends a build without applying it; one already resuming at its target is
    // complete instead. `feeds`: both as sampled before it ends.
    private fun endDelayBuild(build: DelayBuild, ending: DelayBuildEnding, feeds: List<FeedSample>): NativeDelayBuildEnd? {
        if (delayPending !== build) return null
        delayPending = null
        busy = false
        driveDelayBuild(build, delayBuildNext(build.state, DelayBuildEvent.Cancel(ending, feeds))) { endingCheck() }
        return lastDelayBuildEnd
    }

    // The command that ends a build already owns the feeds.
    private fun endingCheck() = DelayBuildCheck(current = true, admitted = true, nowMs = clockMs())

    // A skip or Live that can't move cancels a build (#618). The held feed
    // returns to its previous relationship with the other feed and plays on.
    fun cancelDelayBuild(): NativeDelayBuildEnd? {
        val build = delayPending ?: return null
        if (closed) return null
        val feeds = samples()
        generation++
        return endDelayBuild(build, DelayBuildEnding.REFUSED, feeds)
    }

    private fun pollDelayBuild(build: DelayBuild) {
        driveDelayBuild(build, delayBuildNext(build.state, DelayBuildEvent.Poll(buildCheck(build)))) { buildCheck(build) }
    }

    // User-marked alignment may split an exact movement across both windows.
    // No other timing control acquires this composite behavior. requestedDeltaMs
    // is what it adds to the requested total: a pair offset recovery restores
    // the relationship and adds nothing (the shared core's rule).
    fun alignRelative(deltaMs: Long, requestedDeltaMs: Long = deltaMs): NativeSeekPlan {
        if (closed || busy) return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        lastAlignmentPlan = null
        if (!timingAdmitted(generation)) return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        lastDelayBuildPlan = null
        return timingStep(TimingStepKind.Align(deltaMs, requestedDeltaMs))
    }

    // Skip/scrub (#655): hold both, seek both by one checked movement, wait
    // for both held targets, then resume if both were requested playing. The
    // relative offset and its history are unchanged. If either feed cannot
    // move, neither is sought; a refused second dispatch rolls the first back.
    // A live feed's target is confirmed on its content clock, since its
    // window can slide while the pair is held (#660).
    fun seekTogether(deltaMs: Long): NativePairSkipPlan = moveTogether(PairMoveKind.Skip(deltaMs))

    // Live (user, 2026-11-25): the same held transaction to the nearer live
    // point, keeping the offset. If a feed is outside its window and that
    // can't bring it back, each live feed goes to its own live point instead,
    // and the requested offset is no longer valid (#660).
    fun goLive(): NativePairSkipPlan = moveTogether(PairMoveKind.Live)

    // Start over with a live feed (user, 2026-12-02): the same held
    // transaction, moving only the replay back to its start; the live feed is
    // held and resumed but not moved, so the requested offset is no longer valid.
    fun startOverReplays(): NativePairSkipPlan = moveTogether(PairMoveKind.ReplayStart)

    // The transaction's steps are the shared core's (pairMoveNext, #1299);
    // this holds, seeks and reports what the players did.
    private fun moveTogether(movement: PairMoveKind): NativePairSkipPlan {
        lastSkipPlan = null
        if (closed) return NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE)
        // A skip or Live cancels a building delay (#618). One already resuming
        // at its target is complete instead.
        delayPending?.let { resuming ->
            driveDelayBuild(resuming, delayBuildNext(resuming.state, DelayBuildEvent.Overtaken)) { buildCheck(resuming) }
        }
        val build = delayPending
        if (busy && build == null) return NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE)
        // The held feed plans from its previous relationship with the other
        // feed, so the one seek that moves it also restores it.
        fun view(values: List<FeedSample>) = if (build == null) values else delayBuildRestoredView(build.state, values)
        val began = generation
        if (!timingAdmitted(began)) return NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE)
        val values = samples()
        if (!timingAdmitted(began)) return NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE)
        val start = pairMoveNext(null, PairMoveEvent.Start(movement, view(values), hold = true,
            delayBuilding = build != null, adjustmentValid = requestedAdjustmentValid))
        val initial = start.state.initial.native()
        lastSkipPlan = initial
        if (start.action !is PairMoveAction.Hold) {
            if (build != null) cancelDelayBuild()
            return initial
        }
        if (build == null) return moveHeldTogether(start, null, began) {}
        delayPending = null
        busy = false
        // Unless the move returned the held feed on its own, it reports whether
        // its one seek did.
        var restored: Boolean? = false
        try {
            return moveHeldTogether(start, build, began) { restored = it }
        } finally {
            restored?.let {
                driveDelayBuild(build, delayBuildNext(build.state, DelayBuildEvent.Moved(it))) { endingCheck() }
            }
        }
    }

    private fun moveHeldTogether(start: PairMoveUpdate, build: DelayBuild?, began: Long,
        restored: (Boolean?) -> Unit): NativePairSkipPlan {
        fun view(values: List<FeedSample>) = if (build == null) values else delayBuildRestoredView(build.state, values)
        val before = if (build != null) ViewerStatus.DelayBuildCanceled(DelayBuildCancel.MOVED) else statusMessage
        val expected = began + 1
        fun current() = !closed && generation == expected && timingAdmitted(expected)
        var update = start
        fun adjustment() { update.adjustmentValid?.let { requestedAdjustmentValid = it } }
        var dispatching = false
        while (true) {
            val event = when (val action = update.action) {
                PairMoveAction.Hold -> if (!pause() || !timingAdmitted(expected)) PairMoveEvent.HoldRefused else {
                    val fresh = samples()
                    if (!current()) PairMoveEvent.Lost
                    else PairMoveEvent.Held(view(fresh))
                }
                is PairMoveAction.Seek -> {
                    if (!action.rollback && !dispatching) {
                        dispatching = true
                        busy = true
                        lastTimingAttempt = Any()
                    }
                    if (!action.rollback && !current()) PairMoveEvent.Lost else {
                        adjustment()
                        val accepted = try { member(action.side.native()).seekToMs(action.targetMs) }
                            catch (_: Exception) { NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE) }
                        if (!action.rollback && !current()) PairMoveEvent.Lost
                        else PairMoveEvent.Sought(accepted.outcome.core(), accepted.targetMs)
                    }
                }
                // Nothing has been sought: a canceled build's held feed is
                // restored on its own first.
                is PairMoveAction.ResumeUnmoved -> {
                    val plan = action.plan.native().copy(reason = action.reason)
                    if (closed || generation != expected) return plan
                    PairMoveEvent.Resumed(if (build != null) resumeCanceledBuild(build, restored)
                        else action.resume && play())
                }
                is PairMoveAction.Settle -> {
                    adjustment()
                    restored(true)
                    val started = clockMs()
                    if (!current()) PairMoveEvent.Lost else {
                        skipPending = SkipPending(action.targets.map { it.native() }, started, expected,
                            action.toleranceMs, before, update.state)
                        // Keep the previous status: a skip is not a status change to announce.
                        statusMessage = before
                        return action.plan.native()
                    }
                }
                is PairMoveAction.Finish -> {
                    adjustment()
                    val outcome = action.outcome
                    if (!outcome.pause) outcome.status?.let { statusMessage = it }
                    else if (!closed && generation == expected) {
                        pause()
                        outcome.status?.let { statusMessage = it }
                    }
                    return outcome.plan.native().copy(reason = outcome.reason)
                }
                // The settle polls' steps (pollSkip).
                PairMoveAction.SettleRead, PairMoveAction.SettleWait, PairMoveAction.Settled, is PairMoveAction.Resume ->
                    return NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE)
            }
            update = pairMoveNext(update.state, event)
        }
    }

    // A skip or Live that canceled a build but moved neither feed: restore
    // the held feed's previous relationship and play both on.
    private fun resumeCanceledBuild(build: DelayBuild, restored: (Boolean?) -> Unit): Boolean {
        driveDelayBuild(build, delayBuildNext(build.state, DelayBuildEvent.Cancel(DelayBuildEnding.UNMOVED, samples()))) {
            endingCheck()
        }
        restored(null)
        val focused = try { acquireFocus() } catch (_: Exception) { false }
        return focused && playing(a, true) && playing(b, true)
    }

    val pendingSeekDiagnostics: List<NativePendingSeekDiagnostic> get() {
        skipPending?.let { skip ->
            val elapsed = try { Math.subtractExact(clockMs(), skip.startedMs) } catch (_: ArithmeticException) { Long.MAX_VALUE }
            return skip.targets.map { target ->
                val value = snapshot(member(target.side))
                NativePendingSeekDiagnostic(target.side, target.targetClockMs,
                    if (target.liveClock) value?.contentTimeMs else value?.positionMs, target.liveClock,
                    value != null && (value.live || value.dynamic) == target.liveClock, value?.state, value?.playing,
                    value?.playWhenReady, value?.playingAd, skip.toleranceMs, elapsed)
            }
        }
        val timing = timingPending ?: return emptyList()
        val elapsed = try { Math.subtractExact(clockMs(), timing.startedMs) } catch (_: ArithmeticException) { Long.MAX_VALUE }
        return timing.state.targets.map { target ->
            val side = target.side.native()
            val value = snapshot(member(side))
            NativePendingSeekDiagnostic(side, target.targetClockMs,
                if (target.liveClock) value?.contentTimeMs else value?.positionMs, target.liveClock,
                value != null && (value.live || value.dynamic) == target.liveClock, value?.state,
                value?.playing, value?.playWhenReady, value?.playingAd, target.toleranceMs, elapsed)
        }
    }

    // Explicit recovery, never a fallback for an ordinary timing nudge. The
    // SDK chooses its current live default, not an exact or future live edge.
    // Back to live is offered while a delay builds, and cancels it (#618).
    fun catchUpPlan(side: NativeMixedSide): NativeSeekPlan =
        if (closed || busy && delayPending == null) NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE) else recovery.plan(member(side))

    fun catchUp(side: NativeMixedSide): NativeSeekPlan {
        // Back to live cancels a building delay (#618). It ends the pair's
        // offset anyway, so the held feed is not restored first: a restoring
        // seek would leave it buffering, which Back to live would refuse. The
        // pair was playing, so it resumes.
        var canceled: NativeDelayBuildEnd? = null
        delayPending?.takeIf { !closed }?.let { build ->
            generation++
            canceled = endDelayBuild(build, DelayBuildEnding.BACK_TO_LIVE, emptyList())?.takeIf { it.canceled }
        }
        if (closed) return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        // The steps are the shared core's (liveCatchUpNext, #1299).
        val began = generation
        val update = recovery.start(side, busy, available = true, canceledBuild = canceled?.side,
            host = object : NativeLiveRecoveryHost {
                override fun current(step: LiveCatchUpStep?) = !closed && generation == began
                // Keep reentrant timing commands out while recovery performs its own
                // hold/revalidation. Explicit Pause still cancels this generation.
                override fun step(state: LiveCatchUpState) {
                    if (state.step == LiveCatchUpStep.PREFLIGHT) busy = true
                }
                override fun beforeDispatch() {
                    lastTimingAttempt = Any()
                    requestedAdjustmentValid = false
                    lastRelativePlan = null
                }
                override fun focus() = try { acquireFocus() } catch (_: Exception) { false }
                override fun pause() { this@NativeMixedPair.pause() }
                override fun status(value: ViewerStatus) { statusMessage = value }
            })
        val current = !closed && generation == began
        when (val action = update.action) {
            is LiveCatchUpAction.Started -> {
                recoveryPending = RecoveryPending(began)
                busy = true
            }
            is LiveCatchUpAction.Finish -> if (current) busy = false
            else -> Unit
        }
        return when (val action = update.action) {
            is LiveCatchUpAction.Started -> action.plan.native()
            is LiveCatchUpAction.Finish -> action.plan.native()
            else -> NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        }
    }

    fun poll() {
        if (closed || polling) return
        polling = true
        try { pollTransactions() } finally { polling = false }
    }

    private fun recordSettlement(deltaMs: Long) {
        timingSettlement(lastTimingSettlement?.core(), deltaMs)?.let {
            lastTimingSettlement = NativeTimingSettlement(it.revision, it.deltaMs)
        }
    }

    private fun pollTransactions() {
        if (closed) return
        delayPending?.let { build ->
            pollDelayBuild(build)
            return
        }
        skipPending?.let { transaction ->
            pollSkip(transaction)
            return
        }
        timingPending?.let { transaction ->
            pollTiming(transaction)
            return
        }
        if (recovery.busy) {
            // start() may still be capturing the held peer in a reentrant
            // snapshot callback. It has not published a resumable transaction.
            val transaction = recoveryPending ?: return
            fun current() = !closed && generation == transaction.generation &&
                recoveryPending === transaction
            val update = recovery.poll(object : NativeLiveRecoveryHost {
                override fun current(step: LiveCatchUpStep?) = current()
                override fun focus() = try { acquireFocus() } catch (_: Exception) { false }
                override fun pause() { this@NativeMixedPair.pause() }
                override fun status(value: ViewerStatus) { statusMessage = value }
                override fun resume(start: TransactionResumeStart) {
                    resumeTransaction(transaction.generation, start, ::current, null, null) { emptyList() }
                }
            }) ?: return
            if (!current()) return
            if (update.action !is LiveCatchUpAction.Resume) busy = recovery.busy
            if (current() && !recovery.busy) { recoveryPending = null; busy = false }
            return
        }
    }

    // A Timing step's settle polls are the shared core's steps
    // (timingStepNext, #1377).
    private fun pollTiming(transaction: TimingPending) {
        fun current() = !closed && generation == transaction.generation && timingPending === transaction
        fun check() = TransportCheck(current(), timingAdmitted(transaction.generation), elapsedSince(transaction.startedMs))
        var update = timingStepNext(transaction.state, TimingStepEvent.SettlePoll(check()))
        while (true) {
            when (val action = update.action) {
                TimingStepAction.SettleRead -> {
                    val values = NativeMixedSide.entries.associateWith { snapshot(member(it)) }
                    update = timingStepNext(update.state, TimingStepEvent.SettleRead(values.core(), emptyList(), check()))
                }
                TimingStepAction.SettleWait -> { transaction.state = update.state; return }
                is TimingStepAction.Resume -> {
                    statusMessage = action.status
                    resumeTransaction(transaction.generation, action.start, ::current, transaction.startedMs, null) {
                        emptyList()
                    }
                    if (current()) { recordSettlement(action.settlementDeltaMs); timingPending = null; busy = false }
                    return
                }
                is TimingStepAction.Settled -> {
                    statusMessage = action.status
                    if (current()) { recordSettlement(action.settlementDeltaMs); timingPending = null; busy = false }
                    return
                }
                is TimingStepAction.Finish -> {
                    if (current()) {
                        if (action.outcome.pause) pause()
                        action.outcome.status?.let { statusMessage = it }
                    }
                    if (timingPending === transaction) { timingPending = null; busy = false }
                    return
                }
                else -> return
            }
        }
    }

    // The settle polls are the shared core's steps (pairMoveNext, #1299).
    private fun pollSkip(transaction: SkipPending) {
        fun current() = !closed && generation == transaction.generation && skipPending === transaction
        fun check() = TransportCheck(current(), timingAdmitted(transaction.generation), elapsedSince(transaction.startedMs))
        var update = pairMoveNext(transaction.state, PairMoveEvent.SettlePoll(check()))
        while (true) {
            when (val action = update.action) {
                PairMoveAction.SettleRead -> {
                    val values = NativeMixedSide.entries.associateWith { snapshot(member(it)) }
                    update = pairMoveNext(update.state, PairMoveEvent.SettleRead(values.core(), check()))
                }
                PairMoveAction.SettleWait -> { transaction.state = update.state; return }
                is PairMoveAction.Resume -> {
                    resumeTransaction(transaction.generation, action.start, ::current, transaction.startedMs,
                        transaction.statusBefore) { emptyList() }
                    if (current()) { skipPending = null; busy = false }
                    return
                }
                PairMoveAction.Settled -> {
                    statusMessage = transaction.statusBefore
                    if (current()) { skipPending = null; busy = false }
                    return
                }
                is PairMoveAction.Finish -> {
                    if (action.outcome.pause && current()) {
                        pause()
                        action.outcome.status?.let { statusMessage = it }
                    }
                    return
                }
                else -> return
            }
        }
    }

    private fun elapsedSince(startedMs: Long): Long =
        try { Math.subtractExact(clockMs(), startedMs) } catch (_: ArithmeticException) { Long.MAX_VALUE }

    // Resuming both after a held transaction: the shared core's steps
    // (transactionResumeNext, #1299). `replaced`: the sides whose session is
    // no longer the one the transaction confirmed.
    private fun resumeTransaction(expected: Long, start: TransactionResumeStart, current: () -> Boolean,
        startedMs: Long?, successStatus: ViewerStatus?, replaced: () -> List<FeedSide>) {
        fun check() = TransportCheck(current(), timingAdmitted(expected), startedMs?.let(::elapsedSince) ?: 0L)
        var update = transactionResumeNext(null, TransactionResumeEvent.Start(start, check()))
        while (true) {
            val event = when (val action = update.action) {
                is TransactionResumeAction.Read -> TransactionResumeEvent.Read(
                    action.sides.map { FeedSample(it, snapshot(member(it.native()))?.core()) }, replaced(), check())
                TransactionResumeAction.Focus ->
                    TransactionResumeEvent.Focused(try { acquireFocus() } catch (_: Exception) { false }, check())
                is TransactionResumeAction.Play ->
                    TransactionResumeEvent.Played(playing(member(action.side.native()), true), check())
                is TransactionResumeAction.Fail -> {
                    if (current()) {
                        val held = pause()
                        statusMessage = ViewerStatus.ResumeFailed(action.transaction, action.failure, held)
                    }
                    return
                }
                is TransactionResumeAction.Finish -> {
                    if (current()) statusMessage = action.status ?: successStatus ?: ViewerStatus.ResumeRequested(start.transaction)
                    return
                }
                TransactionResumeAction.Abandon -> return
            }
            update = transactionResumeNext(update.state, event)
        }
    }

    // A presentation borrowing its sessions may end coordination without ending
    // either session or shared audio focus. Cancel automatic seek restoration;
    // deliberately preserve each member's current transport state.
    fun detach() {
        if (closed) return
        generation++
        delayPending?.let { endDelayBuild(it, DelayBuildEnding.COORDINATION_ENDED, emptyList()) }
        timingPending = null
        recoveryPending = null
        skipPending = null
        recovery.cancel()
        busy = false
        closed = true
        requestedAdjustmentValid = false
        statusMessage = ViewerStatus.CoordinationEnded
    }

    override fun close() {
        if (closed) return
        pause()
        closed = true
        for (cleanup in listOf<() -> Unit>({ a.close() }, { b.close() }, releaseFocus)) {
            try { cleanup() } catch (_: Exception) { cleanupFailed = true }
        }
        statusMessage = ViewerStatus.Stopped(cleanupFailed)
    }
}

private val PAIR = ViewerStatusScope.PAIR
