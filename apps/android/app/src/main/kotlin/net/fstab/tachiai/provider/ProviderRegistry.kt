package net.fstab.tachiai.provider

import net.fstab.tachiai.presentation.ProviderId
import net.fstab.tachiai.provider.abema.AbemaAdapter

object ProviderRegistry {
    private val adapters = listOf(AbemaAdapter).associateBy(ProviderAdapter::id)

    fun require(providerId: ProviderId): ProviderAdapter =
        requireNotNull(adapters[providerId]) { "No provider adapter for ${providerId.value}." }
}
