package net.fstab.tachiai.provider.abema.account

import net.fstab.tachiai.platform.network.*
import net.fstab.tachiai.presentation.*
import net.fstab.tachiai.provider.abema.AbemaCatalogRouteOwner
import org.junit.Assert.*
import org.junit.Test

// Readiness makes renewals over one route take turns (#1483).
class AbemaRenewalRouteTest {
    private val routeId = "12345678-1234-1234-1234-123456789abd"
    private fun owner(id: String, profile: ConnectionProfile?) = AbemaCatalogRouteOwner(
        ProviderInstance(id, PrototypeService.ABEMA, "ABEMA", setup = ProviderSetup(if (profile == null)
            SourceRouteChoice.system else SourceRouteChoice(SourceRouteMode.SAVED_CONNECTION, routeId, "Route"))),
        profile)

    @Test fun aKeyPairsConfigurationsShareOneRoute() {
        val original = parseConnectionProfile(fixtureWireGuard().toByteArray())
        val other = parseConnectionProfile(fixtureWireGuard().replace("PersistentKeepalive = 25", "PersistentKeepalive = 20").toByteArray())
        val route = abemaRenewalRoute(owner("12345678-1234-1234-1234-123456789abc", original))
        assertNotNull(route)
        assertEquals(route, abemaRenewalRoute(owner("12345678-1234-1234-1234-123456789abe", other)))
    }

    @Test fun aRouteWithoutAConflictIdentityIsItsConfiguration() {
        val proxy = { host: String -> parseConnectionProfile("http://user:fixture-secret@$host:3128".toByteArray()) }
        val route = abemaRenewalRoute(owner("12345678-1234-1234-1234-123456789abc", proxy("proxy.example.test")))
        assertNotNull(route)
        assertEquals(route, abemaRenewalRoute(owner("12345678-1234-1234-1234-123456789abe", proxy("proxy.example.test"))))
        assertNotEquals(route, abemaRenewalRoute(owner("12345678-1234-1234-1234-123456789abe", proxy("other.example.test"))))
        assertFalse(route!!.contains("fixture-secret"))
    }

    @Test fun theSystemRouteHasNone() {
        assertNull(abemaRenewalRoute(owner("12345678-1234-1234-1234-123456789abc", null)))
    }
}
