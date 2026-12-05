package net.fstab.tachiai.platform.network

import java.io.ByteArrayInputStream
import java.util.Base64
import org.junit.Assert.*
import org.junit.Test

internal fun fixtureWireGuard(): String {
    val key = Base64.getEncoder().encodeToString(ByteArray(32) { (it + 1).toByte() })
    return """
        # Synthetic fixture, not a real connection or key.
        [Interface]
        PrivateKey = $key
        Address = 10.2.0.2/32, fd00::2/128
        DNS = 10.2.0.1, fd00::1
        MTU = 1280
        [Peer]
        PublicKey = $key
        AllowedIPs = 0.0.0.0/0, ::/0
        Endpoint = vpn.example.test:51820
        PersistentKeepalive = 25
    """.trimIndent()
}

class ConnectionProfileTest {
    private fun parse(text: String) = parseConnectionProfile(text.toByteArray())
    private fun rejects(text: String, category: ConnectionImportFailure.Category) {
        val error = assertThrows(ConnectionImportFailure::class.java) { parse(text) }
        assertEquals(category, error.category)
    }

    @Test fun protonShapedDualStackConfigurationIsCanonicalAndRedacted() {
        val profile = parse("\uFEFF" + fixtureWireGuard().replace("\n", "\r\n"))
        assertEquals(ConnectionKind.WIREGUARD, profile.kind)
        assertEquals("vpn.example.test:51820", profile.endpoint)
        assertFalse(profile.configuration.contains("Synthetic fixture"))
        assertFalse(profile.toString().contains("PrivateKey"))
        assertEquals(profile.configuration, parse(profile.configuration).configuration)
    }

    @Test fun optionalValuesAndIpv6EndpointAreAccepted() {
        val key = Base64.getEncoder().encodeToString(ByteArray(32) { 3 })
        val profile = parse(fixtureWireGuard().replace("vpn.example.test:51820", "[2001:db8::1]:443")
            .replace("PersistentKeepalive = 25", "PersistentKeepalive = off\nPresharedKey = $key"))
        assertEquals("[2001:db8::1]:443", profile.endpoint)
    }

    @Test fun windscribeShapedConfigurationWithPresharedKeyUsesGenericImport() {
        // Invented values matching documented fields, not an observed Windscribe export.
        val preshared = Base64.getEncoder().encodeToString(ByteArray(32) { 7 })
        val profile = parse(fixtureWireGuard()
            .replace("Address = 10.2.0.2/32, fd00::2/128", "Address = 10.100.0.2/32")
            .replace("DNS = 10.2.0.1, fd00::1", "DNS = 10.255.255.3")
            .replace("MTU = 1280\n", "")
            .replace("Endpoint = vpn.example.test:51820", "Endpoint = windscribe.example.test:443\nPresharedKey = $preshared"))
        assertEquals(ConnectionKind.WIREGUARD, profile.kind)
        assertEquals("windscribe.example.test:443", profile.endpoint)
        assertTrue(profile.configuration.contains("PresharedKey = $preshared"))
        assertFalse(profile.toString().contains(preshared))
        assertEquals(profile.configuration, parse(profile.configuration).configuration)
    }

    @Test fun unsupportedOptionsScriptsAndExtraPeersAreRejectedNotDropped() {
        listOf("PreUp", "PostUp", "PreDown", "PostDown", "SaveConfig", "Table", "ListenPort", "FwMark", "Unknown")
            .forEach { rejects(fixtureWireGuard().replace("MTU = 1280", "$it = secret-should-not-leak"), ConnectionImportFailure.Category.OPTION) }
        rejects(fixtureWireGuard() + "\n[Peer]\n", ConnectionImportFailure.Category.PEERS)
        rejects(fixtureWireGuard().replace("[Peer]", "[Unknown]"), ConnectionImportFailure.Category.OPTION)
        val error = assertThrows(ConnectionImportFailure::class.java) { parse(fixtureWireGuard() + "\n[Peer]\n") }
        assertEquals("This first importer supports exactly one WireGuard peer.", error.message)
    }

