package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.providerInlineName
import net.fstab.tachiai.model.providerDisplayNames as modelProviderDisplayNames

internal data class ProviderDisplayNames(val primary: String, val provider: String? = null) {
    val inline get() = providerInlineName(primary, provider)
}

// The model's rule (#991): a blank name shows the service title, a name
// containing the title shows alone, any other name shows with the title.
internal fun providerDisplayNames(name: String, service: PrototypeService): ProviderDisplayNames =
    modelProviderDisplayNames(name, service.model()).let { ProviderDisplayNames(it.primary, it.service) }

internal fun providerDisplayNames(instance: ProviderInstance): ProviderDisplayNames =
    providerDisplayNames(instance.name, instance.service)
