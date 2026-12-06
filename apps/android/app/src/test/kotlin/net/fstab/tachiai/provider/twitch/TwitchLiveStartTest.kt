package net.fstab.tachiai.provider.twitch

import android.net.PlainTestUri
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.Timeline
import androidx.media3.exoplayer.hls.HlsDataSourceFactory
import androidx.media3.exoplayer.hls.HlsManifest
import androidx.media3.exoplayer.hls.HlsMediaSource
import androidx.media3.exoplayer.hls.playlist.HlsMediaPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsPlaylistParser
import androidx.media3.exoplayer.source.SinglePeriodTimeline
import java.io.ByteArrayInputStream
import java.net.URI
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.concurrent.AbstractExecutorService
import java.util.concurrent.TimeUnit
import net.fstab.tachiai.platform.media.NativeHlsLiveRecorder
import net.fstab.tachiai.platform.media.NativeLiveSegmentCache
import net.fstab.tachiai.platform.media.nativeConfiguredLiveStartMs
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

// #895: where a live Twitch feed starts. Owned Twitch-shaped playlists go
// through the app's own rewrites (low-latency prefetch hints, then the rewind
// recorder) and Media3's own HLS parser and live timeline, exactly as the
// player builds its window, to show the default position Media3 computes for
// the configured 6 s target and the start the player then uses.
class TwitchLiveStartTest {
    private class InlineExecutor : AbstractExecutorService() {
        var shutdown = false
        override fun execute(command: Runnable) = command.run()
        override fun shutdown() { shutdown = true }
        override fun shutdownNow(): List<Runnable> { shutdown = true; return emptyList() }
        override fun isShutdown() = shutdown
        override fun isTerminated() = shutdown
        override fun awaitTermination(timeout: Long, unit: TimeUnit) = true
    }

    private val playlistUri = "https://edge.example/v1/index-live.m3u8"

