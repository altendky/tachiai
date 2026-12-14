package net.fstab.tachiai.platform.network

import androidx.media3.common.C
import java.io.BufferedInputStream
import java.io.FilterInputStream
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.CopyOnWriteArrayList
import javax.net.SocketFactory
import javax.net.ssl.SSLSocket
import okhttp3.Authenticator
import okhttp3.Credentials
import okhttp3.Call
import okhttp3.EventListener
import okhttp3.OkHttpClient
import okhttp3.ResponseBody.Companion.asResponseBody
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.ResponseBody
import okhttp3.Response
import okhttp3.Protocol
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import okio.ForwardingSource
import okio.buffer
import org.junit.Assert.*
import org.junit.Test
import net.fstab.tachiai.core.routedRequestLimits
import net.fstab.tachiai.platform.media.*
import net.fstab.tachiai.presentation.*
import net.fstab.tachiai.provider.abema.*
import net.fstab.tachiai.provider.catalog.*

// Real TCP CONNECT and TLS, but deliberately no provider endpoint, account,
// imported file or native tunnel. Native bridge/WireGuard have separate tests.
class RoutedHttpsConnectionTest {
    private val username = "fixture_local_user"
    private val password = "fixture_local_password"
    private val realm = "fixture_local_realm"
    private val url = URL("https://127.0.0.1/fixture?token=synthetic")

    private class SetupAlarm {
        val now = AtomicLong(1_000)
        val closes = AtomicInteger()
        val scheduled = AtomicReference<(() -> Unit)?>()
        fun create(cancel: () -> Unit) = MediaResponseSetupDeadline(cancel, now::get, { delay, action ->
            assertEquals(routedRequestLimits().mediaSetupMs.toLong(), delay); scheduled.set(action)
            AutoCloseable { closes.incrementAndGet() }
        })
        fun fire() { now.set(31_000); checkNotNull(scheduled.get()).invoke() }
    }

    @Test fun mediaOptInReplacesWholeCallDeadlineWithBoundedSetupAndDoesNotCancelAcceptedBody() {
        for (media in listOf(false, true)) {
            val alarm = SetupAlarm(); val timeout = AtomicLong(-1); val call = AtomicReference<Call>()
            val client = OkHttpClient.Builder().addInterceptor { chain ->
                timeout.set(chain.call().timeout().timeoutNanos()); call.set(chain.call())
                Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(200).message("fixture")
                    .body("ok".toResponseBody()).build()
            }.build()
            val connection = RoutedHttpsConnection(url, client, { true },
                allowProgressingMediaBody = true, setupDeadlineFactory = alarm::create)
            try {
                if (media) connection.requestProgressingBody()
                assertEquals(200, connection.responseCode)
                val input = connection.inputStream
                if (media) {
                    connection.acceptProgressingBody()
                    assertEquals(1, alarm.closes.get())
                    alarm.fire() // Even an already queued alarm cannot cancel an accepted body.
                    assertFalse(call.get().isCanceled())
                } else assertNull(alarm.scheduled.get())
                assertEquals(TimeUnit.MILLISECONDS.toNanos(if (media) 0L else routedRequestLimits().callMs.toLong()), timeout.get())
                assertEquals('o'.code, input.read()); assertEquals('k'.code, input.read()); assertEquals(-1, input.read())
            } finally { connection.disconnect() }
            assertEquals(if (media) 1 else 0, alarm.closes.get())
        }
    }

    @Test fun defaultFacadeRefusesMediaPolicyAndMediaOptInCannotBeAddedAfterDispatch() {
        val ordinary = RoutedHttpsConnection(url, OkHttpClient(), { true })
        assertThrows(IllegalStateException::class.java) { ordinary.requestProgressingBody() }
        ordinary.disconnect()
        ProxyFixture().use { fixture ->
            val connection = RoutedHttpsConnection(url, fixture.client(), { true }, allowProgressingMediaBody = true)
            assertEquals(200, connection.responseCode)
            assertThrows(IllegalStateException::class.java) { connection.requestProgressingBody() }
            connection.disconnect()
        }
    }

    @Test fun mediaSetupAlarmCancelsBlockedHeadersAndReportsTimeoutRatherThanOwnerCancellation() {
        ProxyFixture(blockHeaders = true).use { fixture ->
            val alarm = SetupAlarm()
            val connection = RoutedHttpsConnection(url, fixture.client(), { true },
                allowProgressingMediaBody = true, setupDeadlineFactory = alarm::create)
            connection.requestProgressingBody(); assertTrue(connection.observeFailures { })
            val caught = AtomicReference<Throwable?>()
            val worker = Thread { try { connection.responseCode } catch (error: Throwable) { caught.set(error) } }
            try {
                worker.start(); assertTrue(fixture.requestReceived.await(3, TimeUnit.SECONDS))
                alarm.fire(); worker.join(3000)
                assertFalse(worker.isAlive)
                val error = caught.get() as ProviderTransportException
                assertEquals(ProviderTransportFailure.TIMEOUT, error.evidence.failure)
                assertFalse(error.evidence.localCancellationRequested); assertNull(error.cause)
                assertEquals(RoutedHttpsFailureCategory.SOCKET_TIMEOUT, connection.failureDiagnostic?.category)
                assertFalse(checkNotNull(connection.failureDiagnostic).localCancellationRequested)
                assertEquals(1, alarm.closes.get())
            } finally { connection.disconnect(); worker.join(3000) }
        }
    }

    @Test fun mediaBodyMustBeAcceptedBeforeSetupDeadlineEvenWhenAlarmExecutionIsDelayed() {
        ProxyFixture().use { fixture ->
            val alarm = SetupAlarm()
            val connection = RoutedHttpsConnection(url, fixture.client(), { true },
                allowProgressingMediaBody = true, setupDeadlineFactory = alarm::create)
            connection.requestProgressingBody()
            try {
                assertEquals(200, connection.responseCode); connection.inputStream
                alarm.now.set(31_000)
                val error = assertThrows(ProviderTransportException::class.java) { connection.acceptProgressingBody() }
                assertEquals(ProviderTransportFailure.TIMEOUT, error.evidence.failure)
                assertFalse(error.evidence.localCancellationRequested); assertNull(error.cause)
                assertEquals(1, alarm.closes.get())
            } finally { connection.disconnect() }
        }
    }

    @Test fun acceptedMediaStillHasReadTimeoutAndItsSetupAlarmIsAlreadyReleased() {
        ProxyFixture(slowBody = true).use { fixture ->
            val alarm = SetupAlarm()
            val connection = RoutedHttpsConnection(url, fixture.client(), { true },
                allowProgressingMediaBody = true, setupDeadlineFactory = alarm::create)
            connection.readTimeout = 500; connection.requestProgressingBody()
            try {
                assertEquals(200, connection.responseCode)
                val input = connection.inputStream; connection.acceptProgressingBody()
                assertEquals(1, alarm.closes.get())
                val error = assertThrows(ProviderTransportException::class.java) { input.read() }
                assertEquals(ProviderTransportFailure.TIMEOUT, error.evidence.failure)
                assertEquals(ProviderTransportPhase.RESPONSE, error.evidence.phase)
                assertFalse(error.evidence.localCancellationRequested)
            } finally { connection.disconnect() }
        }
    }

    @Test fun disconnectReleasesPendingMediaSetupAlarmWithoutTurningCancellationIntoTimeout() {
        ProxyFixture(blockHeaders = true).use { fixture ->
            val alarm = SetupAlarm()
            val connection = RoutedHttpsConnection(url, fixture.client(), { true },
                allowProgressingMediaBody = true, setupDeadlineFactory = alarm::create)
            connection.requestProgressingBody()
            val caught = AtomicReference<Throwable?>()
            val worker = Thread { try { connection.responseCode } catch (error: Throwable) { caught.set(error) } }
            try {
                worker.start(); assertTrue(fixture.requestReceived.await(3, TimeUnit.SECONDS))
                connection.disconnect(); alarm.fire(); worker.join(3000)
                assertFalse(worker.isAlive)
                assertEquals(ProviderTransportFailure.CANCELLED, providerTransportEvidence(checkNotNull(caught.get())).failure)
                assertEquals(1, alarm.closes.get())
            } finally { connection.disconnect(); worker.join(3000) }
        }
    }

