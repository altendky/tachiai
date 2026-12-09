package net.fstab.tachiai.provider.twitch.catalog

import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import net.fstab.tachiai.core.TwitchAuthFailure
import net.fstab.tachiai.core.TwitchDeviceTiming
import net.fstab.tachiai.core.TwitchSignInAction
import net.fstab.tachiai.core.TwitchSignInEvent
import net.fstab.tachiai.core.TwitchSignInFailure
import net.fstab.tachiai.core.TwitchSignInMoment
import net.fstab.tachiai.core.TwitchSignInProgress
import net.fstab.tachiai.core.TwitchSignInState
import net.fstab.tachiai.core.twitchSignInApply
import net.fstab.tachiai.provider.twitch.*

internal sealed interface TwitchCatalogAuthorizationResult {
    // deadlineMs is Long.MAX_VALUE when Twitch states no expiry; providerDeadlineMs is then null.
    class Approved(val credentials: TwitchCatalogCredentials, val validation: TwitchCatalogValidation,
        val deadlineMs: Long, val validatedAtMs: Long? = null,
        val providerDeadlineMs: Long? = deadlineMs.takeIf { it != Long.MAX_VALUE }) : TwitchCatalogAuthorizationResult {
        override fun toString() = "TwitchCatalogAuthorizationResult.Approved(redacted)"
    }
    data class Failed(val phase: DeviceAuthPhase, val failure: TwitchCatalogAuthFailure? = null) : TwitchCatalogAuthorizationResult
}

private val catalogPollWait: suspend (Long) -> Unit = { delay(it) }

// The phase a sign-in authorization failure ends in.
private fun authFailurePhase(failure: TwitchCatalogAuthFailure) = when (failure) {
    TwitchCatalogAuthFailure.CLIENT_MISMATCH, TwitchCatalogAuthFailure.USER_MISMATCH -> DeviceAuthPhase.CLIENT_MISMATCH
    TwitchCatalogAuthFailure.SCOPE_MISMATCH -> DeviceAuthPhase.SCOPE_MISMATCH
    TwitchCatalogAuthFailure.EXPIRED -> DeviceAuthPhase.EXPIRED
    TwitchCatalogAuthFailure.REJECTED -> DeviceAuthPhase.REJECTED
    TwitchCatalogAuthFailure.NETWORK -> DeviceAuthPhase.NETWORK_ERROR
    TwitchCatalogAuthFailure.INVALID_RESPONSE -> DeviceAuthPhase.INVALID_RESPONSE
}

// The shared core's sign-in failure (#1240) for a failed phase and its
// authorization failure: what both platforms show for it.
internal fun twitchSignInFailure(phase: DeviceAuthPhase, failure: TwitchCatalogAuthFailure?): TwitchSignInFailure? {
    fun auth(value: TwitchAuthFailure) = TwitchSignInFailure.Auth(value)
    failure?.let { return auth(TwitchAuthFailure.valueOf(it.name)) }
    return when (phase) {
        DeviceAuthPhase.DENIED -> TwitchSignInFailure.Denied
        DeviceAuthPhase.EXPIRED -> TwitchSignInFailure.ActivationExpired
        DeviceAuthPhase.INVALID_CODE -> TwitchSignInFailure.InvalidCode
        DeviceAuthPhase.NETWORK_ERROR -> auth(TwitchAuthFailure.NETWORK)
        DeviceAuthPhase.CLIENT_MISMATCH -> auth(TwitchAuthFailure.CLIENT_MISMATCH)
        DeviceAuthPhase.SCOPE_MISMATCH -> auth(TwitchAuthFailure.SCOPE_MISMATCH)
        DeviceAuthPhase.INVALID_RESPONSE, DeviceAuthPhase.INVALID_CLIENT_ID -> auth(TwitchAuthFailure.INVALID_RESPONSE)
        DeviceAuthPhase.REJECTED -> auth(TwitchAuthFailure.REJECTED)
        else -> null
    }
}

