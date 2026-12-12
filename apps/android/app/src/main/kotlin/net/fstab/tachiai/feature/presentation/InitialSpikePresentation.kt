package net.fstab.tachiai.feature.presentation

import java.net.URI
import net.fstab.tachiai.presentation.PaneId
import net.fstab.tachiai.presentation.PaneSpec
import net.fstab.tachiai.presentation.PlaybackKind
import net.fstab.tachiai.presentation.Presentation
import net.fstab.tachiai.presentation.ProviderId
import net.fstab.tachiai.presentation.ResourceLocator
import net.fstab.tachiai.provider.abema.AbemaAdapter

const val ABEMA_SUMO_TITLE_URL = "https://abema.tv/video/title/394-72"
const val ABEMA_SUMO_REPLAY_URL = "https://abema.tv/video/episode/394-72_s10_p8529"

fun createAbemaDiagnosticPresentation(url: String = ABEMA_SUMO_TITLE_URL): Presentation {
    val uri = runCatching { URI(url) }.getOrNull()
    require(uri != null && AbemaAdapter.isDiagnosticRouteAllowed(uri)) {
        "The ABEMA diagnostic must begin on an allowlisted playback route."
    }
    return Presentation(panes = listOf(abemaPane(ResourceLocator(url), PlaybackKind.UNKNOWN)))
}

private fun abemaPane(resource: ResourceLocator, playbackKind: PlaybackKind) = PaneSpec(
    id = PaneId("primary-picture"),
    providerId = ProviderId("abema"),
    resource = resource,
    playbackKind = playbackKind,
    initiallyMuted = true,
)
