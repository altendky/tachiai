package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.FailureRoute
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.routeNoticeText
import net.fstab.tachiai.core.routePaneNotice
import net.fstab.tachiai.core.routeStatusLine
import net.fstab.tachiai.core.routeStatusLineText
import net.fstab.tachiai.core.routeSwitchWanted as coreRouteSwitchWanted
import net.fstab.tachiai.core.routeTransportFeedFailure
import net.fstab.tachiai.core.FeedAutoRecoveryDecision as CoreDecision
import net.fstab.tachiai.platform.media.NativePlaybackTransportFailure

// The engine's recovery trigger (R7) and messages (R11) on the inputs the
// viewer sends it: its feed failure and transport evidence as FeedFailed
// carries them, and route names as the user configured them.
internal fun routeTransportFailure(failure: PrototypeFeedFailure, transport: NativePlaybackTransportFailure?): Boolean =
    routeTransportFeedFailure(failure.toCore(), transport?.let(::routeFeedTransport))

internal fun routeSwitchWanted(decision: FeedAutoRecoveryDecision, failure: PrototypeFeedFailure,
    transport: NativePlaybackTransportFailure?, configuredRoutes: Int): Boolean =
    coreRouteSwitchWanted(CoreDecision.valueOf(decision.name), failure.toCore(), transport?.let(::routeFeedTransport), configuredRoutes)

internal fun routeName(title: String?): FailureRoute? =
    title?.let { if (it == SourceRouteChoice.system.title) FailureRoute.SystemNetwork else FailureRoute.Imported(it) }

internal fun feedRouteLabel(route: String?, switching: Boolean, exhausted: Boolean, trying: String? = null): String? =
    routeStatusLine(routeName(route), switching, exhausted, routeName(trying))?.let { routeStatusLineText(it).render() }

internal fun routeSwitchMessage(from: String?, trying: String?): String =
    routeNoticeText(routePaneNotice(routeName(from), routeName(trying), null)).render()
