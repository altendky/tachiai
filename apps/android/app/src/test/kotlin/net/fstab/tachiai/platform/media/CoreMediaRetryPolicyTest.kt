package net.fstab.tachiai.platform.media

import androidx.media3.common.C
import androidx.media3.common.ParserException
import androidx.media3.common.PlaybackException
import androidx.media3.common.util.UnstableApi
import java.io.IOException
import net.fstab.tachiai.core.MediaAttemptOutcome
import net.fstab.tachiai.platform.net.ProviderRedirectRefused
import org.junit.Assert.*
import org.junit.Test

// #1279: Media3 applies the shared core's retry rule (its vectors are
// conformance/feed/media-retry-delay.json), and a load the rule gives up on
// ends the feed at once.
@UnstableApi
class CoreMediaRetryPolicyTest {
    private val noAnswer = NativeMediaLoadException("Native media request failed", NativeMediaRequestFailure.CONNECT)

    // What getRetryDelayMsFor answers for a load of this type, error,
    // failure count and loaded bytes. (Media3's LoadErrorInfo needs a real
    // Uri, which these JVM tests lack.)
    private fun CoreMediaRetryPolicy.delay(dataType: Int, error: IOException, errorCount: Int, bytesLoaded: Long = 0) =
        retryDelayMs(dataType, error, errorCount, bytesLoaded)

    @Test fun aFailedManifestOrSegmentIsRetriedSixTimesWithGrowingWaits() {
        val gaveUp = mutableListOf<IOException>()
        val policy = CoreMediaRetryPolicy { error, _ -> gaveUp += error }
        for (type in listOf(C.DATA_TYPE_MANIFEST, C.DATA_TYPE_MEDIA, C.DATA_TYPE_MEDIA_INITIALIZATION)) {
            assertEquals("type=$type", listOf(0L, 1_000L, 2_000L, 3_000L, 4_000L, 5_000L),
                (1..6).map { policy.delay(type, noAnswer, it) })
            assertTrue(gaveUp.isEmpty())
            assertEquals(C.TIME_UNSET, policy.delay(type, noAnswer, 7))
            assertEquals(listOf<IOException>(noAnswer), gaveUp); gaveUp.clear()
            assertEquals(6, policy.getMinimumLoadableRetryCount(type))
        }
    }

    @Test fun refusalsPartialBodiesAndPermanentStatusesEndTheFeedAtOnce() {
        val gaveUp = mutableListOf<IOException>()
        val policy = CoreMediaRetryPolicy { error, _ -> gaveUp += error }
        val refused = listOf(
            NativeMediaLoadException("Native media request failed", NativeMediaRequestFailure.HTTP_REJECTED, 403),
            NativeMediaLoadException("Native media request failed", NativeMediaRequestFailure.HTTP_REJECTED, 404),
            NativeMediaLoadException("Native media request failed", NativeMediaRequestFailure.RESPONSE_LIMIT),
            NativeMediaLoadException("Native media request failed", NativeMediaRequestFailure.RANGE_NOT_HONORED),
            ParserException.createForManifestWithUnsupportedFeature("Native manifest policy refused", null),
            IOException("unrecognized"))
        for (error in refused) assertEquals(C.TIME_UNSET, policy.delay(C.DATA_TYPE_MANIFEST, error, 1))
        assertEquals(C.TIME_UNSET, policy.delay(C.DATA_TYPE_MEDIA, noAnswer, 1, bytesLoaded = 1))
        assertEquals(refused.size + 1, gaveUp.size)
    }

