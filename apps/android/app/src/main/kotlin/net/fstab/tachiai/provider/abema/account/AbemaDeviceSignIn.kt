package net.fstab.tachiai.provider.abema.account

import java.nio.charset.CharacterCodingException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import net.fstab.tachiai.core.AbemaDeviceSessionAnswer
import net.fstab.tachiai.core.AbemaDeviceSignInAction
import net.fstab.tachiai.core.AbemaDeviceSignInEvent
import net.fstab.tachiai.core.AbemaDeviceSignInMoment
import net.fstab.tachiai.core.AbemaDeviceSignInProgress
import net.fstab.tachiai.core.AbemaDeviceSignInState
import net.fstab.tachiai.core.AbemaDeviceTokenField
import net.fstab.tachiai.core.AbemaDeviceTokenRefusal
import net.fstab.tachiai.core.abemaDeviceSignInApply
import net.fstab.tachiai.core.abemaDeviceSignInGrantCheck
import net.fstab.tachiai.core.abemaDeviceTokenRefusal
import net.fstab.tachiai.core.revealAbemaDeviceGrantDeviceId
import net.fstab.tachiai.core.revealAbemaDeviceSessionCookie
import net.fstab.tachiai.core.revealAbemaDeviceTokenValue
import net.fstab.tachiai.provider.abema.AbemaDeviceLink
import net.fstab.tachiai.provider.twitch.DeviceAuthorizationForeground

// A TV sign-in's challenge (#1989), prepared by the isolated runtime: the
// fresh guest, the token request body the page built (it holds the device
// code) and what the screen shows. requestedElapsedMs is the request's start,
// before the runtime asked for the challenge, so it never outlasts ABEMA's.
// Memory only: never logged, saved, put in an Intent or shown but for the
// verification URI (as a QR code) and the user code.
internal class AbemaPreparedDeviceLink(val guestId: String, val guestBearer: String, val tokenBody: String,
    val userCode: String, val verificationUri: String, val expiresIn: Long, val requestedElapsedMs: Long) {
    init {
        require(accountId(guestId) && validGuestBearer(guestBearer))
        require(tokenBody.length in 1..8192 && expiresIn in 1..3600 && requestedElapsedMs >= 0)
        require(userCode.length in 1..64 && userCode.all { it in '!'..'~' })
        require(verificationUri.length in 1..2048 && verificationUri.all { it in '!'..'~' })
    }
    val activation get() = AbemaDeviceActivation(verificationUri, userCode)
    override fun toString() = "AbemaPreparedDeviceLink(redacted)"
}

internal fun abemaPreparedDeviceLink(link: AbemaDeviceLink) = AbemaPreparedDeviceLink(link.guest.userId, link.guest.bearer,
    link.tokenBody, link.challenge.userCode, link.challenge.verificationUri, link.challenge.expiresIn, link.requestedElapsedMs)

// What the screen shows while the user approves: the complete verification
// URI as a QR code, and the user code beside it.
internal class AbemaDeviceActivation(val verificationUri: String, val userCode: String) {
    override fun toString() = "AbemaDeviceActivation(redacted)"
}

// The device session a TV sign-in saves with its grant (#1989): the bearer's
// device ID and the approved answer's user_session cookie. Secret.
internal class AbemaDeviceSessionValues(val deviceId: String, val cookie: String) {
    override fun toString() = "AbemaDeviceSessionValues(redacted)"
}

internal sealed interface AbemaDeviceSignInResult {
    // The account passed the checks; the caller saves it with its device session.
    class Approved(val grant: AbemaAccountGrant, val session: AbemaDeviceSessionValues, val validatedAtMs: Long,
        val providerDeadlineMs: Long?) : AbemaDeviceSignInResult {
        override fun toString() = "AbemaDeviceSignInResult.Approved(redacted)"
    }
    // How it ended without an account: the shared core's failure, or null when
    // cancelled. oneTime: how an ID and one-time password sign-in failed (#2040).
    data class Failed(val failure: AbemaAccountFailure?,
        val oneTime: net.fstab.tachiai.core.AbemaOneTimeSignInFailure? = null) : AbemaDeviceSignInResult
}

