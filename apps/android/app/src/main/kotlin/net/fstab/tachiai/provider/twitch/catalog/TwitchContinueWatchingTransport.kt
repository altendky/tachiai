package net.fstab.tachiai.provider.twitch.catalog

import java.io.ByteArrayOutputStream
import java.net.URL
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import net.fstab.tachiai.core.TwitchApiRequest
import net.fstab.tachiai.core.TwitchGqlRequest
import net.fstab.tachiai.core.revealTwitchGqlHeaders
import net.fstab.tachiai.core.twitchRequestLimits
import net.fstab.tachiai.core.twitchAnswerAccepted
import javax.net.ssl.HttpsURLConnection
import net.fstab.tachiai.core.twitchContinueWatchingRequest
import net.fstab.tachiai.core.twitchGqlUrl
import net.fstab.tachiai.platform.net.refuseProviderRedirect

internal enum class TwitchContinueWatchingFailure { POLICY_REFUSED, INVALID_RESPONSE, USER_MISMATCH, RESPONSE_LIMIT, NETWORK_FAILED, CANCELLED, CLEANUP_FAILED }
internal class TwitchContinueWatchingException(val category: TwitchContinueWatchingFailure) : Exception(category.name, null, false, false)
internal class TwitchContinueWatchingResponse(val status: Int, val page: TwitchContinueWatchingPage? = null,
    val collectionId: String = TWITCH_CONTINUE_WATCHING_ID) {
    init { require(status in 100..599 && (status == 200) == (page != null)) }
    override fun toString() = "TwitchContinueWatchingResponse(redacted)"
}
internal interface TwitchContinueWatchingTransport : AutoCloseable {
    val collectionId: String get() = TWITCH_CONTINUE_WATCHING_ID
    val cleanupConfirmed: Boolean
    fun fetch(accessToken: String, expectedUserId: String, nowEpochMs: Long): TwitchContinueWatchingResponse
    fun cancelActiveRequest()
}

internal val TWITCH_CONTINUE_WATCHING_URL: String = twitchGqlUrl()
// The shared core's GraphQL budget (#1501), for the whole request.
private val GQL_BUDGET_MS: Long = checkNotNull(twitchRequestLimits(TwitchApiRequest.GQL).budgetMs)
// The shared core's fixed request (#991): reduced selections all present in
// the coherent first-party documents, a fixed operation and limit, and no
// arbitrary query, URL or continuation input. The token header stays here.
internal val twitchContinueWatchingRequestBody: ByteArray get() =
    twitchContinueWatchingRequest().toByteArray(Charsets.UTF_8)

// Separate callers can supply separate bounded pools, preventing parent route
// or transport cleanup from occupying the workers needed by its child cleanup.
internal class TwitchCollectionCleanupReceipt<T : Any>(val resource: T, private val action: (T) -> Unit,
    private val waitMs: Long = 1000, private val executor: Executor = nativeWorkers) {
    companion object {
        private val nativeWorkers = ThreadPoolExecutor(2, 2, 0, TimeUnit.MILLISECONDS,
            ArrayBlockingQueue<Runnable>(4), { task -> Thread(task, "twitch-collection-native-close").apply { isDaemon = true } })
    }
    init { require(waitMs in 1..5000) }
    private val lock = Any()
    private val done = CountDownLatch(1)
    private var started = false
    @Volatile private var owner: Thread? = null
    @Volatile private var failed = false
    @Volatile private var successful = false
    val confirmed get() = done.count == 0L && successful && !failed
    fun start() {
        if (!synchronized(lock) { if (started) false else { started = true; true } }) return
        try { executor.execute {
            owner = Thread.currentThread()
            try { action(resource); successful = true } catch (_: Throwable) { failed = true }
            finally { done.countDown() }
        } } catch (_: Throwable) { failed = true; done.countDown() }
    }
    fun await(): Boolean {
        start()
        if (done.count != 0L) {
            if (owner === Thread.currentThread()) { failed = true; return false }
            val end = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(waitMs)
            var interrupted = false
            try {
                while (done.count != 0L) {
                    val remaining = end - System.nanoTime()
                    if (remaining <= 0) { failed = true; return false }
                    try { done.await(remaining, TimeUnit.NANOSECONDS) } catch (_: InterruptedException) { interrupted = true }
                }
            } finally { if (interrupted) Thread.currentThread().interrupt() }
        }
        return confirmed
    }
    override fun toString() = "TwitchCollectionCleanupReceipt(redacted)"
}

