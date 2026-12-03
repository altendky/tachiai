package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.PairOffsetDeviationConfig
import net.fstab.tachiai.core.PairOffsetDeviationEvent
import net.fstab.tachiai.core.pairOffsetDeviationApply
import net.fstab.tachiai.core.pairOffsetDeviationExhausted
import net.fstab.tachiai.core.pairOffsetDeviationStart
import net.fstab.tachiai.platform.media.NativeTimingSnapshot
import net.fstab.tachiai.platform.media.core

// Recovers an applied pair offset after a feed moved on its own. Example: on
// the SHIELD, ABEMA's player repositioned 16 s toward live at the end of a
// commercial pod, with no user action and no timing settlement, losing the
// alignment.
//
// After the offset settles, the first steady playing sample freezes the A/B
// relationship (attempt history lasts for the guard, one viewer session). Any change of pair, user playback intent or timing settlement
// (every seek, Mark, nudge, Pause, Play or Back to live) discards it.
//
// A correction is recommended only when all of these hold:
// - both clocks advanced in step with real time since the previous sample, so
//   a stalled or frozen position (as during ABEMA's breaks) never triggers it;
// - the relationship has moved beyond the threshold;
// - it stayed there for the sustain time.
//
// Attempts are spaced by a cooldown and capped within a rolling window, so the
// guard cannot loop. It is a heuristic over player clocks, not proof of
// content synchronization. The rules are the shared core's (#991).
internal class PairOffsetDeviationGuard(
    thresholdMs: Long = 3_000,
    coarseThresholdMs: Long = 10_000,
    sustainMs: Long = 2_000,
    steadyToleranceMs: Long = 400,
    steadyStepMs: Long = 1_000,
    maxSampleGapMs: Long = 3_000,
    cooldownMs: Long = 15_000,
    maxAttempts: Int = 3,
    attemptWindowMs: Long = 600_000,
) {
    private var state = pairOffsetDeviationStart(PairOffsetDeviationConfig(thresholdMs, coarseThresholdMs, sustainMs,
        steadyToleranceMs, steadyStepMs, maxSampleGapMs, cooldownMs, maxAttempts.toLong(), attemptWindowMs))
    private val pairs = TokenIds()

    private fun apply(event: PairOffsetDeviationEvent): Long? =
        pairOffsetDeviationApply(state, listOf(event)).let { state = it.state; it.outcomes.single() }

    // True once the rolling attempt cap is reached.
    val exhausted get() = pairOffsetDeviationExhausted(state)

    // Returns the alignRelative delta that restores the frozen relationship,
    // or null. active is false whenever the offset is not settled and applied
    // or playback is not plainly running.
    fun observe(pair: Any?, intentRevision: Long, settlementRevision: Long, active: Boolean,
        a: NativeTimingSnapshot?, b: NativeTimingSnapshot?, nowMs: Long): Long? =
        apply(PairOffsetDeviationEvent.Observe(pairs.id(pair), intentRevision, settlementRevision, active,
            a?.core(), b?.core(), nowMs))

    // The caller dispatched a recommended correction; only dispatched attempts
    // count toward the cooldown and cap.
    fun attempted(nowMs: Long) { apply(PairOffsetDeviationEvent.Attempted(nowMs)) }
}
