package net.fstab.tachiai.platform.media

import net.fstab.tachiai.core.EventMarkNotice
import net.fstab.tachiai.core.FeedSample
import net.fstab.tachiai.core.FeedSide
import net.fstab.tachiai.core.HlsTimelineSample
import net.fstab.tachiai.core.MarkAlignment
import net.fstab.tachiai.core.NoticeSubject
import net.fstab.tachiai.core.OldestResumeNotice
import net.fstab.tachiai.core.PairSkipPlan
import net.fstab.tachiai.core.PlaybackSpeed
import net.fstab.tachiai.core.SeekOutcome
import net.fstab.tachiai.core.SkipTarget
import net.fstab.tachiai.core.TimelineEvidence
import net.fstab.tachiai.core.TimingSample

// Conversions between Android's timing types and the shared core's timing
// engine (#991 phase 3). Media3 states and float speeds become neutral
// categories here; the rules themselves live in tachiai-core.

internal fun NativeTimingSnapshot.core(): TimingSample = TimingSample(
    positionMs = positionMs,
    durationMs = durationMs,
    bufferedMs = bufferedMs,
    liveOffsetMs = liveOffsetMs,
    targetLiveOffsetMs = targetLiveOffsetMs,
    windowStartMs = windowStartMs,
    defaultPositionMs = defaultPositionMs,
    live = live,
    dynamic = dynamic,
    seekable = seekable,
    canSeekDefault = canSeekDefault,
    playingAd = playingAd,
    ready = state == 3,
    playRequested = playWhenReady,
    playing = playing,
    speed = when {
        speed == 1f -> PlaybackSpeed.NORMAL
        speed.isFinite() && speed > 0f -> PlaybackSpeed.CHANGED
        else -> PlaybackSpeed.STOPPED
    },
)

internal fun NativeMixedSide.core(): FeedSide = when (this) {
    NativeMixedSide.A -> FeedSide.A
    NativeMixedSide.B -> FeedSide.B
}

internal fun FeedSide.native(): NativeMixedSide = when (this) {
    FeedSide.A -> NativeMixedSide.A
    FeedSide.B -> NativeMixedSide.B
}

internal fun Map<NativeMixedSide, NativeTimingSnapshot?>.core(): List<FeedSample> =
    map { (side, sample) -> FeedSample(side.core(), sample?.core()) }

internal fun SeekOutcome.native(): NativeSeekOutcome = NativeSeekOutcome.valueOf(name)
internal fun NativeSeekOutcome.core(): SeekOutcome = SeekOutcome.valueOf(name)

internal fun NativeSkipTarget.core() = SkipTarget(side.core(), fromMs, targetMs, liveClock, targetClockMs)
internal fun SkipTarget.native() = NativeSkipTarget(side.native(), fromMs, targetMs, liveClock, targetClockMs)

// The host's refusal reason (#660) stays native.
internal fun NativePairSkipPlan.core() = PairSkipPlan(outcome.core(), movementMs, targets.map { it.core() },
    blockedBy?.core(), limitedBy?.core(), limitedAtLive, keepsOffset)
internal fun PairSkipPlan.native() = NativePairSkipPlan(outcome.native(), movementMs, targets.map { it.native() },
    blockedBy?.native(), limitedBy?.native(), limitedAtLive, keepsOffset)

internal fun NativeTimelineEvidence.core(): TimelineEvidence = when (this) {
    is NativeTimelineEvidence.Dash -> TimelineEvidence.Dash(availabilityStartTimeMs, periodStartMs)
    is NativeTimelineEvidence.Hls -> TimelineEvidence.Hls(samples.map {
        HlsTimelineSample(it.sequence, it.startTimeMs, it.durationMs, it.discontinuity)
    })
    is NativeTimelineEvidence.Replay -> TimelineEvidence.Replay(durationMs)
}

internal fun TimelineEvidence.native(): NativeTimelineEvidence = when (this) {
    is TimelineEvidence.Dash -> NativeTimelineEvidence.Dash(availabilityStartTimeMs, periodStartMs)
    is TimelineEvidence.Hls -> NativeTimelineEvidence.Hls(samples.map {
        NativeHlsTimelineSample(it.sequence, it.startTimeMs, it.durationMs, it.discontinuity)
    })
    is TimelineEvidence.Replay -> NativeTimelineEvidence.Replay(durationMs)
}

// English for the core's structured timing messages, checked against the
// vectors' `text` by TimingTextConformanceTest until the shared text catalog
// replaces the platforms' tables.

internal fun oldestResumeText(notice: OldestResumeNotice): String {
    val subject = when (val value = notice.subject) {
        is NoticeSubject.TheFeed -> "The feed"
        is NoticeSubject.BothFeeds -> "Both feeds"
        is NoticeSubject.Side -> value.side.name
    }
    val offset = if (notice.offsetNotKept) "; the offset was not kept" else ""
    return "$subject passed the oldest recorded point while paused, so playback resumed there$offset."
}

private fun markAlignmentText(alignment: MarkAlignment): String = when (alignment) {
    MarkAlignment.UNAVAILABLE -> "The marked estimate is unavailable or too large to align."
    MarkAlignment.NOT_NEEDED -> "No adjustment needed for these marks."
    MarkAlignment.AD_BLOCKED -> "Alignment refused during an advertisement. Mark again after it finishes."
    MarkAlignment.WINDOW_UNAVAILABLE -> "Full alignment is unavailable in the current playback window."
    MarkAlignment.REQUESTED -> "Alignment requested from the marked event."
    MarkAlignment.APPLIED -> "Alignment applied. Marks cleared; mark another matching event."
    MarkAlignment.NOT_NEEDED_CLEARED -> "No adjustment needed for these marks. Marks cleared; mark another matching event."
}

// The Timing panel's line under the Mark buttons.
internal fun eventMarkText(notice: EventMarkNotice): String = when (notice) {
    is EventMarkNotice.Updating -> "Updating marked estimate after adjustment…"
    is EventMarkNotice.Estimate -> {
        val offset = notice.offsetMs
        val seconds = String.format(java.util.Locale.getDefault(), "%.1f", kotlin.math.abs(offset / 1_000.0))
        val result = when {
            offset > 0 -> "A is about $seconds s ahead of B. Advance B to close the gap."
            offset < 0 -> "B is about $seconds s ahead of A. Advance A to close the gap."
            else -> "About $seconds s apart."
        }
        "${notice.alignment?.let { "${markAlignmentText(it)} " }.orEmpty()}Marked estimate: $result Press a Marked button to clear both marks."
    }
    is EventMarkNotice.Waiting -> notice.alignment?.let(::markAlignmentText)
        ?: "Waiting for both playback positions to update the marked estimate."
    is EventMarkNotice.Marked -> if (notice.side == FeedSide.A) "A marked. Mark B at the same event to align automatically."
        else "B marked. Mark A at the same event to align automatically."
    is EventMarkNotice.Prompt -> notice.alignment?.let(::markAlignmentText)
        ?: "Press Mark in each row when you see or hear the same event. The second mark aligns the feeds."
}
