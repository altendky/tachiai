package net.fstab.tachiai.provider.twitch.catalog

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InterruptedIOException
import java.net.URL
import java.nio.charset.CharacterCodingException
import javax.net.ssl.HttpsURLConnection
import net.fstab.tachiai.core.TwitchOauthEndpoint
import net.fstab.tachiai.core.revealTwitchDeviceTokenForm
import net.fstab.tachiai.core.revealTwitchRefreshForm
import net.fstab.tachiai.core.revealTwitchRevokeForm
import net.fstab.tachiai.core.revealTwitchValidateAuthorization
import net.fstab.tachiai.core.twitchDeviceForm
import net.fstab.tachiai.core.twitchOauthUrl
import net.fstab.tachiai.provider.twitch.*
import net.fstab.tachiai.platform.network.*
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import net.fstab.tachiai.platform.net.refuseProviderRedirect

internal interface TwitchCatalogTransport : AutoCloseable {
    fun device(): DeviceAuthResponse
    fun poll(deviceCode: String): DeviceAuthResponse
    fun validate(accessToken: String): DeviceAuthResponse
    fun refresh(refreshToken: String): DeviceAuthResponse
    // Asks Twitch to revoke an access token; only the status is read. A
    // transport without it fails the attempt, which still ends the local copy.
    fun revoke(accessToken: String): DeviceAuthResponse = throw IOException("Revocation unavailable")
    // Interrupt current I/O for foreground pause without consuming this transport.
    fun cancelActiveRequest() = Unit
}

internal enum class TwitchCatalogAuthEndpoint { DEVICE, POLL, VALIDATE, REFRESH, REVOKE }
internal data class TwitchCatalogHttpFailure(
    val endpoint: TwitchCatalogAuthEndpoint, val stage: DeviceRequestStage,
    val category: DeviceNetworkFailure, val elapsedMs: Long,
)
internal class TwitchCatalogNetworkException(val category: DeviceNetworkFailure,
    override val transportFailure: ProviderTransportEvidence? = null) :
    IOException(category.name), ProviderTransportFailureCarrier
private class CatalogResponseBudgetExceeded : InterruptedIOException()

