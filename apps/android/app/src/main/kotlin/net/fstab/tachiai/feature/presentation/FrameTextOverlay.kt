package net.fstab.tachiai.feature.presentation

import net.fstab.tachiai.core.frameTextRomanizes
import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.drawable.GradientDrawable
import android.os.Looper
import android.os.SystemClock
import android.text.TextUtils
import android.util.Log
import android.util.TypedValue
import android.view.Gravity
import android.view.TextureView
import android.widget.FrameLayout
import android.widget.TextView
import androidx.core.graphics.createBitmap
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.common.util.UnstableApi
import androidx.media3.ui.PlayerView
import java.nio.ByteBuffer
import java.util.Locale
import java.util.concurrent.Executors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.core.frameTextChipStyle
import net.fstab.tachiai.core.frameTextChipTextPx
import net.fstab.tachiai.core.frameTextDetailBox
import net.fstab.tachiai.core.frameTextDetailCrop
import net.fstab.tachiai.core.frameTextDetailSize
import net.fstab.tachiai.platform.diagnostics.logTag
import net.fstab.tachiai.platform.translation.MlKitFrameTextRecognizer
import net.fstab.tachiai.presentation.FrameTextChip
import net.fstab.tachiai.presentation.FrameTextDiscontinuityAction
import net.fstab.tachiai.presentation.FrameTextLine
import net.fstab.tachiai.presentation.FrameTextPipeline
import net.fstab.tachiai.presentation.FrameTextPositionCheck
import net.fstab.tachiai.presentation.FrameTextResetCause
import net.fstab.tachiai.presentation.FrameTextRun
import net.fstab.tachiai.presentation.FrameTextSample
import net.fstab.tachiai.presentation.FrameTextTranslator
import net.fstab.tachiai.presentation.FrameTextTuning
import net.fstab.tachiai.presentation.ProviderTextSource
import net.fstab.tachiai.presentation.ViewerInsets
import net.fstab.tachiai.presentation.ViewerRect
import net.fstab.tachiai.presentation.frameSignature
import net.fstab.tachiai.presentation.frameTextClearArea
import net.fstab.tachiai.presentation.frameTextDiscontinuityAction
import net.fstab.tachiai.presentation.frameTextDiscontinuityLog
import net.fstab.tachiai.presentation.frameTextDiscontinuityResets
import net.fstab.tachiai.presentation.frameTextPositionCheck
import net.fstab.tachiai.presentation.frameTextPositionJumpLog
import net.fstab.tachiai.presentation.frameTextResetLog
import net.fstab.tachiai.presentation.frameTextSampleFailedLog
import net.fstab.tachiai.presentation.frameTextSampleSize
import net.fstab.tachiai.presentation.frameTextStateLog
import net.fstab.tachiai.presentation.frameTextStreamPositionMs
import net.fstab.tachiai.presentation.frameTextWindowStartKnown
import net.fstab.tachiai.presentation.mapFrameTextBox
import net.fstab.tachiai.presentation.placeFrameTextChip
import net.fstab.tachiai.presentation.frameTextGlossaryFor
import net.fstab.tachiai.presentation.toCore
import net.fstab.tachiai.presentation.toViewer
import net.fstab.tachiai.presentation.translationTargetLanguage

