package net.fstab.tachiai.presentation

import java.util.Collections
import java.util.concurrent.Executors
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import net.fstab.tachiai.core.FrameTextBlock as CoreFrameTextBlock
import net.fstab.tachiai.core.SignInTextEvent
import net.fstab.tachiai.core.ViewerRect as CoreViewerRect
import org.junit.After
import org.junit.Assert.*
import org.junit.Test

// The sign-in page's translation (#1936) on the core's rules, with stand-ins
// for the page, recognition and translation.
class SignInTextTranslationTest {
    private val mainExecutor = Executors.newSingleThreadExecutor()
    private val workerExecutor = Executors.newSingleThreadExecutor()
    private val main = mainExecutor.asCoroutineDispatcher()
    private val worker = workerExecutor.asCoroutineDispatcher()
    @After fun tearDown() { mainExecutor.shutdownNow(); workerExecutor.shutdownNow() }

    private fun block(text: String, top: Int = 100) =
        CoreFrameTextBlock(text = text, bounds = CoreViewerRect(40, top, 300, 40), lineHeight = 30, lines = emptyList(), reading = null)

    private class Page(var signature: List<Int>, var blocks: List<CoreFrameTextBlock>) : SignInPageCapturing {
        @Volatile var recognitions = 0
        @Volatile var captures = 0
        @Volatile var closed = 0
        override fun pageSize() = 390 to 700
        override fun capture(width: Int, height: Int): SignInPageCapture {
            captures++
            val signature = signature; val blocks = blocks
            return object : SignInPageCapture {
                override fun signature() = signature
                override fun recognize(): List<CoreFrameTextBlock> { recognitions++; return blocks }
                override fun close() { closed++ }
            }
        }
    }

    private class Translator(private val translations: Map<String, String>) : FrameTextTranslator {
        private val cache = Collections.synchronizedMap(mutableMapOf<String, String>())
        override fun cached(text: String) = cache[text]
        override suspend fun translate(text: String) = translations[text]?.also { cache[text] = it }
    }

    @Test fun anUnchangedPageIsNotRecognizedAgainUnlessItMoved() {
        val page = Page(listOf(1, 2, 3), listOf(block("メールアドレス")))
        val reading = SignInTextReading()
        val first = reading.read(page.capture(780, 1400), moved = false)
        assertFalse(first.unchanged)
        assertEquals(listOf("メールアドレス"), first.held.map { it.text })
        val same = reading.read(page.capture(780, 1400), moved = false)
        assertTrue(same.unchanged)
        assertEquals(1, page.recognitions)
        assertEquals(first.held.map { it.id }, same.held.map { it.id })
        reading.read(page.capture(780, 1400), moved = true)
        assertEquals(2, page.recognitions)
    }

    @Test fun translationsAreDrawnOverASettledPageAndLeaveWhenItMovesOrStops() = runBlocking {
        val page = Page(listOf(10, 20, 30), listOf(block("メールアドレス"), block("●●●●", top = 200)))
        val lines = Collections.synchronizedList(mutableListOf<String>())
        val shown = Collections.synchronizedList(mutableListOf<SignInTextShown?>())
        val reader = SignInTextReader(main, worker, { Translator(mapOf("メールアドレス" to "Email address")) },
            { System.nanoTime() / 1_000_000 }, { lines += it }) { shown += it }
        withContext(main) { reader.start(page) }
        withTimeout(10_000) { while (shown.lastOrNull()?.chips.isNullOrEmpty()) delay(50) }
        val drawn = checkNotNull(shown.last())
        assertEquals(listOf("Email address"), drawn.chips.map { it.text })
        // The core's capture size for a page of 390 × 700 points.
        assertEquals(780 to 1400, drawn.width to drawn.height)
        assertEquals(1, page.recognitions)

        withContext(main) { reader.pageChanged(SignInTextEvent.MOVED) }
        assertNull(shown.last())
        // Read again after the move even though the page looks the same.
        withTimeout(10_000) { while (page.recognitions < 2) delay(50) }

        withContext(main) { reader.stop() }
        assertNull(shown.last())
        assertFalse(reader.running)
        withTimeout(10_000) { while (page.closed < page.captures) delay(20) }
        // Only the core's closed lines: never the page's text or its translation.
        assertTrue(lines.isNotEmpty())
        lines.forEach { line ->
            assertTrue(line, line.startsWith("TachiaiSignInText "))
            assertFalse(line, "メール" in line || "Email" in line || "●" in line)
        }
        assertTrue(lines.first().endsWith("state=RUNNING"))
        assertTrue(lines.last().endsWith("state=OFF"))
        assertTrue(lines.any { it.contains("RESET cause=MOVE") })
        assertTrue(lines.any { it.contains("TRANSLATE result=TRANSLATED") })
    }

    @Test fun nothingIsCapturedBeforeStartOrAfterStop() = runBlocking {
        val page = Page(listOf(1), listOf(block("ログイン")))
        val reader = SignInTextReader(main, worker, { Translator(emptyMap()) }, { System.nanoTime() / 1_000_000 }, {}) { }
        withContext(main) { reader.pageChanged(SignInTextEvent.LOADED) }
        delay(800)
        assertEquals(0, page.captures)
        withContext(main) { reader.start(page); reader.stop() }
        delay(800)
        assertEquals(0, page.captures)
    }
}
