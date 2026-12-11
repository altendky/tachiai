package net.fstab.tachiai.provider.twitch

import java.net.URI
import java.nio.charset.CharacterCodingException
import net.fstab.tachiai.core.twitchActivationLink
import net.fstab.tachiai.core.twitchDeviceChallenge
import net.fstab.tachiai.core.twitchDeviceCodeValid
import org.json.JSONArray
import org.json.JSONObject

internal enum class DeviceAuthPhase {
    READY, INVALID_CLIENT_ID, REQUESTING, WAITING, PAUSED, VALIDATING, SUCCEEDED,
    CANCELLED, EXPIRED, DENIED, INVALID_CODE, REJECTED, NETWORK_ERROR,
    INVALID_RESPONSE, CLIENT_MISMATCH, SCOPE_MISMATCH, BROWSER_UNAVAILABLE;

    val terminal: Boolean get() = this !in setOf(READY, REQUESTING, WAITING, PAUSED, VALIDATING)
}

// Sensitive responses never cross into UI state, saved state or logs.
internal class DeviceAuthResponse(val status: Int, val fields: Map<String, Any?>) {
    // The decoded fields as the JSON object the shared core reads token and
    // validation answers from (#1491).
    val body: String get() = authJson(fields)
    override fun toString() = "DeviceAuthResponse(redacted)"
}

private fun authJson(value: Any?): String = when (value) {
    null, JSONObject.NULL -> "null"
    is String -> JSONObject.quote(value)
    is Number, is Boolean -> value.toString()
    is Map<*, *> -> value.entries.joinToString(",", "{", "}") { (key, item) -> JSONObject.quote(key.toString()) + ":" + authJson(item) }
    is List<*> -> value.joinToString(",", "[", "]", transform = ::authJson)
    is JSONObject, is JSONArray -> value.toString()
    else -> JSONObject.quote(value.toString())
}

internal class InvalidDeviceResponse : Exception()

internal class DeviceActivation(val userCode: String, val verificationUri: URI) {
    override fun toString() = "DeviceActivation(redacted)"
}

internal class DeviceChallenge(
    val deviceCode: String,
    val activation: DeviceActivation,
    val expiresMs: Long,
    val intervalMs: Long,
) {
    override fun toString() = "DeviceChallenge(redacted)"
}

private fun Map<String, Any?>.boundedString(key: String, max: Int): String =
    (this[key] as? String)?.takeIf { it.isNotEmpty() && it.length <= max }
        ?: throw InvalidDeviceResponse()

// The shared core's checks (#991): a user code of 4 to 64 of A-Za-z0-9-, and
// only Twitch's activation page with the documented parameters, binding any
// URL code to the code shown by our native UI. Never a provider-supplied
// arbitrary URL, redirect target, token or additional query parameter.
internal fun parseDeviceActivation(code: String, verificationUri: String): DeviceActivation {
    // The link is built again, with the same checks, where it is shown.
    try { twitchActivationLink(verificationUri, code) } catch (_: CharacterCodingException) { null }
        ?: throw InvalidDeviceResponse()
    val uri = try { URI(verificationUri) } catch (_: Exception) { throw InvalidDeviceResponse() }
    return DeviceActivation(code, uri)
}

// QR and browser links carry the public user code using Twitch's documented
// prefill parameter, preserving an already-prefilled provider URI exactly.
internal fun twitchActivationUri(activation: DeviceActivation): URI {
    val link = try { twitchActivationLink(activation.verificationUri.toString(), activation.userCode) }
    catch (_: CharacterCodingException) { null }
    return URI(link ?: throw InvalidDeviceResponse())
}

// The lifetime (1 to 3,600 s) and interval (1 to 300 s, 5 s when absent) are
// the shared core's rule (#991).
internal fun parseDeviceChallenge(response: DeviceAuthResponse): DeviceChallenge {
    val fields = response.fields
    val activation = parseDeviceActivation(fields.boundedString("user_code", 64),
        fields.boundedString("verification_uri", 2048))
    val deviceCode = fields.boundedString("device_code", 2048)
    if (!twitchDeviceCodeValid(deviceCode)) throw InvalidDeviceResponse()
    val timing = twitchDeviceChallenge(fields.numberField("expires_in"), fields.numberField("interval"))
        ?: throw InvalidDeviceResponse()
    return DeviceChallenge(deviceCode, activation, timing.expiresMs, timing.intervalMs)
}