    private inner class ProxyFixture(private val refusal: Boolean = false, private val block: Boolean = false,
        private val redirect: Boolean = false, private val user: String = username,
        private val secret: String = password, private val authRealm: String = realm,
        private val slowBody: Boolean = false, private val blockHeaders: Boolean = false,
        private val originHost: String = "127.0.0.1", private val responseBody: String = "ok",
        private val responseType: String = "text/plain", private val responseStatus: Int = 200,
        private val requestCount: Int = 1, private val connectStatus: Int? = null,
        private val cutBody: Boolean = false) : AutoCloseable {
        private val server = ServerSocket(0, 4, InetAddress.getByName("127.0.0.1"))
        val port get() = server.localPort
        val accepted = CountDownLatch(1)
        val requestReceived = CountDownLatch(1)
        val connectHeaders = AtomicReference<List<String>>()
        val originHeaders = AtomicReference<List<String>>()
        val originRequests = AtomicInteger()
        val body = AtomicReference<ByteArray>()
        val outbound = CopyOnWriteArrayList<InetSocketAddress>()
        val observeBodyRead = AtomicBoolean()
        val bodyReadStarted = CountDownLatch(1)
        val cancelledBodyRead = CountDownLatch(1)
        val releaseCancelledBodyRead = CountDownLatch(1)
        val responseBodyCloses = AtomicInteger()
        private val current = AtomicReference<Socket?>()
        private val certificate = HeldCertificate.Builder().commonName("route fixture")
            .addSubjectAlternativeName(originHost).build()
        private val serverCertificates = HandshakeCertificates.Builder().heldCertificate(certificate).build()
        private val clientCertificates = HandshakeCertificates.Builder().addTrustedCertificate(certificate.certificate).build()
        private val worker = Thread {
          repeat(requestCount) {
            try {
                val socket = server.accept().also { current.set(it); it.soTimeout = 5_000 }
                val input = BufferedInputStream(socket.getInputStream())
                val headers = readHeaders(input)
                connectHeaders.set(headers)
                accepted.countDown()
                if (block) { while (input.read() >= 0) Unit; return@Thread }
                val authenticated = headers.any { it == "Proxy-Authorization: ${Credentials.basic(user, secret)}" }
                if (refusal || !authenticated) {
                    socket.getOutputStream().write("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"$authRealm\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
                    return@Thread
                }
                if (connectStatus != null) {
                    socket.getOutputStream().write("HTTP/1.1 $connectStatus Fixture\r\nConnection: close\r\nContent-Length: 0\r\n\r\n".toByteArray())
                    return@Thread
                }
                assertEquals("CONNECT $originHost:443 HTTP/1.1", headers.first())
                socket.getOutputStream().write("HTTP/1.1 200 Connection Established\r\n\r\n".toByteArray())
                val tls = serverCertificates.sslSocketFactory().createSocket(socket, originHost, socket.port, true) as SSLSocket
                current.set(tls)
                tls.useClientMode = false
                tls.startHandshake()
                val originInput = BufferedInputStream(tls.getInputStream())
                val origin = readHeaders(originInput)
                originHeaders.set(origin)
                originRequests.incrementAndGet()
                requestReceived.countDown()
                val length = origin.firstOrNull { it.startsWith("Content-Length:", true) }?.substringAfter(':')?.trim()?.toInt() ?: 0
                val received = ByteArray(length)
                var offset = 0
                while (offset < length) { val count = originInput.read(received, offset, length - offset); if (count < 0) throw IOException(); offset += count }
                body.set(received)
                if (blockHeaders) { while (originInput.read() >= 0) Unit; return@Thread }
                val response = if (redirect) "HTTP/1.1 302 Found\r\nLocation: https://other.example/never\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    else "HTTP/1.1 $responseStatus ${if (responseStatus == 200) "OK" else "Fixture"}\r\nContent-Type: $responseType\r\nContent-Length: ${responseBody.toByteArray().size + if (cutBody) 10 else 0}\r\nConnection: close\r\n\r\n" + if (slowBody) "" else responseBody
                tls.getOutputStream().write(response.toByteArray())
                tls.getOutputStream().flush()
                if (slowBody) while (originInput.read() >= 0) { /* Wait for the cancelled client to close. */ }
            } catch (_: IOException) {
                // Expected for bad certificates, cancellation and close. The
                // test asserts the client's result instead of treating this as success.
            } finally { current.getAndSet(null)?.close() }
          }
        }.apply { isDaemon = true; start() }

        fun client(trusted: Boolean = true): OkHttpClient {
            val builder = OkHttpClient.Builder()
                .proxy(Proxy(Proxy.Type.HTTP, InetSocketAddress("127.0.0.1", port)))
                .dns { hostname ->
                    check(hostname == "127.0.0.1") { "Owned fixture refuses external DNS" }
                    listOf(InetAddress.getByName("127.0.0.1"))
                }
                .socketFactory(object : SocketFactory() {
                    override fun createSocket(): Socket = object : Socket() {
                        override fun getInputStream() = object : FilterInputStream(super.getInputStream()) {
                            private fun <T> observed(read: () -> T): T {
                                val watching = observeBodyRead.get()
                                if (watching) bodyReadStarted.countDown()
                                return try { read() } catch (error: IOException) {
                                    if (watching) {
                                        // Keep a genuinely cancelled TCP/TLS read in its
                                        // unwinding phase until the test permits closure.
                                        cancelledBodyRead.countDown()
                                        check(releaseCancelledBodyRead.await(3, TimeUnit.SECONDS))
                                    }
                                    throw error
                                }
                            }
                            override fun read(): Int = observed { `in`.read() }
                            override fun read(bytes: ByteArray, offset: Int, length: Int): Int =
                                observed { `in`.read(bytes, offset, length) }
                        }
                        override fun connect(endpoint: java.net.SocketAddress, timeout: Int) {
                            check(endpoint is InetSocketAddress && endpoint.address?.isLoopbackAddress == true) {
                                "Owned fixture refuses external sockets"
                            }
                            outbound += endpoint
                            super.connect(endpoint, timeout)
                        }
                    }
                    override fun createSocket(host: String, port: Int) = createSocket().apply { connect(InetSocketAddress(host, port)) }
                    override fun createSocket(host: InetAddress, port: Int) = createSocket().apply { connect(InetSocketAddress(host, port)) }
                    override fun createSocket(host: String, port: Int, local: InetAddress, localPort: Int) =
                        createSocket().apply { bind(InetSocketAddress(local, localPort)); connect(InetSocketAddress(host, port)) }
                    override fun createSocket(host: InetAddress, port: Int, local: InetAddress, localPort: Int) =
                        createSocket().apply { bind(InetSocketAddress(local, localPort)); connect(InetSocketAddress(host, port)) }
                })
                .proxyAuthenticator(routeProxyAuthenticator(user, secret, authRealm, port))
                .authenticator(Authenticator.NONE).followRedirects(false).followSslRedirects(false)
                .retryOnConnectionFailure(false)
                .addNetworkInterceptor { chain ->
                    val response = chain.proceed(chain.request())
                    val body = response.body
                    val source = object : ForwardingSource(body.source()) {
                        override fun close() { responseBodyCloses.incrementAndGet(); super.close() }
                    }.buffer()
                    response.newBuilder().body(source.asResponseBody(body.contentType(), body.contentLength())).build()
                }
            if (trusted) builder.sslSocketFactory(clientCertificates.sslSocketFactory(), clientCertificates.trustManager)
            return builder.build()
        }

        override fun close() {
            releaseCancelledBodyRead.countDown()
            current.getAndSet(null)?.close(); server.close(); worker.join(3_000)
            assertFalse("Fixture worker must finish", worker.isAlive)
        }
    }

    private fun readHeaders(input: BufferedInputStream): List<String> {
        val result = mutableListOf<String>()
        var total = 0
        while (true) {
            val line = StringBuilder()
            while (true) {
                val value = input.read(); if (value < 0) throw IOException()
                if (++total > 8192) throw IOException()
                if (value == '\n'.code) break
                if (value != '\r'.code) line.append(value.toChar())
            }
            if (line.isEmpty()) return result
            result += line.toString()
        }
    }

    private val channelsJson = "{\"channels\":[{\"id\":\"owned-fixture\",\"name\":\"Owned fixture channel\"}]}"
    private val firstRouteId = "12345678-1234-1234-1234-123456789abc"
    private val secondRouteId = "12345678-1234-1234-1234-123456789abd"

    // Only this fixture client trusts the owned origin certificate. Production
    // TLS policy, provider endpoints and route factories remain unchanged.
    private inner class ChannelStartupNetwork(
        private val first: ProxyFixture, private val second: ProxyFixture,
        private val firstPort: Int = first.port, firstTrusted: Boolean = true,
        private val uncertainFirstCleanup: Boolean = false,
    ) : AutoCloseable {
        private val clients = listOf(first.client(firstTrusted).newBuilder()
            .proxy(Proxy(Proxy.Type.HTTP, InetSocketAddress("127.0.0.1", firstPort))).build(), second.client())
        private val ids = listOf(firstRouteId, secondRouteId)
        private val ports = listOf(firstPort, second.port)
        private val instance = defaultProviderInstances().first().copy(setup = ProviderSetup(
            SourceRouteChoice(SourceRouteMode.SAVED_CONNECTION, firstRouteId, "First owned exit"),
            fallbackRoutes = listOf(SourceRouteChoice(SourceRouteMode.SAVED_CONNECTION, secondRouteId, "Second owned exit"))))
        private val profiles = ids.mapIndexed { index, id -> id to parseConnectionProfile(
            "http://$username:$password@127.0.0.1:${ports[index]}".toByteArray()) }.toMap()
        val pool = captureProviderRoutePool(instance.id, instance.service, { listOf(instance) }) { profiles }
        val progress = CopyOnWriteArrayList<ProviderStartupProgress>()
        val startup = ProviderRouteStartup(pool, elapsed() + 30_000, ::elapsed, { true }, progress::add,
            scheduleDeadline = { _, _ -> AutoCloseable {} })
        val created = CopyOnWriteArrayList<String>()
        val requests = listOf(AtomicInteger(), AtomicInteger())
        val disconnected = listOf(AtomicInteger(), AtomicInteger())
        val closed = listOf(AtomicBoolean(), AtomicBoolean())
        private val failedCleanup = listOf(AtomicBoolean(), AtomicBoolean())

        fun prepare(): ProviderStartupResult<ProviderCatalog> = prepareAbemaChannelCatalogStartup(startup) { owner, attempt ->
            val index = ids.indexOf(owner.choice.connectionId)
            check(index >= 0 && owner.choice.mode == SourceRouteMode.SAVED_CONNECTION)
            assertEquals("127.0.0.1:${ports[index]}", checkNotNull(owner.profile).endpoint)
            if (index == 1) {
                assertTrue("The rejected owner must close before the next candidate exists", closed[0].get())
                assertEquals(requests[0].get(), disconnected[0].get())
                assertFalse(failedCleanup[0].get())
            }
            created += checkNotNull(owner.choice.connectionId)
            val observation = AbemaChannelStartupObservation()
            observation.bindCurrent(attempt::canContinue)
            val catalog = AbemaChannelCatalog(instance.id, canPublish = observation::isCurrent, transportFactory = { gate ->
                val http = AbemaChannelHttpTransport(open = { requested ->
                    assertEquals("https://api.abema.io/v1/channels", requested.toExternalForm())
                    requests[index].incrementAndGet()
                    RoutedHttpsConnection(requested, clients[index], { gate() && observation.isCurrent() }) {
                        disconnected[index].incrementAndGet()
                    }
                }, canRequest = { gate() && observation.isCurrent() }, onFailure = { error ->
                    observation.failure((error as? ProviderTransportFailureCarrier)?.transportFailure)
                })
                object : AbemaChannelTransport {
                    override fun fetch() = http.fetch().also { observation.response(it.status) }
                    override fun cancelActiveRequest() = http.cancelActiveRequest()
                    override fun close() = http.close()
                }
            })
            observation.own { !failedCleanup[index].get() && requests[index].get() == disconnected[index].get() }
            val owned = object : ProviderCatalog by catalog {
                override fun close() {
                    if (!closed[index].compareAndSet(false, true)) return
                    try { catalog.close() } finally {
                        clients[index].dispatcher.cancelAll(); clients[index].connectionPool.evictAll()
                        clients[index].dispatcher.executorService.shutdownNow()
                    }
                    if (index == 0 && uncertainFirstCleanup) {
                        failedCleanup[index].set(true)
                        throw IOException("Owned fixture cleanup remains unconfirmed")
                    }
                }
            }
            AbemaChannelStartupCandidate(owned, observation)
        }

        override fun close() {
            startup.close()
            clients.forEach { it.dispatcher.cancelAll(); it.connectionPool.evictAll(); it.dispatcher.executorService.shutdownNow() }
        }
    }

    private fun elapsed() = System.nanoTime() / 1_000_000
    private fun refusedLoopbackPort() = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { it.localPort }

    @Test fun realChannelsGetUsesSecondExitAfterRefusedFirstConnectionIsCleanedThenStaysThere() {
        ProxyFixture(originHost = "api.abema.io", responseBody = channelsJson, responseType = "application/json").use { first ->
            ProxyFixture(originHost = "api.abema.io", responseBody = channelsJson, responseType = "application/json", requestCount = 2).use { second ->
                val refusedPort = refusedLoopbackPort()
                ChannelStartupNetwork(first, second, firstPort = refusedPort).use { fixture ->
                    val result = fixture.prepare() as ProviderStartupResult.Ready
                    assertEquals(fixture.pool.candidates[1].proof, result.owner.proof)
                    assertEquals(secondRouteId, result.owner.choice.connectionId)
                    assertTrue(fixture.startup.admitted)
                    assertEquals(listOf(firstRouteId, secondRouteId), fixture.created.toList())
                    assertEquals(listOf(1, 1), fixture.requests.map { it.get() })
                    assertEquals(0, first.originRequests.get()); assertEquals(1, second.originRequests.get())
                    val initial = (result.value.browse(CatalogQuery()) as CatalogResult.Value).value
                    assertEquals("owned-fixture", initial.entries.single().resource.identity)
                    assertEquals(1, second.originRequests.get()) // The real first page is consumed directly.
                    val later = (result.value.browse(CatalogQuery()) as CatalogResult.Value).value
                    assertEquals(initial.entries, later.entries)
                    assertEquals(listOf(1, 2), fixture.requests.map { it.get() })
                    assertEquals(2, second.originRequests.get()); assertEquals(0, first.originRequests.get())
                    assertTrue(first.outbound.isNotEmpty())
                    assertTrue(first.outbound.all { it.address.isLoopbackAddress && it.port == refusedPort })
                    assertTrue(second.outbound.all { it.address.isLoopbackAddress && it.port == second.port })
                    assertEquals("GET /v1/channels HTTP/1.1", second.originHeaders.get().first())
                    assertFalse(second.originHeaders.get().any { it.startsWith("Authorization:", true) || it.startsWith("Cookie:", true) || it.startsWith("Proxy-Authorization:", true) })
                    assertEquals(ProviderStartupPhase.SELECTED, fixture.progress.last().phase)
                    assertTrue(fixture.progress.any { it.phase == ProviderStartupPhase.CLEANING && it.ordinal == 1 })
                }
            }
        }
    }

    // #271: a first route whose proxy died answers CONNECT with its own 502;
    // startup walks to the next route, as for a refused connection.
    @Test fun realChannelsGetWalksPastARouteThatCannotReachTheProvider() {
        ProxyFixture(originHost = "api.abema.io", connectStatus = 502).use { first ->
            ProxyFixture(originHost = "api.abema.io", responseBody = channelsJson, responseType = "application/json").use { second ->
                ChannelStartupNetwork(first, second).use { fixture ->
                    val result = fixture.prepare() as ProviderStartupResult.Ready
                    assertEquals(secondRouteId, result.owner.choice.connectionId)
                    assertEquals(listOf(firstRouteId, secondRouteId), fixture.created.toList())
                    assertNull(first.originHeaders.get()); assertEquals(1, second.originRequests.get())
                    assertTrue(fixture.closed[0].get())
                }
            }
        }
    }

    @Test fun realTlsProviderRefusalAndMalformedChannelsNeverReachTheSecondExit() {
        for (mode in 0..2) {
            ProxyFixture(originHost = "api.abema.io", responseBody = if (mode == 2) "not-json" else channelsJson,
                responseType = "application/json", responseStatus = if (mode == 1) 401 else 200).use { first ->
                ProxyFixture(originHost = "api.abema.io", responseBody = channelsJson, responseType = "application/json").use { second ->
                    ChannelStartupNetwork(first, second, firstTrusted = mode != 0).use { fixture ->
                        assertTrue(fixture.prepare() is ProviderStartupResult.Failed)
                        assertEquals(listOf(firstRouteId), fixture.created.toList())
                        assertEquals(1, fixture.requests[0].get()); assertEquals(0, fixture.requests[1].get())
                        assertTrue(second.outbound.isEmpty()); assertNull(second.connectHeaders.get())
                        assertEquals(0, second.originRequests.get()); assertFalse(fixture.startup.admitted)
                        assertTrue(fixture.closed[0].get())
                    }
                }
            }
        }
    }

    @Test fun actualFailedChannelsConnectionWithUncertainCleanupCannotTryTheNextExit() {
        ProxyFixture(originHost = "api.abema.io").use { first ->
            ProxyFixture(originHost = "api.abema.io").use { second ->
                ChannelStartupNetwork(first, second, firstPort = refusedLoopbackPort(), uncertainFirstCleanup = true).use { fixture ->
                    val result = fixture.prepare() as ProviderStartupResult.Failed
                    assertEquals(ProviderStartupFailure.CLEANUP_UNCONFIRMED, result.failure.reason)
                    assertEquals(listOf(firstRouteId), fixture.created.toList())
                    assertEquals(1, fixture.disconnected[0].get()); assertEquals(0, fixture.requests[1].get())
                    assertTrue(second.outbound.isEmpty()); assertEquals(0, second.originRequests.get())
                    assertFalse(fixture.startup.cleanupConfirmed)
                }
            }
        }
    }

    @Test fun cancellingTheActualChannelsConnectionCannotStartAnotherExit() {
        ProxyFixture(block = true, originHost = "api.abema.io").use { first ->
            ProxyFixture(originHost = "api.abema.io").use { second ->
                ChannelStartupNetwork(first, second).use { fixture ->
                    val result = AtomicReference<ProviderStartupResult<ProviderCatalog>?>()
                    val worker = Thread { result.set(fixture.prepare()) }
                    try {
                        worker.start(); assertTrue(first.accepted.await(3, TimeUnit.SECONDS))
                        fixture.startup.cancel(); worker.join(5000)
                        assertFalse(worker.isAlive)
                        assertEquals(ProviderStartupFailure.CANCELLED, (result.get() as ProviderStartupResult.Failed).failure.reason)
                        assertEquals(listOf(firstRouteId), fixture.created.toList())
                        assertEquals(0, fixture.requests[1].get()); assertTrue(second.outbound.isEmpty())
                        assertEquals(0, second.originRequests.get())
                    } finally { fixture.startup.cancel(); worker.join(5000) }
                }
            }
        }
    }

    @Test fun actualConnectKeepsProxyCredentialsOutOfTlsOrigin() {
        ProxyFixture().use { fixture ->
            val connection = RoutedHttpsConnection(url, fixture.client(), { true })
            connection.setRequestProperty("Authorization", "OAuth fixture-origin-token")
            try {
                assertEquals(200, connection.responseCode)
                assertEquals("ok", connection.inputStream.readBytes().decodeToString())
                assertEquals(2L, connection.contentLengthLong)
                assertNotNull(connection.cipherSuite)
                assertTrue(connection.usingProxy())
                assertTrue(fixture.connectHeaders.get().any { it.startsWith("Proxy-Authorization:") })
                val origin = fixture.originHeaders.get()
                assertTrue(origin.contains("Authorization: OAuth fixture-origin-token"))
                assertTrue(origin.contains("Accept-Encoding: identity"))
                assertFalse(origin.any { it.contains(username) || it.contains(password) || it.startsWith("Proxy-Authorization:", true) })
                assertFalse(connection.toString().contains("synthetic"))
            } finally { connection.disconnect() }
        }
    }

    @Test fun actualTlsRejectsUnknownCertificateWithoutAnOriginRequest() {
        ProxyFixture().use { fixture ->
            val connection = RoutedHttpsConnection(url, fixture.client(trusted = false), { true })
            val error = assertThrows(IOException::class.java) { connection.responseCode }
            assertEquals("Routed HTTPS request failed", error.message)
            assertEquals(ProviderTransportFailure.TLS, providerTransportEvidence(error).failure)
            assertFalse(providerTransportEvidence(error).retryableAvailability)
            val evidence = providerTransportEvidence(error)
            assertEquals(ProviderTransportExceptionKind.TLS_HANDSHAKE, evidence.exceptionKind)
            assertEquals(ProviderTransportOperation.TLS, evidence.operation)
            assertTrue(evidence.phaseAvailable); assertTrue(evidence.proxyPresent)
            assertNull(error.cause)
            assertNull(connection.failureDiagnostic)
            assertNull(fixture.originHeaders.get())
            assertTrue(fixture.outbound.isNotEmpty())
            assertTrue("Every socket must remain on this proxy; no port-443 direct attempt", fixture.outbound.all { it.port == fixture.port })
            connection.disconnect()
        }
    }

    @Test fun optInTlsFailureIsClosedAndThrowingObserverCannotChangeSafeExceptionOrFirstSnapshot() {
        ProxyFixture().use { fixture ->
            val connection = RoutedHttpsConnection(url, fixture.client(trusted = false), { true })
            val captured = AtomicReference<RoutedHttpsFailureDiagnostic?>(); val calls = AtomicInteger()
            assertTrue(connection.observeFailures { captured.set(it); calls.incrementAndGet(); error("synthetic private observer") })
            assertFalse(connection.observeFailures { fail("Duplicate observer invoked") })
            val failure = assertThrows(IOException::class.java) { connection.responseCode }
            assertEquals("Routed HTTPS request failed", failure.message); assertNull(failure.cause)
            val diagnostic = checkNotNull(captured.get())
            assertSame(diagnostic, connection.failureDiagnostic)
            assertEquals(RoutedHttpsFailureCategory.TLS_HANDSHAKE, diagnostic.category)
            assertEquals(RoutedHttpsCallPhase.TLS, diagnostic.phase)
            assertTrue(diagnostic.proxyPresent); assertTrue(diagnostic.phaseAvailable)
            assertFalse(diagnostic.localCancellationRequested)
            assertNull(fixture.originHeaders.get())
            assertTrue(fixture.outbound.all { it.port == fixture.port })
            connection.disconnect(); assertThrows(IOException::class.java) { connection.responseCode }
            assertFalse(connection.observeFailures { fail("Late observer invoked") })
            assertSame(diagnostic, connection.failureDiagnostic); assertEquals(1, calls.get())
            for (privateValue in listOf("synthetic", username, password, "127.0.0.1", "https:"))
                assertFalse(diagnostic.toString().contains(privateValue))
        }
    }

    @Test fun refusedConnectRecordsOperationWithoutInventingAnOriginHttpOrAuthenticationCategory() {
        ProxyFixture(refusal = true).use { fixture ->
            val connection = RoutedHttpsConnection(url, fixture.client(), { true })
            assertTrue(connection.observeFailures { })
            val failure = assertThrows(IOException::class.java) { connection.responseCode }
            val diagnostic = checkNotNull(connection.failureDiagnostic)
            assertEquals(RoutedHttpsFailureCategory.IO, diagnostic.category)
            assertEquals(RoutedHttpsCallPhase.CONNECT, diagnostic.phase)
            assertTrue(diagnostic.proxyPresent); assertTrue(diagnostic.phaseAvailable)
            assertFalse(diagnostic.localCancellationRequested)
            assertEquals(ProviderTransportExceptionKind.IO, providerTransportEvidence(failure).exceptionKind)
            assertEquals(ProviderTransportOperation.CONNECT, providerTransportEvidence(failure).operation)
            assertNull(fixture.originHeaders.get()); assertTrue(fixture.outbound.all { it.port == fixture.port })
            connection.disconnect()
        }
    }

    @Test fun ownRouteConnectRefusalIsNamedWithoutChangingCoarseFailure() {
        for (status in listOf(400, 403)) ProxyFixture(connectStatus = status).use { fixture ->
            val connection = RoutedHttpsConnection(url, fixture.client(), { true })
            assertTrue(connection.observeFailures { })
            val failure = assertThrows(IOException::class.java) { connection.responseCode }
            assertEquals(RoutedHttpsFailureCategory.ROUTE_REFUSED, checkNotNull(connection.failureDiagnostic).category)
            val evidence = providerTransportEvidence(failure)
            assertEquals(ProviderTransportExceptionKind.ROUTE_REFUSED, evidence.exceptionKind)
            assertEquals(ProviderTransportFailure.UNKNOWN, evidence.failure)
            assertFalse(evidence.localCancellationRequested); assertFalse(evidence.retryableAvailability)
            assertEquals(ProviderTransportOperation.CONNECT, evidence.operation)
            assertEquals("Route refused connection", failure.message)
            assertNull(fixture.originHeaders.get())
            connection.disconnect()
        }
        // An origin's own 403 is an HTTP response, not a route refusal.
        ProxyFixture(responseStatus = 403).use { fixture ->
            val connection = RoutedHttpsConnection(url, fixture.client(), { true })
            assertEquals(403, connection.responseCode)
            assertNull(connection.failureDiagnostic)
            connection.disconnect()
        }
        // Other CONNECT statuses the route never sends stay generic.
        ProxyFixture(connectStatus = 500).use { fixture ->
            val connection = RoutedHttpsConnection(url, fixture.client(), { true })
            val failure = assertThrows(IOException::class.java) { connection.responseCode }
            val evidence = providerTransportEvidence(failure)
            assertEquals(ProviderTransportExceptionKind.IO, evidence.exceptionKind)
            assertEquals(ProviderTransportFailure.UNKNOWN, evidence.failure); assertFalse(evidence.retryableAvailability)
            assertEquals("Routed HTTPS request failed", failure.message)
            connection.disconnect()
        }
    }

    // #271: the route's 502 is its own dial failure (a dead proxy, VPN or
    // network) before any provider answer: connect evidence of route
    // unavailability, as desktop's dispatcher answer is (D6).
    @Test fun ownRouteDialFailureIsRouteUnavailabilityEvidence() {
        ProxyFixture(connectStatus = 502).use { fixture ->
            val connection = RoutedHttpsConnection(url, fixture.client(), { true })
            assertTrue(connection.observeFailures { })
            val failure = assertThrows(IOException::class.java) { connection.responseCode }
            val diagnostic = checkNotNull(connection.failureDiagnostic)
            assertEquals(RoutedHttpsFailureCategory.IO, diagnostic.category)
            assertEquals(RoutedHttpsCallPhase.CONNECT, diagnostic.phase)
            val evidence = providerTransportEvidence(failure)
            assertEquals(ProviderTransportFailure.CONNECT, evidence.failure)
            assertEquals(ProviderTransportPhase.CONNECT, evidence.phase)
            assertEquals(ProviderTransportOperation.CONNECT, evidence.operation)
            assertTrue(evidence.proxyPresent); assertFalse(evidence.localCancellationRequested)
            assertTrue(evidence.retryableAvailability)
            assertEquals("Routed HTTPS request failed", failure.message); assertNull(failure.cause)
            assertNull(fixture.originHeaders.get())
            connection.disconnect()
        }
        // The provider's own 502 through a working route is an HTTP response.
        ProxyFixture(responseStatus = 502).use { fixture ->
            val connection = RoutedHttpsConnection(url, fixture.client(), { true })
            assertEquals(502, connection.responseCode)
            assertNull(connection.failureDiagnostic)
            connection.disconnect()
        }
        // Without our route's proxy, the same text is no route evidence.
        val direct = RoutedHttpsConnection(url, OkHttpClient.Builder().proxy(Proxy.NO_PROXY).addInterceptor {
            throw IOException("Unexpected response code for CONNECT: 502")
        }.build(), { true })
        val evidence = providerTransportEvidence(assertThrows(IOException::class.java) { direct.responseCode })
        assertEquals(ProviderTransportFailure.UNKNOWN, evidence.failure); assertFalse(evidence.retryableAvailability)
        direct.disconnect()
    }

    @Test fun boundedAdditionalObserverPreservesTheOriginalObserverAndIsolatesBothFailures() {
        ProxyFixture(refusal = true).use { fixture ->
            val connection = RoutedHttpsConnection(url, fixture.client(), { true })
            val first = mutableListOf<RoutedHttpsFailureDiagnostic>()
            val additional = mutableListOf<RoutedHttpsFailureDiagnostic>()
            assertTrue(connection.observeFailures { first += it; error("private first observer") })
            assertTrue(connection.observeAdditionalFailures { additional += it; error("private additional observer") })
            assertFalse(connection.observeAdditionalFailures { fail("Duplicate additional observer") })
            val error = assertThrows(IOException::class.java) { connection.responseCode }
            assertNull(error.cause)
            assertSame(first.single(), additional.single())
            assertSame(first.single(), connection.failureDiagnostic)
            assertFalse(connection.observeAdditionalFailures { fail("Late additional observer") })
            connection.disconnect()
            assertThrows(IOException::class.java) { connection.responseCode }
            assertEquals(1, first.size); assertEquals(1, additional.size)
        }
    }

    @Test fun protocolAndGenericIoRemainDistinctAndRouteInactivityIsNotAnExplicitDisconnect() {
        for (protocol in listOf(false, true)) for (mode in listOf("active", "inactive", "throwing")) {
            val active = AtomicBoolean(true)
            val throwing = AtomicBoolean(false)
            val client = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).addInterceptor {
                if (mode == "inactive") active.set(false)
                if (mode == "throwing") throwing.set(true)
                if (protocol) throw java.net.ProtocolException("private protocol detail")
                else throw IOException("private IO detail")
            }.build()
            val connection = RoutedHttpsConnection(url, client, {
                if (throwing.get()) error("private route activity failure")
                active.get()
            })
            val seen = mutableListOf<RoutedHttpsFailureDiagnostic>()
            assertTrue(connection.observeAdditionalFailures(seen::add))
            val error = assertThrows(IOException::class.java) { connection.responseCode }
            val diagnostic = seen.single()
            assertEquals(if (protocol) RoutedHttpsFailureCategory.PROTOCOL else RoutedHttpsFailureCategory.IO,
                diagnostic.category)
            assertEquals(RoutedHttpsCallPhase.CALL, diagnostic.phase)
            assertTrue(diagnostic.phaseAvailable); assertFalse(diagnostic.proxyPresent)
            assertFalse(diagnostic.localCancellationRequested)
            assertEquals(mode == "inactive", diagnostic.routeInactiveObserved)
            assertEquals(if (mode != "active") ProviderTransportFailure.CANCELLED else ProviderTransportFailure.UNKNOWN,
                providerTransportEvidence(error).failure)
            assertNull(error.cause); assertFalse(diagnostic.toString().contains("private"))
            connection.disconnect()
        }
    }