// Translate text in video (#664): chips over a pane's video, each replacing
// its source text block. The layer sits above the video surface and below the
// pane's notice; chips stay inside the visible overlay's insets (#656) and
// never take focus or touches. A sign-in page's translation (#1936) uses the
// same chips over the page, with the page as their [area].
@SuppressLint("ViewConstructor")
internal class FrameTextLayer(
    context: Context,
    /** Where the sampled picture shows, in this layer's coordinates, or null while it has no size. */
    private val area: () -> ViewerRect?,
) : FrameLayout(context) {
    @UnstableApi
    constructor(context: Context, player: PlayerView) : this(context, { videoRect(player) })

    var insets = ViewerInsets()
        set(value) { if (field != value) { field = value; requestLayout() } }
    private var chips: List<FrameTextChip> = emptyList()
    private var frameWidth = 0
    private var frameHeight = 0
    private val views = mutableMapOf<Long, TextView>()
    private val targets = mutableMapOf<Long, ViewerRect>()
    private var measuredVideo: ViewerRect? = null
    private fun dp(value: Int) = value * resources.displayMetrics.density
    private fun sp(value: Int) = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, value.toFloat(), resources.displayMetrics)

    init {
        isFocusable = false
        descendantFocusability = FOCUS_BLOCK_DESCENDANTS
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
    }

    /** Shows [next] (in sampled-frame pixels of [width] × [height]); chips no longer present are removed. */
    fun show(next: List<FrameTextChip>, width: Int, height: Int) {
        frameWidth = width; frameHeight = height; chips = next
        val ids = next.map { it.id }.toSet()
        views.keys.filter { it !in ids }.forEach { id -> views.remove(id)?.let(::removeView) }
        next.forEach { chip ->
            val view = views.getOrPut(chip.id) { chipView().also(::addView) }
            if (view.text.toString() != chip.text) view.text = chip.text
        }
        requestLayout()
    }

    /** Removes every chip and forgets its text. */
    fun clear() {
        if (chips.isEmpty() && views.isEmpty()) return
        chips = emptyList(); targets.clear(); views.clear(); removeAllViews()
    }

    // The core's chip style (#1607).
    private fun chipView() = TextView(context).apply {
        setTextColor(CHIP_STYLE.textArgb.toInt())
        background = GradientDrawable().apply {
            setColor(CHIP_STYLE.backgroundArgb.toInt()); cornerRadius = dp(CHIP_STYLE.cornerRadiusDp)
        }
        val horizontal = dp(CHIP_STYLE.paddingHorizontalDp).toInt(); val vertical = dp(CHIP_STYLE.paddingVerticalDp).toInt()
        setPadding(horizontal, vertical, horizontal, vertical)
        gravity = Gravity.CENTER
        maxLines = CHIP_STYLE.maxLines; ellipsize = TextUtils.TruncateAt.END
        includeFontPadding = false
        isFocusable = false; isClickable = false
    }

    override fun onMeasure(widthSpec: Int, heightSpec: Int) {
        val width = MeasureSpec.getSize(widthSpec); val height = MeasureSpec.getSize(heightSpec)
        setMeasuredDimension(width, height)
        targets.clear()
        val video = area().also { measuredVideo = it }
        val clear = frameTextClearArea(width, height, insets)
        chips.forEach { chip ->
            val view = views[chip.id] ?: return@forEach
            if (video == null || frameWidth <= 0 || frameHeight <= 0 || clear.width <= 0 || clear.height <= 0) {
                view.measure(MeasureSpec.makeMeasureSpec(0, MeasureSpec.EXACTLY), MeasureSpec.makeMeasureSpec(0, MeasureSpec.EXACTLY))
                return@forEach
            }
            val target = mapFrameTextBox(chip.box, frameWidth, frameHeight, video)
            // Roughly the source's text height, within readable bounds.
            val size = frameTextChipTextPx(chip.lineHeight, video.height, frameHeight,
                sp(FrameTextTuning.CHIP_MIN_SP).toDouble(), sp(FrameTextTuning.CHIP_MAX_SP).toDouble()).toFloat()
            if (view.textSize != size) view.setTextSize(TypedValue.COMPLEX_UNIT_PX, size)
            // At least the source block's size, so the chip covers it.
            view.minWidth = target.width.coerceAtMost(clear.width)
            view.minHeight = target.height.coerceAtMost(clear.height)
            view.measure(MeasureSpec.makeMeasureSpec(clear.width, MeasureSpec.AT_MOST),
                MeasureSpec.makeMeasureSpec(clear.height, MeasureSpec.AT_MOST))
            targets[chip.id] = target
        }
    }

    override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
        val clear = frameTextClearArea(width, height, insets)
        chips.forEach { chip ->
            val view = views[chip.id] ?: return@forEach
            val placed = targets[chip.id]?.let { placeFrameTextChip(it, view.measuredWidth, view.measuredHeight, clear) }
            if (placed == null) view.layout(0, 0, 0, 0)
            else view.layout(placed.left, placed.top, placed.left + placed.width, placed.top + placed.height)
        }
        // The surface is laid out just before this layer; remeasure if it moved.
        if (chips.isNotEmpty() && area() != measuredVideo) post { requestLayout() }
    }

    private companion object {
        // White on a near-opaque panel, so the source text is replaced.
        val CHIP_STYLE = frameTextChipStyle()

        // The video surface inside the PlayerView, which is letterboxed to the video's aspect.
        @UnstableApi
        fun videoRect(player: PlayerView): ViewerRect? {
            val surface = player.videoSurfaceView ?: return null
            if (surface.width <= 0 || surface.height <= 0) return null
            val rect = Rect(0, 0, surface.width, surface.height)
            player.offsetDescendantRectToMyCoords(surface, rect)
            return ViewerRect(player.left + rect.left, player.top + rect.top, rect.width(), rect.height())
        }
    }
}

