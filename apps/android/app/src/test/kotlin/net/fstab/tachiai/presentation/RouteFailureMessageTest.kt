package net.fstab.tachiai.presentation

import org.junit.Assert.*
import org.junit.Test

// Route failure feed text (user decision 2026-12-02).
class RouteFailureMessageTest {
    private fun imported(name: String, id: Int) =
        SourceRouteChoice(SourceRouteMode.SAVED_CONNECTION, "00000000-0000-0000-0000-0000000000%02d".format(id), name)
    private val tokyo1 = imported("Tokyo 1", 1)
    private val tokyo2 = imported("Tokyo 2", 2)

    @Test fun `a failed route is named and only an imported route says there is no System network fallback`() {
        assertEquals("The System network connection could not be prepared.",
            routeFailedFeed(SourceRouteChoice.system).viewerMessage)
        assertEquals("The route Tokyo 1 could not be prepared. Tachiai doesn't fall back to the System network.",
            routeFailedFeed(tokyo1).viewerMessage)
        assertEquals(listOf(PrototypeFailureRoute.Imported("Tokyo 1")), routeFailedFeed(tokyo1).routes)
        assertEquals(listOf(PrototypeFailureRoute.SystemNetwork), routeFailedFeed(SourceRouteChoice.system).routes)
        // Only when no route is known.
        assertEquals("The selected route could not be prepared.", routeFailedFeed(null).viewerMessage)
        assertNull(routeFailedFeed(tokyo1).recoveryAction())
    }

    @Test fun `exhausted routes are named in configured order`() {
        assertEquals("No configured route is working (Tokyo 1, Tokyo 2). Tachiai doesn't fall back to the System network.",
            routesExhaustedFeed(listOf(tokyo1, tokyo2)).viewerMessage)
        assertEquals("No configured route is working (Tokyo 2, System network, Tokyo 1).",
            routesExhaustedFeed(listOf(tokyo2, SourceRouteChoice.system, tokyo1)).viewerMessage)
        assertEquals("No configured route is working (System network).",
            routesExhaustedFeed(listOf(SourceRouteChoice.system, SourceRouteChoice.system)).viewerMessage)
        assertEquals("No configured route is working.", routesExhaustedFeed(emptyList()).viewerMessage)
        assertEquals(FeedRecoveryAction.RETRY, routesExhaustedFeed(listOf(tokyo1)).recoveryAction())
    }

    @Test fun `route names stay out of diagnostics text and other reasons`() {
        assertFalse(routeFailedFeed(tokyo1).toString().contains("Tokyo"))
        assertFalse(routesExhaustedFeed(listOf(tokyo1, tokyo2)).toString().contains("Tokyo"))
        assertThrows(IllegalArgumentException::class.java) {
            PrototypeFeedFailure(PrototypeFailureReason.NETWORK_FAILED, routes = listOf(PrototypeFailureRoute.SystemNetwork))
        }
        assertThrows(IllegalArgumentException::class.java) {
            PrototypeFeedFailure(PrototypeFailureReason.ROUTE_FAILED,
                routes = listOf(PrototypeFailureRoute.SystemNetwork, PrototypeFailureRoute.Imported("Tokyo 1")))
        }
    }
}
