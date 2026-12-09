package net.fstab.tachiai.presentation

import android.view.KeyEvent
import net.fstab.tachiai.core.HiddenKeyAction
import net.fstab.tachiai.core.MediaKey
import net.fstab.tachiai.core.RemoteKey
import net.fstab.tachiai.core.SkipHoldRefusal
import net.fstab.tachiai.core.TransportPosition
import net.fstab.tachiai.core.ViewerStatus
import net.fstab.tachiai.core.ViewerTapEvent
import net.fstab.tachiai.core.ViewerTapState
import net.fstab.tachiai.core.behindLivePosition
import net.fstab.tachiai.core.liveNotice
import net.fstab.tachiai.core.playbackClock
import net.fstab.tachiai.core.skipAmount
import net.fstab.tachiai.core.skipRefusal
import net.fstab.tachiai.core.transportPosition
import net.fstab.tachiai.core.viewerHiddenKey as coreViewerHiddenKey
import net.fstab.tachiai.core.viewerMediaSkipMs as coreViewerMediaSkipMs
import net.fstab.tachiai.core.viewerScrubStepMs as coreViewerScrubStepMs
import net.fstab.tachiai.core.viewerTapApply
import net.fstab.tachiai.platform.media.NativePairSkipPlan
import net.fstab.tachiai.platform.media.NativeSeekOutcome
import net.fstab.tachiai.platform.media.core
import net.fstab.tachiai.core.liveNoticeText
import net.fstab.tachiai.core.playbackClockText
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.skipAmountText
import net.fstab.tachiai.core.skipRefusalText
import net.fstab.tachiai.core.timingConstants
import net.fstab.tachiai.core.transportPositionDescription
import net.fstab.tachiai.core.transportPositionText
import net.fstab.tachiai.core.viewerStatusText

// Replay navigation (#655 part 1), also on live feeds (#660): on-screen skips
// of 10 s and 1 min, remote and gesture skips of 10 s, and a scrub bar.
// Larger jumps use the scrub bar. The rules are the shared core's (#991);
// this file maps Android's keys and renders the core's results in English.
internal object ViewerTransportSteps {
    private val constants = timingConstants()
    val SHORT_MS: Long = constants.skipShortMs
    val LONG_MS: Long = constants.skipLongMs
    // A scrub with no further change commits after this idle time.
    val SCRUB_COMMIT_IDLE_MS: Long = constants.scrubCommitIdleMs
    // A scrub key held this long switches to large steps.
    val SCRUB_ACCELERATE_AFTER_MS: Long = constants.scrubAccelerateAfterMs
    // A live feed this close behind its live point reads LIVE (#660).
    val LIVE_EDGE_MS: Long = constants.liveEdgeMs
}

// h:mm:ss, or m:ss while the total is under an hour. Negative values show 0.
internal fun formatPlaybackTime(ms: Long, totalMs: Long = ms): String = playbackClockText(playbackClock(ms, totalMs)).render()

internal fun formatPlaybackPosition(positionMs: Long, durationMs: Long): String =
    transportPositionText(TransportPosition.Replay(positionMs, durationMs)).render()

// A live feed's distance behind its live point: "−1:35" (h:mm:ss from an
// hour), or "LIVE" within 3 s of it (#660). The margin absorbs a feed started
// at the window's default position, which the player snaps to the start of a
// segment, slightly behind its live point.
internal fun formatBehindLive(behindMs: Long): String = transportPositionText(behindLivePosition(behindMs)).render()

// The position row's time. On a replay the scrub bar spans 0 to the duration;
// on a live feed it spans the oldest available point to the live point, so
// spanMs is the live point and the position reads as the distance behind it.
internal fun formatTransportPosition(positionMs: Long, spanMs: Long, live: Boolean): String =
    transportPositionText(transportPosition(positionMs, spanMs, live)).render()

// The same position for screen readers: "2:14:05 of 4:45:00", "1:35 behind
// live" or "Live".
internal fun describeTransportPosition(positionMs: Long, spanMs: Long, live: Boolean): String =
    transportPositionDescription(transportPosition(positionMs, spanMs, live)).render()

// "+10 s", "−1 min", "+1 min 30 s".
internal fun formatSkipAmount(deltaMs: Long): String = skipAmountText(skipAmount(deltaMs)).render()

internal enum class ViewerHiddenKey { SKIP_BACK, SKIP_FORWARD, REVEAL, REVEAL_ON_PLAY }

