package net.fstab.tachiai.provider.abema.account

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import net.fstab.tachiai.core.AbemaAccountFailure as CoreFailure
import net.fstab.tachiai.core.AbemaDeviceSignInProgress
import net.fstab.tachiai.provider.twitch.DeviceAuthorizationForeground
import org.junit.Assert.*
import org.junit.Test

internal const val FIXTURE_GUEST = "fixture-guest"
internal const val FIXTURE_SESSION_HEADER = "user_session=fixture-session-one; Path=/; HttpOnly; Secure; SameSite=Strict"
internal val FIXTURE_GUEST_BEARER = fixtureDeviceToken(FIXTURE_GUEST)

// An approved device-token answer for the account, as the 2026-12-26 runs saw it.
internal fun fixtureApprovedBody(id: String = "intended-account", device: String = FIXTURE_DEVICE, expiry: String = "2000") =
    "{\"access_token\":\"${fixtureDeviceToken(id, expiry, device)}\",\"token_type\":\"Bearer\",\"user_id\":\"$id\"}"

internal fun fixturePreparedLink(requestedElapsedMs: Long = 1000, expiresIn: Long = 600) = AbemaPreparedDeviceLink(
    FIXTURE_GUEST, FIXTURE_GUEST_BEARER, "{\"device_code\":\"fixture-device-code\"}", "ABCD1234",
    "https://abema.tv/device?user_code=ABCD1234", expiresIn, requestedElapsedMs)

internal const val PENDING_BODY = "{\"code\":\"AUTHORIZATION_PENDING\",\"message\":\"fixture\"}"

// ABEMA's TV sign-in (#1989) on the shared core's device sign-in.
class AbemaDeviceSignInTest {
    private class Fixture : AbemaAccountTransport {
        var now = 1000L
        var wall = 1_500_000L
        var link: AbemaPreparedDeviceLink? = fixturePreparedLink()
        val replies = ArrayDeque<() -> AbemaDeviceTokenReply>()
        var profile: (String) -> AbemaAccountProfileResult = { AbemaAccountProfileResult.Identity(it) }
        var email = AbemaAccountEmailResult.REGISTERED
        var profileFailure: AbemaAccountException? = null
        var closeFails = false
        var prepares = 0; var polls = 0; var profiles = 0; var emails = 0; var closes = 0
        val sent = mutableListOf<Pair<String, String>>()
        val waits = mutableListOf<Long>()
        val phases = mutableListOf<AbemaDeviceSignInProgress>()
        var activation: AbemaDeviceActivation? = null
        var onPoll: () -> Unit = {}
        val foreground = DeviceAuthorizationForeground()
        fun reply(status: Int, body: String?, cookies: List<String> = emptyList()) { replies.add { AbemaDeviceTokenReply(status, body, cookies) } }
        fun pending(times: Int = 1) = repeat(times) { reply(400, PENDING_BODY) }
        fun approved(body: String = fixtureApprovedBody(), cookies: List<String> = listOf(FIXTURE_SESSION_HEADER)) = reply(200, body, cookies)
        fun failing(category: AbemaAccountFailure) { replies.add { throw AbemaAccountException(category) } }
        override fun deviceToken(body: String, bearer: String): AbemaDeviceTokenReply {
            polls++; sent += body to bearer; onPoll(); return replies.removeFirst()()
        }
        override fun profile(id: String, bearer: String): AbemaAccountProfileResult {
            profiles++; assertEquals(fixtureDeviceToken(), bearer); profileFailure?.let { throw it }; return profile(id)
        }
        override fun emailRegistration(id: String, bearer: String): AbemaAccountEmailResult {
            emails++; assertEquals("intended-account", id); return email
        }
        override fun cancelActiveRequest() = Unit
        override fun close() { closes++; if (closeFails) throw AbemaAccountException(AbemaAccountFailure.CLEANUP_FAILED) }
        suspend fun run() = requestAbemaDeviceSignIn({ prepares++; link }, this, foreground, { now }, { wall },
            { waits += it; now += it }, { phases += it }, { activation = it })
    }
    private fun failure(result: AbemaDeviceSignInResult) = (result as AbemaDeviceSignInResult.Failed).failure

