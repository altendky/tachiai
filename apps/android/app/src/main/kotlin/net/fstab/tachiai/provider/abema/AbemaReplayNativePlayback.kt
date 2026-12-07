package net.fstab.tachiai.provider.abema

import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.URI
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.util.UUID
import net.fstab.tachiai.core.AbemaMediaSource
import net.fstab.tachiai.core.AbemaMediaUrlVerdict
import net.fstab.tachiai.core.abemaMediaSourceVerdict
import net.fstab.tachiai.platform.media.BoundedMediaRequests
import net.fstab.tachiai.platform.media.DASH_MANIFEST

internal enum class AbemaReplayUriPolicy { ALLOWED, AUTHORITY, USER_INFO, FRAGMENT, PATH, QUERY_SIZE, SOURCE_ROUTE }
internal enum class AbemaReplayCdnScope { HISTORICAL_EXACT, APPROVED_PROTOTYPE }

// Historical exact CDN by default; the cached prototype opts into its approved
// CDN family. Exact selected MPD. No signed query reconstruction,
// credential headers or browser cookies; the manifest owns segment resolution.
// The shared core holds the rule (#991); the embedded runtime binds the query
// to the provider's advertised manifest.
internal fun abemaReplaySelectedSourcePolicy(uri: URI, scope: AbemaReplayCdnScope = AbemaReplayCdnScope.HISTORICAL_EXACT,
    episodeId: String = "394-72_s10_p8529"): AbemaReplayUriPolicy {
    val verdict = abemaMediaSourceVerdict(uri.toString(), AbemaMediaSource.Episode(episodeId), null)
    return when {
        verdict == AbemaMediaUrlVerdict.OWNER -> AbemaReplayUriPolicy.SOURCE_ROUTE
        verdict == AbemaMediaUrlVerdict.SIZE || verdict == AbemaMediaUrlVerdict.AUTHORITY ||
            scope == AbemaReplayCdnScope.HISTORICAL_EXACT && uri.host != "ds-vod-abematv.akamaized.net" -> AbemaReplayUriPolicy.AUTHORITY
        verdict == AbemaMediaUrlVerdict.USER_INFO -> AbemaReplayUriPolicy.USER_INFO
        verdict == AbemaMediaUrlVerdict.FRAGMENT -> AbemaReplayUriPolicy.FRAGMENT
        verdict == AbemaMediaUrlVerdict.PATH -> AbemaReplayUriPolicy.PATH
        verdict == AbemaMediaUrlVerdict.QUERY -> AbemaReplayUriPolicy.QUERY_SIZE
        verdict == AbemaMediaUrlVerdict.SOURCE -> AbemaReplayUriPolicy.SOURCE_ROUTE
        else -> AbemaReplayUriPolicy.ALLOWED
    }
}

internal class AbemaReplayNativeSource(override val uri: URI, override val kids: List<UUID>,
    val episodeId: String = "394-72_s10_p8529") : AbemaNativeDashSource {
    override fun toString() = "AbemaReplayNativeSource(redacted)"
}

@UnstableApi
internal fun resolveAbemaReplayNativeSource(uri: URI, requests: BoundedMediaRequests,
    scope: AbemaReplayCdnScope = AbemaReplayCdnScope.HISTORICAL_EXACT,
    episodeId: String = "394-72_s10_p8529"): AbemaReplayNativeSource {
    if (abemaReplaySelectedSourcePolicy(uri, scope, episodeId) != AbemaReplayUriPolicy.ALLOWED) throw IOException("Replay source refused")
    val source = requests.create(C.DATA_TYPE_MANIFEST)
    try {
        source.openUri(uri)
        val bytes = ByteArrayOutputStream()
        val buffer = ByteArray(4096)
        while (true) {
            val count = source.read(buffer, 0, buffer.size)
            if (count < 0) break
            if (bytes.size() + count > DASH_MANIFEST.bytes) throw IOException("Replay manifest refused")
            bytes.write(buffer, 0, count)
        }
        val raw = bytes.toByteArray()
        val text = try { Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(raw)).toString() }
        finally { raw.fill(0) }
        val initialization = parseAbemaRequestInitialization(text)
            ?: throw IOException("Replay initialization refused")
        return AbemaReplayNativeSource(uri, initialization.kids, episodeId)
    } catch (_: Exception) { throw IOException("Replay source unavailable") }
    finally { source.close() }
}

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
