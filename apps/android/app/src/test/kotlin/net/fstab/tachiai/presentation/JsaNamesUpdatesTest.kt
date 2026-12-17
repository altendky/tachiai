package net.fstab.tachiai.presentation

import java.io.IOException
import net.fstab.tachiai.core.GlossaryList
import net.fstab.tachiai.core.GlossaryListEntry
import net.fstab.tachiai.core.JsaNamesCheckResult
import net.fstab.tachiai.core.jsaBanzukeRequests
import net.fstab.tachiai.core.jsaNamesUpdateLimits
import net.fstab.tachiai.core.jsaProfileUrl
import org.junit.Assert.*
import org.junit.Test

// Checking for a new JSA names list while the app runs (#1752). Answers are
// synthetic, in the real answers' shape, with ids and a basho no shipped list has.
class JsaNamesUpdatesTest {
    private val basho = 100_001L
    private val requests = jsaBanzukeRequests()
    private val interval = jsaNamesUpdateLimits().requestIntervalMs

    private fun banzuke(vararg rikishi: Pair<Long, String>) = rikishi.joinToString(",",
        "{\"basho_id\":$basho,\"BanzukeTable\":[", "]}") { (id, shikona) ->
        "{\"banzuke_id\":1,\"rikishi_id\":$id,\"shikona\":\"$shikona\"}"
    }

    private fun profile(shikona: String, reading: String) =
        "<html><body><span class=\"fntXL\">$shikona 太郎</span><br>($reading たろう)</body></html>"

    private val stored = listOf(GlossaryList(100_000L, listOf(GlossaryListEntry(900_001L, "甲山", "こうやま", "Koyama"))))

    /** The answers by URL; a URL without one fails as the network would. */
    private class Server(val answers: Map<String, String?>, val failing: Set<String> = emptySet()) {
        val asked = mutableListOf<Pair<String, Long>>()
        var nowMs = 0L
        fun fetch(url: String, form: String?, maxBytes: Int): String? {
            asked += url to nowMs
            assertTrue(maxBytes > 0)
            if (url in failing) throw IOException("offline")
            return answers.getValue(url)
        }
    }

    private fun divisions(first: String) = requests.mapIndexed { index, request ->
        // Every division lists a rikishi the stored list knows, as the JSA's never are empty.
        request.url to if (index == 0) first else banzuke(900_001L to "Koyama")
    }.toMap()

    private fun run(server: Server, active: () -> Boolean = { true }) =
        JsaNamesCheckRun(server::fetch, active, { server.nowMs }, { server.nowMs += it }).run(stored)

    @Test fun aNewRikishiIsReadFromItsProfileOneRequestAtATime() {
        val server = Server(divisions(banzuke(900_001L to "Koyama", 900_002L to "Otsuyama")) +
            (jsaProfileUrl(900_002L) to profile("乙山", "おつやま")))
        val outcome = run(server)
        assertEquals(JsaNamesCheckResult.COMPLETE, outcome.result)
        assertEquals(7, outcome.requests)
        // The banzuke's six divisions in order, then only the unknown rikishi's profile.
        assertEquals(requests.map { it.url } + jsaProfileUrl(900_002L), server.asked.map { it.first })
        server.asked.zipWithNext().forEach { (a, b) -> assertTrue(b.second - a.second >= interval) }
        val lists = checkNotNull(outcome.update).lists
        assertEquals(listOf(basho, 100_000L), lists.map { it.edition })
        assertEquals(listOf(GlossaryListEntry(900_001L, "甲山", "こうやま", "Koyama"),
            GlossaryListEntry(900_002L, "乙山", "おつやま", "Otsuyama")), lists.first().entries)
    }

    @Test fun aRefusedDivisionEndsTheCheckWithoutAList() {
        val answers = divisions(banzuke(900_001L to "Koyama")).toMutableMap<String, String?>()
        answers[requests[2].url] = null
        val server = Server(answers)
        val outcome = run(server)
        assertEquals(JsaNamesCheckResult.FAILED, outcome.result)
        assertNull(outcome.update)
        assertEquals(3, server.asked.size)
    }

    @Test fun aNetworkFailureStopsReadingProfilesAndKeepsWhatWasRead() {
        val server = Server(divisions(banzuke(900_002L to "Otsuyama", 900_003L to "Heiyama", 900_004L to "Teiyama")) +
            (jsaProfileUrl(900_002L) to profile("乙山", "おつやま")), failing = setOf(jsaProfileUrl(900_003L)))
        val outcome = run(server)
        assertEquals(JsaNamesCheckResult.FAILED, outcome.result)
        assertEquals(8, server.asked.size)
        val list = checkNotNull(outcome.update).lists.first()
        assertEquals(listOf(900_001L, 900_002L), list.entries.map { it.id })
    }

    @Test fun aRefusedProfileIsSkipped() {
        val server = Server(divisions(banzuke(900_002L to "Otsuyama", 900_003L to "Heiyama")) +
            (jsaProfileUrl(900_002L) to null) + (jsaProfileUrl(900_003L) to profile("丙山", "へいやま")))
        val outcome = run(server)
        assertEquals(JsaNamesCheckResult.INCOMPLETE, outcome.result)
        assertEquals(8, server.asked.size)
        assertEquals(listOf(900_001L, 900_003L), checkNotNull(outcome.update).lists.first().entries.map { it.id })
    }

    @Test fun aStoppedCheckMakesNoFurtherRequest() {
        val server = Server(divisions(banzuke(900_002L to "Otsuyama")))
        val outcome = run(server) { server.asked.size < 2 }
        assertEquals(JsaNamesCheckResult.STOPPED, outcome.result)
        assertNull(outcome.update)
        assertEquals(2, server.asked.size)
    }

    @Test fun storedListsReplaceTheProcessGlossary() {
        val names = listOf("大相撲LIVE")
        try {
            val shipped = checkNotNull(frameTextGlossaryFor(names))
            assertSame(shipped, frameTextGlossaryFor(names))
            useStoredNamesLists(stored)
            val updated = checkNotNull(frameTextGlossaryFor(names))
            assertNotSame(shipped, updated)
            assertSame(updated, frameTextGlossaryFor(names))
            assertNull(frameTextGlossaryFor(listOf("ABEMA NEWS")))
        } finally {
            useStoredNamesLists(emptyList())
        }
    }
}
