package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.PairOffsetClockPoint as CorePairOffsetClockPoint
import net.fstab.tachiai.core.PairOffsetRetryEvent
import net.fstab.tachiai.core.PairOffsetRetryReference
import net.fstab.tachiai.core.pairOffsetClockPoint as corePairOffsetClockPoint
import net.fstab.tachiai.core.pairOffsetRestoreDeltaMs as corePairOffsetRestoreDeltaMs
import net.fstab.tachiai.core.pairOffsetRetryApply
import net.fstab.tachiai.platform.media.NativeTimingSnapshot
import net.fstab.tachiai.platform.media.core

// Session-only fallback when provider timeline continuity cannot be verified.
// Live clocks use distance behind live and a monotonic sample time; unrelated
// provider timestamps are never subtracted. The last playing relationship
// already includes the applied offset, including a split seek. Prefer the
// player's continuous live offset: a live window's duration only changes when
// its playlist/manifest refreshes, so distance behind the window end saws by
// up to one refresh interval. Both samples of one feed must use the same kind.
// One feed's playing clock on a monotonic sample timeline: live uses distance
// behind live, replay its position. Null unless plainly playing at normal speed.
// The rules are the shared core's (#991).
internal data class PairOffsetClockPoint(val clockMs: Long, val sliding: Boolean, val liveOffset: Boolean)

internal fun pairOffsetClockPoint(value: NativeTimingSnapshot?, nowMs: Long): PairOffsetClockPoint? =
    corePairOffsetClockPoint(value?.core(), nowMs)?.native()

internal fun PairOffsetClockPoint.core() = CorePairOffsetClockPoint(clockMs, sliding, liveOffset)
internal fun CorePairOffsetClockPoint.native() = PairOffsetClockPoint(clockMs, sliding, liveOffset)

// The movement that restores a saved A/B relationship, in alignRelative terms.
internal fun pairOffsetRestoreDeltaMs(savedA: PairOffsetClockPoint, savedB: PairOffsetClockPoint,
    a: PairOffsetClockPoint, b: PairOffsetClockPoint): Long? =
    corePairOffsetRestoreDeltaMs(savedA.core(), savedB.core(), a.core(), b.core())

internal class PairOffsetRetryEstimate {
    private var reference: PairOffsetRetryReference? = null

    private fun apply(event: PairOffsetRetryEvent): Long? =
        pairOffsetRetryApply(reference, listOf(event)).let { reference = it.state; it.outcomes.single() }

    // An accepted timing edit supersedes this relationship even if the next
    // playing sample is delayed by pause, storage, failure or buffering.
    fun clear() { apply(PairOffsetRetryEvent.Clear) }

    fun remember(a: NativeTimingSnapshot?, b: NativeTimingSnapshot?, nowMs: Long) {
        apply(PairOffsetRetryEvent.Remember(a?.core(), b?.core(), nowMs))
    }

    fun correctionMs(a: NativeTimingSnapshot?, b: NativeTimingSnapshot?, nowMs: Long): Long? =
        apply(PairOffsetRetryEvent.Correction(a?.core(), b?.core(), nowMs))
}
