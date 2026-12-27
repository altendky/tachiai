package net.fstab.tachiai.platform.media

import net.fstab.tachiai.core.OldestResumeNotice
import net.fstab.tachiai.core.OldestResumePlan
import net.fstab.tachiai.core.SideTarget
import net.fstab.tachiai.core.behindLivePointMs
import net.fstab.tachiai.core.compareTimelineEvidence
import net.fstab.tachiai.core.delayBuildNeedMs
import net.fstab.tachiai.core.delayBuildPlan
import net.fstab.tachiai.core.delayBuildRecordedMs
import net.fstab.tachiai.core.delayBuildRemainingMs
import net.fstab.tachiai.core.liveDelayMs
import net.fstab.tachiai.core.liveDelayRoomMs
import net.fstab.tachiai.core.liveForwardExceeded
import net.fstab.tachiai.core.liveForwardRoomMs
import net.fstab.tachiai.core.livePlan
import net.fstab.tachiai.core.liveSkipRange
import net.fstab.tachiai.core.markedAlignmentPlan
import net.fstab.tachiai.core.oldestResumeNotice
import net.fstab.tachiai.core.oldestResumePlan
import net.fstab.tachiai.core.pairSkipPlan
import net.fstab.tachiai.core.relativeNudgePlan
import net.fstab.tachiai.core.replayStartPlan
import net.fstab.tachiai.core.skipPlanDrift as coreSkipPlanDrift
import net.fstab.tachiai.core.timingConstants

// The tests' views of the shared core's timing rules (#991, #1502), in
// Android's types. The app calls the core directly; these only keep the tests'
// signatures.

internal val LIVE_DELAY_LIMIT_MS: Long = timingConstants().liveDelayLimitMs
internal val LIVE_OLDEST_RESUME_MARGIN_MS: Long = timingConstants().liveOldestResumeMarginMs
internal val DELAY_BUILD_HOLD_MARGIN_MS: Long = timingConstants().delayBuildHoldMarginMs
internal val DELAY_BUILD_REANCHOR_LIMIT: Int = timingConstants().delayBuildReanchorLimit.toInt()
internal val SKIP_END_MARGIN_MS: Long = timingConstants().skipEndMarginMs
internal val LIVE_SKIP_START_MARGIN_MS: Long = timingConstants().liveSkipStartMarginMs

internal fun nativeDelayBuildPlan(a: NativeTimingSnapshot?, b: NativeTimingSnapshot?, deltaMs: Long): NativeDelayBuildPlan =
    delayBuildPlan(a?.core(), b?.core(), deltaMs).native()

internal fun nativeDelayBuildRecordedMs(positionMs: Long?, movementMs: Long): Long =
    delayBuildRecordedMs(positionMs, movementMs)

internal fun nativeDelayBuildNeedMs(movementMs: Long, peerAdvanceMs: Long, heldAdvanceMs: Long): Long =
    delayBuildNeedMs(movementMs, peerAdvanceMs, heldAdvanceMs)

internal fun nativeDelayBuildRemainingMs(movementMs: Long, peerAdvanceMs: Long, heldAdvanceMs: Long): Long =
    delayBuildRemainingMs(movementMs, peerAdvanceMs, heldAdvanceMs)

internal fun nativeLiveDelayMs(sample: NativeTimingSnapshot): Long? = liveDelayMs(sample.core())

internal fun nativeLiveDelayRoomMs(sample: NativeTimingSnapshot): Long? = liveDelayRoomMs(sample.core())

internal data class NativeOldestResumeTarget(val side: NativeMixedSide, val targetMs: Long)
internal data class NativeOldestResumePlan(val targets: List<NativeOldestResumeTarget>, val keepsOffset: Boolean,
    val stale: Set<NativeMixedSide>)

internal fun OldestResumePlan.native() =
    NativeOldestResumePlan(targets.map { NativeOldestResumeTarget(it.side.native(), it.targetMs) },
        keepsOffset, stale.mapTo(LinkedHashSet()) { it.native() })

internal fun nativeOldestResumeNotice(plan: NativeOldestResumePlan, pair: Boolean): OldestResumeNotice =
    oldestResumeNotice(OldestResumePlan(plan.targets.map { SideTarget(it.side.core(), it.targetMs) },
        plan.keepsOffset, plan.stale.map { it.core() }), pair)

internal fun nativeOldestResumePlan(feeds: Map<NativeMixedSide, NativeTimingSnapshot?>): NativeOldestResumePlan? =
    oldestResumePlan(feeds.core())?.native()

internal fun skipPlanDrift(initial: NativePairSkipPlan, fresh: NativePairSkipPlan): NativeMixedSide? =
    coreSkipPlanDrift(initial.core(), fresh.core())?.native()

internal fun nativeBehindLivePointMs(sample: NativeTimingSnapshot): Long? = behindLivePointMs(sample.core())

internal data class NativeLiveSkipRange(val oldestMs: Long, val liveMs: Long, val positionMs: Long)

internal fun nativeLiveSkipRange(sample: NativeTimingSnapshot): NativeLiveSkipRange? =
    liveSkipRange(sample.core())?.let { NativeLiveSkipRange(it.oldestMs, it.liveMs, it.positionMs) }

internal fun nativePairSkipPlan(feeds: Map<NativeMixedSide, NativeTimingSnapshot?>, deltaMs: Long): NativePairSkipPlan =
    pairSkipPlan(feeds.core(), deltaMs).native()

internal fun nativeLivePlan(feeds: Map<NativeMixedSide, NativeTimingSnapshot?>): NativePairSkipPlan =
    livePlan(feeds.core()).native()

internal fun nativeReplayStartPlan(feeds: Map<NativeMixedSide, NativeTimingSnapshot?>): NativePairSkipPlan =
    replayStartPlan(feeds.core()).native()

internal fun nativeRelativeNudgePlan(a: NativeTimingSnapshot?, b: NativeTimingSnapshot?, deltaMs: Long): NativeRelativeNudgePlan =
    relativeNudgePlan(a?.core(), b?.core(), deltaMs).native()

internal fun nativeLiveForwardRoomMs(sample: NativeTimingSnapshot): Long? = liveForwardRoomMs(sample.core())

internal fun nativeLiveForwardExceeded(sample: NativeTimingSnapshot, movementMs: Long): Boolean =
    liveForwardExceeded(sample.core(), movementMs)

internal fun nativeMarkedAlignmentPlan(a: NativeTimingSnapshot?, b: NativeTimingSnapshot?, delta: Long): NativeAlignmentPlan =
    markedAlignmentPlan(a?.core(), b?.core(), delta).native()

internal fun compareNativeTimelineEvidence(saved: NativeTimelineEvidence?,
    current: NativeTimelineEvidence?): NativeTimelineConsistency =
    NativeTimelineConsistency.valueOf(compareTimelineEvidence(saved?.core(), current?.core()).name)
