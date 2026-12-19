package net.fstab.tachiai.presentation

import androidx.media3.common.C
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.core.FrameTextDiscontinuity
import net.fstab.tachiai.core.FrameTextPixelFormat
import net.fstab.tachiai.core.FrameTextRequests
import net.fstab.tachiai.core.FrameTextSampleInput
import net.fstab.tachiai.core.FrameTextSampleStep
import net.fstab.tachiai.core.FrameTextSampleTiming as CoreFrameTextSampleTiming
import net.fstab.tachiai.core.FrameTextToggle
import net.fstab.tachiai.core.FrameTextTranslated
import net.fstab.tachiai.core.FrameTextDetailRead
import net.fstab.tachiai.core.FrameTextBlock as CoreFrameTextBlock
import net.fstab.tachiai.core.FrameTextElement as CoreFrameTextElement
import net.fstab.tachiai.core.FrameTextFeed as CoreFrameTextFeed
import net.fstab.tachiai.core.FrameTextLine as CoreFrameTextLine
import net.fstab.tachiai.core.Glossary
import net.fstab.tachiai.core.GlossaryList
import net.fstab.tachiai.core.ViewerInsets as CoreViewerInsets
import net.fstab.tachiai.core.frameTextBoxesOverlap as coreFrameTextBoxesOverlap
import net.fstab.tachiai.core.frameTextChips
import net.fstab.tachiai.core.frameTextChoice as coreFrameTextChoice
import net.fstab.tachiai.core.frameTextPositionJumpLine
import net.fstab.tachiai.core.frameTextRequestsCancelled
import net.fstab.tachiai.core.frameTextRequestsDone
import net.fstab.tachiai.core.frameTextRequestsHold
import net.fstab.tachiai.core.frameTextRequestsStart
import net.fstab.tachiai.core.frameTextResetLine
import net.fstab.tachiai.core.frameTextSample
import net.fstab.tachiai.core.frameTextSampleFailedLine
import net.fstab.tachiai.core.frameTextSampleLine
import net.fstab.tachiai.core.frameTextSamplerClear
import net.fstab.tachiai.core.frameTextSamplerStart
import net.fstab.tachiai.core.frameTextSignature
import net.fstab.tachiai.core.frameTextStateLine
import net.fstab.tachiai.core.frameTextToggle
import net.fstab.tachiai.core.frameTextTranslateLine
import net.fstab.tachiai.core.frameTextChipPlace
import net.fstab.tachiai.core.frameTextClearArea as coreFrameTextClearArea
import net.fstab.tachiai.core.frameTextDiscontinuityAction as coreFrameTextDiscontinuityAction
import net.fstab.tachiai.core.frameTextDiscontinuityResets as coreFrameTextDiscontinuityResets
import net.fstab.tachiai.core.frameTextEnabled as coreFrameTextEnabled
import net.fstab.tachiai.core.frameTextGlossary as coreFrameTextGlossary
import net.fstab.tachiai.core.frameTextMainFeed as coreFrameTextMainFeed
import net.fstab.tachiai.core.frameTextNormalized
import net.fstab.tachiai.core.frameTextPositionCheck as coreFrameTextPositionCheck
import net.fstab.tachiai.core.frameTextRun as coreFrameTextRun
import net.fstab.tachiai.core.frameTextSameBox
import net.fstab.tachiai.core.frameTextSampleSize as coreFrameTextSampleSize
import net.fstab.tachiai.core.frameTextStabilityClear
import net.fstab.tachiai.core.frameTextStabilityStart
import net.fstab.tachiai.core.frameTextStabilityUpdate
import net.fstab.tachiai.core.frameTextStreamPositionMs as coreFrameTextStreamPositionMs
import net.fstab.tachiai.core.frameTextTuning
import net.fstab.tachiai.core.frameTextUnchanged
import net.fstab.tachiai.core.frameTextViewBox
import net.fstab.tachiai.core.glossaryApplies
import net.fstab.tachiai.core.glossarySelect
import net.fstab.tachiai.core.sumoGlossary
import net.fstab.tachiai.platform.diagnostics.diagnosticEventMessage
import net.fstab.tachiai.platform.diagnostics.diagnosticFields
import net.fstab.tachiai.platform.diagnostics.discontinuityReasonName
import net.fstab.tachiai.platform.diagnostics.logTag
import net.fstab.tachiai.platform.media.NativeMixedSide
import net.fstab.tachiai.platform.media.core
import net.fstab.tachiai.platform.media.native

