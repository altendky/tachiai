package net.fstab.tachiai.provider.abema.account

import java.io.ByteArrayOutputStream
import java.net.CookieHandler
import java.net.URL
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.SynchronousQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.HttpsURLConnection
import net.fstab.tachiai.core.AbemaProfileAnswer
import net.fstab.tachiai.core.AbemaRequest
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.core.abemaAccountContentType
import net.fstab.tachiai.core.abemaDeviceLinkRenewalUrl
import net.fstab.tachiai.core.abemaProfileAnswer
import net.fstab.tachiai.platform.diagnostics.diagnosticMessage
import net.fstab.tachiai.platform.diagnostics.logTag
import net.fstab.tachiai.platform.network.providerTransportEvidence
import net.fstab.tachiai.provider.abema.ABEMA_CONNECT_MS
import net.fstab.tachiai.provider.abema.ABEMA_READ_MS
import net.fstab.tachiai.provider.abema.abemaUrl
import net.fstab.tachiai.platform.net.refuseProviderRedirect

internal sealed interface AbemaAccountProfileResult {
    class Identity(val id: String) : AbemaAccountProfileResult { override fun toString() = "AbemaAccountProfileResult.Identity(redacted)" }
    data object Rejected : AbemaAccountProfileResult
    data object Inconclusive : AbemaAccountProfileResult
}
internal enum class AbemaAccountEmailResult { REGISTERED, UNREGISTERED, REJECTED, INCONCLUSIVE }
internal interface AbemaAccountTransport : AutoCloseable {
    fun profile(id: String, bearer: String): AbemaAccountProfileResult
    fun subscriptionProfile(id: String, bearer: String): AbemaSubscriptionProfileResult = AbemaSubscriptionProfileResult.Inconclusive
    fun emailRegistration(id: String, bearer: String): AbemaAccountEmailResult = AbemaAccountEmailResult.INCONCLUSIVE
    // One device-token request: the TV's QR sign-in (#1989) and the debug trial (#196).
    fun deviceToken(body: String, bearer: String): AbemaDeviceTokenReply = throw AbemaAccountException(AbemaAccountFailure.REFUSED)
    // One bearer renewal as ABEMA's web client sends it, with the saved
    // session cookie and no bearer: a device session's renewal and the
    // debug trial (#1989).
    fun accessToken(body: String, cookie: String?): AbemaDeviceTokenReply = throw AbemaAccountException(AbemaAccountFailure.REFUSED)
    // One sign-in with an ID and one-time password, with the guest's bearer:
    // a TV's sign-in and the debug trial (#2040). Never retried.
    fun oneTimePasswordLogin(body: String, bearer: String): AbemaDeviceTokenReply = throw AbemaAccountException(AbemaAccountFailure.REFUSED)
    fun cancelActiveRequest()
}
// body is null when it was not read: not a 200 or 4xx, or a refusal that is not JSON.
// cookies are the answer's Set-Cookie headers (secret), kept only in memory.
// Also the one-time password sign-in's answer (#2040).
internal class AbemaDeviceTokenReply(val status: Int, val body: String?, val cookies: List<String> = emptyList()) {
    override fun toString() = "AbemaDeviceTokenReply(redacted)"
}

