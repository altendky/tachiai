package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.PlaybackNotice
import net.fstab.tachiai.core.WatchBackground
import net.fstab.tachiai.core.WatchBackgroundAction
import net.fstab.tachiai.core.WatchPhase
import net.fstab.tachiai.core.playbackNoticeText
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.watchBackground
import org.junit.Assert.assertEquals
import org.junit.Test

// The activity's pause through the shared core (#1249): the same phases the
// desktop and web apps report when their window or tab is hidden.
class WatchBackgroundTest {
    @Test fun theIdlePickerKeepsEverything() {
        val phase = watchPhase(viewerOpen = false, checking = false, awaitingSignIn = false)
        assertEquals(WatchPhase.IDLE, phase)
        assertEquals(WatchBackground(WatchBackgroundAction.KEEP, null), watchBackground(phase))
    }

    @Test fun aStartCheckingConnectionsIsAbandonedLeavingThePickerLine() {
        val phase = watchPhase(viewerOpen = false, checking = true, awaitingSignIn = false)
        assertEquals(WatchPhase.STARTING, phase)
        assertEquals(WatchBackground(WatchBackgroundAction.ABANDON_START, null), watchBackground(phase))
    }

    @Test fun anAccountHandoffKeepsWaitingForTheSignInPage() {
        val phase = watchPhase(viewerOpen = false, checking = false, awaitingSignIn = true)
        assertEquals(WatchPhase.AWAITING_SIGN_IN, phase)
        assertEquals(WatchBackground(WatchBackgroundAction.KEEP, null), watchBackground(phase))
    }

    @Test fun anOpenViewerStopsAndThePickerSaysWhyOnReturn() {
        // The preparation page counts: its playback budget exists.
        val phase = watchPhase(viewerOpen = true, checking = false, awaitingSignIn = false)
        assertEquals(WatchPhase.VIEWING, phase)
        assertEquals(WatchBackground(WatchBackgroundAction.STOP_VIEWER, PlaybackNotice.StoppedInBackground), watchBackground(phase))
        assertEquals("Playback stopped while the app was in the background.",
            playbackNoticeText(PlaybackNotice.StoppedInBackground).render())
    }
}
