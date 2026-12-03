package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.FeedAutoRecoveryEvent
import net.fstab.tachiai.core.FeedAutoRecoveryOutcome
import net.fstab.tachiai.core.FeedFailureEvidence
import net.fstab.tachiai.core.FeedPlaybackSample
import net.fstab.tachiai.core.MediaFailureStage
import net.fstab.tachiai.core.MediaHttpEvidence
import net.fstab.tachiai.core.MediaTransportEvidence
import net.fstab.tachiai.core.PlayerActivity
import net.fstab.tachiai.core.PlayerFailureEvidence
import net.fstab.tachiai.core.TransportCause
import net.fstab.tachiai.core.TransportFailure
import net.fstab.tachiai.core.feedAutoRecoveryApply
import net.fstab.tachiai.core.FeedAutoRecoveryRequest as CoreRequest
import net.fstab.tachiai.core.FeedAutoRecoveryState as CoreState
import net.fstab.tachiai.platform.media.NativeFailureStage
import net.fstab.tachiai.platform.media.NativePlaybackDiagnosticSnapshot
import net.fstab.tachiai.platform.media.NativePlaybackHttpFailure
import net.fstab.tachiai.platform.media.NativePlaybackTransportFailure
import net.fstab.tachiai.platform.media.NativePlayerFailure
import net.fstab.tachiai.platform.media.NativePlayerFailureSource
import net.fstab.tachiai.platform.network.ProviderTransportExceptionKind
import net.fstab.tachiai.platform.network.ProviderTransportFailure

internal enum class FeedAutoRecoveryDecision { SKIPPED, SCHEDULED, EXHAUSTED }

internal class FeedAutoRecoveryRequest internal constructor(val attempt: Int, val restoreOffset: Boolean,
    internal val dueMs: Long, internal val id: Long) {
    override fun toString() = "FeedAutoRecoveryRequest(attempt=$attempt, restoreOffset=$restoreOffset)"
}

// Media3 diagnostics as the core's neutral observations and evidence.
private fun NativeFailureStage.toCore() = when (this) {
    NativeFailureStage.MEDIA_REQUEST_OPEN -> MediaFailureStage.REQUEST_OPEN
    NativeFailureStage.MEDIA_REQUEST_READ -> MediaFailureStage.REQUEST_READ
    else -> MediaFailureStage.OTHER
}

private fun NativePlaybackTransportFailure.toCore() = MediaTransportEvidence(stage.toCore(), ageMs,
    TransportFailure.valueOf(evidence.failure.name), when (evidence.exceptionKind) {
        ProviderTransportExceptionKind.IO -> TransportCause.IO
        ProviderTransportExceptionKind.ROUTE_REFUSED -> TransportCause.ROUTE_REFUSED
        ProviderTransportExceptionKind.TLS_HANDSHAKE, ProviderTransportExceptionKind.TLS_PEER,
        ProviderTransportExceptionKind.TLS_OTHER -> TransportCause.TLS
        ProviderTransportExceptionKind.INTERRUPTED_IO -> TransportCause.INTERRUPTED
        else -> TransportCause.OTHER
    }, evidence.localCancellationRequested)

private fun NativePlaybackDiagnosticSnapshot.toCore() = FeedPlaybackSample(observedAtElapsedMs, sampleAgeMs, released,
    when (state) {
        2 /* Player.STATE_BUFFERING */ -> PlayerActivity.BUFFERING
        3 /* Player.STATE_READY */ -> PlayerActivity.READY
        4 /* Player.STATE_ENDED */ -> PlayerActivity.ENDED
        else -> PlayerActivity.IDLE
    }, playing, playWhenReady, suppressionReason != 0, errorCode != null, clockMs, liveClock, renderedFrames,
    decoderGeneration)

// Presentation-thread state for the shared core's automatic feed recovery. The
// caller must still prove exact slot, lifecycle, cleanup, route/account
// admission and playback-intent ownership at dispatch. Observations never
// trigger recovery without an explicit failure. Members are compared by
// identity: the core sees an id for each member it still remembers.
internal class FeedAutoRecoveryState {
    private var state: CoreState? = null
    private val members = mutableListOf<Pair<Long, Any>>()
    private val requests = mutableListOf<FeedAutoRecoveryRequest>()

