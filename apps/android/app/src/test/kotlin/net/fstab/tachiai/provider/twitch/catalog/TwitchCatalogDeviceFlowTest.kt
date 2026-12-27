package net.fstab.tachiai.provider.twitch.catalog

import java.io.IOException
import java.util.UUID
import kotlinx.coroutines.*
import net.fstab.tachiai.core.TwitchAccountState
import net.fstab.tachiai.core.TwitchAuthFailure
import net.fstab.tachiai.core.TwitchSignInProgress
import net.fstab.tachiai.core.TwitchSignInFailure
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.provider.twitch.*
import org.junit.Assert.*
import org.junit.Test

class TwitchCatalogDeviceFlowTest {
    private class Fixture : TwitchCatalogTransport {
        var now = 1000L
        var device = DeviceAuthResponse(200, mapOf("device_code" to "fixture-code", "user_code" to "ABCD1234",
            "verification_uri" to "https://www.twitch.tv/activate?public=true&device-code=ABCD1234",
            "expires_in" to 60, "interval" to 5))
        val replies = mutableListOf(catalogTokenResponse())
        var validation = catalogValidationResponse()
        var devices = 0
        var polls = 0
        var validations = 0
        var closed = false
        var onDevice: () -> Unit = {}
        var onPoll: () -> Unit = {}
        var onValidation: () -> Unit = {}
        val waits = mutableListOf<Long>()
        val phases = mutableListOf<TwitchSignInProgress>()
        override fun device(): DeviceAuthResponse { devices++; onDevice(); return device }
        override fun poll(deviceCode: String): DeviceAuthResponse {
            assertEquals("fixture-code", deviceCode); polls++; onPoll(); return replies.removeAt(0)
        }
        override fun validate(accessToken: String): DeviceAuthResponse {
            assertEquals("fixture-access", accessToken); validations++; onValidation(); return validation
        }
        override fun refresh(refreshToken: String): DeviceAuthResponse = error("DCF never refreshes")
        override fun close() { closed = true }
        suspend fun run(foreground: DeviceAuthorizationForeground = DeviceAuthorizationForeground()) =
            requestTwitchCatalogAuthorization(this, foreground, { now }, { waits += it; now += it }, { phases += it })
    }

    private fun assertFailed(result: TwitchCatalogAuthorizationResult, failure: TwitchSignInFailure?) {
        assertTrue(result is TwitchCatalogAuthorizationResult.Failed)
        assertEquals(failure, (result as TwitchCatalogAuthorizationResult.Failed).failure)
    }

    @Test fun ApprovalUsesBothRequestStartDeadlinesAndNeverExposesCredentialsThroughPhase() = runBlocking {
        val fixture = Fixture()
        fixture.onPoll = { fixture.now += 1000 }
        fixture.onValidation = { fixture.now += 2000 }
        var activation: DeviceActivation? = null
        val result = requestTwitchCatalogAuthorization(fixture, clockMs = { fixture.now },
            waitMs = { fixture.waits += it; fixture.now += it }, onProgress = { fixture.phases += it }, onActivation = { activation = it })
        assertTrue(result is TwitchCatalogAuthorizationResult.Approved)
        result as TwitchCatalogAuthorizationResult.Approved
        assertEquals(107_000L, result.deadlineMs)
        assertEquals(7000L, result.validatedAtMs)
        assertEquals("123456", result.validation.userId)
        assertEquals("ABCD1234", activation!!.userCode)
        assertEquals(listOf(TwitchSignInProgress.Requesting, TwitchSignInProgress.Waiting, TwitchSignInProgress.Validating, TwitchSignInProgress.Succeeded), fixture.phases)
        assertEquals(1, fixture.polls)
        assertTrue(fixture.closed)
        assertFalse(result.toString().contains("fixture"))
    }

    @Test fun PendingAndSlowDownRespectProviderIntervals() = runBlocking {
        val fixture = Fixture()
        fixture.replies.addAll(0, listOf(
            DeviceAuthResponse(400, mapOf("message" to "authorization_pending")),
            DeviceAuthResponse(400, mapOf("error" to "slow_down")),
            DeviceAuthResponse(400, mapOf("error" to "authorization_pending")),
        ))
        assertTrue(fixture.run() is TwitchCatalogAuthorizationResult.Approved)
        assertEquals(listOf(5000L, 5000L, 10000L, 10000L), fixture.waits)
        assertEquals(4, fixture.polls)
    }

