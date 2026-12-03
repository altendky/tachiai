package net.fstab.tachiai.provider.twitch

import net.fstab.tachiai.core.PickerPlayback
import net.fstab.tachiai.presentation.playback
import net.fstab.tachiai.provider.catalog.CatalogResource

// A stable public broadcaster identity, never a stored login or stream ID.
// Admission requires a fresh worker assessment before native live preparation.
internal fun supportedConfiguredTwitchBroadcaster(resource: CatalogResource): Boolean =
    resource.playback() == PickerPlayback.TWITCH_BROADCASTER
