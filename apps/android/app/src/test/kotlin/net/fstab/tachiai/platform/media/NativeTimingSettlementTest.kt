package net.fstab.tachiai.platform.media

import org.junit.Assert.*
import org.junit.Test

class NativeTimingSettlementTest {
    private class Member : NativePairMember {
        var value = NativeTimingSnapshot(20_000, 60_000, 40_000, null, null, null,
            false, false, true, false, false, false, false, 3, 1f)
        override fun timingSnapshot() = value
        override fun seekToMs(targetMs: Long): NativeSeekPlan {
            value = value.copy(positionMs = targetMs)
            return NativeSeekPlan(NativeSeekOutcome.REQUESTED, targetMs)
        }
        override fun setTimingPlaying(playing: Boolean): Boolean {
            value = value.copy(playing = playing, playWhenReady = playing); return true
        }
        override fun setVolume(volume: Float) = true
        override fun close() {}
    }

    @Test fun `only observed completion publishes a signed relative movement once`() {
        val a = Member(); val b = Member()
        val pair = NativeMixedPair(a, b, { true }, {})
        val previousAttempt = pair.lastTimingAttempt
        pair.shift(NativeMixedSide.B, 1_000)
        assertNotSame(previousAttempt, pair.lastTimingAttempt)
        assertNull(pair.lastTimingSettlement)
        b.value = b.value.copy(state = 2)
        pair.poll(); assertNull(pair.lastTimingSettlement)
        b.value = b.value.copy(state = 3)
        pair.poll()
        assertEquals(NativeTimingSettlement(1, -1_000), pair.lastTimingSettlement)
        pair.poll(); assertEquals(1L, pair.lastTimingSettlement?.revision)
        pair.alignRelative(2_000); pair.poll()
        assertEquals(NativeTimingSettlement(2, 2_000), pair.lastTimingSettlement)
    }

    @Test fun `cancellation timeout and preflight refusal never publish requested history`() {
        for (failure in 0..2) {
            var now = 0L
            val a = Member(); val b = Member()
            val pair = NativeMixedPair(a, b, { true }, {}, { now })
            if (failure == 2) a.value = a.value.copy(playingAd = true)
            pair.shiftRelative(1_000)
            if (failure == 0) pair.pause()
            if (failure == 1) { a.value = a.value.copy(state = 2); now = 8_000 }
            pair.poll()
            assertNull(pair.lastTimingSettlement)
            if (failure == 2) assertNull(pair.lastTimingAttempt)
        }
    }

    @Test fun `a live feed behind its window start steps forward into it`() {
        // User decision 2026-12-09 (#1377): the step relative_nudge_plan
        // chooses is performed, not refused as an unavailable full step.
        val a = Member(); val b = Member()
        a.value = a.value.copy(positionMs = -1_000, durationMs = 48_000, live = true, dynamic = true,
            windowStartMs = 1_000_000)
        b.value = b.value.copy(positionMs = 12_000, durationMs = 30_000, live = true, dynamic = true,
            windowStartMs = 9_000_000)
        val pair = NativeMixedPair(a, b, { true }, {})
        assertEquals(NativeSeekPlan(NativeSeekOutcome.REQUESTED, 6_000), pair.shiftRelative(7_000))
        assertEquals(6_000L, a.value.positionMs)
        assertEquals(12_000L, b.value.positionMs)
        pair.poll()
        assertEquals(NativeTimingSettlement(1, 7_000), pair.lastTimingSettlement)
        assertEquals(7_000L, pair.requestedAdjustmentMs)
        // A forward step that would still land before the window is not a
        // full step for A: B moves back instead.
        a.value = a.value.copy(positionMs = -1_000)
        assertEquals(NativeSeekPlan(NativeSeekOutcome.REQUESTED, 11_500), pair.shiftRelative(500))
        assertEquals(-1_000L, a.value.positionMs)
    }

    @Test fun `reentrant polling during resume cannot publish or resume twice`() {
        val a = Member(); val b = Member()
        a.value = a.value.copy(playing = true, playWhenReady = true)
        b.value = b.value.copy(playing = true, playWhenReady = true)
        var focusCalls = 0
        lateinit var pair: NativeMixedPair
        pair = NativeMixedPair(a, b, { focusCalls++; pair.poll(); true }, {})
        pair.alignRelative(1_000); pair.poll()
        assertEquals(1, focusCalls)
        assertEquals(NativeTimingSettlement(1, 1_000), pair.lastTimingSettlement)
        assertTrue(a.value.playing && b.value.playing)
    }
}
