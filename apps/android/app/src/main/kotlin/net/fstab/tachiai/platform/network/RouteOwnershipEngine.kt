package net.fstab.tachiai.platform.network

import net.fstab.tachiai.core.Granularity
import net.fstab.tachiai.core.RouteEffect
import net.fstab.tachiai.core.RouteEngineState
import net.fstab.tachiai.core.RouteEvent
import net.fstab.tachiai.core.RouteStep
import net.fstab.tachiai.core.RoutingCapabilities
import net.fstab.tachiai.core.ServiceRouting
import net.fstab.tachiai.core.routeEngineApply

// Android's routing capabilities: each instance walks its own routes, and
// ABEMA's instances share one effective route (the process-wide WebView proxy).
internal val ANDROID_ROUTING = RoutingCapabilities(
    abema = ServiceRouting(Granularity.PER_INSTANCE, sharedEffectiveRoute = true),
    twitch = ServiceRouting(Granularity.PER_INSTANCE, sharedEffectiveRoute = false),
)

// The shared core's route ownership engine (#991, core-route-ownership.md)
// behind one lock. The lock is held only while a step applies and `observe`
// reads the new state; the caller carries out the returned effects, in order,
// after it is released. A startup scope owns one today (see
// ProviderRouteStartup); the process-wide engine follows once the viewer's
// switch moves into the core.
internal class RouteOwnershipEngine(val lock: Any = Any(),
    private val capabilities: RoutingCapabilities = ANDROID_ROUTING) {
    private var state: RouteEngineState? = null

    fun apply(nowMs: Long, event: RouteEvent,
        observe: (RouteEngineState, List<RouteEffect>) -> Unit = { _, _ -> }): List<RouteEffect> =
        synchronized(lock) {
            val applied = routeEngineApply(capabilities, state, listOf(RouteStep(nowMs, event, emptyList())))
            state = applied.state
            applied.results.single().effects.also { effects -> observe(applied.state, effects) }
        }

    override fun toString() = "RouteOwnershipEngine(status only)"
}
