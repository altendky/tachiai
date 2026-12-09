package net.fstab.tachiai.presentation

internal data class ProviderDisplayNames(val primary: String, val provider: String? = null) {
    val inline get() = listOfNotNull(primary, provider).joinToString(" · ")
}

// The shared core's rule (#1381).
internal fun providerDisplayNames(name: String, provider: String): ProviderDisplayNames =
    net.fstab.tachiai.core.providerDisplayNames(name, provider).let { ProviderDisplayNames(it.primary, it.provider) }

internal fun providerDisplayNames(instance: ProviderInstance): ProviderDisplayNames =
    providerDisplayNames(instance.name, instance.service.title)
