package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.ViewerRetryIntentEvent
import net.fstab.tachiai.core.ViewerRetryIntentOutcome
import net.fstab.tachiai.core.ViewerRetryIntentState
import net.fstab.tachiai.core.viewerRetryIntentApply

internal data class ViewerRetryIntentDecision(val restoreOffset: Boolean, val skipOffsetStartup: Boolean,
    val resumePlayback: Boolean)

// Session-owned retry choices, decided by the shared core. Transport, provider
// admission and cleanup remain independently checked by the Activity and
// playback controller.
internal class ViewerRetryIntentPolicy {
    private var state: ViewerRetryIntentState? = null
    // An event the pair offset run returns (#1557).
    fun apply(event: ViewerRetryIntentEvent): ViewerRetryIntentOutcome =
        viewerRetryIntentApply(state, listOf(event)).also { state = it.state }.outcomes.single()

    fun backToLiveDispatched() { apply(ViewerRetryIntentEvent.BackToLiveDispatched) }
    // A replay paired with a live feed resumed its saved position, which takes
    // precedence over the saved offset (user, 2026-12-02).
    fun replayResumeKept() { apply(ViewerRetryIntentEvent.ReplayResumeKept) }
    // Start over moved a replay paired with a live feed alone, so the pair no
    // longer holds the offset, as after Back to live (user, 2026-12-02).
    fun replayStartedOver() { apply(ViewerRetryIntentEvent.ReplayStartedOver) }
    fun offsetToggleRequested(enabled: Boolean) { apply(ViewerRetryIntentEvent.OffsetToggleRequested(enabled)) }
    fun settledOffsetPreference(enabled: Boolean) { apply(ViewerRetryIntentEvent.SettledOffsetPreference(enabled)) }

    fun plan(savedOffsetEnabled: Boolean, automaticRestoreOffset: Boolean?, incidentRestoreWanted: Boolean?,
        desiredPlaying: Boolean, siblingRequested: Boolean, explicitPlaybackHeld: Boolean): ViewerRetryIntentDecision {
        val decision = (apply(ViewerRetryIntentEvent.Plan(savedOffsetEnabled, automaticRestoreOffset, incidentRestoreWanted,
            desiredPlaying, siblingRequested, explicitPlaybackHeld)) as ViewerRetryIntentOutcome.Planned).decision
        return ViewerRetryIntentDecision(decision.restoreOffset, decision.skipOffsetStartup, decision.resumePlayback)
    }
}
