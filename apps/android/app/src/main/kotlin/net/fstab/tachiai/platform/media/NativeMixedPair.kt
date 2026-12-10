package net.fstab.tachiai.platform.media

import net.fstab.tachiai.core.DelayBuildAnchor
import net.fstab.tachiai.core.DelayBuildCancel
import net.fstab.tachiai.core.DelayBuildStop
import net.fstab.tachiai.core.FeedSample
import net.fstab.tachiai.core.FeedSide
import net.fstab.tachiai.core.LiveCatchUpAction
import net.fstab.tachiai.core.LiveCatchUpState
import net.fstab.tachiai.core.LiveCatchUpStep
import net.fstab.tachiai.core.PairMoveAction
import net.fstab.tachiai.core.PairMoveEvent
import net.fstab.tachiai.core.PairMoveKind
import net.fstab.tachiai.core.PairMoveState
import net.fstab.tachiai.core.PairMoveUpdate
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
import net.fstab.tachiai.core.pairMoveNext
import net.fstab.tachiai.core.timingStepNext
import net.fstab.tachiai.core.transactionResumeNext
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.viewerStatusText
import net.fstab.tachiai.core.delayBuildProgress
import net.fstab.tachiai.core.delayBuildReanchorTargetMs
import net.fstab.tachiai.core.delayBuildRestoreShiftMs
import net.fstab.tachiai.core.delayBuildResumed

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
    // on. heldClockMs/peerClockMs are each feed's own clock just before the
    // hold began; only progress within each clock is compared. movementMs and
    // deltaMs change when Timing steps adjust the build. resumeClockMs is set
    // once the held feed has been sought to its target and asked to play.
    // requestedMs is what completing it adds to the requested total.
    private class DelayBuild(val side: NativeMixedSide, val held: NativePairMember, val peer: NativePairMember,
        var movementMs: Long, var deltaMs: Long, var requestedMs: Long, val heldClockMs: Long, val peerClockMs: Long,
        val peerLive: Boolean, val startedMs: Long, val generation: Long) {
        var remainingMs = -movementMs
        var resumeClockMs: Long? = null
        var resumeStartedMs = 0L
        var reanchors = 0
    }
    private var delayPending: DelayBuild? = null
    // The held feed and the countdown to its resume, for its pane.
    val delayBuild: NativeDelayBuildState? get() = delayPending?.let {
        NativeDelayBuildState(it.side, it.remainingMs, (-it.movementMs).coerceAtLeast(0))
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
    private fun timingAdmitted(expected: Long): Boolean = !closed && generation == expected && listOf(a, b).all {
        try { admission(it) } catch (_: Exception) { false }
    } && !closed && generation == expected


    fun pause(): Boolean {
        if (closed) return false
        // Pause cancels a building delay; the held feed returns to its
        // previous relationship and both stay paused (#618).
        val build = delayPending
        val restore = build?.let(::restoreTarget)
        generation++
        val began = generation
        val ended = build?.let { endDelayBuild(it, restore, play = false) { ViewerStatus.DelayBuildCanceled(DelayBuildCancel.PAUSED) } }
        // A marked alignment's dispatched seeks may have moved either feed.
        if (timingPending?.state?.kind is TimingStepKind.Align) requestedAdjustmentValid = false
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

    fun play(playAdmission: () -> Boolean = { true }, onStaleLive: ((Set<NativeMixedSide>) -> Boolean)? = null): Boolean {
        if (closed) return false
        if (busy && !pause()) return false
        // Play's checks are the shared core's (#1377): both feeds ready; #618:
        // a feed paused past its oldest recorded point resumes there.
        var resumed: NativeOldestResumePlan? = null
        when (val plan = nativePlayPlan(mapOf(NativeMixedSide.A to snapshot(a), NativeMixedSide.B to snapshot(b)),
            requireCurrentLiveWindowOnPlay)) {
            NativePlayPlan.NoFeeds, NativePlayPlan.NotReady -> {
                statusMessage = ViewerStatus.NotReadyForPlay(PAIR)
                return false
            }
            is NativePlayPlan.ResumeOldest -> {
                resumed = plan.plan
                if (!resumeFromOldest(plan.plan)) return false
            }
            is NativePlayPlan.Stale -> {
                // The presentation owner may retire just the affected sessions.
                // Return immediately: that callback can detach or close this pair.
                if (onStaleLive != null) return onStaleLive(plan.sides)
                val held = pause()
                statusMessage = ViewerStatus.PlayStaleLive(PAIR, held)
                return false
            }
            NativePlayPlan.Play -> Unit
        }
        val focused = try { acquireFocus() } catch (_: Exception) { false }
        val admitted = try { playAdmission() } catch (_: Exception) { false }
        if (!focused || !admitted) { pause(); statusMessage = ViewerStatus.PlayDenied(PAIR); return false }
        val pa = playing(a, true)
        val pb = playing(b, true)
        if (!pa || !pb) { statusMessage = ViewerStatus.PlayRefused(PAIR, pause()); return false }
        statusMessage = resumed?.let { ViewerStatus.OldestResumed(nativeOldestResumeNotice(it, pair = true)) }
            ?: ViewerStatus.PlayRequested
        return true
    }

    // A retried feed joined the still-playing peer outside this pair's Play;
    // its owner reports that transport here so the status is current (#737).
    fun rejoined(message: ViewerStatus) {
        if (!closed) statusMessage = message
    }

    // The last Play that moved a feed to its oldest recorded point (#618).
    var lastOldestResume: NativeOldestResumePlan? = null
        private set

    private fun resumeFromOldest(plan: NativeOldestResumePlan): Boolean {
        val began = generation
        if (!timingAdmitted(began)) return false
        lastOldestResume = plan
        lastTimingAttempt = Any()
        // Feeds moved apart no longer hold the requested offset.
        if (!plan.keepsOffset) requestedAdjustmentValid = false
        for (target in plan.targets) {
            val accepted = try { member(target.side).seekToMs(target.targetMs) }
                catch (_: Exception) { NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE) }
            if (!timingAdmitted(began) || accepted.outcome != NativeSeekOutcome.REQUESTED ||
                accepted.targetMs != target.targetMs) {
                requestedAdjustmentValid = false
                if (!closed && generation == began) {
                    statusMessage = ViewerStatus.OldestResumeRefused(PAIR, pause())
                }
                return false
            }
        }
        return true
    }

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
                is TimingStepAction.BuildDelay -> return startDelayBuild(action.plan.native(), action.requestedMs)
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

    // Building delay (#618): use the history the feed to delay already has,
    // then hold it on that frame for the rest; the other feed and its audio
    // play on.
    private fun startDelayBuild(plan: NativeDelayBuildPlan, requestedMs: Long): NativeSeekPlan {
        val side = checkNotNull(plan.side)
        val peerSide = if (side == NativeMixedSide.A) NativeMixedSide.B else NativeMixedSide.A
        val held = member(side)
        val peer = member(peerSide)
        if (!timingAdmitted(generation)) return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        generation++
        val expected = generation
        lastTimingAttempt = Any()
        if (!playing(held, false) || !timingAdmitted(expected)) {
            if (!closed && generation == expected) {
                requestedAdjustmentValid = false
                pause(); statusMessage = ViewerStatus.DelayBuildRefused
            }
            return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        }
        // Each clock as the hold began: the held feed's has stopped.
        val heldValue = snapshot(held)
        val peerValue = snapshot(peer)
        if (!timingAdmitted(expected)) return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        val heldClock = heldValue?.takeIf { it.live || it.dynamic }?.contentTimeMs
        val peerLive = peerValue != null && (peerValue.live || peerValue.dynamic)
        val peerClock = if (peerLive) peerValue?.contentTimeMs else peerValue?.positionMs
        if (heldClock == null || peerClock == null || peerValue?.playWhenReady != true) {
            // Held for a moment only: let it play on where it was.
            playing(held, true)
            statusMessage = ViewerStatus.DelayBuildClockUnavailable
            return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        }
        // Go back as far as the recorded history allows, keeping the usual
        // margin inside the oldest point; only the shortfall is built.
        val position = checkNotNull(heldValue).positionMs
        val recorded = nativeDelayBuildRecordedMs(position, plan.movementMs)
        if (recorded > 0) {
            val target = checkNotNull(position) - recorded
            val accepted = if (nativeSeekPlan(heldValue, target).let { it.outcome == NativeSeekOutcome.REQUESTED && it.targetMs == target })
                try { held.seekToMs(target) } catch (_: Exception) { NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE) }
                else null
            if (!timingAdmitted(expected)) return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
            if (accepted == null) {
                // The window changed under the plan: nothing was sought.
                playing(held, true)
                statusMessage = ViewerStatus.DelayBuildWindowChanged(side.core())
                return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
            }
            if (accepted.outcome != NativeSeekOutcome.REQUESTED || accepted.targetMs != target) {
                requestedAdjustmentValid = false
                pause(); statusMessage = ViewerStatus.DelayBuildSeekRefused
                return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
            }
        }
        delayPending = DelayBuild(side, held, peer, plan.movementMs, plan.deltaMs, requestedMs, heldClock, peerClock,
            peerLive, clockMs(), expected).also { it.remainingMs = -plan.movementMs - recorded }
        busy = true
        statusMessage = ViewerStatus.DelayBuilding(side.core())
        return NativeSeekPlan(NativeSeekOutcome.REQUESTED)
    }

    // Where a build stands, from both feeds' snapshots: how much further back
    // the held feed still has to go (negative once past its target) and the
    // window position it belongs at now. Null while that can't be read.
    private class BuildProgress(val needMs: Long, val resumeTargetMs: Long, val resumeClockMs: Long)

    private fun buildProgress(build: DelayBuild, heldValue: NativeTimingSnapshot, peerValue: NativeTimingSnapshot,
        movementMs: Long = build.movementMs): BuildProgress? =
        delayBuildProgress(build.anchor(), movementMs, heldValue.core(), peerValue.core())?.let {
            BuildProgress(it.needMs, it.resumeTargetMs, it.resumeClockMs)
        }

    private fun DelayBuild.anchor() = DelayBuildAnchor(heldClockMs, peerClockMs, peerLive)

    // A Timing step while a delay builds adjusts it (user, 2026-11-25). A step
    // that holds the feed further behind adds to the build, up to the delay
    // limit; an opposite step reduces it, and once nothing is left to build
    // the held feed resumes at the net requested offset.
    fun adjustDelayBuild(deltaMs: Long): NativeDelayBuildAdjustment {
        val build = delayPending ?: return NativeDelayBuildAdjustment.NOT_BUILDING
        if (closed || build.resumeClockMs != null || deltaMs == 0L) return NativeDelayBuildAdjustment.UNAVAILABLE
        val total: Long
        val requested: Long
        val movement: Long
        try {
            total = Math.addExact(build.deltaMs, deltaMs)
            requested = Math.addExact(build.requestedMs, deltaMs)
            movement = if (build.side == NativeMixedSide.A) total else Math.negateExact(total)
        } catch (_: ArithmeticException) { return NativeDelayBuildAdjustment.UNAVAILABLE }
        val heldValue = snapshot(build.held)
        val peerValue = snapshot(build.peer)
        val progress = if (heldValue != null && peerValue != null) buildProgress(build, heldValue, peerValue, movement) else null
        val need = progress?.needMs ?: try { Math.subtractExact(build.remainingMs,
            if (build.side == NativeMixedSide.A) deltaMs else Math.negateExact(deltaMs)) }
            catch (_: ArithmeticException) { return NativeDelayBuildAdjustment.UNAVAILABLE }
        val further = movement < build.movementMs
        if (further && heldValue != null && need > 0 && nativeLiveDelayExceeded(heldValue, -need)) {
            statusMessage = ViewerStatus.DelayLimited
            return NativeDelayBuildAdjustment.DELAY_LIMITED
        }
        if (need <= 0) {
            // Resuming now: its target must be in the held feed's window.
            val target = progress?.resumeTargetMs
            val plan = if (heldValue != null && target != null) nativeSeekPlan(heldValue, target) else null
            if (plan == null || plan.outcome != NativeSeekOutcome.REQUESTED || plan.targetMs != target) {
                statusMessage = ViewerStatus.DelayBuildCannotResume(build.side.core())
                return NativeDelayBuildAdjustment.UNAVAILABLE
            }
        }
        build.movementMs = movement
        build.deltaMs = total
        build.requestedMs = requested
        build.remainingMs = need.coerceAtLeast(0)
        statusMessage = if (need > 0) ViewerStatus.DelayBuildRemaining(build.side.core(), need)
            else ViewerStatus.DelayBuildResuming(build.side.core())
        if (need <= 0) poll()
        return if (further) NativeDelayBuildAdjustment.ADDED else NativeDelayBuildAdjustment.REDUCED
    }

    private fun peerSide(build: DelayBuild) = if (build.side == NativeMixedSide.A) NativeMixedSide.B else NativeMixedSide.A

    // How far the held feed has fallen behind its previous relationship with
    // the other feed: what moving it forward by this would restore.
    private fun restoreShift(build: DelayBuild, held: NativeTimingSnapshot?, peer: NativeTimingSnapshot?): Long? =
        delayBuildRestoreShiftMs(build.anchor(), held?.core(), peer?.core())

    // The held feed's window position for its previous relationship; null
    // when it can't be known, or once it is already resuming at its target.
    private fun restoreTarget(build: DelayBuild): Long? {
        if (build.resumeClockMs != null) return null
        val held = snapshot(build.held)
        val shift = restoreShift(build, held, snapshot(build.peer)) ?: return null
        val position = held?.positionMs ?: return null
        return try { Math.addExact(position, shift) } catch (_: ArithmeticException) { null }
    }

    // The held feed as it would be had it kept playing, for a skip or Live
    // that cancels a build: that one seek both restores and moves it.
    private fun restoredView(build: DelayBuild, values: Map<NativeMixedSide, NativeTimingSnapshot?>): Map<NativeMixedSide, NativeTimingSnapshot?> {
        val held = values[build.side] ?: return values
        val shift = restoreShift(build, held, values[peerSide(build)]) ?: return values
        return try {
            values + (build.side to held.copy(positionMs = held.positionMs?.let { Math.addExact(it, shift) },
                bufferedMs = held.bufferedMs?.let { Math.addExact(it, shift) },
                liveOffsetMs = held.liveOffsetMs?.let { Math.subtractExact(it, shift) }))
        } catch (_: ArithmeticException) { values }
    }

    // Ends a build without applying it. A build already resuming at its
    // target is complete instead. Otherwise the held feed is sought to
    // `restore` (its previous relationship), which also resets its live
    // target offset; without that, the offset is unknown.
    private fun endDelayBuild(build: DelayBuild, restore: Long?, play: Boolean,
        message: (restored: Boolean) -> ViewerStatus): NativeDelayBuildEnd? {
        if (delayPending !== build) return null
        if (build.resumeClockMs != null) return completeDelayBuild(build)
        delayPending = null
        busy = false
        val restored = restore != null && run {
            val position = snapshot(build.held)?.positionMs
            if (position == restore) return@run true
            val accepted = try { build.held.seekToMs(restore) }
                catch (_: Exception) { NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE) }
            accepted.outcome == NativeSeekOutcome.REQUESTED && accepted.targetMs == restore
        }
        if (!restored) requestedAdjustmentValid = false
        if (play) playing(build.held, true)
        return NativeDelayBuildEnd(build.side, completed = false, restored = restored, canceled = true,
            status = message(restored)).also { lastDelayBuildEnd = it }
    }

    private fun completeDelayBuild(build: DelayBuild): NativeDelayBuildEnd {
        delayPending = null
        busy = false
        try { requestedAdjustmentMs = Math.addExact(requestedAdjustmentMs, build.requestedMs) }
        catch (_: ArithmeticException) { requestedAdjustmentValid = false }
        recordSettlement(build.deltaMs)
        val message = ViewerStatus.DelayBuilt(build.side.core())
        statusMessage = message
        return NativeDelayBuildEnd(build.side, completed = true, restored = false, canceled = false, status = message)
            .also { lastDelayBuildEnd = it }
    }

    private fun failDelayBuild(build: DelayBuild, reason: DelayBuildStop) {
        if (closed || delayPending !== build) return
        delayPending = null
        busy = false
        requestedAdjustmentValid = false
        val message = ViewerStatus.DelayBuildStopped(reason, held = true)
        lastDelayBuildEnd = NativeDelayBuildEnd(build.side, completed = false, restored = false, canceled = false,
            status = message)
        val held = pause()
        if (!closed) statusMessage = if (held) message else ViewerStatus.DelayBuildStopped(reason, held = false)
    }

    // A skip or Live that can't move cancels a build (#618). The held feed
    // returns to its previous relationship with the other feed and plays on.
    fun cancelDelayBuild(): NativeDelayBuildEnd? {
        val build = delayPending ?: return null
        if (closed) return null
        val restore = restoreTarget(build)
        generation++
        val ended = endDelayBuild(build, restore, play = true) { restored ->
            ViewerStatus.DelayBuildCanceled(if (restored) DelayBuildCancel.OFFSET_UNCHANGED else DelayBuildCancel.OFFSET_UNKNOWN)
        } ?: return null
        statusMessage = ended.status
        return ended
    }

    private fun pollDelayBuild(build: DelayBuild) {
        fun current() = !closed && generation == build.generation && delayPending === build
        fun admitted() = current() && timingAdmitted(build.generation) && current()
        val heldSide = build.side.core()
        val peer = peerSide(build).core()
        if (!admitted()) { if (current()) failDelayBuild(build, DelayBuildStop.AuthorizationLost); return }
        val now = clockMs()
        val elapsed = try { Math.subtractExact(now, build.startedMs) } catch (_: ArithmeticException) { Long.MAX_VALUE }
        if (elapsed < 0) { failDelayBuild(build, DelayBuildStop.ClockMovedBackward); return }
        val heldValue = snapshot(build.held)
        val peerValue = snapshot(build.peer)
        if (!admitted()) { if (current()) failDelayBuild(build, DelayBuildStop.AuthorizationLost); return }
        build.resumeClockMs?.let { target ->
            val since = now - build.resumeStartedMs
            if (since < 0 || since >= DELAY_BUILD_RESUME_LIMIT_MS) { failDelayBuild(build, DelayBuildStop.NotResumed(heldSide)); return }
            if (delayBuildResumed(heldValue?.core(), target)) completeDelayBuild(build)
            return
        }
        val limit = try { Math.addExact((-build.movementMs).coerceAtLeast(0), DELAY_BUILD_SLACK_MS) }
            catch (_: ArithmeticException) { Long.MAX_VALUE }
        if (elapsed >= limit) { failDelayBuild(build, DelayBuildStop.PeerShort(peer)); return }
        if (heldValue == null || heldValue.playWhenReady || heldValue.playing || !(heldValue.live || heldValue.dynamic)) {
            failDelayBuild(build, DelayBuildStop.HeldChanged(heldSide)); return
        }
        if (peerValue == null || !peerValue.playWhenReady || (peerValue.live || peerValue.dynamic) != build.peerLive) {
            failDelayBuild(build, DelayBuildStop.PeerStopped(peer)); return
        }
        val position = heldValue.positionMs
        // Nothing is judged while the held feed buffers, as right after its
        // jump back into recorded history: its position may not be settled.
        if (heldValue.state != 3 || heldValue.playingAd || peerValue.state != 3 || peerValue.playingAd) return
        if (position != null && position < 0) { reanchorDelayBuild(build, heldValue); return }
        if (heldValue.contentTimeMs == null || position == null ||
            (if (build.peerLive) peerValue.contentTimeMs else peerValue.positionMs) == null) return
        val progress = buildProgress(build, heldValue, peerValue)
            ?: run { failDelayBuild(build, DelayBuildStop.ClockUnavailable); return }
        build.remainingMs = progress.needMs.coerceAtLeast(0)
        if (progress.needMs > 0) return
        // Enough has been built. Resume with a seek to where the held feed
        // belongs now, at most a poll past it, and play at once: the seek also
        // gives Media3's live speed control the built delay as its target, so
        // it does not play the feed faster to catch up (#618).
        val target = progress.resumeTargetMs
        val plan = nativeSeekPlan(heldValue, target)
        if (plan.outcome != NativeSeekOutcome.REQUESTED || plan.targetMs != target) {
            failDelayBuild(build, DelayBuildStop.TargetLeftWindow(heldSide)); return
        }
        val accepted = try { build.held.seekToMs(target) }
            catch (_: Exception) { NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE) }
        if (!current()) return
        if (accepted.outcome != NativeSeekOutcome.REQUESTED || accepted.targetMs != target ||
            !playing(build.held, true)) {
            if (current()) failDelayBuild(build, DelayBuildStop.ResumeRefused(heldSide))
            return
        }
        if (!current()) return
        build.resumeClockMs = progress.resumeClockMs
        build.resumeStartedMs = clockMs()
        build.remainingMs = 0
    }

    // The window slid past the held frame: a segment the recorder didn't cache
    // before it left, or the byte limit. Move the frame back inside; the
    // countdown grows by what was lost, so the offset is still exact.
    private fun reanchorDelayBuild(build: DelayBuild, heldValue: NativeTimingSnapshot) {
        val heldSide = build.side.core()
        val target = delayBuildReanchorTargetMs(heldValue.durationMs, build.reanchors.toLong()) ?: run {
            failDelayBuild(build, DelayBuildStop.HistoryRanOut(heldSide)); return
        }
        val plan = nativeSeekPlan(heldValue, target)
        val accepted = if (plan.outcome == NativeSeekOutcome.REQUESTED && plan.targetMs == target)
            try { build.held.seekToMs(target) } catch (_: Exception) { NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE) }
            else NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        if (closed || delayPending !== build) return
        if (accepted.outcome != NativeSeekOutcome.REQUESTED || accepted.targetMs != target) {
            failDelayBuild(build, DelayBuildStop.HistoryRanOut(heldSide)); return
        }
        build.reanchors++
        statusMessage = ViewerStatus.DelayBuildHistoryMoved(heldSide)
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
        delayPending?.takeIf { it.resumeClockMs != null }?.let(::completeDelayBuild)
        val build = delayPending
        if (busy && build == null) return NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE)
        // The held feed plans from its previous relationship with the other
        // feed, so the one seek that moves it also restores it.
        fun view(values: Map<NativeMixedSide, NativeTimingSnapshot?>) =
            if (build == null) values else restoredView(build, values)
        val began = generation
        if (!timingAdmitted(began)) return NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE)
        val sa = snapshot(a); val sb = snapshot(b)
        if (!timingAdmitted(began)) return NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE)
        val pre = view(mapOf(NativeMixedSide.A to sa, NativeMixedSide.B to sb))
        val start = pairMoveNext(null, PairMoveEvent.Start(movement, pre.core(), hold = true,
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
        var restored = false
        try {
            return moveHeldTogether(start, build, began) { restored = it }
        } finally {
            if (!restored) requestedAdjustmentValid = false
            lastDelayBuildEnd = NativeDelayBuildEnd(build.side, completed = false, restored = restored,
                canceled = true, status = ViewerStatus.DelayBuildCanceled(DelayBuildCancel.MOVED))
        }
    }

    private fun moveHeldTogether(start: PairMoveUpdate, build: DelayBuild?, began: Long,
        restored: (Boolean) -> Unit): NativePairSkipPlan {
        fun view(values: Map<NativeMixedSide, NativeTimingSnapshot?>) =
            if (build == null) values else restoredView(build, values)
        val before = if (build != null) ViewerStatus.DelayBuildCanceled(DelayBuildCancel.MOVED) else statusMessage
        val expected = began + 1
        fun current() = !closed && generation == expected && timingAdmitted(expected)
        var update = start
        fun adjustment() { update.adjustmentValid?.let { requestedAdjustmentValid = it } }
        var dispatching = false
        while (true) {
            val event = when (val action = update.action) {
                PairMoveAction.Hold -> if (!pause() || !timingAdmitted(expected)) PairMoveEvent.HoldRefused else {
                    val freshA = snapshot(a); val freshB = snapshot(b)
                    if (!current()) PairMoveEvent.Lost
                    else PairMoveEvent.Held(view(mapOf(NativeMixedSide.A to freshA, NativeMixedSide.B to freshB)).core())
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
    private fun resumeCanceledBuild(build: DelayBuild, restored: (Boolean) -> Unit): Boolean {
        val restore = restoreTarget(build)
        val position = snapshot(build.held)?.positionMs
        val moved = restore != null && (position == restore || run {
            val accepted = try { build.held.seekToMs(restore) }
                catch (_: Exception) { NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE) }
            accepted.outcome == NativeSeekOutcome.REQUESTED && accepted.targetMs == restore
        })
        restored(moved)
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
            canceled = endDelayBuild(build, null, play = false) { ViewerStatus.DelayBuildCanceled(DelayBuildCancel.MOVED) }?.takeIf { it.canceled }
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
        // A refusal judged while the pair was no longer admitted, and any
        // pause, keep their own wording.
        val shown = update.status != null && update.action.let { it is LiveCatchUpAction.Started ||
            it is LiveCatchUpAction.Finish && !it.pause } && recovery.lastCheck?.admitted == true
        canceled?.let { if (shown && current) statusMessage = statusMessage.afterCanceledBuild() }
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
        val revision = try { Math.addExact(lastTimingSettlement?.revision ?: 0L, 1L) }
            catch (_: ArithmeticException) { return }
        lastTimingSettlement = NativeTimingSettlement(revision, deltaMs)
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
        delayPending?.let { build ->
            lastDelayBuildEnd = NativeDelayBuildEnd(build.side, completed = false, restored = false, canceled = true,
                status = ViewerStatus.DelayBuildCanceled(DelayBuildCancel.COORDINATION_ENDED))
        }
        delayPending = null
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

// Back to live canceled a building delay before this status (#618).
private fun ViewerStatus.afterCanceledBuild(): ViewerStatus = when (this) {
    is ViewerStatus.CatchUpNotDispatched -> copy(canceledBuild = true)
    is ViewerStatus.CatchUpHoldRefused -> copy(canceledBuild = true)
    is ViewerStatus.CatchUpRefused -> copy(canceledBuild = true)
    is ViewerStatus.CatchUpRequested -> copy(canceledBuild = true)
    else -> this
}
