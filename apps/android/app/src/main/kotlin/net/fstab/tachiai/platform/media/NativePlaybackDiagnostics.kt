package net.fstab.tachiai.platform.media

import net.fstab.tachiai.core.NativePlaybackLivenessSample
import net.fstab.tachiai.core.nativePlaybackLivenessObserve
import net.fstab.tachiai.core.nativePlaybackLivenessTracker
import net.fstab.tachiai.core.nativeVideoCounterState
import net.fstab.tachiai.core.nativeVideoCountersObserve
import net.fstab.tachiai.platform.network.ProviderTransportEvidence

// Fixed scalars only. clockMs is an in-memory own-clock comparison input, not
// a provider timestamp to persist. No identity, format, URI or exception object.
internal data class NativePlaybackTransportFailure(val stage: NativeFailureStage, val ageMs: Long,
    val evidence: ProviderTransportEvidence)
internal data class NativePlaybackHttpFailure(val stage: NativeFailureStage, val ageMs: Long, val status: Int) {
    init { require(status in 100..599) }
}
internal data class NativePlaybackDiagnosticSnapshot(
    val observedAtElapsedMs: Long,
    val sampleAgeMs: Long,
    val released: Boolean,
    val playWhenReady: Boolean,
    val playing: Boolean,
    val state: Int,
    val suppressionReason: Int,
    val errorCode: Int?,
    val clockMs: Long?,
    val liveClock: Boolean?,
    val renderedFrames: Long?,
    val droppedFrames: Long?,
    val decoderGeneration: Long?,
    val renderProgressAgeMs: Long?,
    val failureStage: NativeFailureStage?,
    val failureAgeMs: Long?,
    val transportFailure: NativePlaybackTransportFailure?,
    val positionMs: Long? = null,
    val durationMs: Long? = null,
    val bufferedMs: Long? = null,
    val httpFailure: NativePlaybackHttpFailure? = null,
    // #722: the fatal player error's text-free record, and how long ago the
    // player last crossed or reshaped a DASH period boundary.
    val playerFailure: NativePlayerFailure? = null,
    val periodBoundaryAgeMs: Long? = null,
)

// The shared core's liveness states and rules (#1380).
internal typealias NativePlaybackLivenessState = net.fstab.tachiai.core.NativePlaybackLivenessState
internal typealias NativePlaybackLivenessObservation = net.fstab.tachiai.core.NativePlaybackLivenessObservation
internal typealias NativeVideoDiagnosticCounters = net.fstab.tachiai.core.NativeVideoDiagnosticCounters

// Observations, never fault attribution, recovery authority or a watchdog.
// Hosts reset the tracker when the member changes. The core decides each
// state (native_playback_liveness_observe); this keeps its tracker.
internal class NativePlaybackLivenessTracker {
    private var tracker = nativePlaybackLivenessTracker()

    fun reset() { tracker = nativePlaybackLivenessTracker() }
    fun observe(value: NativePlaybackDiagnosticSnapshot?): NativePlaybackLivenessObservation {
        val step = nativePlaybackLivenessObserve(tracker, value?.let {
            NativePlaybackLivenessSample(it.observedAtElapsedMs, it.sampleAgeMs, it.released, it.playWhenReady,
                it.playing, it.state, it.suppressionReason, it.errorCode != null, it.clockMs, it.liveClock,
                it.renderedFrames, it.decoderGeneration)
        })
        tracker = step.tracker
        return step.observation
    }
}

internal fun nativeDiagnosticAge(now: Long, began: Long?): Long? =
    net.fstab.tachiai.core.nativeDiagnosticAge(now, began)

// DecoderCounters belong to a decoder instance and can reset. The core keeps
// app-monotonic totals and counts generations (native_video_counters_observe);
// this compares decoder identities.
internal class NativeVideoCounterTracker {
    private var identity: Any? = null
    private var state = nativeVideoCounterState()
    fun observe(token: Any?, renderedCount: Int?, droppedCount: Int?, now: Long): NativeVideoDiagnosticCounters {
        val same = token?.let { it === identity }
        val step = nativeVideoCountersObserve(state, same, renderedCount, droppedCount, now)
        if (step.counters.renderedFrames != null) identity = token
        state = step.state
        return step.counters
    }
}