// Translation of text that appears in the video picture (#664). The main pane's
// frames are sampled on the device, text is recognized and translated on the
// device, and a chip replaces stable source text. Frames, recognized text and
// translations stay in memory: they are never persisted, logged or sent off
// the device. Only timings, counts and cadence are logged, as the shared
// core's closed lines (#1330) under TachiaiFrameText: no text reaches them.
// The shared core decides when it runs, maps and compares boxes, holds stable
// text and judges discontinuities (#1383); recognition and translation stay here.

private val TUNING = frameTextTuning()

internal object FrameTextTuning {
    val SAMPLE_INTERVAL_MS = TUNING.sampleIntervalMs
    /** The sampled frame's long edge, in pixels: 960 × 540 for 16:9 video. */
    val SAMPLE_LONG_EDGE = TUNING.sampleLongEdge
    /** Lines shorter than this fraction of the frame height are skipped (16 px at 540). */
    val MIN_LINE_HEIGHT_FRACTION = TUNING.minLineHeightFraction
    /** The separate in-memory cache for recognized text, so title translations are not evicted. */
    val CACHE_ENTRIES = TUNING.cacheEntries
    val SIGNATURE_COLUMNS = TUNING.signatureColumns
    val SIGNATURE_ROWS = TUNING.signatureRows
    val SIGNATURE_STRIDE = TUNING.signatureStride
    /** A chip's text size, in scaled pixels, before the core fits it to the source text. */
    val CHIP_MIN_SP = TUNING.chipMinSp
    val CHIP_MAX_SP = TUNING.chipMaxSp
}

/** One recognized block in sampled-frame pixels. Held in memory only; never logged or stored. */
internal data class FrameTextBlock(
    val text: String,
    val box: ViewerRect,
    val lineHeight: Int,
    /** The recognized lines with their boxes, when known; used to pair names with readings. */
    val lines: List<FrameTextLine> = emptyList(),
    /** A name's romanized printed reading, shown instead of a translation. */
    val reading: String? = null,
)

/** A recognized line and its elements (words or characters), in sampled-frame pixels. */
internal data class FrameTextLine(val text: String, val box: ViewerRect, val elements: List<FrameTextElement> = emptyList())

internal data class FrameTextElement(val text: String, val box: ViewerRect)

/** A stable block whose translation is shown until the block changes or disappears. */
internal data class HeldFrameText(val id: Long, val text: String, val box: ViewerRect, val lineHeight: Int,
    /** A romanized reading or glossary forms shown instead of a translation. */
    val literal: String? = null)

/** The sumo glossary with the shipped rikishi names only, built once on first use. */
private val shippedNamesGlossary: Glossary by lazy { sumoGlossary(emptyList()) }

/** The sumo glossary with the names lists the app has stored (#1752), once any are. */
@Volatile private var storedNamesGlossary: Glossary? = null

/**
 * The glossary applied to recognized text (#1752): the shared core's sumo
 * glossary, its terms and the rikishi names of the two most recent basho among
 * those the app ships and those it has stored after checking the JSA's list
 * ([JsaNamesUpdates]), each batch with its own rules. Kept for the process and
 * replaced when the stored lists change.
 */
internal val recognizedTextGlossary: Glossary get() = storedNamesGlossary ?: shippedNamesGlossary

/**
 * Builds the glossary with these stored names lists and makes it the process's
 * glossary. Running pipelines switch to it at their next attach, as for a live
 * channel's programme change. Worker threads only: the core builds it.
 */
