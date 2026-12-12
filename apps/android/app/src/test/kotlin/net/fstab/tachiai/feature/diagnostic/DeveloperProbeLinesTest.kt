package net.fstab.tachiai.feature.diagnostic

import androidx.lifecycle.Lifecycle
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.platform.diagnostics.diagnosticMessage
import net.fstab.tachiai.platform.media.NativeMediaEvent
import net.fstab.tachiai.platform.media.NativePairOutcome
import net.fstab.tachiai.platform.media.NativeSeekOutcome
import net.fstab.tachiai.platform.media.NativeTimingSnapshot
import net.fstab.tachiai.platform.net.AccessProbeEndpoint
import net.fstab.tachiai.platform.net.AccessProbeOutcome
import net.fstab.tachiai.platform.net.AccessProbeResult
import net.fstab.tachiai.platform.web.PopupDestinationClass
import net.fstab.tachiai.platform.web.PopupEventKind
import net.fstab.tachiai.platform.web.ResourceEventKind
import net.fstab.tachiai.presentation.FrameTextDiscontinuityAction
import net.fstab.tachiai.presentation.FrameTextResetCause
import net.fstab.tachiai.presentation.FrameTextRun
import net.fstab.tachiai.provider.BrowserResourceCategory
import net.fstab.tachiai.provider.abema.AbemaPreparationPhase
import net.fstab.tachiai.provider.abema.AbemaPublicBundleAsset
import net.fstab.tachiai.provider.abema.account.AbemaSessionEnd
import net.fstab.tachiai.provider.twitch.DeviceAuthEndpoint
import net.fstab.tachiai.core.TwitchPreparationStep
import net.fstab.tachiai.provider.twitch.DeviceLifetimeShape
import net.fstab.tachiai.provider.twitch.DeviceNetworkFailure
import net.fstab.tachiai.provider.twitch.DeviceRequestStage
import net.fstab.tachiai.provider.twitch.TwitchAuthorizationProfile
import net.fstab.tachiai.core.TwitchManifestRejection
import org.junit.Assert.assertEquals
import org.junit.Test

// #1330: the developer probes and other last hand-built lines go through the
// core, so each closed value they log must pass as itself.
class DeveloperProbeLinesTest {
    @Test fun `every closed value these lines log passes the core unredacted`() {
        val values: List<Enum<*>> = listOf(
            NativeAccessCase.entries, AccessProbeEndpoint.entries, AccessProbeOutcome.entries,
            TwitchAuthorizationProfile.entries, TwitchPreparationStep.entries, DeviceLifetimeShape.entries,
            DeviceAuthEndpoint.entries, DeviceRequestStage.entries, DeviceNetworkFailure.entries, Lifecycle.Event.entries, NativeMediaEvent.entries, NativePairOutcome.entries,
            NativeSeekOutcome.entries, TwitchManifestRejection.entries, DebugLaunchSource.entries, DebugLaunchRoute.entries,
            PopupEventKind.entries, PopupDestinationClass.entries, ResourceEventKind.entries, BrowserResourceCategory.entries,
            AbemaPreparationPhase.entries, AbemaPublicBundleAsset.entries, FrameTextDiscontinuityAction.entries,
            FrameTextResetCause.entries, FrameTextRun.entries, AbemaSessionEnd.entries,
        ).flatten()
        for (value in values) {
            assertEquals(value.toString(), "outcome=${value.name}", diagnosticMessage(DiagnosticTag.ACCESS_PROBE,
                DiagnosticKey.OUTCOME to value))
        }
    }

    @Test fun `a timing snapshot is its times and then its player state`() {
        val snapshot = NativeTimingSnapshot(positionMs = 65_000, durationMs = null, bufferedMs = 80_000, liveOffsetMs = 1_500,
            windowStartMs = 1_765_000_000_000, defaultPositionMs = 0, live = true, dynamic = true, seekable = true,
            canSeekDefault = true, playingAd = false, playing = true, playWhenReady = true, state = 3, speed = 1.0f)
        val lines = nativeTimingMessages(DiagnosticTag.TIMING_PROBE, "BEFORE", snapshot,
            diagnosticFieldsOf(DiagnosticKey.REVISION to 2, DiagnosticKey.ACTION to "PAUSE"))
        assertEquals(2, lines.size)
        assertEquals(true, lines[0].startsWith("BEFORE revision=2 action=PAUSE positionMs=65000 bufferedMs=80000 " +
            "liveOffsetMs=1500 windowStartMs=1765000000000 "))
        assertEquals("BEFORE_PLAYER revision=2 action=PAUSE live=true dynamic=true seekable=true ad=false playing=true " +
            "playWhenReady=true state=READY speedPpm=1000000", lines[1])
        assertEquals(listOf("SAMPLE side=B available=false requestedOffsetMs=-250"),
            nativeTimingMessages(DiagnosticTag.PAIR_PROBE, "SAMPLE", null, diagnosticFieldsOf(DiagnosticKey.SIDE to "B"),
                diagnosticFieldsOf(DiagnosticKey.REQUESTED_OFFSET_MS to -250L)))
    }

    @Test fun `access probe lines name the case, endpoint and outcome`() {
        assertEquals("case=ABEMA_HLS_VARIANT endpoint=ABEMA_CHANNELS outcome=NETWORK_FAILED http=0",
            accessProbeMessage(NativeAccessCase.ABEMA_HLS_VARIANT,
                AccessProbeResult(AccessProbeEndpoint.ABEMA_CHANNELS, AccessProbeOutcome.NETWORK_FAILED, 0)))
    }

    private fun diagnosticFieldsOf(vararg entries: Pair<DiagnosticKey, Any?>) =
        net.fstab.tachiai.platform.diagnostics.diagnosticFields(*entries)
}