/**
 * Samples one pane's video about every 2 s while Translate text in video runs
 * for it. The capture runs on the main thread into a reused bitmap; hashing,
 * recognition and stability run on one worker thread, which holds the bitmap
 * until it is done; translations run off the main thread. Frames, recognized
 * text and translations stay in memory and are cleared on detach and close.
 * Only [frameTextStateLog], sample timings and counts are logged.
 */
@UnstableApi
internal class FrameTextRunner(context: Context) {
    private val context = context.applicationContext
    private val main = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val translations = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val worker = Executors.newSingleThreadExecutor { Thread(it, "TachiaiFrameText") }
    private val workerDispatcher = worker.asCoroutineDispatcher()
    // Worker thread only.
    private var recognizer: MlKitFrameTextRecognizer? = null
    private var pixels = ByteArray(0)

    private class Attached(val key: Any, val player: PlayerView, val layer: FrameTextLayer,
        val source: ProviderTextSource, val pipeline: FrameTextPipeline) {
        // Main thread only; the worker reads it only inside a sample.
        var frame: Bitmap? = null
        // A higher-resolution frame, only while a name's small reading is sought.
        var detail: Bitmap? = null
        var loop: Job? = null
        // Position discontinuities (#664): any jump drops held text and chips;
        // crossing a live period boundary does not (#723).
        lateinit var listener: Player.Listener
        var watched: Player? = null
        var generation = 0L
        var shownGeneration = 0L
        var lastPositionMs = 0L
        var lastAtMs = 0L
        var lastPlaying = false
    }
    private var attached: Attached? = null
    private var closed = false
    private val window = Timeline.Window()
    private val scalePaint = Paint(Paint.FILTER_BITMAP_FLAG)

    private fun log(line: String) { Log.d(DiagnosticTag.FRAME_TEXT.logTag, line) }

    fun attach(key: Any, player: PlayerView, layer: FrameTextLayer, source: ProviderTextSource,
        streamNames: List<String> = emptyList()) {
        val current = attached
        val glossary = frameTextGlossaryFor(streamNames)
        if (closed) return
        if (current != null && current.key == key && current.player === player && current.layer === layer &&
            current.source == source) {
            // A live channel's programme change switches the glossary in place (#1752).
            current.pipeline.glossary = glossary
            return
        }
        detach()
        lateinit var state: Attached
        val pipeline = FrameTextPipeline(translator(source), translations, ::log, SystemClock::elapsedRealtime,
            glossary) {
            main.launch {
                val frame = state.frame
                // After a reset, wait for the next sample's result rather than showing stale text.
                if (attached === state && frame != null && state.shownGeneration == state.generation)
                    layer.show(state.pipeline.chips(), frame.width, frame.height)
            }
        }
        state = Attached(key, player, layer, source, pipeline)
        state.listener = object : Player.Listener {
            override fun onPositionDiscontinuity(oldPosition: Player.PositionInfo, newPosition: Player.PositionInfo, reason: Int) {
                val sameItem = oldPosition.windowUid == newPosition.windowUid
                val action = frameTextDiscontinuityAction(reason, sameItem)
                // An ignored discontinuity leaves the last measurement for the next sample's check.
                val check = measurePosition(state, commit = action != FrameTextDiscontinuityAction.IGNORE)
                val resets = frameTextDiscontinuityResets(action, check)
                val player = state.watched
                log(frameTextDiscontinuityLog(reason, oldPosition.periodIndex, newPosition.periodIndex,
                    player?.currentTimeline?.periodCount ?: 0, sameItem, windowStartKnown(player),
                    newPosition.positionMs - oldPosition.positionMs, check, action, resets))
                if (resets) reset(state, FrameTextResetCause.DISCONTINUITY)
            }
        }
        attached = state
        watch(state)
        state.loop = main.launch { sampleLoop(state) }
    }

