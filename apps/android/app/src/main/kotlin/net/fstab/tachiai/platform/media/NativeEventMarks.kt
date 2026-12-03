package net.fstab.tachiai.platform.media

import net.fstab.tachiai.core.EventMarksEvent
import net.fstab.tachiai.core.EventMarksOutcome
import net.fstab.tachiai.core.EventMarksState
import net.fstab.tachiai.core.eventMarksApply
import net.fstab.tachiai.presentation.PairOffsetCorrespondence

// Session-local observations of the same user-identified event (#991: the
// rules are the shared core's). The viewer clears these when either member
// changes. No mark seeks, pauses or saves media.
internal class NativeEventMarks {
    private var state: EventMarksState? = null
    val markedA get() = state?.a != null
    val markedB get() = state?.b != null
    val complete get() = markedA && markedB

    private fun apply(event: EventMarksEvent): EventMarksOutcome {
        val update = eventMarksApply(state, listOf(event))
        state = update.state
        return update.outcomes.single()
    }

    private fun answer(event: EventMarksEvent) = (apply(event) as EventMarksOutcome.Answer).value

    fun clear() { apply(EventMarksEvent.Clear) }

    fun canMark(sa: NativeTimingSnapshot?, sb: NativeTimingSnapshot?,
        aTimeline: NativeTimelineEvidence? = null, bTimeline: NativeTimelineEvidence? = null): Boolean =
        answer(EventMarksEvent.CanMark(sa?.core(), sb?.core(), aTimeline?.core(), bTimeline?.core()))

    fun mark(side: NativeMixedSide, sa: NativeTimingSnapshot?, sb: NativeTimingSnapshot?,
        aTimeline: NativeTimelineEvidence? = null, bTimeline: NativeTimelineEvidence? = null): Boolean =
        answer(EventMarksEvent.Mark(side.core(), sa?.core(), sb?.core(), aTimeline?.core(), bTimeline?.core()))

    fun correspondence(): PairOffsetCorrespondence? {
        val ma = state?.a ?: return null
        val mb = state?.b ?: return null
        return PairOffsetCorrespondence(ma.clockMs, mb.clockMs, ma.sliding, mb.sliding,
            ma.timeline?.native(), mb.timeline?.native(), residualMs = 0L)
    }

    // Each subtraction uses one feed's own clock. The two providers' origins
    // are never compared. Positive means A is ahead of B for the marked event.
    fun offsetMs(sa: NativeTimingSnapshot?, sb: NativeTimingSnapshot?,
        aTimeline: NativeTimelineEvidence? = null, bTimeline: NativeTimelineEvidence? = null): Long? =
        (apply(EventMarksEvent.Offset(sa?.core(), sb?.core(), aTimeline?.core(), bTimeline?.core()))
            as EventMarksOutcome.Offset).offsetMs
}
