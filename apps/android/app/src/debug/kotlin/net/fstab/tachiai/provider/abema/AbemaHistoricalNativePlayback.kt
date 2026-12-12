package net.fstab.tachiai.provider.abema

import androidx.media3.common.util.UnstableApi
import java.io.IOException
import java.net.URI
import net.fstab.tachiai.core.AbemaMediaSource
import net.fstab.tachiai.core.AbemaMediaUrlVerdict
import net.fstab.tachiai.core.AbemaPlaybackFormat
import net.fstab.tachiai.core.abemaMediaSourceVerdict
import net.fstab.tachiai.core.abemaNewsPlaybackUrls
import net.fstab.tachiai.platform.media.BoundedMediaRequests
import net.fstab.tachiai.platform.net.AccessProbeEndpoint
import net.fstab.tachiai.platform.net.AccessProbeHttp

// The historical fixed News and replay samples, kept for the debug-only
// page-backed and opaque-broker experiments. The product's cached session
// uses the configured resource and the shared core's rules instead.

internal const val HISTORICAL_ABEMA_REPLAY_EPISODE = "394-72_s10_p8529"
private const val HISTORICAL_ABEMA_REPLAY_HOST = "ds-vod-abematv.akamaized.net"
private const val HISTORICAL_ABEMA_NEWS_HOST = "linear-abematv.akamaized.net"
private const val HISTORICAL_ABEMA_NEWS_CHANNEL = "abema-news"

internal enum class AbemaNewsMediaUriPolicy { ALLOWED, AUTHORITY, USER_INFO, FRAGMENT, QUERY, CHANNEL_ROOT, PATH, UNDECLARED }

// Closed diagnostic reason only: no host/path/query values leave this adapter.
internal fun abemaNewsCdnUriPolicy(uri: URI): AbemaNewsMediaUriPolicy = when {
    uri.scheme != "https" || uri.host != HISTORICAL_ABEMA_NEWS_HOST ||
        // No port at all, as the shared core's media rule (#991): not even :443.
        uri.port != -1 || uri.rawAuthority?.endsWith(":") != false -> AbemaNewsMediaUriPolicy.AUTHORITY
    uri.rawUserInfo != null -> AbemaNewsMediaUriPolicy.USER_INFO
    uri.rawFragment != null -> AbemaNewsMediaUriPolicy.FRAGMENT
    uri.rawQuery != null -> AbemaNewsMediaUriPolicy.QUERY
    uri.rawPath == null || !Regex("[A-Za-z0-9_./~$-]+").matches(uri.rawPath) ||
        uri.rawPath.split('/').any { it == "." || it == ".." } ||
        uri.normalize().rawPath != uri.rawPath -> AbemaNewsMediaUriPolicy.PATH
    else -> AbemaNewsMediaUriPolicy.ALLOWED
}

// Preserve the original guessed-root predicate for the metadata URI and its
// comparison fixtures. Native media instead needs exact MPD-declared files.
internal fun abemaNewsMediaUriPolicy(uri: URI): AbemaNewsMediaUriPolicy {
    val common = abemaNewsCdnUriPolicy(uri)
    return if (common in listOf(AbemaNewsMediaUriPolicy.ALLOWED, AbemaNewsMediaUriPolicy.PATH) &&
        uri.rawPath?.startsWith("/channel/$HISTORICAL_ABEMA_NEWS_CHANNEL/") != true) AbemaNewsMediaUriPolicy.CHANNEL_ROOT else common
}

internal fun allowedAbemaNewsMediaUri(uri: URI): Boolean =
    abemaNewsMediaUriPolicy(uri) == AbemaNewsMediaUriPolicy.ALLOWED

// Exactly one News channel, whose advertised MPD passes the media policy.
// The shared core reads the channel list (#991).
internal fun parseAbemaNewsNativeUri(body: String): URI? = try {
    val candidate = URI(checkNotNull(abemaNewsPlaybackUrls(body, AbemaPlaybackFormat.DASH).single()))
    candidate.takeIf { allowedAbemaNewsMediaUri(it) && it.path.endsWith(".mpd") }
} catch (_: Exception) { null }