    @Test fun omittedTokenLifetimeUsesPositiveValidationDeadlineOnlyAfterBoundedExactValidation() = runBlocking {
        val fixture = Fixture()
        fixture.replies.clear(); fixture.replies += DeviceAuthResponse(200, catalogTokenResponse().fields - "expires_in")
        fixture.onPoll = { fixture.now += 1000 }; fixture.onValidation = { fixture.now += 2000 }
        val result = fixture.run()
        assertTrue(result is TwitchCatalogAuthorizationResult.Approved)
        result as TwitchCatalogAuthorizationResult.Approved
        assertEquals(107_000L, result.deadlineMs); assertEquals(7000L, result.validatedAtMs)
        assertEquals(100_000L, result.credentials.expiresInMs)
        assertEquals(1, fixture.polls); assertEquals(1, fixture.validations); assertTrue(fixture.closed)
        assertFalse(result.toString().contains("fixture-access"))
    }

    @Test fun omittedTokenStillRejectsOtherMalformedFieldsBeforeAnyValidation() = runBlocking {
        val invalid = listOf(
            mapOf<String, Any?>("expires_in" to null) to TwitchSignInFailure.Auth(TwitchAuthFailure.INVALID_RESPONSE),
            mapOf<String, Any?>("expires_in" to -1) to TwitchSignInFailure.Auth(TwitchAuthFailure.INVALID_RESPONSE),
            mapOf<String, Any?>("expires_in" to 1.5) to TwitchSignInFailure.Auth(TwitchAuthFailure.INVALID_RESPONSE),
            mapOf<String, Any?>("scope" to emptyList<String>()) to TwitchSignInFailure.Auth(TwitchAuthFailure.SCOPE_MISMATCH),
            mapOf<String, Any?>("refresh_token" to null) to TwitchSignInFailure.Auth(TwitchAuthFailure.INVALID_RESPONSE),
            mapOf<String, Any?>("access_token" to "private\ninvalid") to TwitchSignInFailure.Auth(TwitchAuthFailure.INVALID_RESPONSE),
        )
        invalid.forEach { (overrides, phase) ->
            val fixture = Fixture()
            fixture.replies.clear(); fixture.replies += DeviceAuthResponse(200,
                (catalogTokenResponse().fields - "expires_in") + overrides)
            val result = fixture.run()
            assertTrue(result is TwitchCatalogAuthorizationResult.Failed)
            assertEquals(phase, (result as TwitchCatalogAuthorizationResult.Failed).failure)
            assertEquals(0, fixture.validations); assertEquals(1, fixture.polls); assertTrue(fixture.closed)
        }
    }

    @Test fun omittedInitialTokenIsStoredOnlyAfterValidValidationAndMalformedValidationStoresNothing() = runBlocking {
        listOf(true, false).forEach { positiveValidation ->
            val fixture = Fixture()
            fixture.replies.clear(); fixture.replies += DeviceAuthResponse(200, catalogTokenResponse().fields - "expires_in")
            if (!positiveValidation) fixture.validation = catalogValidationResponse(mapOf("expires_in" to null))
            var bytes: ByteArray? = null; var writes = 0
            val storage = object : PrivateSecretStore {
                override fun read() = bytes?.copyOf()
                override fun write(plaintext: ByteArray) { bytes = plaintext.copyOf(); writes++ }
            }
            val store = TwitchCatalogGrantStore(storage, UUID.randomUUID().toString(), wallMs = { 1_000_000L + fixture.now })
            val session = TwitchCatalogSession(store, { error("No separate session request before accepted validation") },
                wallMs = { 1_000_000L + fixture.now }, monotonicMs = { fixture.now })
            val attempt = session.beginConnection()
            val result = fixture.run()
            if (positiveValidation) {
                assertTrue(result is TwitchCatalogAuthorizationResult.Approved)
                val accepted = session.accept(result as TwitchCatalogAuthorizationResult.Approved, attempt)
                assertEquals(TwitchCatalogSessionState.CONNECTED, accepted.summary.state)
                assertEquals(100_000L, store.read()!!.credentials!!.expiresInMs)
                assertEquals(1, writes)
            } else {
                assertFailed(result, TwitchSignInFailure.Auth(TwitchAuthFailure.INVALID_RESPONSE))
                assertEquals(TwitchCatalogSessionState.MISSING, session.validate().summary.state)
                assertNull(store.read()); assertEquals(0, writes)
            }
            session.close()
        }
    }