    private fun member(value: Any?): Long? = value?.let { member ->
        members.firstOrNull { it.second === member }?.first ?: nextFeedId().also { members += it to member }
    }
    private fun request(value: CoreRequest?): FeedAutoRecoveryRequest? = value?.let { core ->
        requests.firstOrNull { it.id == core.id }
            ?: FeedAutoRecoveryRequest(core.attempt, core.restoreOffset, core.dueMs, core.id).also { requests += it }
    }
    private fun apply(event: FeedAutoRecoveryEvent): FeedAutoRecoveryOutcome {
        val applied = feedAutoRecoveryApply(state, listOf(event))
        val next = applied.state
        state = next
        // Keep only what the core still refers to.
        members.retainAll { it.first == next.sampleMember || it.first == next.playedMember }
        val outcome = applied.outcomes.single()
        val returned = (outcome as? FeedAutoRecoveryOutcome.Request)?.request
        requests.retainAll { it.id == next.pending?.id || it.id == next.issued?.id || it.id == returned?.id }
        return outcome
    }

    val pending: FeedAutoRecoveryRequest? get() = request(state?.pending)
    val attemptCount: Int get() = state?.attemptCount ?: 0
    val exhausted: Boolean get() = state?.exhausted == true
    val automaticAttemptActive: Boolean get() = state?.automaticAttemptActive == true

    fun observe(member: Any?, snapshot: NativePlaybackDiagnosticSnapshot?, nowMs: Long,
        blocked: Boolean = false, playingAd: Boolean = false) {
        apply(FeedAutoRecoveryEvent.Observe(member(member), snapshot?.toCore(), nowMs, blocked, playingAd))
    }

    fun failed(member: Any?, failure: PrototypeFeedFailure, transport: NativePlaybackTransportFailure?,
        live: Boolean, allowRecovery: Boolean, restoreOffset: Boolean, nowMs: Long,
        authorizationRefreshSupported: Boolean = false,
        httpFailure: NativePlaybackHttpFailure? = null,
        transientAccountReadiness: Boolean = false,
        playerFailure: NativePlayerFailure? = null,
        periodBoundaryAgeMs: Long? = null): FeedAutoRecoveryDecision {
        val evidence = FeedFailureEvidence(transport?.toCore(),
            httpFailure?.let { MediaHttpEvidence(it.stage.toCore(), it.ageMs, it.status) },
            playerFailure?.let { PlayerFailureEvidence(media3PlayerCategory(it.code),
                it.source == NativePlayerFailureSource.SOURCE, it.manifestStale) },
            periodBoundaryAgeMs)
        val outcome = apply(FeedAutoRecoveryEvent.Failed(member(member), failure.toCore(), evidence, live, allowRecovery,
            restoreOffset, nowMs, authorizationRefreshSupported, transientAccountReadiness, nextFeedId()))
        return FeedAutoRecoveryDecision.valueOf((outcome as FeedAutoRecoveryOutcome.Decision).decision.name)
    }

    fun takeDue(nowMs: Long): FeedAutoRecoveryRequest? =
        request((apply(FeedAutoRecoveryEvent.TakeDue(nowMs)) as FeedAutoRecoveryOutcome.Request).request)

    fun current(request: FeedAutoRecoveryRequest): Boolean =
        (apply(FeedAutoRecoveryEvent.Current(request.id)) as FeedAutoRecoveryOutcome.Answer).value

    // #271: a minute of sustained progress, the same evidence that resets the
    // consecutive burst. A route switch's recovery pass ends only then.
    fun sustained(nowMs: Long): Boolean =
        (apply(FeedAutoRecoveryEvent.Sustained(nowMs)) as FeedAutoRecoveryOutcome.Answer).value

    // #271: after a route switch, the feed's first attempt on the new route is
    // an automatic attempt that spends no burst or rolling budget. If it fails,
    // the new route gets a fresh consecutive burst, still within the rolling
    // limit; once that is spent, the next failure is exhausted at once.
    fun routeSwitched(restoreOffset: Boolean, nowMs: Long): FeedAutoRecoveryRequest? =
        request((apply(FeedAutoRecoveryEvent.RouteSwitched(restoreOffset, nowMs, nextFeedId())) as FeedAutoRecoveryOutcome.Request).request)

    fun cancel() { apply(FeedAutoRecoveryEvent.Cancel) }
}
