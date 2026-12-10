package net.fstab.tachiai.feature.connections

import org.junit.Assert.*
import org.junit.Test

// Route and request admission must cover every WebView profile's service
// workers, not only the default profile's (#1467).
class AbemaApprovalServiceWorkersTest {
    private class Controller(val name: String) {
        var admit: Boolean? = null
        var networkBlocked: Boolean? = null
        var configured = 0
        var failClose = false
        override fun toString() = name
    }

    private class Fixture(vararg names: String) {
        val known = names.map(::Controller).toMutableList()
        var listingFails = false
        val workers = AbemaApprovalServiceWorkers<Controller>(
            controllers = { if (listingFails) throw IllegalStateException("profiles") else known.toList() },
            configure = { controller, admit ->
                if (!admit && controller.failClose) throw IllegalStateException("close")
                controller.configured++; controller.admit = admit; controller.networkBlocked = true
            },
            blockNetwork = { controller, blocked -> controller.networkBlocked = blocked },
        )
        fun named(name: String) = known.single { it.name == name }
    }

    @Test fun installAdmitsOnlyTheBrowsersProfileAndRefusesEveryOther() {
        val f = Fixture("default", "abema-a", "abema-b")
        f.workers.install(f.named("abema-a"))
        assertEquals(true, f.named("abema-a").admit)
        assertEquals(false, f.named("default").admit)
        assertEquals(false, f.named("abema-b").admit)
        assertTrue(f.known.all { it.networkBlocked == true && it.configured == 1 })
    }

    @Test fun aBrowserProfileMissingFromTheListingIsStillCovered() {
        val f = Fixture("default")
        val fresh = Controller("abema-new")
        f.workers.install(fresh)
        assertEquals(true, fresh.admit)
        assertEquals(false, f.named("default").admit)
    }

    @Test fun aRepeatedControllerIsConfiguredOnce() {
        val f = Fixture("default")
        f.known += f.known.first()
        f.workers.install(f.known.first())
        assertEquals(1, f.known.first().configured)
        assertEquals(true, f.known.first().admit)
    }

    @Test fun onlyTheBrowsersProfileIsEverUnblocked() {
        val f = Fixture("default", "abema-a", "abema-b")
        f.workers.install(f.named("abema-b"))
        f.workers.resume()
        assertEquals(false, f.named("abema-b").networkBlocked)
        assertEquals(true, f.named("default").networkBlocked)
        assertEquals(true, f.named("abema-a").networkBlocked)
        f.workers.pause()
        assertTrue(f.known.all { it.networkBlocked == true })
    }

    @Test fun aFailedListingRefusesTheBrowser() {
        val f = Fixture("default")
        f.listingFails = true
        assertThrows(IllegalStateException::class.java) { f.workers.install(f.named("default")) }
        assertNull(f.named("default").admit)
    }

    @Test fun closeRefusesEveryProfileIncludingOnesCreatedSinceInstall() {
        val f = Fixture("default", "abema-a")
        f.workers.install(f.named("abema-a"))
        f.workers.resume()
        f.known += Controller("abema-late")
        f.workers.close()
        assertTrue(f.known.all { it.admit == false && it.networkBlocked == true })
        // Nothing is unblocked after close.
        f.workers.resume()
        assertTrue(f.known.all { it.networkBlocked == true })
    }

    @Test fun closeStillCoversInstalledProfilesWhenTheListingFails() {
        val f = Fixture("default", "abema-a")
        f.workers.install(f.named("abema-a"))
        f.listingFails = true
        f.workers.close()
        assertTrue(f.known.all { it.admit == false && it.networkBlocked == true })
    }

    @Test fun aFailedCloseIsReportedAfterEveryOtherProfileIsRefused() {
        val f = Fixture("default", "abema-a", "abema-b")
        f.workers.install(f.named("abema-a"))
        f.named("default").failClose = true
        assertThrows(IllegalStateException::class.java) { f.workers.close() }
        assertEquals(false, f.named("abema-a").admit)
        assertEquals(false, f.named("abema-b").admit)
        assertEquals("AbemaApprovalServiceWorkers(redacted)", f.workers.toString())
    }
}
