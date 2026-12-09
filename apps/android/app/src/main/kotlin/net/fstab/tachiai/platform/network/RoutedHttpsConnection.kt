package net.fstab.tachiai.platform.network

import java.io.ByteArrayOutputStream
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.URL
import java.net.SocketTimeoutException
import java.security.cert.Certificate
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLSocketFactory
import net.fstab.tachiai.core.RoutedCallPhase
import net.fstab.tachiai.core.RoutedFailureInput
import net.fstab.tachiai.core.TransportExceptionKind
import net.fstab.tachiai.core.routedConnectionLimits
import net.fstab.tachiai.core.routedRequestFailure
import net.fstab.tachiai.core.routedRequestHeaderValid
import net.fstab.tachiai.core.routedRequestLimits
import net.fstab.tachiai.core.routedRequestMethod
import net.fstab.tachiai.core.routedTimeoutMs
import okhttp3.Authenticator
import okhttp3.Call
import okhttp3.EventListener
import okhttp3.Credentials
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

// The shared core's limits a configured route adds to each request (#1263):
// the whole call, or a progressing media body's setup until it is accepted.
internal val ROUTED_REQUEST_LIMITS = routedRequestLimits()
// The shared core's limits of a routed request's own connection: timeouts,
// its body and the wait to close its response.
private val CONNECTION_LIMITS = routedConnectionLimits()

internal enum class RoutedHttpsFailureCategory {
    TLS_HANDSHAKE, TLS_PEER, TLS_OTHER, SOCKET_TIMEOUT, DNS, CONNECT, PROTOCOL, INTERRUPTED_IO, IO, OTHER,
    ROUTE_REFUSED,
}
internal enum class RoutedHttpsCallPhase {
    NOT_STARTED, CALL, DNS, CONNECT, TLS, REQUEST_HEADERS, REQUEST_HEADERS_COMPLETE, REQUEST_BODY, RESPONSE_HEADERS, RESPONSE_BODY,
}
internal data class RoutedHttpsFailureDiagnostic(val category: RoutedHttpsFailureCategory,
    val phase: RoutedHttpsCallPhase, val proxyPresent: Boolean, val localCancellationRequested: Boolean,
    val phaseAvailable: Boolean, val routeInactiveObserved: Boolean = false)

// Per-client CONNECT credentials, never a JVM-wide Authenticator or origin header.
// OkHttp synthesizes a preemptive CONNECT challenge; real retries must also match
// the local listener's realm. A failed attempt is not retried indefinitely.
internal fun routeProxyAuthenticator(username: String, password: String, realm: String, port: Int) =
    Authenticator { route, response ->
        val endpoint = route?.proxy?.address() as? java.net.InetSocketAddress
        val local = endpoint?.address?.hostAddress == "127.0.0.1" && endpoint.port == port
        val challenge = response.challenges().any {
            it.scheme.equals("OkHttp-Preemptive", true) ||
                (it.scheme.equals("Basic", true) && it.realm == realm)
        }
        if (!local || response.request.method != "CONNECT" || !challenge ||
            response.request.header("Proxy-Authorization") != null) null
        else response.request.newBuilder()
            .header("Proxy-Authorization", Credentials.basic(username, password)).build()
    }