    /**
     * Drops every held block and chip for this feed after a seek, skip, Back
     * to live, timing shift, resume at a new position or other jump; text must
     * settle again before new chips appear. A sample in progress is discarded.
     */
    private fun reset(state: Attached, cause: FrameTextResetCause) {
        if (attached !== state) return
        state.generation++
        state.layer.clear()
        worker.execute { state.pipeline.clear() }
        log(frameTextResetLog(cause))
    }

    // Listens to the feed's current player, on the main looper only.
    private fun watch(state: Attached) {
        val player = state.player.player?.takeIf { it.applicationLooper == Looper.getMainLooper() }
        if (player === state.watched) return
        val previous = state.watched
        previous?.removeListener(state.listener)
        state.watched = player
        player?.addListener(state.listener)
        state.lastAtMs = 0L
        if (previous != null) reset(state, FrameTextResetCause.PLAYER_CHANGED)
    }

    private fun windowStartKnown(player: Player?) =
        player != null && frameTextWindowStartKnown(player.currentTimeline, player.currentMediaItemIndex, window)

    // Measures the stream position against the last measurement, so a live
    // window sliding forward or changing periods is not a jump. [commit]
    // makes this the measurement the next check starts from.
    private fun measurePosition(state: Attached, commit: Boolean = true): FrameTextPositionCheck? {
        val player = state.watched ?: return null
        // No position before the player has a timeline, so its 0 isn't taken
        // for a jump once the live position arrives.
        if (player.currentTimeline.isEmpty) return null
        val position = frameTextStreamPositionMs(player.currentTimeline, player.currentMediaItemIndex,
            player.currentPosition, window)
        val at = SystemClock.elapsedRealtime()
        val playing = player.isPlaying
        val check = if (state.lastAtMs == 0L) null
            else frameTextPositionCheck(state.lastPositionMs, state.lastAtMs, position, at, state.lastPlaying, playing)
        if (commit) { state.lastPositionMs = position; state.lastAtMs = at; state.lastPlaying = playing }
        return check
    }

    // Catches jumps that report no seek, such as a resume after a hold.
    private fun checkPositionJump(state: Attached) {
        val check = measurePosition(state) ?: return
        if (!check.jumped) return
        log(frameTextPositionJumpLog(check, windowStartKnown(state.watched)))
        reset(state, FrameTextResetCause.POSITION_JUMP)
    }

    /** Stops sampling, removes the chips and clears the frame and every derived value. */
    fun detach() {
        val state = attached ?: return
        attached = null
        state.loop?.cancel(); state.loop = null
        state.watched?.removeListener(state.listener); state.watched = null
        state.layer.clear()
        val frame = state.frame
        val detail = state.detail
        state.frame = null; state.detail = null
        // Queued after any sample in progress, which keeps the bitmaps until it returns.
        worker.execute { state.pipeline.clear(); frame?.recycle(); detail?.recycle(); pixels.fill(0) }
        log(frameTextStateLog(FrameTextRun.OFF))
    }

    fun close() {
        if (closed) return
        detach()
        closed = true
        main.cancel(); translations.cancel()
        worker.execute { recognizer?.close(); recognizer = null; pixels = ByteArray(0) }
        worker.shutdown()
    }

