package net.fstab.tachiai.presentation

import net.fstab.tachiai.platform.diagnostics.diagnosticFields
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticField
import net.fstab.tachiai.core.ReplayResumeObservation
import net.fstab.tachiai.core.replayResumeLoadApply
import net.fstab.tachiai.core.replayResumeLoadStart
import net.fstab.tachiai.platform.media.NativeTimingSnapshot
import net.fstab.tachiai.platform.media.core

internal enum class ReplayResumeStatus { LOADING, AT_TARGET, STALLED, TIMED_OUT }

// A replay that seeked to its resume position (a retry position or a saved
// one) before it prepares (#655 part 2, #747). Loading a mid-item position can
// take longer than a fixed wait, for example while the sibling feed shares the
// route, so the wait is measured from loading progress: each increase of the
// player's buffered position since the seek counts. A resume that makes no
// progress for STALL_MS stops, and LIMIT_MS bounds one that never arrives.
// It applies the same way to an initial start, a Retry, an automatic recovery
// and a route switch; each starts a new load with its seek. The rules are the
// shared core's (#991).
internal class ReplayResumeLoad(val targetMs: Long, startedAtMs: Long) {
    companion object {
        const val STALL_MS = 8_000L
        const val LIMIT_MS = 30_000L
        const val TARGET_TOLERANCE_MS = 1_000L
    }

    private var state = replayResumeLoadStart(targetMs, startedAtMs)

    // A missing player or snapshot is no progress; the bounds still apply.
    fun observe(nowMs: Long, snapshot: NativeTimingSnapshot?): ReplayResumeStatus =
        replayResumeLoadApply(state, listOf(ReplayResumeObservation(nowMs, snapshot?.core()))).let {
            state = it.state
            ReplayResumeStatus.valueOf(it.outcomes.single().name)
        }

    // The feed did not finish preparing; not a player error.
    fun failure() = PrototypeFeedFailure(PrototypeFailureReason.PREPARATION_TIMEOUT)

    // Closed fields only: durations and a count, never positions or identities.
    fun summary(nowMs: Long) =
        "elapsedMs=${nowMs - state.startedAtMs} progressAgeMs=${nowMs - state.progressAtMs} progress=${state.progressCount}"
    // The same closed fields for the core's diagnostic line (#1320).
    fun closedFields(nowMs: Long): List<DiagnosticField> = diagnosticFields(
        DiagnosticKey.ELAPSED_MS to nowMs - state.startedAtMs, DiagnosticKey.PROGRESS_AGE_MS to nowMs - state.progressAtMs,
        DiagnosticKey.PROGRESS_COUNT to state.progressCount)
}
