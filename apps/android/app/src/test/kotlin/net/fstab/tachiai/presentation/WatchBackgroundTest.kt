package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.PlaybackNotice
import net.fstab.tachiai.core.WatchBackground
import net.fstab.tachiai.core.WatchBackgroundAction
import net.fstab.tachiai.core.WatchLine
import net.fstab.tachiai.core.WatchPhase
import net.fstab.tachiai.core.playbackNoticeText
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.watchBackground
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

// The activity's pause through the shared core (#1249): the same phases the
// desktop and web apps report when their window or tab is hidden.
class WatchBackgroundTest {
    @Test fun theIdlePickerKeepsEverything() {
        val phase = watchPhase(viewerOpen = false, checking = false, awaitingSignIn = false)
        assertEquals(WatchPhase.IDLE, phase)
        assertEquals(WatchBackground(WatchBackgroundAction.KEEP, WatchLine.Unchanged), watchBackground(phase))
    }

    @Test fun aStartCheckingConnectionsIsAbandonedClearingThePickerLine() {
        val phase = watchPhase(viewerOpen = false, checking = true, awaitingSignIn = false)
        assertEquals(WatchPhase.STARTING, phase)
        val background = watchBackground(phase)
        assertEquals(WatchBackground(WatchBackgroundAction.ABANDON_START, WatchLine.Cleared), background)
        // Resume shows the idle picker, with no startup line (#1262).
        assertEquals("", resumeLine(background.line) { error("no notice") })
    }

    @Test fun anUnchangedLineLeavesThePickerAsItWas() {
        assertNull(resumeLine(WatchLine.Unchanged) { error("no notice") })
    }

    @Test fun anAccountHandoffKeepsWaitingForTheSignInPage() {
        val phase = watchPhase(viewerOpen = false, checking = false, awaitingSignIn = true)
        assertEquals(WatchPhase.AWAITING_SIGN_IN, phase)
        assertEquals(WatchBackground(WatchBackgroundAction.KEEP, WatchLine.Unchanged), watchBackground(phase))
    }

    @Test fun anOpenViewerStopsAndThePickerSaysWhyOnReturn() {
        // The preparation page counts: its playback budget exists.
        val phase = watchPhase(viewerOpen = true, checking = false, awaitingSignIn = false)
        assertEquals(WatchPhase.VIEWING, phase)
        val background = watchBackground(phase)
        assertEquals(WatchBackground(WatchBackgroundAction.STOP_VIEWER, WatchLine.Shown(PlaybackNotice.StoppedInBackground)), background)
        assertEquals("Playback stopped while the app was in the background.",
            resumeLine(background.line) { playbackNoticeText(it).render() })
    }
}
