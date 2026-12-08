package net.fstab.tachiai.platform.diagnostics

import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticTag
import org.junit.Assert.assertEquals
import org.junit.Test

// #1316: Android's structured lines are the core's diagnostic lines, with
// logcat's tag apart from the message.
class DiagnosticLinesTest {
    private enum class Slot { A }

    @Test fun `the tag is logcat's tag and the message is the line after it`() {
        assertEquals("TachiaiStartupCleanup", DiagnosticTag.STARTUP_CLEANUP.logTag)
        assertEquals("TachiaiAbemaApproval", DiagnosticTag.ABEMA_APPROVAL.logTag)
        assertEquals("slot=A event=STARTED code=-2 retry=false",
            diagnosticMessage(DiagnosticTag.VIEWER, DiagnosticKey.SLOT to Slot.A, DiagnosticKey.EVENT to "STARTED",
                DiagnosticKey.CODE to -2, DiagnosticKey.RETRY to false))
        assertEquals("", diagnosticMessage(DiagnosticTag.PAGE))
    }

    @Test fun `an event line leads with its bare event name`() {
        assertEquals("TachiaiAbemaRenewal", DiagnosticTag.ABEMA_RENEWAL.logTag)
        assertEquals("BROWSER_DEADLINE lateMs=12",
            diagnosticEventMessage(DiagnosticTag.ABEMA_RENEWAL, "BROWSER_DEADLINE", DiagnosticKey.LATE_MS to 12L))
        assertEquals("A", diagnosticEventMessage(DiagnosticTag.VIEWER, Slot.A))
        assertEquals("REDACTED", diagnosticEventMessage(DiagnosticTag.VIEWER, "token=secret"))
        assertEquals("REDACTED", diagnosticEventMessage(DiagnosticTag.VIEWER, 1.5))
    }

    private sealed class Status { object Prepared : Status(); data class FeedPlaying(val single: Boolean) : Status() }

    @Test fun `a sealed value is written as its variant without its values`() {
        assertEquals("timingStatus=FEED_PLAYING", diagnosticMessage(DiagnosticTag.VIEWER,
            DiagnosticKey.TIMING_STATUS to diagnosticVariant(Status.FeedPlaying(true))))
        assertEquals("prepared", diagnosticVariant(Status.Prepared))
        assertEquals(null, diagnosticVariant(null))
        assertEquals("READY", playerStateName(3))
        assertEquals("UNKNOWN", playerStateName(9))
    }

    @Test fun `absent values are left out and anything not closed is redacted`() {
        assertEquals("event=REDACTED check=REDACTED http=REDACTED",
            diagnosticMessage(DiagnosticTag.ABEMA_APPROVAL, DiagnosticKey.EVENT to "https://example.com/?token=secret",
                DiagnosticKey.DETAIL to null, DiagnosticKey.CHECK to 1.5, DiagnosticKey.HTTP to "OK"))
    }
}