    @Test fun omittedLifetimeAcceptanceBudgetIncludesTokenLatencyAndRejectsLatePositiveValidation() = runBlocking {
        listOf(true, false).forEach { delayToken ->
            val fixture = Fixture()
            fixture.replies.clear(); fixture.replies += DeviceAuthResponse(200, catalogTokenResponse().fields - "expires_in")
            if (delayToken) fixture.onPoll = { fixture.now += TWITCH_ACCOUNT_POLICY.acceptanceMs }
            else fixture.onValidation = { fixture.now += TWITCH_ACCOUNT_POLICY.acceptanceMs }
            assertFailed(fixture.run(), TwitchSignInFailure.ActivationExpired)
            assertEquals(if (delayToken) 0 else 1, fixture.validations)
            assertEquals(1, fixture.polls); assertTrue(fixture.closed)
        }
    }

    @Test fun omittedLifetimeForegroundWaitConsumesOriginalBudgetWithoutReusingDeviceCode() = runBlocking {
        val fixture = Fixture(); val foreground = DeviceAuthorizationForeground()
        fixture.replies.clear(); fixture.replies += DeviceAuthResponse(200, catalogTokenResponse().fields - "expires_in")
        fixture.onPoll = { foreground.setForeground(false) }
        val paused = CompletableDeferred<Unit>()
        val worker = async {
            requestTwitchCatalogAuthorization(fixture, foreground, { fixture.now }, { fixture.now += it },
                { if (it == TwitchSignInProgress.Paused) paused.complete(Unit) })
        }
        withTimeout(2000) { paused.await() }
        assertEquals(1, fixture.polls); assertEquals(0, fixture.validations)
        fixture.now += TWITCH_ACCOUNT_POLICY.acceptanceMs
        foreground.setForeground(true)
        assertFailed(withTimeout(2000) { worker.await() }, TwitchSignInFailure.ActivationExpired)
        assertEquals(1, fixture.polls); assertEquals(0, fixture.validations); assertTrue(fixture.closed)
    }

    @Test fun omittedTokenLifetimeRejectsNullOrMissingOfficialValidationLifetime() = runBlocking {
        listOf(catalogValidationResponse(mapOf("expires_in" to null)),
            DeviceAuthResponse(200, catalogValidationResponse().fields - "expires_in")).forEach { validation ->
            val fixture = Fixture(); fixture.validation = validation
            fixture.replies.clear(); fixture.replies += DeviceAuthResponse(200, catalogTokenResponse().fields - "expires_in")
            val expected = TwitchSignInFailure.Auth(TwitchAuthFailure.INVALID_RESPONSE)
            val result = fixture.run()
            assertTrue(result is TwitchCatalogAuthorizationResult.Failed)
            assertEquals(expected, (result as TwitchCatalogAuthorizationResult.Failed).failure)
            assertEquals(1, fixture.polls); assertEquals(1, fixture.validations); assertTrue(fixture.closed)
        }
    }

    // User decision 2026-12-02: without a provider-stated expiry, Tachiai adds
    // no local lifetime; the grant lasts until Twitch rejects it.
    @Test fun omittedOrZeroTokenAndLiteralZeroValidationCarryNoLocalOrProviderDeadline() = runBlocking {
        listOf(catalogTokenResponse().fields - "expires_in", catalogTokenResponse(mapOf("expires_in" to 0)).fields).forEach { token ->
            val fixture = Fixture()
            fixture.replies.clear(); fixture.replies += DeviceAuthResponse(200, token)
            fixture.validation = catalogValidationResponse(mapOf("expires_in" to 0))
            fixture.onPoll = { fixture.now += 1000 }; fixture.onValidation = { fixture.now += 2000 }
            val approved = fixture.run() as TwitchCatalogAuthorizationResult.Approved
            assertNull(approved.validation.expiresInMs); assertNull(approved.providerDeadlineMs)
            assertEquals(Long.MAX_VALUE, approved.deadlineMs)
            assertNull(approved.credentials.expiresInMs)
            assertEquals(1, fixture.polls); assertEquals(1, fixture.validations)
        }
    }

