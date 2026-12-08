package net.fstab.tachiai.platform.diagnostics

import net.fstab.tachiai.core.DiagnosticField
import net.fstab.tachiai.core.DiagnosticKey

// Process-local counts and millisecond totals under closed names (#745),
// drained at most once per interval. Callers pass only fixed event names and
// measured durations; no value, URL, host or identity. A drain is one core
// diagnostic line per counter (#1320), each led by the stats' group field
// (such as owner=CHECK_STATS) and the window: `stat=CHECK count=… totalMs=…
// maxMs=…` for a timer, `stat=REFUSED count=…` for a count and
// `stat=QUEUE_DEPTH peak=…` for a peak.
internal class OperationStats(private val groupKey: DiagnosticKey, private val group: String,
    private val intervalMs: Long = 30_000L) {
    private class Timer { var count = 0L; var totalMs = 0L; var maxMs = 0L }
    private val lock = Any()
    private val counts = linkedMapOf<String, Long>()
    private val timers = linkedMapOf<String, Timer>()
    private val peaks = linkedMapOf<String, Long>()
    private var since = Long.MIN_VALUE
    init { require(group.matches(GROUP) && intervalMs > 0) }

    fun count(event: String, nowMs: Long, delta: Long = 1) {
        require(event.matches(EVENT))
        synchronized(lock) { started(nowMs); counts[event] = (counts[event] ?: 0L) + delta }
    }

    // The largest sampled value in the window, such as a queue depth.
    fun peak(event: String, value: Long, nowMs: Long) {
        require(event.matches(EVENT))
        val bounded = value.coerceIn(0L, 1_000_000_000L)
        synchronized(lock) { started(nowMs); peaks[event] = maxOf(peaks[event] ?: 0L, bounded) }
    }

    fun time(event: String, durationMs: Long, nowMs: Long) {
        require(event.matches(EVENT))
        val bounded = durationMs.coerceIn(0L, 86_400_000L)
        synchronized(lock) {
            started(nowMs)
            val timer = timers.getOrPut(event, ::Timer)
            timer.count++; timer.totalMs += bounded; timer.maxMs = maxOf(timer.maxMs, bounded)
        }
    }

    // The accumulated lines once intervalMs has passed since the first event
    // they cover, or at once when forced; the totals then restart. Empty when
    // nothing is due.
    fun drain(nowMs: Long, force: Boolean = false): List<List<DiagnosticField>> = synchronized(lock) {
        if (since == Long.MIN_VALUE || (!force && nowMs - since < intervalMs)) return emptyList()
        val window = nowMs - since
        fun line(event: String, vararg entries: Pair<DiagnosticKey, Any?>) = diagnosticFields(groupKey to group,
            DiagnosticKey.WINDOW_MS to window, DiagnosticKey.STAT to event, *entries)
        val lines = counts.map { (event, count) -> line(event, DiagnosticKey.COUNT to count) } +
            peaks.map { (event, value) -> line(event, DiagnosticKey.PEAK to value) } +
            timers.map { (event, timer) -> line(event, DiagnosticKey.COUNT to timer.count,
                DiagnosticKey.TOTAL_MS to timer.totalMs, DiagnosticKey.MAX_MS to timer.maxMs) }
        counts.clear(); timers.clear(); peaks.clear(); since = Long.MIN_VALUE
        lines
    }

    private fun started(nowMs: Long) { if (since == Long.MIN_VALUE) since = nowMs }

    private companion object {
        val GROUP = Regex("[A-Z_]{1,32}")
        val EVENT = Regex("[a-z][A-Za-z]{0,31}")
    }
}
