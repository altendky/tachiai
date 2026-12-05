package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.FailureRoute
import net.fstab.tachiai.core.RouteNotice
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

// The viewer's feed pane through the shared core (#991); the vectors in
// conformance/viewer pin its rules. These check what Android passes in.
class ViewerFeedPaneTest {
    private fun pane(
        routeNotice: RouteNotice? = null,
        routeMoving: Boolean = false,
        accountChecking: Boolean = false,
        accountRenewing: Boolean = false,
        waiting: ViewerFeedWaiting? = null,
        canRetry: Boolean = true,
        retrying: Boolean = false,
        failure: PrototypeFeedFailure? = null,
        accountMessage: String? = null,
        prepared: Boolean = false,
        resumeTargetMs: Long? = null,
    ) = viewerFeedPane(routeNotice, routeMoving, accountChecking, accountRenewing, waiting, canRetry, retrying,
        FeedAutoRecoveryState(), failure, null, accountMessage, prepared, resumeTargetMs)

    @Test fun preparingResumingAndPrepared() {
        assertEquals("Preparing this feed…", pane().message)
        assertNull(pane().recovery)
        assertEquals("Resuming at 1:02:03…", pane(resumeTargetMs = 3_723_000).message)
        assertNull(pane(prepared = true).message)
    }

    @Test fun accountChecksAndTheHostAccountMessage() {
        assertEquals("Checking account connection…", pane(accountChecking = true).message)
        assertEquals("Renewing the remembered ABEMA account…", pane(accountChecking = true, accountRenewing = true).message)
        val failure = PrototypeFeedFailure(PrototypeFailureReason.ABEMA_ACCOUNT_UNAVAILABLE)
        val shown = pane(failure = failure, accountMessage = "ABEMA account could not be renewed.")
        assertEquals("ABEMA account could not be renewed.", shown.message)
        assertEquals(ViewerFeedRecoveryLabel("Check connection", true), shown.recovery)
    }

    @Test fun retriesAndFailures() {
        val failure = PrototypeFeedFailure(PrototypeFailureReason.PLAYER_FAILED)
        assertEquals("The video player could not continue.", pane(failure = failure).message)
        assertEquals(ViewerFeedRecoveryLabel("Retry", true), pane(failure = failure).recovery)
        val retrying = pane(failure = failure, retrying = true)
        assertEquals("Retrying this feed…", retrying.message)
        assertEquals(ViewerFeedRecoveryLabel("Retry", false), retrying.recovery)
        assertEquals(ViewerFeedRecoveryLabel("Retrying…", false), pane(retrying = true).recovery)
        assertNull(pane(failure = failure, canRetry = false).recovery)
    }

    @Test fun aRouteSwitchWins() {
        val notice = RouteNotice.Trying(FailureRoute.Imported("Tokyo 1"), FailureRoute.Imported("Tokyo 2"))
        val shown = pane(routeNotice = notice, routeMoving = true,
            failure = PrototypeFeedFailure(PrototypeFailureReason.NETWORK_FAILED))
        assertEquals("Tokyo 1 isn't responding. Trying Tokyo 2…", shown.message)
        assertEquals(ViewerFeedRecoveryLabel("Retrying…", false), shown.recovery)
    }

    @Test fun aWaitingChannelNamesItsProgramAndOffersCheckNow() {
        val now = 1_795_226_400_000L
        val waiting = ViewerFeedWaiting(FeedWaitingKind.CHANNEL, null, null, now,
            FeedWaitingProgram("Sumo", now + 1_800_000, now + 3_600_000, now = false), notOpen = false)
        val shown = pane(waiting = waiting, failure = PrototypeFeedFailure(PrototypeFailureReason.CHANNEL_NOT_AIRING))
        assertEquals(feedWaitingMessage(FeedWaitingKind.CHANNEL, null, null, now,
            program = FeedWaitingProgram("Sumo", now + 1_800_000, now + 3_600_000, now = false)), shown.message)
        assertEquals(ViewerFeedRecoveryLabel("Check now", true), shown.recovery)
        assertFalse(pane(waiting = waiting, retrying = true).recovery!!.enabled)
    }
}
