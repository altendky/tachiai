package net.fstab.tachiai.platform.net

import java.io.ByteArrayOutputStream
import java.io.InterruptedIOException
import java.net.URI
import java.net.URL
import java.nio.charset.CharacterCodingException
import javax.net.ssl.HttpsURLConnection
import net.fstab.tachiai.core.TwitchGqlRequest
import net.fstab.tachiai.core.accessProbeReadableStatus
import net.fstab.tachiai.core.accessProbeRequestAllowed
import net.fstab.tachiai.core.accessProbeTargetAllowed
import net.fstab.tachiai.core.revealTwitchGqlHeaders
import net.fstab.tachiai.core.twitchPlaybackAccessLimits
import net.fstab.tachiai.core.twitchSeekPreviewLimits
import net.fstab.tachiai.platform.NATIVE_HOST_LIMITS

internal typealias AccessProbeEndpoint = net.fstab.tachiai.core.AccessProbeEndpoint
internal enum class AccessProbeOutcome {
    AUTHORIZATION_FIELDS_PRESENT, CLIENT_REJECTED, PROVIDER_ERROR, INVALID_RESPONSE,
    HTTP_REJECTED, DASH_MARKERS_PRESENT, DASH_PROTECTION_MARKERS_PRESENT,
    CHANNEL_MISSING, SOURCE_NOT_ALLOWLISTED, NETWORK_FAILED, CANCELLED,
    DASH_WIDEVINE_MARKERS_PRESENT, HLS_MASTER_MARKERS_PRESENT, HLS_MEDIA_MARKERS_PRESENT,
    HLS_PROTECTION_MARKERS_PRESENT, HLS_ABEMA_KEY_MARKERS_PRESENT,
    DASH_COMMON_ENCRYPTION_MARKERS_PRESENT, DASH_PLAYREADY_MARKERS_PRESENT,
    DASH_CLEARKEY_MARKERS_PRESENT, DASH_MARLIN_MARKERS_PRESENT, DASH_MULTIPLE_DRM_MARKERS_PRESENT,
}
internal data class AccessProbeResult(val endpoint: AccessProbeEndpoint, val outcome: AccessProbeOutcome, val http: Int = 0)

// The shared core's targets (#1560): Twitch's and ABEMA's fixed endpoints,
// and the exact public manifest source as advertised, never a synthesized
// URL. Text the core cannot read (an unpaired surrogate) is refused.
internal fun allowedAccessProbeUri(endpoint: AccessProbeEndpoint, uri: URI): Boolean = try {
    accessProbeTargetAllowed(endpoint, uri.toString())
} catch (_: CharacterCodingException) { false }

// The core's admission of a whole request: its target, and which Client-ID,
// token, body and Twitch error reading it may carry.
private fun allowedAccessProbeRequest(endpoint: AccessProbeEndpoint, uri: URI, body: ByteArray?, token: String?,
    clientId: String?, inspectTwitchErrors: Boolean, blankTwitchClientHeader: Boolean): Boolean = try {
    accessProbeRequestAllowed(endpoint, uri.toString(), clientId, token, body?.size, inspectTwitchErrors,
        blankTwitchClientHeader)
} catch (_: CharacterCodingException) { false }

