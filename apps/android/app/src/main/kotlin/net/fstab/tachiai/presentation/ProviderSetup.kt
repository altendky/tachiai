package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.SettingsLine
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.settingsText
import net.fstab.tachiai.feature.connections.model
import net.fstab.tachiai.model.modelLimits
import net.fstab.tachiai.model.routePoolProblem

// The model's routes per provider instance, the web app's limit too.
internal val MAX_PROVIDER_ROUTES: Int = modelLimits().maxProviderRoutes.toInt()

// Saved alternatives are explicit configuration, not evidence of an active route.
// Historical previousRoutes require review and never participate in this pool.
internal data class ProviderSetup(
    val route: SourceRouteChoice?,
    val previousRoutes: List<SourceRouteChoice> = emptyList(),
    val fallbackRoutes: List<SourceRouteChoice> = emptyList(),
) {
    val routes get() = listOfNotNull(route) + fallbackRoutes
    init {
        require(route != null || fallbackRoutes.isEmpty())
        require(routes.none { it.mode == SourceRouteMode.SOURCE_DEFAULT })
        // The model's route pool rule: its size and no route twice.
        require(routePoolProblem(routes.map { it.model() }) == null)
    }
    val title get() = route?.title ?: settingsText(SettingsLine.RouteChoiceRequired).render()
}

internal fun legacyProviderSetups(streams: Map<PrototypeSource, SourceSetup>): Map<PrototypeService, ProviderSetup> =
    PrototypeService.entries.associateWith { provider ->
        val settings = PrototypeSource.entries.filter { it.service == provider }.map { checkNotNull(streams[it]) }
        val routes = settings.flatMap { setup -> listOf(setup.defaultRoute) + PrototypeSlot.entries.map(setup::route) }
            .distinctBy { it.mode to it.connectionId }
        // Explicit old feed overrides need review even when their current effective routes agree.
        val overrides = settings.any { it.feedA.mode != SourceRouteMode.SOURCE_DEFAULT || it.feedB.mode != SourceRouteMode.SOURCE_DEFAULT }
        if (settings.isEmpty()) ProviderSetup(SourceRouteChoice.system)
        else ProviderSetup(if (routes.size == 1 && !overrides) routes.single() else null, routes)
    }

internal fun unsupportedProviderRoutes(selection: PrototypeSelection, providers: Map<PrototypeService, ProviderSetup>): List<PrototypeSlot> =
    PrototypeSlot.entries.filter { slot ->
        val stream = if (slot == PrototypeSlot.A) selection.a else selection.b
        checkNotNull(providers[stream.service]).route?.mode != SourceRouteMode.SYSTEM
    }