    @Test fun pendingThenApprovedKeepsTheAccountWithItsDeviceSession() = runBlocking {
        val f = Fixture()
        f.pending(2); f.approved()
        val result = f.run()
        assertTrue(result is AbemaDeviceSignInResult.Approved)
        result as AbemaDeviceSignInResult.Approved
        assertEquals("intended-account", result.grant.userId)
        assertEquals(fixtureDeviceToken(), result.grant.bearer)
        assertEquals(FIXTURE_DEVICE, result.session.deviceId)
        assertEquals(FIXTURE_COOKIE, result.session.cookie)
        assertEquals(2_000_000L, result.grant.expiresAtMs)
        assertEquals(listOf(AbemaDeviceSignInProgress.Requesting, AbemaDeviceSignInProgress.Waiting,
            AbemaDeviceSignInProgress.Validating, AbemaDeviceSignInProgress.Succeeded), f.phases)
        assertEquals(listOf(5000L, 5000L, 5000L), f.waits)
        assertEquals(3, f.polls); assertEquals(1, f.prepares); assertEquals(1, f.profiles); assertEquals(1, f.emails)
        assertTrue(f.sent.all { it == "{\"device_code\":\"fixture-device-code\"}" to FIXTURE_GUEST_BEARER })
        assertEquals("ABCD1234", f.activation?.userCode)
        assertEquals("https://abema.tv/device?user_code=ABCD1234", f.activation?.verificationUri)
        assertEquals(1, f.closes)
        for (value in listOf(result.toString(), result.session.toString(), f.activation.toString(), f.link.toString()))
            for (secret in listOf("fixture-session", FIXTURE_DEVICE, "ABCD1234", "intended-account", "device_code"))
                assertFalse(value.contains(secret))
    }

    @Test fun anApprovalWithoutTheSessionCookieKeepsNothing() = runBlocking {
        for (cookies in listOf(emptyList(), listOf("other=fixture; Path=/"), listOf("user_session=; Path=/"),
            listOf("user_session=fixture-session-one; HttpOnly"))) {
            val f = Fixture()
            f.approved(cookies = cookies)
            assertEquals(AbemaAccountFailure.REFUSED, failure(f.run()))
            assertEquals(0, f.profiles); assertEquals(1, f.closes)
            assertEquals(AbemaDeviceSignInProgress.Failed(CoreFailure.REFUSED), f.phases.last())
        }
    }

    @Test fun theGuestsOwnAccountAnotherDeviceOrAnExpiredBearerIsRefused() = runBlocking {
        val cases = listOf(fixtureApprovedBody(FIXTURE_GUEST) to AbemaAccountFailure.REFUSED,
            fixtureApprovedBody(device = "other-device") to AbemaAccountFailure.REFUSED,
            fixtureApprovedBody(expiry = "1000") to AbemaAccountFailure.EXPIRED,
            "{\"access_token\":\"not-a-token\",\"user_id\":\"intended-account\"}" to AbemaAccountFailure.REFUSED)
        for ((body, expected) in cases) {
            val f = Fixture()
            f.approved(body)
            assertEquals(expected, failure(f.run()))
            assertEquals(0, f.profiles)
        }
    }

    @Test fun theProfileMustNameTheAccountAndAnEmailMustBeRegistered() = runBlocking {
        val profileIsGuest = Fixture().apply { approved(); profile = { AbemaAccountProfileResult.Identity(FIXTURE_GUEST) } }
        assertNotNull(failure(profileIsGuest.run()))
        val rejected = Fixture().apply { approved(); profile = { AbemaAccountProfileResult.Rejected } }
        assertNotNull(failure(rejected.run()))
        val unregistered = Fixture().apply { approved(); email = AbemaAccountEmailResult.UNREGISTERED }
        assertNotNull(failure(unregistered.run()))
        assertEquals(1, unregistered.emails)
        // A new sign-in is not verified by an inconclusive answer.
        val inconclusive = Fixture().apply { approved(); email = AbemaAccountEmailResult.INCONCLUSIVE }
        assertNotNull(failure(inconclusive.run()))
    }

