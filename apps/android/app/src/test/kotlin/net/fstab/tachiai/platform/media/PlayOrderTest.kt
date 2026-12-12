package net.fstab.tachiai.platform.media

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

// The order of Play's checks, reads, seeks, focus and player calls: admission
// is checked as Play begins, after every oldest-point seek of a pair, before
// a stale feed is retired and once audio focus is held, right before the
// players.
class PlayOrderTest {
    private val replay = NativeTimingSnapshot(20_000, 60_000, 30_000, null, null, null,
        false, false, true, true, false, false, false, 3, 1f)
    private val live = NativeTimingSnapshot(40_000, 60_000, 45_000, 20_000, 1_000_000, 50_000,
        true, true, true, true, false, false, false, 3, 1f)
    private val log = mutableListOf<String>()

    private inner class Member(val name: String, var sample: NativeTimingSnapshot) : NativePairMember {
        var refusePlay = false
        override fun timingSnapshot(): NativeTimingSnapshot { log += "read $name"; return sample }
        override fun setTimingPlaying(playing: Boolean): Boolean {
            log += "${if (playing) "play" else "pause"} $name"
            if (playing && refusePlay) return false
            sample = sample.copy(playing = playing, playWhenReady = playing)
            return true
        }
        override fun seekToMs(targetMs: Long): NativeSeekPlan {
            log += "seek $name $targetMs"
            return nativeSeekPlan(sample, targetMs).also { plan -> plan.targetMs?.let { sample = sample.copy(positionMs = it) } }
        }
        override fun setVolume(volume: Float) = true
        override fun close() {}
    }

    private var focusGranted = true
    private var admitted: (Member) -> Boolean = { true }
    private var onFocus: () -> Unit = {}

    private fun controller(a: Member, b: Member?): PrototypePlaybackController {
        val controller = PrototypePlaybackController({ log += "focus"; onFocus(); focusGranted },
            admission = { log += "admit ${(it as Member).name}"; admitted(it) },
            playAllowed = { log += "allowed"; true }, singleFeed = b == null)
        controller.setMember(NativeMixedSide.A, a)
        b?.let { controller.setMember(NativeMixedSide.B, it) }
        log.clear()
        return controller
    }

    @Test fun aPairIsCheckedAsPlayBeginsAndAgainOnceFocusIsHeld() {
        assertTrue(controller(Member("A", replay), Member("B", live)).play { _, _ -> throw AssertionError() })
        assertEquals(listOf("allowed", "admit A", "admit B", "read A", "read B", "focus",
            "allowed", "admit A", "admit B", "play A", "play B"), log)
    }

    @Test fun aSingleFeedIsCheckedAsPlayBeginsAndAgainOnceFocusIsHeld() {
        assertTrue(controller(Member("A", replay), null).play { _, _ -> throw AssertionError() })
        assertEquals(listOf("allowed", "admit A", "read A", "focus", "allowed", "admit A", "play A"), log)
    }

    @Test fun aPairResumingAtItsOldestPointIsCheckedAroundEverySeek() {
        val controller = controller(Member("A", live.copy(positionMs = -7_000)), Member("B", live))
        assertTrue(controller.play { _, _ -> throw AssertionError() })
        assertEquals(listOf("allowed", "admit A", "admit B", "read A", "read B", "admit A", "admit B",
            "seek A 5000", "admit A", "admit B", "seek B 52000", "admit A", "admit B", "focus",
            "allowed", "admit A", "admit B", "play A", "play B"), log)
    }

    @Test fun aSingleFeedResumesAtItsOldestPointBeforeFocus() {
        val controller = controller(Member("A", live.copy(positionMs = -7_000)), null)
        assertTrue(controller.play { _, _ -> throw AssertionError() })
        assertEquals(listOf("allowed", "admit A", "read A", "seek A 5000", "focus", "allowed", "admit A", "play A"), log)
    }

    @Test fun aStaleFeedIsCheckedBeforeItIsRetiredAndPlayStartsAgainForTheOther() {
        val controller = controller(Member("A", live.copy(positionMs = 61_000)), Member("B", replay))
        assertTrue(controller.play { side, _ -> log += "retire $side"; controller.setMember(side, null); log += "retired"; true })
        assertEquals(listOf("allowed", "admit A", "admit B", "read A", "read B", "allowed", "admit A", "retire A"),
            log.take(8))
        assertEquals(listOf("allowed", "allowed", "admit B", "read B", "focus", "allowed", "admit B", "play B"),
            log.dropWhile { it != "retired" }.drop(1))
        assertEquals("One feed playing; the other feed is unavailable.", controller.status)
    }

    @Test fun admissionLostWhileFocusWasRequestedPlaysNothing() {
        for (pair in listOf(true, false)) {
            log.clear()
            admitted = { true }
            val controller = controller(Member("A", replay), if (pair) Member("B", replay) else null)
            onFocus = { admitted = { false } }
            assertFalse(controller.play())
            onFocus = {}
            assertTrue(log.none { it.startsWith("play") })
            assertTrue(log.indexOf("pause A") > log.lastIndexOf("admit A") && log.lastIndexOf("admit A") > log.indexOf("focus"))
        }
    }

    @Test fun admissionLostAsPlayBeginsReadsNothingAndLeavesThePausesWords() {
        admitted = { it.name != "B" }
        val controller = controller(Member("A", replay), Member("B", replay))
        assertFalse(controller.play())
        assertEquals(listOf("allowed", "admit A", "admit B", "pause A", "pause B"), log)
        assertEquals("Paused.", controller.status)
    }

    @Test fun oneRefusedPlayerPausesBothAfterBothWereAsked() {
        val controller = controller(Member("A", replay).apply { refusePlay = true }, Member("B", replay))
        assertFalse(controller.play())
        assertEquals(listOf("play A", "play B", "pause A", "pause B"), log.takeLast(4))
    }
}
