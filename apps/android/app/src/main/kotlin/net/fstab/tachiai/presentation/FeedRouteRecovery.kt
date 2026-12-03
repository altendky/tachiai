package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.RouteFeedTransport
import net.fstab.tachiai.core.RouteGroupSlot
import net.fstab.tachiai.core.RouteNotice
import net.fstab.tachiai.core.RouteRecoveryPassEvent
import net.fstab.tachiai.core.RouteRecoveryPassOutcome
import net.fstab.tachiai.core.RouteRecoveryPasses
import net.fstab.tachiai.core.RouteStatusLine
import net.fstab.tachiai.core.routePaneNotice
import net.fstab.tachiai.core.routeRecoveryPassApply
import net.fstab.tachiai.core.routeStatusLine
import net.fstab.tachiai.core.routeTransportFeedFailure
import net.fstab.tachiai.core.routeWalkOrder as coreRouteWalkOrder
import net.fstab.tachiai.core.routeSwitchGroup as coreRouteSwitchGroup
import net.fstab.tachiai.core.routeSwitchWanted as coreRouteSwitchWanted
import net.fstab.tachiai.core.FeedAutoRecoveryDecision as CoreDecision
import net.fstab.tachiai.platform.media.NativePlaybackTransportFailure
import net.fstab.tachiai.platform.network.label
import net.fstab.tachiai.platform.network.routeLabelName
import net.fstab.tachiai.platform.network.toRouteCore
import net.fstab.tachiai.platform.network.toRouteService

// Automatic route recovery during playback (#271; user decisions 2026-11-26).
// Presentation-thread policy only: the viewer still proves cleanup, fresh
// route-bound provider validation and ownership through its existing paths.
// The rules are the shared core's (#991, core-route-ownership.md R7-R11);
// these functions map Android's values onto them and render their structured
// messages in Android's English, which conformance/routes pins.

private fun NativePlaybackTransportFailure.toRouteCore() = RouteFeedTransport(evidence.toRouteCore(), ageMs)

// Only the startup fallback's classification (#270) can move a feed to another
// configured route: recent transport evidence that the route itself was not
// available. Any HTTP status means the provider answered through the route.
// Authentication, entitlement, provider denials, TLS, DRM, policy and cleanup
// failures never qualify.
internal fun routeTransportFailure(failure: PrototypeFeedFailure, transport: NativePlaybackTransportFailure?): Boolean =
    routeTransportFeedFailure(failure.toCore(), transport?.toRouteCore())

// A switch starts only after the feed's automatic retry burst on its current
// route is exhausted, and only when that instance has another configured
// route. A single configured route keeps the existing exhausted behavior.
internal fun routeSwitchWanted(decision: FeedAutoRecoveryDecision, failure: PrototypeFeedFailure,
    transport: NativePlaybackTransportFailure?, configuredRoutes: Int): Boolean =
    coreRouteSwitchWanted(CoreDecision.valueOf(decision.name), failure.toCore(), transport?.toRouteCore(), configuredRoutes)

// A feed's current route: its provider type and the physical route identity.
// Android groups by this per-instance identity until the approved grouping by
// shared route (D3) lands as its own change.
internal data class FeedRouteSlot(val service: PrototypeService, val instanceId: String, val routeIdentity: String)

// Every feed of the same provider type on the failed route moves together.
// Feeds on another route or provider keep playing.
internal fun routeSwitchGroup(slots: List<FeedRouteSlot?>, failed: Int): List<Int> =
    coreRouteSwitchGroup(slots.map { slot ->
        slot?.let { RouteGroupSlot(it.service.toRouteService(), it.instanceId, it.routeIdentity) }
    }, failed)

// The configured walk order after skipping routes. It mirrors the startup walk:
// physical duplicates are tried once, in configured order.
internal fun routeWalkOrder(configured: List<String>, skip: Set<String>): List<String> =
    coreRouteWalkOrder(configured, skip.toList())

// One recovery pass per provider type, shared by every instance it moves. An
// automatic switch walks from the top, skipping every route that failed in this
// pass. The pass ends only after sustained playback on the new route, so a
// route that keeps working is kept and a later failure walks from the top
// again, skipping just that route. A pass with no working route stops; an
// explicit Retry starts a fresh walk from the top. There is no endless cycling.
internal class FeedRouteWalk {
    private var passes: RouteRecoveryPasses? = null

    private fun apply(event: RouteRecoveryPassEvent): RouteRecoveryPassOutcome =
        routeRecoveryPassApply(passes, listOf(event)).let { applied ->
            passes = applied.state
            applied.outcomes.single()
        }

    private fun skip(event: RouteRecoveryPassEvent): Set<String> =
        (apply(event) as RouteRecoveryPassOutcome.Skip).routes.toSet()

    fun automatic(key: String, failedRoute: String): Set<String> =
        skip(RouteRecoveryPassEvent.Automatic(key, failedRoute))

    fun manual(key: String): Set<String> = skip(RouteRecoveryPassEvent.Manual(key))

    fun sustained(key: String) { apply(RouteRecoveryPassEvent.Sustained(key)) }

    fun active(key: String) = (apply(RouteRecoveryPassEvent.Active(key)) as RouteRecoveryPassOutcome.Answer).value

    fun clear() { apply(RouteRecoveryPassEvent.Clear) }
}

// Pane text during a switch, for example "Tokyo 1 isn't responding. Trying
// Tokyo 2…". Route names are the user's own configured display names. The
// configuration-change wordings (R12) were approved on 2026-12-03; Android
// shows them once it observes settings during playback.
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

internal fun routeSwitchMessage(from: String?, trying: String?): String =
    routeNoticeText(routePaneNotice(routeLabelName(from), routeLabelName(trying), null))

// The brief notice once playback resumes on the new route.
internal fun routeSwitchNotice(route: String) = routeNoticeText(RouteNotice.NowUsing(checkNotNull(routeLabelName(route))))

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

internal fun feedRouteLabel(route: String?, switching: Boolean, exhausted: Boolean, trying: String? = null): String? =
    routeStatusLineText(routeStatusLine(routeLabelName(route), switching, exhausted, routeLabelName(trying)))

// One line per selected feed, in feed order, beside the other Status lines.
internal fun viewerRouteStatus(routes: List<Pair<String, String?>>): String =
    routes.mapNotNull { (feed, route) -> route?.let { "$feed route: $it" } }.joinToString("\n")
