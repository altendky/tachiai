package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.core.PickerPlayback
import net.fstab.tachiai.core.pickerCollectionEpisodes
import net.fstab.tachiai.presentation.coreKey
import net.fstab.tachiai.presentation.playback
import net.fstab.tachiai.provider.catalog.CatalogResource

// Syntax/identity only. Actual fresh provider eligibility and source checks are
// mandatory inside the playback adapter, even for a locally AVAILABLE item.
// Which configured identities play is the shared core's rule (#991).
internal fun supportedConfiguredAbemaEpisode(resource: CatalogResource): Boolean =
    resource.playback() == PickerPlayback.ABEMA_EPISODE

internal fun validAbemaEpisodeIdentity(id: String): Boolean = id.matches(Regex("[A-Za-z0-9][A-Za-z0-9_-]{0,127}"))

internal fun supportedConfiguredAbemaChannel(resource: CatalogResource): Boolean =
    resource.playback() == PickerPlayback.ABEMA_CHANNEL

internal fun validAbemaChannelIdentity(id: String): Boolean = id.matches(Regex("[A-Za-z0-9][A-Za-z0-9_-]{0,63}"))

internal fun supportedConfiguredAbemaSlot(resource: CatalogResource): Boolean =
    resource.playback() == PickerPlayback.ABEMA_SLOT

// Keep the catalog/import grammar: an exact channel and exact slot, not an
// episode ID, a recurring collection, or a URL carrying transient parameters.
internal fun validAbemaSlotIdentity(identity: String): Boolean = identity.length in 3..129 && identity.split('/').let { parts ->
    parts.size == 2 && validAbemaChannelIdentity(parts[0]) && validAbemaChannelIdentity(parts[1])
}

// A saved series or exact season whose episodes can be browsed and chosen per
// feed (#550). The collection identity itself never plays.
internal fun supportedConfiguredAbemaCollection(resource: CatalogResource): Boolean =
    pickerCollectionEpisodes(resource.coreKey())