internal fun useStoredNamesLists(lists: List<GlossaryList>) {
    storedNamesGlossary = if (lists.isEmpty()) null else sumoGlossary(lists)
}

/** The last names' glossary and the glossary it was chosen from, so the same names keep the same object. */
@Volatile private var selectedGlossary: Triple<Glossary, List<String>, Glossary>? = null

/**
 * The glossary for a feed with these names (stream title, channel or source
 * name): the core keeps only the batches whose title-match words the names
 * contain (only sumo programmes, user decision 2026-12-16), or null when
 * none does. The same names give the same object until the stored names lists
 * change. The names are never logged.
 */
internal fun frameTextGlossaryFor(streamNames: List<String>): Glossary? {
    val glossary = recognizedTextGlossary
    if (!glossaryApplies(glossary, streamNames)) return null
    selectedGlossary?.let { (from, names, selected) -> if (from === glossary && names == streamNames) return selected }
    return glossarySelect(glossary, streamNames).also { selectedGlossary = Triple(glossary, streamNames, it) }
}

/** A translation ready to show over its source block, in sampled-frame pixels. */
internal data class FrameTextChip(val id: Long, val box: ViewerRect, val lineHeight: Int, val text: String)

internal fun FrameTextElement.core() = CoreFrameTextElement(text, box.toCore())
internal fun FrameTextLine.core() = CoreFrameTextLine(text, box.toCore(), elements.map { it.core() })
internal fun FrameTextBlock.core() = CoreFrameTextBlock(text, box.toCore(), lineHeight, lines.map { it.core() }, reading)
internal fun CoreFrameTextElement.android() = FrameTextElement(text, bounds.toViewer())
internal fun CoreFrameTextLine.android() = FrameTextLine(text, bounds.toViewer(), elements.map { it.android() })
internal fun CoreFrameTextBlock.android() = FrameTextBlock(text, bounds.toViewer(), lineHeight, lines.map { it.android() }, reading)

// ---- Enablement ----

/**
 * A feed's Translate text in video inputs: the provider default, whether its frames are readable and its stream's
 * names (title, channel or source name), which choose the glossary.
 */
internal data class FrameTextFeed(val source: ProviderTextSource, val providerDefault: Boolean, val framesReadable: Boolean,
    val streamNames: List<String> = emptyList())

internal typealias FrameTextRun = net.fstab.tachiai.core.FrameTextRun

private fun FrameTextFeed.core() = CoreFrameTextFeed(providerDefault, framesReadable)

/** ⋯ More's item for the main feed (#1607): its label and state, as the core decides. */
internal fun frameTextChoice(feed: FrameTextFeed?, override: Boolean?, surfaceReadable: Boolean) =
    coreFrameTextChoice(feed?.core(), override, surfaceReadable)

/** The in-stream override wins over the provider default. */
internal fun frameTextEnabled(feed: FrameTextFeed?, override: Boolean?): Boolean = coreFrameTextEnabled(feed?.core(), override)

/**
 * Runs only on the main (full-size) pane when it is on for that feed. A feed
 * whose frames cannot be read, such as one decoded into a secure surface, is
 * reported as unavailable and never worked around.
 */
internal fun frameTextRun(feed: FrameTextFeed?, override: Boolean?, mainPane: Boolean, surfaceReadable: Boolean): FrameTextRun =
    coreFrameTextRun(feed?.core(), override, mainPane, surfaceReadable)

/** The pane that may run: the primary feed of a pair, or the only feed. The floating inset never runs. */
internal fun frameTextMainFeed(selected: Collection<NativeMixedSide>, primary: NativeMixedSide): NativeMixedSide? =
    coreFrameTextMainFeed(selected.map { it.core() }, primary.core())?.native()

/**
 * The viewer's temporary in-stream choices. They are not persisted: a new
 * viewer session starts empty, so reopening a stream uses the provider default.
 */
