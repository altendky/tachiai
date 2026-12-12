package net.fstab.tachiai.provider.abema.account

import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import net.fstab.tachiai.core.AbemaAccountCheck
import net.fstab.tachiai.core.AbemaAccountException as CoreAccountException
import net.fstab.tachiai.core.AbemaAccountProfile
import net.fstab.tachiai.core.AbemaAccountValue
import net.fstab.tachiai.core.AbemaEmailRegistration
import net.fstab.tachiai.core.abemaAccountCheckFailure
import net.fstab.tachiai.core.abemaAccountEmailCheck
import net.fstab.tachiai.core.abemaAccountProfileCheck
import net.fstab.tachiai.core.abemaAccountValueValid
import net.fstab.tachiai.core.abemaBearerDeviceId
import net.fstab.tachiai.core.abemaBearerExpiryMs
import net.fstab.tachiai.core.abemaEmailRegistration
import net.fstab.tachiai.core.abemaProfileUserId
import net.fstab.tachiai.core.abemaTokenBodyValid
import net.fstab.tachiai.core.abemaVerificationUriValid
import net.fstab.tachiai.core.revealAbemaEmailCandidateBearer
import net.fstab.tachiai.platform.network.ProviderTransportEvidence
import net.fstab.tachiai.platform.network.ProviderTransportFailureCarrier

internal enum class AbemaAccountFailure { REFUSED, NOT_VERIFIED, TEMPORARY, TIME_LIMIT_REACHED, EXPIRED, CANCELLED, CLEANUP_FAILED, STORAGE_FAILED }
internal class AbemaAccountException(val category: AbemaAccountFailure,
    override val transportFailure: ProviderTransportEvidence? = null) :
    Exception(category.name, null, false, false), ProviderTransportFailureCarrier
internal fun accountRefused(): Nothing = throw AbemaAccountException(AbemaAccountFailure.REFUSED)
// The shared core's value checks (#1374); a string it cannot receive (an
// unpaired surrogate) is invalid.
internal fun accountValue(kind: AbemaAccountValue, value: String) =
    try { abemaAccountValueValid(kind, value) } catch (_: CharacterCodingException) { false }
internal fun accountId(value: String) = accountValue(AbemaAccountValue.USER_ID, value)
internal fun accountToken(value: String) = accountValue(AbemaAccountValue.BEARER, value)
internal fun validGuestBearer(value: String) = accountValue(AbemaAccountValue.GUEST_BEARER, value)

// The shared core's account check (#1374): the profile must name the account
// (and not the guest), then the account must have an email registered.
internal fun AbemaAccountProfileResult.check(userId: String, guestId: String? = null): AbemaAccountCheck = try {
    abemaAccountProfileCheck(when (this) {
        is AbemaAccountProfileResult.Identity -> AbemaAccountProfile.Identity(id)
        AbemaAccountProfileResult.Rejected -> AbemaAccountProfile.Rejected
        AbemaAccountProfileResult.Inconclusive -> AbemaAccountProfile.Inconclusive
    }, userId, guestId)
} catch (_: CharacterCodingException) { AbemaAccountCheck.IDENTITY_MISMATCH }
internal fun AbemaAccountEmailResult.check(): AbemaAccountCheck = abemaAccountEmailCheck(AbemaEmailRegistration.valueOf(name))
// The action's failure for a failed step, or null when it passed.
internal fun AbemaAccountCheck.failure(inconclusiveTemporary: Boolean = true): AbemaAccountFailure? =
    abemaAccountCheckFailure(this, inconclusiveTemporary)?.let { AbemaAccountFailure.valueOf(it.name) }
// Throws the action's failure for a failed step.
internal fun AbemaAccountCheck.requireVerified(inconclusiveTemporary: Boolean = true) {
    failure(inconclusiveTemporary)?.let { throw AbemaAccountException(it) }
}

internal class AbemaAccountGrant(val userId: String, val bearer: String, val expiresAtMs: Long) {
    init { require(accountId(userId) && accountToken(bearer) && expiresAtMs > 0) }
    override fun toString() = "AbemaAccountGrant(redacted)"
}