    // Twitch's date form, always with three fraction digits. Instant.toString
    // leaves the fraction out at a whole second, and Media3 then reads the
    // missing fraction through TextUtils.isEmpty, which these JVM tests stub
    // to answer false: the parse fails with a NumberFormatException.
    private val programDateTime = DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC)

    // A low-latency Twitch media playlist: 2 s segments [first, last] and two
    // trailing prefetch hints. Its dates are written so the newest listed
    // media (the hints included) ends datesAheadMs ahead of the device clock.
    private fun provider(first: Long, last: Long, datesAheadMs: Long): String = buildString {
        val listedEndMs = System.currentTimeMillis() + datesAheadMs
        val firstStartMs = listedEndMs - (last - first + 1 + 2) * 2_000
        append("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:$first\n")
        append("#EXT-X-TWITCH-ELAPSED-SECS:${first * 2}.000\n")
        for (index in first..last) {
            append("#EXT-X-PROGRAM-DATE-TIME:${programDateTime.format(Instant.ofEpochMilli(firstStartMs + (index - first) * 2_000))}\n")
            append("#EXTINF:2.000,live\nhttps://edge.example/v1/seg-$index.ts\n")
        }
        for (hint in 1..2) append("#EXT-X-TWITCH-PREFETCH:https://edge.example/v1/seg-${last + hint}.ts\n")
    }

    private fun parse(text: String): HlsMediaPlaylist =
        HlsPlaylistParser().parse(PlainTestUri(playlistUri), ByteArrayInputStream(text.toByteArray())) as HlsMediaPlaylist

    // Media3's live window for this playlist, with the item's configured target
    // as BoundedNativePlayer sets it. HlsMediaSource builds it privately when a
    // primary playlist refreshes; preparing the source needs a Looper.
    private fun window(playlist: HlsMediaPlaylist): Timeline.Window {
        val item = MediaItem.Builder().setUri(PlainTestUri(playlistUri)).setMimeType(MimeTypes.APPLICATION_M3U8)
            .setLiveConfiguration(MediaItem.LiveConfiguration.Builder().setTargetOffsetMs(TWITCH_LIVE_TARGET_OFFSET_MS)
                .setMinPlaybackSpeed(0.97f).setMaxPlaybackSpeed(1.03f).build())
            .build()
        val source = HlsMediaSource.Factory(HlsDataSourceFactory { throw UnsupportedOperationException() })
            .createMediaSource(item)
        val live = HlsMediaSource::class.java.getDeclaredMethod("createTimelineForLive", HlsMediaPlaylist::class.java,
            Long::class.javaPrimitiveType, Long::class.javaPrimitiveType, HlsManifest::class.java)
        live.isAccessible = true
        val startMs = playlist.startTimeUs / 1_000
        val timeline = live.invoke(source, playlist, startMs, startMs, null) as SinglePeriodTimeline
        return timeline.getWindow(0, Timeline.Window())
    }

    private class Start(val durationMs: Long, val defaultMs: Long, val startMs: Long)

    private fun start(playlist: HlsMediaPlaylist): Start {
        val window = window(playlist)
        // What BoundedNativePlayer.seekLiveDefault does with that window.
        val corrected = nativeConfiguredLiveStartMs(window.durationMs, window.defaultPositionMs, TWITCH_LIVE_TARGET_OFFSET_MS)
        return Start(window.durationMs, window.defaultPositionMs, corrected ?: window.defaultPositionMs)
    }

    @Test fun `the rewrites add no start, hold-back or part tags and keep Twitch's dated window`() {
        val cache = NativeLiveSegmentCache(executor = InlineExecutor())
        val recorder = NativeHlsLiveRecorder(cache, log = {})
        val playlist = parse(recorder.rewrite(playlistUri, twitchLowLatencyPlaylist(provider(100, 113, 1_000))))
        assertEquals(C.TIME_UNSET, playlist.startOffsetUs)
        assertEquals(C.TIME_UNSET, playlist.serverControl.holdBackUs)
        assertEquals(C.TIME_UNSET, playlist.serverControl.partHoldBackUs)
        assertTrue(playlist.trailingParts.isEmpty() && playlist.segments.all { it.parts.isEmpty() })
        assertTrue(playlist.hasProgramDateTime)
        // 14 segments and both prefetch hints: a 32 s window.
        assertEquals(16, playlist.segments.size)
        assertEquals(32_000_000L, playlist.durationUs)
        assertEquals(TWITCH_LIVE_TARGET_OFFSET_MS, window(playlist).liveConfiguration?.targetOffsetMs)
    }

    @Test fun `with dates matching the device clock the feed starts about 6 s behind live, first refresh and later`() {
        val recorder = NativeHlsLiveRecorder(NativeLiveSegmentCache(executor = InlineExecutor()), log = {})
        // The listed end (the prefetch hints) runs 1 s ahead of the clock.
        val first = start(parse(recorder.rewrite(playlistUri, twitchLowLatencyPlaylist(provider(100, 113, 1_000)))))
        assertEquals(32_000L, first.durationMs)
        // Media3: 6 s behind the clock, back to a segment start.
        assertEquals(24_000L, first.defaultMs)
        assertEquals(first.defaultMs, first.startMs)
        // A refresh three segments (6 s) later, with the three the provider
        // dropped still cached and listed by the recorder: a longer window,
        // the same distance behind its end. The earlier playlist was fetched
        // 6 s before now, so its dates end 5 s behind the clock.
        val heldCache = NativeLiveSegmentCache(executor = InlineExecutor())
        val held = NativeHlsLiveRecorder(heldCache, log = {})
        held.rewrite(playlistUri, twitchLowLatencyPlaylist(provider(100, 113, -5_000)))
        (100L..102).forEach { heldCache.put(URI("https://edge.example/v1/seg-$it.ts"), byteArrayOf(1)) }
        val later = start(parse(held.rewrite(playlistUri, twitchLowLatencyPlaylist(provider(103, 116, 1_000)))))
        assertEquals(38_000L, later.durationMs)
        assertEquals(later.durationMs - 8_000, later.defaultMs)
        assertEquals(later.defaultMs, later.startMs)
    }

    @Test fun `dates ahead of the device clock no longer start the feed at its oldest point`() {
        val cache = NativeLiveSegmentCache(executor = InlineExecutor())
        val recorder = NativeHlsLiveRecorder(cache, log = {})
        // The issue's SHIELD start: the window end runs ~25 s ahead of the clock,
        // so Media3's clock-based default falls to the start of the window.
        val skewed = start(parse(recorder.rewrite(playlistUri, twitchLowLatencyPlaylist(provider(100, 113, 25_000)))))
        assertEquals(32_000L, skewed.durationMs)
        assertEquals(0L, skewed.defaultMs)
        // The player instead starts the configured 6 s behind the window's end.
        assertEquals(26_000L, skewed.startMs)
    }

    @Test fun `a default near the configured target is left to Media3`() {
        assertNull(nativeConfiguredLiveStartMs(32_000, 26_000, 6_000))
        assertNull(nativeConfiguredLiveStartMs(32_000, 22_000, 6_000))
        assertNull(nativeConfiguredLiveStartMs(32_000, 20_000, 6_000))
        assertEquals(26_000L, nativeConfiguredLiveStartMs(32_000, 19_999, 6_000))
        assertEquals(26_000L, nativeConfiguredLiveStartMs(32_000, 0, 6_000))
        // No configured target, unknown window, or a window shorter than the target.
        assertNull(nativeConfiguredLiveStartMs(32_000, 0, null))
        assertNull(nativeConfiguredLiveStartMs(null, 0, 6_000))
        assertNull(nativeConfiguredLiveStartMs(32_000, null, 6_000))
        assertNull(nativeConfiguredLiveStartMs(4_000, 0, 6_000))
    }
}
