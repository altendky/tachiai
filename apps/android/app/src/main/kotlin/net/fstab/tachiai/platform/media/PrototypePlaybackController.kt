package net.fstab.tachiai.platform.media

import net.fstab.tachiai.core.PairMoveAction
import net.fstab.tachiai.core.PairMoveEvent
import net.fstab.tachiai.core.PairMoveKind
import net.fstab.tachiai.core.ViewerStatus
import net.fstab.tachiai.core.ViewerStatusScope
import net.fstab.tachiai.core.ViewerTransportMode
import net.fstab.tachiai.core.pairMoveNext
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.viewerStatusText
import net.fstab.tachiai.core.viewerTransportMode
import net.fstab.tachiai.core.viewerTransportModeStatus
import net.fstab.tachiai.core.viewerTransportPlaying

// Presentation transport over independently prepared slots. Sessions and shared
// focus are borrowed: only the Activity may end those lifetimes. Attaching a
// member means its provider-page pause/startup checks have already succeeded.
internal class PrototypePlaybackController(
    private val acquireFocus: () -> Boolean,
    private val clockMs: () -> Long = { System.nanoTime() / 1_000_000 },
    private val admission: (NativePairMember) -> Boolean = { true },
    private val playAllowed: () -> Boolean = { true },
    private val singleFeed: Boolean = false,
) : AutoCloseable {
    private var a: NativePairMember? = null
    private var b: NativePairMember? = null
    private var closed = false
    private var message: ViewerStatus = ViewerStatus.NoPlayableFeeds
    private var recovery: NativeLiveRecovery? = null
    private var transportGeneration = 0L
    private data class RecoveryResume(val side: NativeMixedSide, val member: NativePairMember, val generation: Long)
    private var recoveryResume: RecoveryResume? = null
    private var coordinationLost = false
    var pair: NativeMixedPair? = null
        private set
    // The Status panel's line; the shared core words it (#991).
    val statusMessage: ViewerStatus get() = pair?.statusMessage ?: message
    val status: String get() = viewerStatusText(statusMessage).render()
    val busy: Boolean get() = pair?.busy == true || recovery?.busy == true
    val playingRequested: Boolean get() = members().any { snapshot(it)?.playWhenReady == true }

    fun member(side: NativeMixedSide): NativePairMember? = if (side == NativeMixedSide.A) a else b
    private fun members(): List<NativePairMember> = listOfNotNull(a, b)
    // The shared core's rule (UX-027): a pair's controller while both members
    // are attached, otherwise this single-feed one over the attached member.
    private fun mode(): ViewerTransportMode = viewerTransportMode(!singleFeed, a != null, b != null)
    private fun snapshot(member: NativePairMember): NativeTimingSnapshot? =
        try { member.timingSnapshot() } catch (_: Exception) { null }
    private fun playing(member: NativePairMember, requested: Boolean): Boolean =
        try { member.setTimingPlaying(requested) } catch (_: Exception) { false }

    fun setMember(side: NativeMixedSide, member: NativePairMember?) {
        if (closed || this.member(side) === member) return
        transportGeneration++
        recoveryResume = null
        recovery?.cancel()
        recovery = null
        // Do not close the old pair: it owns members in historical callers.
        // Detach cancels pending restores without pausing the surviving feed.
        if (pair != null) coordinationLost = true
        pair?.detach()
        pair = null
        this.member(side)?.let { playing(it, false) }
        if (side == NativeMixedSide.A) a = member else b = member
        val preparedA = a
        val preparedB = b
        if (preparedA != null && preparedB != null) {
            pair = NativeMixedPair(preparedA, preparedB, acquireFocus, {}, clockMs,
                requireCurrentLiveWindowOnPlay = true,
                initialAdjustmentValid = !coordinationLost,
                // A joining feed waits for rejoin or Play while its sibling plays on (#737).
                initialStatus = viewerTransportModeStatus(mode(), playingRequested),
                admission = { !closed && members().any { current -> current === it } && admission(it) })
        } else members().singleOrNull()?.let { selected ->
            recovery = NativeLiveRecovery(listOf(selected), clockMs,
                { !closed && members().any { current -> current === it } && admission(it) })
        }
        message = viewerTransportModeStatus(mode(), playingRequested)
    }

    fun play(onStaleLive: ((NativeMixedSide, NativePairMember) -> Boolean)? = null): Boolean {
        if (closed) return false
        // Explicit Play supersedes a recovery restoration even after the SDK
        // seek has settled and stopped advertising busy.
        transportGeneration++
        recoveryResume = null
        // Recheck ownership at the transport boundary, including after retiring
        // a stale partner. Session destruction remains the owner's responsibility.
        if (!allowed() || members().any { !admitted(it) }) { pause(); return false }
        val original = NativeMixedSide.entries.associateWith(::member)
        pair?.let { current ->
            return current.play(playAdmission = {
                pair === current && NativeMixedSide.entries.all { member(it) === original[it] } &&
                    allowed() && members().all(::admitted)
            }, onStaleLive = onStaleLive?.let { owner -> { sides ->
                pair === current && isolateStale(sides, original, owner)
            } })
        }
        if (busy && !pause()) return false
        val selected = members().singleOrNull()
        if (selected == null) { message = ViewerStatus.NoPlayableFeeds; return false }
        val side = if (a === selected) NativeMixedSide.A else NativeMixedSide.B
        val value = snapshot(selected)
        if (value == null || value.state != 3 || value.playingAd) {
            message = ViewerStatus.NotReadyForPlay(FEED)
            return false
        }
        // #618: a feed paused past its oldest recorded point resumes there.
        var resumed: NativeOldestResumePlan? = null
        if (value.live || value.dynamic) {
            val position = value.positionMs
            val duration = value.durationMs
            if (position == null || duration == null || duration <= 0 || position !in 0..duration)
                resumed = nativeOldestResumePlan(mapOf(side to value))
            resumed?.targets?.single()?.let { target ->
                val accepted = try { selected.seekToMs(target.targetMs) }
                    catch (_: Exception) { NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE) }
                if (accepted.outcome != NativeSeekOutcome.REQUESTED || accepted.targetMs != target.targetMs) {
                    val held = pause()
                    message = ViewerStatus.OldestResumeRefused(FEED, held)
                    return false
                }
            }
            if (resumed == null && (position == null || duration == null || duration <= 0 || position !in 0..duration)) {
                if (onStaleLive != null) return isolateStale(
                    setOf(side), original, onStaleLive)
                val held = pause()
                message = ViewerStatus.PlayStaleLive(FEED, held)
                return false
            }
        }
        val focused = try { acquireFocus() } catch (_: Exception) { false }
        if (!focused || member(side) !== selected ||
            !allowed() || !admitted(selected)) {
            pause(); message = ViewerStatus.PlayDenied(FEED); return false
        }
        if (!playing(selected, true)) {
            val held = pause()
            message = ViewerStatus.PlayRefused(FEED, held)
            return false
        }
        message = resumed?.let { ViewerStatus.OldestResumed(nativeOldestResumeNotice(it, pair = false)) } ?: playingMessage()
        return true
    }

    private fun playingMessage(): ViewerStatus = viewerTransportPlaying(mode())

    private fun admitted(member: NativePairMember): Boolean =
        try { !closed && admission(member) } catch (_: Exception) { false }
    private fun allowed(): Boolean = try { !closed && playAllowed() } catch (_: Exception) { false }

    // Join only a newly prepared slot. The healthy peer keeps its exact SDK
    // transport and buffered point, even when its live window has moved past
    // that point. This is not permission for ordinary Play on a stale held feed.
    fun rejoin(side: NativeMixedSide, replacement: NativePairMember, sibling: NativePairMember): Boolean {
        val siblingSide = if (side == NativeMixedSide.A) NativeMixedSide.B else NativeMixedSide.A
        if (closed || busy || replacement === sibling || member(side) !== replacement || member(siblingSide) !== sibling)
            return false
        val originalPair = pair
        val began = ++transportGeneration
        recoveryResume = null
        recovery?.cancel()
        fun current() = !closed && transportGeneration == began && pair === originalPair && !busy &&
            member(side) === replacement && member(siblingSide) === sibling
        fun admittedNow() = current() && allowed() && admitted(replacement) && admitted(sibling) && current()
        fun ready(): Boolean {
            if (!admittedNow()) return false
            val target = snapshot(replacement)
            val peer = snapshot(sibling)
            if (!admittedNow() || target == null || peer == null || target.state != 3 || target.playingAd ||
                peer.state != 3 || peer.playingAd || !peer.playing || !peer.playWhenReady) return false
            if (target.live || target.dynamic) {
                val position = target.positionMs
                val duration = target.durationMs
                if (position == null || duration == null || duration <= 0 || position !in 0..duration) return false
            }
            return current()
        }
        if (!ready()) return false
        val focused = try { acquireFocus() } catch (_: Exception) { false }
        if (!focused || !ready()) return false
        // No paired Play/Pause fallback: even a target refusal cannot interrupt
        // the sibling that the user has kept watching during this preparation.
        val accepted = playing(replacement, true)
        if (!accepted || !admittedNow()) {
            // A newer command can retain this SDK member. Roll back only while
            // this exact rejoin still owns transport, never a newer Play/seek.
            if (current()) playing(replacement, false)
            return false
        }
        message = ViewerStatus.FeedRejoined
        pair?.rejoined(message)
        return true
    }

    private fun isolateStale(sides: Set<NativeMixedSide>, original: Map<NativeMixedSide, NativePairMember?>,
        owner: (NativeMixedSide, NativePairMember) -> Boolean): Boolean {
        if (closed || NativeMixedSide.entries.any { member(it) !== original[it] }) return false
        val stale = sides.mapNotNull { side -> original[side]?.let { side to it } }
        for ((side, selected) in stale) {
            if (!allowed() || member(side) !== selected || !admitted(selected)) { pause(); return false }
            val continued = try { owner(side, selected) } catch (_: Exception) { false }
            if (!continued || !allowed() || member(side) != null || NativeMixedSide.entries.any {
                it !in sides && member(it) !== original[it]
            }) {
                if (!closed) pause()
                return false
            }
        }
        if (sides.any { member(it) != null }) { pause(); return false }
        return !closed && members().isNotEmpty() && play(owner)
    }

    fun pause(): Boolean {
        if (closed) return false
        transportGeneration++
        recoveryResume = null
        pair?.let { return it.pause() }
        recovery?.cancel()
        var accepted = true
        members().forEach { if (!playing(it, false)) accepted = false }
        message = if (accepted) ViewerStatus.Paused else ViewerStatus.PauseRefused(FEED)
        return accepted
    }

    fun focusLost() {
        if (closed) return
        transportGeneration++
        recoveryResume = null
        pair?.let { it.focusLost(); return }
        val held = pause()
        message = ViewerStatus.FocusLost(FEED, held)
    }

    fun poll() {
        if (closed) return
        pair?.let { it.poll(); return }
        val transaction = recovery ?: return
        val restore = recoveryResume
        val result = transaction.poll()
        if (closed || recovery !== transaction) return
        when (result.state) {
            NativeLiveRecoveryPollState.SETTLED -> {
                message = ViewerStatus.CatchUpSettled(FEED)
                if (restore != null) resumeRecoveredFeed(transaction, restore)
            }
            NativeLiveRecoveryPollState.TIMED_OUT -> message = ViewerStatus.CatchUpTimedOut(FEED, result.held == true)
            NativeLiveRecoveryPollState.ADMISSION_LOST -> message = ViewerStatus.CatchUpAuthorizationLost(FEED, result.held == true)
            else -> Unit
        }
        if (!transaction.busy && recoveryResume === restore) recoveryResume = null
    }

    private fun resumeRecoveredFeed(transaction: NativeLiveRecovery, restore: RecoveryResume) {
        fun current() = !closed && recovery === transaction && recoveryResume === restore &&
            transportGeneration == restore.generation && member(restore.side) === restore.member &&
            members().size == 1
        fun ready(): Boolean {
            if (!current() || !admitted(restore.member)) return false
            val value = snapshot(restore.member) ?: return false
            val position = value.positionMs
            val duration = value.durationMs
            return current() && admitted(restore.member) && current() && value.state == 3 &&
                !value.playing && !value.playWhenReady && !value.playingAd && value.live &&
                position != null && duration != null && duration > 0 && position in 0..duration
        }
        fun refuse() {
            if (current()) { pause(); message = ViewerStatus.BackToLiveCannotResume }
        }
        if (!ready()) { refuse(); return }
        val focused = try { acquireFocus() } catch (_: Exception) { false }
        if (!current()) return
        if (!focused || !ready()) { refuse(); return }
        val accepted = playing(restore.member, true)
        if (!current()) return
        if (!accepted || !admitted(restore.member)) { refuse(); return }
        if (current()) message = ViewerStatus.BackToLiveRequested
    }

    fun setVolume(side: NativeMixedSide, volume: Float): Boolean {
        if (closed || !volume.isFinite() || volume !in 0f..1f) return false
        val selected = member(side) ?: return true
        return try { selected.setVolume(volume) } catch (_: Exception) { false }
    }

    fun shiftRelative(deltaMs: Long): NativeSeekPlan {
        if (!closed) pair?.let { return it.shiftRelative(deltaMs) }
        message = ViewerStatus.TimingUnpaired
        return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
    }

    fun alignRelative(deltaMs: Long, requestedDeltaMs: Long = deltaMs): NativeSeekPlan {
        if (!closed) pair?.let { return it.alignRelative(deltaMs, requestedDeltaMs) }
        message = ViewerStatus.MarkUnpaired
        return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
    }

    // Skip/scrub, replay or live (#655, #660). A pair moves both feeds
    // together; a selected pair missing one feed does not move the other
    // alone, which would lose their offset. A single feed seeks directly and keeps its play state.
    fun seekTogether(deltaMs: Long): NativePairSkipPlan {
        if (closed) return NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE)
        pair?.let { return it.seekTogether(deltaMs) }
        return seekSingle(PairMoveKind.Skip(deltaMs))
    }

    // Live (user, 2026-11-25): a pair moves to the nearer live point keeping
    // its offset, or each live feed to its own when a feed outside its window
    // can't come back that way; a single feed moves to its live point, from
    // behind its window too (#660).
    fun goLive(): NativePairSkipPlan {
        if (closed) return NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE)
        pair?.let { return it.goLive() }
        return seekSingle(PairMoveKind.Live)
    }

    // Start over with a live feed (user, 2026-12-02): only replays move back
    // to their start; a live feed stays where it is.
    fun startOverReplays(): NativePairSkipPlan {
        if (closed) return NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE)
        pair?.let { return it.startOverReplays() }
        return seekSingle(PairMoveKind.ReplayStart)
    }

    // The move's steps are the shared core's (pairMoveNext, #1299): a single
    // feed is sought without a hold.
    private fun seekSingle(movement: PairMoveKind): NativePairSkipPlan {
        val selected = members().singleOrNull()
        val side = if (selected == null) null else if (a === selected) NativeMixedSide.A else NativeMixedSide.B
        if (!singleFeed || selected == null || side == null)
            return NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE,
                blockedBy = NativeMixedSide.entries.firstOrNull { member(it) == null })
        if (busy || !admitted(selected)) return NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE)
        var update = pairMoveNext(null, PairMoveEvent.Start(movement, mapOf(side to snapshot(selected)).core(),
            hold = false, delayBuilding = false, adjustmentValid = true))
        while (true) {
            val event = when (val action = update.action) {
                is PairMoveAction.Seek ->
                    if (closed || member(side) !== selected || !admitted(selected)) PairMoveEvent.Lost else {
                        val accepted = try { selected.seekToMs(action.targetMs) }
                            catch (_: Exception) { NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE) }
                        PairMoveEvent.Sought(accepted.outcome.core(), accepted.targetMs)
                    }
                is PairMoveAction.Finish -> {
                    action.outcome.status?.let { message = it }
                    return action.outcome.plan.native()
                }
                else -> return NativePairSkipPlan(NativeSeekOutcome.UNAVAILABLE)
            }
            update = pairMoveNext(update.state, event)
        }
    }

    fun catchUpPlan(side: NativeMixedSide): NativeSeekPlan {
        // Back to live stays offered while a pair builds delay, and cancels it (#618).
        if (closed || busy && pair?.delayBuild == null) return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        pair?.let { return it.catchUpPlan(side) }
        val selected = member(side) ?: return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        return recovery?.plan(selected) ?: NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
    }

    fun catchUp(side: NativeMixedSide): NativeSeekPlan {
        if (closed) return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        pair?.let { return it.catchUp(side) }
        if (busy) {
            message = ViewerStatus.CatchUpBusy
            return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        }
        val selected = member(side)
        val transaction = recovery
        if (selected == null || transaction == null) {
            message = ViewerStatus.CatchUpNeedsLiveFeed
            return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        }
        val began = transportGeneration
        val original = snapshot(selected)
        if (closed || recovery !== transaction || member(side) !== selected || transportGeneration != began)
            return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        val resume = original?.let { it.state == 3 && it.playing && it.playWhenReady && !it.playingAd } == true
        val result = transaction.start(selected)
        if (closed || recovery !== transaction || member(side) !== selected || transportGeneration != began)
            return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        recoveryResume = if (resume && result.state == NativeLiveRecoveryStartState.STARTED)
            RecoveryResume(side, selected, began) else null
        when (result.state) {
            NativeLiveRecoveryStartState.PREFLIGHT_REFUSED, NativeLiveRecoveryStartState.RECHECK_REFUSED ->
                message = ViewerStatus.CatchUpNotDispatched(result.plan.outcome.core(), canceledBuild = false)
            NativeLiveRecoveryStartState.HOLD_REFUSED -> message = ViewerStatus.CatchUpHoldRefused(FEED, canceledBuild = false)
            NativeLiveRecoveryStartState.DISPATCH_REFUSED ->
                message = ViewerStatus.CatchUpRefused(FEED, result.held == true, canceledBuild = false)
            NativeLiveRecoveryStartState.STARTED -> message = ViewerStatus.CatchUpRequested(canceledBuild = false)
        }
        return result.plan
    }

    override fun close() {
        if (closed) return
        pause()
        recovery?.cancel()
        recovery = null
        pair?.detach()
        pair = null
        a = null
        b = null
        closed = true
        message = ViewerStatus.Stopped(cleanupFailed = false)
    }
}

private val FEED = ViewerStatusScope.FEED
