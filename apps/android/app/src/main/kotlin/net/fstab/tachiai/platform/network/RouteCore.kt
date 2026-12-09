package net.fstab.tachiai.platform.network

import net.fstab.tachiai.core.ConfiguredRoute
import net.fstab.tachiai.core.FailureRoute
import net.fstab.tachiai.core.RouteChoice
import net.fstab.tachiai.core.RouteConfig
import net.fstab.tachiai.core.RouteService
import net.fstab.tachiai.core.RouteStartupPhase
import net.fstab.tachiai.core.RouteStartupProgress
import net.fstab.tachiai.core.RouteTransportEvidence
import net.fstab.tachiai.core.StartupRead
import net.fstab.tachiai.core.StartupReadFailure
import net.fstab.tachiai.core.StartupRejection
import net.fstab.tachiai.core.TransportFailure
import net.fstab.tachiai.core.TransportPhase
import net.fstab.tachiai.core.routeConfigurationNames
import net.fstab.tachiai.presentation.PrototypeService
import net.fstab.tachiai.presentation.SourceRouteChoice
import net.fstab.tachiai.presentation.SourceRouteMode
import net.fstab.tachiai.presentation.toCore

// Route ownership decisions live in the shared core (#991,
// core-route-ownership.md). This file maps Android's route values onto its
// neutral inputs. A saved route crosses only as its opaque configuration key
// and the user's display name; profiles, credentials and URLs stay here.

internal fun PrototypeService.toRouteService(): RouteService = when (this) {
    PrototypeService.ABEMA -> RouteService.ABEMA
    PrototypeService.TWITCH -> RouteService.TWITCH
}

internal fun SourceRouteChoice.toCore(): RouteChoice = when (mode) {
    SourceRouteMode.SYSTEM -> RouteChoice.SystemNetwork
    SourceRouteMode.SAVED_CONNECTION -> RouteChoice.Saved(checkNotNull(connectionId))
    SourceRouteMode.SOURCE_DEFAULT -> error("Provider routes never inherit a stream route")
}

// One configured route. `key` is a saved route's configuration key, or
// MISSING when its profile is absent; `present` whether that profile was read.
internal fun configuredRoute(choice: SourceRouteChoice, key: String?, present: Boolean): ConfiguredRoute =
    ConfiguredRoute(choice.toCore(), when {
        choice.mode == SourceRouteMode.SYSTEM -> RouteConfig.SystemNetwork
        key == null || key == MISSING_ROUTE_CONFIGURATION -> RouteConfig.Missing
        else -> RouteConfig.Key(key)
    }, runnable = choice.mode == SourceRouteMode.SYSTEM || present, name = choice.title)

// The shared core's configuration names of a missing saved route and of the
// System network, as proofs and transport sharing spell them.
private val ROUTE_CONFIGURATION_NAMES = routeConfigurationNames()
internal val MISSING_ROUTE_CONFIGURATION: String = ROUTE_CONFIGURATION_NAMES.missing
// A route's configuration as proofs and transport sharing compare it: a
// saved profile's key, or the System network's name.
internal fun routeConfiguration(profile: ConnectionProfile?): String =
    profile?.let(::routeConfigurationKey) ?: SYSTEM_ROUTE_CONFIGURATION

internal val SYSTEM_ROUTE_CONFIGURATION: String = ROUTE_CONFIGURATION_NAMES.system

internal fun ProviderTransportEvidence.toRouteCore() = RouteTransportEvidence(TransportFailure.valueOf(failure.name),
    TransportPhase.valueOf(phase.name), localCancellationRequested)

internal fun ProviderStartupRejection.toCore() = StartupRejection(reason.toCore(), transport?.toRouteCore())

// A failed startup read's rejection, by the shared core's rule
// (provider_startup_rejection); the rejection keeps the read's evidence when
// the core names a transport failure.
internal fun providerStartupRejection(transport: ProviderTransportEvidence?, failure: StartupReadFailure,
    httpStatusSeen: Boolean, cleanupConfirmed: Boolean = true): ProviderStartupRejection {
    val rejection = net.fstab.tachiai.core.providerStartupRejection(
        StartupRead(transport?.toRouteCore(), failure, httpStatusSeen, cleanupConfirmed))
    return ProviderStartupRejection(ProviderStartupFailure.valueOf(rejection.reason.name),
        transport.takeIf { rejection.transport != null })
}

internal fun FailureRoute?.label(): String = when (this) {
    null -> ""
    FailureRoute.SystemNetwork -> SourceRouteChoice.system.title
    is FailureRoute.Imported -> title
}

internal fun ProviderStartupProgress.toCore() = RouteStartupProgress(RouteStartupPhase.valueOf(phase.name), ordinal, count,
    route, failure?.toCore(), exhausted)
