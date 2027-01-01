package net.fstab.tachiai.provider.abema.account

import java.nio.charset.CharacterCodingException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import net.fstab.tachiai.core.AbemaDeviceSessionAnswer
import net.fstab.tachiai.core.AbemaDeviceTokenField
import net.fstab.tachiai.core.AbemaOneTimeSignInFailure
import net.fstab.tachiai.core.AbemaOneTimeSignInProgress
import net.fstab.tachiai.core.abemaOneTimeSignInAccountFailure
import net.fstab.tachiai.core.abemaOneTimeSignInCheck
import net.fstab.tachiai.core.revealAbemaDeviceGrantDeviceId
import net.fstab.tachiai.core.revealAbemaDeviceSessionCookie
import net.fstab.tachiai.core.revealAbemaDeviceTokenValue
import net.fstab.tachiai.core.revealAbemaOneTimePasswordLoginBody

// The ABEMA ID and one-time password a TV sign-in sends once (#2040). Memory
// only: never logged, saved, put in an Intent or shown again.
internal class AbemaOneTimeCredentials(val id: String, val password: String) {
    override fun toString() = "AbemaOneTimeCredentials(redacted)"
}

private fun AbemaOneTimeSignInFailure.failed() =
    AbemaDeviceSignInResult.Failed(AbemaAccountFailure.valueOf(abemaOneTimeSignInAccountFailure(this).name), this)

// ABEMA's TV sign-in with the account's ID and a one-time password (#2040),
// saved and renewed as the QR sign-in's. prepare asks the isolated runtime
// for a fresh guest; the transport, which this closes, sends the sign-in once
// with the guest's bearer. It is never sent again by itself: the password
// works once, so a lost answer may have spent it and the user issues a new
// one. The shared core reads the answer (abemaOneTimeSignInCheck: the
// account's bearer names the guest's device, and the user_session cookie that
// renews it was set); then the QR sign-in's account checks run. The ID,
// password, tokens, device ID and cookie stay here and in the result; only
// progress reaches the caller's screen.
internal suspend fun requestAbemaOneTimeSignIn(
    prepare: () -> AbemaAccountValidationContext?,
    transport: AbemaAccountTransport,
    credentials: AbemaOneTimeCredentials,
    clockMs: () -> Long,
    wallMs: () -> Long,
    onProgress: suspend (AbemaOneTimeSignInProgress) -> Unit = {},
): AbemaDeviceSignInResult {
    fun failed(failure: AbemaAccountFailure) = AbemaDeviceSignInResult.Failed(failure)
    suspend fun run(): AbemaDeviceSignInResult {
        try {
            onProgress(AbemaOneTimeSignInProgress.SigningIn)
            val body = revealAbemaOneTimePasswordLoginBody(credentials.id, credentials.password)
            val guest = prepare() ?: return failed(AbemaAccountFailure.TEMPORARY)
            currentCoroutineContext().ensureActive()
            // The runtime's guest is fresh for its original deadline only.
            if (clockMs() >= guest.deadlineElapsedMs) return failed(AbemaAccountFailure.TEMPORARY)
            val reply = transport.oneTimePasswordLogin(body, guest.guestBearer)
            currentCoroutineContext().ensureActive()
            val now = wallMs()
            abemaOneTimeSignInCheck(reply.status, reply.body, reply.cookies, guest.guestId, guest.guestBearer, now)
                .failure?.let { return it.failed() }
            val answer = reply.body ?: return failed(AbemaAccountFailure.REFUSED)
            val grant = decodedAbemaGrant(revealAbemaDeviceTokenValue(answer, AbemaDeviceTokenField.ACCESS_TOKEN),
                revealAbemaDeviceTokenValue(answer, AbemaDeviceTokenField.USER_ID), now)
            val cookie = revealAbemaDeviceSessionCookie(AbemaDeviceSessionAnswer.ONE_TIME_PASSWORD, reply.cookies, null)
                ?: return failed(AbemaAccountFailure.REFUSED)
            val session = AbemaDeviceSessionValues(revealAbemaDeviceGrantDeviceId(answer, guest.guestId, now), cookie)
            onProgress(AbemaOneTimeSignInProgress.Validating)
            val validatedAt = clockMs()
            // The QR sign-in's account checks: the profile names the account
            // and not the guest, then an email is registered. An inconclusive
            // answer does not verify a new sign-in.
            val failure = transport.profile(grant.userId, grant.bearer).check(grant.userId, guest.guestId)
                .failure(inconclusiveTemporary = false)
                ?: transport.emailRegistration(grant.userId, grant.bearer).check().failure(inconclusiveTemporary = false)
            currentCoroutineContext().ensureActive()
            if (failure != null) return failed(failure)
            if (grant.expiresAtMs <= wallMs()) return failed(AbemaAccountFailure.EXPIRED)
            return AbemaDeviceSignInResult.Approved(grant, session, validatedAt, grant.expiresAtMs)
        } catch (error: CancellationException) { throw error }
        catch (error: AbemaAccountException) { return failed(error.category) }
        catch (_: CharacterCodingException) { return failed(AbemaAccountFailure.REFUSED) }
        catch (_: net.fstab.tachiai.core.AbemaAccountException) { return failed(AbemaAccountFailure.REFUSED) }
        catch (_: Exception) { return failed(AbemaAccountFailure.REFUSED) }
    }
    val result = try { run() } catch (error: Throwable) { runCatching { transport.close() }; throw error }
    // An unconfirmed route cleanup keeps nothing, whatever the answer.
    if (runCatching { transport.close() }.isFailure) {
        if (result is AbemaDeviceSignInResult.Failed && result.failure == AbemaAccountFailure.CLEANUP_FAILED) return result
        return AbemaDeviceSignInResult.Failed(AbemaAccountFailure.CLEANUP_FAILED)
    }
    return result
}
