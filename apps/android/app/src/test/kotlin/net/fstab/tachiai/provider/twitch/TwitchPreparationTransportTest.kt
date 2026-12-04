package net.fstab.tachiai.provider.twitch

import java.io.IOException
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import javax.net.ssl.SSLHandshakeException
import net.fstab.tachiai.platform.media.NativeFailureStage
import net.fstab.tachiai.platform.media.NativePlaybackDiagnosticSnapshot
import net.fstab.tachiai.platform.media.NativePlaybackTransportFailure
import net.fstab.tachiai.platform.network.ProviderTransportEvidence
import net.fstab.tachiai.platform.network.ProviderTransportException
import net.fstab.tachiai.platform.network.ProviderTransportExceptionKind
import net.fstab.tachiai.platform.network.ProviderTransportFailure
import net.fstab.tachiai.platform.network.ProviderTransportPhase
import net.fstab.tachiai.presentation.FeedAutoRecoveryDecision
import net.fstab.tachiai.presentation.FeedAutoRecoveryState
import net.fstab.tachiai.presentation.FeedRecoveryAction
import net.fstab.tachiai.presentation.PrototypeFailureReason
import net.fstab.tachiai.presentation.PrototypeFeedFailure
import net.fstab.tachiai.presentation.recoveryAction
import net.fstab.tachiai.presentation.routeSwitchWanted
import net.fstab.tachiai.platform.diagnostics.FailureReporter
import net.fstab.tachiai.platform.media.NativePlaybackBudget
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.presentation.ProviderId
import net.fstab.tachiai.provider.catalog.CatalogFailure
import net.fstab.tachiai.provider.catalog.CatalogIntent
import net.fstab.tachiai.provider.catalog.CatalogResource
import net.fstab.tachiai.provider.catalog.CatalogResult
import net.fstab.tachiai.provider.twitch.catalog.*
import java.util.UUID
import org.junit.Assert.*
import org.junit.Test

// #271 (PR #732): Twitch preparation requests that never reached Twitch.
class TwitchPreparationTransportTest {
    private fun carrier(failure: ProviderTransportFailure, phase: ProviderTransportPhase = ProviderTransportPhase.UNKNOWN,
        cancelled: Boolean = false) = ProviderTransportException(ProviderTransportEvidence(failure, phase, cancelled,
            ProviderTransportExceptionKind.CONNECT))

    @Test fun `only pre-response route availability failures are classified`() {
        for (error in listOf<Throwable>(carrier(ProviderTransportFailure.CONNECT), carrier(ProviderTransportFailure.DNS),
            carrier(ProviderTransportFailure.TIMEOUT, ProviderTransportPhase.CONNECT), ConnectException(),
            UnknownHostException(), IllegalStateException("wrapped", carrier(ProviderTransportFailure.CONNECT))))
            assertNotNull(error.toString(), twitchPreparationTransport(error))
        for (error in listOf<Throwable>(IOException("Playback connection ended"), SSLHandshakeException("tls"),
            SocketTimeoutException(), carrier(ProviderTransportFailure.TIMEOUT, ProviderTransportPhase.RESPONSE),
            carrier(ProviderTransportFailure.CONNECT, cancelled = true), carrier(ProviderTransportFailure.TLS),
            IllegalStateException("Playback authorization ended")))
            assertNull(error.toString(), twitchPreparationTransport(error))
    }

    @Test fun `provider HTTP and sign-in refusals keep their own failure`() {
        assertTrue(twitchPreparationNetworkFailure(null))
        assertTrue(twitchPreparationNetworkFailure(PrototypeFeedFailure(PrototypeFailureReason.NETWORK_FAILED)))
        for (refusal in listOf(PrototypeFeedFailure(PrototypeFailureReason.LOGIN_REJECTED),
            PrototypeFeedFailure(PrototypeFailureReason.LOGIN_EXPIRED),
            PrototypeFeedFailure(PrototypeFailureReason.HTTP_REJECTED, httpStatus = 503),
            PrototypeFeedFailure(PrototypeFailureReason.MEDIA_NOT_FOUND, httpStatus = 404),
            PrototypeFeedFailure(PrototypeFailureReason.NOT_LIVE_YET),
            PrototypeFeedFailure(PrototypeFailureReason.PREPARATION_FAILED)))
            assertFalse(refusal.toString(), twitchPreparationNetworkFailure(refusal))
    }

