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

// The approved CDN family and this episode's exact selected MPD. No signed
// query reconstruction, credential headers or browser cookies; the manifest
// owns segment resolution. The shared core holds the rule (#991); the
// embedded runtime binds the query to the provider's advertised manifest.
internal fun abemaReplaySelectedSourcePolicy(uri: URI, episodeId: String): AbemaReplayUriPolicy {
    val verdict = abemaMediaSourceVerdict(uri.toString(), AbemaMediaSource.Episode(episodeId), null)
    return when {
        verdict == AbemaMediaUrlVerdict.OWNER -> AbemaReplayUriPolicy.SOURCE_ROUTE
        verdict == AbemaMediaUrlVerdict.SIZE || verdict == AbemaMediaUrlVerdict.AUTHORITY -> AbemaReplayUriPolicy.AUTHORITY
        verdict == AbemaMediaUrlVerdict.USER_INFO -> AbemaReplayUriPolicy.USER_INFO
        verdict == AbemaMediaUrlVerdict.FRAGMENT -> AbemaReplayUriPolicy.FRAGMENT
        verdict == AbemaMediaUrlVerdict.PATH -> AbemaReplayUriPolicy.PATH
        verdict == AbemaMediaUrlVerdict.QUERY -> AbemaReplayUriPolicy.QUERY_SIZE
        verdict == AbemaMediaUrlVerdict.SOURCE -> AbemaReplayUriPolicy.SOURCE_ROUTE
        else -> AbemaReplayUriPolicy.ALLOWED
    }
}

internal class AbemaReplayNativeSource(override val uri: URI, override val kids: List<UUID>,
    val episodeId: String) : AbemaNativeDashSource {
    override fun toString() = "AbemaReplayNativeSource(redacted)"
}

@UnstableApi
internal fun resolveAbemaReplayNativeSource(uri: URI, requests: BoundedMediaRequests,
    episodeId: String): AbemaReplayNativeSource {
    if (abemaReplaySelectedSourcePolicy(uri, episodeId) != AbemaReplayUriPolicy.ALLOWED) throw IOException("Replay source refused")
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
