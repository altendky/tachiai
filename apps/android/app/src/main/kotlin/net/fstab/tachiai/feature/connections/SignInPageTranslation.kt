package net.fstab.tachiai.feature.connections

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import android.widget.CheckBox
import android.widget.FrameLayout
import androidx.core.graphics.createBitmap
import java.nio.ByteBuffer
import java.util.Locale
import java.util.concurrent.Executors
import kotlin.math.roundToInt
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.asCoroutineDispatcher
import net.fstab.tachiai.BuildConfig
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.core.FrameTextPixelFormat
import net.fstab.tachiai.core.SignInTextEvent
import net.fstab.tachiai.core.SignInTranslationLine
import net.fstab.tachiai.core.frameTextSignature
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.signInTranslationText
import net.fstab.tachiai.feature.presentation.FrameTextLayer
import net.fstab.tachiai.feature.presentation.ProviderTextTranslation
import net.fstab.tachiai.platform.diagnostics.logTag
import net.fstab.tachiai.platform.translation.MlKitFrameTextRecognizer
import net.fstab.tachiai.presentation.FrameTextTranslator
import net.fstab.tachiai.presentation.ProviderTextSource
import net.fstab.tachiai.presentation.SignInPageCapture
import net.fstab.tachiai.presentation.SignInPageCapturing
import net.fstab.tachiai.presentation.SignInTextReader
import net.fstab.tachiai.presentation.ViewerRect
import net.fstab.tachiai.presentation.core
import net.fstab.tachiai.presentation.translationTargetLanguage

/**
 * The sign-in header's Translate checkbox (#1936), with the core's text: off
 * the first time, then as this device last left it. [toggle] gets the user's
 * changes only, not [setStored].
 */
internal class SignInTranslateCheckbox(context: Context, private val toggle: (Boolean) -> Unit) {
    private var quiet = false
    val view: CheckBox = CheckBox(context).apply {
        text = signInTranslationText(SignInTranslationLine.CHOICE).render()
        minHeight = (48 * resources.displayMetrics.density).roundToInt()
        setOnCheckedChangeListener { _, checked -> if (!quiet) toggle(checked) }
    }

    /** Shows the stored state without counting it as the user's choice. */
    fun setStored(checked: Boolean) {
        quiet = true
        try { view.isChecked = checked } finally { quiet = false }
    }
}

/**
 * The sign-in header's Translate checkbox and the device's memory of it
 * (#1936). The stored state is read once when the page opens; a choice made
 * before that read finishes wins. Storage runs off the main thread.
 */
internal class SignInTranslateChoice(context: Context, private val changed: (Boolean) -> Unit) {
    private val app = context.applicationContext
    private val main = Handler(Looper.getMainLooper())
    private val storage = Executors.newSingleThreadExecutor { Thread(it, "TachiaiSignInSettings").apply { isDaemon = true } }
    private var choices = 0
    val checkbox = SignInTranslateCheckbox(context) { on ->
        choices++
        changed(on)
        storage.execute { runCatching { signInSettingsStore(app).setTranslate(on) } }
    }
    val checked: Boolean get() = checkbox.view.isChecked

    /** Reads the stored checkbox; an unreadable record leaves it off. */
    fun load() {
        val before = choices
        storage.execute {
            val stored = runCatching { signInSettingsStore(app).translate() }.getOrDefault(false)
            main.post {
                if (choices != before) return@post
                checkbox.setStored(stored)
                changed(stored)
            }
        }
    }

    /** Lets the pending save finish, then ends the storage thread. */
    fun close() { storage.shutdown() }
}

/**
 * A sign-in page's translation (#1936): the chips over the page and its
 * pictures for the shared reader. The chips never take touches, which go to the
 * page. A picture is the WebView drawing what it shows into a bitmap in memory:
 * nothing is injected into the page, no script runs in it, no bridge is added
 * and its DOM is never read. Pictures, and the text read from them with ML Kit
 * (as for text in the video, #664), which can include the email being typed,
 * stay in memory and go when translation stops. The page's text is translated
 * from the instance's Source language into the device's language, as text in
 * the video is, with a translator and cache of its own each time it starts.
 */
