package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.GlossaryAiring
import net.fstab.tachiai.core.GlossaryProgram
import net.fstab.tachiai.core.glossaryAiring
import net.fstab.tachiai.provider.catalog.CatalogAiring
import net.fstab.tachiai.provider.catalog.CatalogResult

internal class FrameTextAiringToken internal constructor() {
    override fun toString() = "FrameTextAiringToken"
}

// A live channel's airing programme for the glossary (#1752, user decision
// 2026-12-16): while Translate text in video runs on a live ABEMA channel,
// the title of the programme airing now counts among its stream's names. The
// shared core decides which names count and when to look the schedule up:
// at the start, unless the stream's names alone choose the glossary, then
// again when the airing programme ends. The names stay as decided until the
// next answer. A failed lookup keeps the schedule already known, so it never
// retries sooner. Presentation-thread state; titles are never logged.
internal class FrameTextAiringLookup(private val streamNames: List<String>, nowEpochMs: Long) {
    private var schedule: List<GlossaryProgram>? = null
    private var pending: FrameTextAiringToken? = null
    private var decided: GlossaryAiring = glossaryAiring(recognizedTextGlossary, streamNames, null, nowEpochMs)

    /** The names that choose the feed's glossary. */
    val names: List<String> get() = decided.names

    /** A lookup to run now, or null when none is due or one is running. */
    fun begin(nowEpochMs: Long): FrameTextAiringToken? {
        val at = decided.lookUpAtEpochMs
        if (pending != null || at == null || nowEpochMs < at) return null
        return FrameTextAiringToken().also { pending = it }
    }

    /** Whether this was the running lookup; [names] then reflects its answer. */
    fun complete(token: FrameTextAiringToken, result: CatalogResult<CatalogAiring>, nowEpochMs: Long): Boolean {
        if (pending !== token) return false
        pending = null
        schedule = when (result) {
            is CatalogResult.Value -> listOfNotNull(result.value.current, result.value.next)
                .map { GlossaryProgram(it.title, it.startEpochMs, it.endEpochMs) }
            is CatalogResult.Failure -> schedule ?: emptyList()
        }
        decided = glossaryAiring(recognizedTextGlossary, streamNames, schedule, nowEpochMs)
        return true
    }

    override fun toString() = "FrameTextAiringLookup(redacted)"
}
