package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.pairOffsetTimelineCheck
import net.fstab.tachiai.platform.media.NativeTimelineConsistency
import net.fstab.tachiai.platform.media.NativeTimelineEvidence
import net.fstab.tachiai.platform.media.NativeTimingSnapshot
import net.fstab.tachiai.platform.media.core

internal data class PairOffsetTimelineCheck(val consistency: NativeTimelineConsistency, val correctionMs: Long? = null)

// This compares clock mappings, never the video/audio content or a displayed
// frame. The saved event can be outside the current seek window: only the new
// correction's targets will be checked by the normal native seek transaction.
// The rule is the shared core's (#1377).
internal fun checkPairOffsetTimeline(saved: PairOffsetCorrespondence?, a: NativeTimingSnapshot?,
    b: NativeTimingSnapshot?, aTimeline: NativeTimelineEvidence?, bTimeline: NativeTimelineEvidence?): PairOffsetTimelineCheck =
    pairOffsetTimelineCheck(saved?.core(), a?.core(), b?.core(), aTimeline?.core(), bTimeline?.core()).let {
        PairOffsetTimelineCheck(NativeTimelineConsistency.valueOf(it.consistency.name), it.correctionMs)
    }