    @Test fun responseHeaderTimeoutRetainsCompletedRequestWithoutClaimingResponseOrLocalCancellation() {
        ProxyFixture(blockHeaders = true).use { fixture ->
            val connection = RoutedHttpsConnection(url, fixture.client(), { true })
            connection.readTimeout = 1500
            assertTrue(connection.observeFailures { })
            val failure = assertThrows(IOException::class.java) { connection.responseCode }
            assertEquals("Routed HTTPS request failed", failure.message); assertNull(failure.cause)
            val diagnostic = checkNotNull(connection.failureDiagnostic)
            assertEquals(RoutedHttpsFailureCategory.SOCKET_TIMEOUT, diagnostic.category)
            assertEquals(RoutedHttpsCallPhase.REQUEST_HEADERS_COMPLETE, diagnostic.phase)
            val safe = providerTransportEvidence(failure)
            assertEquals(ProviderTransportExceptionKind.SOCKET_TIMEOUT, safe.exceptionKind)
            assertEquals(ProviderTransportOperation.REQUEST_HEADERS_COMPLETE, safe.operation)
            assertTrue(safe.phaseAvailable); assertTrue(safe.proxyPresent)
            assertTrue(diagnostic.phaseAvailable); assertTrue(diagnostic.proxyPresent)
            assertFalse(diagnostic.localCancellationRequested)
            assertNotNull(fixture.originHeaders.get()); assertTrue(fixture.outbound.all { it.port == fixture.port })
            connection.disconnect()
        }
    }

