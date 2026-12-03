package net.fstab.tachiai.provider.twitch

import net.fstab.tachiai.core.PickerPlayback
import net.fstab.tachiai.presentation.playback
import net.fstab.tachiai.provider.catalog.CatalogResource

// Syntactic support for the existing debug native replay path, not entitlement.
// Keep the public catalog's canonical IDs and the approved native input bound.
internal fun supportedConfiguredTwitchVideo(resource: CatalogResource): Boolean =
    resource.playback() == PickerPlayback.TWITCH_VIDEO