internal class FrameTextOverrides<K> {
    private val values = mutableMapOf<K, Boolean>()
    operator fun get(key: K): Boolean? = values[key]
    /** Turns the feed's current state over: the new state and its notice, as the core decides. */
    fun turn(key: K, feed: FrameTextFeed): FrameTextToggle = frameTextToggle(feed.core(), values[key]).also { values[key] = it.overrideOn }
    /** Turns the feed's current state over and returns the new state. */
    fun toggle(key: K, feed: FrameTextFeed): Boolean = turn(key, feed).overrideOn
    fun clear() = values.clear()
}

// ---- Sampling geometry ----

/** The sample bitmap size for a video surface, keeping its aspect with a long edge of at most [longEdge]. */
internal fun frameTextSampleSize(width: Int, height: Int, longEdge: Int = FrameTextTuning.SAMPLE_LONG_EDGE): Pair<Int, Int>? =
    coreFrameTextSampleSize(width, height, longEdge)?.let { it.width to it.height }

/** Maps a box in sampled-frame pixels to the view, given where the video surface is in that view. */
internal fun mapFrameTextBox(box: ViewerRect, frameWidth: Int, frameHeight: Int, video: ViewerRect): ViewerRect =
    requireNotNull(frameTextViewBox(box.toCore(), frameWidth, frameHeight, video.toCore())).toViewer()

/** The part of a pane not covered by the visible overlay (#656), in pane coordinates. */
internal fun frameTextClearArea(width: Int, height: Int, insets: ViewerInsets): ViewerRect =
    coreFrameTextClearArea(width, height, CoreViewerInsets(insets.top, insets.right, insets.bottom)).toViewer()

/** Centers a chip over its source box, kept inside [clear]; null when nothing is clear. */
internal fun placeFrameTextChip(target: ViewerRect, chipWidth: Int, chipHeight: Int, clear: ViewerRect): ViewerRect? =
    frameTextChipPlace(target.toCore(), chipWidth, chipHeight, clear.toCore())?.toViewer()

// ---- Unchanged frames ----

/**
 * The core's unchanged-frame signature of RGBA pixels, as one byte per cell
 * (#1607): a coarse grid's mean luminance. Empty when the size and buffer disagree.
 */
internal fun frameSignature(rgba: ByteArray, width: Int, height: Int): ByteArray =
    frameTextSignature(rgba, width, height, width * 4, FrameTextPixelFormat.RGBA)
        ?.let { levels -> ByteArray(levels.size) { levels[it].toByte() } } ?: ByteArray(0)

/** The signature of ARGB pixels (Android's `Bitmap.getPixels`). */
internal fun frameSignature(pixels: IntArray, width: Int, height: Int): ByteArray {
    val rgba = ByteArray(pixels.size * 4)
    pixels.forEachIndexed { index, pixel ->
        rgba[index * 4] = (pixel shr 16).toByte(); rgba[index * 4 + 1] = (pixel shr 8).toByte()
        rgba[index * 4 + 2] = pixel.toByte(); rgba[index * 4 + 3] = (pixel ushr 24).toByte()
    }
    return frameSignature(rgba, width, height)
}

private fun ByteArray.levels() = map { it.toInt() and 0xFF }

internal fun frameUnchanged(previous: ByteArray?, next: ByteArray): Boolean = frameTextUnchanged(previous?.levels(), next.levels())

// ---- Stability ----

/** Trimmed lines with collapsed spaces; blank lines dropped. */
internal fun normalizedFrameText(text: String): String = frameTextNormalized(text)

internal fun sameFrameTextBox(a: ViewerRect, b: ViewerRect): Boolean = frameTextSameBox(a.toCore(), b.toCore())

/** True when the shared area is at least the core's fraction of the smaller box, such as a new caption over an old one. */
internal fun frameTextBoxesOverlap(a: ViewerRect, b: ViewerRect): Boolean = coreFrameTextBoxesOverlap(a.toCore(), b.toCore())