    @Test fun `a dead route during Twitch retries continues the burst and then switches with Retry`() {
        val evidence = checkNotNull(twitchPreparationTransport(carrier(ProviderTransportFailure.CONNECT)))
        val transport = NativePlaybackTransportFailure(NativeFailureStage.MEDIA_REQUEST_OPEN, 0, evidence)
        val failure = PrototypeFeedFailure(PrototypeFailureReason.NETWORK_FAILED)
        assertEquals(FeedRecoveryAction.RETRY, failure.recoveryAction())
        val state = FeedAutoRecoveryState(); val member = Any()
        // The burst begins with the playing feed's own player failure.
        state.observe(member, NativePlaybackDiagnosticSnapshot(0, 0, false, true, true, 3, 0, null,
            20_000, true, 1, 0, 1, 0, null, null, null), 0)
        assertEquals(FeedAutoRecoveryDecision.SCHEDULED, state.failed(member,
            PrototypeFeedFailure(PrototypeFailureReason.PLAYER_FAILED, playerCode = 2000), transport, true, true, true, 1))
        var now = 1L
        repeat(3) { attempt ->
            now += 10_000; assertNotNull(state.takeDue(now)); now += 1
            // Each retry's preparation fails before Twitch answers: no member yet.
            val decision = state.failed(null, failure, transport, true, true, true, now)
            if (attempt < 2) assertEquals(FeedAutoRecoveryDecision.SCHEDULED, decision)
            else {
                assertEquals(FeedAutoRecoveryDecision.EXHAUSTED, decision)
                assertTrue(routeSwitchWanted(decision, failure, transport, configuredRoutes = 2))
            }
        }
    }

    private class Memory : PrivateSecretStore {
        var bytes: ByteArray? = null
        override fun read(): ByteArray? = bytes?.copyOf()
        override fun write(plaintext: ByteArray) { bytes = plaintext.copyOf() }
    }

    // A configured broadcaster's preparation on a route whose proxy is gone:
    // the saved Twitch connection is valid, but its Helix identity request
    // cannot connect. Returns the feed's failure and the route evidence the
    // viewer observed for it.
    private fun deadRoutePreparation(open: (java.net.URL) -> javax.net.ssl.HttpsURLConnection =
        { throw java.net.ConnectException("Synthetic dead route") }): Pair<PrototypeFeedFailure, ProviderTransportEvidence?> {
        val id = UUID.randomUUID().toString()
        val store = TwitchCatalogGrantStore(Memory(), id, wallMs = { 1_000_000L })
        store.commitConnection(store.beginConnection(), TwitchCatalogReplacement(
            TwitchCatalogCredentials("saved-access", "saved-refresh", 7_200_000L),
            TwitchCatalogValidation("9000", setOf(TWITCH_CATALOG_SCOPE), 7_200_000L), 7_200_000L))!!
        val session = TwitchCatalogSession(store, { object : TwitchCatalogTransport {
            override fun device(): DeviceAuthResponse = error("No consent")
            override fun poll(deviceCode: String): DeviceAuthResponse = error("No polling")
            override fun validate(accessToken: String) = DeviceAuthResponse(200, mapOf("client_id" to SMART_TV_TWITCH_CLIENT_ID,
                "user_id" to "9000", "scopes" to listOf(TWITCH_CATALOG_SCOPE), "expires_in" to 7200))
            override fun refresh(refreshToken: String): DeviceAuthResponse = error("No refresh")
            override fun close() = Unit
        } }, { 1_000_000L }, { 10_000L })
        val catalog = TwitchProviderCatalog(id, session, { gate ->
            TwitchHelixHttpTransport(open = open, canRequest = gate)
        }, wallMs = { 1_000_000L })
        var observed: ProviderTransportEvidence? = null
        val diagnostics = FailureReporter({}).withNativeEvidence { _, stage, evidence ->
            assertEquals(NativeFailureStage.MEDIA_REQUEST_OPEN, stage); observed = evidence
        }
        val resource = CatalogResource(ProviderId("twitch"), "broadcaster", "123", CatalogIntent.CHANNEL)
        val feed = configuredTwitchBroadcasterSession(android.content.ContextWrapper(null), resource, { true }, {},
            liveIdentityResolverFactory = { catalog }, diagnostics = diagnostics,
            authorization = TwitchSavedAuthorization(Memory(), profile = TwitchAuthorizationProfile.PROVIDER_SMART_TV_LOCAL),
            preparationFactory = { object : TwitchPlaybackPreparation {
                override val acceptanceDeadlineMs = 0L
                override fun canContinue() = true
                override fun checkStored(force: Boolean) = true
                override fun resolve(replay: Boolean, resource: String, onStatus: (String, Int) -> Unit): TwitchPlaybackSource =
                    error("Access must not be requested after the identity request failed")
                override fun close() = Unit
            } })
        feed.prepare(NativePlaybackBudget.continuous({ true }))
        val until = System.nanoTime() + 5_000_000_000L
        while (feed.failure == null && System.nanoTime() < until) Thread.sleep(5)
        return checkNotNull(feed.failure) to observed
    }

    @Test fun `a Helix identity request that never reached Twitch is a retryable network failure`() {
        val (failure, evidence) = deadRoutePreparation()
        assertEquals(PrototypeFailureReason.NETWORK_FAILED, failure.reason)
        assertEquals(FeedRecoveryAction.RETRY, failure.recoveryAction())
        assertEquals(ProviderTransportFailure.CONNECT, evidence?.failure)
    }

