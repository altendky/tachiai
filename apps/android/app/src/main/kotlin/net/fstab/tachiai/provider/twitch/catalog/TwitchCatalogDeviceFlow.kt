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
    // How the sign-in ended without a grant: the shared core's failure (#1240), or `null` when cancelled.
    data class Failed(val failure: TwitchSignInFailure?) : TwitchCatalogAuthorizationResult
}

private val catalogPollWait: suspend (Long) -> Unit = { delay(it) }

// A request's answer, or `null` with whether a pause held it.
private inline fun answer(onFailure: (IOException) -> Unit = {},
    request: () -> DeviceAuthResponse): Pair<DeviceAuthResponse?, Boolean> =
    try { request() to false } catch (error: IOException) { onFailure(error); null to (error is DeviceRequestPaused) }

// Whether a poll did not reach Twitch, or its connection broke: the network
// may come back later than the app does, and the core repeats such a poll
// (#1618). A refused certificate or a stopped request is not that.
private fun pollUnreached(error: IOException): Boolean =
    ((error as? TwitchCatalogNetworkException)?.category ?: deviceNetworkFailure(error)) in setOf(
        DeviceNetworkFailure.DNS, DeviceNetworkFailure.TIMEOUT, DeviceNetworkFailure.CONNECTION,
        DeviceNetworkFailure.BUDGET, DeviceNetworkFailure.IO)

// Worker-only result: only progress and allowlisted activation instructions may enter UI.
// The transport belongs to this attempt and is always closed, including cancellation.
// The shared core's sign-in (#1372) decides each step: when to ask, poll,
// pause and validate, and what each answer means. The device code and tokens
// stay here.
internal suspend fun requestTwitchCatalogAuthorization(
    transport: TwitchCatalogTransport,
    foreground: DeviceAuthorizationForeground = DeviceAuthorizationForeground(),
    clockMs: () -> Long = { System.nanoTime() / 1_000_000 },
    waitMs: suspend (Long) -> Unit = catalogPollWait,
    onProgress: suspend (TwitchSignInProgress) -> Unit = {},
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
        outcome.progress.forEach { onProgress(it) }
        return outcome.action
    }
    suspend fun failed(failure: TwitchSignInFailure): TwitchCatalogAuthorizationResult {
        apply(TwitchSignInEvent.Failed(failure))
        return TwitchCatalogAuthorizationResult.Failed(failure)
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
                    var unreached = false
                    val (response, held) = answer(onFailure = { unreached = pollUnreached(it) }) {
                        transport.poll(checkNotNull(challenge).deviceCode)
                    }
                    currentCoroutineContext().ensureActive()
                    granted = response
                    apply(when {
                        response != null -> TwitchSignInEvent.PollAnswer(at(), response.status,
                            response.fields.codeField("error"), response.fields.codeField("message"))
                        unreached -> TwitchSignInEvent.PollUnreached(at())
                        else -> TwitchSignInEvent.PollUnanswered(at(), held)
                    })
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
                is TwitchSignInAction.Ended -> return TwitchCatalogAuthorizationResult.Failed(step.failure)
                TwitchSignInAction.None -> error("The sign-in stopped")
            }
        }
    } catch (error: CancellationException) { throw error }
    catch (error: TwitchCatalogAuthException) { return failed(TwitchSignInFailure.Auth(TwitchAuthFailure.valueOf(error.failure.name))) }
    catch (_: IOException) { return failed(TwitchSignInFailure.Auth(TwitchAuthFailure.NETWORK)) }
    catch (_: Exception) { return failed(TwitchSignInFailure.Auth(TwitchAuthFailure.INVALID_RESPONSE)) }
    finally { transport.close() }
}
