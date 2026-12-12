package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.PickerLegacyChoice
import net.fstab.tachiai.core.pickerLegacyChoiceEncode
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

// The former built-in stream a configured item names, if any.
internal fun legacyPrototypeSource(source: ConfiguredSource): PrototypeSource? = PrototypeSource.entries.singleOrNull {
    source.entry.resource == prototypeCatalogResource(it)
}

// A former built-in stream's short title, without its service.
internal val PrototypeSource.optionTitle: String get() = title.removePrefix("${service.title} · ")

// The core's rule for a saved built-in Twitch live entry, which a setup read drops.
internal fun legacyTwitchLiveSource(source: ConfiguredSource): Boolean =
    pickerLegacyTwitchLive(source.instanceId, source.id, source.entry.resource.coreKey())

// A former built-in stream bound to a provider instance.
internal data class PrototypeFeedChoice(val source: PrototypeSource, val instanceId: String) {
    init { require(validProviderInstanceId(instanceId)) }
}

internal fun configuredChoice(choice: PrototypeFeedChoice) =
    ConfiguredFeedChoice(configuredLegacyId(choice.instanceId, choice.source), choice.instanceId)

// A former saved feed choice, <SOURCE>|<instance>.
internal fun encodePrototypeFeedChoice(choice: PrototypeFeedChoice): String =
    pickerLegacyChoiceEncode(PickerLegacyChoice(choice.source.name, choice.instanceId))
