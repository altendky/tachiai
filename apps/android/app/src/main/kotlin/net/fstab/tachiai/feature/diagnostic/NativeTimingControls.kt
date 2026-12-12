package net.fstab.tachiai.feature.diagnostic

import android.util.Log
import kotlin.math.roundToLong
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticField
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.platform.diagnostics.diagnosticEventMessage
import net.fstab.tachiai.platform.diagnostics.diagnosticFields
import net.fstab.tachiai.platform.diagnostics.logTag
import net.fstab.tachiai.platform.diagnostics.playerStateName
import net.fstab.tachiai.platform.media.NativeSeekPlan
import net.fstab.tachiai.platform.media.NativeTimingSnapshot

// A timing snapshot as the shared core's closed lines (#1330): [event] with
// its times, then [event]_PLAYER with the player's state, each led by [lead].
// [trailing] ends the first line. Unknown times are left out; an unavailable
// snapshot is one line, `available=false`.
internal fun nativeTimingMessages(tag: DiagnosticTag, event: String, snapshot: NativeTimingSnapshot?,
    lead: List<DiagnosticField> = emptyList(), trailing: List<DiagnosticField> = emptyList()): List<String> {
    if (snapshot == null) return listOf(diagnosticEventMessage(tag, event,
        lead + diagnosticFields(DiagnosticKey.AVAILABLE to false) + trailing))
    val times = diagnosticFields(DiagnosticKey.POSITION_MS to snapshot.positionMs,
        DiagnosticKey.DURATION_MS to snapshot.durationMs, DiagnosticKey.BUFFERED_MS to snapshot.bufferedMs,
        DiagnosticKey.LIVE_OFFSET_MS to snapshot.liveOffsetMs, DiagnosticKey.WINDOW_START_MS to snapshot.windowStartMs,
        DiagnosticKey.CONTENT_TIME_MS to snapshot.contentTimeMs, DiagnosticKey.DEFAULT_MS to snapshot.defaultPositionMs)
    val player = diagnosticFields(DiagnosticKey.LIVE to snapshot.live, DiagnosticKey.DYNAMIC to snapshot.dynamic,
        DiagnosticKey.SEEKABLE to snapshot.seekable, DiagnosticKey.AD to snapshot.playingAd,
        DiagnosticKey.PLAYING to snapshot.playing, DiagnosticKey.PLAY_WHEN_READY to snapshot.playWhenReady,
        DiagnosticKey.STATE to playerStateName(snapshot.state),
        DiagnosticKey.SPEED_PPM to snapshot.speed.takeIf { it.isFinite() }?.let { (it * 1_000_000.0).roundToLong() })
    return listOf(diagnosticEventMessage(tag, event, lead + times + trailing),
        diagnosticEventMessage(tag, "${event}_PLAYER", lead + player))
}

internal fun logNativeTiming(tag: DiagnosticTag, event: String, snapshot: NativeTimingSnapshot?,
    vararg lead: Pair<DiagnosticKey, Any?>, trailing: List<DiagnosticField> = emptyList()) {
    runCatching { nativeTimingMessages(tag, event, snapshot, diagnosticFields(*lead), trailing).forEach { Log.d(tag.logTag, it) } }
}

// What a timing action requested, for its closed line: a flag or a seek plan.
internal fun requestFields(request: Any): List<DiagnosticField> = when (request) {
    is Boolean -> diagnosticFields(DiagnosticKey.REQUESTED to request)
    is NativeSeekPlan -> diagnosticFields(DiagnosticKey.OUTCOME to request.outcome, DiagnosticKey.TARGET_MS to request.targetMs)
    else -> emptyList()
}
