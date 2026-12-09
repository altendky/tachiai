package net.fstab.tachiai.feature.diagnostic

import android.util.Log
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.platform.LocalContext
import android.content.Intent
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import net.fstab.tachiai.BuildConfig
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.platform.diagnostics.diagnosticMessage
import net.fstab.tachiai.platform.diagnostics.logTag
import net.fstab.tachiai.platform.net.AccessProbeEndpoint
import net.fstab.tachiai.platform.net.AccessProbeHttp
import net.fstab.tachiai.platform.net.AccessProbeOutcome
import net.fstab.tachiai.platform.net.AccessProbeResult
import net.fstab.tachiai.provider.abema.probeAbemaNativeAccess
import net.fstab.tachiai.provider.abema.probeAbemaNativeHlsAccess
import net.fstab.tachiai.provider.abema.abemaDashFormatClassification

internal enum class NativeAccessCase { ABEMA_ANONYMOUS, ABEMA_DASH_FORMAT, ABEMA_ANONYMOUS_HLS, ABEMA_HLS_VARIANT }
internal fun initialAccessEndpoint(case: NativeAccessCase): AccessProbeEndpoint = when (case) {
    NativeAccessCase.ABEMA_ANONYMOUS, NativeAccessCase.ABEMA_DASH_FORMAT,
    NativeAccessCase.ABEMA_ANONYMOUS_HLS, NativeAccessCase.ABEMA_HLS_VARIANT -> AccessProbeEndpoint.ABEMA_CHANNELS
}
internal fun accessProbeSummary(result: AccessProbeResult) =
    "${result.endpoint.name} / ${result.outcome.name} / HTTP ${result.http}"

// The closed line under TachiaiAccess (#1330).
internal fun accessProbeMessage(case: NativeAccessCase, result: AccessProbeResult) =
    diagnosticMessage(DiagnosticTag.ACCESS_PROBE, DiagnosticKey.CASE to case, DiagnosticKey.ENDPOINT to result.endpoint,
        DiagnosticKey.OUTCOME to result.outcome, DiagnosticKey.HTTP to result.http)

internal fun logAccessProbeResult(case: NativeAccessCase, result: AccessProbeResult) {
    // All callers use enum-derived case names. No resource IDs, body, headers,
    // tokens, manifest/signature values, URLs or exception text.
    runCatching { Log.d(DiagnosticTag.ACCESS_PROBE.logTag, accessProbeMessage(case, result)) }
}

@Composable
@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
internal fun NativeAccessProbeScreen(modifier: Modifier = Modifier) {
    if (!BuildConfig.DEBUG) return
    val context = LocalContext.current
    var selected by remember { mutableStateOf<NativeAccessCase?>(null) }
    val scope = rememberCoroutineScope()
    val lifecycleOwner = LocalLifecycleOwner.current
    var worker by remember { mutableStateOf<Job?>(null) }
    var transport by remember { mutableStateOf<AccessProbeHttp?>(null) }
    var result by remember { mutableStateOf<AccessProbeResult?>(null) }
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_STOP && worker != null) {
                worker?.cancel()
                transport?.close()
                worker = null
                transport = null
                selected?.let {
                    result = AccessProbeResult(initialAccessEndpoint(it), AccessProbeOutcome.CANCELLED)
                }
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose {
            lifecycleOwner.lifecycle.removeObserver(observer)
            worker?.cancel()
            transport?.close()
        }
    }
    Column(modifier.verticalScroll(rememberScrollState()).padding(12.dp)) {
        Button(onClick = {
            context.startActivity(Intent().setClassName(context, "net.fstab.tachiai.feature.presentation.CachedPrototypeActivity"))
        }) { Text("Prototype · choose two streams") }
        Button(onClick = {
            context.startActivity(Intent().setClassName(context, "net.fstab.tachiai.feature.presentation.FullPagePrototypeActivity"))
        }) { Text("Prototype comparison · original web startup") }
        Button(onClick = {
            context.startActivity(Intent().setClassName(context, "net.fstab.tachiai.feature.diagnostic.AbemaCachedHelperActivity"))
        }) { Text("ABEMA cached helper · download and initialize") }
        Text("Native playback access gates · debug examples")
        Text("Preliminary native ABEMA viewer · fixed sources, five-minute foreground test. Enable your usual ABEMA playback connection first, then prepare using Start. Earlier diagnostics remain available.")
        listOf("LIVE_RELATIVE", "REPLAY_RELATIVE").forEach { mode ->
            Button(onClick = {
                context.startActivity(Intent().setClassName(context, "net.fstab.tachiai.feature.diagnostic.NativePairViewerActivity")
                    .putExtra("net.fstab.tachiai.extra.ABEMA_NATIVE_PAIR", mode))
            }) { Text("Viewer · ${mode.removeSuffix("_RELATIVE").replace('_', ' ')}") }
        }
        Button(onClick = {
            context.startActivity(Intent(context, net.fstab.tachiai.MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
                .putExtra("net.fstab.tachiai.extra.NATIVE_ACCESS_PROBE", false))
        }) { Text("Earlier browser presentation") }
        Text("ABEMA access cases are metadata/manifest-only: HLS VARIANT reads at most one advertised child playlist, never segments, keys or licenses. Format markers do not prove playback. No case proves provider permission.")
        NativeAccessCase.entries.forEach { case ->
            Button(enabled = worker == null, onClick = {
                selected = case
                result = null
                val request = AccessProbeHttp(canRequest = {
                    lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
                })
                transport = request
                worker = scope.launch {
                    try {
                        val checked = withContext(Dispatchers.IO) {
                            try {
                                when (case) {
                                    NativeAccessCase.ABEMA_ANONYMOUS -> probeAbemaNativeAccess(request)
                                    NativeAccessCase.ABEMA_DASH_FORMAT -> probeAbemaNativeAccess(request, ::abemaDashFormatClassification)
                                    NativeAccessCase.ABEMA_ANONYMOUS_HLS -> probeAbemaNativeHlsAccess(request)
                                    NativeAccessCase.ABEMA_HLS_VARIANT -> probeAbemaNativeHlsAccess(request, inspectVariant = true)
                                }
                            } catch (error: CancellationException) { throw error }
                            catch (_: Exception) { AccessProbeResult(initialAccessEndpoint(case), AccessProbeOutcome.NETWORK_FAILED) }
                        }
                        result = checked
                        logAccessProbeResult(case, checked)
                    } finally {
                        request.close()
                        if (transport === request) { transport = null; worker = null }
                    }
                }
            }) { Text(case.name.replace('_', ' ')) }
        }
        Text(if (worker != null) "Checking ${selected?.name}…" else "Select a case. Earlier browser probes remain available.")
        result?.let { Text(accessProbeSummary(it)) }
    }
}
