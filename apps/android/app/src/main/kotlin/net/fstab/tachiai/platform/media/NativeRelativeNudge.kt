package net.fstab.tachiai.platform.media

import net.fstab.tachiai.core.RelativeNudgePlan

internal enum class NativeRelativeNudgeOutcome { SELECTED, NO_CHANGE, UNAVAILABLE, AD_BLOCKED, NO_FULL_STEP }
internal data class NativeRelativeNudgePlan(
    val outcome: NativeRelativeNudgeOutcome,
    val side: NativeMixedSide? = null,
    val movementMs: Long? = null,
)

// Advance (#991: the rule is the shared core's, relative_nudge_plan).
// Positive = A selects later footage relative to B (A forward or B backward).
internal fun RelativeNudgePlan.native() =
    NativeRelativeNudgePlan(NativeRelativeNudgeOutcome.valueOf(outcome.name), side?.native(), movementMs)