private fun net.fstab.tachiai.core.AbemaAccountFailure.android() = AbemaAccountFailure.valueOf(name)

// A token answer's refusal as the core reads it, or null when it has none.
private fun refusal(reply: AbemaDeviceTokenReply): AbemaDeviceTokenRefusal? =
    reply.body?.takeIf { reply.status != 200 }?.let { body -> runCatching { abemaDeviceTokenRefusal(body) }.getOrNull() }

// ABEMA's TV sign-in (#1989), as Twitch's device sign-in runs: the shared
// core's sign-in decides each step (when to ask for the code, poll, pause
// and check the account) and what each answer means. prepare asks the
// isolated runtime for a fresh guest's challenge; the transport, which this
// closes, polls ABEMA's token and checks the approved account (not the
// guest's, with a registered email). The approved answer must name the
// guest's device and set the user_session cookie that renews it; without it
// nothing is kept. The code, tokens, device ID and cookie stay here and in
// the result; only progress and the activation reach the caller's screen.
internal suspend fun requestAbemaDeviceSignIn(
    prepare: () -> AbemaPreparedDeviceLink?,
    transport: AbemaAccountTransport,
    foreground: DeviceAuthorizationForeground,
    clockMs: () -> Long,
    wallMs: () -> Long,
    waitMs: suspend (Long) -> Unit = { delay(it) },
    onProgress: suspend (AbemaDeviceSignInProgress) -> Unit = {},
    onActivation: suspend (AbemaDeviceActivation) -> Unit = {},
): AbemaDeviceSignInResult {
    var state: AbemaDeviceSignInState? = null
    fun at() = AbemaDeviceSignInMoment(clockMs(), foreground.isForeground, foreground.pauseRevision)
    suspend fun apply(event: AbemaDeviceSignInEvent): AbemaDeviceSignInAction {
        currentCoroutineContext().ensureActive()
        val applied = abemaDeviceSignInApply(state, listOf(event))
        state = applied.state
        val outcome = applied.outcomes.single()
        outcome.progress.forEach { onProgress(it) }
        return outcome.action
    }
    suspend fun failed(failure: AbemaAccountFailure): AbemaDeviceSignInResult {
        apply(AbemaDeviceSignInEvent.Failed(failure.core()))
        return AbemaDeviceSignInResult.Failed(failure)
    }
    // A request refused because the app left the foreground was held by the
    // pause; one the route or owner refused ends the sign-in.
    fun held(error: AbemaAccountException) = error.category == AbemaAccountFailure.CANCELLED && !foreground.isForeground
    fun unreached(error: AbemaAccountException) =
        error.category == AbemaAccountFailure.TEMPORARY || error.category == AbemaAccountFailure.TIME_LIMIT_REACHED
    suspend fun run(): AbemaDeviceSignInResult {
        try {
            var link: AbemaPreparedDeviceLink? = null
            var granted: AbemaDeviceTokenReply? = null
            var grant: AbemaAccountGrant? = null
            var session: AbemaDeviceSessionValues? = null
            var action = apply(AbemaDeviceSignInEvent.Start(at()))
            while (true) {
                action = when (val step = action) {
                    is AbemaDeviceSignInAction.AwaitForeground -> {
                        foreground.awaitForeground(step.untilMs ?: Long.MAX_VALUE, clockMs)
                        apply(AbemaDeviceSignInEvent.Tick(at()))
                    }
                    AbemaDeviceSignInAction.RequestDeviceCode -> {
                        val prepared = prepare()
                        currentCoroutineContext().ensureActive()
                        // The isolated runtime ends without a challenge for any
                        // refusal or lost route; it is temporary.
                        link = prepared ?: return failed(AbemaAccountFailure.TEMPORARY)
                        apply(AbemaDeviceSignInEvent.DeviceCode(at(), 200, prepared.expiresIn))
                    }
                    AbemaDeviceSignInAction.ShowActivation -> {
                        onActivation(checkNotNull(link).activation)
                        apply(AbemaDeviceSignInEvent.Tick(at()))
                    }
                    is AbemaDeviceSignInAction.Wait -> {
                        waitMs(step.untilMs - clockMs())
                        apply(AbemaDeviceSignInEvent.Tick(at()))
                    }
                    AbemaDeviceSignInAction.Poll -> {
                        val prepared = checkNotNull(link)
                        try {
                            val reply = transport.deviceToken(prepared.tokenBody, prepared.guestBearer)
                            currentCoroutineContext().ensureActive()
                            granted = reply
                            apply(AbemaDeviceSignInEvent.PollAnswer(at(), reply.status, refusal(reply)))
                        } catch (error: AbemaAccountException) {
                            currentCoroutineContext().ensureActive()
                            when {
                                held(error) -> apply(AbemaDeviceSignInEvent.PollUnanswered(at(), true))
                                unreached(error) -> apply(AbemaDeviceSignInEvent.PollUnreached(at()))
                                else -> return failed(error.category)
                            }
                        }
                    }
                    AbemaDeviceSignInAction.ReadToken -> {
                        val prepared = checkNotNull(link)
                        val reply = checkNotNull(granted)
                        granted = null
                        val body = reply.body ?: return failed(AbemaAccountFailure.REFUSED)
                        val now = wallMs()
                        // The core's checks (#1989): the approved account is not
                        // the guest's, its bearer names the guest's device with
                        // an expiry ahead, and the answer set the renewal cookie.
                        val check = abemaDeviceSignInGrantCheck(body, reply.cookies, prepared.guestId, prepared.guestBearer, now)
                        if (!check.accepted) return failed(check.failure?.android() ?: AbemaAccountFailure.REFUSED)
                        val approved = decodedAbemaGrant(revealAbemaDeviceTokenValue(body, AbemaDeviceTokenField.ACCESS_TOKEN),
                            revealAbemaDeviceTokenValue(body, AbemaDeviceTokenField.USER_ID), now)
                        val cookie = revealAbemaDeviceSessionCookie(AbemaDeviceSessionAnswer.TOKEN, reply.cookies, null)
                            ?: return failed(AbemaAccountFailure.REFUSED)
                        session = AbemaDeviceSessionValues(revealAbemaDeviceGrantDeviceId(body, prepared.guestId, now), cookie)
                        grant = approved
                        apply(AbemaDeviceSignInEvent.Token(at(), approved.expiresAtMs - now))
                    }
                    AbemaDeviceSignInAction.Validate -> {
                        val prepared = checkNotNull(link)
                        val account = checkNotNull(grant)
                        // The email sign-in's account checks: the profile names
                        // the account and not the guest, then an email is
                        // registered. An inconclusive answer does not verify a
                        // new sign-in.
                        try {
                            val failure = transport.profile(account.userId, account.bearer).check(account.userId, prepared.guestId)
                                .failure(inconclusiveTemporary = false)
                                ?: transport.emailRegistration(account.userId, account.bearer).check()
                                    .failure(inconclusiveTemporary = false)
                            currentCoroutineContext().ensureActive()
                            apply(AbemaDeviceSignInEvent.Validation(at(), failure?.core()))
                        } catch (error: AbemaAccountException) {
                            currentCoroutineContext().ensureActive()
                            if (!held(error) && !unreached(error)) return failed(error.category)
                            apply(AbemaDeviceSignInEvent.ValidationUnanswered(at(), held(error)))
                        }
                    }
                    is AbemaDeviceSignInAction.Approved -> return AbemaDeviceSignInResult.Approved(checkNotNull(grant),
                        checkNotNull(session), step.validatedAtMs, step.providerDeadlineMs)
                    is AbemaDeviceSignInAction.Ended -> return AbemaDeviceSignInResult.Failed(step.failure?.android())
                    AbemaDeviceSignInAction.None -> error("The sign-in stopped")
                }
            }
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
