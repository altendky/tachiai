package net.fstab.tachiai.platform.media

import androidx.media3.common.C
import androidx.media3.common.PlaybackException
import androidx.media3.common.util.UnstableApi
import java.io.IOException
import net.fstab.tachiai.core.MediaAttemptOutcome
import net.fstab.tachiai.presentation.FeedAutoRecoveryDecision
import net.fstab.tachiai.presentation.FeedAutoRecoveryState
import net.fstab.tachiai.presentation.PrototypeFailureReason
import net.fstab.tachiai.presentation.PrototypeFeedFailure
import net.fstab.tachiai.presentation.PrototypeFeedFailureLatch
import net.fstab.tachiai.presentation.recoveryAction
import net.fstab.tachiai.presentation.transientWhileWaiting
import net.fstab.tachiai.presentation.viewerMessage
import net.fstab.tachiai.provider.twitch.TwitchNativeEventDispatcher
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

// #1346 (user decision, 2026-12-08): when the core's retry rule gives up on a
// manifest or segment whose last attempt had no usable answer, the feed
// reports the core's reason for that request, as the browser does, and not
// the player failure (ERROR_CODE_IO_UNSPECIFIED) that the give-up causes.
// A genuine decoder or format failure keeps the player's own reason.
// #1348 (user decision, 2026-12-08): one whose last attempt was answered with
// a status the rule retries (408, 429 or 5xx) is the provider's refusal with
// that last status, as the browser's ABEMA frame shows it.
@UnstableApi
class MediaGaveUpFailureTest {
    private val noAnswer = NativeMediaLoadException("Native media request failed", NativeMediaRequestFailure.CONNECT)
    private val network = PrototypeFeedFailure(PrototypeFailureReason.NETWORK_FAILED)

    // Media3 asks the policy after each failed attempt until it gives up.
    private fun exhaust(policy: CoreMediaRetryPolicy, dataType: Int, bytesLoaded: Long, error: IOException = noAnswer) {
        var failed = 1
        while (policy.retryDelayMs(dataType, error, failed, bytesLoaded) != C.TIME_UNSET) failed++
    }

    // ABEMA's DASH player: the data source's REQUEST_FAILED (rememberMedia),
    // then the give-up, then the PLAYER_FAILED it causes (rememberNative).
    private fun abema(dataType: Int, bytesLoaded: Long, failure: IOException = noAnswer,
        observed: PrototypeFeedFailure = network, live: Boolean = true): PrototypeFeedFailure? {
        val latch = PrototypeFeedFailureLatch()
        latch.remember(observed)
        exhaust(CoreMediaRetryPolicy { error, outcome ->
            latch.rememberMediaGaveUp(outcome, live)
            latch.rememberPlayerFailure(mediaRetryGaveUp(error).errorCode)
        }, dataType, bytesLoaded, failure)
        return latch.failure
    }

    private fun twitchDispatcher(latch: PrototypeFeedFailureLatch, live: Boolean = true) = TwitchNativeEventDispatcher(
        log = { _, _ -> }, remember = latch::remember, post = { it() }, current = { true }, deliver = { _, _ -> },
        rememberTerminal = { latch.rememberTerminalFailure(it) }, rememberGaveUp = { latch.rememberMediaGaveUp(it, live) })

    // Twitch's HLS player, through its event dispatcher.
    private fun twitch(dataType: Int, bytesLoaded: Long, failure: IOException = noAnswer,
        observed: NativeMediaEvent = NativeMediaEvent.REQUEST_FAILED, code: Int = 0, live: Boolean = true): PrototypeFeedFailure? {
        val latch = PrototypeFeedFailureLatch()
        val dispatcher = twitchDispatcher(latch, live)
        dispatcher.dispatch(observed, code)
        exhaust(CoreMediaRetryPolicy { error, outcome ->
            dispatcher.mediaGaveUp(outcome)
            dispatcher.dispatch(NativeMediaEvent.PLAYER_FAILED, mediaRetryGaveUp(error).errorCode)
        }, dataType, bytesLoaded, failure)
        return latch.failure
    }

    @Test fun aManifestOrSegmentGivenUpWithoutAnAnswerShowsTheConnectionMessage() {
        for ((provider, feed) in listOf<Pair<String, (Int, Long) -> PrototypeFeedFailure?>>(
            "ABEMA" to { type, bytes -> abema(type, bytes) }, "Twitch" to { type, bytes -> twitch(type, bytes) }))
            for (dataType in listOf(C.DATA_TYPE_MANIFEST, C.DATA_TYPE_MEDIA))
                // No answer after every retry, or a body that failed part way.
                for (bytesLoaded in listOf(0L, 10L)) {
                    val failure = feed(dataType, bytesLoaded)
                    val case = "$provider type=$dataType bytes=$bytesLoaded"
                    assertEquals(case, network, failure)
                    assertEquals(case, "Playback connection interrupted.", failure?.viewerMessage)
                }
    }

