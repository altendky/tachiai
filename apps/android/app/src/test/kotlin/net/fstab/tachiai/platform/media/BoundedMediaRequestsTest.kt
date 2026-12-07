package net.fstab.tachiai.platform.media

import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream
import java.net.CookieHandler
import java.net.ConnectException
import java.net.URI
import java.net.URL
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.net.Proxy
import java.net.ProtocolException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import java.security.cert.Certificate
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLHandshakeException
import net.fstab.tachiai.core.ProviderMediaEvent
import net.fstab.tachiai.core.mediaRequestLimits
import net.fstab.tachiai.platform.network.ProviderTransportEvidence
import net.fstab.tachiai.presentation.PrototypeFailureReason
import net.fstab.tachiai.presentation.feedReason
import net.fstab.tachiai.presentation.providerMedia
import net.fstab.tachiai.platform.network.ProviderTransportException
import net.fstab.tachiai.platform.network.ProviderTransportFailure
import net.fstab.tachiai.platform.network.ProviderTransportPhase
import net.fstab.tachiai.platform.network.ProviderTransportExceptionKind
import net.fstab.tachiai.platform.network.ProviderTransportOperation
import net.fstab.tachiai.platform.network.ProgressingMediaResponse
import net.fstab.tachiai.platform.network.RoutedHttpsConnection
import net.fstab.tachiai.platform.network.RoutedHttpsFailureCategory
import net.fstab.tachiai.platform.network.RoutedHttpsCallPhase
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test

@UnstableApi
class BoundedMediaRequestsTest {
    @Test fun `HTTP reporting retains later distinct authentication refusal without byte event spam`() {
        val events = mutableListOf<Pair<NativeMediaEvent, Int>>()
        val requests = BoundedMediaRequests(NativePlaybackBudget(120_000, { true }), { true },
            { event, code -> events += event to code })
        requests.report(NativeMediaEvent.HTTP_REJECTED, 503)
        requests.report(NativeMediaEvent.HTTP_REJECTED, 503)
        requests.report(NativeMediaEvent.HTTP_REJECTED, 403)
        requests.report(NativeMediaEvent.HTTP_REJECTED, 403)
        requests.report(NativeMediaEvent.MEDIA_BYTES, 1)
        requests.report(NativeMediaEvent.MEDIA_BYTES, 2)
        assertEquals(listOf(NativeMediaEvent.HTTP_REJECTED to 503, NativeMediaEvent.HTTP_REJECTED to 403,
            NativeMediaEvent.MEDIA_BYTES to 1), events)
        requests.close()
    }

    @Test fun requestFailureRetainsItsExactOpenBoundaryAndPolicyReasonWithoutPrivateText() {
        val phases = listOf(NativeMediaOpenPhase.CONNECTION_OPEN, NativeMediaOpenPhase.RESPONSE_OPEN,
            NativeMediaOpenPhase.RESPONSE_POLICY, NativeMediaOpenPhase.RESPONSE_POLICY,
            NativeMediaOpenPhase.RESPONSE_POLICY, NativeMediaOpenPhase.INPUT_OPEN, NativeMediaOpenPhase.REQUEST_SETUP,
            NativeMediaOpenPhase.CONNECTION_OPEN)
        val failures = listOf(NativeMediaRequestFailure.IO, NativeMediaRequestFailure.IO,
            NativeMediaRequestFailure.HTTP_REJECTED, NativeMediaRequestFailure.RANGE_NOT_HONORED,
            NativeMediaRequestFailure.RESPONSE_LIMIT, NativeMediaRequestFailure.IO, NativeMediaRequestFailure.REQUEST_ADMISSION_REFUSED,
            NativeMediaRequestFailure.REQUEST_ADMISSION_REFUSED)
        for (case in phases.indices) {
            val seen = mutableListOf<NativeMediaRequestException>()
            val connection = Connection(uri.toURL(), status = if (case == 2) 503 else 200,
                length = if (case == 4) 40 * 1024 * 1024L else -1,
                beforeResponse = { if (case == 1) throw IOException("synthetic-private-response") })
            val request = BoundedMediaRequests(NativePlaybackBudget(120_000, { true }), { true }, { _, _ -> },
                canRequest = { case != 6 },
                openConnection = { when (case) {
                    0 -> throw IOException("synthetic-private-connection")
                    7 -> throw NativeMediaRequestException(NativeMediaRequestFailure.REQUEST_ADMISSION_REFUSED)
                    else -> connection
                } },
                openInput = { if (case == 5) throw IOException("synthetic-private-input") else it.inputStream },
                onFailure = { _, error -> seen += error as NativeMediaRequestException }).create(C.DATA_TYPE_MEDIA)
            assertThrows(IOException::class.java) { request.openUri(uri, position = if (case == 3) 1 else 0) }
            val failure = seen.single()
            assertEquals(phases[case], failure.openPhase)
            assertEquals(failures[case], failure.failure)
            assertEquals(if (case == 2) 503 else null, failure.httpStatus)
            assertNull(failure.cause)
            assertFalse(failure.toString().contains("synthetic-private"))
            if (case == 7) {
                assertNull(failure.transportEvidence)
                assertFalse(connection.bodyRead)
            }
        }
    }

    @Test fun progressiveMetadataHintNeverAdmitsCredentialsOrArbitraryHeaders() {
        assertTrue(allowedNativeMediaHeaders(emptyMap(), false))
        assertFalse(allowedNativeMediaHeaders(mapOf("Icy-MetaData" to "1"), false))
        assertTrue(allowedNativeMediaHeaders(mapOf("Icy-MetaData" to "1"), true))
        for (headers in listOf(mapOf("Authorization" to "synthetic"), mapOf("Cookie" to "synthetic"),
            mapOf("Icy-MetaData" to "2"), mapOf("Icy-MetaData" to "1", "Cookie" to "synthetic")))
            assertFalse(allowedNativeMediaHeaders(headers, true))
    }
    private val uri = URI("https://media.ttvnw.net/fixture.m3u8?token=synthetic")
    private open class Connection(url: URL, val status: Int = 200, val length: Long = -1,
        val body: ByteArray = "#EXTM3U\n".toByteArray(), val beforeResponse: () -> Unit = {},
        val stream: InputStream? = null, val errorBody: ByteArray? = null,
        val disconnectFailure: Exception? = null) : HttpsURLConnection(url) {
        var disconnected = false
        var bodyRead = false
        var errorRead = false
        override fun connect() = Unit
        override fun disconnect() { disconnected = true; disconnectFailure?.let { throw it } }
        override fun usingProxy() = false
        override fun getCipherSuite() = "fixture"
        override fun getLocalCertificates(): Array<Certificate>? = null
        override fun getServerCertificates(): Array<Certificate> = emptyArray()
        override fun getResponseCode(): Int { beforeResponse(); return status }
        override fun getContentLengthLong() = length
        override fun getInputStream(): InputStream { bodyRead = true; return stream ?: ByteArrayInputStream(body) }
        override fun getErrorStream(): InputStream? {
            errorRead = true
            return errorBody?.let { ByteArrayInputStream(it) }
        }
    }
    private fun requests(connection: Connection, canRequest: () -> Boolean = { true },
        clock: () -> Long = { 1_000L }, events: MutableList<NativeMediaEvent> = mutableListOf()) =
        BoundedMediaRequests(NativePlaybackBudget(120_000, { true }), { it.host == uri.host },
            { event, _ -> events += event }, canRequest, { connection }, clock)