/**
 * The position change between two measurements against what playback
 * explains: the elapsed time while playing at both, nothing while paused at
 * both, and anything in between when playback started or stopped between
 * them. [deltaMs] is how far the change fell outside that range.
 */
internal typealias FrameTextPositionCheck = net.fstab.tachiai.core.FrameTextPositionCheck

internal fun frameTextPositionCheck(
    previousPositionMs: Long,
    previousAtMs: Long,
    positionMs: Long,
    atMs: Long,
    wasPlaying: Boolean,
    playing: Boolean,
): FrameTextPositionCheck = coreFrameTextPositionCheck(previousPositionMs, previousAtMs, positionMs, atMs, wasPlaying, playing)

/**
 * True when the picture may have jumped between two samples: the position
 * moved further than playing (or staying paused) explains. Catches jumps
 * that report no seek, such as a resume after a hold.
 */
internal fun frameTextPositionJumped(
    previousPositionMs: Long,
    previousAtMs: Long,
    positionMs: Long,
    atMs: Long,
    playing: Boolean,
): Boolean = frameTextPositionCheck(previousPositionMs, previousAtMs, positionMs, atMs, playing, playing).jumped

/**
 * Only stable text is translated: the same recognized text in roughly the same
 * box in two consecutive samples, with lines at least a minimum height. A held
 * block stays until it is missing or changed for two samples, so a
 * translation does not flicker. Tickers, motion and partial text never settle.
 * The shared core decides; this keeps its state.
 */
internal class FrameTextStability {
    private var state = frameTextStabilityStart()

    /** Blocks dropped by the minimum line height in the last update (diagnostics). */
    var filteredSmall = 0
        private set

    /**
     * The held blocks; with a [glossary], the core applies it to them unless
     * [romanize] is false (the translation target is Japanese).
     */
    fun update(blocks: List<FrameTextBlock>, frameHeight: Int, glossary: Glossary? = null,
        romanize: Boolean = true): List<HeldFrameText> {
        val update = frameTextStabilityUpdate(state, blocks.map { it.core() }, frameHeight)
        state = update.state
        filteredSmall = update.filteredSmall
        val held = if (glossary == null) update.held else coreFrameTextGlossary(glossary, update.held, romanize)
        return held.map { HeldFrameText(it.id, it.text, it.bounds.toViewer(), it.lineHeight, it.literal) }
    }

    fun clear() { state = frameTextStabilityClear(state) }
}

// ---- Pipeline ----

/** A captured frame. Both calls block the worker thread so the frame stays untouched until they return. */
internal interface FrameTextSample {
    val width: Int
    val height: Int
    fun signature(): ByteArray
    fun recognize(): List<FrameTextBlock>
    /**
     * Lines read from [region] (in sample pixels) at a higher resolution, mapped
     * back to sample pixels; null when no higher-resolution frame was captured.
     */
    fun recognizeRegion(region: ViewerRect): List<FrameTextLine>? = null
    /** True when a higher-resolution frame was captured for this sample. */
    val detailed: Boolean get() = false
}

/** Translation of recognized text, with its own small cache. Null keeps the original visible. */
internal interface FrameTextTranslator {
    fun cached(text: String): String?
    suspend fun translate(text: String): String?
    /** True when Japanese readings are shown romanized: the target language is not Japanese. */
    fun romanizes(): Boolean = true
}

/** Numbers only, so a log line cannot carry frame content or text. */
internal data class FrameTextSampleTiming(
    val intervalMs: Long,
    val captureMs: Long,
    /** Null when the frame was unchanged and recognition was skipped. */
    val ocrMs: Long?,
    val blocks: Int,
    val stable: Int,
    val shown: Int,
    /** Held blocks showing a romanized reading rather than a translation. */
    val romanized: Int = 0,
    /** True when the capture was at the higher resolution used to read small readings. */
    val highRes: Boolean = false,
)

