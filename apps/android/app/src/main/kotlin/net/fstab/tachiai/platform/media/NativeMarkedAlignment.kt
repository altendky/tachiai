package net.fstab.tachiai.platform.media

import net.fstab.tachiai.core.AlignmentTarget
import net.fstab.tachiai.core.MarkedAlignmentPlan
import net.fstab.tachiai.core.TimingSettlement
import net.fstab.tachiai.core.markedAlignmentPlan

// An observed completed timing transaction, separate from requested history.
internal data class NativeTimingSettlement(val revision: Long, val deltaMs: Long)
internal fun NativeTimingSettlement.core() = TimingSettlement(revision, deltaMs)

internal data class NativeAlignmentTarget(val side: NativeMixedSide, val movementMs: Long,
    val targetMs: Long, val targetClockMs: Long, val liveClock: Boolean)
internal data class NativeAlignmentPlan(val outcome: NativeSeekOutcome, val targets: List<NativeAlignmentTarget> = emptyList(),
    val availableMagnitudeMs: Long? = null, val delayLimited: Boolean = false)
internal data class NativePendingSeekDiagnostic(val side: NativeMixedSide, val targetClockMs: Long,
    val actualClockMs: Long?, val liveClock: Boolean, val clockKindMatches: Boolean,
    val state: Int?, val playing: Boolean?, val playWhenReady: Boolean?, val playingAd: Boolean?,
    val toleranceMs: Long, val elapsedMs: Long)

// Mark-only exact alignment (#991: the rule is the shared core's). Each
// target belongs to its own source clock. Ordinary relative nudges continue
// to require a single complete movement.
internal fun nativeMarkedAlignmentPlan(a: NativeTimingSnapshot?, b: NativeTimingSnapshot?, delta: Long): NativeAlignmentPlan =
    markedAlignmentPlan(a?.core(), b?.core(), delta).native()

internal fun MarkedAlignmentPlan.native() = NativeAlignmentPlan(outcome.native(), targets.map {
    NativeAlignmentTarget(it.side.native(), it.movementMs, it.targetMs, it.targetClockMs, it.liveClock)
}, availableMagnitudeMs, delayLimited)

internal fun NativeAlignmentPlan.core() = MarkedAlignmentPlan(outcome.core(), targets.map {
    AlignmentTarget(it.side.core(), it.movementMs, it.targetMs, it.targetClockMs, it.liveClock)
}, availableMagnitudeMs, delayLimited)