    private suspend fun sampleLoop(state: Attached) {
        var lastStart = 0L
        var logged = false
        while (main.isActive) {
            delay(FrameTextTuning.SAMPLE_INTERVAL_MS)
            watch(state)
            checkPositionJump(state)
            val surface = state.player.videoSurfaceView as? TextureView ?: continue
            if (!state.player.isShown || !surface.isAvailable) continue
            val (width, height) = frameTextSampleSize(surface.width, surface.height) ?: continue
            if (!logged) { log(frameTextStateLog(FrameTextRun.RUNNING, width, height)); logged = true }
            try {
                val started = SystemClock.elapsedRealtime()
                val frame = state.frame?.takeIf { it.width == width && it.height == height } ?: run {
                    // Between samples the worker holds no reference to the old frame.
                    state.frame?.recycle()
                    createBitmap(width, height).also { state.frame = it }
                }
                // While a steady name has no readable reading, capture at a higher
                // resolution; the worker scales it down for the main read and crops
                // above the name. Otherwise the higher-resolution frame is released.
                // The core sizes it, and skips it when it would be no wider (#1383).
                val detailSize = if (state.pipeline.wantsDetail)
                    frameTextDetailSize(surface.width, surface.height, width)?.let { it.width to it.height } else null
                val detail = detailSize?.let { (w, h) ->
                    state.detail?.takeIf { it.width == w && it.height == h } ?: run {
                        state.detail?.recycle()
                        createBitmap(w, h).also { state.detail = it }
                    }
                }
                if (detail == null) { state.detail?.recycle(); state.detail = null }
                surface.getBitmap(detail ?: frame)
                val captureMs = SystemClock.elapsedRealtime() - started
                val interval = if (lastStart == 0L) 0L else started - lastStart
                lastStart = started
                val generation = state.generation
                val chips = withContext(workerDispatcher) {
                    state.pipeline.process(frameSample(frame, detail), captureMs, interval)
                }
                // A reset during the sample means this frame may predate the jump.
                if (attached === state && state.generation == generation) {
                    state.layer.show(chips, width, height)
                    state.shownGeneration = generation
                }
            } catch (error: CancellationException) { throw error }
            catch (_: Exception) {
                // No exception text: it could describe frame content.
                log(frameTextSampleFailedLog())
            }
        }
    }

    private fun recognizer() = recognizer ?: MlKitFrameTextRecognizer(context).also { recognizer = it }

    // Called on the worker thread. With [detail], the sample frame is drawn from it first.
    private fun frameSample(frame: Bitmap, detail: Bitmap?) = object : FrameTextSample {
        override val width = frame.width
        override val height = frame.height
        override val detailed = detail != null
        override fun signature(): ByteArray {
            if (detail != null) Canvas(frame).drawBitmap(detail, null, Rect(0, 0, width, height), scalePaint)
            val count = width * height
            // ARGB_8888 is copied as RGBA bytes, which the core reads (#1607).
            if (pixels.size != count * 4) pixels = ByteArray(count * 4)
            frame.copyPixelsToBuffer(ByteBuffer.wrap(pixels))
            return frameSignature(pixels, width, height)
        }
        override fun recognize() = recognizer().recognize(frame)
        override fun recognizeRegion(region: ViewerRect): List<FrameTextLine>? {
            if (detail == null) return null
            // Enlarged so small readings reach the recognizer's comfortable character size.
            val place = frameTextDetailCrop(region.toCore(), width, detail.width, detail.height) ?: return null
            val zoom = place.zoom.toFloat()
            val crop = with(place.crop) {
                Bitmap.createBitmap(detail, left, top, width, height, Matrix().apply { setScale(zoom, zoom) }, true)
            }
            try {
                return recognizer().recognizeLines(crop) { box -> frameTextDetailBox(place, box.toCore()).toViewer() }
            } finally { if (crop !== detail) crop.recycle() }
        }
    }

    // The feed's Source language with the device language as target. Uses its
    // own cache; the Translate provider text switch does not apply here.
    private fun translator(source: ProviderTextSource): FrameTextTranslator {
        val translator = ProviderTextTranslation.frameTranslator(context)
        return object : FrameTextTranslator {
            private fun request(text: String) = ProviderTextTranslation.settings.value
                .languageRequest(text, source, translationTargetLanguage(Locale.getDefault()))
            override fun cached(text: String) = request(text)?.let(translator::cached)
            override suspend fun translate(text: String) = request(text)?.let { translator.translate(it) }
            // Readings are romanized unless the device language is Japanese.
            override fun romanizes() = frameTextRomanizes(translationTargetLanguage(Locale.getDefault()))
        }
    }
}