// Account-owned native close only. Each resource has one bounded first attempt;
// a timeout, Throwable or reentrant wait is permanently unconfirmed even if the
// daemon eventually returns. The receipt keeps the original resource identity.
internal class AbemaAccountCleanupReceipt<T : Any>(val resource: T, private val cleanup: (T) -> Unit,
    private val waitMs: Long = 1000) {
    companion object {
        // #783: every close starts at once on its own thread, never queued. An
        // HTTP connection's stream close may block until its disconnect runs,
        // so the two must run together. Two threads with a two-slot queue
        // refused both halves when two feeds stopped at once, which poisoned
        // a cleanup that would have confirmed. Only more than WORKER_LIMIT
        // closes running at once are refused, and that still fails closed.
        internal const val WORKER_LIMIT = 32
        private val workers = ThreadPoolExecutor(0, WORKER_LIMIT, 30L, TimeUnit.SECONDS,
            SynchronousQueue<Runnable>(), { task -> Thread(task, "abema-account-cleanup").apply { isDaemon = true } })
    }
    private val lock = Any()
    private val finished = CountDownLatch(1)
    private var started = false
    @Volatile private var owner: Thread? = null
    @Volatile private var failed = false
    @Volatile private var successful = false
    // Why this receipt is unconfirmed (#783), as a closed name for diagnostics.
    @Volatile var failureReason: String? = null
        private set
    private fun fail(reason: String) { if (failureReason == null) failureReason = reason; failed = true }
    val confirmed get() = finished.count == 0L && successful && !failed
    fun start() {
        val first = synchronized(lock) { if (started) false else { started = true; true } }
        if (first) {
            try { workers.execute {
                owner = Thread.currentThread()
                try { cleanup(resource); successful = true } catch (_: Throwable) { fail("THREW") }
                finally { finished.countDown() }
            } } catch (_: Throwable) { fail("REJECTED"); finished.countDown() }
        }
    }
    fun await(): Boolean {
        start()
        if (finished.count != 0L) {
            if (owner === Thread.currentThread()) { fail("REENTRANT"); return false }
            val end = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(waitMs)
            var interrupted = false
            try {
                while (finished.count != 0L) {
                    val left = end - System.nanoTime(); if (left <= 0) { fail("TIMEOUT"); return false }
                    try { finished.await(left, TimeUnit.NANOSECONDS) } catch (_: InterruptedException) { interrupted = true }
                }
            } finally { if (interrupted) Thread.currentThread().interrupt() }
        }
        return confirmed
    }
    override fun toString() = "AbemaAccountCleanupReceipt(redacted)"
}

// Which half of an account HTTP connection's cleanup was unconfirmed (#783).
internal fun accountHttpCleanupLine(stream: String, disconnect: String) =
    diagnosticMessage(DiagnosticTag.ABEMA_ACCOUNT, DiagnosticKey.ACCOUNT_HTTP to "CLEANUP_UNCONFIRMED",
        DiagnosticKey.STREAM to stream, DiagnosticKey.DISCONNECT to disconnect)

