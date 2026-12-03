package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.FeedAiring
import net.fstab.tachiai.core.FeedAiringEvent
import net.fstab.tachiai.core.FeedAiringOutcome
import net.fstab.tachiai.core.FeedAiringProgram
import net.fstab.tachiai.core.FeedAiringResult
import net.fstab.tachiai.core.FeedAiringSlot
import net.fstab.tachiai.core.FeedAiringState
import net.fstab.tachiai.core.feedAiringApply
import net.fstab.tachiai.provider.catalog.CatalogAiring
import net.fstab.tachiai.provider.catalog.CatalogFailure
import net.fstab.tachiai.provider.catalog.CatalogResult
import net.fstab.tachiai.provider.catalog.CatalogScheduledProgram

internal class FeedAiringToken internal constructor(internal val id: Long = nextFeedId()) {
    override fun toString() = "FeedAiringToken"
}

// A waiting channel's scheduled program (#560), from the provider's schedule.
// Presentation-thread state for the shared core's lookup policy. The waiting
// pane never waits for it: the caller asks begin() on each refresh of the
// waiting state, runs at most one lookup at a time on its own worker, and
// hands the result to complete(), which drops any result but the latest
// lookup's. An answer is reused until it is stale or its program boundary has
// passed; failures back off. Lookups never run more often than once a minute,
// the waiting checks' own cadence. Program titles stay here.
internal class FeedAiringLookup {
    companion object {
        const val FRESH_MS = 30 * 60_000L
        const val FAILURE_MS = 5 * 60_000L
    }

    private var state: FeedAiringState? = null
    // The core's answer, whose program titles stay on this side.
    private var answer: CatalogAiring? = null

    private fun apply(event: FeedAiringEvent): FeedAiringOutcome {
        val applied = feedAiringApply(state, listOf(event))
        state = applied.state
        return applied.outcomes.single()
    }

    fun begin(nowElapsedMs: Long, nowEpochMs: Long): FeedAiringToken? {
        val token = FeedAiringToken()
        val begun = (apply(FeedAiringEvent.Begin(nowElapsedMs, nowEpochMs, token.id)) as FeedAiringOutcome.Begun).lookup
        return token.takeIf { begun == it.id }
    }

    // Whether this was the latest lookup; a superseded result changes nothing.
    fun complete(token: FeedAiringToken, result: CatalogResult<CatalogAiring>, nowElapsedMs: Long, nowEpochMs: Long): Boolean {
        fun program(value: CatalogScheduledProgram?) = value?.let { FeedAiringProgram(it.startEpochMs, it.endEpochMs) }
        val core = when (result) {
            is CatalogResult.Value -> FeedAiringResult.Found(FeedAiring(program(result.value.current), program(result.value.next)))
            is CatalogResult.Failure -> if (result.reason == CatalogFailure.UNSUPPORTED) FeedAiringResult.Unsupported
                else FeedAiringResult.Failed(result.retryAtEpochMs)
        }
        val accepted = (apply(FeedAiringEvent.Complete(token.id, core, nowElapsedMs, nowEpochMs)) as FeedAiringOutcome.Accepted).value
        if (accepted && result is CatalogResult.Value) answer = result.value
        return accepted
    }

    // The scheduled program to show at nowEpochMs, if any: the one on now,
    // otherwise the next one that hasn't started.
    fun program(nowEpochMs: Long): FeedWaitingProgram? {
        val pick = (apply(FeedAiringEvent.Program(nowEpochMs)) as FeedAiringOutcome.Program).pick ?: return null
        val known = checkNotNull(answer)
        val title = checkNotNull(if (pick.slot == FeedAiringSlot.CURRENT) known.current else known.next).title
        return FeedWaitingProgram(title, pick.program.startEpochMs, pick.program.endEpochMs, now = pick.slot == FeedAiringSlot.CURRENT)
    }

    // The known start closest to now, which times the waiting checks.
    fun start(nowEpochMs: Long): Long? = (apply(FeedAiringEvent.Start(nowEpochMs)) as FeedAiringOutcome.Start).epochMs
}
