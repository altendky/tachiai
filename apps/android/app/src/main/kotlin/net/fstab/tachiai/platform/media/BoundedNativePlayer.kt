package net.fstab.tachiai.platform.media

import net.fstab.tachiai.platform.diagnostics.logDiagnosticEvent
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.MediaAttemptOutcome
import net.fstab.tachiai.core.HlsPlaylistAdmission
import net.fstab.tachiai.core.hlsPlaylistAdmission
import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.viewinterop.AndroidView
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.common.util.Log
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.exoplayer.hls.HlsDataSourceFactory
import androidx.media3.exoplayer.hls.HlsMediaSource
import androidx.media3.exoplayer.hls.playlist.DefaultHlsPlaylistParserFactory
import androidx.media3.exoplayer.hls.playlist.HlsMediaPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsMultivariantPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsPlaylistParserFactory
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.ParsingLoadable
import androidx.media3.ui.PlayerView
import java.io.ByteArrayInputStream
import java.io.IOException
import java.net.URI
import java.net.URL
import javax.net.ssl.HttpsURLConnection
import java.util.concurrent.atomic.AtomicBoolean
import net.fstab.tachiai.core.viewerMixDefault
import net.fstab.tachiai.core.viewerMixGains

@UnstableApi
internal class BoundedNativePlayer(
    context: Context,
    private val budget: NativePlaybackBudget,
    private val acceptanceDeadlineMs: Long,
    allowedUri: (URI) -> Boolean,
    private val onEvent: (NativeMediaEvent, Int) -> Unit,
    onManifestRejection: (Int, String) -> Unit = { _, _ -> },
    // Provider-supplied normalization of a media playlist's text before parsing.
    private val playlistRewrite: (String) -> String = { it },
    private val onTimingDiscontinuity: (NativeTimingSnapshot, Int) -> Unit = { _, _ -> },
    handleAudioFocus: Boolean = true,
    canRequest: () -> Boolean = { true },
    openConnection: (URL) -> HttpsURLConnection = { it.openConnection() as HttpsURLConnection },
    private val onFailure: NativeFailureObserver = { _, _ -> },
    onCleanupOwner: (NativeCleanupReceipt) -> Unit = {},
    onCleanupUnconfirmed: () -> Unit = {},
    private val onCleanupChanged: () -> Unit = {},
    readCosts: NativeMediaReadCosts? = null,
    coalesceMediaReads: Boolean = false,
    transportObserver: NativeMediaTransportObserver? = null,
    // #618: a live feed's in-memory rewind buffer. Its HLS recorder keeps
    // segments the provider dropped in the playlist while they are cached.
    private val liveCache: NativeLiveSegmentCache? = null,
    // #1346: how the last attempt failed at a request the core's retry rule
    // gave up on, just before the PLAYER_FAILED it causes.
    private val onMediaGaveUp: (MediaAttemptOutcome) -> Unit = {},
) : NativePairMember {
    private val handler = Handler(Looper.getMainLooper())
    private val acceptedPlaylist = AtomicBoolean(false)
    private var released = false
    private val diagnostics = NativePlayerDiagnostics()
    private val observedFailure: NativeFailureObserver = { stage, error ->
        diagnostics.recordFailure(stage, error)
        onFailure(stage, error)
    }
    private val cleanup = NativeCleanupReceipt(onCleanupUnconfirmed).also(onCleanupOwner)
    private val requests = BoundedMediaRequests(budget, allowedUri, onEvent,
        canRequest = { canRequest() && (acceptedPlaylist.get() || System.nanoTime() / 1_000_000 < acceptanceDeadlineMs) },
        onManifestRejection = onManifestRejection, openConnection = { url -> cleanup.allocate(20, { openConnection(url) }) { it.disconnect() } },
        openInput = { request -> cleanup.input { request.inputStream } },
        openErrorInput = { request -> cleanup.optionalInput { request.errorStream } },
        onConnectionReleased = { request -> cleanup.released(request) },
        onFailure = { stage, error ->
            if (stage == NativeFailureStage.MEDIA_DISCONNECT) cleanup.failed()
            observedFailure(stage, error)
        }, readCosts = readCosts, coalesceMediaReads = coalesceMediaReads, transportObserver = transportObserver,
        cache = liveCache)
        .also { owned -> cleanup.own(10) { owned.close() } }
        .also { owned ->
            liveCache?.let { cache ->
                cleanup.own(5) { cache.close() }
                // The cache records through this player's own bounded transport.
                cache.attach { uri ->
                    val source = owned.create(C.DATA_TYPE_MEDIA, recorder = true)
                    try {
                        source.openUri(uri)
                        val buffer = ByteArray(64 * 1024)
                        while (source.read(buffer, 0, buffer.size) != C.RESULT_END_OF_INPUT) Unit
                    } finally { source.close() }
                }
            }
        }
    private val liveRecorder = liveCache?.let(::NativeHlsLiveRecorder)
    // #895: whether this feed has played since its last seek.
    private var playedSinceSeek = true
    private var liveTargetOffsetMs: Long? = null
    val player: ExoPlayer
    private val quality = NativePlayerQuality(context).also { owned -> cleanup.own(40, ownerThread = true) {
        observeNativeFailure(NativeFailureStage.QUALITY_RELEASE, observedFailure) { owned.close() }
    } }

    init {
        // ExoPlayer itself logs cause chains containing signed URIs. Do this before
        // construction and leave it off for this process; no signed failure can leak
        // from a late loader callback after release. Our closed events remain visible.
        Log.setLogLevel(Log.LOG_LEVEL_OFF)
        try {
        player = quality.configure(ExoPlayer.Builder(context.applicationContext))
            // Equal minimum and maximum keep loading continuously. With a 5 s
            // minimum, a live feed held behind its window start stopped loading
            // until 5 s remained, then asked for a segment already removed (1002).
            .setLoadControl(nativeLoadControl())
            .build().also { owned ->
                cleanup.own(-10, ownerThread = true) {
                    observeNativeFailure(NativeFailureStage.BEFORE_PLAYER_RELEASE, observedFailure) {
                        owned.playWhenReady = false
                        owned.volume = 0f
                    }
                }
                cleanup.ownPlayer(owned, { released }, observedFailure)
                cleanup.stopPlayerAhead(owned)
            }
        quality.bind(player)
        player.setAudioAttributes(AudioAttributes.Builder().setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE).build(), handleAudioFocus)
        // The core's default mix for one feed, until the viewer applies its own.
        player.volume = viewerMixGains(viewerMixDefault(), false).a.toFloat()
        player.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(playbackState: Int) {
                if (released) return
                when (playbackState) {
                    Player.STATE_IDLE -> Unit
                    Player.STATE_BUFFERING -> onEvent(NativeMediaEvent.BUFFERING, 0)
                    Player.STATE_READY -> onEvent(NativeMediaEvent.READY, 0)
                    Player.STATE_ENDED -> onEvent(NativeMediaEvent.ENDED, 0)
                }
            }
            override fun onIsPlayingChanged(isPlaying: Boolean) {
                if (!released) onEvent(if (isPlaying) NativeMediaEvent.PLAYING else NativeMediaEvent.PAUSED, 0)
            }
            override fun onRenderedFirstFrame() {
                if (!released) onEvent(NativeMediaEvent.VIDEO_FRAME, 0)
            }
            override fun onPositionDiscontinuity(oldPosition: Player.PositionInfo,
                newPosition: Player.PositionInfo, reason: Int) {
                if (reason == Player.DISCONTINUITY_REASON_SEEK) playedSinceSeek = false
                timingSnapshot()?.let { onTimingDiscontinuity(it, reason) }
            }
            override fun onPlayerError(error: PlaybackException) = failed(error)
        })
        } catch (error: Throwable) {
            released = true
            budget.stop()
            try { cleanup.close() } catch (_: Throwable) { /* The owner retains the failed receipt. */ }
            throw error
        }
    }

    private val ticker = object : Runnable {
        override fun run() {
            if (released) return
            if (!budget.active || (!acceptedPlaylist.get() && System.nanoTime() / 1_000_000 >= acceptanceDeadlineMs)) {
                onEvent(NativeMediaEvent.LIMIT_REACHED, 0)
                cleanup.stopInternally(observedFailure, ::close)
            } else { reportBehindLive(); handler.postDelayed(this, 250) }
        }
    }

    // #618: the rewind buffer follows how far this feed is behind live,
    // including while it is paused.
    private fun reportBehindLive() {
        val cache = liveCache ?: return
        if (!player.isCurrentMediaItemDynamic) return
        nativeBehindLiveMs(player.currentLiveOffset.takeIf { it != C.TIME_UNSET },
            player.duration.takeIf { it != C.TIME_UNSET }, player.currentPosition)?.let(cache::setBehindLiveMs)
        // A playing feed whose loaded media all lies before its window start
        // needs history that is no longer listed: resume it from the oldest
        // listed point, as Play does, instead of failing behind live (#895:
        // or at its live default when it has not played since its last seek).
        if (player.isPlaying) playedSinceSeek = true
        val position = player.currentPosition
        val buffered = player.bufferedPosition
        val duration = player.duration
        val resume = nativeStaleLiveResume(position, buffered.takeIf { it != C.TIME_UNSET },
            duration.takeIf { it != C.TIME_UNSET }, player.playWhenReady, player.isPlayingAd, playedSinceSeek)
        when (resume) {
            null -> Unit
            is NativeStaleLiveResume.Oldest -> {
                logDiagnosticEvent(android.util.Log.DEBUG, DiagnosticTag.LIVE_REWIND, "OLDEST_RESUME", DiagnosticKey.STATE to "PLAYING",
                    DiagnosticKey.POSITION_MS to position, DiagnosticKey.BUFFERED_MS to buffered,
                    DiagnosticKey.DURATION_MS to duration, DiagnosticKey.TARGET_MS to resume.targetMs)
                player.seekTo(resume.targetMs)
            }
            NativeStaleLiveResume.LiveDefault -> {
                logDiagnosticEvent(android.util.Log.DEBUG, DiagnosticTag.LIVE_REWIND, "LIVE_DEFAULT_RESUME", DiagnosticKey.STATE to "PLAYING",
                    DiagnosticKey.POSITION_MS to position, DiagnosticKey.BUFFERED_MS to buffered, DiagnosticKey.DURATION_MS to duration)
                seekToLiveStart(timingSnapshot())
            }
        }
    }

    // liveTargetOffsetMs: for live HLS, how far behind the live edge to play,
    // reached with small (±3 %) speed adjustments instead of Media3's default.
    fun start(uri: URI, playWhenReady: Boolean = true, progressive: Boolean = false, liveTargetOffsetMs: Long? = null) {
        check(!released)
        budget.check()
        val source = if (progressive) ProgressiveMediaSource.Factory {
            // Stream long progressive resources without buffering the complete
            // response. HLS requests retain their smaller segment bound.
            requests.create(C.DATA_TYPE_MEDIA, 4L * 1024 * 1024 * 1024, allowIcyMetadata = true)
        }
            .setLoadErrorHandlingPolicy(DefaultLoadErrorHandlingPolicy(0))
            .createMediaSource(MediaItem.fromUri(uri.toString()))
        else HlsMediaSource.Factory(HlsDataSourceFactory { requests.create(it) })
            .setPlaylistParserFactory(UnencryptedPlaylistParserFactory())
            // #1279: the core's retry rule; a load it gives up on ends the feed now.
            .setLoadErrorHandlingPolicy(CoreMediaRetryPolicy { error, outcome -> handler.post { if (!released) failed(mediaRetryGaveUp(error), outcome) } })
            .createMediaSource(MediaItem.Builder().setUri(uri.toString())
                .setMimeType(MimeTypes.APPLICATION_M3U8)
                .apply { liveTargetOffsetMs?.let { target ->
                    require(target in TUNING.liveTargetOffsetMinMs..TUNING.liveTargetOffsetMaxMs)
                    this@BoundedNativePlayer.liveTargetOffsetMs = target
                    setLiveConfiguration(MediaItem.LiveConfiguration.Builder().setTargetOffsetMs(target)
                        .setMinPlaybackSpeed(TUNING.liveMinPlaybackSpeed.toFloat())
                        .setMaxPlaybackSpeed(TUNING.liveMaxPlaybackSpeed.toFloat()).build())
                } }
                .build())
        player.setMediaSource(source)
        // Progressive resources have no playlist callback. Their requests still
        // pass through the same origin, lifetime and byte-budget checks.
        if (progressive) acceptedPlaylist.set(true)
        player.prepare()
        player.playWhenReady = playWhenReady
        handler.post(ticker)
    }

    private fun timingActive(): Boolean {
        check(Looper.myLooper() == player.applicationLooper)
        return !released && budget.active
    }

    override fun timingSnapshot(): NativeTimingSnapshot? {
        if (!timingActive() || player.currentTimeline.isEmpty) return null
        val window = player.currentTimeline.getWindow(player.currentMediaItemIndex, Timeline.Window())
        fun known(value: Long): Long? = value.takeIf { it != C.TIME_UNSET && it >= 0 }
        // Both positions are relative to a sliding live window; retained
        // buffered footage can have a negative current and buffered endpoint.
        return NativeTimingSnapshot(player.currentPosition.takeIf { it != C.TIME_UNSET }, known(player.duration),
            player.bufferedPosition.takeIf { it != C.TIME_UNSET && it != C.TIME_END_OF_SOURCE },
            player.currentLiveOffset.takeIf { it != C.TIME_UNSET }, known(window.windowStartTimeMs),
            known(window.defaultPositionMs), player.isCurrentMediaItemLive, player.isCurrentMediaItemDynamic,
            player.isCurrentMediaItemSeekable && player.isCommandAvailable(Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM),
            player.isCommandAvailable(Player.COMMAND_SEEK_TO_DEFAULT_POSITION), player.isPlayingAd,
            player.isPlaying, player.playWhenReady, player.playbackState, player.playbackParameters.speed,
            window.liveConfiguration?.targetOffsetMs?.let(::known))
    }

    override fun diagnosticSnapshot(): NativePlaybackDiagnosticSnapshot? {
        if (released || !budget.active || Looper.myLooper() != player.applicationLooper)
            return diagnostics.snapshot(released)
        return diagnostics.capture(player, runCatching { timingSnapshot() }.getOrNull())
    }

    override fun timelineEvidence(): NativeTimelineEvidence? {
        if (released || !budget.active || Looper.myLooper() != player.applicationLooper) return null
        return nativePlayerTimelineEvidence(player)
    }

    fun shiftByMs(deltaMs: Long): NativeSeekPlan = applySeek(nativeRelativeSeekPlan(timingSnapshot(), deltaMs))
    override fun seekToMs(targetMs: Long): NativeSeekPlan = applySeek(nativeSeekPlan(timingSnapshot(), targetMs))
    private fun applySeek(plan: NativeSeekPlan): NativeSeekPlan {
        if (plan.outcome in setOf(NativeSeekOutcome.REQUESTED, NativeSeekOutcome.CLAMPED) && timingActive())
            player.seekTo(checkNotNull(plan.targetMs))
        return plan // Request acceptance is not observed post-buffering success.
    }

    override fun seekLiveDefault(): NativeSeekPlan {
        val snapshot = timingSnapshot()
        val plan = nativeLiveDefaultPlan(snapshot)
        if (plan.outcome in setOf(NativeSeekOutcome.REQUESTED, NativeSeekOutcome.CLAMPED) && timingActive())
            seekToLiveStart(snapshot)
        return plan
    }

    // #895: a configured live target is kept within the window even when
    // Media3's clock-based default would start the feed near its oldest point.
    private fun seekToLiveStart(snapshot: NativeTimingSnapshot?) {
        val start = nativeConfiguredLiveStartMs(snapshot?.durationMs, snapshot?.defaultPositionMs, liveTargetOffsetMs)
        if (start == null) { player.seekToDefaultPosition(); return }
        logDiagnosticEvent(android.util.Log.DEBUG, DiagnosticTag.LIVE_REWIND, "LIVE_START", DiagnosticKey.BY to "WINDOW",
            DiagnosticKey.DURATION_MS to snapshot?.durationMs, DiagnosticKey.DEFAULT_MS to snapshot?.defaultPositionMs,
            DiagnosticKey.START_MS to start)
        player.seekTo(start)
    }

    override fun setTimingPlaying(playing: Boolean): Boolean {
        if (!timingActive() || !player.isCommandAvailable(Player.COMMAND_PLAY_PAUSE)) return false
        player.playWhenReady = playing
        return true
    }

    override fun setVolume(volume: Float): Boolean {
        if (!volume.isFinite() || volume !in 0f..1f || !timingActive()) return false
        player.volume = volume
        return true
    }

    override fun qualitySnapshot(): NativeQualitySnapshot? = if (timingActive()) quality.snapshot(player) else null
    override fun setQualityPreferences(preferences: NativeQualityPreferences): Boolean =
        Looper.myLooper() == player.applicationLooper && timingActive() && quality.request(player, preferences)

    // A player error, or a load the core's retry rule gave up on (#1279)
    // after an attempt that failed this way.
    private fun failed(error: PlaybackException, gaveUp: MediaAttemptOutcome? = null) {
        diagnostics.recordPlayerError(error.errorCode)
        if (!released) reportNativeFailure(NativeFailureStage.PLAYER_ERROR, observedFailure, error)
        if (!released && gaveUp != null) onMediaGaveUp(gaveUp)
        // Never report error.message, cause, MediaItem or signed source.
        if (!released) { onEvent(NativeMediaEvent.PLAYER_FAILED, error.errorCode); cleanup.stopInternally(observedFailure, ::close) }
    }

    override fun close() {
        if (released) { if (!cleanup.pending) cleanup.close(); return }
        if (Looper.myLooper() == player.applicationLooper)
            diagnostics.capture(player, runCatching { timingSnapshot() }.getOrNull())
        released = true
        budget.stop()
        cleanup.seal()
        handler.removeCallbacks(ticker)
        cleanup.closePlayer(handler, observedFailure, onCleanupChanged)
        onEvent(NativeMediaEvent.STOPPED, 0)
    }

    private inner class UnencryptedPlaylistParserFactory : HlsPlaylistParserFactory {
        private val delegate = DefaultHlsPlaylistParserFactory()
        override fun createPlaylistParser(): ParsingLoadable.Parser<HlsPlaylist> = wrap(delegate.createPlaylistParser())
        override fun createPlaylistParser(multivariantPlaylist: HlsMultivariantPlaylist,
            previousMediaPlaylist: HlsMediaPlaylist?): ParsingLoadable.Parser<HlsPlaylist> =
            wrap(delegate.createPlaylistParser(multivariantPlaylist, previousMediaPlaylist))

        private fun wrap(parser: ParsingLoadable.Parser<HlsPlaylist>): ParsingLoadable.Parser<HlsPlaylist> =
            ParsingLoadable.Parser { uri, input ->
                try {
                    budget.check()
                    val bytes = input.readBytes() // Transport has a 512 KiB manifest bound.
                    val text = bytes.toString(Charsets.UTF_8)
                    when (hlsPlaylistAdmission(text)) {
                        HlsPlaylistAdmission.ACCEPTED -> Unit
                        HlsPlaylistAdmission.NOT_PLAYLIST -> {
                            requests.report(NativeMediaEvent.PLAYLIST_UNSUPPORTED)
                            throw IOException()
                        }
                        HlsPlaylistAdmission.ENCRYPTED -> {
                            requests.report(NativeMediaEvent.ENCRYPTION_UNSUPPORTED)
                            throw IOException()
                        }
                    }
                    // A provider adapter may normalize its own playlist tags;
                    // a live feed's recorder then keeps its retained segments.
                    val rewritten = playlistRewrite(text).let { normalized ->
                        liveRecorder?.rewrite(uri.toString(), normalized) ?: normalized
                    }
                    if (rewritten !== text && (rewritten.length > TUNING.playlistMaxChars || !unencryptedHls(rewritten))) {
                        requests.report(NativeMediaEvent.PLAYLIST_UNSUPPORTED)
                        throw IOException()
                    }
                    val playlist = parser.parse(uri, ByteArrayInputStream(
                        if (rewritten === text) bytes else rewritten.toByteArray(Charsets.UTF_8)))
                    budget.check()
                    if (!acceptedPlaylist.get() && System.nanoTime() / 1_000_000 >= acceptanceDeadlineMs) throw IOException()
                    acceptedPlaylist.set(true)
                    requests.report(NativeMediaEvent.PLAYLIST_PARSED)
                    playlist
                } catch (_: Exception) { throw IOException("Native playlist unsupported") }
            }
    }
}

@UnstableApi
@Composable
internal fun NativePlayerSurface(host: BoundedNativePlayer?, modifier: Modifier = Modifier, useController: Boolean = true) {
    AndroidView(modifier = modifier, factory = { context -> PlayerView(context).apply {
        this.useController = useController
        keepScreenOn = true
    } }, update = { it.player = host?.player }, onRelease = { it.player = null })
}