    @Test fun explicitLocalCancellationIsIndependentAndCannotBeRewrittenByCleanupOrLaterRequests() {
        ProxyFixture(block = true).use { fixture ->
            val connection = RoutedHttpsConnection(url, fixture.client(), { true })
            val callbacks = AtomicInteger(); assertTrue(connection.observeFailures { callbacks.incrementAndGet() })
            val caught = AtomicReference<Throwable?>()
            val worker = Thread { try { connection.responseCode } catch (error: Throwable) { caught.set(error) } }
            try {
                worker.start(); assertTrue(fixture.accepted.await(3, TimeUnit.SECONDS))
                connection.disconnect(); worker.join(3000)
                assertFalse(worker.isAlive); assertTrue(caught.get() is IOException)
                assertEquals(ProviderTransportFailure.CANCELLED, providerTransportEvidence(checkNotNull(caught.get())).failure)
                assertFalse(providerTransportEvidence(checkNotNull(caught.get())).retryableAvailability)
                assertTrue(providerTransportEvidence(checkNotNull(caught.get())).localCancellationRequested)
                assertEquals(ProviderTransportOperation.CONNECT, providerTransportEvidence(checkNotNull(caught.get())).operation)
                assertNull(caught.get()?.cause)
                val diagnostic = checkNotNull(connection.failureDiagnostic)
                assertTrue(diagnostic.localCancellationRequested)
                assertFalse(diagnostic.routeInactiveObserved)
                assertEquals(RoutedHttpsCallPhase.CONNECT, diagnostic.phase)
                assertTrue(diagnostic.proxyPresent); assertTrue(diagnostic.phaseAvailable)
                connection.disconnect(); assertThrows(IOException::class.java) { connection.responseCode }
                assertSame(diagnostic, connection.failureDiagnostic); assertEquals(1, callbacks.get())
                assertNull(fixture.originHeaders.get()); assertTrue(fixture.outbound.all { it.port == fixture.port })
            } finally { connection.disconnect(); worker.join(3000) }
        }
    }

