package net.fstab.tachiai.presentation

import android.view.KeyEvent
import net.fstab.tachiai.core.HiddenKeyAction
import net.fstab.tachiai.core.LiveNotice
import net.fstab.tachiai.core.MediaKey
import net.fstab.tachiai.core.OutsideFeeds
import net.fstab.tachiai.core.PlaybackClock
import net.fstab.tachiai.core.RemoteKey
import net.fstab.tachiai.core.SkipAmount
import net.fstab.tachiai.core.SkipRefusal
import net.fstab.tachiai.core.TransportPosition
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

// Replay navigation (#655 part 1), also on live feeds (#660): on-screen skips
// of 10 s and 1 min, remote and gesture skips of 10 s, and a scrub bar.
// Larger jumps use the scrub bar. The rules are the shared core's (#991);
// this file maps Android's keys and renders the core's results in English.
internal object ViewerTransportSteps {
    const val SHORT_MS = 10_000L
    const val LONG_MS = 60_000L
    // A scrub with no further change commits after this idle time.
    const val SCRUB_COMMIT_IDLE_MS = 1_000L
    // A scrub key held this long switches to large steps.
    const val SCRUB_ACCELERATE_AFTER_MS = 500L
    // A live feed this close behind its live point reads LIVE (#660).
    const val LIVE_EDGE_MS = 3_000L
}

// h:mm:ss, or m:ss while the total is under an hour. Negative values show 0.
internal fun formatPlaybackTime(ms: Long, totalMs: Long = ms): String = playbackClockText(playbackClock(ms, totalMs))

internal fun playbackClockText(clock: PlaybackClock): String =
    if (clock.withHours) "${clock.hours}:${pad(clock.minutes)}:${pad(clock.seconds)}"
    else "${clock.minutes}:${pad(clock.seconds)}"

private fun pad(value: Long) = value.toString().padStart(2, '0')

internal fun formatPlaybackPosition(positionMs: Long, durationMs: Long): String =
    "${formatPlaybackTime(positionMs, durationMs)} / ${formatPlaybackTime(durationMs, durationMs)}"

// A live feed's distance behind its live point: "−1:35" (h:mm:ss from an
// hour), or "LIVE" within 3 s of it (#660). The margin absorbs a feed started
// at the window's default position, which the player snaps to the start of a
// segment, slightly behind its live point.
internal fun formatBehindLive(behindMs: Long): String = transportPositionText(behindLivePosition(behindMs))

// The position row's time. On a replay the scrub bar spans 0 to the duration;
// on a live feed it spans the oldest available point to the live point, so
// spanMs is the live point and the position reads as the distance behind it.
internal fun formatTransportPosition(positionMs: Long, spanMs: Long, live: Boolean): String =
    transportPositionText(transportPosition(positionMs, spanMs, live))

internal fun transportPositionText(position: TransportPosition): String = when (position) {
    is TransportPosition.Replay -> formatPlaybackPosition(position.positionMs, position.spanMs)
    is TransportPosition.BehindLive -> "−${formatPlaybackTime(position.behindMs)}"
    is TransportPosition.Live -> "LIVE"
}

// The same position for screen readers: "2:14:05 of 4:45:00", "1:35 behind
// live" or "Live".
internal fun describeTransportPosition(positionMs: Long, spanMs: Long, live: Boolean): String =
    transportPositionDescription(transportPosition(positionMs, spanMs, live))

internal fun transportPositionDescription(position: TransportPosition): String = when (position) {
    is TransportPosition.Replay ->
        "${formatPlaybackTime(position.positionMs, position.spanMs)} of ${formatPlaybackTime(position.spanMs, position.spanMs)}"
    is TransportPosition.BehindLive -> "${formatPlaybackTime(position.behindMs)} behind live"
    is TransportPosition.Live -> "Live"
}

// "+10 s", "−1 min", "+1 min 30 s".
internal fun formatSkipAmount(deltaMs: Long): String = skipAmountText(skipAmount(deltaMs))

internal fun skipAmountText(amount: SkipAmount): String {
    val sign = if (amount.backward) "−" else "+"
    return sign + when {
        amount.minutes == 0L -> "${amount.seconds} s"
        amount.seconds == 0L -> "${amount.minutes} min"
        else -> "${amount.minutes} min ${amount.seconds} s"
    }
}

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
internal fun viewerSkipRefusal(plan: NativePairSkipPlan, forward: Boolean, pair: Boolean, live: Boolean = false): String? {
    if (plan.outcome != NativeSeekOutcome.REQUESTED && plan.outcome != NativeSeekOutcome.CLAMPED)
        plan.reason?.let { return "$it; neither feed moved." } // A pair's refusal after holding (#660).
    return skipRefusal(plan.core(), forward, pair, live)?.let(::skipRefusalText)
}

internal fun skipRefusalText(refusal: SkipRefusal): String = when (refusal) {
    is SkipRefusal.Live -> refusal.feed?.let { "${it.name} is live; neither feed moved." } ?: "Already live."
    is SkipRefusal.AtEnd -> refusal.feed?.let { "${it.name} is at its end; neither feed moved." } ?: "At the end."
    is SkipRefusal.AtStart -> refusal.feed?.let { "${it.name} is at its start; neither feed moved." } ?: "At the start."
    is SkipRefusal.Advertisement -> refusal.feed?.let { "Skipping waits for ${it.name}'s advertisement; neither feed moved." }
        ?: "Skipping waits for the advertisement to finish."
    is SkipRefusal.CannotSkip -> refusal.feed?.let { "${it.name} can't skip, so neither feed moved." } ?: "This feed can't skip."
    // A feed outside its window (#660): name it and what brings it back.
    is SkipRefusal.OutsideWindow -> {
        val feed = refusal.feed?.name
        when {
            refusal.backToLive && feed != null -> "$feed is outside its window; use Back to live $feed in ⋯ More."
            refusal.backToLive -> "The feed is outside its window; use Back to live in ⋯ More."
            feed != null -> "$feed is outside its window; neither feed moved. Live brings it back."
            else -> "The feed is outside its window. Live brings it back."
        }
    }
    is SkipRefusal.Unavailable -> refusal.feed?.let { "Skipping waits for ${it.name}; neither feed moved." }
        ?: "Skipping is unavailable right now."
}

// Live's notice when it brought a feed back from outside its window (#660):
// whether the pair kept its offset. Null for an ordinary move to live, which
// the position row shows.
internal fun viewerLiveNotice(plan: NativePairSkipPlan, pair: Boolean): String? =
    liveNotice(plan.core(), pair)?.let(::liveNoticeText)

internal fun liveNoticeText(notice: LiveNotice): String {
    fun subject(outside: OutsideFeeds) = when (outside) {
        is OutsideFeeds.Unnamed -> "A feed was outside its window"
        is OutsideFeeds.Side -> "${outside.side.name} was outside its window"
        is OutsideFeeds.Both -> "Both feeds were outside their windows"
    }
    return when (notice) {
        is LiveNotice.EachReturned -> "${subject(notice.outside)}, so each feed returned to live; the offset was not kept."
        is LiveNotice.MovedTogether ->
            "${subject(notice.outside)}; both feeds moved forward to live together, keeping the offset."
        is LiveNotice.FeedReturned -> "The feed was outside its window; it returned to live."
    }
}
