package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.FeedPane
import net.fstab.tachiai.core.FeedPaneAccountCheck
import net.fstab.tachiai.core.FeedPaneInput
import net.fstab.tachiai.core.FeedPaneRecovery
import net.fstab.tachiai.core.RouteNotice
import net.fstab.tachiai.core.FeedWaitingProgram as CoreWaitingProgram
import net.fstab.tachiai.core.feedPane as coreFeedPane
import net.fstab.tachiai.core.feedPaneActionText
import net.fstab.tachiai.core.feedPaneText
import net.fstab.tachiai.core.feedWaitingMessage as coreFeedWaitingMessage
import net.fstab.tachiai.core.render

// A waiting feed as its pane shows it (#587): its kind, schedule and checks,
// and a waiting channel's program (#560), whose title stays on this side.
internal data class ViewerFeedWaiting(val kind: FeedWaitingKind, val startEpochMs: Long?, val lastCheckedEpochMs: Long?,
    val nowEpochMs: Long, val program: FeedWaitingProgram?, val notOpen: Boolean)

// A feed's pane text and recovery button (#991): the shared core decides
// which line wins and what the button offers; this renders its English.
// accountMessage is the saved ABEMA account's message for the failure.
internal class ViewerFeedPane(private val pane: FeedPane, private val title: String, private val accountMessage: String) {
    val message: String? get() = pane.message?.let { feedPaneText(it, title, accountMessage).render() }
    val recovery: ViewerFeedRecoveryLabel? get() = pane.action?.let {
        ViewerFeedRecoveryLabel(feedPaneActionText(it).render(), it.enabled)
    }
}

internal data class ViewerFeedRecoveryLabel(val label: String, val enabled: Boolean)

internal fun viewerFeedPane(
    routeNotice: RouteNotice?,
    routeMoving: Boolean,
    accountChecking: Boolean,
    accountRenewing: Boolean,
    waiting: ViewerFeedWaiting?,
    canRetry: Boolean,
    retrying: Boolean,
    recovery: FeedAutoRecoveryState,
    failure: PrototypeFeedFailure?,
    notAiringCheckedAtEpochMs: Long?,
    accountMessage: String?,
    prepared: Boolean,
    resumeTargetMs: Long?,
): ViewerFeedPane {
    val pane = coreFeedPane(FeedPaneInput(
        routeNotice = routeNotice,
        routeMoving = routeMoving,
        accountCheck = when {
            !accountChecking -> null
            accountRenewing -> FeedPaneAccountCheck.RENEWING
            else -> FeedPaneAccountCheck.CHECKING
        },
        waiting = waiting?.let {
            coreFeedWaitingMessage(it.kind.toCore(), it.startEpochMs, it.lastCheckedEpochMs, it.nowEpochMs,
                it.program?.let { program -> CoreWaitingProgram(program.startEpochMs, program.endEpochMs, program.now) },
                it.notOpen)
        },
        canRetry = canRetry,
        retrying = retrying,
        held = false,
        recovery = FeedPaneRecovery(
            attempt = recovery.attemptCount.takeIf { recovery.automaticAttemptActive },
            pending = recovery.pending != null,
            exhausted = recovery.exhausted,
        ),
        failure = failure?.toCore(),
        notAiringCheckedAtEpochMs = notAiringCheckedAtEpochMs,
        accountFailure = accountMessage != null,
        prepared = prepared,
        resumeTargetMs = resumeTargetMs,
    ))
    return ViewerFeedPane(pane, waiting?.program?.title.orEmpty(), accountMessage.orEmpty())
}
