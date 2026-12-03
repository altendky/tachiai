package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.RouteFeedTransport
import net.fstab.tachiai.core.RouteNotice
import net.fstab.tachiai.core.RouteStatusLine
import net.fstab.tachiai.platform.media.NativePlaybackTransportFailure
import net.fstab.tachiai.platform.network.label
import net.fstab.tachiai.platform.network.toRouteCore

// Automatic route recovery during playback (#271; user decisions 2026-11-26)
// and configuration changes (R12; 2026-12-03) are the process route engine's
// (#991, core-route-ownership.md R7-R12), driven by the viewer's
// ViewerRouteRun. This file maps a feed's transport evidence onto the engine's
// input and renders its structured messages in Android's English, which
// conformance/routes pins.

// A feed's latest transport evidence for the route engine's FeedFailed. Only
// the startup fallback's classification (#270) of recent evidence that the
// route itself was not available can move a feed to another configured route.
internal fun routeFeedTransport(transport: NativePlaybackTransportFailure): RouteFeedTransport =
    RouteFeedTransport(transport.evidence.toRouteCore(), transport.ageMs)

// Pane text during a switch, for example "Tokyo 1 isn't responding. Trying
// Tokyo 2…", or after a configuration change (wordings approved on
// 2026-12-03). Route names are the user's own configured display names.
internal fun routeNoticeText(notice: RouteNotice): String = when (notice) {
    is RouteNotice.Trying -> {
        val next = notice.trying?.let { "Trying ${it.label()}…" }
            ?: if (notice.from == null) "Trying configured routes…" else "Trying another configured route…"
        notice.from?.let { "${it.label()} isn't responding. $next" } ?: next
    }
    is RouteNotice.RouteChanged -> "The route ${notice.route.label()} changed. Reconnecting…"
    is RouteNotice.RouteRemoved -> "The route ${notice.route.label()} was removed. Trying ${notice.trying.label()}…"
    // The brief notice once playback resumes on the new route.
    is RouteNotice.NowUsing -> "Now using ${notice.route.label()}"
}

// Status names each feed's current route by its display name ("System network"
// without an imported route). It follows automatic switches and Retry after
// exhaustion (user decision 2026-11-26, PR #732).
internal fun routeStatusLineText(line: RouteStatusLine?): String? = when (line) {
    // Matches the pane until the moved feed is ready again.
    is RouteStatusLine.Trying -> "trying ${line.route.label()}…"
    RouteStatusLine.Switching -> "switching…"
    is RouteStatusLine.Route -> line.route.label()
    RouteStatusLine.NoneWorking -> "none working"
    null -> null
}

// One line per selected feed, in feed order, beside the other Status lines.
internal fun viewerRouteStatus(routes: List<Pair<String, String?>>): String =
    routes.mapNotNull { (feed, route) -> route?.let { "$feed route: $it" } }.joinToString("\n")
