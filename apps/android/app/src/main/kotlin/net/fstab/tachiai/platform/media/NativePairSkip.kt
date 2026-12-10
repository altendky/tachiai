package net.fstab.tachiai.platform.media

import net.fstab.tachiai.core.SkipHoldRefusal
import net.fstab.tachiai.core.behindLivePointMs
import net.fstab.tachiai.core.livePlan
import net.fstab.tachiai.core.liveSkipRange
import net.fstab.tachiai.core.pairSkipPlan
import net.fstab.tachiai.core.replayStartPlan
import net.fstab.tachiai.core.skipPlanDrift as coreSkipPlanDrift
import net.fstab.tachiai.core.timingConstants

// The skip, Live and Start over rules are the shared core's (#991); these
// keep Android's signatures and types.

// fromMs and targetMs are window positions, dispatched in the same call that
// planned them. A live feed's window slides, so its target is also given on
// its content clock (liveClock), which settlement compares instead (#660).
internal data class NativeSkipTarget(val side: NativeMixedSide, val fromMs: Long, val targetMs: Long,
    val liveClock: Boolean = false, val targetClockMs: Long = targetMs)

// One movement shared by every feed, so a pair keeps its relative offset (#655).
// blockedBy names the feed that refused; limitedBy the feed whose start or end
// shortened (CLAMPED) or prevented (NO_CHANGE) the movement. limitedAtLive:
// that limit was a live feed's live point. OUTSIDE_WINDOW with blockedBy: that
// feed is outside its window and this movement can't bring it back. Only Live
// can give up the shared movement (keepsOffset false): each live feed then
// moves to its own live point, and movementMs is the largest of those moves.
internal data class NativePairSkipPlan(
    val outcome: NativeSeekOutcome,
    val movementMs: Long = 0,
    val targets: List<NativeSkipTarget> = emptyList(),
    val blockedBy: NativeMixedSide? = null,
    val limitedBy: NativeMixedSide? = null,
    val limitedAtLive: Boolean = false,
    val keepsOffset: Boolean = true,
    // Why a pair refused after holding both feeds, naming the feed (#660).
    val reason: SkipHoldRefusal? = null,
)

// A plan rechecked after holding both feeds differs from the one made while
// they played by the few milliseconds between the reads: a playing feed's
// position, and a live point taken from the continuous live offset, move on.
// More than this is a real change (#660).
internal val HOLD_RECHECK_TOLERANCE_MS: Long = timingConstants().holdRecheckToleranceMs

// The feed whose planned move changed between the plan made before holding
// and the held recheck: moved in one and not the other, by a movement more
// than the tolerance apart, or with the offset kept in one and not the other.
// Null when they agree.
internal fun skipPlanDrift(initial: NativePairSkipPlan, fresh: NativePairSkipPlan): NativeMixedSide? =
    coreSkipPlanDrift(initial.core(), fresh.core())?.native()

// A forward skip stops this far before the nearest end, so skipping never ends
// a feed (an ended feed fails into Play again); playing to the end is unchanged.
internal val SKIP_END_MARGIN_MS: Long = timingConstants().skipEndMarginMs

// A backward skip on a live feed stops this far after the oldest point its
// window holds, so the target is not dropped from the sliding window while a
// pair skip settles (#660).
internal val LIVE_SKIP_START_MARGIN_MS: Long = timingConstants().liveSkipStartMarginMs

// How far a live feed plays behind its live point. The live point is where
// the player aims to play: its target live offset behind the live edge. The
// player's live offset is continuous, so this doesn't jump as the window
// refreshes. Without a target, the window's default position stands in for
// the live point; that one moves in steps with each refresh (#660).
internal fun nativeBehindLivePointMs(sample: NativeTimingSnapshot): Long? = behindLivePointMs(sample.core())

// A live feed's skip range within its current window, as window positions:
// from just after the oldest available point to the live point. Null when
// the window, its live point or a stable content clock is unknown.
internal data class NativeLiveSkipRange(val oldestMs: Long, val liveMs: Long, val positionMs: Long)

internal fun nativeLiveSkipRange(sample: NativeTimingSnapshot): NativeLiveSkipRange? =
    liveSkipRange(sample.core())?.let { NativeLiveSkipRange(it.oldestMs, it.liveMs, it.positionMs) }

// Skip and scrub for a single feed or a pair (#655 part 1), replays and live
// feeds alike (#660). Every listed feed moves by the same amount: the request
// is shortened so no feed leaves its range, and if any feed cannot move
// (advertisement, unsupported, unavailable) none moves. A replay's range is
// its whole length less the end margin; a live feed's is what its window
// holds, up to its live point, so a skip never builds delay and a forward
// skip to the right end returns the nearer feed to live, keeping the offset.
// Each target is checked with the shared Rust relative-seek rule. Unrelated
// clocks are never subtracted.
//
// A live feed that slid behind its window (paused or stalled past its oldest
// point) can only move forward, and only far enough to land back inside it;
// a smaller shared movement is refused as OUTSIDE_WINDOW naming that feed.
internal fun nativePairSkipPlan(feeds: Map<NativeMixedSide, NativeTimingSnapshot?>, deltaMs: Long): NativePairSkipPlan =
    pairSkipPlan(feeds.core(), deltaMs).native()

// Live (user, 2026-11-25): to the right end, so a pair moves together until
// the nearer feed is live, keeping its offset. When a feed is outside its
// window and the shared movement can't bring it back, Live still brings the
// view to live: each live feed moves to its own live point and the offset is
// not kept (#660). Replays stay where they are in that case.
internal fun nativeLivePlan(feeds: Map<NativeMixedSide, NativeTimingSnapshot?>): NativePairSkipPlan =
    livePlan(feeds.core()).native()

// Start over in a view pairing a replay with a live feed (user, 2026-12-02):
// each replay moves back to its start (0:00) and a live feed is not moved, so
// the offset is not kept. As with any pair move, if a feed is not ready or is
// in an advertisement, or a replay can't seek, none moves. NO_CHANGE names a
// replay already at its start.
internal fun nativeReplayStartPlan(feeds: Map<NativeMixedSide, NativeTimingSnapshot?>): NativePairSkipPlan =
    replayStartPlan(feeds.core()).native()
