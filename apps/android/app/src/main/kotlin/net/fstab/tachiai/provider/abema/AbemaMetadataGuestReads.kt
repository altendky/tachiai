package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.core.AbemaDeviceChallengeField
import net.fstab.tachiai.core.AbemaGuestField
import net.fstab.tachiai.core.abemaChallengeBodyValid
import net.fstab.tachiai.core.abemaDeviceChallengeExpiresIn
import net.fstab.tachiai.core.abemaDeviceTokenRefusal
import net.fstab.tachiai.core.abemaGuestProfileUserId
import net.fstab.tachiai.core.revealAbemaDeviceChallengeValue
import net.fstab.tachiai.core.revealAbemaGuestValue

// The metadata runtime's guest chain, read by the shared core (#1300): the
// page sends each request with ABEMA's own models and returns the answer;
// the core reads it here. Each read is null when the core refuses the answer
// (or a string it cannot receive). Values stay in memory, never in a
// diagnostic, log or IPC message.

internal class AbemaGuestIdentity(val userId: String, val bearer: String) {
    override fun toString() = "AbemaGuestIdentity(redacted)"
}

internal fun abemaGuestRead(text: String): AbemaGuestIdentity? = runCatching {
    AbemaGuestIdentity(revealAbemaGuestValue(text, AbemaGuestField.USER_ID),
        revealAbemaGuestValue(text, AbemaGuestField.ACCESS_TOKEN))
}.getOrNull()

// The guest's own profile ID; the caller compares it with the guest's.
internal fun abemaGuestProfileRead(text: String): String? = runCatching { abemaGuestProfileUserId(text) }.getOrNull()

// Whether the page's device-authorization request body is exactly this client's.
internal fun abemaChallengeBodyRead(body: String, clientId: String): Boolean =
    runCatching { abemaChallengeBodyValid(body, clientId) }.getOrDefault(false)

internal class AbemaDeviceChallenge(val deviceCode: String, val verificationUri: String, val userCode: String, val expiresIn: Long) {
    override fun toString() = "AbemaDeviceChallenge(redacted)"
}

// A device sign-in's challenge: the TV's QR sign-in (#1989) and the debug
// trial (#196), with the token request body the page built for it. requestedElapsedMs is the operation's start,
// before the challenge was requested, so it never outlasts the provider's.
internal class AbemaDeviceLink(val guest: AbemaGuestIdentity, val challenge: AbemaDeviceChallenge, val tokenBody: String,
    val requestedElapsedMs: Long) {
    override fun toString() = "AbemaDeviceLink(redacted)"
}

internal fun abemaDeviceChallengeRead(text: String): AbemaDeviceChallenge? = runCatching {
    AbemaDeviceChallenge(revealAbemaDeviceChallengeValue(text, AbemaDeviceChallengeField.DEVICE_CODE),
        revealAbemaDeviceChallengeValue(text, AbemaDeviceChallengeField.VERIFICATION_URI),
        revealAbemaDeviceChallengeValue(text, AbemaDeviceChallengeField.USER_CODE), abemaDeviceChallengeExpiresIn(text))
}.getOrNull()

// The device-token observation's closed category from the page's HTTP
// category and, when the page read the refusal body, the core's reading of
// it. A body the page did not read (success, oversized or invalid UTF-8)
// comes back empty with the page's reason.
internal fun abemaDeviceTokenRead(http: String, schema: String?, text: String): String? = runCatching {
    val (shape, code, reason) = when (schema) {
        null -> abemaDeviceTokenRefusal(text).let { Triple(it.schema, it.code, it.reason) }
        "NOT_READ" -> Triple(schema, "NOT_OBSERVED", "NOT_OBSERVED").takeIf { text.isEmpty() }
        "OVERSIZED", "INVALID_UTF8" -> Triple(schema, "UNVERIFIED", "UNVERIFIED").takeIf { text.isEmpty() }
        else -> null
    } ?: return null
    AbemaDeviceTokenObservation.category(http, shape, code, reason)
}.getOrNull()
