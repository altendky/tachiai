package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.RouteFeedTransport
import net.fstab.tachiai.platform.media.NativePlaybackTransportFailure
import net.fstab.tachiai.platform.network.toRouteCore

// Automatic route recovery during playback (#271; user decisions 2026-11-26)
// and configuration changes (R12; 2026-12-03) are the process route engine's
// (#991, core-route-ownership.md R7-R12), driven by the viewer's
// ViewerRouteRun. This file maps a feed's transport evidence onto the engine's
// input; the core also writes its messages' English (routeNoticeText,
// routeStatusLineText).

// A feed's latest transport evidence for the route engine's FeedFailed. Only
// the startup fallback's classification (#270) of recent evidence that the
// route itself was not available can move a feed to another configured route.
internal fun routeFeedTransport(transport: NativePlaybackTransportFailure): RouteFeedTransport =
    RouteFeedTransport(transport.evidence.toRouteCore(), transport.ageMs)

// One line per selected feed, in feed order, beside the other Status lines.
internal fun viewerRouteStatus(routes: List<Pair<String, String?>>): String =
    routes.mapNotNull { (feed, route) -> route?.let { "$feed route: $it" } }.joinToString("\n")
