package net.fstab.tachiai.platform.media

import net.fstab.tachiai.core.OldestResumeNotice
import net.fstab.tachiai.core.OldestResumePlan
import net.fstab.tachiai.core.PlayPlan
import net.fstab.tachiai.core.SideTarget
import net.fstab.tachiai.core.StaleLiveResume
import net.fstab.tachiai.core.behindLiveMs
import net.fstab.tachiai.core.configuredLiveStartMs
import net.fstab.tachiai.core.liveDelayExceeded
import net.fstab.tachiai.core.liveDelayMs
import net.fstab.tachiai.core.liveDelayRoomMs
import net.fstab.tachiai.core.liveRewindSpanMs as coreLiveRewindSpanMs
import net.fstab.tachiai.core.oldestResumeNotice
import net.fstab.tachiai.core.oldestResumePlan
import net.fstab.tachiai.core.playPlan
import net.fstab.tachiai.core.staleLiveResume
import net.fstab.tachiai.core.timingConstants

// #618: how much history a live feed's in-memory rewind buffer keeps. The rule
// is the same for every provider; only the recorder is format specific.
//
// - Floor: the provider's own window plus 2 minutes, so skipping back is instant.
// - Growth: the feed's current distance behind live plus a 30 s margin, so a
//   feed that is held or offset further behind keeps what it needs.
// - Cap: a 6:00 delay, or 256 MB per feed, whichever comes first.
//
// The span is recomputed on every manifest or playlist refresh, and ordinary
// oldest-first eviction shrinks it as soon as the delay drops.
// The values are the shared core's (#1377).
internal val LIVE_REWIND_FLOOR_BEYOND_WINDOW_MS: Long = timingConstants().liveRewindFloorBeyondWindowMs
internal val LIVE_REWIND_MARGIN_MS: Long = timingConstants().liveRewindMarginMs
internal val LIVE_DELAY_LIMIT_MS: Long = timingConstants().liveDelayLimitMs
internal val LIVE_REWIND_MAX_SPAN_MS: Long = timingConstants().liveRewindMaxSpanMs
internal val LIVE_REWIND_MAX_BYTES: Long = timingConstants().liveRewindMaxBytes

// The rules below are the shared core's (#991); these keep Android's signatures.

// How far behind the newest recorded media a feed keeps history.
internal fun liveRewindSpanMs(providerWindowMs: Long, behindLiveMs: Long): Long =
    coreLiveRewindSpanMs(providerWindowMs, behindLiveMs)

// The one live value that sizes a feed's buffer: the player's continuous
// distance behind live, else its distance behind the live window's end.
internal fun nativeBehindLiveMs(liveOffsetMs: Long?, durationMs: Long?, positionMs: Long?): Long? =
    behindLiveMs(liveOffsetMs, durationMs, positionMs)

// How far a live feed is held behind its own live point: its distance behind
// live less the player's normal live latency (window end to default position).
internal fun nativeLiveDelayMs(sample: NativeTimingSnapshot): Long? = liveDelayMs(sample.core())

// How much further back a live feed may move before passing the delay limit;
// null for a replay, which has no limit.
internal fun nativeLiveDelayRoomMs(sample: NativeTimingSnapshot): Long? = liveDelayRoomMs(sample.core())

// True when moving this live feed by movementMs (negative = back) would hold
// it further behind live than the delay limit.
internal fun nativeLiveDelayExceeded(sample: NativeTimingSnapshot, movementMs: Long): Boolean =
    liveDelayExceeded(sample.core(), movementMs)

// A paused live feed that fell past its oldest recorded point resumes this far
// inside the window, so the next eviction does not immediately pass it again.
internal val LIVE_OLDEST_RESUME_MARGIN_MS: Long = timingConstants().liveOldestResumeMarginMs