// A remote key while the overlay is hidden. While skipping is available
// (replays and seekable live feeds alike, #660), Left/Right skip 10 s and
// leave the overlay hidden; otherwise they reveal it. Select reveals it
// focused on Play/Pause; Up/Down reveal the last focused control.
internal fun viewerHiddenKey(keyCode: Int, skippable: Boolean): ViewerHiddenKey {
    val key = when (keyCode) {
        KeyEvent.KEYCODE_DPAD_LEFT -> RemoteKey.LEFT
        KeyEvent.KEYCODE_DPAD_RIGHT -> RemoteKey.RIGHT
        KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER,
        KeyEvent.KEYCODE_BUTTON_A -> RemoteKey.SELECT
        else -> RemoteKey.OTHER
    }
    return when (coreViewerHiddenKey(key, skippable)) {
        HiddenKeyAction.SKIP_BACK -> ViewerHiddenKey.SKIP_BACK
        HiddenKeyAction.SKIP_FORWARD -> ViewerHiddenKey.SKIP_FORWARD
        HiddenKeyAction.REVEAL -> ViewerHiddenKey.REVEAL
        HiddenKeyAction.REVEAL_ON_PLAY -> ViewerHiddenKey.REVEAL_ON_PLAY
    }
}

// Fast-forward and rewind media keys skip 10 s; other keys are not skips.
internal fun viewerMediaSkipMs(keyCode: Int): Long? = coreViewerMediaSkipMs(when (keyCode) {
    KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> MediaKey.FAST_FORWARD
    KeyEvent.KEYCODE_MEDIA_REWIND -> MediaKey.REWIND
    else -> MediaKey.OTHER
})

// Left/Right on the scrub bar step by 1% of the duration (at least 10 s), so
// a 3:24 replay moves about 2 min per press. After half a second of holding,
// steps grow to 5% (about 10 min there). The caller clamps to [0, duration].
// On a live feed the duration is the bar's span, a few minutes, so steps
// stay at 10 s.
internal fun viewerScrubStepMs(heldMs: Long, durationMs: Long): Long = coreViewerScrubStepMs(heldMs, durationMs)

// The scrub bar's pending target while choosing, before it commits:
// "→ 1:42:10 / 3:24:00", or "→ −1:35" or "→ LIVE" on a live feed.
internal fun formatScrubTarget(targetMs: Long, durationMs: Long, live: Boolean = false): String =
    "→ ${formatTransportPosition(targetMs, durationMs, live)}"

internal enum class ViewerTap { TOGGLE_NOW, DEFER_TOGGLE, SKIP_BACK, SKIP_FORWARD }

// Phone video taps: one tap shows or hides the overlay; a double tap on the
// left or right half skips 10 s back or forward, and each further tap in the
// same quick run skips again. While skipping is available a single tap waits
// one double-tap interval; otherwise it acts at once.
internal class ViewerTapGesture(windowMs: Long) {
    private var state = ViewerTapState(windowMs, null, null)

    private fun apply(event: ViewerTapEvent): net.fstab.tachiai.core.ViewerTap? =
        viewerTapApply(state, listOf(event)).let { state = it.state; it.outcomes.single() }

    fun tap(nowMs: Long, x: Float, width: Int, skippable: Boolean): ViewerTap =
        ViewerTap.valueOf(checkNotNull(apply(ViewerTapEvent.Tap(nowMs, x < width / 2f, skippable))).name)

    // The deferred single tap ran: the next tap starts a new gesture.
    fun deferredDone() { apply(ViewerTapEvent.DeferredDone) }

    fun reset() { apply(ViewerTapEvent.Reset) }
}

// A brief notice when a skip moves nothing, naming the feed that prevented it.
// Successful skips return null: the position row or a position flash shows them.
// live: the refusal is for Live, whose last resort is each feed's own Back to
// live in More.
// "B is live; neither feed moved."
internal fun skipUnmovedNotice(reason: SkipHoldRefusal): String =
    viewerStatusText(ViewerStatus.SkipUnmoved(reason, canceledBuild = false, resumed = true)).render()

internal fun viewerSkipRefusal(plan: NativePairSkipPlan, forward: Boolean, pair: Boolean, live: Boolean = false): String? {
    if (plan.outcome != NativeSeekOutcome.REQUESTED && plan.outcome != NativeSeekOutcome.CLAMPED)
        plan.reason?.let { return skipUnmovedNotice(it) } // A pair's refusal after holding (#660).
    return skipRefusal(plan.core(), forward, pair, live)?.let { skipRefusalText(it).render() }
}

// Live's notice when it brought a feed back from outside its window (#660):
// whether the pair kept its offset. Null for an ordinary move to live, which
// the position row shows.
internal fun viewerLiveNotice(plan: NativePairSkipPlan, pair: Boolean): String? =
    liveNotice(plan.core(), pair)?.let { liveNoticeText(it).render() }