    @Test fun knownTokenBoundsZeroValidationAndLongProviderLifetimesAreNotLocallyCapped() = runBlocking {
        val known = Fixture().apply { validation = catalogValidationResponse(mapOf("expires_in" to 0)) }
        val approved = known.run() as TwitchCatalogAuthorizationResult.Approved
        assertEquals(126_000L, approved.providerDeadlineMs)
        assertEquals(approved.providerDeadlineMs, approved.deadlineMs)
        val long = Fixture()
        long.replies.clear(); long.replies += catalogTokenResponse(mapOf("expires_in" to Int.MAX_VALUE))
        long.validation = catalogValidationResponse(mapOf("expires_in" to Int.MAX_VALUE))
        val uncapped = long.run() as TwitchCatalogAuthorizationResult.Approved
        assertEquals(6000L + TWITCH_CATALOG_LIFETIME_LIMIT_MS, uncapped.deadlineMs)
        assertEquals(uncapped.providerDeadlineMs, uncapped.deadlineMs)
    }

    @Test fun knownTokenAlsoCannotAcceptZeroValidationAfterThirtySecondBudget() = runBlocking {
        val fixture = Fixture().apply {
            validation = catalogValidationResponse(mapOf("expires_in" to 0))
            onValidation = { now += TWITCH_ACCOUNT_POLICY.acceptanceMs }
        }
        assertFailed(fixture.run(), TwitchSignInFailure.ActivationExpired)
        assertEquals(1, fixture.polls); assertEquals(1, fixture.validations)
    }

    @Test fun BackgroundWaitKeepsOriginalChallengeDeadlineAndDoesNotSendPolls() = runBlocking {
        val fixture = Fixture()
        val foreground = DeviceAuthorizationForeground()
        val paused = CompletableDeferred<Unit>()
        val worker = async {
            requestTwitchCatalogAuthorization(fixture, foreground, { fixture.now },
                { fixture.now += it; foreground.setForeground(false) },
                { if (it == TwitchSignInProgress.Paused) paused.complete(Unit) })
        }
        withTimeout(2000) { paused.await() }
        assertEquals(0, fixture.polls)
        fixture.now = 61_000
        foreground.setForeground(true)
        assertFailed(withTimeout(2000) { worker.await() }, TwitchSignInFailure.ActivationExpired)
        assertEquals(1, fixture.devices)
        assertEquals(0, fixture.validations)
        assertTrue(fixture.closed)
    }

    @Test fun GrantedCodeIsNeverRepolledWhenValidationPauses() = runBlocking {
        val fixture = Fixture()
        val foreground = DeviceAuthorizationForeground()
        val paused = CompletableDeferred<Unit>()
        fixture.onValidation = {
            if (fixture.validations == 1) { foreground.setForeground(false); throw DeviceRequestPaused() }
        }
        val worker = async {
            requestTwitchCatalogAuthorization(fixture, foreground, { fixture.now }, { fixture.now += it },
                { if (it == TwitchSignInProgress.Paused) paused.complete(Unit) })
        }
        withTimeout(2000) { paused.await() }
        assertEquals(1, fixture.polls)
        fixture.now += 10_000
        foreground.setForeground(true)
        assertTrue(withTimeout(2000) { worker.await() } is TwitchCatalogAuthorizationResult.Approved)
        assertEquals(1, fixture.polls)
        assertEquals(2, fixture.validations)
        assertTrue(fixture.closed)
    }

    @Test fun SuccessfulValidationDuringBackgroundTransitionIsRecheckedOnReturn() = runBlocking {
        val fixture = Fixture()
        val foreground = DeviceAuthorizationForeground()
        fixture.onValidation = {
            if (fixture.validations == 1) { foreground.setForeground(false); foreground.setForeground(true) }
        }
        assertTrue(fixture.run(foreground) is TwitchCatalogAuthorizationResult.Approved)
        assertEquals(2, fixture.validations)
        assertEquals(1, fixture.polls)
    }

    @Test fun ChallengeLatencyAndValidationLatencyCannotExtendExpiry() = runBlocking {
        val delayedChallenge = Fixture().apply { onDevice = { now = 61_000 } }
        assertFailed(delayedChallenge.run(), TwitchSignInFailure.ActivationExpired)
        assertEquals(0, delayedChallenge.polls)
        val delayedPoll = Fixture().apply { onPoll = { now = 61_000 } }
        assertFailed(delayedPoll.run(), TwitchSignInFailure.ActivationExpired)
        assertEquals(0, delayedPoll.validations)
        val delayedValidation = Fixture().apply { onValidation = { now += 120_000 } }
        assertFailed(delayedValidation.run(), TwitchSignInFailure.ActivationExpired)
        listOf(delayedChallenge, delayedPoll, delayedValidation).forEach { assertTrue(it.closed) }
    }