// Process-owned uncertainty never expires or disappears through Forget. The
// Android binding checks this before catalog, account and playback admission.
internal object TwitchContinueWatchingAdmission {
    private val poisoned = ConcurrentHashMap.newKeySet<String>()
    private val retained = ConcurrentLinkedQueue<Any>()
    fun poisoned(instanceId: String) = poisoned.contains(instanceId)
    fun poison(instanceId: String, resource: Any) {
        require(net.fstab.tachiai.presentation.validProviderInstanceId(instanceId))
        poisoned.add(instanceId); retained.add(resource)
    }
}

// Mandatory opener owns a private no-cookie/no-ambient-auth route. No default
// opener, browser identity, blank Client-ID, redirects or integrity fallback.
internal class TwitchContinueWatchingHttpTransport(
    private val open: (URL) -> HttpsURLConnection,
    private val canRequest: () -> Boolean,
    private val clockMs: () -> Long = { System.nanoTime() / 1_000_000 },
    private val cleanupWaitMs: Long = 1000,
) : TwitchContinueWatchingTransport {
    private class Handle(val connection: HttpsURLConnection, waitMs: Long) {
        val disconnect = TwitchCollectionCleanupReceipt(connection, HttpsURLConnection::disconnect, waitMs)
        @Volatile var input: TwitchCollectionCleanupReceipt<java.io.InputStream>? = null
        @Volatile var output: TwitchCollectionCleanupReceipt<java.io.OutputStream>? = null
        val confirmed get() = disconnect.confirmed && input?.confirmed != false && output?.confirmed != false
        fun close(): Boolean {
            output?.start(); input?.start(); disconnect.start()
            val out = output?.await() != false; val read = input?.await() != false; val disconnected = disconnect.await()
            return out && read && disconnected
        }
    }
    companion object {
        private val pending = ConcurrentHashMap.newKeySet<TwitchContinueWatchingHttpTransport>()
        private val retained = ConcurrentLinkedQueue<Any>()
    }
    private val lock = Any()
    private var closed = false
    private var poisoned = false
    private var busy = false
    private var revision = 0L
    private var active: Handle? = null
    override val cleanupConfirmed get() = synchronized(lock) { !poisoned && !busy && active == null }
    private fun fail(category: TwitchContinueWatchingFailure): Nothing = throw TwitchContinueWatchingException(category)
    override fun fetch(accessToken: String, expectedUserId: String, nowEpochMs: Long): TwitchContinueWatchingResponse {
        if (!validCatalogAccessToken(accessToken) || !validCatalogUserId(expectedUserId) || nowEpochMs < 0)
            fail(TwitchContinueWatchingFailure.POLICY_REFUSED)
        val began = try { clockMs() } catch (_: Throwable) { fail(TwitchContinueWatchingFailure.CANCELLED) }
        val local = synchronized(lock) {
            if (poisoned) fail(TwitchContinueWatchingFailure.CLEANUP_FAILED)
            if (closed) fail(TwitchContinueWatchingFailure.CANCELLED)
            if (busy) fail(TwitchContinueWatchingFailure.POLICY_REFUSED)
            busy = true; pending.add(this); revision
        }
        var handle: Handle? = null
        var returning = false
        fun check() {
            val now = try { clockMs() } catch (_: Throwable) { fail(TwitchContinueWatchingFailure.CANCELLED) }
            if (!synchronized(lock) { !closed && !poisoned && revision == local } ||
                now < began || now - began < 0 || now - began >= GQL_BUDGET_MS) fail(TwitchContinueWatchingFailure.CANCELLED)
            val allowed = try { canRequest() } catch (_: Throwable) { false }
            val after = try { clockMs() } catch (_: Throwable) { fail(TwitchContinueWatchingFailure.CANCELLED) }
            if (!allowed || !synchronized(lock) { !closed && !poisoned && revision == local } ||
                after < began || after - began < 0 || after - began >= GQL_BUDGET_MS) fail(TwitchContinueWatchingFailure.CANCELLED)
        }
        try {
            check()
            val connection = open(URL(TWITCH_CONTINUE_WATCHING_URL))
            val owned = Handle(connection, cleanupWaitMs); handle = owned
            synchronized(lock) { active = owned }
            check()
            if (connection.url.toExternalForm() != TWITCH_CONTINUE_WATCHING_URL) fail(TwitchContinueWatchingFailure.POLICY_REFUSED)
            connection.instanceFollowRedirects = false; connection.useCaches = false
            // The shared core's GraphQL time limits (#1372), as the web's.
            val limits = twitchRequestLimits(TwitchApiRequest.GQL)
            connection.connectTimeout = limits.connectTimeoutMs.toInt(); connection.readTimeout = limits.readTimeoutMs.toInt()
            connection.requestMethod = "POST"; connection.doOutput = true
            // The shared core's GraphQL headers (#1552).
            val headers = revealTwitchGqlHeaders(TwitchGqlRequest.CONTINUE_WATCHING, accessToken)
                ?: fail(TwitchContinueWatchingFailure.POLICY_REFUSED)
            headers.forEach { connection.setRequestProperty(it.name, it.value) }
            val request = twitchContinueWatchingRequestBody
            connection.setFixedLengthStreamingMode(request.size)
            check()
            val output = connection.outputStream
            owned.output = TwitchCollectionCleanupReceipt(output, java.io.OutputStream::close, cleanupWaitMs)
            check(); output.write(request); check()
            if (!checkNotNull(owned.output).await()) fail(TwitchContinueWatchingFailure.CLEANUP_FAILED)
            check(); val status = connection.responseCode; refuseProviderRedirect(connection, status); check()
            if (status !in 100..599) fail(TwitchContinueWatchingFailure.INVALID_RESPONSE)
            if (status != 200) { returning = true; return TwitchContinueWatchingResponse(status) }
            // The shared core's answer rule (#1552): JSON with at most a UTF-8
            // charset, and a declared length unknown (-1) or above zero.
            val type = connection.contentType
            val length = connection.contentLengthLong
            val declared = length.takeIf { it != -1L }
            if (!twitchAnswerAccepted(type, declared, null)) fail(TwitchContinueWatchingFailure.INVALID_RESPONSE)
            if (length > TWITCH_CONTINUE_WATCHING_BYTES) fail(TwitchContinueWatchingFailure.RESPONSE_LIMIT)
            check(); val input = connection.inputStream
            owned.input = TwitchCollectionCleanupReceipt(input, java.io.InputStream::close, cleanupWaitMs)
            val bytes = ByteArrayOutputStream(); val buffer = ByteArray(4096)
            while (true) {
                check(); val count = input.read(buffer); check()
                if (count < 0) break
                if (bytes.size() + count > TWITCH_CONTINUE_WATCHING_BYTES) fail(TwitchContinueWatchingFailure.RESPONSE_LIMIT)
                bytes.write(buffer, 0, count)
            }
            val raw = bytes.toByteArray()
            try {
                if (!twitchAnswerAccepted(type, declared, raw.size.toLong())) fail(TwitchContinueWatchingFailure.INVALID_RESPONSE)
                val text = try { Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(raw)).toString() }
                catch (_: java.nio.charset.CharacterCodingException) { fail(TwitchContinueWatchingFailure.INVALID_RESPONSE) }
                val page = parseTwitchContinueWatching(text, expectedUserId, nowEpochMs)
                check(); returning = true; return TwitchContinueWatchingResponse(200, page)
            } finally { raw.fill(0); buffer.fill(0); bytes.reset() }
        } catch (error: Throwable) {
            throw if (error is TwitchContinueWatchingException) error else TwitchContinueWatchingException(TwitchContinueWatchingFailure.NETWORK_FAILED)
        } finally {
            val clean = handle?.close() != false
            if (!clean) synchronized(lock) { poisoned = true; retained.add(this); handle?.let(retained::add) }
            try {
                if (!clean || synchronized(lock) { poisoned }) fail(TwitchContinueWatchingFailure.CLEANUP_FAILED)
                if (returning) check()
            } finally {
                synchronized(lock) { busy = false; if (!poisoned) { active = null; pending.remove(this) } }
            }
        }
    }
    override fun cancelActiveRequest() {
        val handle = synchronized(lock) { revision++; active }
        handle?.disconnect?.start()
    }
    override fun close() {
        val handle = synchronized(lock) { closed = true; revision++; active }
        handle?.disconnect?.start()
    }
    override fun toString() = "TwitchContinueWatchingHttpTransport(redacted)"
}