// Compatibility facade for the existing bounded provider transports. This does
// not decrypt at the proxy, replace TLS verification, widen origin policy, store
// cookies, follow redirects or emit raw URLs/bodies/headers in diagnostics.
internal class RoutedHttpsConnection(
    url: URL,
    private val client: OkHttpClient,
    private val routeActive: () -> Boolean,
    private val allowProgressingMediaBody: Boolean = false,
    private val setupDeadlineFactory: (() -> Unit) -> MediaResponseSetupDeadline = { MediaResponseSetupDeadline(it) },
    private val onDisconnect: (RoutedHttpsConnection) -> Unit = {},
) : HttpsURLConnection(url), ProgressingMediaResponse {
    private val lock = Any()
    // OkHttp body streams are not safe for concurrent read/close. Cancellation
    // must happen outside this lock so it can interrupt the current reader.
    private val responseBodyLock = ReentrantLock()
    private var disconnected = false
    private var disconnectReported = false
    private var responseBodyClosed = false
    private var responseStream: InputStream? = null
    private var call: Call? = null
    private var reply: Response? = null
    private var progressingBody = false
    private var setupDeadline: MediaResponseSetupDeadline? = null
    private var failureObserver: ((RoutedHttpsFailureDiagnostic) -> Unit)? = null
    private var additionalFailureObserver: ((RoutedHttpsFailureDiagnostic) -> Unit)? = null
    private val firstDiagnostic = AtomicReference<RoutedHttpsFailureDiagnostic?>()
    private val phase = AtomicReference(RoutedHttpsCallPhase.NOT_STARTED)
    private val phaseAvailable = AtomicBoolean()
    private val bodyReadStarted = AtomicBoolean()
    val failureDiagnostic: RoutedHttpsFailureDiagnostic? get() = firstDiagnostic.get()
    fun observeFailures(observer: (RoutedHttpsFailureDiagnostic) -> Unit): Boolean = synchronized(lock) {
        if (connected || disconnected || failureObserver != null) false
        else { failureObserver = observer; true }
    }
    // One additional, independent diagnostic consumer. Never replace an earlier
    // observer or allow late/unbounded registration on a dispatched request.
    fun observeAdditionalFailures(observer: (RoutedHttpsFailureDiagnostic) -> Unit): Boolean = synchronized(lock) {
        if (connected || disconnected || additionalFailureObserver != null) false
        else { additionalFailureObserver = observer; true }
    }
    private val headers = linkedMapOf<String, MutableList<String>>()
    private val body = object : ByteArrayOutputStream() {
        override fun write(value: Int) = synchronized(lock) {
            writable(); if (count >= CONNECTION_LIMITS.maxBodyBytes) throw IOException("Route request body exceeds limit")
            super.write(value)
        }
        override fun write(bytes: ByteArray, offset: Int, length: Int) = synchronized(lock) {
            writable(); if (length < 0 || length > CONNECTION_LIMITS.maxBodyBytes - count) throw IOException("Route request body exceeds limit")
            super.write(bytes, offset, length)
        }
        fun erase() { buf.fill(0); reset() }
    }

    init {
        require(url.protocol == "https" && url.userInfo == null && url.ref == null && url.port in listOf(-1, 443))
        instanceFollowRedirects = false
        useCaches = false
        connectTimeout = CONNECTION_LIMITS.defaultTimeoutMs
        readTimeout = CONNECTION_LIMITS.defaultTimeoutMs
    }

    private fun writable() {
        if (disconnected || !routeActive()) throw IOException("Route is closed")
        check(!connected) { "Request already started" }
    }

    override fun setRequestProperty(key: String, value: String) = synchronized(lock) {
        writable(); validateHeader(key, value)
        headers.keys.filter { it.equals(key, true) }.forEach(headers::remove)
        headers[key] = mutableListOf(value)
    }

    override fun addRequestProperty(key: String, value: String) {
        synchronized(lock) {
            writable(); validateHeader(key, value)
            val existing = headers.keys.firstOrNull { it.equals(key, true) } ?: key
            headers.getOrPut(existing) { mutableListOf() }.add(value)
        }
    }

    override fun getRequestProperty(key: String): String? = synchronized(lock) {
        headers.entries.firstOrNull { it.key.equals(key, true) }?.value?.lastOrNull()
    }
    override fun getRequestProperties(): Map<String, List<String>> = synchronized(lock) {
        check(!connected); headers.mapValues { it.value.toList() }
    }

    // The shared core's header grammar (routed_request_header_valid). A
    // header the core cannot receive (an unpaired surrogate) is refused.
    private fun validateHeader(key: String, value: String) {
        require(net.fstab.tachiai.provider.abema.account.coreUrl { routedRequestHeaderValid(key, value) })
    }

    override fun getOutputStream(): OutputStream = synchronized(lock) {
        writable(); check(routedRequestMethod(requestMethod, doOutput).writable); body
    }

    override fun connect() { response() }

    override fun requestProgressingBody() = synchronized(lock) {
        writable()
        check(allowProgressingMediaBody) { "Media response policy unavailable" }
        progressingBody = true
    }

    override fun acceptProgressingBody() {
        val deadline = synchronized(lock) {
            check(progressingBody && connected && !disconnected && routeActive() && reply != null)
            checkNotNull(setupDeadline)
        }
        if (!deadline.acceptBody())
            throw ProviderTransportException(rememberDiagnostic(SocketTimeoutException("Media response setup ended")))
    }

    private fun response(): Response {
        val pending = synchronized(lock) {
            if (disconnected || !routeActive()) throw IOException("Route is closed")
            reply?.let { return it }
            check(call == null) { "Request already started" }
            require(!instanceFollowRedirects && !useCaches)
            val bytes = body.toByteArray()
            val request = try {
                val builder = Request.Builder().url(url)
                headers.forEach { (name, values) -> values.forEach { builder.addHeader(name, it) } }
                // Keep native bounded-reader bytes unchanged. OkHttp otherwise
                // adds gzip and transparently decompresses without caller consent.
                if (headers.keys.none { it.equals("Accept-Encoding", true) }) builder.header("Accept-Encoding", "identity")
                // The shared core's method rules (routed_request_method).
                val method = routedRequestMethod(requestMethod, doOutput)
                require(method.allowed)
                if (progressingBody) require(method.progressing)
                if (!doOutput) require(bytes.isEmpty())
                builder.method(requestMethod, if (method.sendsBody) bytes.toRequestBody() else null).build()
            } finally { body.erase() }
            val configured = client.newBuilder()
                .connectTimeout(routedTimeoutMs(connectTimeout).toLong(), TimeUnit.MILLISECONDS)
                .readTimeout(routedTimeoutMs(readTimeout).toLong(), TimeUnit.MILLISECONDS)
                .callTimeout(if (progressingBody) 0L else ROUTED_REQUEST_LIMITS.callMs.toLong(), TimeUnit.MILLISECONDS)
            // Typed request evidence is always available, independent of the
            // optional diagnostic observer. Preserve an existing listener.
            run {
                val inherited = client.eventListenerFactory
                configured.eventListenerFactory { active ->
                    val original = inherited.create(active)
                    if (original !== EventListener.NONE) original
                    else {
                        phaseAvailable.set(true)
                        object : EventListener() {
                            override fun callStart(call: Call) { phase.set(RoutedHttpsCallPhase.CALL) }
                            override fun dnsStart(call: Call, domainName: String) { phase.set(RoutedHttpsCallPhase.DNS) }
                            override fun connectStart(call: Call, inetSocketAddress: java.net.InetSocketAddress, proxy: java.net.Proxy) {
                                phase.set(RoutedHttpsCallPhase.CONNECT)
                            }
                            override fun secureConnectStart(call: Call) { phase.set(RoutedHttpsCallPhase.TLS) }
                            override fun requestHeadersStart(call: Call) { phase.set(RoutedHttpsCallPhase.REQUEST_HEADERS) }
                            override fun requestHeadersEnd(call: Call, request: Request) {
                                // OkHttp reports responseHeadersStart only once
                                // headers return, not when waiting begins. This
                                // records request completion without claiming
                                // any provider response or reading its fields.
                                phase.set(RoutedHttpsCallPhase.REQUEST_HEADERS_COMPLETE)
                            }
                            override fun requestBodyStart(call: Call) { phase.set(RoutedHttpsCallPhase.REQUEST_BODY) }
                            override fun responseHeadersStart(call: Call) { phase.set(RoutedHttpsCallPhase.RESPONSE_HEADERS) }
                            override fun responseBodyStart(call: Call) { phase.set(RoutedHttpsCallPhase.RESPONSE_BODY) }
                        }
                    }
                }
            }
            val activeClient = configured.build()
            connected = true
            activeClient.newCall(request).also { call = it }
        }
        val result = try {
            if (synchronized(lock) { progressingBody }) {
                val deadline = setupDeadlineFactory(pending::cancel)
                val retained = synchronized(lock) {
                    if (!disconnected) { setupDeadline = deadline; true } else false
                }
                if (!retained) { deadline.close(); throw IOException("Route is closed") }
            }
            pending.execute()
        } catch (error: Exception) {
            val evidence = rememberDiagnostic(error)
            disconnect(); throw ProviderTransportException(evidence)
        }
        return synchronized(lock) {
            if (disconnected || !routeActive()) {
                result.close(); throw IOException("Route is closed")
            }
            result.also { reply = it }
        }
    }

    private fun rememberDiagnostic(error: Exception): ProviderTransportEvidence {
        val localCancellation = synchronized(lock) { disconnected }
        // Match the existing short-circuit admission check. An explicit local
        // disconnect does not establish whether the route is still active.
        val routeActivity = if (localCancellation) null else runCatching(routeActive).getOrNull()
        val cancelled = localCancellation || routeActivity != true
        val setupExpired = synchronized(lock) { setupDeadline?.expired == true }
        val callPhase = phase.get()
        // The shared core classifies the failure (routed_request_failure): a
        // local cancellation, a missed media setup deadline, the error's own
        // evidence, and our route's CONNECT refusal (400/403, named only in
        // diagnostics) or failed dial (502: connect evidence of route
        // unavailability, #271, as desktop's dispatcher answer is, D6).
        // OkHttp can report responseBodyStart only after a first body read has
        // made progress; our owned stream knows a read was entered even when
        // that first read times out.
        val classified = routedRequestFailure(RoutedFailureInput(
            TransportExceptionKind.valueOf(providerTransportExceptionKind(error).name),
            (error as? ProviderTransportFailureCarrier)?.transportFailure?.toCore(), routeConnectStatus(error),
            localCancellation, routeActivity, setupExpired, usingProxy(), phaseAvailable.get(),
            RoutedCallPhase.valueOf(callPhase.name), bodyReadStarted.get()))
        val evidence = classified.record.toEvidence()
        val observers = synchronized(lock) { failureObserver to additionalFailureObserver }
        if (observers.first == null && observers.second == null) return evidence
        val snapshot = RoutedHttpsFailureDiagnostic(RoutedHttpsFailureCategory.valueOf(classified.category.name), callPhase,
            usingProxy(), localCancellation, phaseAvailable.get(), classified.routeInactiveObserved)
        if (firstDiagnostic.compareAndSet(null, snapshot)) {
            try { observers.first?.invoke(snapshot) } catch (_: Throwable) { }
            try { observers.second?.invoke(snapshot) } catch (_: Throwable) { }
        }
        return evidence
    }

    override fun disconnect() {
        val (pending, deadline) = synchronized(lock) {
            if (disconnectReported) return
            disconnected = true
            body.erase()
            headers.clear()
            call to setupDeadline.also { setupDeadline = null }
        }
        deadline?.close()
        pending?.cancel()
        withResponseBodyCleanupLock {
            closeResponseBody()
            synchronized(lock) { call = null; reply = null }
        }
        val notify = synchronized(lock) {
            if (disconnectReported) false else { disconnectReported = true; true }
        }
        if (notify) onDisconnect(this)
    }

    private fun <T> withResponseBodyLock(action: () -> T): T {
        val acquired = try { responseBodyLock.tryLock(CONNECTION_LIMITS.responseCloseWaitMs.toLong(), TimeUnit.MILLISECONDS) }
        catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
            throw IOException("Routed response ownership wait interrupted")
        }
        if (!acquired) throw IOException("Routed response ownership could not be confirmed")
        try { return action() } finally { responseBodyLock.unlock() }
    }

    // Media3 interrupts a cancelled loader before it closes that load's body.
    // Finish this bounded teardown despite that interrupt, then restore it. Reads
    // and input acquisition remain interruptible; actual close errors still fail.
    private fun <T> withResponseBodyCleanupLock(action: () -> T): T {
        val started = System.nanoTime()
        val limit = TimeUnit.MILLISECONDS.toNanos(CONNECTION_LIMITS.responseCloseWaitMs.toLong())
        var interrupted = false
        try {
            while (true) {
                val remaining = limit - (System.nanoTime() - started)
                if (remaining <= 0) throw IOException("Routed response ownership could not be confirmed")
                val acquired = try { responseBodyLock.tryLock(remaining, TimeUnit.NANOSECONDS) }
                catch (_: InterruptedException) { interrupted = true; continue }
                if (!acquired) throw IOException("Routed response ownership could not be confirmed")
                try { return action() } finally { responseBodyLock.unlock() }
            }
        } finally { if (interrupted) Thread.currentThread().interrupt() }
    }

    // Called only with responseBodyLock held. A failed close remains owned and
    // retryable; it must not unregister the connection as confirmed cleanup.
    private fun closeResponseBody() {
        if (responseBodyClosed) return
        synchronized(lock) { reply }?.close()
        responseBodyClosed = true
    }

    private fun checkBodyReadable() {
        if (responseBodyClosed || synchronized(lock) { disconnected } || !routeActive())
            throw IOException("Routed response is closed")
    }

    private fun bodyStream(response: Response): InputStream = withResponseBodyLock {
        checkBodyReadable()
        responseStream ?: object : InputStream() {
            private val input = response.body.byteStream()
            private fun <T> readBody(action: () -> T): T = withResponseBodyLock {
                checkBodyReadable()
                bodyReadStarted.set(true)
                val result = try { action() } catch (error: IOException) {
                    throw ProviderTransportException(rememberDiagnostic(error))
                }
                checkBodyReadable()
                result
            }
            override fun read(): Int = readBody { input.read() }
            override fun read(bytes: ByteArray, offset: Int, length: Int): Int =
                readBody { input.read(bytes, offset, length) }
            override fun skip(count: Long): Long = readBody { input.skip(count) }
            override fun available(): Int = readBody { input.available() }
            override fun close() = withResponseBodyCleanupLock { closeResponseBody() }
        }.also { responseStream = it }
    }

    override fun usingProxy() = client.proxy?.type() == java.net.Proxy.Type.HTTP
    override fun getResponseCode() = response().code
    override fun getResponseMessage() = response().message
    override fun getContentLengthLong() = response().body.contentLength()
    override fun getContentType(): String? = response().header("Content-Type")
    override fun getHeaderField(name: String?): String? = if (name == null) null else response().header(name)
    override fun getHeaderFields(): Map<String, List<String>> = response().headers.toMultimap()
    override fun getInputStream(): InputStream {
        val result = response()
        if (result.code >= 400) throw FileNotFoundException("Provider HTTP request rejected")
        return bodyStream(result)
    }
    override fun getErrorStream(): InputStream? {
        val result = response()
        return if (result.code >= 400) bodyStream(result) else null
    }
    override fun getCipherSuite() = response().handshake?.cipherSuite?.javaName ?: throw IOException("TLS handshake missing")
    override fun getLocalCertificates(): Array<Certificate>? = response().handshake?.localCertificates?.toTypedArray()
    override fun getServerCertificates(): Array<Certificate> = response().handshake?.peerCertificates?.toTypedArray()
        ?: throw IOException("TLS handshake missing")
    override fun setHostnameVerifier(verifier: HostnameVerifier) = throw UnsupportedOperationException("TLS overrides are not allowed")
    override fun setSSLSocketFactory(factory: SSLSocketFactory) = throw UnsupportedOperationException("TLS overrides are not allowed")
    override fun toString() = "RoutedHttpsConnection(redacted)"
}