    @Test fun optInKeepsAnExistingListenerFactoryAndMarksItsOperationalPhasesUnavailable() {
        ProxyFixture(refusal = true).use { fixture ->
            val factories = AtomicInteger(); val starts = AtomicInteger(); val connects = AtomicInteger(); val failures = AtomicInteger()
            val existing = object : EventListener() {
                override fun callStart(call: Call) { starts.incrementAndGet() }
                override fun connectStart(call: Call, inetSocketAddress: InetSocketAddress, proxy: Proxy) { connects.incrementAndGet() }
                override fun callFailed(call: Call, ioe: IOException) { failures.incrementAndGet() }
            }
            val client = fixture.client().newBuilder().eventListenerFactory { factories.incrementAndGet(); existing }.build()
            val connection = RoutedHttpsConnection(url, client, { true })
            assertTrue(connection.observeFailures { })
            val failure = assertThrows(IOException::class.java) { connection.responseCode }
            val diagnostic = checkNotNull(connection.failureDiagnostic)
            assertFalse(diagnostic.phaseAvailable); assertEquals(RoutedHttpsCallPhase.NOT_STARTED, diagnostic.phase)
            val safe = providerTransportEvidence(failure)
            assertEquals(ProviderTransportOperation.UNKNOWN, safe.operation)
            assertFalse(safe.phaseAvailable); assertTrue(safe.proxyPresent)
            assertEquals(ProviderTransportExceptionKind.IO, safe.exceptionKind)
            assertEquals(RoutedHttpsFailureCategory.IO, diagnostic.category)
            assertEquals(1, factories.get()); assertEquals(1, starts.get()); assertEquals(1, connects.get()); assertEquals(1, failures.get())
            assertTrue(diagnostic.proxyPresent); assertFalse(diagnostic.localCancellationRequested)
            assertNull(fixture.originHeaders.get()); connection.disconnect()
        }
    }

