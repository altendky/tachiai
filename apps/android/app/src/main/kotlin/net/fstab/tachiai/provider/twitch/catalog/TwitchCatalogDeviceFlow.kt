package net.fstab.tachiai.provider.twitch.catalog

import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import net.fstab.tachiai.core.TwitchAuthFailure
import net.fstab.tachiai.core.TwitchDevicePoll
import net.fstab.tachiai.core.TwitchSignInFailure
import net.fstab.tachiai.core.TwitchSignInProgress
import net.fstab.tachiai.core.twitchDeviceAcceptance
import net.fstab.tachiai.core.twitchDeviceCodeFailure
import net.fstab.tachiai.core.twitchDevicePollFailure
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

// Worker-only result: only phase and allowlisted activation instructions may enter UI.
// The transport belongs to this attempt and is always closed, including cancellation.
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
    var lastPhase: DeviceAuthPhase? = null
    suspend fun publish(phase: DeviceAuthPhase) {
        if (lastPhase != phase) { onPhase(phase); lastPhase = phase }
    }
    suspend fun failed(phase: DeviceAuthPhase, failure: TwitchCatalogAuthFailure? = null): TwitchCatalogAuthorizationResult.Failed {
        publish(phase)
        return TwitchCatalogAuthorizationResult.Failed(phase, failure)
    }
    // The core's classification of a device code or poll answer (#1240).
    suspend fun failed(failure: TwitchSignInFailure) = when (failure) {
        TwitchSignInFailure.Denied -> failed(DeviceAuthPhase.DENIED)
        TwitchSignInFailure.ActivationExpired -> failed(DeviceAuthPhase.EXPIRED)
        TwitchSignInFailure.InvalidCode -> failed(DeviceAuthPhase.INVALID_CODE)
        is TwitchSignInFailure.Auth -> TwitchCatalogAuthFailure.valueOf(failure.failure.name).let { failed(authFailurePhase(it), it) }
    }
    suspend fun ready(deadline: Long, phase: DeviceAuthPhase): Boolean {
        currentCoroutineContext().ensureActive()
        if (!foreground.isForeground) publish(DeviceAuthPhase.PAUSED)
        if (!foreground.awaitForeground(deadline, clockMs)) return false
        currentCoroutineContext().ensureActive()
        publish(phase)
        return true
    }
    fun interrupted(revision: Long, error: IOException) =
        error is DeviceRequestPaused || !foreground.isForeground || foreground.pauseRevision != revision
    try {
        if (!ready(Long.MAX_VALUE, DeviceAuthPhase.REQUESTING)) return failed(DeviceAuthPhase.EXPIRED)
        val requestedAt = clockMs()
        val device = transport.device()
        currentCoroutineContext().ensureActive()
        twitchDeviceCodeFailure(device.status)?.let { return failed(it) }
        val challenge = parseDeviceChallenge(device)
        val challengeDeadline = deviceDeadlineMs(requestedAt, challenge.expiresMs)
        if (clockMs() >= challengeDeadline) return failed(DeviceAuthPhase.EXPIRED)
        onActivation(challenge.activation)
        var interval = challenge.intervalMs
        while (true) {
            val wait = devicePollWaitMs(challengeDeadline, clockMs(), interval) ?: return failed(DeviceAuthPhase.EXPIRED)
            publish(DeviceAuthPhase.WAITING)
            waitMs(wait)
            if (!ready(challengeDeadline, DeviceAuthPhase.WAITING)) return failed(DeviceAuthPhase.EXPIRED)
            val pollRevision = foreground.pauseRevision
            val pollStarted = clockMs()
            val response = try { transport.poll(challenge.deviceCode) }
            catch (error: IOException) {
                currentCoroutineContext().ensureActive()
                if (!interrupted(pollRevision, error)) throw error
                publish(DeviceAuthPhase.PAUSED)
                continue
            }
            currentCoroutineContext().ensureActive()
            if (clockMs() >= challengeDeadline) return failed(DeviceAuthPhase.EXPIRED)
            if (response.status == 200) {
                onResponseShape(twitchCatalogAuthResponseShape(DeviceAuthEndpoint.TOKEN, response.fields))
                val token = parseTwitchCatalogToken(response)
                onTokenIssued(token.accessToken)
                val acceptance = twitchDeviceAcceptance(pollStarted, token.expiresInMs)
                    ?: throw ArithmeticException("long overflow")
                val tokenDeadline = acceptance.tokenDeadlineMs
                val acceptanceDeadline = acceptance.acceptanceDeadlineMs
                // A successful poll consumes its device code. Background validation
                // retries use only the worker-local access token, never that code.
                while (true) {
                    if (!ready(acceptanceDeadline, DeviceAuthPhase.VALIDATING)) return failed(DeviceAuthPhase.EXPIRED)
                    val validationRevision = foreground.pauseRevision
                    val validationStarted = clockMs()
                    if (validationStarted >= acceptanceDeadline) return failed(DeviceAuthPhase.EXPIRED)
                    val validated = try { transport.validate(token.accessToken) }
                    catch (error: IOException) {
                        currentCoroutineContext().ensureActive()
                        if (!interrupted(validationRevision, error)) throw error
                        continue
                    }
                    currentCoroutineContext().ensureActive()
                    if (validated.status == 200)
                        onResponseShape(twitchCatalogAuthResponseShape(DeviceAuthEndpoint.VALIDATE, validated.fields))
                    val validation = parseTwitchCatalogValidation(validated)
                    if (clockMs() >= acceptanceDeadline) return failed(DeviceAuthPhase.EXPIRED)
                    val validationDeadline = validation.expiresInMs?.let { Math.addExact(validationStarted, it) }
                    val providerDeadline = listOfNotNull(tokenDeadline, validationDeadline).minOrNull()
                    // Only Twitch bounds the grant's lifetime; without a stated
                    // expiry it lasts until Twitch rejects it (2026-12-02).
                    val deadline = providerDeadline ?: Long.MAX_VALUE
                    if (clockMs() >= deadline) return failed(DeviceAuthPhase.EXPIRED)
                    if (!foreground.isForeground || foreground.pauseRevision != validationRevision) continue
                    val credentials = token.validatedCredentials(validation)
                    publish(DeviceAuthPhase.SUCCEEDED)
                    return TwitchCatalogAuthorizationResult.Approved(credentials, validation, deadline, validationStarted,
                        providerDeadline)
                }
            }
            when (val poll = devicePollResult(response)) {
                TwitchDevicePoll.PENDING -> Unit
                TwitchDevicePoll.SLOW_DOWN -> interval = deviceSlowDownMs(interval, challenge.expiresMs)
                // A 200 answer was taken above; any other is the core's end.
                else -> return failed(twitchDevicePollFailure(poll)
                    ?: TwitchSignInFailure.Auth(TwitchAuthFailure.REJECTED))
            }
        }
    } catch (error: CancellationException) { throw error }
    catch (error: TwitchCatalogAuthException) { return failed(authFailurePhase(error.failure), error.failure) } catch (_: IOException) { return failed(DeviceAuthPhase.NETWORK_ERROR, TwitchCatalogAuthFailure.NETWORK) }
    catch (_: Exception) { return failed(DeviceAuthPhase.INVALID_RESPONSE, TwitchCatalogAuthFailure.INVALID_RESPONSE) }
    finally { transport.close() }
}
