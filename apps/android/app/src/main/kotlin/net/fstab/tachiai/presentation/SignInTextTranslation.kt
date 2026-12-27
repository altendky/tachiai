package net.fstab.tachiai.presentation

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import net.fstab.tachiai.core.FrameTextBlock as CoreFrameTextBlock
import net.fstab.tachiai.core.FrameTextHeld
import net.fstab.tachiai.core.FrameTextSize
import net.fstab.tachiai.core.FrameTextTranslated
import net.fstab.tachiai.core.SignInTextEvent
import net.fstab.tachiai.core.SignInTextFailure
import net.fstab.tachiai.core.SignInTextInput
import net.fstab.tachiai.core.SignInTextStep
import net.fstab.tachiai.core.frameTextChips
import net.fstab.tachiai.core.frameTextRequestsDone
import net.fstab.tachiai.core.frameTextRequestsHold
import net.fstab.tachiai.core.frameTextRequestsStart
import net.fstab.tachiai.core.signInTextCaptureSize
import net.fstab.tachiai.core.signInTextFailedLine
import net.fstab.tachiai.core.signInTextRead
import net.fstab.tachiai.core.signInTextReadLine
import net.fstab.tachiai.core.signInTextResetLine
import net.fstab.tachiai.core.signInTextScheduleCaptured
import net.fstab.tachiai.core.signInTextScheduleDue
import net.fstab.tachiai.core.signInTextScheduleEvent
import net.fstab.tachiai.core.signInTextScheduleStart
import net.fstab.tachiai.core.signInTextStart
import net.fstab.tachiai.core.signInTextStateLine
import net.fstab.tachiai.core.signInTextTranslateLine

// Translating a provider's sign-in page (#1936): pictures of the page as it
// shows, its text recognized and translated on the device, and the chips drawn
// over the page. The shared core decides when to capture, each capture's size,
// which recognized text is translated, the chips and every log line, as the
// iPhone's SignInTextReader uses it. Pictures, recognized text and translations
// stay in memory: nothing here logs, stores or sends them, and they go when
// translation stops. A picture can show the email being typed. Nothing is
// injected into the page and its DOM is never read.

/** A provider's sign-in page, as its translation captures it. Main thread only. */
internal interface SignInPageCapturing {
    /** The page's size in density-independent pixels, or null while it has none or is not shown. */
    fun pageSize(): Pair<Int, Int>?
    /** A picture of the page as it shows, [width] × [height] pixels, or null when none could be taken. */
    fun capture(width: Int, height: Int): SignInPageCapture?
}

/** One picture of the page, held in memory only. Its calls run on the reader's worker thread. */
internal interface SignInPageCapture {
    /** The core's unchanged-frame signature (`frame_text_signature`), or null when it cannot be taken. */
    fun signature(): List<Int>?
    /** The text recognized in the picture, in its pixels. */
    fun recognize(): List<CoreFrameTextBlock>
    /** Lets go of the picture. */
    fun close()
}

/** One page's reading: the core's steps for each capture (`sign_in_text_read`). Worker thread only. */
internal class SignInTextReading {
    class Read(val held: List<FrameTextHeld>, val blocks: Int, val unchanged: Boolean)

    private var state = signInTextStart()

    /** Reads [capture]; [moved] when the page loaded or moved since the last capture read. Recognizes only a changed page. */
    fun read(capture: SignInPageCapture, moved: Boolean): Read {
        val signature = checkNotNull(capture.signature())
        var recognized: List<CoreFrameTextBlock>? = null
        while (true) {
            when (val step = signInTextRead(state, SignInTextInput(signature, recognized, moved))) {
                SignInTextStep.Recognize -> recognized = capture.recognize()
                is SignInTextStep.Read -> {
                    state = step.state
                    return Read(step.held, step.blocks, step.unchanged)
                }
            }
        }
    }
}

/** The chips to draw over the page, in capture pixels of [width] × [height]. */
internal class SignInTextShown(val chips: List<FrameTextChip>, val width: Int, val height: Int)

/**
 * Translates a sign-in page while the header's Translate checkbox is checked.
 * Each capture is taken once the page has settled after loading, scrolling or
 * a change of size, and again every couple of seconds while nothing moves; an
 * unchanged page is not recognized again. Its own state is kept on [main];
 * signatures and recognition run on [worker]. Each start has a translator of
 * its own from [translator], given a scope that ends when translation stops.
 * [log] gets only the core's closed `TachiaiSignInText` lines: fixed names and
 * counts, never text, sizes or places. [show] draws the chips, or removes them
 * with null.
 */
