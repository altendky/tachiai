package net.fstab.tachiai.platform.network

import net.fstab.tachiai.core.sharedRouteCompatible
import net.fstab.tachiai.presentation.*

internal class ProviderInstanceRoutePlan(val profiles: Map<String, Result<ConnectionProfile?>>, val abemaCompatible: Boolean,
    val effective: Map<String, Result<ProviderEffectiveRoute>> = emptyMap()) {
    // The route choice an instance's startup selected or stopped on, for that
    // feed's route failure text. Null when no route is known.
    fun attemptedRoute(instanceId: String): SourceRouteChoice? = effective[instanceId]?.let { result ->
        result.getOrNull()?.choice ?: (result.exceptionOrNull() as? ProviderStartupStopped)?.route
    }
    // Why an instance's startup selected no route, when it ran and stopped.
    fun startupRejection(instanceId: String): ProviderStartupRejection? =
        (effective[instanceId]?.exceptionOrNull() as? ProviderStartupStopped)?.rejection
}

internal fun captureProviderInstanceRoutePools(selection: ConfiguredPlaybackSelection,
    readInstances: () -> List<ProviderInstance>,
    readProfiles: (Set<String>) -> Map<String, ConnectionProfile>): Map<String, Result<ProviderRoutePoolSnapshot>> =
    selection.feeds.distinctBy { it.instanceId }.associate { feed -> feed.instanceId to runCatching {
        captureProviderRoutePool(feed.instanceId, feed.service, readInstances, readProfiles).also { pool ->
            check(selection.feeds.filter { it.instanceId == feed.instanceId }
                .all { it.resolve(listOf(pool.configuredInstance)) != null })
        }
    } }

// The viewer revalidates the plan when playback starts: the route engine's
// PlaybackStarted (#991 R6) resolves each instance's captured candidate in a
// fresh settings read, and a failed or stopped startup fails its feeds.
internal fun effectiveRoutePlan(selection: ConfiguredPlaybackSelection,
    effective: Map<String, Result<ProviderEffectiveRoute>>): ProviderInstanceRoutePlan {
    val profiles = effective.mapValues { (_, owner) -> owner.map { it.profile } }
    val abema = selection.feeds.filter { it.service == PrototypeService.ABEMA }.map { it.instanceId }.distinct()
    val keys = abema.map { id -> effective[id]?.getOrNull()?.let {
        it.profile?.let(::routeConfigurationKey) ?: SYSTEM_ROUTE_CONFIGURATION
    } }
    // The WebView proxy applies to every ABEMA source, including configured
    // channels and broadcasts that have no historical prototype source. The
    // shared core's rule (R5, shared_route_compatible).
    return ProviderInstanceRoutePlan(profiles, sharedRouteCompatible(keys), effective)
}
