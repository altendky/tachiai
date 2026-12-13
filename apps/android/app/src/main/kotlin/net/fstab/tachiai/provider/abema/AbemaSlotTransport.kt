package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.core.AbemaIdentityKind
import net.fstab.tachiai.core.AbemaRequest
import net.fstab.tachiai.presentation.ProviderId
import net.fstab.tachiai.provider.catalog.*

internal class AbemaSlotRequest(val channelId: String, val slotId: String) {
    init { require(validId(channelId) && validId(slotId)) }
    val resource get() = CatalogResource(ProviderId("abema"), "slot", "$channelId/$slotId", CatalogIntent.BROADCAST)
    // The shared core's slot request (#1300).
    fun url() = abemaUrl(AbemaRequest.Slot(slotId))
    override fun toString() = "AbemaSlotRequest(redacted)"
    companion object {
        // A channel or slot ID: the shared core's channel identity rule.
        fun validId(id: String) = validAbemaIdentity(AbemaIdentityKind.CHANNEL, id)
        fun from(resource: CatalogResource): AbemaSlotRequest? {
            if (resource.providerId.value != "abema" || resource.kind != "slot" || resource.intent != CatalogIntent.BROADCAST) return null
            val parts = resource.identity.split('/')
            return if (parts.size == 2 && parts.all(::validId)) AbemaSlotRequest(parts[0], parts[1]) else null
        }
    }
}

internal interface AbemaSlotTransport : AutoCloseable {
    fun fetch(resource: CatalogResource): CatalogResult<CatalogEntry>
    fun cancelActiveRequest()
}
