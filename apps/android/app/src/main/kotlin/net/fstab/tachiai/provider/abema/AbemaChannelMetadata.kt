package net.fstab.tachiai.provider.abema

import java.nio.charset.CharacterCodingException
import java.util.Collections
import net.fstab.tachiai.core.AbemaResponseException
import net.fstab.tachiai.core.abemaChannels
import net.fstab.tachiai.core.abemaResponseLimits
import net.fstab.tachiai.presentation.ProviderId
import net.fstab.tachiai.platform.network.ProviderTransportEvidence
import net.fstab.tachiai.platform.network.ProviderTransportFailureCarrier
import net.fstab.tachiai.provider.catalog.CatalogAvailability
import net.fstab.tachiai.provider.catalog.CatalogEntry
import net.fstab.tachiai.provider.catalog.CatalogIntent
import net.fstab.tachiai.provider.catalog.CatalogResource

internal val ABEMA_CHANNEL_RESPONSE_LIMIT = abemaResponseLimits().responseBytes
internal val ABEMA_CHANNEL_ENTRY_LIMIT = abemaResponseLimits().channels

internal enum class AbemaChannelFailure {
    INVALID_RESPONSE, RESPONSE_LIMIT, POLICY_REFUSED, COOKIE_HANDLER_REFUSED,
    CANCELLED, TIME_LIMIT_REACHED, NETWORK_FAILED, CLEANUP_FAILED,
}

// Only closed categories escape; never retain a response, URL or original cause.
internal class AbemaChannelException(val category: AbemaChannelFailure,
    override val transportFailure: ProviderTransportEvidence? = null) :
    Exception(category.name, null, false, false), ProviderTransportFailureCarrier

internal class AbemaChannelResponse(
    val status: Int,
    entries: List<CatalogEntry> = emptyList(),
    val retryAtEpochMs: Long? = null,
) {
    val entries: List<CatalogEntry> = Collections.unmodifiableList(ArrayList(entries))
    init {
        require(status in 100..599 && entries.size <= ABEMA_CHANNEL_ENTRY_LIMIT)
        require(status == 200 || entries.isEmpty())
        require(retryAtEpochMs == null || status == 429 && retryAtEpochMs >= 0)
    }
    override fun toString() = "AbemaChannelResponse(redacted)"
}

internal interface AbemaChannelTransport : AutoCloseable {
    fun fetch(): AbemaChannelResponse
    fun cancelActiveRequest() = Unit
}

// A channel listing is a public identity snapshot, never evidence of live state,
// region access or entitlement. The shared core reads the body; playback URLs
// and all other fields are discarded there, and a refusal carries nothing.
internal fun parseAbemaChannelResponse(body: String): List<CatalogEntry> {
    // A body with an unpaired surrogate cannot reach the core; it is malformed.
    val channels = try { abemaChannels(body) } catch (error: AbemaResponseException) {
        throw AbemaChannelException(error.channelFailure())
    } catch (_: CharacterCodingException) { throw AbemaChannelException(AbemaChannelFailure.INVALID_RESPONSE) }
    return Collections.unmodifiableList(channels.map {
        CatalogEntry(CatalogResource(ProviderId("abema"), "channel", it.id, CatalogIntent.CHANNEL),
            it.name, CatalogAvailability.UNKNOWN)
    })
}

private fun AbemaResponseException.channelFailure() = when (this) {
    is AbemaResponseException.ResponseLimit -> AbemaChannelFailure.RESPONSE_LIMIT
    is AbemaResponseException.InvalidResponse -> AbemaChannelFailure.INVALID_RESPONSE
}
