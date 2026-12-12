package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.core.AbemaRequest
import net.fstab.tachiai.core.abemaJsonContentType
import net.fstab.tachiai.core.abemaRetryAtMs
import net.fstab.tachiai.core.playbackLimits
import net.fstab.tachiai.platform.network.providerTransportEvidence

import java.io.ByteArrayOutputStream
import java.net.CookieHandler
import java.net.URL
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import javax.net.ssl.HttpsURLConnection
import net.fstab.tachiai.platform.net.refuseProviderRedirect

// The shared core's channel list request (#1300).
private val ABEMA_CHANNEL_URL = abemaUrl(AbemaRequest.Channels)
// One catalog request's time limit, the shared core's (#991).
private val ABEMA_CHANNEL_REQUEST_MS = playbackLimits().catalogRequestMs.toLong()

internal fun validAbemaChannelUrl(url: URL): Boolean = url.toExternalForm() == ABEMA_CHANNEL_URL

// The opener is mandatory: production uses an owned route with authentication
// disabled, including System. Java URL.openConnection can inherit a process-wide
// Authenticator, which Android has no public getter to inspect safely.
internal class AbemaChannelHttpTransport(
    private val open: (URL) -> HttpsURLConnection,
    private val canRequest: () -> Boolean = { true },
    private val clockMs: () -> Long = { System.nanoTime() / 1_000_000 },
    private val wallMs: () -> Long = System::currentTimeMillis,
    private val onFailure: (Exception) -> Unit = {},
) : AbemaChannelTransport {
    private class Handle(val connection: HttpsURLConnection) {
        private val lock = Any()
        private var started = false
        private var completed = false
        private var failed = false
        private var disconnectThread: Thread? = null
        private val completion = CountDownLatch(1)
        fun disconnect(): Boolean {
            val first = synchronized(lock) {
                if (started) false else { started = true; disconnectThread = Thread.currentThread(); true }
            }
            if (!first) {
                // Cancellation may release the request worker before the same
                // disconnect returns. Join its result rather than report an
                // in-progress cleanup as failed. Reentrant or uncertain cleanup
                // still fails closed; production callers run on owned workers.
                synchronized(lock) {
                    if (completed) return !failed
                    if (disconnectThread === Thread.currentThread()) return false
                }
                val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
                var interrupted = false
                try {
                    while (true) {
                        val remaining = deadline - System.nanoTime()
                        if (remaining <= 0) return false
                        try {
                            if (!completion.await(remaining, TimeUnit.NANOSECONDS)) return false
                            break
                        } catch (_: InterruptedException) { interrupted = true }
                    }
                } finally { if (interrupted) Thread.currentThread().interrupt() }
                return synchronized(lock) { completed && !failed }
            }
            var success = false
            try { connection.disconnect(); success = true } catch (_: Exception) { }
            finally {
                synchronized(lock) { completed = true; failed = !success; disconnectThread = null }
                completion.countDown()
            }
            return success
        }
    }

    private val lock = Any()
    private var closed = false
    private var poisoned = false
    private var busy = false
    private var revision = 0L
    private var active: Handle? = null

    override fun fetch(): AbemaChannelResponse {
        var handle: Handle? = null
        var reserved = false
        var returning = false
        var started = 0L
        var current = 0L
        try {
            started = clockMs()
            current = synchronized(lock) {
                if (poisoned) fail(AbemaChannelFailure.CLEANUP_FAILED)
                if (closed) fail(AbemaChannelFailure.CANCELLED)
                if (busy) fail(AbemaChannelFailure.POLICY_REFUSED)
                busy = true; reserved = true; revision
            }
            fun checkActive() = checkActive(current, started, handle)
            checkActive()
            val request = open(URL(ABEMA_CHANNEL_URL))
            val owned = Handle(request).also { handle = it }
            checkActive()
            synchronized(lock) {
                if (closed || revision != current) fail(AbemaChannelFailure.CANCELLED)
                active = owned
            }
            request.instanceFollowRedirects = false
            request.connectTimeout = ABEMA_CONNECT_MS
            request.readTimeout = ABEMA_READ_MS
            request.useCaches = false
            request.requestMethod = "GET"
            request.setRequestProperty("Accept", "application/json")
            checkActive()
            val status = request.responseCode
            refuseProviderRedirect(request, status)
            checkActive()
            if (status !in 100..599) fail(AbemaChannelFailure.INVALID_RESPONSE)
            if (status != 200) {
                val retry = if (status == 429) retryDeadline(request.getHeaderField("Retry-After")) else null
                checkActive()
                returning = true
                return AbemaChannelResponse(status, retryAtEpochMs = retry)
            }
            if (!abemaJsonContentType(request.contentType)) fail(AbemaChannelFailure.INVALID_RESPONSE)
            val length = request.contentLengthLong
            if (length > ABEMA_CHANNEL_RESPONSE_LIMIT) fail(AbemaChannelFailure.RESPONSE_LIMIT)
            if (length < -1 || length == 0L) fail(AbemaChannelFailure.INVALID_RESPONSE)
            checkActive()
            val bytes = request.inputStream.use { input ->
                val output = ByteArrayOutputStream()
                val buffer = ByteArray(8192)
                while (true) {
                    checkActive()
                    val count = input.read(buffer)
                    checkActive()
                    if (count < 0) break
                    if (output.size() + count > ABEMA_CHANNEL_RESPONSE_LIMIT) fail(AbemaChannelFailure.RESPONSE_LIMIT)
                    output.write(buffer, 0, count)
                }
                output.toByteArray()
            }
            checkActive()
            if (length >= 0 && bytes.size.toLong() != length) fail(AbemaChannelFailure.INVALID_RESPONSE)
            val body = try {
                Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes)).toString()
            } catch (_: Exception) { fail(AbemaChannelFailure.INVALID_RESPONSE) }
            val entries = parseAbemaChannelResponse(body)
            checkActive()
            returning = true
            return AbemaChannelResponse(status, entries)
        } catch (error: Exception) {
            val safe = if (error is AbemaChannelException) error else AbemaChannelException(
                AbemaChannelFailure.NETWORK_FAILED, providerTransportEvidence(error))
            report(safe)
            throw safe
        } finally {
            val clean = handle?.disconnect() != false
            if (!clean) poison()
            try {
                if (!clean) fail(AbemaChannelFailure.CLEANUP_FAILED)
                if (returning) checkActive(current, started, handle)
            } catch (error: Exception) {
                val safe = if (error is AbemaChannelException) error else AbemaChannelException(
                    AbemaChannelFailure.NETWORK_FAILED, providerTransportEvidence(error))
                if (clean) report(safe)
                throw safe
            } finally {
                synchronized(lock) {
                    if (active === handle) active = null
                    if (reserved) busy = false
                }
            }
        }
    }

    private fun checkActive(current: Long, started: Long, handle: Handle?) {
        synchronized(lock) {
            if (poisoned) fail(AbemaChannelFailure.CLEANUP_FAILED)
            if (closed || revision != current) fail(AbemaChannelFailure.CANCELLED)
        }
        if (Thread.currentThread().isInterrupted || !canRequest()) fail(AbemaChannelFailure.CANCELLED)
        val elapsed = clockMs() - started
        if (elapsed !in 0 until ABEMA_CHANNEL_REQUEST_MS) fail(AbemaChannelFailure.TIME_LIMIT_REACHED)
        if (CookieHandler.getDefault() != null) fail(AbemaChannelFailure.COOKIE_HANDLER_REFUSED)
        handle?.let { if (!validAbemaChannelUrl(it.connection.url)) fail(AbemaChannelFailure.POLICY_REFUSED) }
    }

    // The core's Retry-After rule: seconds (at most a day) or an RFC 1123
    // date kept within the next day; anything else is unknown.
    private fun retryDeadline(header: String?): Long? = abemaRetryAtMs(header, wallMs())

    override fun cancelActiveRequest() {
        val handle = synchronized(lock) { revision++; active }
        if (handle?.disconnect() == false) { poison(); fail(AbemaChannelFailure.CLEANUP_FAILED) }
    }

    override fun close() {
        val handle = synchronized(lock) {
            if (closed) return
            closed = true; revision++; active
        }
        if (handle?.disconnect() == false) { poison(); fail(AbemaChannelFailure.CLEANUP_FAILED) }
    }

    private fun poison() {
        val first = synchronized(lock) {
            if (poisoned) false else { poisoned = true; revision++; true }
        }
        if (first) report(AbemaChannelException(AbemaChannelFailure.CLEANUP_FAILED))
    }
    private fun report(error: AbemaChannelException) { runCatching { onFailure(error) } }
    private fun fail(category: AbemaChannelFailure): Nothing = throw AbemaChannelException(category)
    override fun toString() = "AbemaChannelHttpTransport(redacted)"
}