// The supplied opener MUST be an owned credential-free route: no ambient
// Authenticator, proxy credentials or cookie jar. Java's default opener is not
// an allowed fallback. Every return follows confirmed connection cleanup.
internal class AbemaAccountHttpTransport(
    private val open: (URL) -> HttpsURLConnection,
    private val canRequest: () -> Boolean,
    private val elapsedMs: () -> Long,
    private val wallMs: () -> Long,
    private val cleanupWaitMs: Long = 1000,
) : AbemaAccountTransport {
    companion object {
        // Rejected/late/failed cleanup remains retained until process restart.
        private val retained = ConcurrentLinkedQueue<Handle>()
        private const val COOKIE_CHARS = 8192
    }
    init { require(cleanupWaitMs in 1..5000) }
    private class Handle(val connection: HttpsURLConnection, waitMs: Long) {
        private val lock = Any()
        private val disconnect = AbemaAccountCleanupReceipt(connection, HttpsURLConnection::disconnect, waitMs)
        private var input: AbemaAccountCleanupReceipt<java.io.InputStream>? = null
        val retainedOnce = AtomicBoolean()
        private val wait = waitMs
        fun own(stream: java.io.InputStream) { synchronized(lock) { check(input == null); input = AbemaAccountCleanupReceipt(stream, java.io.InputStream::close, wait) } }
        val confirmed get() = disconnect.confirmed && synchronized(lock) { input?.confirmed != false }
        fun cleanup(): Boolean {
            val stream = synchronized(lock) { input }
            // Initiate both exactly once before either bounded wait. Disconnect
            // may signal a blocked read/close; uncertainty never releases route.
            stream?.start(); disconnect.start()
            val streamClosed = stream?.await() != false
            val disconnected = disconnect.await()
            if (!streamClosed || !disconnected) runCatching {
                android.util.Log.d(DiagnosticTag.ABEMA_ACCOUNT.logTag, accountHttpCleanupLine(
                    stream?.let { if (streamClosed) "OK" else it.failureReason ?: "UNCONFIRMED" } ?: "NONE",
                    if (disconnected) "OK" else disconnect.failureReason ?: "UNCONFIRMED"))
            }
            return streamClosed && disconnected
        }
    }
    private val lock = Any()
    private var closed = false
    private var poisoned = false
    private var busy = false
    private var revision = 0L
    private var active: Handle? = null
    val cleanupConfirmed: Boolean get() = synchronized(lock) { !poisoned && !busy && active == null }
    private fun poison(handle: Handle?) {
        synchronized(lock) { poisoned = true }
        if (handle != null && handle.retainedOnce.compareAndSet(false, true)) retained.add(handle)
    }
    private class Reply(val status: Int, val body: String?, val cookies: List<String> = emptyList()) {
        override fun toString() = "AbemaAccountReply(redacted)"
    }
    // A null bearer sends no Authorization; cookie is sent as written. With
    // keepCookies the answer's Set-Cookie headers are returned, never stored.
    private fun request(url: URL, bearer: String?, sent: String? = null, cookie: String? = null,
        keepCookies: Boolean = false): Reply {
        val revision = synchronized(lock) {
            if (closed || poisoned || busy) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
            busy = true; this.revision
        }
        val began = elapsedMs()
        fun checkCurrent() {
            if (CookieHandler.getDefault() != null) throw AbemaAccountException(AbemaAccountFailure.NOT_VERIFIED)
            if (!synchronized(lock) { !closed && !poisoned && this.revision == revision } || !canRequest())
                throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
            val now = elapsedMs()
            if (began < 0 || now < began || now - began >= ABEMA_ACCOUNT_LIMITS.requestMs)
                throw AbemaAccountException(AbemaAccountFailure.TIME_LIMIT_REACHED)
        }
        var handle: Handle? = null
        var input: java.io.InputStream? = null
        try {
            checkCurrent()
            if (bearer != null && !validGuestBearer(bearer)) accountRefused()
            if (cookie != null && (cookie.length > COOKIE_CHARS || cookie.any { it < ' ' || it > '~' })) accountRefused()
            handle = Handle(open(url), cleanupWaitMs)
            synchronized(lock) { active = handle }
            val connection = handle.connection
            checkCurrent()
            if (connection.url.toExternalForm() != url.toExternalForm()) accountRefused()
            connection.instanceFollowRedirects = false; connection.useCaches = false
            connection.connectTimeout = ABEMA_CONNECT_MS; connection.readTimeout = ABEMA_READ_MS
            connection.requestMethod = if (sent == null) "GET" else "POST"
            connection.setRequestProperty("Accept", "application/json")
            if (bearer != null) connection.setRequestProperty("Authorization", "Bearer $bearer")
            if (cookie != null) connection.setRequestProperty("Cookie", cookie)
            if (sent != null) {
                val bytes = sent.toByteArray(Charsets.UTF_8)
                if (bytes.size > ABEMA_ACCOUNT_BYTES.requestBytes) accountRefused()
                connection.doOutput = true; connection.setFixedLengthStreamingMode(bytes.size)
                connection.setRequestProperty("Content-Type", "application/json")
                try { connection.outputStream.use { checkCurrent(); it.write(bytes); checkCurrent() } }
                finally { bytes.fill(0) }
            }
            checkCurrent(); val status = connection.responseCode; refuseProviderRedirect(connection, status); checkCurrent()
            if (connection.url.toExternalForm() != url.toExternalForm()) accountRefused()
            val cookies = if (!keepCookies) emptyList() else connection.headerFields.entries
                .filter { (name, _) -> name.equals("Set-Cookie", ignoreCase = true) }.flatMap { it.value.orEmpty() }
            // Unknown success/refusal/redirect never opens a response body; a
            // device-token refusal's names why, when it is JSON.
            val refusal = sent != null && status in 400..499
            if (status != 200 && !refusal) return Reply(status, null, cookies)
            if (refusal && !abemaAccountContentType(connection.contentType)) return Reply(status, null, cookies)
            val type = connection.contentType ?: accountRefused()
            if (!abemaAccountContentType(type)) accountRefused()
            val length = connection.contentLengthLong
            if (length > ABEMA_ACCOUNT_BYTES.responseBytes) accountRefused()
            input = if (refusal) connection.errorStream ?: return Reply(status, null, cookies) else connection.inputStream
            handle.own(input)
            val bytes = ByteArrayOutputStream()
            val buffer = ByteArray(4096)
            try {
                while (true) {
                    checkCurrent(); val count = input.read(buffer); checkCurrent()
                    if (count < 0) break
                    if (bytes.size() + count > ABEMA_ACCOUNT_BYTES.responseBytes) accountRefused()
                    bytes.write(buffer, 0, count)
                }
                if (length >= 0 && length != bytes.size().toLong()) accountRefused()
                val response = bytes.toByteArray()
                try { return Reply(status, strictAccountUtf8(response), cookies) } finally { response.fill(0) }
            } finally { buffer.fill(0) }
        } catch (error: AbemaAccountException) { throw error }
        catch (error: Throwable) { throw AbemaAccountException(AbemaAccountFailure.TEMPORARY, providerTransportEvidence(error)) }
        finally {
            val failed = handle?.cleanup() == false || synchronized(lock) { poisoned }
            if (failed) poison(handle)
            synchronized(lock) { if (!failed && active === handle) active = null; busy = false }
            if (failed) throw AbemaAccountException(AbemaAccountFailure.CLEANUP_FAILED)
            checkCurrent()
        }
    }
    override fun profile(id: String, bearer: String): AbemaAccountProfileResult {
        if (!accountId(id)) accountRefused()
        val result = request(URL(abemaUrl(AbemaRequest.Profile(id))), bearer)
        return when (abemaProfileAnswer(result.status)) {
            AbemaProfileAnswer.READ -> AbemaAccountProfileResult.Identity(parseAbemaAccountProfile(result.body ?: accountRefused()))
            AbemaProfileAnswer.REJECTED -> AbemaAccountProfileResult.Rejected
            AbemaProfileAnswer.INCONCLUSIVE -> AbemaAccountProfileResult.Inconclusive
        }
    }
    override fun subscriptionProfile(id: String, bearer: String): AbemaSubscriptionProfileResult {
        if (!accountId(id)) accountRefused()
        val result = request(URL(abemaUrl(AbemaRequest.Profile(id))), bearer)
        return when (abemaProfileAnswer(result.status)) {
            AbemaProfileAnswer.READ -> parseAbemaSubscriptionProfile(result.body ?: accountRefused(), id, wallMs())
            AbemaProfileAnswer.REJECTED -> AbemaSubscriptionProfileResult.Rejected
            AbemaProfileAnswer.INCONCLUSIVE -> AbemaSubscriptionProfileResult.Inconclusive
        }
    }
    override fun emailRegistration(id: String, bearer: String): AbemaAccountEmailResult {
        if (!accountId(id)) accountRefused()
        val result = request(URL(abemaUrl(AbemaRequest.Email(id))), bearer)
        return abemaAccountEmailResult(result.status, result.body)
    }
    override fun deviceToken(body: String, bearer: String): AbemaDeviceTokenReply {
        val result = request(URL(abemaUrl(AbemaRequest.DeviceToken)), bearer, body, keepCookies = true)
        return AbemaDeviceTokenReply(result.status, result.body, result.cookies)
    }
    override fun accessToken(body: String, cookie: String?): AbemaDeviceTokenReply {
        val result = request(URL(abemaDeviceLinkRenewalUrl()), null, body, cookie, keepCookies = true)
        return AbemaDeviceTokenReply(result.status, result.body, result.cookies)
    }
    override fun oneTimePasswordLogin(body: String, bearer: String): AbemaDeviceTokenReply {
        val result = request(URL(abemaUrl(AbemaRequest.OneTimePasswordLogin)), bearer, body, keepCookies = true)
        return AbemaDeviceTokenReply(result.status, result.body, result.cookies)
    }
    override fun cancelActiveRequest() {
        val pending = synchronized(lock) { revision++; active }
        if (pending?.cleanup() == false) poison(pending)
    }
    override fun close() {
        synchronized(lock) { closed = true }; cancelActiveRequest()
        if (synchronized(lock) { busy }) poison(synchronized(lock) { active })
        if (synchronized(lock) { poisoned }) throw AbemaAccountException(AbemaAccountFailure.CLEANUP_FAILED)
    }
    override fun toString() = "AbemaAccountHttpTransport(redacted)"
}