    // A stand-in for our loopback route whose upstream proxy died: the route
    // answers every CONNECT with its own 502 (routebridge `serve`).
    private class DeadProxyRoute : AutoCloseable {
        private val server = java.net.ServerSocket(0, 8, java.net.InetAddress.getByName("127.0.0.1"))
        private val worker = Thread {
            while (!server.isClosed) try {
                server.accept().use { socket ->
                    socket.soTimeout = 5_000
                    val input = socket.getInputStream()
                    var tail = 0
                    while (tail != 0x0d0a0d0a) { val next = input.read(); if (next < 0) break; tail = (tail shl 8) or next }
                    socket.getOutputStream().write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".toByteArray())
                }
            } catch (_: IOException) { }
        }.apply { isDaemon = true; start() }
        private val client = okhttp3.OkHttpClient.Builder()
            .proxy(java.net.Proxy(java.net.Proxy.Type.HTTP, java.net.InetSocketAddress("127.0.0.1", server.localPort))).build()
        fun open(url: java.net.URL): javax.net.ssl.HttpsURLConnection =
            net.fstab.tachiai.platform.network.RoutedHttpsConnection(url, client, { true })
        override fun close() {
            server.close(); worker.join(5_000)
            client.dispatcher.executorService.shutdownNow(); client.connectionPool.evictAll()
        }
    }

    // The device's failure: the identity request goes through our route, whose
    // proxy process was killed, so the route answers CONNECT with 502.
    @Test fun `a Helix identity request through a route whose proxy died is a retryable network failure`() {
        DeadProxyRoute().use { route ->
            val (failure, evidence) = deadRoutePreparation(route::open)
            assertEquals(PrototypeFailureReason.NETWORK_FAILED, failure.reason)
            assertEquals(FeedRecoveryAction.RETRY, failure.recoveryAction())
            assertEquals(ProviderTransportFailure.CONNECT, evidence?.failure)
            assertTrue(checkNotNull(evidence).proxyPresent)
        }
    }

    @Test fun `a Twitch catalog failure keeps its own reason unless it never reached Twitch`() {
        assertEquals(PrototypeFailureReason.NETWORK_FAILED, twitchCatalogFeedFailure(CatalogResult.Failure(CatalogFailure.TEMPORARY,
            null, ProviderTransportEvidence(ProviderTransportFailure.CONNECT))))
        // Twitch answering, or no route evidence, keeps the catalog's own reason.
        assertEquals(PrototypeFailureReason.CATALOG_UNAVAILABLE, twitchCatalogFeedFailure(CatalogResult.Failure(CatalogFailure.TEMPORARY)))
        assertEquals(PrototypeFailureReason.CATALOG_UNAVAILABLE, twitchCatalogFeedFailure(CatalogResult.Failure(CatalogFailure.TEMPORARY,
            null, ProviderTransportEvidence(ProviderTransportFailure.TLS, ProviderTransportPhase.TLS))))
        assertEquals(PrototypeFailureReason.CATALOG_CONNECTION_REQUIRED,
            twitchCatalogFeedFailure(CatalogResult.Failure(CatalogFailure.ACCESS_REQUIRED)))
    }

    // The device run: two Twitch feeds on a route whose proxy died. Each
    // retry's identity request fails before Twitch answers, so the burst
    // continues and, once exhausted, the feeds move to the next route.
    @Test fun `a configured broadcaster on a dead route spends its retry burst and then switches routes`() {
        val state = FeedAutoRecoveryState(); val member = Any()
        state.observe(member, NativePlaybackDiagnosticSnapshot(0, 0, false, true, true, 3, 0, null,
            20_000, true, 1, 0, 1, 0, null, null, null), 0)
        val playing = NativePlaybackTransportFailure(NativeFailureStage.MEDIA_REQUEST_OPEN, 0,
            ProviderTransportEvidence(ProviderTransportFailure.CONNECT))
        assertEquals(FeedAutoRecoveryDecision.SCHEDULED, state.failed(member,
            PrototypeFeedFailure(PrototypeFailureReason.PLAYER_FAILED, playerCode = 2000), playing, true, true, true, 1))
        var now = 1L
        repeat(3) { attempt ->
            now += 10_000; assertNotNull(state.takeDue(now)); now += 1
            val (failure, evidence) = deadRoutePreparation()
            val transport = evidence?.let { NativePlaybackTransportFailure(NativeFailureStage.MEDIA_REQUEST_OPEN, 0, it) }
            val decision = state.failed(null, failure, transport, true, true, true, now)
            if (attempt < 2) assertEquals("retry ${attempt + 1}", FeedAutoRecoveryDecision.SCHEDULED, decision)
            else {
                assertEquals(FeedAutoRecoveryDecision.EXHAUSTED, decision)
                assertTrue(routeSwitchWanted(decision, failure, transport, configuredRoutes = 2))
            }
        }
    }
}
