package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.pickerLegacyTwitchLive
import net.fstab.tachiai.platform.media.NativeQualityPreferences
import net.fstab.tachiai.provider.catalog.CatalogEntry

// Test fixtures only: the former built-in streams as configured items, with
// the core's identities. Product reads never seed them.

internal fun configuredLegacyId(instanceId: String, source: PrototypeSource): String =
    net.fstab.tachiai.core.configuredLegacyId(instanceId, source.name)

internal fun legacyConfiguredSources(instance: ProviderInstance, setups: Map<PrototypeSource, SourceSetup>,
    qualities: Map<PrototypeSource, NativeQualityPreferences>): List<ConfiguredSource> =
    PrototypeSource.entries.filter { it.service == instance.service }.map { source ->
        ConfiguredSource(configuredLegacyId(instance.id, source), instance.id,
            CatalogEntry(prototypeCatalogResource(source), checkNotNull(setups[source]).name),
            qualities[source] ?: NativeQualityPreferences())
    }

// A former built-in stream's short title, without its service.
internal val PrototypeSource.optionTitle: String get() = title.removePrefix("${service.title} · ")

// The core's rule for a saved built-in Twitch live entry, which a setup read drops.
internal fun legacyTwitchLiveSource(source: ConfiguredSource): Boolean =
    pickerLegacyTwitchLive(source.instanceId, source.id, source.entry.resource.coreKey())
