package net.fstab.tachiai.provider.abema

import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.URI
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.util.Collections
import java.util.UUID
import java.util.concurrent.ConcurrentLinkedQueue
import net.fstab.tachiai.core.AbemaMediaSource
import net.fstab.tachiai.core.AbemaMediaUrlVerdict
import net.fstab.tachiai.core.abemaMediaSourceVerdict
import net.fstab.tachiai.platform.media.BoundedMediaRequests
import net.fstab.tachiai.platform.media.DASH_MANIFEST

internal enum class AbemaSlotUriPolicy { ALLOWED, SIZE, AUTHORITY, USER_INFO, FRAGMENT, PATH, QUERY, SLOT_OWNER, SLOT_SOURCE }

internal fun validAbemaSlotSourceOwner(channelId: String, slotId: String) =
    validAbemaChannelIdentity(channelId) && Regex("[A-Za-z0-9][A-Za-z0-9_-]{0,63}").matches(slotId)

// The selected catch-up manifest on the approved CDN family, with the legacy
// selector's closed query. The owning JS binds t to its fresh media-token
// response; native syntax checks never claim freshness or provider
// entitlement. The shared core holds the rule (#991); declared files use
// allowsAbemaDeclaredMedia.
internal fun abemaSlotSelectedSourcePolicy(uri: URI, channelId: String, slotId: String): AbemaSlotUriPolicy =
    when (abemaMediaSourceVerdict(uri.toString(), AbemaMediaSource.Slot(channelId, slotId), null)) {
        AbemaMediaUrlVerdict.ALLOWED -> AbemaSlotUriPolicy.ALLOWED
        AbemaMediaUrlVerdict.SIZE -> AbemaSlotUriPolicy.SIZE
        AbemaMediaUrlVerdict.AUTHORITY -> AbemaSlotUriPolicy.AUTHORITY
        AbemaMediaUrlVerdict.USER_INFO -> AbemaSlotUriPolicy.USER_INFO
        AbemaMediaUrlVerdict.FRAGMENT -> AbemaSlotUriPolicy.FRAGMENT
        AbemaMediaUrlVerdict.PATH -> AbemaSlotUriPolicy.PATH
        AbemaMediaUrlVerdict.QUERY -> AbemaSlotUriPolicy.QUERY
        AbemaMediaUrlVerdict.OWNER -> AbemaSlotUriPolicy.SLOT_OWNER
        AbemaMediaUrlVerdict.SOURCE -> AbemaSlotUriPolicy.SLOT_SOURCE
    }

internal fun allowsAbemaSlotSource(uri: URI, channelId: String, slotId: String) =
    abemaSlotSelectedSourcePolicy(uri, channelId, slotId) == AbemaSlotUriPolicy.ALLOWED

// Protected standard initialization only. No provider keys or opaque PSSH are
// decoded here; no Widevine source, clear initialization or fallback is added.
internal class AbemaSlotNativeSource(override val uri: URI, kids: List<UUID>, val channelId: String, val slotId: String) : AbemaNativeDashSource {
    override val kids: List<UUID> = Collections.unmodifiableList(ArrayList(kids))
    init {
        require(allowsAbemaSlotSource(uri, channelId, slotId))
        require(kids.size in 1..16 && kids.toSet().size == kids.size && UUID(0, 0) !in kids)
    }
    override fun toString() = "AbemaSlotNativeSource(redacted)"
}

// Failed Source.close retains its actual stream/request owner until process
// disposal. The existing requests/session cleanup admission remains authoritative.
private val retainedSlotManifestSources = ConcurrentLinkedQueue<Any>()

internal enum class AbemaSlotSourcePhase { OPEN, READ, BYTE_LIMIT, UTF8, INITIALIZATION, READY, CLEANUP }
// Structural observation only: no manifest, source URI, IDs or error objects.
internal data class AbemaSlotSourceDiagnostic(val phase: AbemaSlotSourcePhase, val bytes: Int,
    val initialization: AbemaInitializationDiagnostic? = null) {
    fun closedSummary() = "phase=${phase.name} bytes=$bytes " +
        (initialization?.closedSummary() ?: "initialization=UNOBSERVED")
}

@UnstableApi
internal fun resolveAbemaSlotNativeSource(uri: URI, requests: BoundedMediaRequests, channelId: String, slotId: String,
    onSourceDiagnostic: ((AbemaSlotSourceDiagnostic) -> Unit)? = null): AbemaSlotNativeSource {
    if (!allowsAbemaSlotSource(uri, channelId, slotId)) throw IOException("Slot source refused")
    val source = requests.create(C.DATA_TYPE_MANIFEST)
    val buffer = ByteArray(4096)
    var phase = AbemaSlotSourcePhase.OPEN
    var bytes = 0
    var initializationDiagnostic: AbemaInitializationDiagnostic? = null
    // The transport refuses a manifest over the same core limit (#1276),
    // declared or streamed; that is this read's byte limit too.
    fun <T> bounded(read: () -> T): T = try { read() } catch (error: Exception) {
        if (source.responseLimitReached) { phase = AbemaSlotSourcePhase.BYTE_LIMIT; bytes = DASH_MANIFEST.bytes + 1 }
        throw error
    }
    try {
        bounded { source.openUri(uri) }
        phase = AbemaSlotSourcePhase.READ
        val body = ByteArrayOutputStream()
        while (true) {
            val count = bounded { source.read(buffer, 0, buffer.size) }
            if (count < 0) break
            bytes = (body.size() + count).coerceAtMost(DASH_MANIFEST.bytes + 1)
            if (body.size() + count > DASH_MANIFEST.bytes) {
                phase = AbemaSlotSourcePhase.BYTE_LIMIT
                throw IOException("Slot manifest refused")
            }
            body.write(buffer, 0, count)
        }
        val raw = body.toByteArray()
        phase = AbemaSlotSourcePhase.UTF8
        val text = try { Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(raw)).toString() }
        finally { raw.fill(0) }
        phase = AbemaSlotSourcePhase.INITIALIZATION
        val initialization = parseAbemaRequestInitialization(text, onSourceDiagnostic?.let {
            { value -> initializationDiagnostic = value }
        }) ?: throw IOException("Slot initialization refused")
        val result = AbemaSlotNativeSource(uri, initialization.kids, channelId, slotId)
        phase = AbemaSlotSourcePhase.READY
        return result
    } catch (_: Exception) { throw IOException("Slot source unavailable") }
    finally {
        buffer.fill(0)
        try { source.close() } catch (_: Throwable) {
            phase = AbemaSlotSourcePhase.CLEANUP
            retainedSlotManifestSources.add(source)
            throw IOException("Slot manifest cleanup unconfirmed")
        } finally {
            // Exactly one immutable snapshot follows the original close attempt.
            // Observer failures cannot change source acceptance or refusal.
            try { onSourceDiagnostic?.invoke(AbemaSlotSourceDiagnostic(phase, bytes, initializationDiagnostic)) }
            catch (_: Throwable) { }
        }
    }
}
