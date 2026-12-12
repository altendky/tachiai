package net.fstab.tachiai.platform.media

import net.fstab.tachiai.core.SkipHoldRefusal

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
