package net.fstab.tachiai.platform.media

import net.fstab.tachiai.core.oldestResumeNoticeText
import net.fstab.tachiai.core.render

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NativeLiveRewindTest {
    // A live window of 180 s, playing 10 s behind its end (the live point).
    private val live = NativeTimingSnapshot(170_000, 180_000, 190_000, 10_000, 1_000_000, 170_000,
        true, true, true, true, false, false, false, 3, 1f)

    @Test fun `span keeps the floor, grows with the delay and stops at the cap`() {
        // Floor: the provider window plus 2 minutes.
        assertEquals(180_000L, liveRewindSpanMs(60_000, 0))
        assertEquals(180_000L, liveRewindSpanMs(60_000, 150_000))
        assertEquals(150_000L, liveRewindSpanMs(30_000, 6_000))
        // Growth: the distance behind live plus 30 s.
        assertEquals(230_000L, liveRewindSpanMs(60_000, 200_000))
        assertEquals(330_000L, liveRewindSpanMs(30_000, 300_000))
        // Cap: a 6:00 delay plus its margin, however far behind the feed is.
        assertEquals(390_000L, liveRewindSpanMs(60_000, 360_000))
        assertEquals(390_000L, liveRewindSpanMs(60_000, 3_600_000))
        // Never shorter than the provider's own window.
        assertEquals(600_000L, liveRewindSpanMs(600_000, 0))
        // Nonsense inputs are bounded.
        assertEquals(180_000L, liveRewindSpanMs(60_000, -5))
        assertEquals(390_000L, liveRewindSpanMs(Long.MIN_VALUE, Long.MAX_VALUE))
    }

    @Test fun `behind live prefers the continuous live offset`() {
        assertEquals(12_000L, nativeBehindLiveMs(12_000, 180_000, 170_000))
        assertEquals(10_000L, nativeBehindLiveMs(null, 180_000, 170_000))
        assertEquals(200_000L, nativeBehindLiveMs(null, 180_000, -20_000))
        assertNull(nativeBehindLiveMs(null, null, 170_000))
        assertNull(nativeBehindLiveMs(null, 0, 0))
        assertNull(nativeBehindLiveMs(null, 180_000, 190_000))
    }

    @Test fun `delay excludes the player's normal live latency`() {
        assertEquals(0L, nativeLiveDelayMs(live))
        val held = live.copy(positionMs = 50_000, liveOffsetMs = 130_000)
        assertEquals(120_000L, nativeLiveDelayMs(held))
        assertEquals(240_000L, nativeLiveDelayRoomMs(held))
        // Without the live offset, the default position is the live point.
        assertEquals(120_000L, nativeLiveDelayMs(held.copy(liveOffsetMs = null)))
        assertNull(nativeLiveDelayMs(live.copy(live = false, dynamic = false)))
        assertNull(nativeLiveDelayRoomMs(live.copy(live = false, dynamic = false)))
    }

    @Test fun `a delay past six minutes is refused, forward movement never is`() {
        val held = live.copy(positionMs = 50_000, liveOffsetMs = 130_000) // 2:00 delay
        assertFalse(nativeLiveDelayExceeded(held, -240_000))
        assertTrue(nativeLiveDelayExceeded(held, -240_001))
        assertFalse(nativeLiveDelayExceeded(held, 60_000))
        assertTrue(nativeLiveDelayExceeded(held, Long.MIN_VALUE))
        val atLimit = live.copy(positionMs = 0, liveOffsetMs = 370_000)
        assertTrue(nativeLiveDelayExceeded(atLimit, -1))
        assertFalse(nativeLiveDelayExceeded(live.copy(live = false, dynamic = false), -3_600_000))
    }

    @Test fun `a lone feed paused past its oldest point resumes just inside the window`() {
        val stale = live.copy(positionMs = -20_000, liveOffsetMs = 400_000)
        val plan = checkNotNull(nativeOldestResumePlan(mapOf(NativeMixedSide.A to stale)))
        assertEquals(listOf(NativeOldestResumeTarget(NativeMixedSide.A, LIVE_OLDEST_RESUME_MARGIN_MS)), plan.targets)
        assertTrue(plan.keepsOffset)
        assertEquals(setOf(NativeMixedSide.A), plan.stale)
        assertEquals("The feed passed the oldest recorded point while paused, so playback resumed there.",
            oldestResumeNoticeText(nativeOldestResumeNotice(plan, pair = false)).render())
        // A very short window resumes in its middle.
        val short = stale.copy(durationMs = 6_000)
        assertEquals(3_000L, nativeOldestResumePlan(mapOf(NativeMixedSide.A to short))!!.targets.single().targetMs)
    }

    @Test fun `a pair moves together and keeps its offset when both can`() {
        val a = live.copy(positionMs = -20_000)
        val b = live.copy(positionMs = 40_000)
        val plan = checkNotNull(nativeOldestResumePlan(mapOf(NativeMixedSide.A to a, NativeMixedSide.B to b)))
        assertTrue(plan.keepsOffset)
        assertEquals(listOf(NativeOldestResumeTarget(NativeMixedSide.A, 5_000), NativeOldestResumeTarget(NativeMixedSide.B, 65_000)),
            plan.targets)
        assertEquals("A passed the oldest recorded point while paused, so playback resumed there.",
            oldestResumeNoticeText(nativeOldestResumeNotice(plan, pair = true)).render())
        // Both stale: the further one sets the movement.
        val both = checkNotNull(nativeOldestResumePlan(mapOf(NativeMixedSide.A to a, NativeMixedSide.B to b.copy(positionMs = -2_000))))
        assertEquals(listOf(5_000L, 23_000L), both.targets.map { it.targetMs })
        assertEquals("Both feeds passed the oldest recorded point while paused, so playback resumed there.",
            oldestResumeNoticeText(nativeOldestResumeNotice(both, pair = true)).render())
    }

    @Test fun `a pair whose other feed cannot move as far moves only the stale feed`() {
        val a = live.copy(positionMs = -20_000)
        val b = live.copy(positionMs = 170_000)
        val plan = checkNotNull(nativeOldestResumePlan(mapOf(NativeMixedSide.A to a, NativeMixedSide.B to b)))
        assertFalse(plan.keepsOffset)
        assertEquals(listOf(NativeOldestResumeTarget(NativeMixedSide.A, 5_000)), plan.targets)
        assertEquals("A passed the oldest recorded point while paused, so playback resumed there; the offset was not kept.",
            oldestResumeNoticeText(nativeOldestResumeNotice(plan, pair = true)).render())
    }

    @Test fun `nothing to resume or nothing repairable returns no plan`() {
        assertNull(nativeOldestResumePlan(mapOf(NativeMixedSide.A to live)))
        val stale = live.copy(positionMs = -20_000)
        for (unrepairable in listOf(stale.copy(seekable = false), stale.copy(state = 2), stale.copy(playingAd = true),
            stale.copy(durationMs = null), stale.copy(live = false, dynamic = false)))
            assertNull(nativeOldestResumePlan(mapOf(NativeMixedSide.A to unrepairable)))
        // A partner ahead of its window end, or unknown, is not repaired here.
        assertNull(nativeOldestResumePlan(mapOf(NativeMixedSide.A to stale, NativeMixedSide.B to live.copy(positionMs = 190_000))))
        assertNull(nativeOldestResumePlan(mapOf(NativeMixedSide.A to stale, NativeMixedSide.B to live.copy(positionMs = null))))
    }

    @Test fun `a playing feed behind its window resumes at the oldest point only after it has played`() {
        assertEquals(NativeStaleLiveResume.Oldest(LIVE_OLDEST_RESUME_MARGIN_MS),
            nativeStaleLiveResume(-350, -304, 32_000, playWhenReady = true, playingAd = false, playedSinceSeek = true))
        assertEquals(NativeStaleLiveResume.Oldest(3_000),
            nativeStaleLiveResume(-350, -304, 6_000, playWhenReady = true, playingAd = false, playedSinceSeek = true))
        assertEquals(NativeStaleLiveResume.LiveDefault,
            nativeStaleLiveResume(-1_000, -1_000, 32_000, playWhenReady = true, playingAd = false, playedSinceSeek = false))
        // Paused, in an ad, still loaded or still inside the window: nothing to do.
        assertNull(nativeStaleLiveResume(-350, -304, 32_000, playWhenReady = false, playingAd = false, playedSinceSeek = true))
        assertNull(nativeStaleLiveResume(-350, -304, 32_000, playWhenReady = true, playingAd = true, playedSinceSeek = true))
        assertNull(nativeStaleLiveResume(-350, 1_000, 32_000, playWhenReady = true, playingAd = false, playedSinceSeek = true))
        assertNull(nativeStaleLiveResume(0, 0, 32_000, playWhenReady = true, playingAd = false, playedSinceSeek = true))
        assertNull(nativeStaleLiveResume(-350, null, 32_000, playWhenReady = true, playingAd = false, playedSinceSeek = true))
        assertNull(nativeStaleLiveResume(-350, -304, null, playWhenReady = true, playingAd = false, playedSinceSeek = true))
    }

    // #895: Twitch's 32 s window slides 6 s per playlist refresh while a feed
    // resumed at the oldest point is still loading it. It must not be sent
    // back to the same margin forever.
    @Test fun `a window that slides while the resumed feed buffers does not loop at the oldest point`() {
        val durationMs = 32_000L
        var positionMs = -350L
        var bufferedMs = -304L
        var playedSinceSeek = true
        val resumes = mutableListOf<NativeStaleLiveResume>()
        repeat(20) {
            when (val resume = nativeStaleLiveResume(positionMs, bufferedMs, durationMs, true, false, playedSinceSeek)) {
                null -> Unit
                is NativeStaleLiveResume.Oldest -> { resumes += resume; positionMs = resume.targetMs; playedSinceSeek = false }
                NativeStaleLiveResume.LiveDefault -> { resumes += resume; positionMs = durationMs - 6_000; playedSinceSeek = false }
            }
            // Nothing loads while the window slides by one refresh.
            positionMs -= 6_000
            bufferedMs = positionMs
        }
        assertEquals(NativeStaleLiveResume.Oldest(LIVE_OLDEST_RESUME_MARGIN_MS), resumes.first())
        assertEquals(1, resumes.count { it is NativeStaleLiveResume.Oldest })
        assertTrue(resumes.drop(1).all { it == NativeStaleLiveResume.LiveDefault })
        // A live default resume waits for the whole window to pass it: 26 s
        // here, rather than a new seek every refresh.
        assertEquals(listOf(NativeStaleLiveResume.Oldest(5_000)) + List(4) { NativeStaleLiveResume.LiveDefault }, resumes)

        // Once the resumed feed plays, a later fall behind the window may use
        // the oldest point again.
        assertEquals(NativeStaleLiveResume.Oldest(5_000), nativeStaleLiveResume(-200, -200, durationMs, true, false, true))
    }
}