    @Test fun progressiveResponseAllowanceDoesNotWidenDefaultMediaOrManifestLimits() {
        val size = 40 * 1024 * 1024L
        val standard = requests(Connection(uri.toURL(), length = size)).create(C.DATA_TYPE_MEDIA)
        assertThrows(IOException::class.java) { standard.openUri(uri) }
        standard.close()
        val progressive = requests(Connection(uri.toURL(), length = size))
            .create(C.DATA_TYPE_MEDIA, 4L * 1024 * 1024 * 1024)
        assertEquals(size, progressive.openUri(uri))
        progressive.close()
        val manifest = requests(Connection(uri.toURL(), length = size))
            .create(C.DATA_TYPE_MANIFEST, 4L * 1024 * 1024 * 1024)
        assertThrows(IOException::class.java) { manifest.openUri(uri) }
        manifest.close()
    }

    @Test fun ownedRoutedRequestsAttachBeforeDispatchAndRetainIndependentObserversWithinTheCap() {
        val seen = mutableListOf<NativeMediaTransportDiagnostic>()
        var original = 0
        var owned = false
        val client = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).addInterceptor {
            assertTrue(owned)
            throw ProtocolException("private signed URL and header detail")
        }.build()
        val requests = BoundedMediaRequests(NativePlaybackBudget.continuous({ true }), { true }, { _, _ -> },
            openConnection = { url -> RoutedHttpsConnection(url, client, { true }, allowProgressingMediaBody = true).also {
                owned = false
                assertTrue(it.observeFailures { original++ })
            } }, onConnectionOwned = { owned = true }, transportObserver = { seen += it })
        repeat(20) {
            val source = requests.create(if (it % 2 == 0) C.DATA_TYPE_MANIFEST else C.DATA_TYPE_MEDIA)
            val error = assertThrows(IOException::class.java) { source.openUri(uri) }
            assertNull(error.cause); source.close()
        }
        assertEquals(20, original)
        assertEquals(NativeMediaTransportDiagnostics.MAXIMUM_OBSERVATIONS, seen.size)
        assertEquals(setOf(NativeMediaRequestType.MANIFEST, NativeMediaRequestType.MEDIA), seen.map { it.type }.toSet())
        assertTrue(seen.all { it.category == RoutedHttpsFailureCategory.PROTOCOL && it.phase == RoutedHttpsCallPhase.CALL })
        assertFalse(seen.toString().contains("private"))
        requests.close()
    }

    @Test fun aThrowingTransportSinkCannotReplaceTheOriginatingRequestFailureOrSkipCleanup() {
        val client = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).addInterceptor { throw IOException("private origin") }.build()
        lateinit var connection: RoutedHttpsConnection
        var disconnected = 0
        var observations = 0
        val source = BoundedMediaRequests(NativePlaybackBudget.continuous({ true }), { true }, { _, _ -> },
            openConnection = { url -> RoutedHttpsConnection(url, client, { true }, allowProgressingMediaBody = true,
                onDisconnect = { disconnected++ })
                .also { connection = it } },
            transportObserver = { observations++; error("private sink failure") }).create(C.DATA_TYPE_MEDIA)
        val error = assertThrows(IOException::class.java) { source.openUri(uri) }
        assertEquals("Native media request failed", error.message); assertNull(error.cause)
        assertEquals(1, observations); assertEquals(1, disconnected)
        assertEquals(RoutedHttpsFailureCategory.IO, connection.failureDiagnostic?.category)
    }

    @Test fun sourceRetirementAndStoppedBudgetRefuseLateTransportObservations() {
        for (stopBudget in listOf(false, true)) {
            val entered = CountDownLatch(1); val release = CountDownLatch(1)
            val caught = AtomicReference<Throwable?>()
            val seen = mutableListOf<NativeMediaTransportDiagnostic>()
            val budget = NativePlaybackBudget.continuous({ true })
            val client = OkHttpClient.Builder().proxy(Proxy.NO_PROXY).addInterceptor {
                entered.countDown()
                check(release.await(3, TimeUnit.SECONDS))
                throw IOException("private late failure")
            }.build()
            val source = BoundedMediaRequests(budget, { true }, { _, _ -> },
                openConnection = { RoutedHttpsConnection(it, client, { true }, allowProgressingMediaBody = true) },
                transportObserver = { seen += it })
                .create(C.DATA_TYPE_MEDIA)
            val worker = Thread { try { source.openUri(uri) } catch (error: Throwable) { caught.set(error) } }
            try {
                worker.start(); assertTrue(entered.await(3, TimeUnit.SECONDS))
                if (stopBudget) budget.stop() else source.close()
                release.countDown(); worker.join(3_000)
                assertFalse(worker.isAlive); assertTrue(caught.get() is IOException)
                assertTrue(seen.isEmpty())
            } finally { release.countDown(); worker.join(3_000); source.close() }
        }
    }

    @Test fun progressingMediaOutlivesThirtySecondsWhileManifestsKeepTheirTotalDeadline() {
        for (media in listOf(false, true)) {
            var now = 1_000L
            val connection = Connection(uri.toURL(), stream = object : ByteArrayInputStream(ByteArray(8) { 1 }) {
                override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
                    now += 5_000
                    return super.read(buffer, offset, length)
                }
            })
            val source = BoundedMediaRequests(NativePlaybackBudget.continuous({ true }), { true }, { _, _ -> },
                openConnection = { connection }, clockMs = { now })
                .create(if (media) C.DATA_TYPE_MEDIA else C.DATA_TYPE_MANIFEST)
            source.openUri(uri)
            if (media) {
                repeat(8) { assertEquals(1, source.read(ByteArray(1), 0, 1)) }
                assertEquals(C.RESULT_END_OF_INPUT, source.read(ByteArray(1), 0, 1))
                assertTrue(now >= 31_000)
            } else {
                repeat(5) { assertEquals(1, source.read(ByteArray(1), 0, 1)) }
                assertThrows(IOException::class.java) { source.read(ByteArray(1), 0, 1) }
            }
            source.close(); assertTrue(connection.disconnected)
            assertEquals(mediaRequestLimits().connectMs, connection.connectTimeout); assertEquals(mediaRequestLimits().readMs, connection.readTimeout)
        }
    }

    @Test fun onlyMediaExplicitlyRequestsRoutedProgressionAndOnlyAfterSetupPassesDoesItAcceptBody() {
        for (type in listOf(C.DATA_TYPE_MEDIA, C.DATA_TYPE_MANIFEST)) {
            var requested = 0; var accepted = 0
            val connection = object : Connection(uri.toURL()), ProgressingMediaResponse {
                override fun requestProgressingBody() { assertFalse(bodyRead); requested++ }
                override fun acceptProgressingBody() { assertTrue(bodyRead); accepted++ }
            }
            val source = requests(connection).create(type)
            source.openUri(uri); source.close()
            assertEquals(if (type == C.DATA_TYPE_MEDIA) 1 else 0, requested)
            assertEquals(requested, accepted)
        }
    }

    @Test fun mediaBeyondThirtySecondsStillRejectsExpiredAdmissionAndStoppedPlaybackBeforeReading() {
        for (stopped in listOf(false, true)) {
            var now = 1_000L; var admitted = true; var reads = 0
            val budget = NativePlaybackBudget.continuous({ true })
            val connection = Connection(uri.toURL(), stream = object : InputStream() {
                override fun read(): Int { reads++; return 1 }
                override fun read(buffer: ByteArray, offset: Int, length: Int) = read()
            })
            val seen = mutableListOf<NativeMediaRequestFailure>()
            val source = BoundedMediaRequests(budget, { true }, { _, _ -> }, canRequest = { admitted },
                openConnection = { connection }, clockMs = { now },
                onFailure = { _, error -> seen += (error as NativeMediaRequestException).failure }).create(C.DATA_TYPE_MEDIA)
            source.openUri(uri)
            now += 60_000
            if (stopped) budget.stop() else admitted = false
            assertThrows(IOException::class.java) { source.read(ByteArray(1), 0, 1) }
            assertEquals(0, reads); assertTrue(connection.disconnected)
            assertEquals(listOf(if (stopped) NativeMediaRequestFailure.PLAYBACK_INACTIVE
                else NativeMediaRequestFailure.REQUEST_ADMISSION_REFUSED), seen)
        }
    }

    @Test fun lateHeadersOrInputAcquisitionCannotTurnExpiredMediaSetupIntoAnAcceptedBody() {
        for (lateInput in listOf(false, true)) {
            var now = 1_000L; var accepted = false
            val connection = object : Connection(uri.toURL(), beforeResponse = { if (!lateInput) now += 30_000 }),
                ProgressingMediaResponse {
                override fun requestProgressingBody() = Unit
                override fun acceptProgressingBody() { accepted = true }
            }
            val seen = mutableListOf<NativeMediaRequestFailure>()
            val source = BoundedMediaRequests(NativePlaybackBudget.continuous({ true }), { true }, { _, _ -> },
                openConnection = { connection }, clockMs = { now }, openInput = {
                    if (lateInput) now += 30_000
                    it.inputStream
                }, onFailure = { _, error -> seen += (error as NativeMediaRequestException).failure })
                .create(C.DATA_TYPE_MEDIA)
            assertThrows(IOException::class.java) { source.openUri(uri) }
            assertFalse(accepted); assertTrue(connection.disconnected)
            assertEquals(listOf(NativeMediaRequestFailure.REQUEST_DEADLINE), seen)
        }
    }

    @Test fun `originating open and read transport failures reach observers as safe categories`() {
        val secret = "https://private.example/path?token=synthetic-secret"
        val failures = listOf(
            UnknownHostException(secret) to NativeMediaRequestFailure.DNS,
            ConnectException(secret) to NativeMediaRequestFailure.CONNECT,
            SocketTimeoutException(secret) to NativeMediaRequestFailure.TIMEOUT,
            SSLHandshakeException(secret) to NativeMediaRequestFailure.TLS,
            IOException(secret) to NativeMediaRequestFailure.IO,
            java.io.EOFException(secret) to NativeMediaRequestFailure.IO,
            java.net.SocketException("Connection reset $secret") to NativeMediaRequestFailure.IO,
            ProviderTransportException(ProviderTransportEvidence(ProviderTransportFailure.TIMEOUT,
                ProviderTransportPhase.RESPONSE)) to NativeMediaRequestFailure.TIMEOUT,
            ProviderTransportException(ProviderTransportEvidence(ProviderTransportFailure.UNKNOWN,
                ProviderTransportPhase.RESPONSE, exceptionKind = ProviderTransportExceptionKind.EOF,
                operation = ProviderTransportOperation.RESPONSE_BODY, phaseAvailable = true,
                proxyPresent = true)) to NativeMediaRequestFailure.TRANSPORT_UNKNOWN,
        )
        for ((original, expected) in failures) {
            for (opening in listOf(true, false)) {
                val seen = mutableListOf<Pair<NativeFailureStage, Throwable>>()
                val connection = Connection(uri.toURL(), beforeResponse = { if (opening) throw original },
                    stream = object : InputStream() {
                        override fun read(): Int = throw original
                        override fun read(buffer: ByteArray, offset: Int, length: Int): Int = read()
                    })
                val requests = BoundedMediaRequests(NativePlaybackBudget(120_000, { true }), { true }, { _, _ -> },
                    openConnection = { connection }, onFailure = { stage, error -> seen += stage to error })
                val source = requests.create(C.DATA_TYPE_MEDIA)
                val outward = assertThrows(IOException::class.java) {
                    source.openUri(uri)
                    source.read(ByteArray(1), 0, 1)
                }
                assertEquals(if (opening) "Native media request failed" else "Native media read failed", outward.message)
                assertNull(outward.cause); assertTrue(outward.suppressed.isEmpty())
                val (stage, observed) = seen.single()
                assertEquals(if (opening) NativeFailureStage.MEDIA_REQUEST_OPEN else NativeFailureStage.MEDIA_REQUEST_READ, stage)
                assertEquals(expected, (observed as NativeMediaRequestException).failure)
                if (original is ProviderTransportException) assertSame(original.evidence, observed.transportEvidence)
                if (original is java.io.EOFException) assertEquals(ProviderTransportExceptionKind.EOF, observed.transportEvidence?.exceptionKind)
                if (original is java.net.SocketException && original !is ConnectException)
                    assertEquals(ProviderTransportExceptionKind.SOCKET, observed.transportEvidence?.exceptionKind)
                assertNull(observed.cause); assertTrue(observed.suppressed.isEmpty())
                assertFalse(observed.stackTraceToString().contains(secret))
                assertTrue(connection.disconnected)
            }
        }
    }

    @Test fun `post read request deadline admission refusal and inactive playback remain distinct`() {
        for (expected in listOf(NativeMediaRequestFailure.REQUEST_DEADLINE,
                NativeMediaRequestFailure.REQUEST_ADMISSION_REFUSED, NativeMediaRequestFailure.PLAYBACK_INACTIVE)) {
            var now = 1_000L
            var admitted = true
            val budget = NativePlaybackBudget(120_000, { true })
            val connection = Connection(uri.toURL(), stream = object : ByteArrayInputStream(byteArrayOf(1)) {
                override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
                    when (expected) {
                        NativeMediaRequestFailure.REQUEST_DEADLINE -> now += 30_000
                        NativeMediaRequestFailure.REQUEST_ADMISSION_REFUSED -> admitted = false
                        NativeMediaRequestFailure.PLAYBACK_INACTIVE -> budget.stop()
                        else -> fail("Unexpected fixture category")
                    }
                    return super.read(buffer, offset, length)
                }
            })
            val seen = mutableListOf<Pair<NativeFailureStage, NativeMediaRequestFailure>>()
            val source = BoundedMediaRequests(budget, { true }, { _, _ -> }, canRequest = { admitted },
                openConnection = { connection }, clockMs = { now }, onFailure = { stage, error ->
                    seen += stage to (error as NativeMediaRequestException).failure
                }).create(if (expected == NativeMediaRequestFailure.REQUEST_DEADLINE) C.DATA_TYPE_MANIFEST else C.DATA_TYPE_MEDIA)
            source.openUri(uri)
            val error = assertThrows(IOException::class.java) { source.read(ByteArray(1), 0, 1) }
            assertEquals("Native media read failed", error.message)
            assertNull(error.cause)
            assertEquals(listOf(NativeFailureStage.MEDIA_REQUEST_READ to expected), seen)
            assertTrue(connection.disconnected)
        }
    }

    @Test fun `admission refusal before dispatch is observed without opening a connection`() {
        val seen = mutableListOf<Pair<NativeFailureStage, NativeMediaRequestFailure>>()
        val requests = BoundedMediaRequests(NativePlaybackBudget(120_000, { true }), { true }, { _, _ -> },
            canRequest = { false }, openConnection = { throw AssertionError("Refused request opened") },
            onFailure = { stage, error -> seen += stage to (error as NativeMediaRequestException).failure })
        assertThrows(IOException::class.java) { requests.create(C.DATA_TYPE_MEDIA).openUri(uri) }
        assertEquals(listOf(NativeFailureStage.MEDIA_REQUEST_OPEN to NativeMediaRequestFailure.REQUEST_ADMISSION_REFUSED), seen)
    }

    @Test fun `expired admission deadline is not mistaken for the fixed request deadline or owner cancellation`() {
        var now = 1_000L
        val admissionDeadline = 2_000L
        val budget = NativePlaybackBudget.continuous({ true })
        val connection = Connection(uri.toURL(), stream = object : ByteArrayInputStream(byteArrayOf(1)) {
            override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
                now = admissionDeadline
                return super.read(buffer, offset, length)
            }
        })
        val seen = mutableListOf<Pair<NativeFailureStage, NativeMediaRequestFailure>>()
        val source = BoundedMediaRequests(budget, { true }, { _, _ -> },
            canRequest = { now < admissionDeadline }, openConnection = { connection }, clockMs = { now },
            onFailure = { stage, error -> seen += stage to (error as NativeMediaRequestException).failure })
            .create(C.DATA_TYPE_MEDIA)
        source.openUri(uri)
        assertThrows(IOException::class.java) { source.read(ByteArray(1), 0, 1) }
        assertTrue(budget.active)
        assertTrue(now - 1_000L < 30_000L)
        assertEquals(listOf(NativeFailureStage.MEDIA_REQUEST_READ to NativeMediaRequestFailure.REQUEST_ADMISSION_REFUSED), seen)
        assertTrue(connection.disconnected)
    }

    @Test fun `read origin is observed before independently failing stream cleanup`() {
        val origin = SocketTimeoutException("Synthetic private signed URL")
        val cleanup = IllegalStateException("Synthetic private cleanup detail")
        val stream = object : InputStream() {
            override fun read(): Int = throw origin
            override fun read(buffer: ByteArray, offset: Int, length: Int): Int = read()
            override fun close() { throw cleanup }
        }
        val connection = Connection(uri.toURL(), stream = stream)
        val seen = mutableListOf<Pair<NativeFailureStage, Throwable>>()
        val source = BoundedMediaRequests(NativePlaybackBudget(120_000, { true }), { true }, { _, _ -> },
            openConnection = { connection }, onFailure = { stage, error -> seen += stage to error }).create(C.DATA_TYPE_MEDIA)
        source.openUri(uri)
        val outward = assertThrows(IOException::class.java) { source.read(ByteArray(1), 0, 1) }
        assertEquals("Native media cleanup unconfirmed", outward.message)
        assertNull(outward.cause); assertTrue(outward.suppressed.isEmpty())
        assertEquals(listOf(NativeFailureStage.MEDIA_REQUEST_READ, NativeFailureStage.MEDIA_DISCONNECT), seen.map { it.first })
        assertEquals(NativeMediaRequestFailure.TIMEOUT, (seen[0].second as NativeMediaRequestException).failure)
        assertSame(cleanup, seen[1].second)
        assertTrue(connection.disconnected)
    }

    @Test fun `open origin is observed before independently failing connection cleanup`() {
        val cleanup = IllegalStateException("Synthetic private cleanup detail")
        val connection = Connection(uri.toURL(), beforeResponse = { throw UnknownHostException("Synthetic private host") },
            disconnectFailure = cleanup)
        val seen = mutableListOf<Pair<NativeFailureStage, Throwable>>()
        val source = BoundedMediaRequests(NativePlaybackBudget(120_000, { true }), { true }, { _, _ -> },
            openConnection = { connection }, onFailure = { stage, error -> seen += stage to error }).create(C.DATA_TYPE_MEDIA)
        val outward = assertThrows(IOException::class.java) { source.openUri(uri) }
        assertEquals("Native media cleanup unconfirmed", outward.message)
        assertNull(outward.cause); assertTrue(outward.suppressed.isEmpty())
        assertEquals(listOf(NativeFailureStage.MEDIA_REQUEST_OPEN, NativeFailureStage.MEDIA_DISCONNECT), seen.map { it.first })
        assertEquals(NativeMediaRequestFailure.DNS, (seen[0].second as NativeMediaRequestException).failure)
        assertSame(cleanup, seen[1].second)
        assertTrue(connection.disconnected)
    }

    @Test fun `rejected manifest read origin survives failing finally cleanup without duplicate origins`() {
        val origin = ProviderTransportException(ProviderTransportEvidence(ProviderTransportFailure.CONNECT))
        val cleanup = AssertionError("Synthetic private cleanup detail")
        val connection = Connection(uri.toURL(), status = 404)
        val seen = mutableListOf<Pair<NativeFailureStage, Throwable>>()
        val source = BoundedMediaRequests(NativePlaybackBudget(120_000, { true }), { true }, { _, _ -> },
            openConnection = { connection }, openErrorInput = { object : InputStream() {
                override fun read(): Int = throw origin
                override fun read(buffer: ByteArray, offset: Int, length: Int): Int = read()
                override fun close() { throw cleanup }
            } }, onFailure = { stage, error -> seen += stage to error }).create(C.DATA_TYPE_MANIFEST)
        val outward = assertThrows(IOException::class.java) { source.openUri(uri) }
        assertEquals("Native media request failed", outward.message)
        assertNull(outward.cause); assertTrue(outward.suppressed.isEmpty())
        assertEquals(listOf(NativeFailureStage.MEDIA_REQUEST_OPEN, NativeFailureStage.MEDIA_DISCONNECT), seen.map { it.first })
        assertEquals(NativeMediaRequestFailure.CONNECT, (seen[0].second as NativeMediaRequestException).failure)
        assertSame(cleanup, seen[1].second)
        assertTrue(connection.disconnected)
    }

    @Test fun `active media cancellation preserves the original disconnect failure and reports its stage`() {
        val error = IllegalStateException("synthetic token must not be rendered by observer")
        val connection = Connection(uri.toURL(), disconnectFailure = error)
        val seen = mutableListOf<Pair<NativeFailureStage, Throwable>>()
        val requests = BoundedMediaRequests(NativePlaybackBudget(120_000, { true }), { true }, { _, _ -> },
            openConnection = { connection }, onFailure = { stage, value -> seen += stage to value })
        requests.create(C.DATA_TYPE_MANIFEST).openUri(uri)
        assertSame(error, assertThrows(IllegalStateException::class.java) { requests.close() })
        assertTrue(connection.disconnected)
        assertEquals(listOf(NativeFailureStage.MEDIA_DISCONNECT to error), seen)
    }

    // The connect and read limits are the shared core's (#1263). Running out,
    // waiting for the answer or in its body, is a request that failed, which
    // the core's rule shows as a network failure, as on the web players.
    @Test fun `a request that times out fails as the core's network failure`() {
        val limits = mediaRequestLimits()
        assertEquals(5_000, limits.connectMs); assertEquals(10_000, limits.readMs)
        for (type in listOf(C.DATA_TYPE_MANIFEST, C.DATA_TYPE_MEDIA)) for (opening in listOf(true, false)) {
            val timeout = SocketTimeoutException("Synthetic read timed out")
            val connection = Connection(uri.toURL(), beforeResponse = { if (opening) throw timeout },
                stream = object : InputStream() {
                    override fun read(): Int = throw timeout
                    override fun read(buffer: ByteArray, offset: Int, length: Int): Int = read()
                })
            val events = mutableListOf<NativeMediaEvent>()
            val source = requests(connection, events = events).create(type)
            assertThrows(IOException::class.java) { source.openUri(uri); source.read(ByteArray(1), 0, 1) }
            assertEquals(limits.connectMs, connection.connectTimeout); assertEquals(limits.readMs, connection.readTimeout)
            assertEquals(NativeMediaEvent.REQUEST_FAILED, events.last())
            assertEquals(ProviderMediaEvent.REQUEST_FAILED, events.last().providerMedia())
            assertEquals(PrototypeFailureReason.NETWORK_FAILED, events.last().providerMedia()!!.feedReason(0))
            assertTrue(connection.disconnected)
        }
    }

    @Test fun `media sends no authorization client or cookie headers`() {
        val connection = Connection(uri.toURL())
        val requests = requests(connection)
        val source = requests.create(C.DATA_TYPE_MANIFEST)
        source.openUri(uri)
        assertEquals("GET", connection.requestMethod)
        for (header in listOf("Authorization", "Client-ID", "Cookie")) assertNull(connection.getRequestProperty(header))
        assertEquals("identity", connection.getRequestProperty("Accept-Encoding"))
        assertFalse(connection.instanceFollowRedirects)
        assertFalse(connection.useCaches)
        assertEquals(mediaRequestLimits().connectMs, connection.connectTimeout)
        assertEquals(mediaRequestLimits().readMs, connection.readTimeout)
        source.close()
        assertTrue(connection.disconnected)
    }

    @Test fun `redirects and rejected statuses cannot fetch next destination or response body`() {
        for (status in listOf(301, 302, 307, 308, 401, 403, 404)) {
            val connection = Connection(uri.toURL(), status = status)
            val requests = requests(connection)
            val error = assertThrows(IOException::class.java) { requests.create(C.DATA_TYPE_MANIFEST).openUri(uri) }
            assertEquals("Native media request failed", error.message)
            assertNull(error.cause)
            assertFalse(connection.instanceFollowRedirects)
            assertFalse(connection.bodyRead)
            assertTrue(connection.disconnected)
        }
    }

    @Test fun `unallowlisted destinations and encryption keys fail before a connection opens`() {
        val events = mutableListOf<NativeMediaEvent>()
        val requests = BoundedMediaRequests(NativePlaybackBudget(120_000, { true }), { false },
            { event, _ -> events += event }, openConnection = { throw AssertionError("Forbidden request opened") })
        assertThrows(IOException::class.java) { requests.create(C.DATA_TYPE_DRM).openUri(uri) }
        assertTrue(events.contains(NativeMediaEvent.ENCRYPTION_UNSUPPORTED))
        assertThrows(IOException::class.java) { requests.create(C.DATA_TYPE_MANIFEST).openUri(uri) }
        assertTrue(events.contains(NativeMediaEvent.SOURCE_NOT_ALLOWLISTED))
    }

    @Test fun `a process cookie handler prevents media dispatch rather than sharing cookies`() {
        val original = CookieHandler.getDefault()
        try {
            CookieHandler.setDefault(object : CookieHandler() {
                override fun get(uri: URI, headers: Map<String, List<String>>): Map<String, List<String>> =
                    throw AssertionError("Cookie store read")
                override fun put(uri: URI, headers: Map<String, List<String>>) = Unit
            })
            val requests = BoundedMediaRequests(NativePlaybackBudget(120_000, { true }), { true }, { _, _ -> },
                openConnection = { throw AssertionError("Cookie-bearing request opened") })
            assertThrows(IOException::class.java) { requests.create(C.DATA_TYPE_MANIFEST).openUri(uri) }
        } finally { CookieHandler.setDefault(original) }
    }

    @Test fun `both declared and streamed manifests are size bounded`() {
        val oversized = ByteArray(DASH_MANIFEST.bytes + 1)
        for (length in listOf(-1L, oversized.size.toLong())) {
            val connection = Connection(uri.toURL(), length = length, body = oversized)
            val failures = mutableListOf<NativeMediaRequestException>()
            val source = BoundedMediaRequests(NativePlaybackBudget.continuous({ true }), { true }, { _, _ -> },
                openConnection = { connection },
                onFailure = { _, error -> failures += error as NativeMediaRequestException }).create(C.DATA_TYPE_MANIFEST)
            assertThrows(IOException::class.java) {
                source.openUri(uri)
                source.read(oversized, 0, oversized.size)
            }
            source.close()
            assertTrue(connection.disconnected)
            assertEquals(NativeMediaRequestFailure.RESPONSE_LIMIT, failures.single().failure)
        }
    }

    @Test fun `closing during response setup disconnects and prevents body acceptance`() {
        lateinit var requests: BoundedMediaRequests
        val connection = Connection(uri.toURL(), beforeResponse = { requests.close() })
        requests = requests(connection)
        assertThrows(IOException::class.java) { requests.create(C.DATA_TYPE_MANIFEST).openUri(uri) }
        assertTrue(connection.disconnected)
        assertFalse(connection.bodyRead)
        assertThrows(IOException::class.java) { requests.create(C.DATA_TYPE_MANIFEST).openUri(uri) }
    }

    @Test fun `declared media size and requested ranges are bounded without reading the body`() {
        for (length in listOf(-1L, 32 * 1024 * 1024L + 1)) {
            val connection = Connection(uri.toURL(), length = length)
            val source = requests(connection).create(C.DATA_TYPE_MEDIA)
            assertThrows(IOException::class.java) {
                source.openUri(uri, length = if (length < 0) 32 * 1024 * 1024L + 1 else -1)
            }
            assertFalse(connection.bodyRead)
            assertTrue(connection.disconnected)
        }
    }

    @Test fun `acceptance and per response deadlines are checked after blocking reads too`() {
        var now = 1_000L
        val stream = object : ByteArrayInputStream(byteArrayOf(1)) {
            override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
                now += 30_000
                return super.read(buffer, offset, length)
            }
        }
        val connection = Connection(uri.toURL(), stream = stream)
        val source = requests(connection, clock = { now }).create(C.DATA_TYPE_MANIFEST)
        source.openUri(uri)
        assertThrows(IOException::class.java) { source.read(ByteArray(1), 0, 1) }
        source.close()
        assertTrue(connection.disconnected)

        val denied = requests(Connection(uri.toURL()), canRequest = { false }).create(C.DATA_TYPE_MANIFEST)
        assertThrows(IOException::class.java) { denied.openUri(uri) }
    }

    @Test fun `media byte ranges are explicit and must be honored`() {
        val connection = Connection(uri.toURL(), status = 206, length = 2, body = byteArrayOf(1, 2))
        val source = requests(connection).create(C.DATA_TYPE_MEDIA)
        assertEquals(2L, source.openUri(uri, position = 5, length = 2))
        assertEquals("bytes=5-6", connection.getRequestProperty("Range"))
        val buffer = ByteArray(8)
        assertEquals(2, source.read(buffer, 0, 8))
        assertEquals(C.RESULT_END_OF_INPUT, source.read(buffer, 0, 8))
        source.close()
        val events = mutableListOf<Pair<NativeMediaEvent, Int>>()
        val ignoredRange = BoundedMediaRequests(NativePlaybackBudget(120_000, { true }), { true },
            { event, code -> events += event to code }, openConnection = { Connection(uri.toURL(), status = 200) })
        assertThrows(IOException::class.java) { ignoredRange.create(C.DATA_TYPE_MEDIA).openUri(uri, position = 5) }
        assertTrue(NativeMediaEvent.RANGE_NOT_HONORED to 200 in events)
    }

    @Test fun `provider exceptions lose their message cause and signed source`() {
        val connection = Connection(uri.toURL(), stream = object : InputStream() {
            override fun read(): Int = throw IOException("Sensitive provider detail $uri")
            override fun read(buffer: ByteArray, offset: Int, length: Int): Int = read()
        })
        val source = requests(connection).create(C.DATA_TYPE_MEDIA)
        source.openUri(uri)
        val error = assertThrows(IOException::class.java) { source.read(ByteArray(1), 0, 1) }
        assertEquals("Native media read failed", error.message)
        assertNull(error.cause)
        source.close()
    }

    @Test fun openPhaseDiagnosticFailureCannotSkipConnectionCleanup() {
        val connection = Connection(uri.toURL(), beforeResponse = { throw IOException("Synthetic private detail") })
        val requests = BoundedMediaRequests(NativePlaybackBudget(120_000, { true }), { true },
            { event, _ -> if (event == NativeMediaEvent.RESPONSE_OPEN_FAILED) throw AssertionError("Broken diagnostic") },
            openConnection = { connection })
        val error = assertThrows(IOException::class.java) { requests.create(C.DATA_TYPE_MEDIA).openUri(uri) }
        assertEquals("Native media request failed", error.message)
        assertNull(error.cause)
        assertTrue(connection.disconnected)
    }

    @Test fun repeatedSeekCancellationKeepsFeedBudgetAndCleanupReceiptUsable() {
        val budget = NativePlaybackBudget.continuous({ true })
        val receipt = NativeCleanupReceipt()
        val failures = mutableListOf<Throwable>()
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(200).message("fixture")
                .body("fixture".toResponseBody()).build()
        }.build()
        val requests = BoundedMediaRequests(budget, { true }, { _, _ -> },
            openConnection = { url -> receipt.allocate(20, {
                RoutedHttpsConnection(url, client, { true }, allowProgressingMediaBody = true)
            }) { it.disconnect() } },
            openInput = { request -> receipt.input { request.inputStream } },
            onFailure = { stage, error ->
                failures += error
                if (stage == NativeFailureStage.MEDIA_DISCONNECT) receipt.failed()
            })
        receipt.own(10) { requests.close() }
        try {
            repeat(5) {
                val source = requests.create(C.DATA_TYPE_MEDIA)
                source.openUri(uri)
                assertEquals(1, source.read(ByteArray(1), 0, 1))
                try {
                    Thread.currentThread().interrupt()
                    source.close()
                    assertTrue(Thread.currentThread().isInterrupted)
                } finally { Thread.interrupted() }
                assertTrue(budget.active)
                assertTrue(failures.isEmpty())
            }
        } finally { receipt.close() }
        assertTrue(receipt.confirmed)
    }

    @Test fun cancelledLoaderNeverEntersOrPoisonsAdmissionAndAFreshLoadStillWorks() {
        for (duringAdmission in listOf(false, true)) {
            var admissions = 0; var opened = 0; var cancel = duringAdmission
            val failures = mutableListOf<Throwable>()
            val events = mutableListOf<NativeMediaEvent>()
            val budget = NativePlaybackBudget.continuous({ true })
            val requests = BoundedMediaRequests(budget, { true }, { event, _ -> events += event },
                canRequest = {
                    admissions++
                    if (cancel) { Thread.currentThread().interrupt(); false } else true
                }, openConnection = { opened++; Connection(it) }, onFailure = { _, error -> failures += error })
            try {
                if (!duringAdmission) Thread.currentThread().interrupt()
                assertThrows(IOException::class.java) { requests.create(C.DATA_TYPE_MEDIA).openUri(uri) }
                assertTrue(Thread.currentThread().isInterrupted)
                assertEquals(if (duringAdmission) 1 else 0, admissions)
                assertEquals(0, opened)
                assertTrue(events.contains(NativeMediaEvent.REQUEST_CANCELLED))
                assertFalse(events.contains(NativeMediaEvent.REQUEST_FAILED))
                assertTrue(failures.isEmpty())
            } finally { Thread.interrupted(); cancel = false }
            assertTrue(budget.active)
            val fresh = requests.create(C.DATA_TYPE_MEDIA)
            fresh.openUri(uri); assertEquals(1, fresh.read(ByteArray(1), 0, 1)); fresh.close()
            assertEquals(1, opened); assertTrue(failures.isEmpty())
            requests.close()
        }
    }

    @Test fun cancelledConnectionFactoryDoesNotInventTransportFailureOrPoisonTheNextLoad() {
        var cancelled = true
        val events = mutableListOf<NativeMediaEvent>()
        val failures = mutableListOf<Throwable>()
        val budget = NativePlaybackBudget.continuous({ true })
        val requests = BoundedMediaRequests(budget, { true }, { event, _ -> events += event },
            openConnection = {
                if (cancelled) throw NativeMediaRequestException(NativeMediaRequestFailure.CANCELLED)
                Connection(it)
            }, onFailure = { _, error -> failures += error })
        assertThrows(IOException::class.java) { requests.create(C.DATA_TYPE_MEDIA).openUri(uri) }
        assertTrue(events.contains(NativeMediaEvent.REQUEST_CANCELLED))
        assertFalse(events.contains(NativeMediaEvent.REQUEST_FAILED))
        assertTrue(failures.isEmpty()); assertTrue(budget.active)
        cancelled = false
        val fresh = requests.create(C.DATA_TYPE_MEDIA)
        fresh.openUri(uri); assertEquals(1, fresh.read(ByteArray(1), 0, 1)); fresh.close()
        assertTrue(failures.isEmpty()); assertTrue(budget.active)
        requests.close()
    }

    @Test fun interruptedReadClosesItsLoadWithoutReportingAStreamFailure() {
        val events = mutableListOf<NativeMediaEvent>()
        val failures = mutableListOf<Throwable>()
        val connection = Connection(uri.toURL(), stream = object : InputStream() {
            override fun read(): Int { Thread.currentThread().interrupt(); throw IOException("Synthetic cancelled read") }
            override fun read(buffer: ByteArray, offset: Int, length: Int) = read()
        })
        val budget = NativePlaybackBudget.continuous({ true })
        val requests = BoundedMediaRequests(budget, { true }, { event, _ -> events += event },
            openConnection = { connection }, onFailure = { _, error -> failures += error })
        val source = requests.create(C.DATA_TYPE_MEDIA); source.openUri(uri)
        try {
            assertThrows(IOException::class.java) { source.read(ByteArray(1), 0, 1) }
            assertTrue(Thread.currentThread().isInterrupted)
            assertTrue(connection.disconnected)
            assertTrue(events.contains(NativeMediaEvent.REQUEST_CANCELLED))
            assertFalse(events.contains(NativeMediaEvent.REQUEST_FAILED))
            assertTrue(failures.isEmpty())
        } finally { Thread.interrupted(); source.close() }
        assertTrue(budget.active)
        requests.close()
    }

    @Test fun loaderCancellationStillReportsActualCleanupFailure() {
        val closeFailure = IOException("Synthetic close refusal")
        val failures = mutableListOf<Pair<NativeFailureStage, Throwable>>()
        val connection = Connection(uri.toURL(), stream = object : ByteArrayInputStream(byteArrayOf(1)) {
            override fun close() { throw closeFailure }
        })
        val requests = BoundedMediaRequests(NativePlaybackBudget.continuous({ true }), { true }, { _, _ -> },
            openConnection = { connection }, onFailure = { stage, error -> failures += stage to error })
        val source = requests.create(C.DATA_TYPE_MEDIA); source.openUri(uri)
        try {
            Thread.currentThread().interrupt()
            assertThrows(IOException::class.java) { source.read(ByteArray(1), 0, 1) }
            assertTrue(Thread.currentThread().isInterrupted)
            assertTrue(connection.disconnected)
            assertEquals(listOf(NativeFailureStage.MEDIA_DISCONNECT to closeFailure), failures)
        } finally { Thread.interrupted() }
    }

    @Test fun typedTransportCancellationIsNotFatalAfterTheTransportConsumesTheInterrupt() {
        val events = mutableListOf<NativeMediaEvent>()
        val failures = mutableListOf<Throwable>()
        var cancelled = true
        val requests = BoundedMediaRequests(NativePlaybackBudget.continuous({ true }), { true },
            { event, _ -> events += event }, openConnection = {
                if (cancelled) throw ProviderTransportException(ProviderTransportEvidence(
                    ProviderTransportFailure.CANCELLED, ProviderTransportPhase.RESPONSE))
                Connection(it)
            }, onFailure = { _, error -> failures += error })
        assertThrows(IOException::class.java) { requests.create(C.DATA_TYPE_MEDIA).openUri(uri) }
        assertFalse(Thread.currentThread().isInterrupted)
        assertTrue(events.contains(NativeMediaEvent.REQUEST_CANCELLED))
        assertFalse(events.contains(NativeMediaEvent.REQUEST_FAILED))
        assertTrue(failures.isEmpty())
        cancelled = false
        val fresh = requests.create(C.DATA_TYPE_MEDIA)
        fresh.openUri(uri); assertEquals(1, fresh.read(ByteArray(1), 0, 1)); fresh.close()
        requests.close()
    }

    @Test fun bareInterruptedIoWithoutCancellationProofStillReportsFatalRequestFailure() {
        val events = mutableListOf<NativeMediaEvent>()
        val failures = mutableListOf<Throwable>()
        val requests = BoundedMediaRequests(NativePlaybackBudget.continuous({ true }), { true },
            { event, _ -> events += event }, openConnection = { throw java.io.InterruptedIOException("Synthetic transport failure") },
            onFailure = { _, error -> failures += error })
        assertThrows(IOException::class.java) { requests.create(C.DATA_TYPE_MEDIA).openUri(uri) }
        assertFalse(Thread.currentThread().isInterrupted)
        assertTrue(events.contains(NativeMediaEvent.REQUEST_FAILED))
        assertFalse(events.contains(NativeMediaEvent.REQUEST_CANCELLED))
        assertEquals(1, failures.size)
        requests.close()
    }

    @Test fun `only a bounded manifest 404 body reaches the rejection classifier`() {
        val body = "[{\"error_code\":\"transcode_does_not_exist\"}]".toByteArray()
        for (status in listOf(302, 403, 404)) {
            val connection = Connection(uri.toURL(), status = status, errorBody = body)
            var called = false
            val requests = BoundedMediaRequests(NativePlaybackBudget(120_000, { true }), { true }, { _, _ -> },
                openConnection = { connection }, onManifestRejection = { http, text ->
                    called = true
                    assertEquals(404, http)
                    assertEquals(body.toString(Charsets.UTF_8), text)
                })
            assertThrows(IOException::class.java) { requests.create(C.DATA_TYPE_MANIFEST).openUri(uri) }
            assertEquals(status == 404, called)
            assertEquals(status == 404, connection.errorRead)
            assertFalse(connection.bodyRead)
            assertTrue(connection.disconnected)
        }
    }

    @Test fun `oversized rejected manifests and media errors never reach classification`() {
        for (announced in listOf(-1L, 4097L)) {
            val connection = Connection(uri.toURL(), status = 404, length = announced, errorBody = ByteArray(4097))
            val requests = BoundedMediaRequests(NativePlaybackBudget(120_000, { true }), { true }, { _, _ -> },
                openConnection = { connection }, onManifestRejection = { _, _ -> throw AssertionError("Oversized body classified") })
            assertThrows(IOException::class.java) { requests.create(C.DATA_TYPE_MANIFEST).openUri(uri) }
            assertTrue(connection.disconnected)
            assertEquals(announced < 0, connection.errorRead)
        }
        val connection = Connection(uri.toURL(), status = 404, errorBody = "fixture".toByteArray())
        val requests = BoundedMediaRequests(NativePlaybackBudget(120_000, { true }), { true }, { _, _ -> },
            openConnection = { connection }, onManifestRejection = { _, _ -> throw AssertionError("Media error classified") })
        assertThrows(IOException::class.java) { requests.create(C.DATA_TYPE_MEDIA).openUri(uri) }
        assertFalse(connection.errorRead)
        assertTrue(connection.disconnected)
    }

    @Test fun streamCloseErrorStillDisconnectsAndCannotBeLaunderedByOuterReceipt() {
        var closes = 0; val error = AssertionError("fixture")
        val stream = object : ByteArrayInputStream(byteArrayOf(1)) {
            override fun close() { closes++; if (closes == 1) throw error }
        }
        val connection = Connection(uri.toURL(), stream = stream)
        val receipt = NativeCleanupReceipt()
        val stages = mutableListOf<NativeFailureStage>()
        val failures = mutableListOf<Throwable>()
        val requests = BoundedMediaRequests(NativePlaybackBudget(120_000, { true }), { true }, { _, _ -> },
            openConnection = { receipt.allocate(20, { connection }) { it.disconnect() } },
            openInput = { receipt.input { it.inputStream } },
            onFailure = { stage, failure -> stages.add(stage); failures.add(failure); receipt.failed() })
        val source = requests.create(C.DATA_TYPE_MANIFEST); source.openUri(uri)
        val outward = assertThrows(IOException::class.java) { source.close() }
        assertEquals("Native media cleanup unconfirmed", outward.message)
        assertNull(outward.cause); assertTrue(outward.suppressed.isEmpty())
        assertTrue(connection.disconnected); assertEquals(listOf(NativeFailureStage.MEDIA_DISCONNECT), stages)
        assertSame(error, failures.single())
        val active = BoundedMediaRequests::class.java.getDeclaredField("active").apply { isAccessible = true }
        assertTrue((active.get(requests) as Set<*>).isEmpty())
        assertThrows(IOException::class.java) { source.close() }
        assertThrows(IOException::class.java) { receipt.close() }
        assertEquals(1, closes); assertFalse(receipt.confirmed)
    }

    @Test fun rejectedManifestStreamCloseErrorIsPrivatelyObservedAndCannotEscapeLoader() {
        val error = AssertionError("Synthetic private close detail")
        val receipt = NativeCleanupReceipt()
        val seen = mutableListOf<Throwable>()
        val connection = Connection(uri.toURL(), status = 404)
        val requests = BoundedMediaRequests(NativePlaybackBudget(120_000, { true }), { true }, { _, _ -> },
            openConnection = { receipt.allocate(20, { connection }) { it.disconnect() } },
            openErrorInput = { receipt.optionalInput { object : ByteArrayInputStream(byteArrayOf()) {
                override fun close() { throw error }
            } } }, onFailure = { _, failure -> seen.add(failure); receipt.failed() })
        val outward = assertThrows(IOException::class.java) { requests.create(C.DATA_TYPE_MANIFEST).openUri(uri) }
        assertEquals("Native media request failed", outward.message)
        assertNull(outward.cause); assertTrue(outward.suppressed.isEmpty())
        assertSame(error, seen.single()); assertTrue(connection.disconnected)
        assertThrows(IOException::class.java) { receipt.close() }; assertFalse(receipt.confirmed)
    }

}
