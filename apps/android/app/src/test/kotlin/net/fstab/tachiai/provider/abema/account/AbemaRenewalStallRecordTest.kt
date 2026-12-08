package net.fstab.tachiai.provider.abema.account

import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.platform.diagnostics.diagnosticEventMessage
import net.fstab.tachiai.provider.abema.account.AbemaRenewalStallRecord.Admission
import net.fstab.tachiai.provider.abema.account.AbemaRenewalStallRecord.Kind
import net.fstab.tachiai.provider.abema.account.AbemaRenewalStallRecord.Page
import org.junit.Assert.*
import org.junit.Test

class AbemaRenewalStallRecordTest {
    // TachiaiAbemaRenewal's BROWSER_STALL lines (#1320).
    private fun AbemaRenewalStallRecord.messages(deadlineElapsedMs: Long) =
        lines(deadlineElapsedMs).map { diagnosticEventMessage(DiagnosticTag.ABEMA_RENEWAL, "BROWSER_STALL", it) }

    @Test fun aDeadlineRecordsWhatTheCommittedPageWasWaitingFor() {
        var now = 1_000L
        val record = AbemaRenewalStallRecord { now }
        record.started()
        record.admission(Kind.MAIN, Admission.ADMITTED)
        record.page(Page.STARTED)
        now = 2_000
        record.page(Page.COMMITTED)
        record.admission(Kind.OTHER, Admission.ADMITTED)
        record.admission(Kind.OTHER, Admission.POLICY_REFUSED)
        record.error(Kind.OTHER)
        record.admission(Kind.GATEWAY, Admission.ADMITTED)
        record.admission(Kind.REGION, Admission.ADMITTED)
        now = 3_000
        record.regionStarted()
        now = 93_500
        assertEquals(listOf(
            "BROWSER_STALL lateMs=2500 sinceProgressMs=91500 page=COMMITTED pendingMain=0 pendingRegion=1",
            "BROWSER_STALL kind=MAIN admitted=1 policyRefused=0 inactiveRefused=0 errors=0",
            "BROWSER_STALL kind=GATEWAY admitted=1 policyRefused=0 inactiveRefused=0 errors=0",
            "BROWSER_STALL kind=REGION admitted=1 policyRefused=0 inactiveRefused=0 errors=0",
            "BROWSER_STALL kind=OTHER admitted=1 policyRefused=1 inactiveRefused=0 errors=1"),
            record.messages(91_000))
    }

    @Test fun aMainFrameIsPendingUntilItCommitsOrFails() {
        var now = 0L
        val record = AbemaRenewalStallRecord { now }
        // No progress yet: sinceProgressMs is left out.
        assertEquals("BROWSER_STALL lateMs=0 page=NONE pendingMain=0 pendingRegion=0", record.messages(0).first())
        record.admission(Kind.MAIN, Admission.ADMITTED)
        now = 30_000
        assertTrue(record.messages(30_000).first().startsWith("BROWSER_STALL lateMs=0 sinceProgressMs=30000 page=NONE pendingMain=1 "))
        record.error(Kind.MAIN)
        assertTrue(record.messages(30_000).first().contains("pendingMain=0"))
        record.admission(Kind.MAIN, Admission.INACTIVE_REFUSED)
        record.regionEnded() // An unmatched end never goes negative.
        // A new main-frame load starts over.
        record.page(Page.COMMITTED)
        record.page(Page.STARTED)
        record.admission(Kind.MAIN, Admission.ADMITTED)
        val lines = record.messages(30_000)
        assertTrue(lines.first().contains("page=STARTED pendingMain=1"))
        assertTrue(lines.first().contains("pendingRegion=0"))
        assertEquals("BROWSER_STALL kind=MAIN admitted=2 policyRefused=0 inactiveRefused=1 errors=1", lines[1])
    }

    @Test fun theLinesHoldOnlyClosedNamesAndCounts() {
        val record = AbemaRenewalStallRecord { error("clock unavailable") }
        record.admission(Kind.REGION, Admission.ADMITTED)
        val lines = record.messages(5)
        assertEquals("BROWSER_STALL lateMs=0 page=NONE pendingMain=0 pendingRegion=0", lines.first())
        assertEquals(1 + Kind.entries.size, lines.size)
        for (line in lines) {
            assertTrue(line, line.split(' ').drop(1).all { it.matches(Regex("[A-Za-z]+=[A-Z0-9_]+")) })
            assertFalse(line.contains("REDACTED"))
        }
    }

    @Test fun lateness() {
        assertEquals(0, abemaRenewalLateMs(10_000, 9_000))
        assertEquals(122_000, abemaRenewalLateMs(10_000, 132_000))
        assertEquals(0, abemaRenewalLateMs(10_000, -1))
    }
}