internal class SignInTextReader(
    private val main: CoroutineDispatcher,
    private val worker: CoroutineDispatcher,
    private val translator: (CoroutineScope) -> FrameTextTranslator,
    private val clock: () -> Long,
    private val log: (String) -> Unit,
    private val show: (SignInTextShown?) -> Unit,
) {
    private var page: SignInPageCapturing? = null
    private var scope: CoroutineScope? = null
    private var current: FrameTextTranslator? = null
    private var reading: SignInTextReading? = null
    private var schedule = signInTextScheduleStart()
    private var requests = frameTextRequestsStart()
    private val wake = Channel<Unit>(Channel.CONFLATED)
    // Counts the starts, so work from an earlier one is dropped.
    private var session = 0
    // Counts the removals of the chips; a capture from before one is not shown.
    private var generation = 0
    private var shownGeneration = -1
    // The generation the last capture was read in: a later one means the page
    // moved since, and is read again.
    private var readGeneration = -1
    private var size: FrameTextSize? = null
    private var closed = false

    /** Whether the page is being translated. */
    val running: Boolean get() = page != null

    /** Starts translating [page], unless it already is. */
    fun start(page: SignInPageCapturing) {
        if (closed || this.page === page) return
        stop()
        session++
        this.page = page
        val scope = CoroutineScope(SupervisorJob() + main).also { this.scope = it }
        current = translator(scope)
        reading = SignInTextReading()
        schedule = signInTextScheduleEvent(signInTextScheduleStart(), SignInTextEvent.STARTED, clock()).schedule
        log(signInTextStateLine(true))
        val session = session
        scope.launch { run(session) }
    }

    /** Stops, removes the chips and drops every capture and text. */
    fun stop() {
        if (page == null) return
        page = null
        session++
        scope?.cancel()
        scope = null
        reading = null
        current = null
        requests = frameTextRequestsStart()
        generation++
        size = null
        show(null)
        log(signInTextStateLine(false))
    }

    /** Stops for good. */
    fun close() {
        if (closed) return
        stop()
        closed = true
    }

    /** The page started or finished loading, scrolled, zoomed or changed size. */
    fun pageChanged(event: SignInTextEvent) {
        if (page == null) return
        val update = signInTextScheduleEvent(schedule, event, clock())
        schedule = update.schedule
        if (update.clear) {
            generation++
            if (size != null) {
                size = null
                show(null)
                log(signInTextResetLine(event))
            }
        }
        wake.trySend(Unit)
    }

    private suspend fun run(session: Int) {
        while (this.session == session) {
            val page = page ?: return
            val wait = signInTextScheduleDue(schedule, clock())
            if (wait > 0) {
                withTimeoutOrNull(wait) { wake.receive() }
                continue
            }
            read(page, session)
        }
    }

    private suspend fun read(page: SignInPageCapturing, session: Int) {
        schedule = signInTextScheduleCaptured(schedule, clock())
        val (width, height) = page.pageSize() ?: return
        val size = signInTextCaptureSize(width, height) ?: return
        val generation = generation
        val capture = try { page.capture(size.width, size.height) } catch (_: Exception) { null }
        val reading = reading
        if (capture == null || reading == null) {
            capture?.close()
            // No error text: it could describe the page.
            if (capture == null) log(signInTextFailedLine(SignInTextFailure.CAPTURE))
            return
        }
        val moved = generation != readGeneration
        val read = try {
            withContext(worker) { try { reading.read(capture, moved) } finally { capture.close() } }
        } catch (error: CancellationException) {
            throw error
        } catch (_: Exception) {
            if (this.session == session) log(signInTextFailedLine(SignInTextFailure.RECOGNIZE))
            return
        }
        if (this.session != session) return
        val now = generation == this.generation
        if (now) readGeneration = generation
        hold(read, size, now)
    }

    // Asks for the held texts' translations and shows the chips, unless the
    // page moved since the capture.
    private fun hold(read: SignInTextReading.Read, size: FrameTextSize, now: Boolean) {
        var shown = 0
        val translator = current
        if (now && translator != null) {
            val cached = read.held.filter { translator.cached(it.text) != null }.map { it.text }
            val hold = frameTextRequestsHold(requests, read.held, cached)
            requests = hold.state
            hold.translate.forEach(::request)
            val chips = chips()
            this.size = size
            shownGeneration = generation
            show(SignInTextShown(chips, size.width, size.height))
            shown = chips.size
        }
        log(signInTextReadLine(read.unchanged, read.blocks, read.held.size, shown))
    }

    // The held blocks whose translation is ready.
    private fun chips(): List<FrameTextChip> {
        val translator = current ?: return emptyList()
        val translations = requests.held.mapNotNull { entry ->
            translator.cached(entry.text)?.let { FrameTextTranslated(entry.text, it) }
        }
        return frameTextChips(requests.held, translations).map { FrameTextChip(it.id, it.bounds.toViewer(), it.lineHeight, it.text) }
    }

    private fun request(text: String) {
        val translator = current ?: return
        val scope = scope ?: return
        val session = session
        scope.launch {
            val translated = try { translator.translate(text) } catch (error: CancellationException) { throw error }
                catch (_: Exception) { null }
            if (this@SignInTextReader.session != session) return@launch
            log(signInTextTranslateLine(translated != null))
            val done = frameTextRequestsDone(requests, text, translated != null)
            requests = done.state
            // Not over a page that moved since: the next capture shows them.
            val size = size
            if (done.changed && shownGeneration == generation && size != null)
                show(SignInTextShown(chips(), size.width, size.height))
        }
    }
}