// The core writes each line (#1607); logcat carries the tag apart from the message.
private fun frameTextMessage(line: String): String = line.removePrefix(DiagnosticTag.FRAME_TEXT.logTag).removePrefix(" ")

private fun FrameTextSampleTiming.core() =
    CoreFrameTextSampleTiming(intervalMs, captureMs, ocrMs, blocks, stable, shown, romanized, highRes)

internal fun frameTextSampleLog(timing: FrameTextSampleTiming): String = frameTextMessage(frameTextSampleLine(timing.core()))

/** A sample that failed; no exception text, which could describe frame content. */
internal fun frameTextSampleFailedLog(): String = frameTextMessage(frameTextSampleFailedLine())

internal fun frameTextTranslateLog(ms: Long, translated: Boolean): String =
    frameTextMessage(frameTextTranslateLine(ms, translated))

/**
 * The playing position on the stream's own clock: the window's start time
 * plus [positionMs] when the stream gives one (DASH live, HLS with program
 * date times), otherwise the position from the start of the window's first
 * period. A live window sliding forward, playback crossing into the next
 * period or an old period leaving the window does not move it (#723).
 */
internal fun frameTextStreamPositionMs(
    timeline: Timeline,
    windowIndex: Int,
    positionMs: Long,
    window: Timeline.Window = Timeline.Window(),
): Long {
    if (timeline.isEmpty || windowIndex !in 0 until timeline.windowCount) return positionMs
    timeline.getWindow(windowIndex, window)
    return coreFrameTextStreamPositionMs(positionMs, window.windowStartTimeMs.takeIf { it != C.TIME_UNSET },
        window.positionInFirstPeriodMs)
}

/** Whether [frameTextStreamPositionMs] is measured from the window's start time. */
internal fun frameTextWindowStartKnown(timeline: Timeline, windowIndex: Int, window: Timeline.Window = Timeline.Window()) =
    !timeline.isEmpty && windowIndex in 0 until timeline.windowCount &&
        timeline.getWindow(windowIndex, window).windowStartTimeMs != C.TIME_UNSET

internal typealias FrameTextDiscontinuityAction = net.fstab.tachiai.core.FrameTextDiscontinuityAction

private fun discontinuity(reason: Int): FrameTextDiscontinuity = when (reason) {
    Player.DISCONTINUITY_REASON_AUTO_TRANSITION -> FrameTextDiscontinuity.AUTO_TRANSITION
    Player.DISCONTINUITY_REASON_SEEK -> FrameTextDiscontinuity.SEEK
    Player.DISCONTINUITY_REASON_SEEK_ADJUSTMENT -> FrameTextDiscontinuity.SEEK_ADJUSTMENT
    Player.DISCONTINUITY_REASON_SKIP -> FrameTextDiscontinuity.SKIP
    Player.DISCONTINUITY_REASON_REMOVE -> FrameTextDiscontinuity.REMOVE
    Player.DISCONTINUITY_REASON_INTERNAL -> FrameTextDiscontinuity.INTERNAL
    Player.DISCONTINUITY_REASON_SILENCE_SKIP -> FrameTextDiscontinuity.SILENCE_SKIP
    else -> FrameTextDiscontinuity.OTHER
}

/**
 * What a player discontinuity means for held text and chips. A seek
 * (transport, scrub, skip, Back to live, a timing shift), its adjustment, a
 * skipped ad or period, or a move into another item changes the picture, so
 * they are dropped. Playback moving on into the next period of the same item
 * is never a jump, even where the stream clock does not line up across the
 * boundary, as at ABEMA live ad and programme boundaries (#723): the jump
 * check restarts from the new position. The current period leaving the
 * timeline drops them only when the stream position jumped.
 */
internal fun frameTextDiscontinuityAction(reason: Int, sameItem: Boolean): FrameTextDiscontinuityAction =
    coreFrameTextDiscontinuityAction(discontinuity(reason), sameItem)

