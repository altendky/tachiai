package net.fstab.tachiai.provider.abema

import java.nio.charset.CharacterCodingException
import net.fstab.tachiai.core.AbemaIdentityKind
import net.fstab.tachiai.core.PickerPlayback
import net.fstab.tachiai.core.abemaIdentityValid
import net.fstab.tachiai.core.pickerCollectionEpisodes
import net.fstab.tachiai.presentation.coreKey
import net.fstab.tachiai.presentation.playback
import net.fstab.tachiai.provider.catalog.CatalogResource

// Syntax/identity only. Actual fresh provider eligibility and source checks are
// mandatory inside the playback adapter, even for a locally AVAILABLE item.
// Which configured identities play, and their grammar, are the shared core's rules (#991, #1374).
internal fun supportedConfiguredAbemaEpisode(resource: CatalogResource): Boolean =
    resource.playback() == PickerPlayback.ABEMA_EPISODE

// An identity of `kind` by the shared core's grammar; an ID the core cannot
// receive (an unpaired surrogate) is not one (#1554).
internal fun validAbemaIdentity(kind: AbemaIdentityKind, id: String): Boolean =
    try { abemaIdentityValid(kind, id) } catch (_: CharacterCodingException) { false }

internal fun validAbemaEpisodeIdentity(id: String): Boolean = abemaIdentityValid(AbemaIdentityKind.EPISODE, id)

internal fun supportedConfiguredAbemaChannel(resource: CatalogResource): Boolean =
    resource.playback() == PickerPlayback.ABEMA_CHANNEL

internal fun validAbemaChannelIdentity(id: String): Boolean = abemaIdentityValid(AbemaIdentityKind.CHANNEL, id)

internal fun supportedConfiguredAbemaSlot(resource: CatalogResource): Boolean =
    resource.playback() == PickerPlayback.ABEMA_SLOT

// Keep the catalog/import grammar: an exact channel and exact slot, not an
// episode ID, a recurring collection, or a URL carrying transient parameters.
internal fun validAbemaSlotIdentity(identity: String): Boolean = abemaIdentityValid(AbemaIdentityKind.SLOT, identity)

// A saved series or exact season whose episodes can be browsed and chosen per
// feed (#550). The collection identity itself never plays.
internal fun supportedConfiguredAbemaCollection(resource: CatalogResource): Boolean =
    pickerCollectionEpisodes(resource.coreKey())
