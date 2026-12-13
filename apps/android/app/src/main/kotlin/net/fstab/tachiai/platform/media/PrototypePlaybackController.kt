package net.fstab.tachiai.platform.media

import net.fstab.tachiai.core.FeedSide
import net.fstab.tachiai.core.LiveCatchUpAction
import net.fstab.tachiai.core.LiveCatchUpEvent
import net.fstab.tachiai.core.LiveCatchUpStep
import net.fstab.tachiai.core.PairMoveAction
import net.fstab.tachiai.core.PairMoveEvent
import net.fstab.tachiai.core.PairMoveKind
import net.fstab.tachiai.core.PlayAction
import net.fstab.tachiai.core.PlayEvent
import net.fstab.tachiai.core.PlayState
import net.fstab.tachiai.core.PlayStep
import net.fstab.tachiai.core.PlayUpdate
import net.fstab.tachiai.core.TransportCheck
import net.fstab.tachiai.core.ViewerStatus
import net.fstab.tachiai.core.ViewerStatusScope
import net.fstab.tachiai.core.ViewerTransportMode
import net.fstab.tachiai.core.pairMoveNext
import net.fstab.tachiai.core.playNext
import net.fstab.tachiai.core.liveCatchUpNext
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.rejoinReady
import net.fstab.tachiai.core.viewerStatusText
import net.fstab.tachiai.core.viewerTransportMode
import net.fstab.tachiai.core.viewerTransportModeStatus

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
            val attached = if (a === selected) NativeMixedSide.A else NativeMixedSide.B
            recovery = NativeLiveRecovery(listOf(attached to selected), clockMs,
                { !closed && members().any { current -> current === it } && admission(it) })
        }
        message = viewerTransportModeStatus(mode(), playingRequested)
    }

    // Play's steps are the shared core's (playNext, #1558). Ownership is
    // checked as it begins, also after a stale partner was retired, and again
    // once focus is held. Session destruction remains the owner's
    // responsibility: `onStaleLive` fails a live feed outside its window.
    fun play(onStaleLive: ((NativeMixedSide, NativePairMember) -> Boolean)? = null): Boolean {
        if (closed) return false
        // Explicit Play supersedes a recovery restoration even after the SDK
        // seek has settled and stopped advertising busy.
        transportGeneration++
        recoveryResume = null
        val original = NativeMixedSide.entries.associateWith(::member)
        fun admittedNow() = allowed() && members().all(::admitted)
        pair?.let { current ->
            return current.play(playAdmission = {
                pair === current && NativeMixedSide.entries.all { member(it) === original[it] } && admittedNow()
            }, onStaleLive = onStaleLive?.let { owner -> { stale ->
                pair === current && continuePlay(stale, original, owner)
            } })
        }
        return continuePlay(playNext(null, PlayEvent.Start(mode(), admittedNow(), busy, checkLiveWindow = true,
            isolates = onStaleLive != null)), original, onStaleLive)
    }

    // A single feed's Play, or a pair's from its stale feeds on.
    private fun continuePlay(first: PlayUpdate, original: Map<NativeMixedSide, NativePairMember?>,
        owner: ((NativeMixedSide, NativePairMember) -> Boolean)?): Boolean {
        val retired = mutableListOf<NativeMixedSide>()
        val update = drivePlay(first, object : NativePlayHost {
            override fun pause() = this@PrototypePlaybackController.pause()
            override fun read() = original.filterValues { it != null }
                .mapValues { (_, selected) -> selected?.let(::snapshot) }.core()
            override fun admit(state: PlayState) = when (state.step) {
                // Only a pair rechecks its transaction before these seeks.
                PlayStep.RESUME_ADMITTING -> PlayEvent.Admitted(current = true, admitted = true)
                PlayStep.ISOLATE_ADMITTING -> {
                    val side = state.stale[state.done.toInt()].native()
                    val selected = original[side]
                    val current = retired.isNotEmpty() || !closed && NativeMixedSide.entries.all { member(it) === original[it] }
                    PlayEvent.Admitted(current, current && allowed() && selected != null && member(side) === selected &&
                        admitted(selected))
                }
                else -> PlayEvent.Admitted(current = true, admitted = state.sides.all { side ->
                    val selected = original[side.native()]
                    selected != null && member(side.native()) === selected && allowed() && admitted(selected)
                })
            }
            override fun seek(state: PlayState, side: FeedSide, targetMs: Long): PlayEvent.Sought {
                val accepted = try { checkNotNull(original[side.native()]).seekToMs(targetMs) }
                    catch (_: Exception) { NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE) }
                return PlayEvent.Sought(accepted.outcome.core(), accepted.targetMs, current = true, admitted = true)
            }
            override val isolates get() = owner != null
            override fun isolate(state: PlayState, side: FeedSide): PlayEvent.Isolated {
                val stale = side.native()
                val continued = try { checkNotNull(owner)(stale, checkNotNull(original[stale])) } catch (_: Exception) { false }
                retired += stale
                val isolated = continued && allowed() && retired.all { member(it) == null } && NativeMixedSide.entries.all {
                    it.core() in state.stale || member(it) === original[it]
                }
                return PlayEvent.Isolated(isolated, remaining = members().isNotEmpty())
            }
            override fun focus() = try { acquireFocus() } catch (_: Exception) { false }
            override fun play(sides: List<FeedSide>) = sides.all { side -> original[side.native()]?.let { playing(it, true) } == true }
            override fun status(value: ViewerStatus) { message = value }
        })
        return when (val action = update.action) {
            PlayAction.Restart -> play(owner)
            is PlayAction.Finish -> action.played
            else -> false
        }
    }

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
        // Both ready outside an advertisement, the sibling plainly playing and
        // a live replacement within its window: the shared core's rule (#1495).
        fun ready(): Boolean {
            if (!admittedNow()) return false
            val target = snapshot(replacement)
            val peer = snapshot(sibling)
            if (!admittedNow() || !rejoinReady(target?.core(), peer?.core())) return false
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
        transaction.poll(object : NativeLiveRecoveryHost {
            // A settled feed that was playing resumes only while this restoration still owns it.
            override fun current(step: LiveCatchUpStep?) = when (step) {
                LiveCatchUpStep.RESUME_READING, LiveCatchUpStep.RESUME_FOCUSING, LiveCatchUpStep.RESUME_RECHECKING,
                LiveCatchUpStep.RESUME_PLAYING -> restore != null && !closed && recovery === transaction &&
                    recoveryResume === restore && transportGeneration == restore.generation &&
                    member(restore.side) === restore.member && members().size == 1
                else -> !closed && recovery === transaction
            }
            override fun focus() = try { acquireFocus() } catch (_: Exception) { false }
            override fun pause() { this@PrototypePlaybackController.pause() }
            override fun status(value: ViewerStatus) { message = value }
        })
        if (!transaction.busy && recoveryResume === restore) recoveryResume = null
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

    // The steps are the shared core's (liveCatchUpNext, #1299).
    fun catchUp(side: NativeMixedSide): NativeSeekPlan {
        if (closed) return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        pair?.let { return it.catchUp(side) }
        val selected = member(side)
        val transaction = recovery
        if (selected == null || transaction == null) {
            liveCatchUpNext(null, LiveCatchUpEvent.Start(side.core(), listOf(side.core()), busy, available = false,
                canceledBuild = null, check = TransportCheck(current = true, admitted = true, elapsedMs = 0)))
                .status?.let { message = it }
            return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        }
        val began = transportGeneration
        fun current() = !closed && recovery === transaction && member(side) === selected && transportGeneration == began
        val update = transaction.start(side, busy, available = true, canceledBuild = null,
            host = object : NativeLiveRecoveryHost {
                override fun current(step: LiveCatchUpStep?) = current()
                override fun focus() = try { acquireFocus() } catch (_: Exception) { false }
                override fun pause() { this@PrototypePlaybackController.pause() }
                override fun status(value: ViewerStatus) { message = value }
            })
        if (!current()) return NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        val action = update.action
        recoveryResume = if (action is LiveCatchUpAction.Started && update.state.resume)
            RecoveryResume(side, selected, began) else null
        return when (action) {
            is LiveCatchUpAction.Started -> action.plan.native()
            is LiveCatchUpAction.Finish -> action.plan.native()
            else -> NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE)
        }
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