    @Test fun aManifestOrSegmentGivenUpAfterRetriedHttpAnswersShowsTheRefusalWithItsStatus() {
        for (status in listOf(408, 429, 500, 503)) {
            val answered = NativeMediaLoadException("Native media request failed", NativeMediaRequestFailure.HTTP_REJECTED, status)
            val rejected = PrototypeFeedFailure(PrototypeFailureReason.HTTP_REJECTED, httpStatus = status)
            for (dataType in listOf(C.DATA_TYPE_MANIFEST, C.DATA_TYPE_MEDIA)) {
                // The data source reports the answer, then the rule gives up.
                val feeds = listOf("ABEMA" to abema(dataType, 0, answered, rejected),
                    "Twitch" to twitch(dataType, 0, answered, NativeMediaEvent.HTTP_REJECTED, status))
                for ((provider, failure) in feeds) {
                    val case = "$provider type=$dataType status=$status"
                    assertEquals(case, rejected, failure)
                    assertEquals(case, "The provider rejected a playback request. HTTP $status.", failure?.viewerMessage)
                }
            }
        }
    }

    // #1639 (user decision, 2026-12-13): a live stream whose playlist or
    // segment answers 404 says so. A replay's 404 stays the player's failure.
    @Test fun aLive404NamesTheMissingStreamAndAReplays404StaysThePlayersFailure() {
        val answered = NativeMediaLoadException("Native media request failed", NativeMediaRequestFailure.HTTP_REJECTED, 404)
        val observed = PrototypeFeedFailure(PrototypeFailureReason.MEDIA_NOT_FOUND, httpStatus = 404)
        val player = PrototypeFeedFailure(PrototypeFailureReason.PLAYER_FAILED, playerCode = PlaybackException.ERROR_CODE_IO_UNSPECIFIED)
        for (dataType in listOf(C.DATA_TYPE_MANIFEST, C.DATA_TYPE_MEDIA)) for (live in listOf(true, false)) {
            val feeds = listOf("ABEMA" to abema(dataType, 0, answered, observed, live),
                "Twitch" to twitch(dataType, 0, answered, NativeMediaEvent.HTTP_REJECTED, 404, live))
            for ((provider, failure) in feeds) {
                val case = "$provider type=$dataType live=$live"
                assertEquals(case, if (live) player.copy(liveStreamMissing = true) else player, failure)
                assertEquals(case, if (live) "The stream could not be found. A live channel may be offline. HTTP 404."
                    else "The video player could not continue. Player error 2000.", failure?.viewerMessage)
            }
        }
    }

    // Only the text tells the two apart: the button, waiting and automatic
    // recovery are the player failure's.
    @Test fun aMissingLiveStreamRecoversAsThePlayerFailure() {
        val player = PrototypeFeedFailure(PrototypeFailureReason.PLAYER_FAILED, playerCode = PlaybackException.ERROR_CODE_IO_UNSPECIFIED)
        val missing = player.copy(liveStreamMissing = true)
        assertEquals(player.recoveryAction(), missing.recoveryAction())
        assertFalse(missing.transientWhileWaiting())
        // With the 404 as evidence an attempt follows; without any, as before
        // a feed was ready, none does.
        for ((http, decision) in listOf(
            NativePlaybackHttpFailure(NativeFailureStage.MEDIA_REQUEST_OPEN, 0, 404) to FeedAutoRecoveryDecision.SCHEDULED,
            null to FeedAutoRecoveryDecision.SKIPPED)) for (failure in listOf(player, missing)) {
            val state = FeedAutoRecoveryState(); val member = Any()
            state.observe(member, NativePlaybackDiagnosticSnapshot(1_000, 0, false, true, true, 3, 0, null, 20_000, true,
                30, 0, 1, 0, null, null, null), 1_000)
            assertEquals("$http $failure", decision, state.failed(member, failure, null, live = true, allowRecovery = true,
                restoreOffset = true, nowMs = 1_100, httpFailure = http))
        }
    }

    @Test fun theOutcomeOfAGivenUpRequestIsPassedOn() {
        val outcomes = mutableListOf<MediaAttemptOutcome>()
        val policy = CoreMediaRetryPolicy { _, outcome -> outcomes += outcome }
        exhaust(policy, C.DATA_TYPE_MANIFEST, 0)
        exhaust(policy, C.DATA_TYPE_MEDIA, 10)
        assertEquals(listOf(MediaAttemptOutcome.NoAnswer, MediaAttemptOutcome.PartialBody), outcomes)
    }

    @Test fun aDecoderFailureStaysThePlayersFailure() {
        val code = PlaybackException.ERROR_CODE_DECODING_FAILED
        val player = PrototypeFeedFailure(PrototypeFailureReason.PLAYER_FAILED, playerCode = code)
        val abema = PrototypeFeedFailureLatch()
        abema.remember(network)
        abema.rememberPlayerFailure(code)
        assertEquals(player, abema.failure)
        val twitch = PrototypeFeedFailureLatch()
        val dispatcher = twitchDispatcher(twitch)
        dispatcher.dispatch(NativeMediaEvent.REQUEST_FAILED, 0)
        dispatcher.dispatch(NativeMediaEvent.PLAYER_FAILED, code)
        assertEquals(player, twitch.failure)
        assertEquals("The video player could not continue. Player error $code.", twitch.failure?.viewerMessage)
    }
}
