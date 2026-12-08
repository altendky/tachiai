package net.fstab.tachiai.platform.diagnostics

import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticTag
import org.junit.Assert.*
import org.junit.Test

class OperationStatsTest {
    private fun OperationStats.lines(nowMs: Long, force: Boolean = false) =
        drain(nowMs, force).map { diagnosticMessage(DiagnosticTag.ABEMA_ACCOUNT, it) }

    @Test fun drainsOneClosedLinePerCounterOncePerInterval() {
        val stats = OperationStats(DiagnosticKey.OWNER, "CHECK_STATS", intervalMs = 1_000)
        assertEquals(emptyList<String>(), stats.lines(5_000))
        stats.time("check", 12, 10_000)
        stats.time("check", 30, 10_100)
        stats.count("refused", 10_200)
        stats.time("check", -5, 10_300)
        assertEquals(emptyList<String>(), stats.lines(10_999))
        assertEquals(listOf("owner=CHECK_STATS windowMs=1000 stat=REFUSED count=1",
            "owner=CHECK_STATS windowMs=1000 stat=CHECK count=3 totalMs=42 maxMs=30"), stats.lines(11_000))
        assertEquals(emptyList<String>(), stats.lines(20_000))
        stats.count("dispatched", 30_000)
        assertEquals(listOf("owner=CHECK_STATS windowMs=1500 stat=DISPATCHED count=1"), stats.lines(31_500))
    }

    @Test fun peaksKeepTheWindowMaximumAndForcedDrainEmitsEarly() {
        val stats = OperationStats(DiagnosticKey.JOURNAL, "FAILURE_WRITER", intervalMs = 30_000)
        assertEquals(emptyList<String>(), stats.lines(0, force = true))
        stats.count("queued", 1_000)
        stats.peak("queueDepth", 3, 1_000)
        stats.peak("queueDepth", 7, 1_100)
        stats.peak("queueDepth", 2, 1_200)
        stats.time("flush", 40, 1_300)
        assertEquals(emptyList<String>(), stats.lines(2_000))
        assertEquals(listOf("journal=FAILURE_WRITER windowMs=1000 stat=QUEUED count=1",
            "journal=FAILURE_WRITER windowMs=1000 stat=QUEUE_DEPTH peak=7",
            "journal=FAILURE_WRITER windowMs=1000 stat=FLUSH count=1 totalMs=40 maxMs=40"),
            stats.lines(2_000, force = true))
        assertEquals(emptyList<String>(), stats.lines(40_000, force = true))
        assertThrows(IllegalArgumentException::class.java) { stats.peak("queue depth", 1, 0) }
    }

    @Test fun onlyClosedNamesAreAccepted() {
        for (group in listOf("", "check", "CHECK STATS", "CHECK=1"))
            assertThrows(IllegalArgumentException::class.java) { OperationStats(DiagnosticKey.OWNER, group) }
        val stats = OperationStats(DiagnosticKey.STORE, "PROVIDER_INSTANCES")
        for (event in listOf("", "Check", "check=1", "check host", "x".repeat(33)))
            assertThrows(IllegalArgumentException::class.java) { stats.count(event, 0) }
    }
}