// The shared core's progress line for a phase (#1244).
internal fun twitchSignInProgress(phase: DeviceAuthPhase): TwitchSignInProgress =
    twitchSignInFailure(phase, null)?.let { TwitchSignInProgress.Failed(it) } ?: when (phase) {
        DeviceAuthPhase.READY -> TwitchSignInProgress.Ready
        DeviceAuthPhase.REQUESTING -> TwitchSignInProgress.Requesting
        DeviceAuthPhase.WAITING -> TwitchSignInProgress.Waiting
        DeviceAuthPhase.PAUSED -> TwitchSignInProgress.Paused
        DeviceAuthPhase.VALIDATING -> TwitchSignInProgress.Validating
        DeviceAuthPhase.SUCCEEDED -> TwitchSignInProgress.Succeeded
        DeviceAuthPhase.CANCELLED -> TwitchSignInProgress.Cancelled
        DeviceAuthPhase.BROWSER_UNAVAILABLE -> TwitchSignInProgress.BrowserUnavailable
        else -> TwitchSignInProgress.Failed(TwitchSignInFailure.Auth(TwitchAuthFailure.REJECTED))
    }

// The result a sign-in failure ends in, and its phase; `null` is a cancelled sign-in.
private fun signInFailed(failure: TwitchSignInFailure?) = when (failure) {
    null -> TwitchCatalogAuthorizationResult.Failed(DeviceAuthPhase.CANCELLED)
    TwitchSignInFailure.Denied -> TwitchCatalogAuthorizationResult.Failed(DeviceAuthPhase.DENIED)
    TwitchSignInFailure.ActivationExpired -> TwitchCatalogAuthorizationResult.Failed(DeviceAuthPhase.EXPIRED)
    TwitchSignInFailure.InvalidCode -> TwitchCatalogAuthorizationResult.Failed(DeviceAuthPhase.INVALID_CODE)
    is TwitchSignInFailure.Auth -> TwitchCatalogAuthFailure.valueOf(failure.failure.name)
        .let { TwitchCatalogAuthorizationResult.Failed(authFailurePhase(it), it) }
}

// The phase a progress line the core published shows.
private fun deviceAuthPhase(progress: TwitchSignInProgress) = when (progress) {
    TwitchSignInProgress.Ready -> DeviceAuthPhase.READY
    TwitchSignInProgress.Requesting -> DeviceAuthPhase.REQUESTING
    TwitchSignInProgress.Waiting -> DeviceAuthPhase.WAITING
    TwitchSignInProgress.Paused -> DeviceAuthPhase.PAUSED
    TwitchSignInProgress.Validating -> DeviceAuthPhase.VALIDATING
    TwitchSignInProgress.Succeeded -> DeviceAuthPhase.SUCCEEDED
    TwitchSignInProgress.Cancelled -> DeviceAuthPhase.CANCELLED
    TwitchSignInProgress.BrowserUnavailable -> DeviceAuthPhase.BROWSER_UNAVAILABLE
    is TwitchSignInProgress.Failed -> signInFailed(progress.failure).phase
}

// A request's answer, or `null` with whether a pause held it.
private inline fun answer(request: () -> DeviceAuthResponse): Pair<DeviceAuthResponse?, Boolean> =
    try { request() to false } catch (error: IOException) { null to (error is DeviceRequestPaused) }