    @Test fun transientStatusesAndAStaleLiveManifestAreRetried() {
        val policy = CoreMediaRetryPolicy { _, _ -> fail("Retried load must not end the feed") }
        for (status in listOf(408, 429, 500, 503)) assertEquals(1_000L, policy.delay(C.DATA_TYPE_MEDIA,
            NativeMediaLoadException("Native media request failed", NativeMediaRequestFailure.HTTP_REJECTED, status), 2))
        assertEquals(2_000L, policy.delay(C.DATA_TYPE_MANIFEST, NativeDashManifestOutOfSyncException(), 3))
        for (failure in listOf(NativeMediaRequestFailure.DNS, NativeMediaRequestFailure.TIMEOUT, NativeMediaRequestFailure.TLS,
            NativeMediaRequestFailure.REQUEST_DEADLINE, NativeMediaRequestFailure.IO))
            assertEquals(0L, policy.delay(C.DATA_TYPE_MEDIA, NativeMediaLoadException("x", failure), 1))
    }

    @Test fun licensesAndCancellationsNeverRetryNorEndTheFeedHere() {
        val policy = CoreMediaRetryPolicy { _, _ -> fail("Only the DRM path or the canceller ends these") }
        assertEquals(0, policy.getMinimumLoadableRetryCount(C.DATA_TYPE_DRM))
        assertEquals(C.TIME_UNSET, policy.delay(C.DATA_TYPE_DRM, noAnswer, 1))
        assertEquals(C.TIME_UNSET, policy.delay(C.DATA_TYPE_MEDIA,
            NativeMediaLoadException("x", NativeMediaRequestFailure.CANCELLED), 1))
    }

    @Test fun failuresAreClassifiedByTheirClosedCategoryOnly() {
        assertEquals(MediaAttemptOutcome.NoAnswer, mediaAttemptOutcome(noAnswer, 0))
        assertEquals(MediaAttemptOutcome.PartialBody, mediaAttemptOutcome(noAnswer, 10))
        assertEquals(MediaAttemptOutcome.Answered(503), mediaAttemptOutcome(
            NativeMediaLoadException("x", NativeMediaRequestFailure.HTTP_REJECTED, 503), 0))
        assertEquals(MediaAttemptOutcome.Stale, mediaAttemptOutcome(NativeDashManifestOutOfSyncException(), 0))
        assertEquals(MediaAttemptOutcome.Cancelled, mediaAttemptOutcome(
            NativeMediaLoadException("x", NativeMediaRequestFailure.PLAYBACK_INACTIVE), 0))
        assertEquals(MediaAttemptOutcome.Refused, mediaAttemptOutcome(IOException(), 0))
    }

    // A provider's redirect fails its request as one without an answer (#1237),
    // as the browser's fetch with redirect: 'error' does, so both retry it.
    @Test fun aRedirectIsANoAnswerAndIsRetried() {
        val classified = nativeMediaRequestException(ProviderRedirectRefused())
        assertEquals(NativeMediaRequestFailure.IO, classified.failure)
        val redirect = NativeMediaLoadException("Native media open failed", classified.failure)
        assertEquals(MediaAttemptOutcome.NoAnswer, mediaAttemptOutcome(redirect, 0))
        assertEquals(0L, CoreMediaRetryPolicy { _, _ -> fail("A redirect is retried") }.delay(C.DATA_TYPE_MANIFEST, redirect, 1))
    }

    @Test fun aGivenUpLoadIsReportedAsMedia3WouldWithoutItsText() {
        assertEquals(PlaybackException.ERROR_CODE_IO_UNSPECIFIED, mediaRetryGaveUp(noAnswer).errorCode)
        assertEquals(PlaybackException.ERROR_CODE_PARSING_MANIFEST_UNSUPPORTED, mediaRetryGaveUp(
            ParserException.createForManifestWithUnsupportedFeature("Native manifest policy refused", null)).errorCode)
        assertEquals(listOf("Native media request failed"), listOf(noAnswer.message))
        assertNull(noAnswer.cause)
    }

    // Every data-source category has the same name in the core's closed set.
    @Test fun everyRequestFailureHasACoreCategory() {
        for (failure in NativeMediaRequestFailure.entries) assertEquals(failure.name, mediaLoadFailure(failure).name)
    }
}
