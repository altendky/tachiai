package net.fstab.tachiai.platform.media

import net.fstab.tachiai.core.RelativeNudgePlan
import net.fstab.tachiai.core.liveForwardExceeded
import net.fstab.tachiai.core.liveForwardRoomMs
import net.fstab.tachiai.core.nudgeDelayLimited
import net.fstab.tachiai.core.relativeNudgePlan

internal enum class NativeRelativeNudgeOutcome { SELECTED, NO_CHANGE, UNAVAILABLE, AD_BLOCKED, NO_FULL_STEP }
internal data class NativeRelativeNudgePlan(
    val outcome: NativeRelativeNudgeOutcome,
    val side: NativeMixedSide? = null,
    val movementMs: Long? = null,
)

// Advance (#991: the rule is the shared core's). Positive = A selects later
// footage relative to B (A forward or B backward). Each candidate uses only
// its own window; unrelated clocks are never subtracted. The choice keeps the
// pair's tightest live margin away from a sliding window edge; a live feed
// never moves past its live point (#660, #707) or beyond the delay limit (#618).
internal fun nativeRelativeNudgePlan(a: NativeTimingSnapshot?, b: NativeTimingSnapshot?, deltaMs: Long): NativeRelativeNudgePlan =
    relativeNudgePlan(a?.core(), b?.core(), deltaMs).native()

internal fun RelativeNudgePlan.native() =
    NativeRelativeNudgePlan(NativeRelativeNudgeOutcome.valueOf(outcome.name), side?.native(), movementMs)

// True when the step's backward option (A back for a negative delta, B back
// for a positive one) is refused by the live delay limit (#618).
internal fun nativeNudgeDelayLimited(a: NativeTimingSnapshot?, b: NativeTimingSnapshot?, deltaMs: Long): Boolean =
    nudgeDelayLimited(a?.core(), b?.core(), deltaMs)

// How far a live feed can move forward before passing its live point, where a
// skip stops too (#660); null when the live point is unknown. Past it the feed
// only stalls, waiting for media the provider hasn't published yet (#707).
internal fun nativeLiveForwardRoomMs(sample: NativeTimingSnapshot): Long? = liveForwardRoomMs(sample.core())

internal fun nativeLiveForwardExceeded(sample: NativeTimingSnapshot, movementMs: Long): Boolean =
    liveForwardExceeded(sample.core(), movementMs)
