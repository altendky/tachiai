package net.fstab.tachiai.platform.network

import java.io.IOException
import net.fstab.tachiai.model.RouteImportCategory
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import org.junit.Assert.*
import org.junit.Test

class RouteProtocolTest {
    // A test-only handler for a kind the shared model parses: the registry
    // chooses which handler starts a parsed route's backend, without editing
    // generic import, storage, session or sharing code. It never opens a
    // listener or uses JNI.
    private class FixtureProtocol(id: String = "http-connect") : RouteProtocol {
        override val kind = ConnectionKind(id)
        var creations = 0
        var closes = 0
        fun fixture(text: String) = ConnectionProfile(this, "fixture.example.test:443", text)
        override fun createBackend(profile: ConnectionProfile, security: RouteProxySecurity, preparation: RoutePreparation): RouteBackend {
            creations++
            return object : RouteBackend {
                override val proxyPort = 12345
                override fun close() { closes++ }
            }
        }
    }

    private val proxy = "http://fixture:private-token@proxy.example.test:3128"

    @Test fun registeredHandlerDrivesImportsMetadataStorageAndBackendCreation() {
        val protocol = FixtureProtocol()
        val protocols = RouteProtocols(listOf(protocol))
        // The core's text names only the registered kinds.
        assertEquals("HTTP CONNECT proxy", protocol.kind.title)
        assertEquals("http:// proxy URL", protocols.formatLabel)
        assertTrue(protocols.help.startsWith("Import and save HTTP CONNECT proxy route configurations, "))
        assertEquals("Use an http:// proxy URL with an explicit port.", protocols.failureText(RouteImportCategory.FORMAT))
        val profile = protocols.admit(proxy.toByteArray())
        assertSame(protocol, profile.protocol)
        assertFalse(profile.toString().contains("private-token"))
        var stored: ByteArray? = null
        val secrets = object : PrivateSecretStore {
            override fun read() = stored?.copyOf()
            override fun write(plaintext: ByteArray) { stored = plaintext.copyOf() }
        }
        val store = ConnectionProfileStore(secrets, protocols = protocols)
        val summary = store.add("Fixture", profile).single()
        assertSame(protocol.kind, summary.kind)
        assertFalse(summary.toString().contains("private-token"))
        val snapshot = ConnectionProfileStore(secrets, protocols = protocols).selected(summary.id)
        assertEquals(profile.configuration, snapshot.configuration)
        assertSame(protocol, snapshot.protocol)
        val session = RouteSession.create(snapshot)
        assertEquals(1, protocol.creations)
        session.close()
        assertEquals(1, protocol.closes)
    }

    @Test fun sharedTextBoundsAndOfferedKindsApplyToEveryHandler() {
        val protocol = FixtureProtocol()
        val protocols = RouteProtocols(listOf(protocol))
        val oversized = assertThrows(ConnectionImportFailure::class.java) {
            protocols.admit(("http://" + "é".repeat(CONNECTION_IMPORT_LIMIT / 2)).toByteArray())
        }
        assertEquals(ConnectionImportFailure.Category.SIZE, oversized.category)
        val binary = assertThrows(ConnectionImportFailure::class.java) { protocols.admit(byteArrayOf(0xC0.toByte())) }
        assertEquals(ConnectionImportFailure.Category.TEXT, binary.category)
        val control = assertThrows(ConnectionImportFailure::class.java) { protocols.admit("$proxy\u0000".toByteArray()) }
        assertEquals(ConnectionImportFailure.Category.TEXT, control.category)
        assertThrows(IllegalStateException::class.java) { protocols.restore("unknown", proxy.toByteArray()) }
        // A kind no registered handler runs is refused like an unknown format.
        val unoffered = assertThrows(ConnectionImportFailure::class.java) {
            protocols.admit("socks5://proxy.example.test:1080".toByteArray())
        }
        assertEquals(ConnectionImportFailure.Category.FORMAT, unoffered.category)
        assertThrows(IllegalStateException::class.java) { RouteProtocols(listOf(protocol, FixtureProtocol())) }
    }

    @Test fun storageRejectsUnregisteredForeignAndInvalidProfilesWithoutChangingExistingRecords() {
        val registered = FixtureProtocol()
        val protocols = RouteProtocols(listOf(registered))
        var stored: ByteArray? = null
        var writes = 0
        val secrets = object : PrivateSecretStore {
            override fun read() = stored?.copyOf()
            override fun write(plaintext: ByteArray) { writes++; stored = plaintext.copyOf() }
        }
        val store = ConnectionProfileStore(secrets, protocols = protocols)
        val existing = store.add("Existing", protocols.admit("http://proxy.example.test:3128".toByteArray())).single()
        val previous = checkNotNull(stored).copyOf()
        val rejected = listOf(
            IllegalStateException::class.java to FixtureProtocol("socks5").fixture("socks5://proxy.example.test:1080"),
            IllegalStateException::class.java to FixtureProtocol().fixture(proxy), // Same ID, different owner.
            ConnectionImportFailure::class.java to registered.fixture("unsupported:private-token"),
        )
        rejected.forEach { (error, profile) ->
            assertThrows(error) { store.add("Rejected", profile) }
            assertArrayEquals(previous, stored)
            assertEquals(1, writes)
            assertEquals(listOf(existing), store.summaries())
            assertEquals("http://proxy.example.test:3128", store.selected(existing.id).configuration)
        }
    }

    @Test fun registrySharesWireGuardDuplicatesAndRejectsCompetingPeerSettings() {
        val original = parseConnectionProfile(fixtureWireGuard().toByteArray())
        val reordered = parseConnectionProfile(fixtureWireGuard().replace(
            "Address = 10.2.0.2/32, fd00::2/128", "Address = 10.2.0.2/32,fd00::2/128",
        ).toByteArray())
        val conflicting = parseConnectionProfile(fixtureWireGuard().replace("PersistentKeepalive = 25", "PersistentKeepalive = 20").toByteArray())
        var creations = 0
        val registry = RouteSessionRegistry { profile ->
            creations++
            RouteSession.create(profile) { _, _ -> object : RouteBackend {
                override val proxyPort = 12345
                override fun close() {}
            } }
        }
        val session = registry.acquire(original)
        try {
            assertSame(session, registry.acquire(reordered))
            assertThrows(IllegalStateException::class.java) { registry.acquire(conflicting) }
            assertEquals(1, creations)
        } finally { session.close() }
    }

    @Test fun configurationKeysAreKindScopedAndProxyProfilesHaveNoPeerConflicts() {
        val first = FixtureProtocol("first").fixture("fixture:private-token")
        val second = FixtureProtocol("second").fixture("fixture:private-token")
        assertNotEquals(routeConfigurationKey(first), routeConfigurationKey(second))
        assertNotNull(routeConflictKey(parseConnectionProfile(fixtureWireGuard().toByteArray())))
        val proxy = parseConnectionProfile("http://user:private-password@proxy.example.test:3128".toByteArray())
        assertNull(routeConflictKey(proxy))
        assertFalse(routeConfigurationKey(proxy).contains("private-password"))
    }

    @Test fun registrySharesFailuresWithoutRetryOrSystemFallback() {
        var creations = 0
        val registry = RouteSessionRegistry {
            creations++
            throw IOException("Route unavailable")
        }
        val profile = parseConnectionProfile("http://proxy.example.test:3128".toByteArray())
        repeat(2) { assertThrows(IOException::class.java) { registry.acquire(profile) } }
        assertEquals(1, creations)
    }
}
