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
@UnstableApi
class MediaGaveUpFailureTest {
    private val noAnswer = NativeMediaLoadException("Native media request failed", NativeMediaRequestFailure.CONNECT)
    private val network = PrototypeFeedFailure(PrototypeFailureReason.NETWORK_FAILED)

    // Media3 asks the policy after each failed attempt until it gives up.
    private fun exhaust(policy: CoreMediaRetryPolicy, dataType: Int, bytesLoaded: Long) {
        var failed = 1
        while (policy.retryDelayMs(dataType, noAnswer, failed, bytesLoaded) != C.TIME_UNSET) failed++
    }

    // ABEMA's DASH player: the data source's REQUEST_FAILED (rememberMedia),
    // then the give-up, then the PLAYER_FAILED it causes (rememberNative).
    private fun abema(dataType: Int, bytesLoaded: Long): PrototypeFeedFailure? {
        val latch = PrototypeFeedFailureLatch()
        latch.remember(network)
        exhaust(CoreMediaRetryPolicy { error, outcome ->
            latch.rememberMediaGaveUp(outcome)
            latch.rememberPlayerFailure(mediaRetryGaveUp(error).errorCode)
        }, dataType, bytesLoaded)
        return latch.failure
    }

    private fun twitchDispatcher(latch: PrototypeFeedFailureLatch) = TwitchNativeEventDispatcher(
        log = { _, _ -> }, remember = latch::remember, post = { it() }, current = { true }, deliver = { _, _ -> },
        rememberTerminal = { latch.rememberTerminalFailure(it) }, rememberGaveUp = latch::rememberMediaGaveUp)

    // Twitch's HLS player, through its event dispatcher.
    private fun twitch(dataType: Int, bytesLoaded: Long): PrototypeFeedFailure? {
        val latch = PrototypeFeedFailureLatch()
        val dispatcher = twitchDispatcher(latch)
        dispatcher.dispatch(NativeMediaEvent.REQUEST_FAILED, 0)
        exhaust(CoreMediaRetryPolicy { error, outcome ->
            dispatcher.mediaGaveUp(outcome)
            dispatcher.dispatch(NativeMediaEvent.PLAYER_FAILED, mediaRetryGaveUp(error).errorCode)
        }, dataType, bytesLoaded)
        return latch.failure
    }

    @Test fun aManifestOrSegmentGivenUpWithoutAnAnswerShowsTheConnectionMessage() {
        for ((provider, feed) in listOf("ABEMA" to ::abema, "Twitch" to ::twitch))
            for (dataType in listOf(C.DATA_TYPE_MANIFEST, C.DATA_TYPE_MEDIA))
                // No answer after every retry, or a body that failed part way.
                for (bytesLoaded in listOf(0L, 10L)) {
                    val failure = feed(dataType, bytesLoaded)
                    val case = "$provider type=$dataType bytes=$bytesLoaded"
                    assertEquals(case, network, failure)
                    assertEquals(case, "Playback connection interrupted.", failure?.viewerMessage)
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
