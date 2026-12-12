package net.fstab.tachiai.provider.twitch.catalog

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InterruptedIOException
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import javax.net.ssl.HttpsURLConnection
import net.fstab.tachiai.core.TwitchApiRequest
import net.fstab.tachiai.core.TwitchHelixQuery
import net.fstab.tachiai.core.revealTwitchHelixHeaders
import net.fstab.tachiai.core.twitchHelixLimits
import net.fstab.tachiai.core.twitchHelixOperation
import net.fstab.tachiai.core.twitchHelixRetryAtMs
import net.fstab.tachiai.core.twitchHelixUrl
import net.fstab.tachiai.core.twitchHelixUrlValid
import net.fstab.tachiai.core.twitchRequestLimits
import net.fstab.tachiai.platform.network.ProviderTransportEvidence
import net.fstab.tachiai.platform.network.ProviderTransportFailureCarrier
import net.fstab.tachiai.platform.network.providerTransportEvidence
import net.fstab.tachiai.provider.twitch.*
import net.fstab.tachiai.platform.net.refuseProviderRedirect

// The endpoint names are the shared core's (#991).
internal typealias TwitchHelixOperation = net.fstab.tachiai.core.TwitchHelixOperation

// The shared core builds each request's URL and refuses its input (#991).
internal class TwitchHelixRequest private constructor(query: TwitchHelixQuery) {
    val operation: TwitchHelixOperation = twitchHelixOperation(query)
    val url: URL = URL(twitchHelixUrl(query) ?: throw TwitchHelixException(TwitchHelixFailure.INVALID_INPUT))
    override fun toString() = "TwitchHelixRequest(${operation.name}, redacted)"
    companion object {
        fun following(userId: String, after: String? = null) = TwitchHelixRequest(TwitchHelixQuery.Following(userId, after))
        fun followedStreams(userId: String, after: String? = null) = TwitchHelixRequest(TwitchHelixQuery.FollowedStreams(userId, after))
        // A request the shared core planned (Following's reads, #1178).
        fun of(query: TwitchHelixQuery) = TwitchHelixRequest(query)
        fun search(query: String, after: String? = null) = TwitchHelixRequest(TwitchHelixQuery.Search(query, after))
        fun usersById(values: List<String>) = TwitchHelixRequest(TwitchHelixQuery.UsersById(values))
        fun userByLogin(login: String) = TwitchHelixRequest(TwitchHelixQuery.UserByLogin(login))
        fun streams(userIds: List<String> = emptyList(), after: String? = null) =
            TwitchHelixRequest(TwitchHelixQuery.Streams(userIds, after))
        fun video(id: String) = TwitchHelixRequest(TwitchHelixQuery.Video(id))
        fun videos(broadcasterId: String, after: String? = null) = TwitchHelixRequest(TwitchHelixQuery.Videos(broadcasterId, after))
        fun schedule(broadcasterId: String, startEpochMs: Long) = TwitchHelixRequest(TwitchHelixQuery.Schedule(broadcasterId, startEpochMs))
    }
}

// The route wrapper can independently admit only URLs reproducible by the fixed
// operations. No arbitrary host, path, extra key, redirect or query is admitted.
internal fun validTwitchHelixUrl(url: URL): Boolean = try { twitchHelixUrlValid(url.toExternalForm()) } catch (_: Exception) { false }

// The body is read only for status 200; the shared core parses it.
internal class TwitchHelixResponse(val status: Int, val body: String = "", val retryAtEpochMs: Long? = null) {
    init { require(status in 100..599 && (retryAtEpochMs == null || status == 429 && retryAtEpochMs >= 0)) }
    override fun toString() = "TwitchHelixResponse(status=$status, redacted)"
}
internal interface TwitchHelixTransport : AutoCloseable {
    val cleanupConfirmed: Boolean get() = true
    fun execute(accessToken: String, request: TwitchHelixRequest): TwitchHelixResponse
    fun cancelActiveRequest() = Unit
}
internal data class TwitchHelixHttpFailure(val operation: TwitchHelixOperation, val stage: DeviceRequestStage,
    val category: DeviceNetworkFailure, val elapsedMs: Long)
// #271: a request that failed before Twitch answered keeps its route transport
// evidence (no exception, URL or message) for the feed's classification.
internal class TwitchHelixNetworkException(val category: DeviceNetworkFailure,
    override val transportFailure: ProviderTransportEvidence? = null) : IOException(category.name), ProviderTransportFailureCarrier