    @Test fun explicitNoProxyAndPreNetworkFailureRemainClosedWithoutDialing() {
        val intercepted = AtomicInteger()
        val client = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).addInterceptor {
            intercepted.incrementAndGet(); throw IOException("synthetic private failure")
        }.build()
        val connection = RoutedHttpsConnection(url, client, { true })
        assertTrue(connection.observeFailures { })
        val failure = assertThrows(IOException::class.java) { connection.responseCode }
        assertNull(failure.cause); assertEquals("Routed HTTPS request failed", failure.message)
        val diagnostic = checkNotNull(connection.failureDiagnostic)
        assertEquals(RoutedHttpsFailureCategory.IO, diagnostic.category)
        assertEquals(RoutedHttpsCallPhase.CALL, diagnostic.phase)
        assertTrue(diagnostic.phaseAvailable); assertFalse(diagnostic.proxyPresent)
        assertFalse(diagnostic.localCancellationRequested); assertEquals(1, intercepted.get())
        connection.disconnect()
    }

    @Test fun fineFailureEvidenceSurvivesWithoutObserverAndNeverParsesSocketMessages() {
        val errors = listOf(
            java.io.EOFException("https://private.example/token") to ProviderTransportExceptionKind.EOF,
            java.net.SocketException("Connection reset private") to ProviderTransportExceptionKind.SOCKET,
            java.net.SocketException("Socket closed private") to ProviderTransportExceptionKind.SOCKET,
            IOException("private IO detail") to ProviderTransportExceptionKind.IO,
        )
        for ((original, kind) in errors) {
            val client = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).addInterceptor { throw original }.build()
            val connection = RoutedHttpsConnection(url, client, { true })
            try {
                val thrown = assertThrows(IOException::class.java) { connection.responseCode }
                val evidence = providerTransportEvidence(thrown)
                assertEquals(ProviderTransportFailure.UNKNOWN, evidence.failure)
                assertEquals(kind, evidence.exceptionKind)
                assertEquals(ProviderTransportOperation.CALL, evidence.operation)
                assertTrue(evidence.phaseAvailable); assertFalse(evidence.proxyPresent)
                assertFalse(evidence.retryableAvailability); assertFalse(evidence.localCancellationRequested)
                assertNull(connection.failureDiagnostic); assertNull(thrown.cause)
                assertFalse(evidence.toString().contains("private"))
                assertFalse(thrown.stackTraceToString().contains("private.example"))
            } finally { connection.disconnect() }
        }
    }

    @Test fun realPreTlsConnectTimeoutHasTypedEvidenceWithoutDiagnosticOptIn() {
        ProxyFixture(block = true).use { fixture ->
            val connection = RoutedHttpsConnection(url, fixture.client(), { true })
            connection.connectTimeout = 500; connection.readTimeout = 500
            try {
                val error = assertThrows(ProviderTransportException::class.java) { connection.responseCode }
                assertEquals(ProviderTransportFailure.TIMEOUT, error.evidence.failure)
                assertEquals(ProviderTransportPhase.CONNECT, error.evidence.phase)
                assertTrue(error.evidence.retryableAvailability)
                assertEquals(ProviderTransportExceptionKind.SOCKET_TIMEOUT, error.evidence.exceptionKind)
                assertEquals(ProviderTransportOperation.CONNECT, error.evidence.operation)
                assertTrue(error.evidence.phaseAvailable); assertTrue(error.evidence.proxyPresent)
                assertNull(connection.failureDiagnostic); assertNull(fixture.originHeaders.get())
            } finally { connection.disconnect() }
        }
    }

    @Test fun actualResponseBodyTimeoutRemainsTypedButCannotRestartTheEstablishedRequest() {
        ProxyFixture(slowBody = true).use { fixture ->
            val connection = RoutedHttpsConnection(url, fixture.client(), { true })
            connection.readTimeout = 500
            assertTrue(connection.observeFailures { })
            try {
                assertEquals(200, connection.responseCode)
                val error = assertThrows(ProviderTransportException::class.java) { connection.inputStream.read() }
                assertEquals(ProviderTransportFailure.TIMEOUT, error.evidence.failure)
                assertEquals(ProviderTransportPhase.RESPONSE, error.evidence.phase)
                assertFalse(error.evidence.retryableAvailability)
                assertEquals(ProviderTransportExceptionKind.SOCKET_TIMEOUT, error.evidence.exceptionKind)
                assertEquals(ProviderTransportOperation.RESPONSE_BODY, error.evidence.operation)
                assertTrue(error.evidence.phaseAvailable); assertTrue(error.evidence.proxyPresent)
                assertEquals(RoutedHttpsFailureCategory.SOCKET_TIMEOUT, checkNotNull(connection.failureDiagnostic).category)
                assertNotNull(fixture.originHeaders.get())
            } finally { connection.disconnect() }
        }
    }

    @Test fun aLiveFeedRecoversFromAConnectionThatBreaksDuringItsBody() {
        for (live in listOf(true, false)) ProxyFixture(cutBody = true).use { fixture ->
            var failure: NativePlaybackTransportFailure? = null
            val source = BoundedMediaRequests(NativePlaybackBudget(120_000, { true }), { true }, { _, _ -> },
                openConnection = { RoutedHttpsConnection(it, fixture.client(), { true }, allowProgressingMediaBody = true,
                    setupDeadlineFactory = SetupAlarm()::create) }, onFailure = { stage, error ->
                    failure = (error as NativeMediaRequestException).transportEvidence?.let { NativePlaybackTransportFailure(stage, 0, it) }
                }).create(C.DATA_TYPE_MEDIA)
            source.openUri(url.toURI())
            assertThrows(IOException::class.java) { while (source.read(ByteArray(8), 0, 8) >= 0) Unit }
            val broken = checkNotNull(failure)
            assertEquals(NativeFailureStage.MEDIA_REQUEST_READ, broken.stage)
            assertEquals(ProviderTransportExceptionKind.PROTOCOL, broken.evidence.exceptionKind)
            assertFalse(broken.evidence.localCancellationRequested)
            val state = FeedAutoRecoveryState(); val member = Any()
            state.observe(member, NativePlaybackDiagnosticSnapshot(0, 0, false, true, true, 3, 0, null,
                20_000, live, 1, 0, 1, 0, null, null, null), 0)
            assertEquals(if (live) FeedAutoRecoveryDecision.SCHEDULED else FeedAutoRecoveryDecision.SKIPPED,
                state.failed(member, PrototypeFeedFailure(PrototypeFailureReason.NETWORK_FAILED), broken, live = live,
                    allowRecovery = true, restoreOffset = true, nowMs = 1))
        }
    }

    @Test fun refusedProxyHasNoDirectFallback() {
        ProxyFixture(refusal = true).use { fixture ->
            val connection = RoutedHttpsConnection(url, fixture.client(), { true })
            assertThrows(IOException::class.java) { connection.responseCode }
            assertTrue(fixture.accepted.await(1, TimeUnit.SECONDS))
            assertNull(fixture.originHeaders.get())
            assertTrue(fixture.outbound.isNotEmpty())
            assertTrue("A refused proxy must never trigger a direct attempt", fixture.outbound.all { it.port == fixture.port })
            connection.disconnect()
        }
    }

    @Test fun disconnectCancelsBlockedConnectAndClosesFutureRequests() {
        ProxyFixture(block = true).use { fixture ->
            val connection = RoutedHttpsConnection(url, fixture.client(), { true })
            val failure = AtomicReference<Throwable?>()
            val worker = Thread { try { connection.responseCode } catch (error: Throwable) { failure.set(error) } }
            worker.start()
            assertTrue(fixture.accepted.await(3, TimeUnit.SECONDS))
            connection.disconnect()
            worker.join(3_000)
            assertFalse(worker.isAlive)
            assertTrue(failure.get() is IOException)
            assertThrows(IOException::class.java) { connection.responseCode }
        }
    }

    @Test fun disconnectWaitsForCancelledBodyReadBeforeClosingResponse() {
        ProxyFixture(slowBody = true).use { fixture ->
            val client = fixture.client()
            val unregisters = AtomicInteger()
            val connection = RoutedHttpsConnection(url, client, { true }) { unregisters.incrementAndGet() }
            assertEquals(200, connection.responseCode)
            val input = connection.inputStream
            fixture.observeBodyRead.set(true)
            val readFailure = AtomicReference<Throwable?>()
            val disconnectFailure = AtomicReference<Throwable?>()
            val streamCloseFailure = AtomicReference<Throwable?>()
            val disconnected = CountDownLatch(1)
            val reader = Thread { try { input.read() } catch (error: Throwable) { readFailure.set(error) } }
            val closer = Thread {
                try { connection.disconnect() } catch (error: Throwable) { disconnectFailure.set(error) }
                finally { disconnected.countDown() }
            }
            val streamCloser = Thread { try { input.close() } catch (error: Throwable) { streamCloseFailure.set(error) } }
            try {
                reader.start()
                assertTrue(fixture.bodyReadStarted.await(3, TimeUnit.SECONDS))
                closer.start()
                assertTrue(fixture.cancelledBodyRead.await(3, TimeUnit.SECONDS))
                streamCloser.start()
                if (disconnected.await(100, TimeUnit.MILLISECONDS)) {
                    assertNull("Concurrent body closure must not fail", disconnectFailure.get())
                    fail("Response closure must wait for its active reader")
                }
            } finally {
                fixture.releaseCancelledBodyRead.countDown()
                reader.join(3_000); closer.join(3_000); streamCloser.join(3_000)
                connection.disconnect()
            }
            assertFalse(reader.isAlive); assertFalse(closer.isAlive); assertFalse(streamCloser.isAlive)
            assertNull("Disconnect must not race the OkHttp body", disconnectFailure.get())
            assertTrue(readFailure.get() is IOException)
            assertNull(streamCloseFailure.get())
            assertEquals(1, fixture.responseBodyCloses.get())
            assertEquals(1, unregisters.get())
            assertThrows(IOException::class.java) { input.read() }
            assertThrows(IOException::class.java) { connection.responseCode }
            input.close(); connection.disconnect()
            assertEquals(1, unregisters.get())
            client.connectionPool.evictAll()
            assertEquals(0, client.connectionPool.connectionCount())
        }
    }

    @Test fun responseOwnershipTimeoutRetainsUnconfirmedConnectionForCleanupRetry() {
        for (interruptClose in listOf(false, true)) ProxyFixture(slowBody = true).use { fixture ->
            val unregisters = AtomicInteger()
            val connection = RoutedHttpsConnection(url, fixture.client(), { true }) { unregisters.incrementAndGet() }
            assertEquals(200, connection.responseCode)
            val input = connection.inputStream
            fixture.observeBodyRead.set(true)
            val failure = AtomicReference<Throwable?>()
            val reader = Thread { try { input.read() } catch (error: Throwable) { failure.set(error) } }
            try {
                reader.start()
                assertTrue(fixture.bodyReadStarted.await(3, TimeUnit.SECONDS))
                val started = System.nanoTime()
                if (interruptClose) Thread.currentThread().interrupt()
                val error = assertThrows(IOException::class.java) { connection.disconnect() }
                assertEquals(interruptClose, Thread.currentThread().isInterrupted)
                val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
                assertEquals("Routed response ownership could not be confirmed", error.message)
                assertTrue("Ownership waiting must be bounded", elapsedMs < 2_000)
                assertEquals(0, unregisters.get())
                assertEquals(0, fixture.responseBodyCloses.get())
                assertThrows(IOException::class.java) { connection.responseCode }
            } finally {
                Thread.interrupted()
                fixture.releaseCancelledBodyRead.countDown()
                reader.join(3_000)
                connection.disconnect()
            }
            assertFalse(reader.isAlive)
            assertTrue(failure.get() is IOException)
            assertEquals(1, fixture.responseBodyCloses.get())
            assertEquals(1, unregisters.get())
            assertThrows(IOException::class.java) { input.read() }
            input.close(); connection.disconnect()
            assertEquals(1, fixture.responseBodyCloses.get())
            assertEquals(1, unregisters.get())
        }
    }

    @Test fun seekCancellationCanCloseResponseOnInterruptedLoaderWithoutLosingInterrupt() {
        for (closeStreamFirst in listOf(true, false)) ProxyFixture().use { fixture ->
            val unregisters = AtomicInteger()
            val connection = RoutedHttpsConnection(url, fixture.client(), { true }) { unregisters.incrementAndGet() }
            assertEquals(200, connection.responseCode)
            val input = connection.inputStream
            try {
                Thread.currentThread().interrupt()
                if (closeStreamFirst) {
                    input.close()
                    assertTrue(Thread.currentThread().isInterrupted)
                }
                connection.disconnect()
                assertTrue(Thread.currentThread().isInterrupted)
                input.close(); connection.disconnect()
                assertTrue(Thread.currentThread().isInterrupted)
                assertEquals(1, fixture.responseBodyCloses.get())
                assertEquals(1, unregisters.get())
            } finally {
                Thread.interrupted()
                connection.disconnect()
            }
        }
    }

    @Test fun interruptedInputAcquisitionStillAllowsConfirmedDisconnect() {
        ProxyFixture().use { fixture ->
            val unregisters = AtomicInteger()
            val connection = RoutedHttpsConnection(url, fixture.client(), { true }) { unregisters.incrementAndGet() }
            assertEquals(200, connection.responseCode)
            try {
                Thread.currentThread().interrupt()
                assertThrows(IOException::class.java) { connection.inputStream }
                assertTrue(Thread.currentThread().isInterrupted)
                connection.disconnect()
                assertTrue(Thread.currentThread().isInterrupted)
                assertEquals(1, fixture.responseBodyCloses.get())
                assertEquals(1, unregisters.get())
            } finally {
                Thread.interrupted()
                connection.disconnect()
            }
        }
    }

    @Test fun interruptedCleanupStillRefusesActualBodyCloseFailure() {
        val refuseClose = AtomicBoolean(true)
        val unregisters = AtomicInteger()
        val body = "fixture".toResponseBody()
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(200).message("fixture")
                .body(object : ResponseBody() {
                    override fun contentType() = body.contentType()
                    override fun contentLength() = body.contentLength()
                    override fun source() = body.source()
                    override fun close() {
                        if (refuseClose.get()) throw IOException("Synthetic close refusal")
                        body.close()
                    }
                }).build()
        }.build()
        val connection = RoutedHttpsConnection(url, client, { true }) { unregisters.incrementAndGet() }
        val input = connection.inputStream
        try {
            Thread.currentThread().interrupt()
            assertThrows(IOException::class.java) { input.close() }
            assertTrue(Thread.currentThread().isInterrupted)
            assertThrows(IOException::class.java) { connection.disconnect() }
            assertTrue(Thread.currentThread().isInterrupted)
            assertEquals(0, unregisters.get())
        } finally {
            Thread.interrupted()
            refuseClose.set(false)
            connection.disconnect()
        }
        assertEquals(1, unregisters.get())
    }

    @Test fun redirectsRemainResponsesAndBodiesAreBoundedBeforeConnecting() {
        ProxyFixture(redirect = true).use { fixture ->
            val connection = RoutedHttpsConnection(url, fixture.client(), { true })
            try {
                assertEquals(302, connection.responseCode)
                assertEquals("https://other.example/never", connection.getHeaderField("Location"))
                assertFalse(connection.instanceFollowRedirects)
            } finally { connection.disconnect() }
        }
        val connection = RoutedHttpsConnection(url, OkHttpClient(), { true })
        connection.requestMethod = "POST"; connection.doOutput = true
        assertThrows(IOException::class.java) { connection.outputStream.write(ByteArray(65 * 1024)) }
        connection.disconnect()
    }

    @Test fun callerCannotInjectProxyCredentialsOrTlsOverrides() {
        val connection = RoutedHttpsConnection(url, OkHttpClient(), { true })
        assertThrows(IllegalArgumentException::class.java) { connection.setRequestProperty("Proxy-Authorization".lowercase(), "fixture") }
        assertThrows(IllegalArgumentException::class.java) { connection.addRequestProperty("Proxy-Authenticate", "fixture") }
        assertThrows(IllegalArgumentException::class.java) { connection.setRequestProperty("Accept", "text/plain\r\nInjected: yes") }
        assertThrows(UnsupportedOperationException::class.java) { connection.hostnameVerifier = javax.net.ssl.HostnameVerifier { _, _ -> true } }
        connection.disconnect()
    }

    @Test fun requestBodyAndHeadersStillReachTheOrigin() {
        ProxyFixture().use { fixture ->
            val connection = RoutedHttpsConnection(url, fixture.client(), { true })
            connection.requestMethod = "POST"; connection.doOutput = true
            connection.setRequestProperty("Content-Type", "application/json")
            connection.setFixedLengthStreamingMode(2)
            connection.outputStream.use { it.write("{}".toByteArray()) }
            try {
                assertEquals(200, connection.responseCode)
                assertArrayEquals("{}".toByteArray(), fixture.body.get())
                assertTrue(fixture.originHeaders.get().first().startsWith("POST /fixture?token=synthetic "))
            } finally { connection.disconnect() }
        }
    }

    @Test fun twoClientsKeepSeparateProxySocketsAndCredentials() {
        ProxyFixture().use { first ->
            ProxyFixture(user = "second_fixture_user", secret = "second_fixture_password", authRealm = "second_fixture_realm").use { second ->
                val firstConnection = RoutedHttpsConnection(url, first.client(), { true })
                val secondConnection = RoutedHttpsConnection(url, second.client(), { true })
                try {
                    assertEquals(200, firstConnection.responseCode)
                    assertEquals(200, secondConnection.responseCode)
                    assertTrue(first.connectHeaders.get().contains("Proxy-Authorization: ${Credentials.basic(username, password)}"))
                    assertTrue(second.connectHeaders.get().contains("Proxy-Authorization: ${Credentials.basic("second_fixture_user", "second_fixture_password")}"))
                    assertTrue(first.outbound.all { it.port == first.port })
                    assertTrue(second.outbound.all { it.port == second.port })
                } finally { firstConnection.disconnect(); secondConnection.disconnect() }
            }
        }
    }

    @Test fun inactiveRouteRefusesBeforeAnyNetworkRequestAndDisconnectIsIdempotent() {
        var disconnected = 0
        val connection = RoutedHttpsConnection(url, OkHttpClient(), { false }) { disconnected++ }
        assertThrows(IOException::class.java) { connection.responseCode }
        connection.disconnect(); connection.disconnect()
        assertEquals(1, disconnected)
    }
}
