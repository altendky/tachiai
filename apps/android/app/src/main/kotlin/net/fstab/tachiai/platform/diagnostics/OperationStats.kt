package net.fstab.tachiai.platform.diagnostics

import java.util.concurrent.ConcurrentHashMap
import net.fstab.tachiai.core.DiagnosticField
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.OperationStatCount
import net.fstab.tachiai.core.OperationStatPeak
import net.fstab.tachiai.core.OperationStatTimer
import net.fstab.tachiai.core.OperationStatsName
import net.fstab.tachiai.core.OperationStatsWindow
import net.fstab.tachiai.core.operationStatsDrain
import net.fstab.tachiai.core.operationStatsLimits
import net.fstab.tachiai.core.operationStatsNameValid

// Process-local counts and millisecond totals under closed names (#745),
// drained at most once per interval. Callers pass only fixed event names and
// measured durations; no value, URL, host or identity. The shared core owns
// the rules (#1380): the window, the clamps, the names and each drained line
// (`stat=CHECK count=… totalMs=… maxMs=…` for a timer, `stat=REFUSED
// count=…` for a count, `stat=QUEUE_DEPTH peak=…` for a peak). This keeps
// the running totals, which never cross into the core until a drain.
internal class OperationStats(private val groupKey: DiagnosticKey, private val group: String,
    private val intervalMs: Long = LIMITS.intervalMs) {
    private class Timer { var count = 0L; var totalMs = 0L; var maxMs = 0L }
    private val lock = Any()
    private val counts = linkedMapOf<String, Long>()
    private val timers = linkedMapOf<String, Timer>()
    private val peaks = linkedMapOf<String, Long>()
    private var since: Long? = null
    init { require(valid(OperationStatsName.GROUP, group) && intervalMs > 0) }

    fun count(event: String, nowMs: Long, delta: Long = 1) {
        require(valid(OperationStatsName.EVENT, event))
        synchronized(lock) { started(nowMs); counts[event] = (counts[event] ?: 0L) + delta }
    }

    // The largest sampled value in the window, such as a queue depth.
    fun peak(event: String, value: Long, nowMs: Long) {
        require(valid(OperationStatsName.EVENT, event))
        val bounded = value.coerceIn(0L, LIMITS.maxPeak)
        synchronized(lock) { started(nowMs); peaks[event] = maxOf(peaks[event] ?: 0L, bounded) }
    }

    fun time(event: String, durationMs: Long, nowMs: Long) {
        require(valid(OperationStatsName.EVENT, event))
        val bounded = durationMs.coerceIn(0L, LIMITS.maxDurationMs)
        synchronized(lock) {
            started(nowMs)
            val timer = timers.getOrPut(event, ::Timer)
            timer.count++; timer.totalMs += bounded; timer.maxMs = maxOf(timer.maxMs, bounded)
        }
    }

    // The core's lines once intervalMs has passed since the first event they
    // cover, or at once when forced; the totals then restart. Empty when
    // nothing is due.
    fun drain(nowMs: Long, force: Boolean = false): List<List<DiagnosticField>> = synchronized(lock) {
        val window = OperationStatsWindow(groupKey, group, intervalMs, since,
            counts.map { (event, count) -> OperationStatCount(event, count) },
            peaks.map { (event, value) -> OperationStatPeak(event, value) },
            timers.map { (event, timer) -> OperationStatTimer(event, timer.count, timer.totalMs, timer.maxMs) })
        val lines = operationStatsDrain(window, nowMs, force) ?: return emptyList()
        counts.clear(); timers.clear(); peaks.clear(); since = null
        lines
    }

    private fun started(nowMs: Long) { if (since == null) since = nowMs }

    private companion object {
        val LIMITS = operationStatsLimits()
        // Each distinct name is checked by the core once.
        val checked = ConcurrentHashMap<Pair<OperationStatsName, String>, Boolean>()
        fun valid(kind: OperationStatsName, name: String) =
            checked.getOrPut(kind to name) { operationStatsNameValid(kind, name) }
    }
}
