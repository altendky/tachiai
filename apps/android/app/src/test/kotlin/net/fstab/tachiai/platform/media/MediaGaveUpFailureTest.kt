package net.fstab.tachiai.platform.media

import androidx.media3.common.C
import androidx.media3.common.PlaybackException
import androidx.media3.common.util.UnstableApi
import java.io.IOException
import net.fstab.tachiai.core.MediaAttemptOutcome
import net.fstab.tachiai.presentation.PrototypeFailureReason
import net.fstab.tachiai.presentation.PrototypeFeedFailure
import net.fstab.tachiai.presentation.PrototypeFeedFailureLatch
import net.fstab.tachiai.presentation.viewerMessage
import net.fstab.tachiai.provider.twitch.TwitchNativeEventDispatcher
import org.junit.Assert.assertEquals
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
        observed: PrototypeFeedFailure = network): PrototypeFeedFailure? {
        val latch = PrototypeFeedFailureLatch()
        latch.remember(observed)
        exhaust(CoreMediaRetryPolicy { error, outcome ->
            latch.rememberMediaGaveUp(outcome)
            latch.rememberPlayerFailure(mediaRetryGaveUp(error).errorCode)
        }, dataType, bytesLoaded, failure)
        return latch.failure
    }

    private fun twitchDispatcher(latch: PrototypeFeedFailureLatch) = TwitchNativeEventDispatcher(
        log = { _, _ -> }, remember = latch::remember, post = { it() }, current = { true }, deliver = { _, _ -> },
        rememberTerminal = { latch.rememberTerminalFailure(it) }, rememberGaveUp = latch::rememberMediaGaveUp)

    // Twitch's HLS player, through its event dispatcher.
    private fun twitch(dataType: Int, bytesLoaded: Long, failure: IOException = noAnswer,
        observed: NativeMediaEvent = NativeMediaEvent.REQUEST_FAILED, code: Int = 0): PrototypeFeedFailure? {
        val latch = PrototypeFeedFailureLatch()
        val dispatcher = twitchDispatcher(latch)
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
