package net.fstab.tachiai.platform.network

import java.io.IOException
import net.fstab.tachiai.core.RouteConnectAnswer
import net.fstab.tachiai.core.routeConnectAnswer
import org.junit.Assert.*
import org.junit.Test

class RouteRefusalLogTest {
    @Test fun eachReasonProducesOneWarningWithPurposeHostClassAndPort() {
        val lines = mutableListOf<String>()
        val log = RouteRefusalLog(RoutePurpose.PLAYBACK, warn = { lines += it }, info = { fail(it) }, process = { "main" })
        log.refused("NOT_ALLOWED", "image.example.test", 443, 1, false)
        log.refused("BAD_PORT", "example.test", 80, 1, false)
        log.refused("AUTH", "example.test", 443, 1, false)
        log.refused("MALFORMED", "", 0, 1, false)
        log.refused("CAPACITY", "", 0, 1, false)
        assertEquals(listOf(
            "ROUTE_REFUSED process=MAIN purpose=PLAYBACK reason=NOT_ALLOWED hostClass=OTHER port=443 count=1",
            "ROUTE_REFUSED process=MAIN purpose=PLAYBACK reason=BAD_PORT hostClass=OTHER port=80 count=1",
            "ROUTE_REFUSED process=MAIN purpose=PLAYBACK reason=AUTH hostClass=OTHER port=443 count=1",
            "ROUTE_REFUSED process=MAIN purpose=PLAYBACK reason=MALFORMED count=1",
            "ROUTE_REFUSED process=MAIN purpose=PLAYBACK reason=CAPACITY count=1",
        ), lines)
    }

    @Test fun credentialFreeChallengeIsInformationalNotARefusal() {
        val warnings = mutableListOf<String>(); val infos = mutableListOf<String>()
        RouteRefusalLog(RoutePurpose.ABEMA_GUEST, warn = { warnings += it }, info = { infos += it }, process = { "main" })
            .refused("AUTH_CHALLENGE", "abema.tv", 443, 1, false)
        assertEquals(emptyList<String>(), warnings)
        assertEquals(listOf("ROUTE_CHALLENGED process=MAIN purpose=ABEMA_GUEST reason=AUTH_CHALLENGE hostClass=ABEMA_PROVIDER port=443 count=1"), infos)
    }

    @Test fun collapsedRepeatsAreOneSummaryWithTheirCount() {
        assertEquals("ROUTE_REFUSED process=MAIN purpose=ABEMA_GUEST reason=NOT_ALLOWED hostClass=OTHER port=443 count=12 collapsed=true",
            routeRefusalLine("main", RoutePurpose.ABEMA_GUEST, "NOT_ALLOWED", "192.0.2.1", 443, 12, true))
        assertEquals("ROUTE_REFUSED process=UNKNOWN purpose=UNSPECIFIED reason=UNKNOWN count=1",
            routeRefusalLine("unknown", null, "anything else", "", 70_000, 0, false))
    }

    @Test fun unsafeHostTextNeverReachesTheLog() {
        for (host in listOf("example.test/path?token=secret", "user:secret@example.test", "Example.Test",
            "example.test secret", "a".repeat(254), "example.test\nsecret")) {
            val line = routeRefusalLine("main", RoutePurpose.PLAYBACK, "NOT_ALLOWED", host, 443, 1, false)
            assertFalse(line, line.contains("hostClass="))
            assertFalse(line.contains("secret")); assertFalse(line.contains("token")); assertFalse(line.contains("Example"))
        }
    }

