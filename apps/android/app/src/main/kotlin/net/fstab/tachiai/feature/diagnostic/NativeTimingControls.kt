package net.fstab.tachiai.feature.diagnostic

import android.util.Log
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.unit.sp
import androidx.media3.common.util.UnstableApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.roundToLong
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticField
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.platform.diagnostics.diagnosticEventMessage
import net.fstab.tachiai.platform.diagnostics.diagnosticFields
import net.fstab.tachiai.platform.diagnostics.logDiagnosticEvent
import net.fstab.tachiai.platform.diagnostics.logTag
import net.fstab.tachiai.platform.diagnostics.playerStateName
import net.fstab.tachiai.platform.media.BoundedNativePlayer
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

// Shown on screen only.
internal fun nativeTimingSummary(snapshot: NativeTimingSnapshot?): String = if (snapshot == null) "Unavailable"
    else "positionMs=${snapshot.positionMs} durationMs=${snapshot.durationMs} bufferedMs=${snapshot.bufferedMs} " +
        "liveOffsetMs=${snapshot.liveOffsetMs} windowStartMs=${snapshot.windowStartMs} contentTimeMs=${snapshot.contentTimeMs} " +
        "defaultMs=${snapshot.defaultPositionMs} live=${snapshot.live} dynamic=${snapshot.dynamic} " +
        "seekable=${snapshot.seekable} ad=${snapshot.playingAd} playing=${snapshot.playing} " +
        "playWhenReady=${snapshot.playWhenReady} state=${snapshot.state} speed=${snapshot.speed}"

@UnstableApi
@Composable
internal fun NativeTimingControls(host: BoundedNativePlayer?, replayFixture: Boolean) {
    var snapshot by remember(host) { mutableStateOf<NativeTimingSnapshot?>(null) }
    var request by remember(host) { mutableStateOf("No timing action requested.") }
    var actionRevision by remember(host) { mutableLongStateOf(0) }
    val currentHost by rememberUpdatedState(host)
    val scope = rememberCoroutineScope()
    LaunchedEffect(host) {
        var samples = 0
        while (host != null) {
            snapshot = host.timingSnapshot()
            if (snapshot == null) break
            if (samples++ % 10 == 0) logNativeTiming(DiagnosticTag.TIMING_PROBE, "SAMPLE", snapshot)
            delay(500)
        }
    }
    // operation returns whether a play state was requested, or a seek plan.
    fun action(name: String, operation: (BoundedNativePlayer) -> Any) {
        val selected = host ?: return
        val actionId = ++actionRevision
        logNativeTiming(DiagnosticTag.TIMING_PROBE, "BEFORE", selected.timingSnapshot(),
            DiagnosticKey.REVISION to actionId, DiagnosticKey.ACTION to name)
        val requested = operation(selected)
        request = "$name ${if (requested is Boolean) "requested=$requested" else requested}"
        logDiagnosticEvent(Log.DEBUG, DiagnosticTag.TIMING_PROBE, "REQUEST",
            diagnosticFields(DiagnosticKey.REVISION to actionId, DiagnosticKey.ACTION to name) + requestFields(requested))
        scope.launch {
            delay(1_500)
            if (currentHost === selected && actionRevision == actionId) {
                snapshot = selected.timingSnapshot()
                logNativeTiming(DiagnosticTag.TIMING_PROBE, "AFTER", snapshot,
                    DiagnosticKey.REVISION to actionId, DiagnosticKey.ACTION to name)
            }
        }
    }
    Column {
        Row {
            Button(enabled = host != null, onClick = { action("PAUSE") { it.setTimingPlaying(false) } }) { Text("Pause") }
            Button(enabled = host != null, onClick = { action("PLAY") { it.setTimingPlaying(true) } }) { Text("Play") }
            Button(enabled = host != null, onClick = {
                snapshot = host?.timingSnapshot()
                logNativeTiming(DiagnosticTag.TIMING_PROBE, "READ", snapshot)
            }) { Text("Read") }
        }
        Row {
            Button(enabled = host != null, onClick = { action("BACKWARD_5S") { it.shiftByMs(-5_000) } }) { Text("Back 5 s") }
            Button(enabled = host != null, onClick = { action("FORWARD_5S") { it.shiftByMs(5_000) } }) { Text("Forward 5 s") }
            if (replayFixture) Button(enabled = host != null, onClick = {
                action("REPLAY_70MIN") { it.seekToMs(4_200_000) }
            }) { Text("70 min") }
            else Button(enabled = host != null, onClick = {
                action("LIVE_DEFAULT") { it.seekLiveDefault() }
            }) { Text("Catch up") }
        }
        Text(request, fontSize = 12.sp)
        Text(nativeTimingSummary(snapshot), fontSize = 12.sp)
    }
}