/** Whether [action] drops held text, given the position measured at the discontinuity. */
internal fun frameTextDiscontinuityResets(action: FrameTextDiscontinuityAction, check: FrameTextPositionCheck?): Boolean =
    coreFrameTextDiscontinuityResets(action, check)

private fun windowStartName(known: Boolean) = if (known) "KNOWN" else "UNKNOWN"

// The jump check's numbers; left out when there was no previous measurement.
private fun FrameTextPositionCheck?.closedFields() = if (this == null) emptyList() else diagnosticFields(
    DiagnosticKey.PREVIOUS_MS to previousPositionMs, DiagnosticKey.STREAM_MS to positionMs,
    DiagnosticKey.ELAPSED_MS to elapsedMs, DiagnosticKey.MOVED_MS to movedMs, DiagnosticKey.EXPECTED_MS to expectedMs,
    DiagnosticKey.DELTA_MS to deltaMs)

/**
 * One discontinuity as closed names and numbers only: the Media3 reason,
 * period indexes, Media3's own window-relative jump, the stream positions the
 * jump check measured against the previous measurement, and what was done.
 */
internal fun frameTextDiscontinuityLog(
    reason: Int,
    fromPeriod: Int,
    toPeriod: Int,
    periods: Int,
    sameItem: Boolean,
    windowStartKnown: Boolean,
    windowJumpMs: Long,
    check: FrameTextPositionCheck?,
    action: FrameTextDiscontinuityAction,
    reset: Boolean,
): String = diagnosticEventMessage(DiagnosticTag.FRAME_TEXT, "DISCONTINUITY", diagnosticFields(
    DiagnosticKey.REASON to discontinuityReasonName(reason), DiagnosticKey.FROM to fromPeriod, DiagnosticKey.TO to toPeriod,
    DiagnosticKey.PERIODS to periods, DiagnosticKey.SAME_ITEM to sameItem,
    DiagnosticKey.WINDOW_START to windowStartName(windowStartKnown), DiagnosticKey.WINDOW_JUMP_MS to windowJumpMs) +
    check.closedFields() + diagnosticFields(DiagnosticKey.ACTION to action, DiagnosticKey.RESETS to reset))

/** A jump found between samples, with the same numbers as [frameTextDiscontinuityLog]. */
internal fun frameTextPositionJumpLog(check: FrameTextPositionCheck, windowStartKnown: Boolean): String =
    frameTextMessage(frameTextPositionJumpLine(check, windowStartKnown))

internal enum class FrameTextResetCause { DISCONTINUITY, POSITION_JUMP, PLAYER_CHANGED }

internal fun frameTextResetLog(cause: FrameTextResetCause): String = frameTextMessage(frameTextResetLine(when (cause) {
    FrameTextResetCause.DISCONTINUITY -> net.fstab.tachiai.core.FrameTextResetCause.DISCONTINUITY
    FrameTextResetCause.POSITION_JUMP -> net.fstab.tachiai.core.FrameTextResetCause.POSITION_JUMP
    FrameTextResetCause.PLAYER_CHANGED -> net.fstab.tachiai.core.FrameTextResetCause.PLAYER_CHANGED
}))

internal fun frameTextStateLog(run: FrameTextRun, sampleWidth: Int = 0, sampleHeight: Int = 0): String =
    frameTextMessage(frameTextStateLine(run, sampleWidth, sampleHeight))

/**
 * One feed's processing: skip recognition for an unchanged frame, keep stable
 * blocks, and translate each held block once. [process] runs on one worker
 * thread; translations complete on [scope] and report through [changed].
 * Every log line comes from the numeric formatters above.
 */