internal class SignInPageTranslation(context: Context, private val web: WebView, host: ViewGroup,
    private val source: ProviderTextSource) : SignInPageCapturing {
    private val context = context.applicationContext
    private val chips = FrameTextLayer(context) {
        ViewerRect(web.left, web.top, web.width, web.height).takeIf { web.width > 0 && web.height > 0 }
    }
    private val worker = Executors.newSingleThreadExecutor { Thread(it, "TachiaiSignInText") }
    // Worker thread only.
    private var recognizer: MlKitFrameTextRecognizer? = null
    private val reader = SignInTextReader(Dispatchers.Main.immediate, worker.asCoroutineDispatcher(), ::translator,
        SystemClock::elapsedRealtime, ::log) { shown ->
        if (shown == null) chips.clear() else chips.show(shown.chips, shown.width, shown.height)
    }
    // Scrolling, zooming and the keyboard move the page under the chips.
    private val scrolled = View.OnScrollChangeListener { _, x, y, oldX, oldY ->
        if (x != oldX || y != oldY) reader.pageChanged(SignInTextEvent.MOVED)
    }
    private val resized = View.OnLayoutChangeListener { _, left, top, right, bottom, oldLeft, oldTop, oldRight, oldBottom ->
        if (right - left != oldRight - oldLeft || bottom - top != oldBottom - oldTop) reader.pageChanged(SignInTextEvent.MOVED)
    }
    private var closed = false

    init {
        // Above the page; it never takes touches and is hidden from accessibility.
        host.addView(chips, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        web.setOnScrollChangeListener(scrolled)
        web.addOnLayoutChangeListener(resized)
    }

    /** Translates the page while [on]. */
    fun set(on: Boolean) {
        if (closed) return
        if (!on) { reader.stop(); return }
        if (reader.running) return
        reader.start(this)
        if (web.progress < 100) reader.pageChanged(SignInTextEvent.LOAD_STARTED)
    }

    /** The page started or finished loading, or zoomed. */
    fun pageChanged(event: SignInTextEvent) { reader.pageChanged(event) }

    /** Stops for good, drops every picture and text and lets go of the recognizer. */
    fun close() {
        if (closed) return
        closed = true
        reader.close()
        web.setOnScrollChangeListener(null)
        web.removeOnLayoutChangeListener(resized)
        (chips.parent as? ViewGroup)?.removeView(chips)
        // Queued after any reading in progress.
        worker.execute { recognizer?.close(); recognizer = null }
        worker.shutdown()
    }

    // ---- SignInPageCapturing ----

    override fun pageSize(): Pair<Int, Int>? {
        if (closed || !web.isAttachedToWindow || !web.isShown || web.width <= 0 || web.height <= 0) return null
        val density = web.resources.displayMetrics.density
        return (web.width / density).roundToInt() to (web.height / density).roundToInt()
    }

    override fun capture(width: Int, height: Int): SignInPageCapture? {
        if (closed || !web.isAttachedToWindow || web.width <= 0 || web.height <= 0) return null
        val bitmap = createBitmap(width, height)
        try {
            Canvas(bitmap).apply {
                // A transparent page reads as white.
                drawColor(Color.WHITE)
                scale(width / web.width.toFloat(), height / web.height.toFloat())
                // As its parent draws it: the visible part of the page.
                translate(-web.scrollX.toFloat(), -web.scrollY.toFloat())
                web.draw(this)
            }
        } catch (error: Exception) {
            bitmap.recycle()
            throw error
        }
        return BitmapCapture(bitmap)
    }

    private inner class BitmapCapture(private val bitmap: Bitmap) : SignInPageCapture {
        override fun signature(): List<Int>? {
            // ARGB_8888 is copied as RGBA bytes, which the core reads.
            val pixels = ByteArray(bitmap.width * bitmap.height * 4)
            try {
                bitmap.copyPixelsToBuffer(ByteBuffer.wrap(pixels))
                return frameTextSignature(pixels, bitmap.width, bitmap.height, bitmap.width * 4, FrameTextPixelFormat.RGBA)
            } finally { pixels.fill(0) }
        }

        override fun recognize() =
            (recognizer ?: MlKitFrameTextRecognizer(context).also { recognizer = it }).recognize(bitmap).map { it.core() }

        override fun close() { bitmap.recycle() }
    }

    // The instance's Source language into the device's language, as for text
    // in the video; the Translate provider text switch does not apply here.
    private fun translator(scope: CoroutineScope): FrameTextTranslator {
        val translator = ProviderTextTranslation.signInTranslator(context,
            CoroutineScope(scope.coroutineContext + Dispatchers.Default))
        return object : FrameTextTranslator {
            private fun request(text: String) = ProviderTextTranslation.settings.value
                .languageRequest(text, source, translationTargetLanguage(Locale.getDefault()))
            override fun cached(text: String) = request(text)?.let(translator::cached)
            override suspend fun translate(text: String) = request(text)?.let { translator.translate(it) }
        }
    }

    // Only the core's closed lines, in debug builds.
    private fun log(line: String) {
        if (!BuildConfig.DEBUG) return
        val tag = DiagnosticTag.SIGN_IN_TEXT.logTag
        Log.d(tag, line.removePrefix(tag).removePrefix(" "))
    }
}
