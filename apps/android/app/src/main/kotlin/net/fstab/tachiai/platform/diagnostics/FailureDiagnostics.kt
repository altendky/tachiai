package net.fstab.tachiai.platform.diagnostics

import android.content.Context
import android.os.Looper
import android.util.Log
import java.io.File
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticTag

// Debug prototype only. Neither journal nor logcat ever receives an exception.
internal object FailureDiagnostics {
    // Every reporter in this process shares one journal writer (#757).
    @Volatile private var shared: FailureJournalWriter? = null

    private fun writer(context: Context): FailureJournalWriter = shared ?: synchronized(this) {
        shared ?: FailureJournalWriter(
            FailureJournal(File(context.noBackupFilesDir, "failure-diagnostics.tsv"))::recordAll,
            lost = { loss ->
                logDiagnostic(Log.ERROR, DiagnosticTag.FAILURE_JOURNAL, DiagnosticKey.EVENT to
                    (if (loss == FailureJournalLoss.QUEUE_FULL) "JOURNAL_DROPPED" else "JOURNAL_UNAVAILABLE"))
            },
            log = { fields -> logDiagnostic(Log.INFO, DiagnosticTag.FAILURE_JOURNAL, fields) },
        ).also { shared = it }
    }

    fun create(context: Context): FailureReporter {
        val journal = writer(context)
        return FailureReporter(journal::submit, thread = {
            if (Looper.myLooper() == Looper.getMainLooper()) FailureThread.MAIN else FailureThread.WORKER
        }, fallback = { logDiagnostic(Log.ERROR, DiagnosticTag.FAILURE_JOURNAL, DiagnosticKey.EVENT to "JOURNAL_UNAVAILABLE") })
    }

    // Waits at most timeoutMs for records already reported in this process.
    // True when none is still pending, or when nothing was ever reported.
    fun flush(timeoutMs: Long): Boolean = shared?.flush(timeoutMs) ?: true
}
