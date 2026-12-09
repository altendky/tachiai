package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.core.FrameTextDetailRead
import net.fstab.tachiai.core.FrameTextNamesStep
import net.fstab.tachiai.core.FrameTextPairingStats as CoreFrameTextPairingStats
import net.fstab.tachiai.core.frameTextNameTuning
import net.fstab.tachiai.core.frameTextNamesPair
import net.fstab.tachiai.core.frameTextNamesStart
import net.fstab.tachiai.core.japaneseKanaOnly
import net.fstab.tachiai.core.japaneseShortKanjiOnly
import net.fstab.tachiai.core.romanizeKana as coreRomanizeKana
import net.fstab.tachiai.platform.diagnostics.diagnosticEventMessage

// Readings of Japanese text in the video (#664, user decision 2026-11-25).
// The offline translator mistranslates proper names (王鵬 → "Rang"), while
// broadcasts commonly print a name's kana reading (furigana) directly above
// it. A short kanji-only block with a kana-only block directly above it
// therefore shows that reading romanized (Hepburn, long vowels with macrons)
// instead of a translation. This follows the general reading-above-name
// convention, not any one program. Other kana is translated as usual. The
// shared core classifies the text, pairs readings with names and romanizes
// the reading (#1383).

/** Hiragana, katakana, the long-vowel mark, the middle dot and spaces only, with at least one kana. */
internal fun kanaOnly(text: String): Boolean = japaneseKanaOnly(text)

/** A short run of kanji (no kana, Latin or digits), as a name usually is. */
internal fun shortKanjiOnly(text: String): Boolean = japaneseShortKanjiOnly(text)

/** Kana text as Hepburn romaji with macrons, each word capitalized: おうほう → Ōhō. */
internal fun romanizeKana(text: String): String = coreRomanizeKana(text)

// ---- Pairing a reading with the name below it ----
//
// Pairing runs on recognized lines and elements before the stability and
// minimum-height filters: a reading only has to pair, it never gets a chip of
// its own. A name may be a whole short kanji line or a run of kanji elements
// inside a longer line (for example beside a rank). A reading may be one line
// or several kana lines on one row (letter-spaced characters). When the
// reading is too small to read in the sample, a crop above the name is read at
// a higher resolution, at most a few per sample. The shared core pairs them
// (#1383); this keeps its state and reads the crops it asks for.

internal object FrameTextNameTuning {
    private val core = frameTextNameTuning()
    /** Samples a remembered pairing survives without its name. */
    val MAX_MISSES = core.maxMisses
}

/** Text-free pairing diagnostics: counts and geometry only. */
internal data class FrameTextPairingStats(
    val lines: Int = 0,
    val kanaOnly: Int = 0,
    val shortKanji: Int = 0,
    val paired: Int = 0,
    val remembered: Int = 0,
    val unpaired: Int = 0,
    val detail: Int = 0,
    val detailFound: Int = 0,
    val detailMs: Long = 0,
    val sameBlock: Int = 0,
    val filteredSmall: Int = 0,
    val bestOverlapPermille: Int? = null,
    val bestGapLinesPermille: Int? = null,
    val readingHeightPx: Int? = null,
    val nameHeightPx: Int? = null,
) {
    val relevant get() = kanaOnly > 0 || shortKanji > 0
}

private fun CoreFrameTextPairingStats.android() = FrameTextPairingStats(lines, kanaOnly, shortKanji, paired, remembered,
    unpaired, detail, detailFound, detailMs, sameBlock, 0, bestOverlapPermille, bestGapLinesPermille, readingHeightPx,
    nameHeightPx)

// Counts and geometry only; an unknown best pairing is left out.
internal fun frameTextPairingLog(stats: FrameTextPairingStats): String = with(stats) {
    diagnosticEventMessage(DiagnosticTag.FRAME_TEXT, "PAIRING", DiagnosticKey.LINES to lines,
        DiagnosticKey.KANA_ONLY to kanaOnly, DiagnosticKey.SHORT_KANJI to shortKanji, DiagnosticKey.PAIRED to paired,
        DiagnosticKey.REMEMBERED to remembered, DiagnosticKey.UNPAIRED to unpaired, DiagnosticKey.DETAIL_REGIONS to detail,
        DiagnosticKey.DETAIL_FOUND to detailFound, DiagnosticKey.DETAIL_MS to detailMs, DiagnosticKey.SAME_BLOCK to sameBlock,
        DiagnosticKey.FILTERED_SMALL to filteredSmall, DiagnosticKey.BEST_OVERLAP_PERMILLE to bestOverlapPermille,
        DiagnosticKey.BEST_GAP_LINES_PERMILLE to bestGapLinesPermille,
        DiagnosticKey.READING_HEIGHT_PX to readingHeightPx, DiagnosticKey.NAME_HEIGHT_PX to nameHeightPx)
}

internal class FrameTextPairing(val blocks: List<FrameTextBlock>, val stats: FrameTextPairingStats)

/**
 * Finds names with their printed reading in one sample's recognized blocks.
 * Each paired name becomes its own block carrying the romanized reading; the
 * name and reading are removed from the blocks they came from, and what
 * remains of those blocks is translated piece by piece. A pairing is
 * remembered while its name stays, so a sample that misses the small reading
 * keeps it. Not thread-safe: used on the pipeline's worker thread.
 */
internal class FrameTextNames {
    private var state = frameTextNamesStart()

    /** True when the next sample should be captured at a higher resolution to read small readings. */
    @Volatile var wantsDetail = false
        private set

    fun pair(
        blocks: List<FrameTextBlock>,
        romanize: Boolean,
        frameWidth: Int,
        frameHeight: Int,
        detail: ((ViewerRect) -> List<FrameTextLine>?)? = null,
        clock: () -> Long = { 0L },
    ): FrameTextPairing {
        val core = blocks.map { it.core() }
        val reads = mutableListOf<FrameTextDetailRead>()
        while (true) {
            when (val step = frameTextNamesPair(state, core, romanize, frameWidth, frameHeight, detail != null, reads)) {
                is FrameTextNamesStep.ReadDetail -> {
                    val started = clock()
                    val lines = checkNotNull(detail)(step.region.toViewer())
                    reads += FrameTextDetailRead(lines?.map { it.core() }, clock() - started)
                }
                is FrameTextNamesStep.Paired -> {
                    state = step.state
                    wantsDetail = step.state.wantsDetail
                    // Blocks the pairing left as they were pass through unchanged.
                    val paired = step.blocks.map { block -> core.indexOf(block).let { if (it >= 0) blocks[it] else block.android() } }
                    return FrameTextPairing(paired, step.stats.android())
                }
            }
        }
    }

    fun clear() { state = frameTextNamesStart(); wantsDetail = false }
}