    @Test fun theCodeExpiresBeforeApproval() = runBlocking {
        val f = Fixture()
        f.link = fixturePreparedLink(expiresIn = 12)
        f.pending(5)
        assertEquals(AbemaAccountFailure.TIME_LIMIT_REACHED, failure(f.run()))
        assertEquals(AbemaDeviceSignInProgress.Failed(CoreFailure.TIME_LIMIT_REACHED), f.phases.last())
        assertTrue(f.polls <= 3)
    }

    @Test fun abemaSayingTheCodeExpiredEndsIt() = runBlocking {
        val f = Fixture()
        f.reply(400, "{\"code\":\"DEVICE_AUTHORIZATION_EXPIRED\"}")
        assertEquals(AbemaAccountFailure.TIME_LIMIT_REACHED, failure(f.run()))
        assertEquals(1, f.polls)
    }

    @Test fun busyOrFailingAnswersAndUnreachedPollsAreRetried() = runBlocking {
        val f = Fixture()
        f.reply(429, null); f.reply(503, null); f.failing(AbemaAccountFailure.TEMPORARY)
        f.failing(AbemaAccountFailure.TIME_LIMIT_REACHED); f.pending(); f.approved()
        assertTrue(f.run() is AbemaDeviceSignInResult.Approved)
        assertEquals(6, f.polls)
    }

    @Test fun unreachedPollsEndAfterThirtySeconds() = runBlocking {
        val f = Fixture()
        repeat(10) { f.reply(500, null) }
        assertEquals(AbemaAccountFailure.TEMPORARY, failure(f.run()))
        assertTrue(f.polls in 6..8)
    }

    @Test fun anotherRefusalEndsIt() = runBlocking {
        val f = Fixture()
        f.reply(403, "{\"code\":\"FORBIDDEN\"}")
        assertEquals(AbemaAccountFailure.REFUSED, failure(f.run()))
        val cleanup = Fixture().apply { failing(AbemaAccountFailure.CLEANUP_FAILED) }
        assertEquals(AbemaAccountFailure.CLEANUP_FAILED, failure(cleanup.run()))
    }

    @Test fun noChallengeIsTemporary() = runBlocking {
        val f = Fixture()
        f.link = null
        assertEquals(AbemaAccountFailure.TEMPORARY, failure(f.run()))
        assertEquals(0, f.polls); assertEquals(1, f.closes)
        assertNull(f.activation)
    }

    @Test fun anUnconfirmedCleanupKeepsNothing() = runBlocking {
        val f = Fixture()
        f.approved(); f.closeFails = true
        assertEquals(AbemaAccountFailure.CLEANUP_FAILED, failure(f.run()))
    }

    @Test fun aPauseHoldsThePollAndTheSignInGoesOnInTheForeground() = runBlocking {
        val f = Fixture()
        f.replies.add {
            // The app left the foreground during the poll; the gate refused it.
            f.foreground.setForeground(false)
            throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
        }
        f.approved()
        f.waits.clear()
        val run = async { f.run() }
        val paused = kotlinx.coroutines.withTimeoutOrNull(5000) {
            while (f.phases.lastOrNull() != AbemaDeviceSignInProgress.Paused) kotlinx.coroutines.delay(1)
        }
        assertNotNull("phases ${f.phases} polls ${f.polls}", paused)
        assertEquals(1, f.polls)
        f.foreground.setForeground(true)
        val result = run.await()
        assertTrue(result is AbemaDeviceSignInResult.Approved)
        assertEquals(2, f.polls)
    }

    @Test fun cancellingStopsAndClosesTheTransport() {
        val f = Fixture()
        f.pending(100)
        var job: kotlinx.coroutines.Job? = null
        f.onPoll = { if (f.polls == 2) job?.cancel() }
        val thrown = runCatching { runBlocking {
            job = coroutineContext[kotlinx.coroutines.Job]
            f.run()
        } }.exceptionOrNull()
        assertTrue(thrown is CancellationException)
        assertEquals(2, f.polls); assertEquals(1, f.closes)
    }
}
