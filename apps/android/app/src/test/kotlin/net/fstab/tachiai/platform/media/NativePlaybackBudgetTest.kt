package net.fstab.tachiai.platform.media

import java.io.IOException
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class NativePlaybackBudgetTest {
    @Test fun `normal playback has no elapsed time cutoff but still checks its owner`() {
        var now = 1_000L
        var current = true
        val budget = NativePlaybackBudget.continuous({ current }, { now })
        assertFalse(budget.isTimeBounded)
        now += 86_400_000L
        assertTrue(budget.active)
        assertEquals(Long.MAX_VALUE, budget.remainingMs)
        assertEquals(Long.MAX_VALUE, budget.deadlineAt(now))
        current = false
        assertFalse(budget.active)
        assertEquals(0L, budget.remainingMs)
        assertEquals(now, budget.deadlineAt(now))
    }

    @Test fun `continuous children share owner lifetime without extending bounded probes`() {
        var now = 1_000L
        val parent = NativePlaybackBudget.continuous({ true }, { now })
        val temporary = parent.child()
        temporary.stop()
        assertTrue(parent.active)
        val playback = parent.child()
        now += 86_400_000L
        assertTrue(playback.active)
        assertFalse(playback.isTimeBounded)
        parent.stop()
        assertFalse(playback.active)
        assertFalse(parent.child().active)
    }

    @Test fun `continuous clock rollback and explicit stop refuse further media`() {
        var now = 1_000L
        val budget = NativePlaybackBudget.continuous({ true }, { now })
        now--
        assertFalse(budget.active)
        now++
        budget.stop()
        assertFalse(budget.active)
        try { budget.check(); throw AssertionError("Expected stopped playback") } catch (_: IOException) { }
    }

    @Test fun `absolute deadline conversion saturates without overflow`() {
        val budget = NativePlaybackBudget(10_000, { true }, { 0 })
        assertEquals(11_000L, budget.deadlineAt(1_000))
        assertEquals(Long.MAX_VALUE, budget.deadlineAt(Long.MAX_VALUE - 1))
    }

    @Test fun `closing a temporary child does not stop the pair but parent closure stops children`() {
        var now = 1_000L
        val parent = NativePlaybackBudget(300_000, { true }, { now }, maximumDurationMs = 300_000)
        now += 40_000
        val temporary = parent.child()
        assertEquals(260_000L, temporary.remainingMs)
        temporary.stop()
        assertFalse(temporary.active)
        assertTrue(parent.active)
        val playback = parent.child()
        now += 20_000
        assertEquals(240_000L, playback.remainingMs)
        parent.stop()
        assertFalse(playback.active)
        assertFalse(parent.child().active)
    }
    @Test fun `late child cannot extend the original five minute deadline`() {
        var now = 1_000L
        val parent = NativePlaybackBudget(300_000, { true }, { now }, maximumDurationMs = 300_000)
        now += 299_000
        val child = parent.child()
        assertEquals(1_000L, child.remainingMs)
        now += 1_000
        assertFalse(parent.active)
        assertFalse(child.active)
    }
    @Test fun `remaining budget only decreases with time and closes on invalidation`() {
        var now = 1_000L
        var active = true
        val budget = NativePlaybackBudget(10_000, { active }, { now }, maximumDurationMs = 300_000)
        assertEquals(10_000L, budget.remainingMs)
        now += 4_000
        assertEquals(6_000L, budget.remainingMs)
        active = false
        assertEquals(0L, budget.remainingMs)
        active = true
        now = 999
        assertEquals(0L, budget.remainingMs)
        now = 11_000
        assertEquals(0L, budget.remainingMs)
        budget.stop()
        now = 1_000
        assertEquals(0L, budget.remainingMs)
    }
    @Test fun `explicit longer comparison is bounded at five minutes without renewal`() {
        var now = 1_000L
        val budget = NativePlaybackBudget(3_600_000, { true }, { now }, maximumDurationMs = 300_000)
        now += 299_999
        assertTrue(budget.active)
        now++
        assertFalse(budget.active)
        assertFalse(NativePlaybackBudget(0, { true }, maximumDurationMs = 300_000).active)
        try {
            NativePlaybackBudget(3_600_000, { true }, maximumDurationMs = 300_001)
            throw AssertionError("Expected bound refusal")
        } catch (_: IllegalArgumentException) { }
    }

    @Test fun `longer comparison still obeys retention foreground and terminal stop`() {
        var now = 1_000L
        var foreground = true
        val budget = NativePlaybackBudget(10_000, { foreground }, { now }, maximumDurationMs = 300_000)
        foreground = false
        assertFalse(budget.active)
        foreground = true
        now += 10_000
        assertFalse(budget.active)
        val stopped = NativePlaybackBudget(300_000, { true }, { now }, maximumDurationMs = 300_000)
        stopped.stop()
        assertFalse(stopped.active)
    }

    @Test fun `media session is capped at two minutes and never renewed`() {
        var now = 1_000L
        val budget = NativePlaybackBudget(3_600_000, { true }, { now })
        assertTrue(budget.active)
        now += 119_999
        assertTrue(budget.active)
        now++
        assertFalse(budget.active)
        try { budget.check(); throw AssertionError("Expected expiry") } catch (_: IOException) { }
    }

    @Test fun `remaining retention shortens the session`() {
        var now = 1_000L
        val budget = NativePlaybackBudget(5_000, { true }, { now })
        now += 4_999
        assertTrue(budget.active)
        now++
        assertFalse(budget.active)
        assertFalse(NativePlaybackBudget(0, { true }).active)
        assertFalse(NativePlaybackBudget(-1, { true }).active)
    }

    @Test fun `stop is terminal even when foreground returns`() {
        var foreground = true
        val budget = NativePlaybackBudget(120_000, { foreground }, { 1_000 })
        foreground = false
        assertFalse(budget.active)
        budget.stop()
        foreground = true
        assertFalse(budget.active)
    }

    @Test fun `superseded authorization or clock rollback blocks media`() {
        var current = true
        var now = 1_000L
        val budget = NativePlaybackBudget(120_000, { current }, { now })
        current = false
        assertFalse(budget.active)
        current = true
        now--
        assertFalse(budget.active)
    }

    @Test fun `plain playlists and explicit METHOD NONE are allowed`() {
        assertTrue(unencryptedHls("#EXTM3U\n#EXT-X-VERSION:3\n#EXTINF:5,\nsegment.ts"))
        assertTrue(unencryptedHls("#EXTM3U\n#EXT-X-KEY:METHOD=NONE\nsegment.ts"))
    }

    @Test fun `encryption and session keys are rejected including trimmed lines`() {
        for (tag in listOf("#EXT-X-KEY:METHOD=AES-128,URI=\"key\"",
            "#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"key\"", "#EXT-X-SESSION-KEY:METHOD=NONE",
            "  #EXT-X-KEY:METHOD=AES-128,URI=\"key\"  ", "\t#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES",
            "#EXT-X-KEY:METHOD=NONE,URI=\"unexpected\"")) assertFalse(unencryptedHls("#EXTM3U\n$tag"))
        assertFalse(unencryptedHls("not a playlist"))
    }

    // #1658: a provider admits what its playlists name, so it must have read
    // one, as received, before the player does.
    @Test fun `a playlist is read before it is rewritten and parsed`() {
        val text = "#EXTM3U\n#EXTINF:5,\nsegment.ts"
        val steps = mutableListOf<String>()
        val events = mutableListOf<NativeMediaEvent>()
        assertEquals("parsed", admittedPlaylist(text, events::add, onPlaylist = { steps += "read $it" },
            rewrite = { steps += "rewrite $it"; "$it\n" }) { steps += "parse $it"; "parsed" })
        assertEquals(listOf("read $text", "rewrite $text", "parse $text\n"), steps)
        assertEquals(emptyList<NativeMediaEvent>(), events)
    }

    @Test fun `a refused playlist is neither read nor parsed`() {
        for ((text, event) in listOf("not a playlist" to NativeMediaEvent.PLAYLIST_UNSUPPORTED,
            "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key\"\nsegment.ts" to NativeMediaEvent.ENCRYPTION_UNSUPPORTED)) {
            val events = mutableListOf<NativeMediaEvent>()
            assertThrows(IOException::class.java) {
                admittedPlaylist(text, events::add, onPlaylist = { throw AssertionError("read") },
                    rewrite = { throw AssertionError("rewritten") }) { throw AssertionError("parsed") }
            }
            assertEquals(listOf(event), events)
        }
    }
}
