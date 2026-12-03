package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.PairOffsetDriftEvent
import net.fstab.tachiai.core.PairOffsetDriftState
import net.fstab.tachiai.core.pairOffsetDriftApply
import net.fstab.tachiai.platform.media.NativeTimelineEvidence
import net.fstab.tachiai.platform.media.NativeTimingSnapshot
import net.fstab.tachiai.platform.media.core

internal enum class PairOffsetDriftStatus { UNKNOWN, CHANGED, BLOCKED, MEASURING }

// Relative progress only. No provider clocks, source identifiers or pair tokens
// escape the observer. Positive drift means A progressed farther than B.
internal data class PairOffsetDriftSample(val status: PairOffsetDriftStatus, val driftMs: Long? = null,
    val baselineAgeMs: Long? = null, val segment: Long = 0)

// Diagnostic observation, never alignment authority or a reason to seek. Each
// content clock is compared only with its own baseline. Consistent manifest
// witnesses advance each sample while the baseline clocks remain fixed. The
// rules are the shared core's (#991); tokens cross as ids.
internal class PairOffsetDriftObserver {
    private var state: PairOffsetDriftState? = null
    private val pairs = TokenIds()
    private val timings = TokenIds()

    private fun apply(event: PairOffsetDriftEvent): PairOffsetDriftSample? =
        pairOffsetDriftApply(state, listOf(event)).let { update ->
            state = update.state
            update.outcomes.single()?.let {
                PairOffsetDriftSample(PairOffsetDriftStatus.valueOf(it.status.name), it.driftMs, it.baselineAgeMs, it.segment)
            }
        }

    fun clear() { apply(PairOffsetDriftEvent.Clear) }

    fun observe(pairToken: Any?, intentRevision: Long, timingToken: Any?,
        a: NativeTimingSnapshot?, b: NativeTimingSnapshot?, aTimeline: NativeTimelineEvidence?,
        bTimeline: NativeTimelineEvidence?, nowMs: Long, blocked: Boolean = false): PairOffsetDriftSample =
        checkNotNull(apply(PairOffsetDriftEvent.Observe(pairs.id(pairToken), intentRevision, timings.id(timingToken),
            a?.core(), b?.core(), aTimeline?.core(), bTimeline?.core(), nowMs, blocked)))
}

// Host ids for tokens compared by identity with the previous one: the same
// object keeps its id, any other gets a new one.
internal class TokenIds {
    private var last: Any? = null
    private var lastId = 0L

    fun id(token: Any?): Long? {
        if (token == null) return null
        if (token !== last) { last = token; lastId++ }
        return lastId
    }
}
