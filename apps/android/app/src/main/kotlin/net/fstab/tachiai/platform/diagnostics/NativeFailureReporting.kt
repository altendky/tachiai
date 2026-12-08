package net.fstab.tachiai.platform.diagnostics

import android.util.Log
import net.fstab.tachiai.BuildConfig
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.platform.media.NativeFailureObserver
import net.fstab.tachiai.platform.media.NativePlayerReleaseTimeoutException
import net.fstab.tachiai.platform.media.NativeMediaTransportObserver
import net.fstab.tachiai.platform.media.NativeMediaRequestException
import net.fstab.tachiai.platform.media.NativeMediaOpenPhase
import net.fstab.tachiai.platform.network.ProviderTransportException

internal fun FailureReporter.nativeObserver(): NativeFailureObserver = { stage, error ->
    val transport = (error as? NativeMediaRequestException)?.transportEvidence
        ?: (error as? ProviderTransportException)?.evidence
    if (transport != null) observeNativeEvidence(stage, transport)
    if (BuildConfig.DEBUG && error is NativePlayerReleaseTimeoutException) {
        // Ephemeral, closed numeric evidence; never print the Throwable itself.
        // An unavailable clock (-1) leaves elapsedMs out.
        logDiagnostic(Log.INFO, DiagnosticTag.NATIVE_RELEASE, DiagnosticKey.EVENT to "PLAYER_RELEASE_TIMEOUT",
            DiagnosticKey.CODE to error.errorCode, DiagnosticKey.ELAPSED_MS to error.elapsedMs.takeIf { it >= 0 })
    }
    report(FailureStage.valueOf(stage.name), error)
    (error as? NativeMediaRequestException)?.openPhase?.let { phase ->
        val boundary = when (phase) {
            NativeMediaOpenPhase.REQUEST_SETUP -> FailureStage.MEDIA_REQUEST_SETUP
            NativeMediaOpenPhase.CONNECTION_OPEN -> FailureStage.MEDIA_CONNECTION_OPEN
            NativeMediaOpenPhase.RESPONSE_OPEN -> FailureStage.MEDIA_RESPONSE_OPEN
            NativeMediaOpenPhase.RESPONSE_POLICY -> FailureStage.MEDIA_RESPONSE_POLICY
            NativeMediaOpenPhase.INPUT_OPEN -> FailureStage.MEDIA_INPUT_OPEN
        }
        reportCategory(boundary, SafeFailure.capture(error).category)
    }
}

internal fun FailureReporter.nativeTransportObserver(): NativeMediaTransportObserver? = if (!BuildConfig.DEBUG) null else {
    { value ->
        // Ephemeral closed evidence only; the persisted v1 journal is unchanged.
        logDiagnostic(Log.INFO, DiagnosticTag.NATIVE_TRANSPORT, DiagnosticKey.SLOT to diagnosticSlot,
            DiagnosticKey.TYPE to value.type, DiagnosticKey.CATEGORY to value.category, DiagnosticKey.PHASE to value.phase,
            DiagnosticKey.PHASE_AVAILABLE to value.phaseAvailable, DiagnosticKey.PROXY_PRESENT to value.proxyPresent,
            DiagnosticKey.LOCAL_CANCELLATION_REQUESTED to value.localCancellationRequested,
            DiagnosticKey.ROUTE_INACTIVE_OBSERVED to value.routeInactiveObserved)
    }
}