// Worker-only result: only phase and allowlisted activation instructions may enter UI.
// The transport belongs to this attempt and is always closed, including cancellation.
// The shared core's sign-in (#1372) decides each step: when to ask, poll,
// pause and validate, and what each answer means. The device code and tokens
// stay here.
internal suspend fun requestTwitchCatalogAuthorization(
    transport: TwitchCatalogTransport,
    foreground: DeviceAuthorizationForeground = DeviceAuthorizationForeground(),
    clockMs: () -> Long = { System.nanoTime() / 1_000_000 },
    waitMs: suspend (Long) -> Unit = catalogPollWait,
    onPhase: suspend (DeviceAuthPhase) -> Unit = {},
    onActivation: suspend (DeviceActivation) -> Unit = {},
    onResponseShape: suspend (TwitchCatalogAuthResponseShape) -> Unit = {},
    // The access token a poll was issued, before it is validated: a caller
    // that does not keep it asks Twitch to revoke it (#1245).
    onTokenIssued: (String) -> Unit = {},
): TwitchCatalogAuthorizationResult {
    var state: TwitchSignInState? = null
    fun at() = TwitchSignInMoment(clockMs(), foreground.isForeground, foreground.pauseRevision)
    suspend fun apply(event: TwitchSignInEvent): TwitchSignInAction {
        currentCoroutineContext().ensureActive()
        val applied = twitchSignInApply(state, listOf(event))
        state = applied.state
        val outcome = applied.outcomes.single()
        outcome.progress.forEach { onPhase(deviceAuthPhase(it)) }
        return outcome.action
    }
    suspend fun failed(failure: TwitchSignInFailure): TwitchCatalogAuthorizationResult {
        apply(TwitchSignInEvent.Failed(failure))
        return signInFailed(failure)
    }
    try {
        var challenge: DeviceChallenge? = null
        var granted: DeviceAuthResponse? = null
        var token: TwitchCatalogTokenGrant? = null
        var validation: TwitchCatalogValidation? = null
        var action = apply(TwitchSignInEvent.Start(at()))
        while (true) {
            action = when (val step = action) {
                is TwitchSignInAction.AwaitForeground -> {
                    foreground.awaitForeground(step.untilMs ?: Long.MAX_VALUE, clockMs)
                    apply(TwitchSignInEvent.Tick(at()))
                }
                TwitchSignInAction.RequestDeviceCode -> {
                    val device = transport.device()
                    currentCoroutineContext().ensureActive()
                    // An answer that does not parse is the core's invalid
                    // response once its status is read.
                    challenge = try { parseDeviceChallenge(device) } catch (_: Exception) { null }
                    apply(TwitchSignInEvent.DeviceCode(at(), device.status,
                        challenge?.let { TwitchDeviceTiming(it.expiresMs, it.intervalMs) }))
                }
                TwitchSignInAction.ShowActivation -> {
                    onActivation(checkNotNull(challenge).activation)
                    apply(TwitchSignInEvent.Tick(at()))
                }
                is TwitchSignInAction.Wait -> {
                    waitMs(step.untilMs - clockMs())
                    apply(TwitchSignInEvent.Tick(at()))
                }
                TwitchSignInAction.Poll -> {
                    val (response, held) = answer { transport.poll(checkNotNull(challenge).deviceCode) }
                    currentCoroutineContext().ensureActive()
                    granted = response
                    if (response == null) apply(TwitchSignInEvent.PollUnanswered(at(), held))
                    else apply(TwitchSignInEvent.PollAnswer(at(), response.status,
                        response.fields.codeField("error"), response.fields.codeField("message")))
                }
                TwitchSignInAction.ReadToken -> {
                    val response = checkNotNull(granted)
                    onResponseShape(twitchCatalogAuthResponseShape(DeviceAuthEndpoint.TOKEN, response.fields))
                    val grant = parseTwitchCatalogToken(response)
                    token = grant
                    onTokenIssued(grant.accessToken)
                    // A successful poll consumes its device code. Background validation
                    // retries use only the worker-local access token, never that code.
                    apply(TwitchSignInEvent.Token(at(), grant.expiresInMs))
                }
                TwitchSignInAction.Validate -> {
                    val (validated, held) = answer { transport.validate(checkNotNull(token).accessToken) }
                    currentCoroutineContext().ensureActive()
                    if (validated == null) apply(TwitchSignInEvent.ValidationUnanswered(at(), held))
                    else {
                        if (validated.status == 200)
                            onResponseShape(twitchCatalogAuthResponseShape(DeviceAuthEndpoint.VALIDATE, validated.fields))
                        val parsed = parseTwitchCatalogValidation(validated)
                        validation = parsed
                        apply(TwitchSignInEvent.Validation(at(), parsed.expiresInMs))
                    }
                }
                // Only Twitch bounds the grant's lifetime; without a stated
                // expiry it lasts until Twitch rejects it (2026-12-02).
                is TwitchSignInAction.Approved -> {
                    val accepted = checkNotNull(validation)
                    return TwitchCatalogAuthorizationResult.Approved(checkNotNull(token).validatedCredentials(accepted),
                        accepted, step.providerDeadlineMs ?: Long.MAX_VALUE, step.validatedAtMs, step.providerDeadlineMs)
                }
                is TwitchSignInAction.Ended -> return signInFailed(step.failure)
                TwitchSignInAction.None -> error("The sign-in stopped")
            }
        }
    } catch (error: CancellationException) { throw error }
    catch (error: TwitchCatalogAuthException) { return failed(TwitchSignInFailure.Auth(TwitchAuthFailure.valueOf(error.failure.name))) }
    catch (_: IOException) { return failed(TwitchSignInFailure.Auth(TwitchAuthFailure.NETWORK)) }
    catch (_: Exception) { return failed(TwitchSignInFailure.Auth(TwitchAuthFailure.INVALID_RESPONSE)) }
    finally { transport.close() }
}
