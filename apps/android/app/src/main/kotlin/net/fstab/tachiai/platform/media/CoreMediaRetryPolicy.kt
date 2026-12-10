package net.fstab.tachiai.platform.media

import androidx.media3.common.C
import androidx.media3.common.PlaybackException
import androidx.media3.common.ParserException
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlaybackException
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import java.io.IOException
import net.fstab.tachiai.core.MediaAttemptOutcome
import net.fstab.tachiai.core.MediaLoadFailure
import net.fstab.tachiai.core.mediaAttemptOutcome as coreMediaAttemptOutcome
import net.fstab.tachiai.core.MediaRetryRequest
import net.fstab.tachiai.core.mediaRetryDelayMs
import net.fstab.tachiai.core.mediaRetryLimits

// The shared core's retry rule (#1279), which the browser's players apply too.
internal val MEDIA_RETRY = mediaRetryLimits()

@UnstableApi
internal fun mediaRetryRequest(dataType: Int): MediaRetryRequest = when (dataType) {
    C.DATA_TYPE_MANIFEST -> MediaRetryRequest.MANIFEST
    C.DATA_TYPE_DRM -> MediaRetryRequest.LICENSE
    else -> MediaRetryRequest.MEDIA
}

// How one attempt failed, by the shared core's table (#1381) from the closed
// category our data source throws. Anything this app does not recognize is
// a refusal, so it is never retried.
@UnstableApi
internal fun mediaAttemptOutcome(error: IOException, bytesLoaded: Long): MediaAttemptOutcome {
    val load = error as? NativeMediaLoadException
    val failure = when {
        error is NativeDashManifestOutOfSyncException -> MediaLoadFailure.MANIFEST_OUT_OF_SYNC
        error is ParserException -> MediaLoadFailure.UNPARSABLE
        load == null -> MediaLoadFailure.UNRECOGNIZED
        else -> mediaLoadFailure(load.failure)
    }
    return coreMediaAttemptOutcome(failure, load?.httpStatus, bytesLoaded)
}

// The same category, by name, in the core's closed set.
internal fun mediaLoadFailure(failure: NativeMediaRequestFailure): MediaLoadFailure = MediaLoadFailure.valueOf(failure.name)

// The players' load error policy: Media3 tries a failed load again after the
// core's wait, and the feed fails as soon as the core gives no further
// attempt. Media3 would otherwise report such a failure only once a renderer
// ran out of data, so onGiveUp ends the feed at once, as the browser's player
// does. A license is never retried and its failure keeps the DRM path's own
// handling. No load falls back to another track or location. onGiveUp also
// gets how the last attempt failed, for the core's reason for the request
// (#1346).
@UnstableApi
internal class CoreMediaRetryPolicy(private val onGiveUp: (IOException, MediaAttemptOutcome) -> Unit = { _, _ -> }) : LoadErrorHandlingPolicy {
    override fun getFallbackSelectionFor(options: LoadErrorHandlingPolicy.FallbackOptions,
        info: LoadErrorHandlingPolicy.LoadErrorInfo): LoadErrorHandlingPolicy.FallbackSelection? = null

    override fun getRetryDelayMsFor(info: LoadErrorHandlingPolicy.LoadErrorInfo): Long =
        retryDelayMs(info.mediaLoadData.dataType, info.exception, info.errorCount, info.loadEventInfo.bytesLoaded)

    // The wait before the next attempt after errorCount failures in a row, or
    // C.TIME_UNSET to give up.
    internal fun retryDelayMs(dataType: Int, error: IOException, errorCount: Int, bytesLoaded: Long): Long {
        val request = mediaRetryRequest(dataType)
        val outcome = mediaAttemptOutcome(error, bytesLoaded)
        val delay = mediaRetryDelayMs(request, outcome, errorCount)
        if (delay != null) return delay.toLong()
        if (request != MediaRetryRequest.LICENSE && outcome != MediaAttemptOutcome.Cancelled) onGiveUp(error, outcome)
        return C.TIME_UNSET
    }

    // Media3 reports a load's failure no earlier than this many failed
    // attempts, so a retry still waiting does not end the feed.
    override fun getMinimumLoadableRetryCount(dataType: Int): Int =
        if (dataType == C.DATA_TYPE_DRM) 0 else MEDIA_RETRY.retries
}

// The player error Media3 would have reported for a load the rule gave up
// on: a refused or malformed manifest as a parsing error, anything else as
// an unspecified I/O error. Only the exception's class reaches diagnostics.
@UnstableApi
internal fun mediaRetryGaveUp(error: IOException): ExoPlaybackException = ExoPlaybackException.createForSource(error,
    if (error is ParserException) if (error.contentIsMalformed) PlaybackException.ERROR_CODE_PARSING_MANIFEST_MALFORMED
        else PlaybackException.ERROR_CODE_PARSING_MANIFEST_UNSUPPORTED
    else PlaybackException.ERROR_CODE_IO_UNSPECIFIED)