// The shared core checks the page and the request body (#991); a string it
// cannot receive (an unpaired surrogate) is invalid.
internal fun validAbemaVerificationUri(text: String): Boolean =
    try { abemaVerificationUriValid(text) } catch (_: CharacterCodingException) { false }

internal fun validAbemaTokenBody(body: String, client: String, code: String): Boolean =
    try { abemaTokenBodyValid(body, client, code) } catch (_: CharacterCodingException) { false }

// TLS token issuance and authenticated profile agreement establish acceptance;
// JWT decoding supplies only bounded consistency and expiry data, never a
// claim that this client independently verified a provider signature. The
// shared core reads the claims (#991).
internal fun decodedAbemaGrant(token: String, expectedId: String, nowMs: Long): AbemaAccountGrant =
    AbemaAccountGrant(expectedId, token, coreAccount { abemaBearerExpiryMs(token, expectedId, nowMs) })

// The verified first-party runtime projects JWT dev into clientInformation's
// device.id (modules 58557/91970/59090). This is required only for playback;
// ordinary account/catalog acceptance and the protected storage codec stay
// unchanged. Acceptance still comes from TLS issuance and matching profile.
internal fun abemaPlaybackDeviceId(grant: AbemaAccountGrant, nowMs: Long): String =
    coreAccount { abemaBearerDeviceId(grant.bearer, grant.userId, grant.expiresAtMs, nowMs) }

internal fun parseAbemaAccountProfile(body: String): String = coreAccount { abemaProfileUserId(body) }

// The core's refusals are this flow's; a string the core cannot receive (an
// unpaired surrogate) is refused. Nothing from the values is carried.
internal inline fun <T> coreAccount(read: () -> T): T = try { read() }
    catch (error: CoreAccountException) {
        throw AbemaAccountException(if (error is CoreAccountException.Expired) AbemaAccountFailure.EXPIRED else AbemaAccountFailure.REFUSED)
    }
    catch (_: CharacterCodingException) { accountRefused() }

// Only the browser's existing first-party GET header is eligible. No login
// bodies, passwords, passcodes, cookies or browser storage are inspected.
// The shared core matches the URL and the header's shape (#991).
internal fun abemaEmailRegistrationId(url: String): String? =
    try { net.fstab.tachiai.core.abemaEmailRegistrationId(url) } catch (_: CharacterCodingException) { null }

internal fun parseAbemaEmailCandidate(url: String, method: String, headers: Map<String, String>, nowMs: Long): AbemaAccountGrant? {
    val id = abemaEmailRegistrationId(url) ?: return null
    val authorizations = headers.filterKeys { it.equals("Authorization", ignoreCase = true) }.values.toList()
    val bearer = try { revealAbemaEmailCandidateBearer(url, method, authorizations) }
        catch (_: CharacterCodingException) { null } ?: return null
    return runCatching { decodedAbemaGrant(bearer, id, nowMs) }.getOrNull()
}

// Project registration status only; the provider's email remains request-local
// and is neither returned nor retained in account state or diagnostics. The
// shared core reads the answer (#991).
internal fun abemaAccountEmailResult(status: Int, body: String?): AbemaAccountEmailResult {
    val registration = try { abemaEmailRegistration(status, body.takeIf { status == 200 }) }
        catch (_: CoreAccountException) { accountRefused() }
        // A body the core cannot receive (an unpaired surrogate) is malformed.
        catch (_: CharacterCodingException) { return AbemaAccountEmailResult.INCONCLUSIVE }
    return when (registration) {
        AbemaEmailRegistration.REGISTERED -> AbemaAccountEmailResult.REGISTERED
        AbemaEmailRegistration.UNREGISTERED -> AbemaAccountEmailResult.UNREGISTERED
        AbemaEmailRegistration.REJECTED -> AbemaAccountEmailResult.REJECTED
        AbemaEmailRegistration.INCONCLUSIVE -> AbemaAccountEmailResult.INCONCLUSIVE
    }
}

internal fun strictAccountUtf8(bytes: ByteArray): String = Charsets.UTF_8.newDecoder()
    .onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT)
    .decode(ByteBuffer.wrap(bytes)).toString()