// Request-local bodies/headers never escape this transport except to the caller's
// classifier. No logging, cookies imported from WebView, redirects or TLS overrides.
internal class AccessProbeHttp(
    private val open: (URL) -> HttpsURLConnection = { it.openConnection() as HttpsURLConnection },
    private val canRequest: () -> Boolean = { true },
    private val clockMs: () -> Long = { System.nanoTime() / 1_000_000 },
) : AutoCloseable {
    private val lock = Any()
    private var closed = false
    private var active: HttpsURLConnection? = null

    fun <T> exchange(
        endpoint: AccessProbeEndpoint, uri: URI,
        body: ByteArray? = null, token: String? = null, clientId: String? = null,
        inspectTwitchErrors: Boolean = false,
        blankTwitchClientHeader: Boolean = false,
        classify: (Int, String) -> T,
    ): T {
        // A blank Client-ID is an explicit authenticated comparison only; it
        // never weakens anonymous or ABEMA policy.
        require(allowedAccessProbeRequest(endpoint, uri, body, token, clientId, inspectTwitchErrors, blankTwitchClientHeader))
        val started = clockMs()
        fun checkActive() {
            if (synchronized(lock) { closed } || !canRequest() || clockMs() - started >= NATIVE_HOST_LIMITS.accessProbeMs) {
                throw InterruptedIOException()
            }
        }
        var connection: HttpsURLConnection? = null
        try {
            checkActive()
            val request = synchronized(lock) {
                checkActive()
                val created = open(uri.toURL())
                if (closed) { created.disconnect(); throw InterruptedIOException() }
                created.also { active = it; connection = it }
            }
            request.instanceFollowRedirects = false
            request.connectTimeout = NATIVE_HOST_LIMITS.accessProbeTimeoutMs.toInt()
            request.readTimeout = NATIVE_HOST_LIMITS.accessProbeTimeoutMs.toInt()
            request.useCaches = false
            request.requestMethod = if (body == null) "GET" else "POST"
            request.setRequestProperty("Accept", when (endpoint) {
                AccessProbeEndpoint.ABEMA_DASH -> "application/dash+xml"
                AccessProbeEndpoint.ABEMA_HLS -> "application/vnd.apple.mpegurl"
                else -> "application/json"
            })
            if (endpoint == AccessProbeEndpoint.TWITCH_ACCESS) {
                // The shared core's GraphQL headers (#1552): playback access
                // with a blank client, otherwise this probe's explicit client.
                val headers = revealTwitchGqlHeaders(if (blankTwitchClientHeader) TwitchGqlRequest.PLAYBACK_ACCESS
                    else TwitchGqlRequest.SEEK_PREVIEWS, token) ?: throw IllegalArgumentException("Invalid token")
                headers.forEach { request.setRequestProperty(it.name, it.value) }
                if (!blankTwitchClientHeader) request.setRequestProperty("Client-ID", clientId)
            }
            if (body != null) {
                request.doOutput = true
                request.setRequestProperty("Content-Type", "application/json")
                request.setFixedLengthStreamingMode(body.size)
                checkActive()
                request.outputStream.use { it.write(body) }
            }
            checkActive()
            val status = request.responseCode
            refuseProviderRedirect(request, status)
            checkActive()
            if (!accessProbeReadableStatus(endpoint, status, inspectTwitchErrors)) {
                return classify(status, "")
            }
            val limit = when (endpoint) {
                AccessProbeEndpoint.ABEMA_CHANNELS -> NATIVE_HOST_LIMITS.accessProbeChannelsBytes
                AccessProbeEndpoint.ABEMA_DASH, AccessProbeEndpoint.ABEMA_HLS -> NATIVE_HOST_LIMITS.accessProbeManifestBytes
                // Playback access, or seek previews' storyboard address.
                AccessProbeEndpoint.TWITCH_ACCESS -> if (inspectTwitchErrors) twitchPlaybackAccessLimits().answerBytes
                    else twitchSeekPreviewLimits().answerBytes
            }
            if (request.contentLengthLong > limit) throw InterruptedIOException()
            val input = if (status == 200) request.inputStream else request.errorStream
            if (input == null) return classify(status, "")
            val text = input.use {
                val bytes = ByteArrayOutputStream()
                val buffer = ByteArray(1024)
                while (true) {
                    checkActive()
                    val count = it.read(buffer)
                    checkActive()
                    if (count < 0) break
                    if (bytes.size() + count > limit) throw InterruptedIOException()
                    bytes.write(buffer, 0, count)
                }
                bytes.toString("UTF-8")
            }
            checkActive()
            return classify(status, text)
        } finally {
            synchronized(lock) { if (active === connection) active = null }
            connection?.disconnect()
        }
    }

    override fun close() {
        val connection = synchronized(lock) { closed = true; active.also { active = null } }
        connection?.disconnect()
    }
}