    @Test fun ForeignConsentAndConflictingErrorsRemainClosedFailures() = runBlocking {
        val foreign = Fixture().apply {
            device = DeviceAuthResponse(200, device.fields + ("verification_uri" to "https://private.example.test/activate"))
        }
        assertFailed(foreign.run(), TwitchSignInFailure.Auth(TwitchAuthFailure.INVALID_RESPONSE))
        assertEquals(0, foreign.polls)
        val conflicting = Fixture().apply {
            replies.clear(); replies += DeviceAuthResponse(400, mapOf("error" to "access_denied", "message" to "authorization_pending"))
        }
        assertFailed(conflicting.run(), TwitchSignInFailure.Auth(TwitchAuthFailure.INVALID_RESPONSE))
        val unknown = Fixture().apply {
            replies.clear(); replies += DeviceAuthResponse(400, mapOf("error" to "private unknown error", "message" to "authorization_pending"))
        }
        val result = unknown.run()
        assertFailed(result, TwitchSignInFailure.Auth(TwitchAuthFailure.REJECTED))
        assertFalse(result.toString().contains("private"))
    }

    @Test fun DeclinedExpiredAndRejectedScopesNeverReachApproval() = runBlocking {
        listOf("access_denied" to TwitchSignInFailure.Denied, "expired_token" to TwitchSignInFailure.ActivationExpired,
            "invalid device code" to TwitchSignInFailure.InvalidCode).forEach { (message, phase) ->
            val fixture = Fixture().apply { replies.clear(); replies += DeviceAuthResponse(400, mapOf("message" to message)) }
            assertFailed(fixture.run(), phase)
            assertEquals(0, fixture.validations)
            assertTrue(fixture.closed)
        }
        val wrongScope = Fixture().apply { validation = catalogValidationResponse(mapOf("scopes" to listOf("user:read:email"))) }
        assertFailed(wrongScope.run(), TwitchSignInFailure.Auth(TwitchAuthFailure.SCOPE_MISMATCH))
    }

    @Test fun NetworkFailuresAreBoundedAndCancellationStillPropagatesAfterClosing() = runBlocking {
        val broken = Fixture().apply { onPoll = { throw IOException("private credential text") } }
        val result = broken.run()
        assertFailed(result, TwitchSignInFailure.Auth(TwitchAuthFailure.NETWORK))
        assertFalse(result.toString().contains("private"))
        assertTrue(broken.closed)
        // One poll every five seconds, for thirty (#1618).
        assertEquals(7, broken.polls)
        val cancelled = Fixture().apply { onPoll = { throw CancellationException() } }
        try { cancelled.run(); fail("Cancellation must propagate") }
        catch (_: CancellationException) { assertTrue(cancelled.closed) }
    }

    // #1618: back from the browser before the network is.
    @Test fun aPollThatDidNotReachTwitchIsRepeatedWithinThirtySecondsAndTheCodesExpiry() = runBlocking {
        val returning = Fixture().apply { onPoll = { if (polls < 3) throw java.net.UnknownHostException("private") } }
        assertTrue(returning.run() is TwitchCatalogAuthorizationResult.Approved)
        assertEquals(3, returning.polls); assertEquals(listOf(5000L, 5000L, 5000L), returning.waits)
        val expiring = Fixture().apply {
            device = DeviceAuthResponse(200, device.fields + ("expires_in" to 12))
            onPoll = { throw java.net.ConnectException("private") }
        }
        val result = expiring.run()
        assertTrue(result is TwitchCatalogAuthorizationResult.Failed)
        assertEquals(2, expiring.polls); assertTrue(expiring.now < 12_000 + 5000)
        // A refused certificate is no missing network.
        val refused = Fixture().apply { onPoll = { throw javax.net.ssl.SSLPeerUnverifiedException("private") } }
        assertFailed(refused.run(), TwitchSignInFailure.Auth(TwitchAuthFailure.NETWORK))
        assertEquals(1, refused.polls)
    }

    // #1244: the account section's state and progress lines are the core's.
    @Test fun `every session state has the core's line`() {
        TwitchCatalogSessionState.entries.forEach { TwitchAccountState.valueOf(it.name) }
    }
}