    @Test fun missingDuplicateAndMalformedFieldsStopImport() {
        val original = fixtureWireGuard()
        listOf(
            original.replace("MTU = 1280", "MTU = 1280\nMTU = 1500"),
            original.replace("[Interface]", "[Interface]\n[Interface]"),
            original.replace("PrivateKey = ", "PrivateKey = bad"),
            original.replace("Address = 10.2.0.2/32, fd00::2/128", "Address = hostname.test/32"),
            original.replace("10.2.0.2/32", "10.2.0.2/33"),
            original.replace("fd00::2/128", "fd00::2/129"),
            original.replace("10.2.0.1", "999.2.0.1"),
            original.replace("DNS = 10.2.0.1, fd00::1", "DNS = lookup.example.test"),
            original.replace("::/0", "::/0,"),
            original.replace("vpn.example.test:51820", "https://secret.example.test:443"),
            original.replace("vpn.example.test:51820", "2001:db8::1:443"),
            original.replace("vpn.example.test:51820", "[fe80::1%wlan0]:443"),
            original.replace("vpn.example.test:51820", "vpn.example.test:0"),
            original.replace("PersistentKeepalive = 25", "PersistentKeepalive = 65536"),
            original.replace("MTU = 1280", "MTU = 1"),
        ).forEach { rejects(it, ConnectionImportFailure.Category.VALUE) }
    }

    @Test fun importRefusesDnsTheNativeBackendCannotRouteButKeepsStoredProfilesReadable() {
        val original = fixtureWireGuard()
        listOf(
            original.replace("DNS = 10.2.0.1, fd00::1\n", ""),
            original.replace("AllowedIPs = 0.0.0.0/0, ::/0", "AllowedIPs = 192.0.2.0/24, ::/0"),
            original.replace("AllowedIPs = 0.0.0.0/0, ::/0", "AllowedIPs = 0.0.0.0/0, fd00::2/128"),
            original.replace("Address = 10.2.0.2/32, fd00::2/128", "Address = 10.2.0.2/32"),
            original.replace("DNS = 10.2.0.1, fd00::1", "DNS = 0.0.0.0"),
            original.replace("MTU = 1280", "MTU = 1200"),
        ).forEach { text ->
            val error = assertThrows(ConnectionImportFailure::class.java) { parse(text) }
            assertEquals(ConnectionImportFailure.Category.VALUE, error.category)
            assertFalse(error.message!!.contains("10.2.0.1"))
            // Re-reading an already stored record restores it without import admission.
            assertEquals(ConnectionKind.WIREGUARD, routeProtocols.restore("wireguard", text.toByteArray()).kind)
        }
        // A split tunnel remains importable when its DNS server is routed through the peer.
        val split = parse(original.replace("AllowedIPs = 0.0.0.0/0, ::/0", "AllowedIPs = 10.2.0.0/24, fd00::/64"))
        assertEquals(ConnectionKind.WIREGUARD, split.kind)
        val ipv4Only = parse(original.replace("Address = 10.2.0.2/32, fd00::2/128", "Address = 10.2.0.2/32")
            .replace("DNS = 10.2.0.1, fd00::1", "DNS = 10.2.0.1").replace("MTU = 1280", "MTU = 1200"))
        assertEquals(ConnectionKind.WIREGUARD, ipv4Only.kind)
    }

    @Test fun proxyCredentialsStayOutOfPreviewAndErrors() {
        val profile = parse("http://user:private-password@proxy.example.test:3128")
        assertEquals(ConnectionKind.HTTP_PROXY, profile.kind)
        assertEquals("proxy.example.test:3128", profile.endpoint)
        assertFalse(profile.toString().contains("private-password"))
        assertEquals("[2001:db8::1]:8080", parse("http://[2001:db8::1]:8080/").endpoint)
        listOf("http://proxy.example.test", "http://proxy.example.test:0", "http://proxy.example.test:80/path",
            "http://user@proxy.example.test:80", "http://proxy.example.test:80?q=secret", "http://proxy.example.test:80#secret")
            .forEach { rejects(it, ConnectionImportFailure.Category.VALUE) }
        rejects("https://proxy.example.test:443", ConnectionImportFailure.Category.FORMAT)
    }

    @Test fun boundedReadAndStrictUtf8RefuseBinaryOrOversizedData() {
        assertEquals(CONNECTION_IMPORT_LIMIT, readConnectionImport(ByteArrayInputStream(ByteArray(CONNECTION_IMPORT_LIMIT))).size)
        assertThrows(ConnectionImportFailure::class.java) {
            readConnectionImport(ByteArrayInputStream(ByteArray(CONNECTION_IMPORT_LIMIT + 1)))
        }
        assertThrows(ConnectionImportFailure::class.java) { parseConnectionProfile(byteArrayOf(0xC0.toByte(), 0xAF.toByte())) }
        rejects(fixtureWireGuard() + "\u0000", ConnectionImportFailure.Category.TEXT)
        rejects("x".repeat(CONNECTION_IMPORT_LIMIT + 1), ConnectionImportFailure.Category.SIZE)
    }

    @Test fun namesAreBoundedAndCannotContainHiddenControls() {
        assertTrue(validConnectionName("Japan · Proton"))
        listOf("", " x", "x\n", "x\u202E", "x".repeat(49)).forEach { assertFalse(validConnectionName(it)) }
    }
}