internal class FrameTextPipeline(
    private val translator: FrameTextTranslator,
    private val scope: CoroutineScope,
    private val log: (String) -> Unit,
    private val clock: () -> Long,
    /**
     * Applied to held text before it is translated (#1752). A live channel's
     * programme change switches it in place: held blocks keep their recognized
     * text and are re-evaluated at the next sample.
     */
    @Volatile var glossary: Glossary? = null,
    private val changed: () -> Unit,
) {
    private val lock = Any()
    // The core's sampling state (#1607); worker thread only.
    private var sampler = frameTextSamplerStart()
    // Held blocks, texts being translated and texts kept as originals; under [lock].
    private var requests: FrameTextRequests = frameTextRequestsStart()

    /** True when the next capture should include a higher-resolution frame for small name readings. */
    @Volatile var wantsDetail: Boolean = false
        private set

    fun process(sample: FrameTextSample, captureMs: Long, intervalMs: Long): List<FrameTextChip> {
        val signature = sample.signature().levels()
        var ocrMs: Long? = null
        var recognized: List<CoreFrameTextBlock>? = null
        val reads = mutableListOf<FrameTextDetailRead>()
        val romanize = translator.romanizes()
        // The core steps through the sample (#1607): recognition only for a changed
        // frame, then higher-resolution reads for names' small readings.
        fun input() = FrameTextSampleInput(signature, recognized, romanize, sample.width, sample.height, reads.toList())
        var step = frameTextSample(sampler, input())
        while (step !is FrameTextSampleStep.Sampled) {
            val started = clock()
            when (step) {
                FrameTextSampleStep.Recognize -> {
                    recognized = sample.recognize().map { it.core() }
                    ocrMs = clock() - started
                }
                is FrameTextSampleStep.ReadDetail -> {
                    val lines = sample.recognizeRegion(step.region.toViewer())
                    reads += FrameTextDetailRead(lines?.map { it.core() }, clock() - started)
                }
                is FrameTextSampleStep.Sampled -> Unit
            }
            step = frameTextSample(sampler, input())
        }
        val sampled = step
        sampler = sampled.state
        wantsDetail = sampled.wantsDetail
        // Glossary sources are replaced by their English forms; text left without Japanese is not translated.
        val held = glossary?.let { coreFrameTextGlossary(it, sampled.held, romanize) } ?: sampled.held
        val cached = held.filter { it.literal == null && translator.cached(it.text) != null }.map { it.text }
        val asked = synchronized(lock) {
            frameTextRequestsHold(requests, held, cached).also { requests = it.state }.translate
        }
        asked.forEach(::request)
        val chips = chips()
        val romanized = held.count { it.literal != null }
        log(frameTextSampleLog(FrameTextSampleTiming(intervalMs, captureMs, ocrMs, sampled.blocks, held.size, chips.size,
            romanized, sample.detailed)))
        sampled.pairing?.let { log(frameTextPairingLog(it.android().copy(filteredSmall = sampled.filteredSmall))) }
        return chips
    }

    /** Held blocks with a romanized reading, or whose translation is ready. */
    fun chips(): List<FrameTextChip> {
        val held = synchronized(lock) { requests.held }
        val translations = held.filter { it.literal == null }
            .mapNotNull { entry -> translator.cached(entry.text)?.let { FrameTextTranslated(entry.text, it) } }
        return frameTextChips(held, translations).map { FrameTextChip(it.id, it.bounds.toViewer(), it.lineHeight, it.text) }
    }

    private fun request(text: String) {
        scope.launch {
            val started = clock()
            var result: String? = null
            try { result = translator.translate(text) }
            catch (error: CancellationException) {
                // Asked again at the next sample while it is held.
                synchronized(lock) { requests = frameTextRequestsCancelled(requests, text) }
                throw error
            }
            catch (_: Exception) { }
            log(frameTextTranslateLog(clock() - started, result != null))
            val done = synchronized(lock) { frameTextRequestsDone(requests, text, result != null).also { requests = it.state } }
            if (done.changed) changed()
        }
    }

    /**
     * Forgets every frame-derived value; the next sample starts fresh and text
     * must settle again. Used on detach and on any position discontinuity.
     */
    fun clear() {
        synchronized(lock) { requests = frameTextRequestsStart() }
        sampler = frameTextSamplerClear(sampler); wantsDetail = false
    }
}
