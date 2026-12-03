package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.feedFailureMessage
import net.fstab.tachiai.core.feedRecoveryAction

// The shared core's FeedRecoveryAction by name, with Android's labels.
internal enum class FeedRecoveryAction(val label: String) {
    GO_LIVE("Go live"), RETRY("Retry"), CHECK_CONNECTION("Check connection"), PLAY_AGAIN("Play again"),
    // A waiting feed checks whether its show is live now (#587).
    CHECK_NOW("Check now"),
}

// A user-requested fresh attempt still passes normal account, route and media
// admission. The shared core decides which action a failure offers; refusal,
// policy, licensing and unsafe cleanup never authorize repeated playback.
internal fun PrototypeFeedFailure.recoveryAction(): FeedRecoveryAction? =
    feedRecoveryAction(toCore())?.let { FeedRecoveryAction.valueOf(it.name) }

internal val PrototypeFeedFailure.viewerMessage: String get() = feedFailureText(feedFailureMessage(toCore(), true, null))

// Slot generations outlive their sessions. Invalidating before close prevents
// synchronous and delayed old callbacks from affecting a replacement session.
internal class FeedRetryState {
    @Volatile private var generation = 0L
    var requested = false
        private set
    var retrying = false
        private set
    var replayPositionMs: Long? = null
        private set
    fun newAttempt(): Long { requested = false; return ++generation }
    fun current(attempt: Long) = generation == attempt
    fun invalidate() { generation++; requested = false; retrying = false }
    fun request(): Boolean {
        if (requested || retrying) return false
        requested = true; retrying = true
        return true
    }
    fun ready() { retrying = false }
    fun rememberReplay(positionMs: Long) { if (positionMs >= 0) replayPositionMs = positionMs }
    fun forgetReplay() { replayPositionMs = null }
}
