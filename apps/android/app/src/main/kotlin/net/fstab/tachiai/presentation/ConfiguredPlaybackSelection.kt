package net.fstab.tachiai.presentation

import java.util.Collections
import net.fstab.tachiai.core.FeedPlaybackKind
import net.fstab.tachiai.core.configuredFeedSourceName
import net.fstab.tachiai.core.pickerFeedPlayback
import net.fstab.tachiai.model.serviceFromToken
import net.fstab.tachiai.provider.catalog.CatalogResource

// Frozen public identity and local ownership. Signed sources and authorization
// belong to the provider session, never this viewer selection or its recovery.
internal data class ConfiguredPlaybackFeed(
    val choice: ConfiguredFeedChoice,
    val resource: CatalogResource,
    val service: PrototypeService,
    val kind: PrototypePlaybackKind,
    // The saved collection this chosen exact episode or broadcast (#622)
    // belongs to (#550), and its provider title for display. The choice stays
    // bound for the session, including retries and recovery.
    val collection: CatalogResource? = null,
    val episodeTitle: String? = null,
) {
    init {
        require((collection == null) == (episodeTitle == null))
        // The shared core's paths (#991): the identity, or a chosen episode
        // under its collection, plays through this service as this kind.
        val playback = requireNotNull(pickerFeedPlayback(resource.coreKey(), collection?.coreKey()))
        require(playback.service() == service && playback.kind() == kind)
    }

    val instanceId: String get() = choice.instanceId
    // The core's name for this feed's events (configured_feed_source_name).
    val diagnosticName: String get() = configuredFeedSourceName(service.toCore(),
        if (kind == PrototypePlaybackKind.LIVE) FeedPlaybackKind.LIVE else FeedPlaybackKind.REPLAY, resource.kind)

    fun resolve(instances: List<ProviderInstance>): ProviderInstance? =
        instances.singleOrNull { it.id == instanceId }?.takeIf { it.service == service &&
            serviceFromToken(resource.providerId.value) == it.service.model() }
}

internal data class ConfiguredPlaybackSelection(val a: ConfiguredPlaybackFeed?, val b: ConfiguredPlaybackFeed?) {
    init { require(a != null || b != null) }
    // Duplicate choices still own independent presentation slots.
    val slots: List<ConfiguredPlaybackFeed?> = Collections.unmodifiableList(listOf(a, b))
    // Compact only for ownership/provider aggregates; indexes are not slot IDs.
    val feeds: List<ConfiguredPlaybackFeed> = Collections.unmodifiableList(slots.filterNotNull())
    val isPair: Boolean get() = a != null && b != null
}