// #895: Media3 places an HLS live window's default position by the device
// clock: the configured target behind "now", where the window's end in
// wall-clock time comes from the playlist's first program date-time plus the
// listed durations. When the playlist's dates run ahead of the device clock,
// that default slides back toward the oldest segment, which a 32 s Twitch
// window cannot afford. A default more than one target further behind the
// window's end than the configured target is replaced by a start that far
// behind the end within the window itself; otherwise Media3's default stands.
internal fun nativeConfiguredLiveStartMs(durationMs: Long?, defaultPositionMs: Long?, targetOffsetMs: Long?): Long? =
    configuredLiveStartMs(durationMs, defaultPositionMs, targetOffsetMs)

// #895: where a playing live feed whose loaded media all lies before its
// window start resumes. The first time, just inside the oldest listed point,
// as Play does. A feed that falls behind again before it has played since its
// last seek could not load that point before the window moved past it, so it
// resumes at its live start instead of the same margin again.
internal sealed interface NativeStaleLiveResume {
    data class Oldest(val targetMs: Long) : NativeStaleLiveResume
    data object LiveDefault : NativeStaleLiveResume
}

internal fun nativeStaleLiveResume(positionMs: Long, bufferedMs: Long?, durationMs: Long?, playWhenReady: Boolean,
    playingAd: Boolean, playedSinceSeek: Boolean): NativeStaleLiveResume? =
    when (val resume = staleLiveResume(positionMs, bufferedMs, durationMs, playWhenReady, playingAd, playedSinceSeek)) {
        null -> null
        is StaleLiveResume.Oldest -> NativeStaleLiveResume.Oldest(resume.targetMs)
        is StaleLiveResume.LiveDefault -> NativeStaleLiveResume.LiveDefault
    }

internal data class NativeOldestResumeTarget(val side: NativeMixedSide, val targetMs: Long)
internal data class NativeOldestResumePlan(val targets: List<NativeOldestResumeTarget>, val keepsOffset: Boolean,
    val stale: Set<NativeMixedSide>)

// #618: Play on a paused live feed that fell past its oldest recorded point
// resumes from that point instead of failing. Every listed feed moves forward
// by the same amount when all of them can, so a pair keeps its offset;
// otherwise only the stale feeds move. Null when some feed is outside its
// window in a way this cannot repair (unknown, or ahead of its end).
internal fun nativeOldestResumePlan(feeds: Map<NativeMixedSide, NativeTimingSnapshot?>): NativeOldestResumePlan? =
    oldestResumePlan(feeds.core())?.native()

private fun OldestResumePlan.native() =
    NativeOldestResumePlan(targets.map { NativeOldestResumeTarget(it.side.native(), it.targetMs) },
        keepsOffset, stale.mapTo(LinkedHashSet()) { it.native() })

// Play's checks (#1377), the shared core's: every feed the transport controls
// is ready; a live feed paused past its oldest recorded point resumes there;
// one still outside its window fails as LIVE_WINDOW_EXPIRED.
internal sealed interface NativePlayPlan {
    data object NoFeeds : NativePlayPlan
    data object NotReady : NativePlayPlan
    data class ResumeOldest(val plan: NativeOldestResumePlan) : NativePlayPlan
    data class Stale(val sides: Set<NativeMixedSide>) : NativePlayPlan
    data object Play : NativePlayPlan
}

internal fun nativePlayPlan(feeds: Map<NativeMixedSide, NativeTimingSnapshot?>, checkLiveWindow: Boolean): NativePlayPlan =
    when (val plan = playPlan(feeds.core(), checkLiveWindow)) {
        is PlayPlan.NoFeeds -> NativePlayPlan.NoFeeds
        is PlayPlan.NotReady -> NativePlayPlan.NotReady
        is PlayPlan.ResumeOldest -> NativePlayPlan.ResumeOldest(plan.plan.native())
        is PlayPlan.Stale -> NativePlayPlan.Stale(plan.sides.mapTo(LinkedHashSet()) { it.native() })
        is PlayPlan.Play -> NativePlayPlan.Play
    }

internal fun nativeOldestResumeNotice(plan: NativeOldestResumePlan, pair: Boolean): OldestResumeNotice =
    oldestResumeNotice(OldestResumePlan(plan.targets.map { SideTarget(it.side.core(), it.targetMs) },
        plan.keepsOffset, plan.stale.map { it.core() }), pair)