// Separate from the older metadata/request-only probes; no URL synthesis or
// guest authorization. Media3 later requests this exact advertised MPD.
internal fun resolveAbemaNewsNativeSource(http: AccessProbeHttp): AbemaNewsNativeSource {
    val uri = http.exchange(AccessProbeEndpoint.ABEMA_CHANNELS, URI("https://api.abema.io/v1/channels")) { status, body ->
        if (status == 200) parseAbemaNewsNativeUri(body) else null
    } ?: throw IOException("News metadata unavailable")
    val initialization = http.exchange(AccessProbeEndpoint.ABEMA_DASH, uri) { status, body ->
        if (status == 200) parseAbemaRequestInitialization(body) else null
    } ?: throw IOException("News initialization unavailable")
    return AbemaNewsNativeSource(uri, initialization.kids)
}

// The fixed replay sample stays on its exact historical CDN host, then
// applies the same per-episode rule as the configured path.
internal fun historicalAbemaReplaySourcePolicy(uri: URI): AbemaReplayUriPolicy =
    if (abemaMediaSourceVerdict(uri.toString(), AbemaMediaSource.Episode(HISTORICAL_ABEMA_REPLAY_EPISODE), null) !=
        AbemaMediaUrlVerdict.OWNER && uri.host != HISTORICAL_ABEMA_REPLAY_HOST) AbemaReplayUriPolicy.AUTHORITY
    else abemaReplaySelectedSourcePolicy(uri, HISTORICAL_ABEMA_REPLAY_EPISODE)

@UnstableApi
internal fun resolveHistoricalAbemaReplayNativeSource(uri: URI, requests: BoundedMediaRequests): AbemaReplayNativeSource {
    if (historicalAbemaReplaySourcePolicy(uri) != AbemaReplayUriPolicy.ALLOWED) throw IOException("Replay source refused")
    return resolveAbemaReplayNativeSource(uri, requests, HISTORICAL_ABEMA_REPLAY_EPISODE)
}

// Audio-isolation control, not a DRM/player replacement or ad suppression.
internal fun abemaNewsMuteOriginalVideoScript(): String = """
    (() => {
      if (window !== window.top || location.href !== 'https://abema.tv/now-on-air/abema-news') return;
      const media = Array.from(document.querySelectorAll('video'))
        .find(candidate => candidate.offsetWidth > 0 && candidate.offsetHeight > 0);
      if (media) media.muted = true;
    })()
""".trimIndent()

internal fun abemaNewsPauseOriginalVideoScript(): String = """
    (() => {
      if (window !== window.top || location.href !== 'https://abema.tv/now-on-air/abema-news') return;
      const media = Array.from(document.querySelectorAll('video'))
        .find(candidate => candidate.offsetWidth > 0 && candidate.offsetHeight > 0);
      if (!media) return false;
      media.muted = true;
      media.pause();
      return media.paused && media.muted;
    })()
""".trimIndent()

internal fun abemaReplayMuteOriginalVideoScript(): String = """
    (() => {
      if (window !== window.top || location.href !== 'https://abema.tv/video/episode/394-72_s10_p8529') return;
      const media = Array.from(document.querySelectorAll('video'))
        .find(candidate => candidate.offsetWidth > 0 && candidate.offsetHeight > 0);
      if (media) media.muted = true;
    })()
""".trimIndent()

// Closed timing readback only; never returns provider metadata or source URLs.
internal fun abemaReplayOriginalTimingScript(pause: Boolean): String = """
    (() => {
      if (window !== window.top || location.href !== 'https://abema.tv/video/episode/394-72_s10_p8529') return null;
      const media = Array.from(document.querySelectorAll('video'))
        .find(candidate => candidate.offsetWidth > 0 && candidate.offsetHeight > 0);
      if (!media) return null;
      if (__PAUSE__) media.pause();
      const position = Math.round(media.currentTime * 1000);
      return JSON.stringify({paused: media.paused, muted: media.muted,
        positionMs: Number.isFinite(position) && position >= 0 && position <= 86400000 ? position : null});
    })()
""".trimIndent().replace("__PAUSE__", pause.toString())