// Fixed first-party endpoints, one request at a time and no browser cookie jar,
// redirects, TLS exceptions or response/header logging. The owner injects its route.
internal class TwitchCatalogAuthTransport(
    private val open: (URL) -> HttpsURLConnection = { it.openConnection() as HttpsURLConnection },
    private val decode: (String) -> Map<String, Any?> = ::catalogResponseFields,
    private val clockMs: () -> Long = { System.nanoTime() / 1_000_000 },
    private val canRequest: () -> Boolean = { true },
    private val onFailure: (TwitchCatalogHttpFailure) -> Unit = {},
) : TwitchCatalogTransport {
    private val lock = Any()
    private var closed = false
    private var active: HttpsURLConnection? = null
    private var reserved = false
    private var pauseRevision = 0L

    // The shared core's endpoints and form bodies (#991).
    override fun device() = exchange(TwitchCatalogAuthEndpoint.DEVICE, twitchDeviceForm())

    override fun poll(deviceCode: String): DeviceAuthResponse =
        exchange(TwitchCatalogAuthEndpoint.POLL, requireNotNull(secretOrNull { revealTwitchDeviceTokenForm(deviceCode) }))

    override fun validate(accessToken: String): DeviceAuthResponse = exchange(TwitchCatalogAuthEndpoint.VALIDATE,
        authorization = requireNotNull(secretOrNull { revealTwitchValidateAuthorization(accessToken) }))

    override fun refresh(refreshToken: String): DeviceAuthResponse =
        exchange(TwitchCatalogAuthEndpoint.REFRESH, requireNotNull(secretOrNull { revealTwitchRefreshForm(refreshToken) }))

    override fun revoke(accessToken: String): DeviceAuthResponse =
        exchange(TwitchCatalogAuthEndpoint.REVOKE, requireNotNull(secretOrNull { revealTwitchRevokeForm(accessToken) }))

    private fun exchange(endpoint: TwitchCatalogAuthEndpoint, form: String? = null,
        authorization: String? = null): DeviceAuthResponse {
        val started = clockMs()
        var connection: HttpsURLConnection? = null
        var ownsReservation = false
        var revision: Long? = null
        var stage = DeviceRequestStage.OPEN
        fun checkActive() {
            if (synchronized(lock) { closed }) throw InterruptedIOException()
            if (synchronized(lock) { revision != null && revision != pauseRevision }) throw DeviceRequestPaused()
            if (clockMs() - started >= TWITCH_ACCOUNT_POLICY.responseBudgetMs) throw CatalogResponseBudgetExceeded()
            if (!canRequest()) throw DeviceRequestPaused()
        }
        try {
            checkActive()
            revision = synchronized(lock) {
                if (closed) throw InterruptedIOException()
                check(!reserved)
                reserved = true
                ownsReservation = true
                pauseRevision
            }
            val url = twitchOauthUrl(when (endpoint) {
                TwitchCatalogAuthEndpoint.DEVICE -> TwitchOauthEndpoint.DEVICE
                TwitchCatalogAuthEndpoint.VALIDATE -> TwitchOauthEndpoint.VALIDATE
                TwitchCatalogAuthEndpoint.REVOKE -> TwitchOauthEndpoint.REVOKE
                else -> TwitchOauthEndpoint.TOKEN
            })
            // Route preparation may block. Cancellation must remain able to signal
            // the owner and reject a handle returned after pause/close.
            checkActive()
            val request = open(URL(url)).also { connection = it }
            synchronized(lock) {
                if (closed) throw InterruptedIOException()
                if (revision != pauseRevision) throw DeviceRequestPaused()
                active = request
            }
            stage = DeviceRequestStage.CONFIGURE
            request.instanceFollowRedirects = false
            request.connectTimeout = TWITCH_ACCOUNT_POLICY.connectTimeoutMs.toInt()
            request.readTimeout = TWITCH_ACCOUNT_POLICY.readTimeoutMs.toInt()
            request.useCaches = false
            request.requestMethod = if (form == null) "GET" else "POST"
            request.setRequestProperty("Accept", "application/json")
            if (authorization != null) request.setRequestProperty("Authorization", authorization)
            if (form != null) {
                val body = form.toByteArray(Charsets.UTF_8)
                request.doOutput = true
                request.setRequestProperty("Content-Type", "application/x-www-form-urlencoded")
                request.setFixedLengthStreamingMode(body.size)
                stage = DeviceRequestStage.WRITE
                checkActive()
                request.outputStream.use { it.write(body) }
            }
            stage = DeviceRequestStage.STATUS
            checkActive()
            val status = request.responseCode
            refuseProviderRedirect(request, status)
            checkActive()
            // A revocation's answer carries nothing Tachiai reads.
            if (endpoint == TwitchCatalogAuthEndpoint.REVOKE) return DeviceAuthResponse(status, emptyMap())
            // Never consume a redirect target or arbitrary error text.
            if (status != 200 && status != 400) return DeviceAuthResponse(status, emptyMap())
            stage = DeviceRequestStage.READ
            if (request.contentLengthLong > DEVICE_RESPONSE_LIMIT) throw TwitchCatalogAuthException(TwitchCatalogAuthFailure.INVALID_RESPONSE)
            val input = if (status == 200) request.inputStream else request.errorStream
            if (input == null) throw TwitchCatalogAuthException(TwitchCatalogAuthFailure.INVALID_RESPONSE)
            val body = input.use {
                val bytes = ByteArrayOutputStream()
                val buffer = ByteArray(1024)
                while (true) {
                    checkActive()
                    val count = it.read(buffer)
                    checkActive()
                    if (count < 0) break
                    if (bytes.size() + count > DEVICE_RESPONSE_LIMIT) throw TwitchCatalogAuthException(TwitchCatalogAuthFailure.INVALID_RESPONSE)
                    bytes.write(buffer, 0, count)
                }
                bytes.toString("UTF-8")
            }
            stage = DeviceRequestStage.DECODE
            checkActive()
            val fields = decode(body)
            checkActive()
            return DeviceAuthResponse(status, fields)
        } catch (error: IOException) {
            val paused = !synchronized(lock) { closed } &&
                (!canRequest() || synchronized(lock) { revision != null && revision != pauseRevision })
            val category = if (paused) DeviceNetworkFailure.BACKGROUND
                else if (error is CatalogResponseBudgetExceeded) DeviceNetworkFailure.BUDGET else deviceNetworkFailure(error)
            if (!synchronized(lock) { closed }) onFailure(TwitchCatalogHttpFailure(endpoint, stage, category,
                (clockMs() - started).coerceIn(0, 120_000)))
            if (paused || error is DeviceRequestPaused) throw DeviceRequestPaused()
            throw TwitchCatalogNetworkException(category, providerTransportEvidence(error))
        } finally {
            synchronized(lock) {
                if (active === connection) active = null
                if (ownsReservation) reserved = false
            }
            connection?.disconnect()
        }
    }

    override fun close() {
        val request = synchronized(lock) { closed = true; active.also { active = null } }
        request?.disconnect()
    }
    override fun cancelActiveRequest() {
        val request = synchronized(lock) { pauseRevision++; active.also { active = null } }
        request?.disconnect()
    }
    override fun toString() = "TwitchCatalogAuthTransport(redacted)"
}

// A secret the core builds from `read`; null when the core cannot read its text.
private inline fun secretOrNull(read: () -> String?): String? =
    try { read() } catch (_: CharacterCodingException) { null }

private fun catalogResponseFields(body: String): Map<String, Any?> {
    val json = try { JSONObject(body) }
    catch (_: JSONException) { throw TwitchCatalogAuthException(TwitchCatalogAuthFailure.INVALID_RESPONSE) }
    val allowed = setOf("device_code", "user_code", "verification_uri", "interval", "expires_in", "access_token",
        "refresh_token", "token_type", "scope", "scopes", "client_id", "user_id", "login", "error", "message")
    return allowed.filter(json::has).associateWith { key ->
        when (val value = json.opt(key)) {
            null, JSONObject.NULL -> null
            is JSONArray -> (0 until value.length()).map(value::opt)
            else -> value
        }
    }
}
