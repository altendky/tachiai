package net.fstab.tachiai.presentation

import java.util.Collections
import net.fstab.tachiai.core.PickerCapabilities
import net.fstab.tachiai.core.PickerSelection
import net.fstab.tachiai.provider.abema.supportedConfiguredAbemaCollection
import net.fstab.tachiai.provider.catalog.CatalogResource

internal enum class ConfiguredPrototypeSelectionFailure {
    MISSING_CHOICE, STALE_ITEM, STALE_INSTANCE, PROVIDER_MISMATCH, ROUTE_REQUIRED,
    UNAVAILABLE, COLLECTION, EPISODE_REQUIRED, UNSUPPORTED,
}

// Episode choice needs the guest series operation, which requires API 28.
internal val collectionEpisodesAvailable: Boolean get() = android.os.Build.VERSION.SDK_INT >= 28

// Whether a saved collection offers episode choice on the main picker (#550).
internal fun collectionEpisodesSupported(resource: CatalogResource, available: Boolean = collectionEpisodesAvailable): Boolean =
    available && supportedConfiguredAbemaCollection(resource)

internal sealed interface ConfiguredPrototypeSelectionResult {
    data class Ready(val selection: ConfiguredPlaybackSelection, val sources: List<ConfiguredSource>) : ConfiguredPrototypeSelectionResult {
        val sourceSlots: List<ConfiguredSource?> = Collections.unmodifiableList(selection.slots.map { feed ->
            feed?.let { selected -> sources.firstOrNull { it.choice == selected.choice } }
        })
    }
    data class Failure(val reason: ConfiguredPrototypeSelectionFailure) : ConfiguredPrototypeSelectionResult
}

// Resolve local ownership before the exact public-resource playback bridge.
// This validation never opens a route/session or replaces a missing selection.
// The rules, including a collection's chosen episode, are the shared core's.
internal fun resolveConfiguredPrototypeSelection(
    assignments: ConfiguredFeedAssignments,
    sources: List<ConfiguredSource>,
    instances: List<ProviderInstance>,
    allowConfiguredAbemaEpisodes: Boolean = true,
    allowConfiguredAbemaChannels: Boolean = true,
    allowConfiguredAbemaSlots: Boolean = true,
    allowCollectionEpisodes: Boolean = true,
): ConfiguredPrototypeSelectionResult {
    val capabilities = PickerCapabilities(allowCollectionEpisodes, allowConfiguredAbemaEpisodes,
        allowConfiguredAbemaChannels, allowConfiguredAbemaSlots)
    return when (val selection = pickerSelection(assignments, sources, instances, capabilities)) {
        is PickerSelection.Failed -> ConfiguredPrototypeSelectionResult.Failure(selection.reason.native())
        is PickerSelection.Ready -> {
            val feeds = listOf(selection.a, selection.b)
            ConfiguredPrototypeSelectionResult.Ready(
                ConfiguredPlaybackSelection(selection.a?.native(sources), selection.b?.native(sources)),
                Collections.unmodifiableList(feeds.mapNotNull { feed -> feed?.let { sources[it.stream.toInt()] } }),
            )
        }
    }
}