private class HelixBudgetExceeded : InterruptedIOException()
// The shared core's Helix time limits (#1372), as the web's.
private val HELIX_REQUEST_LIMITS = twitchRequestLimits(TwitchApiRequest.HELIX)
internal val TWITCH_HELIX_RESPONSE_LIMIT: Int = twitchHelixLimits().responseBytes

// One HTTP exchange only. The catalog owns bounded 401/503 retries and checks
// its session lease before dispatch and publication; this transport owns I/O.
internal class TwitchHelixHttpTransport(
    private val open: (URL) -> HttpsURLConnection = { it.openConnection() as HttpsURLConnection },
    private val clockMs: () -> Long = { System.nanoTime() / 1_000_000 },
    private val wallMs: () -> Long = System::currentTimeMillis,
    private val canRequest: () -> Boolean = { true },
    private val onFailure: (TwitchHelixHttpFailure) -> Unit = {},
    private val cleanupWaitMs: Long = 1000,
) : TwitchHelixTransport {
    init { require(cleanupWaitMs in 1..5000) }
    private class Handle(val connection: HttpsURLConnection, waitMs: Long) {
        val disconnect = TwitchCollectionCleanupReceipt(connection, HttpsURLConnection::disconnect, waitMs)
        @Volatile var input: TwitchCollectionCleanupReceipt<java.io.InputStream>? = null
        fun close(): Boolean {
            disconnect.start(); input?.start()
            val read = input?.await() != false
            val disconnected = disconnect.await()
            return read && disconnected
        }
        override fun toString() = "TwitchHelixHttpHandle(redacted)"
    }
    companion object {
        private val pending = ConcurrentHashMap.newKeySet<TwitchHelixHttpTransport>()
        private val retained = ConcurrentLinkedQueue<Any>()
    }
    private val lock = Any()
    private var closed = false
    private var poisoned = false
    private var reserved = false
    private var active: Handle? = null
    private var pauseRevision = 0L
    override val cleanupConfirmed get() = synchronized(lock) { !poisoned && !reserved && active == null }
    private fun poison(handle: Handle?) {
        synchronized(lock) {
            if (!poisoned) { poisoned = true; closed = true; retained.add(this); handle?.let(retained::add) }
        }
    }
    override fun execute(accessToken: String, request: TwitchHelixRequest): TwitchHelixResponse {
        if (!validCatalogAccessToken(accessToken)) throw TwitchHelixException(TwitchHelixFailure.INVALID_INPUT)
        val started = clockMs()
        var handle: Handle? = null
        var ownsReservation = false
        var returning = false
        var revision: Long? = null
        var stage = DeviceRequestStage.OPEN
        fun permitted(): Boolean = try { canRequest() }
            catch (_: Exception) { throw TwitchHelixException(TwitchHelixFailure.INVALID_RESPONSE) }
        fun checkActive() {
            if (synchronized(lock) { closed || poisoned }) throw InterruptedIOException()
            if (synchronized(lock) { revision != null && revision != pauseRevision } || !permitted()) throw DeviceRequestPaused()
            if (synchronized(lock) { closed || poisoned }) throw InterruptedIOException()
            if (synchronized(lock) { revision != null && revision != pauseRevision }) throw DeviceRequestPaused()
            val now = clockMs()
            if (now < started || now - started >= checkNotNull(HELIX_REQUEST_LIMITS.budgetMs)) throw HelixBudgetExceeded()
        }
        try {
            checkActive()
            revision = synchronized(lock) {
                if (closed || poisoned || reserved) throw InterruptedIOException()
                reserved = true; ownsReservation = true; pending.add(this); pauseRevision
            }
            checkActive()
            val http = open(request.url)
            val owned = Handle(http, cleanupWaitMs).also { handle = it }
            synchronized(lock) {
                active = owned // Own a late handle before lifecycle admission can refuse it.
                if (closed) throw InterruptedIOException()
                if (revision != pauseRevision) throw DeviceRequestPaused()
            }
            stage = DeviceRequestStage.CONFIGURE
            http.instanceFollowRedirects = false; http.useCaches = false
            http.connectTimeout = HELIX_REQUEST_LIMITS.connectTimeoutMs.toInt(); http.readTimeout = HELIX_REQUEST_LIMITS.readTimeoutMs.toInt()
            http.requestMethod = "GET"
            // The shared core's Helix headers (#1552).
            val headers = revealTwitchHelixHeaders(accessToken) ?: throw TwitchHelixException(TwitchHelixFailure.INVALID_INPUT)
            headers.forEach { http.setRequestProperty(it.name, it.value) }
            stage = DeviceRequestStage.STATUS
            checkActive(); val status = http.responseCode; refuseProviderRedirect(http, status); checkActive()
            if (status !in 100..599) throw TwitchHelixException(TwitchHelixFailure.INVALID_RESPONSE)
            if (status == 429) {
                val deadline = twitchHelixRetryAtMs(http.getHeaderField("Ratelimit-Reset"), wallMs()); checkActive()
                returning = true; return TwitchHelixResponse(status, retryAtEpochMs = deadline)
            }
            if (status != 200) { returning = true; return TwitchHelixResponse(status) }
            stage = DeviceRequestStage.READ
            if (http.contentLengthLong > TWITCH_HELIX_RESPONSE_LIMIT) throw TwitchHelixException(TwitchHelixFailure.INVALID_RESPONSE)
            val input = http.inputStream
            val inputClose = TwitchCollectionCleanupReceipt(input, java.io.InputStream::close, cleanupWaitMs)
            owned.input = inputClose
            val body = try {
                val bytes = ByteArrayOutputStream(); val buffer = ByteArray(4096)
                while (true) {
                    checkActive(); val count = input.read(buffer); checkActive()
                    if (count < 0) break
                    if (bytes.size() + count > TWITCH_HELIX_RESPONSE_LIMIT) throw TwitchHelixException(TwitchHelixFailure.INVALID_RESPONSE)
                    bytes.write(buffer, 0, count)
                }
                bytes.toString("UTF-8")
            } finally {
                if (!owned.close()) { poison(owned); throw TwitchHelixNetworkException(DeviceNetworkFailure.IO) }
            }
            checkActive()
            returning = true; return TwitchHelixResponse(status, body)
        } catch (error: IOException) {
            val paused = !synchronized(lock) { closed } &&
                (!permitted() || synchronized(lock) { revision != null && revision != pauseRevision })
            val category = if (paused) DeviceNetworkFailure.BACKGROUND else if (error is HelixBudgetExceeded)
                DeviceNetworkFailure.BUDGET else deviceNetworkFailure(error)
            if (!synchronized(lock) { closed }) {
                try { onFailure(TwitchHelixHttpFailure(request.operation, stage, category, (clockMs() - started).coerceIn(0, 120_000))) }
                catch (_: Exception) { throw TwitchHelixException(TwitchHelixFailure.INVALID_RESPONSE) }
            }
            if (paused || error is DeviceRequestPaused) throw DeviceRequestPaused()
            throw TwitchHelixNetworkException(category, providerTransportEvidence(error))
        } catch (error: TwitchHelixException) { throw error }
        catch (_: Exception) { throw TwitchHelixException(TwitchHelixFailure.INVALID_RESPONSE) }
        finally {
            val clean = handle?.close() != false
            if (!clean) poison(handle)
            synchronized(lock) {
                if (active === handle) active = null
                if (ownsReservation) reserved = false
                if (!poisoned && ownsReservation) pending.remove(this)
            }
            if (!clean || synchronized(lock) { poisoned }) throw TwitchHelixNetworkException(DeviceNetworkFailure.IO)
            if (returning) try { checkActive() }
            catch (error: DeviceRequestPaused) { throw error }
            catch (_: HelixBudgetExceeded) { throw TwitchHelixNetworkException(DeviceNetworkFailure.BUDGET) }
            catch (_: IOException) { throw TwitchHelixNetworkException(DeviceNetworkFailure.IO) }
            catch (_: Exception) { throw TwitchHelixException(TwitchHelixFailure.INVALID_RESPONSE) }
        }
    }
    override fun cancelActiveRequest() {
        val request = synchronized(lock) { pauseRevision++; active }
        if (request?.close() == false) poison(request)
        if (synchronized(lock) { poisoned }) throw TwitchHelixNetworkException(DeviceNetworkFailure.IO)
    }
    override fun close() {
        val request = synchronized(lock) { closed = true; active }
        if (request?.close() == false) poison(request)
        if (synchronized(lock) { poisoned }) throw TwitchHelixNetworkException(DeviceNetworkFailure.IO)
    }
    override fun toString() = "TwitchHelixHttpTransport(redacted)"
}