    @Test fun theLineNamesTheHostsClassNeverTheHost() {
        for ((host, hostClass) in listOf(
            "abema.tv" to "ABEMA_PROVIDER", "auth.abema.tv" to "ABEMA_PROVIDER", "api.abema.io" to "ABEMA_PROVIDER",
            "api.p-c3-e.abema-tv.com" to "ABEMA_PROVIDER", "license.p-c3-e.abema-tv.com" to "ABEMA_PROVIDER",
            "vod-abematv.akamaized.net" to "ABEMA_CDN", "ds-glb-linear-abematv.akamaized.net" to "ABEMA_CDN",
            "id.twitch.tv" to "TWITCH_PROVIDER", "api.twitch.tv" to "TWITCH_PROVIDER", "gql.twitch.tv" to "TWITCH_PROVIDER",
            "video-edge-abc123.ttvnw.net" to "TWITCH_CDN", "ttvnw.net" to "TWITCH_CDN",
            "static.twitchcdn.net" to "TWITCH_CDN", "dgeft87wbj63p.cloudfront.net" to "TWITCH_CDN",
            // Suffix spoofing, unlisted and multi-tenant names.
            "evilabema.tv" to "OTHER", "abema.tv.example.test" to "OTHER", "evilabema-tv.com" to "OTHER",
            "x.vod-abematv.akamaized.net" to "OTHER", "evilttvnw.net" to "OTHER", "www.twitch.tv" to "OTHER",
            "d12345678.cloudfront.net" to "OTHER", "example.test" to "OTHER",
            // IP literals.
            "192.0.2.1" to "OTHER", "2001:db8::1" to "OTHER", "::1" to "OTHER",
            // No valid host.
            "" to null, "abema.tv/path" to null, "ABEMA.TV" to null,
        )) {
            val line = routeRefusalLine("main", RoutePurpose.PLAYBACK, "NOT_ALLOWED", host, 443, 1, false)
            val field = hostClass?.let { " hostClass=$it" } ?: ""
            assertEquals(host, "ROUTE_REFUSED process=MAIN purpose=PLAYBACK reason=NOT_ALLOWED$field port=443 count=1", line)
            if (host.isNotEmpty()) assertFalse(line, line.contains(host))
        }
    }

    @Test fun loggingFailureNeverReachesTheBridge() {
        RouteRefusalLog(RoutePurpose.PLAYBACK, warn = { throw IllegalStateException("log unavailable") }, process = { "main" })
            .refused("NOT_ALLOWED", "example.test", 443, 1, false)
        RouteRefusalLog(RoutePurpose.PLAYBACK, warn = {}, process = { throw IllegalStateException("no process") })
            .refused("NOT_ALLOWED", "example.test", 443, 1, false)
        RouteRefusalLog(RoutePurpose.PLAYBACK, warn = {}, info = { throw IllegalStateException("log unavailable") },
            process = { "main" }).refused("AUTH_CHALLENGE", "example.test", 443, 1, false)
        assertEquals("RouteRefusalLog(secrets hidden)", RouteRefusalLog(RoutePurpose.PLAYBACK, warn = {}).toString())
    }

    // How RoutedHttpsConnection's failure record reads our own route's answer
    // to CONNECT: the status from OkHttp's own exception, classed by the core.
    private fun answer(error: Throwable) = routeConnectStatus(error)?.let(::routeConnectAnswer)

    @Test fun onlyOkHttpsOwnRouteConnectRefusalIsRecognized() {
        assertEquals(RouteConnectAnswer.REFUSED, answer(IOException("Unexpected response code for CONNECT: 403")))
        assertEquals(RouteConnectAnswer.REFUSED, answer(IOException("Unexpected response code for CONNECT: 400")))
        for (error in listOf(IOException("Unexpected response code for CONNECT: 502"),
            IOException("Unexpected response code for CONNECT: 407"), IOException("Failed to authenticate with proxy"),
            java.net.SocketException("Unexpected response code for CONNECT: 403"), IOException(), IllegalStateException("403")))
            assertNotEquals(RouteConnectAnswer.REFUSED, answer(error))
    }

    @Test fun onlyOkHttpsOwnRouteDialFailureIsRecognized() {
        assertEquals(RouteConnectAnswer.UNAVAILABLE, answer(IOException("Unexpected response code for CONNECT: 502")))
        for (error in listOf(IOException("Unexpected response code for CONNECT: 403"),
            IOException("Unexpected response code for CONNECT: 503"), IOException("Unexpected response code for CONNECT: 5020"),
            java.net.SocketException("Unexpected response code for CONNECT: 502"), IOException(), IllegalStateException("502")))
            assertNotEquals(RouteConnectAnswer.UNAVAILABLE, answer(error))
    }
}
