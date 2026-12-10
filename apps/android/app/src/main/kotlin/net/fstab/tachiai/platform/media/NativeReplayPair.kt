package net.fstab.tachiai.platform.media

import net.fstab.tachiai.core.ReplayAlignmentOutcome
import net.fstab.tachiai.core.ViewerStatus
import net.fstab.tachiai.core.ViewerStatusScope
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.settleExpired
import net.fstab.tachiai.core.viewerStatusText

internal interface NativePairMember : AutoCloseable {
    fun timingSnapshot(): NativeTimingSnapshot?
    fun diagnosticSnapshot(): NativePlaybackDiagnosticSnapshot? = null
    fun timelineEvidence(): NativeTimelineEvidence? = null
    fun qualitySnapshot(): NativeQualitySnapshot? = null
    fun setQualityPreferences(preferences: NativeQualityPreferences): Boolean = false
    fun seekToMs(targetMs: Long): NativeSeekPlan
    fun seekLiveDefault(): NativeSeekPlan = NativeSeekPlan(NativeSeekOutcome.UNSUPPORTED)
    fun setTimingPlaying(playing: Boolean): Boolean
    fun setVolume(volume: Float): Boolean
}

// Provider-independent, foreground diagnostic transaction. No source/auth data.
internal class NativeReplayPair(
    val a: NativePairMember,
    val b: NativePairMember,
    private val acquireFocus: () -> Boolean,
    private val releaseFocus: () -> Unit,
    private val clockMs: () -> Long = { System.nanoTime() / 1_000_000 },
) : AutoCloseable {
    // The developer pair's status; the shared core words it (#991).
    var statusMessage: ViewerStatus = ViewerStatus.Prepared
        private set
    val status: String get() = viewerStatusText(statusMessage).render()
    var requestedOffsetMs = 0L
        private set
    var busy = false
        private set
    var cleanupFailed = false
        private set
    private var closed = false
    private var pending: NativePairPlan? = null
    private var startedMs = 0L
    private var resume = false

    private fun playing(member: NativePairMember, value: Boolean): Boolean =
        try { member.setTimingPlaying(value) } catch (_: Exception) { false }
    private fun seek(member: NativePairMember, target: Long): NativeSeekPlan =
        try { member.seekToMs(target) } catch (_: Exception) { NativeSeekPlan(NativeSeekOutcome.UNAVAILABLE) }

    fun pause() {
        if (closed) return
        pending = null
        busy = false
        resume = false
        val pa = playing(a, false)
        val pb = playing(b, false)
        statusMessage = if (pa && pb) ViewerStatus.Paused else ViewerStatus.PauseRefused(ViewerStatusScope.PAIR)
    }

    fun focusLost() {
        if (closed) return
        pause()
        statusMessage = ViewerStatus.FocusLost(ViewerStatusScope.PAIR, held = true)
    }

    fun play(): Boolean {
        if (closed || busy) return false
        val sa = a.timingSnapshot()
        val sb = b.timingSnapshot()
        if (sa == null || sb == null || sa.state != 3 || sb.state != 3 || sa.playingAd || sb.playingAd) {
            statusMessage = ViewerStatus.NotReadyForPlay(ViewerStatusScope.PAIR)
            return false
        }
        val focused = try { acquireFocus() } catch (_: Exception) { false }
        if (!focused) { pause(); statusMessage = ViewerStatus.ReplayFocusDenied; return false }
        val pa = playing(a, true)
        val pb = playing(b, true)
        if (!pa || !pb) { pause(); statusMessage = ViewerStatus.ReplayPlayRefused; return false }
        statusMessage = ViewerStatus.ReplayPlayRequested
        return true
    }

    fun align(offsetMs: Long, anchorMs: Long? = null): NativePairPlan {
        if (closed || busy) return NativePairPlan(NativePairOutcome.UNAVAILABLE)
        val sa = a.timingSnapshot()
        val sb = b.timingSnapshot()
        val plan = nativeReplayPairPlan(sa, sb, offsetMs, anchorMs)
        if (plan.outcome != NativePairOutcome.REQUESTED) { statusMessage = ViewerStatus.ReplayAlignmentRefused(ReplayAlignmentOutcome.valueOf(plan.outcome.name)); return plan }
        val wasPlaying = sa?.playWhenReady == true && sb?.playWhenReady == true
        val heldA = playing(a, false)
        val heldB = playing(b, false)
        if (!heldA || !heldB) { pause(); statusMessage = ViewerStatus.ReplayHoldRefused; return NativePairPlan(NativePairOutcome.UNAVAILABLE) }
        val pa = seek(a, checkNotNull(plan.aMs))
        val pb = seek(b, checkNotNull(plan.bMs))
        val accepted = setOf(NativeSeekOutcome.REQUESTED, NativeSeekOutcome.NO_CHANGE)
        if (pa.outcome !in accepted || pb.outcome !in accepted) {
            pause(); statusMessage = ViewerStatus.ReplayPartialSeekRefused
            return NativePairPlan(NativePairOutcome.UNAVAILABLE)
        }
        requestedOffsetMs = offsetMs
        pending = plan
        busy = true
        resume = wasPlaying
        startedMs = clockMs()
        statusMessage = ViewerStatus.ReplayHolding
        return plan
    }

    fun poll() {
        if (closed) return
        val plan = pending ?: return
        val elapsed = clockMs() - startedMs
        if (settleExpired(elapsed)) {
            pause(); statusMessage = ViewerStatus.ReplaySeekTimedOut
        } else if (nativePairSettled(plan, a.timingSnapshot(), b.timingSnapshot())) {
            val shouldResume = resume
            pending = null
            busy = false
            resume = false
            statusMessage = ViewerStatus.ReplayObserved
            if (shouldResume) play()
        }
    }

    override fun close() {
        if (closed) return
        pause()
        closed = true
        // Attempt every cleanup even if one platform/member operation throws.
        for (cleanup in listOf<() -> Unit>({ a.close() }, { b.close() }, releaseFocus)) {
            try { cleanup() } catch (_: Exception) { cleanupFailed = true }
        }
        statusMessage = ViewerStatus.Stopped(cleanupFailed)
    }
}
