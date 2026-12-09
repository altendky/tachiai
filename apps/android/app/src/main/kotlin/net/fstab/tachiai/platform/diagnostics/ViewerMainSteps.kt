package net.fstab.tachiai.platform.diagnostics

import android.os.Looper
import android.os.SystemClock
import android.util.Log
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.core.viewerMainStepFields

// Closed main-thread step timings at Stop and feed start (#769). Each line
// holds a fixed step name and its milliseconds, never a value, URL or identity.
// Work on any other thread is not recorded. The core writes the line (#1320),
// so a camelCase step name is written in capitals: step=PLAYER_RELEASE. The
// core checks the name and clamps the milliseconds (viewer_main_step_fields).
internal object ViewerMainSteps {
    fun line(step: String, ms: Long): String =
        diagnosticMessage(DiagnosticTag.VIEWER_MAIN, requireNotNull(viewerMainStepFields(step, ms)))
    fun onMain() = Looper.myLooper() == Looper.getMainLooper()
    inline fun <T> time(step: String, block: () -> T): T {
        if (!onMain()) return block()
        val began = SystemClock.uptimeMillis()
        try { return block() } finally { record(step, SystemClock.uptimeMillis() - began) }
    }
    fun record(step: String, ms: Long) { runCatching { Log.d(DiagnosticTag.VIEWER_MAIN.logTag, line(step, ms)) } }
}
