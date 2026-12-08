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
import net.fstab.tachiai.provider.twitch.DeviceAuthPhase
import net.fstab.tachiai.provider.twitch.DeviceGrantScope
import net.fstab.tachiai.provider.twitch.DeviceLifetimeShape
import net.fstab.tachiai.provider.twitch.DeviceNetworkFailure
import net.fstab.tachiai.provider.twitch.DeviceRejection
import net.fstab.tachiai.provider.twitch.DeviceRequestStage
import net.fstab.tachiai.provider.twitch.DeviceResponseIssue
import net.fstab.tachiai.provider.twitch.DeviceValidationScopes
import net.fstab.tachiai.provider.twitch.SavedAuthorizationState
import net.fstab.tachiai.provider.twitch.SavedTwitchUseOutcome
import net.fstab.tachiai.provider.twitch.TwitchAccessErrorResult
import net.fstab.tachiai.provider.twitch.TwitchAccessFields
import net.fstab.tachiai.provider.twitch.TwitchAuthorizationProfile
import net.fstab.tachiai.provider.twitch.TwitchErrorCategory
import net.fstab.tachiai.provider.twitch.TwitchErrorShape
import net.fstab.tachiai.provider.twitch.TwitchManifestRejection
import net.fstab.tachiai.provider.twitch.diagnosticFields
import org.junit.Assert.assertEquals
import org.junit.Test

// #1330: the developer probes and other last hand-built lines go through the
// core, so each closed value they log must pass as itself.
class DeveloperProbeLinesTest {
    @Test fun `every closed value these lines log passes the core unredacted`() {
        val values: List<Enum<*>> = listOf(
            NativeAccessCase.entries, AccessProbeEndpoint.entries, AccessProbeOutcome.entries, TwitchErrorShape.entries,
            TwitchErrorCategory.entries, TwitchAccessFields.entries, TwitchAuthorizationProfile.entries,
            DeviceAuthPhase.entries, DeviceRejection.entries, SavedAuthorizationState.entries, DeviceResponseIssue.entries,
            DeviceGrantScope.entries, DeviceValidationScopes.entries, DeviceLifetimeShape.entries, DeviceAuthEndpoint.entries,
            DeviceRequestStage.entries, DeviceNetworkFailure.entries, SavedTwitchUseOutcome.entries,
            DeviceActivationBrowser.entries, Lifecycle.Event.entries, NativeMediaEvent.entries, NativePairOutcome.entries,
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

    @Test fun `access probe lines name the case, endpoint, outcome and each category`() {
        assertEquals("case=TWITCH_SMART_TV_LOCAL_LIVE endpoint=TWITCH_ACCESS outcome=CLIENT_REJECTED http=400",
            accessProbeMessage(NativeAccessCase.TWITCH_SMART_TV_LOCAL_LIVE,
                AccessProbeResult(AccessProbeEndpoint.TWITCH_ACCESS, AccessProbeOutcome.CLIENT_REJECTED, 400)))
        val result = TwitchAccessErrorResult(401, TwitchErrorShape.ERROR_FIELDS,
            linkedSetOf(TwitchErrorCategory.TOKEN_REJECTION_REPORTED, TwitchErrorCategory.CLIENT_REJECTION_REPORTED),
            TwitchAccessFields.ABSENT)
        assertEquals("http=401 shape=ERROR_FIELDS category=TOKEN_REJECTION_REPORTED category=CLIENT_REJECTION_REPORTED " +
            "accessFields=ABSENT", diagnosticMessage(DiagnosticTag.ACCESS_PROBE, result.diagnosticFields()))
    }

    private fun diagnosticFieldsOf(vararg entries: Pair<DiagnosticKey, Any?>) =
        net.fstab.tachiai.platform.diagnostics.diagnosticFields(*entries)
}
