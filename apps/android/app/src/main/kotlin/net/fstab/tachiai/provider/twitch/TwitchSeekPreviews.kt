package net.fstab.tachiai.provider.twitch

import java.io.IOException
import java.net.URI
import java.net.URL
import javax.net.ssl.HttpsURLConnection
import net.fstab.tachiai.core.twitchGqlUrl
import net.fstab.tachiai.core.twitchSeekPreviewLimits
import net.fstab.tachiai.core.twitchSeekPreviewsRequest
import net.fstab.tachiai.core.twitchSeekPreviewsUrl
import net.fstab.tachiai.core.twitchStoryboard
import net.fstab.tachiai.core.twitchStoryboardSpriteAllowed
import net.fstab.tachiai.platform.net.AccessProbeEndpoint
import net.fstab.tachiai.platform.net.AccessProbeHttp
import net.fstab.tachiai.platform.net.boundedHttpsGet
import net.fstab.tachiai.presentation.ScrubPreviewSource
import net.fstab.tachiai.presentation.ScrubSpriteSheets
import net.fstab.tachiai.presentation.sheets

// Twitch VOD seek previews (#673). GQL `video(id) { seekPreviewsURL }` names a
// storyboard JSON beside the VOD's storage on a CloudFront distribution. It
// lists sprite sheets per quality: `count` tiles of `width`×`height`, `cols`
// × `rows` per sheet, one tile per `interval` seconds, and sheet file names in
// the same directory. Verified on midnightsumo VODs on 2026-11-24 (anonymous
// GQL; no tokens in either URL).

// The request, the storyboard address check, the storyboard's sheets and the
// sprite allowlist are the shared core's (#991).
internal fun twitchSeekPreviewsBody(videoId: String): ByteArray {
    require(validTwitchPlaybackResource(TwitchAccessCase.REPLAY, videoId))
    return requireNotNull(twitchSeekPreviewsRequest(videoId)).toByteArray(Charsets.UTF_8)
}

// The storyboard address for exactly this video, or null.
internal fun parseTwitchSeekPreviewsUrl(status: Int, body: String, videoId: String): URI? = runCatching {
    twitchSeekPreviewsUrl(status, body, videoId)?.let(::URI)
}.getOrNull()

// Prefers the larger "high" sheets. Sheet names must be this video's files in
// the storyboard's directory; anything unexpected means no previews.
internal fun parseTwitchStoryboard(info: URI, body: String, videoId: String): ScrubSpriteSheets? = runCatching {
    twitchStoryboard(info.toString(), body, videoId)?.let { storyboard ->
        storyboard.geometry.sheets { sheet -> storyboard.sheetUrls.getOrNull(sheet) }
    }
}.getOrNull()

internal fun allowedTwitchStoryboardSprite(info: URI, videoId: String, url: String): Boolean =
    runCatching { twitchStoryboardSpriteAllowed(info.toString(), videoId, url) }.getOrDefault(false)

// An anonymous metadata request (no account token) and the storyboard and
// sheet GETs all use the feed's route. Sub-only VODs may have no previews.
internal fun twitchScrubPreviewSource(videoId: String, open: (URL) -> HttpsURLConnection): ScrubPreviewSource? {
    if (!validTwitchPlaybackResource(TwitchAccessCase.REPLAY, videoId)) return null
    var info: URI? = null
    return ScrubPreviewSource("twitch:$videoId", resolve = {
        val located = AccessProbeHttp(open = open).use { http ->
            http.exchange(AccessProbeEndpoint.TWITCH_ACCESS, URI(twitchGqlUrl()), twitchSeekPreviewsBody(videoId),
                clientId = SMART_TV_TWITCH_CLIENT_ID) { status, body -> parseTwitchSeekPreviewsUrl(status, body, videoId) }
        }
        located?.let { uri ->
            val body = boundedHttpsGet(open, uri, twitchSeekPreviewLimits().storyboardBytes, "application/json") ?: throw IOException("Storyboard unavailable")
            parseTwitchStoryboard(uri, body.toString(Charsets.UTF_8), videoId)?.also { info = uri }
        }
    }) { url ->
        require(info?.let { allowedTwitchStoryboardSprite(it, videoId, url) } == true)
        boundedHttpsGet(open, URI(url), twitchSeekPreviewLimits().sheetBytes, "image/*")
    }
}
