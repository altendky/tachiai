package net.fstab.tachiai.provider.abema.account

import kotlinx.coroutines.runBlocking
import net.fstab.tachiai.core.AbemaAccountFailure as CoreFailure
import net.fstab.tachiai.core.AbemaOneTimeSignInFailure
import net.fstab.tachiai.core.AbemaOneTimeSignInProgress
import org.junit.Assert.*
import org.junit.Test

// ABEMA's TV sign-in with the account's ID and a one-time password (#2040).
class AbemaOneTimeSignInTest {
    private class Fixture : AbemaAccountTransport {
        var now = 1000L
        var wall = 1_500_000L
        var guest: AbemaAccountValidationContext? = AbemaAccountValidationContext(FIXTURE_GUEST, FIXTURE_GUEST_BEARER, 40_000)
        var reply: () -> AbemaDeviceTokenReply = { AbemaDeviceTokenReply(200, fixtureApprovedBody(), listOf(FIXTURE_SESSION_HEADER)) }
        var profile: (String) -> AbemaAccountProfileResult = { AbemaAccountProfileResult.Identity(it) }
        var email = AbemaAccountEmailResult.REGISTERED
        var closeFails = false
        var prepares = 0; var sends = 0; var profiles = 0; var emails = 0; var closes = 0
        val sent = mutableListOf<Pair<String, String>>()
        val phases = mutableListOf<AbemaOneTimeSignInProgress>()
        override fun oneTimePasswordLogin(body: String, bearer: String): AbemaDeviceTokenReply {
            sends++; sent += body to bearer; return reply()
        }
        override fun profile(id: String, bearer: String): AbemaAccountProfileResult {
            profiles++; assertEquals(fixtureDeviceToken(), bearer); return profile(id)
        }
        override fun emailRegistration(id: String, bearer: String): AbemaAccountEmailResult {
            emails++; assertEquals("intended-account", id); return email
        }
        override fun cancelActiveRequest() = Unit
        override fun close() { closes++; if (closeFails) throw AbemaAccountException(AbemaAccountFailure.CLEANUP_FAILED) }
        suspend fun run(id: String = "intended-account", password: String = "abc123") =
            requestAbemaOneTimeSignIn({ prepares++; guest }, this, AbemaOneTimeCredentials(id, password), { now }, { wall },
                { phases += it })
        fun answer(status: Int, body: String? = null, cookies: List<String> = emptyList()) {
            reply = { AbemaDeviceTokenReply(status, body, cookies) }
        }
    }
    private fun failed(result: AbemaDeviceSignInResult) = result as AbemaDeviceSignInResult.Failed

    @Test fun anAcceptedSignInKeepsTheAccountWithItsDeviceSession() = runBlocking {
        val f = Fixture()
        val result = f.run()
        assertTrue(result is AbemaDeviceSignInResult.Approved)
        result as AbemaDeviceSignInResult.Approved
        assertEquals("intended-account", result.grant.userId)
        assertEquals(fixtureDeviceToken(), result.grant.bearer)
        assertEquals(FIXTURE_DEVICE, result.session.deviceId)
        assertEquals(FIXTURE_COOKIE, result.session.cookie)
        assertEquals(listOf(AbemaOneTimeSignInProgress.SigningIn, AbemaOneTimeSignInProgress.Validating), f.phases)
        assertEquals(listOf("{\"login_target_user_id\":\"intended-account\",\"one_time_password\":\"abc123\",\"device_type\":3}" to
            FIXTURE_GUEST_BEARER), f.sent)
        assertEquals(1, f.prepares); assertEquals(1, f.profiles); assertEquals(1, f.emails); assertEquals(1, f.closes)
        for (value in listOf(result.toString(), result.session.toString(), AbemaOneTimeCredentials("intended-account", "abc123").toString()))
            for (secret in listOf("fixture-session", FIXTURE_DEVICE, "intended-account", "abc123"))
                assertFalse(value.contains(secret))
    }

    @Test fun abemasRefusalsSayWhatWentWrongAndAreNotRetried() = runBlocking {
        val cases = mapOf(404 to AbemaOneTimeSignInFailure.WrongCredentials, 409 to AbemaOneTimeSignInFailure.AlreadySignedIn,
            412 to AbemaOneTimeSignInFailure.PasswordUsed)
        for ((status, expected) in cases) {
            val f = Fixture()
            f.answer(status, "{\"code\":\"FIXTURE\"}")
            val result = failed(f.run())
            assertEquals(expected, result.oneTime)
            assertEquals(AbemaAccountFailure.REFUSED, result.failure)
            assertEquals(1, f.sends); assertEquals(0, f.profiles); assertEquals(1, f.closes)
        }
    }

    @Test fun anAnswerWithoutTheSessionCookieKeepsNothing() = runBlocking {
        for (cookies in listOf(emptyList(), listOf("other=fixture; Path=/"), listOf("user_session=; Path=/"),
            listOf("user_session=fixture-session-one; HttpOnly"))) {
            val f = Fixture()
            f.answer(200, fixtureApprovedBody(), cookies)
            val result = failed(f.run())
            assertEquals(AbemaAccountFailure.REFUSED, result.failure)
            assertEquals(AbemaOneTimeSignInFailure.Account(CoreFailure.REFUSED), result.oneTime)
            assertEquals(0, f.profiles)
        }
    }

    @Test fun theGuestsOwnAccountAnotherDeviceOrAnExpiredBearerIsRefused() = runBlocking {
        val cases = listOf(fixtureApprovedBody(FIXTURE_GUEST) to AbemaAccountFailure.REFUSED,
            fixtureApprovedBody(device = "other-device") to AbemaAccountFailure.REFUSED,
            fixtureApprovedBody(expiry = "1000") to AbemaAccountFailure.EXPIRED,
            "{\"access_token\":\"not-a-token\",\"user_id\":\"intended-account\"}" to AbemaAccountFailure.REFUSED)
        for ((body, expected) in cases) {
            val f = Fixture()
            f.answer(200, body, listOf(FIXTURE_SESSION_HEADER))
            assertEquals(expected, failed(f.run()).failure)
            assertEquals(1, f.sends); assertEquals(0, f.profiles)
        }
    }

    @Test fun theProfileMustNameTheAccountAndAnEmailMustBeRegistered() = runBlocking {
        val profileIsGuest = Fixture().apply { profile = { AbemaAccountProfileResult.Identity(FIXTURE_GUEST) } }
        assertNotNull(failed(profileIsGuest.run()).failure)
        val unregistered = Fixture().apply { email = AbemaAccountEmailResult.UNREGISTERED }
        assertNotNull(failed(unregistered.run()).failure)
        val inconclusive = Fixture().apply { email = AbemaAccountEmailResult.INCONCLUSIVE }
        assertNotNull(failed(inconclusive.run()).failure)
        assertEquals(1, inconclusive.sends)
    }

    // The password works once: a lost answer, or a busy or failing one, is
    // never sent again, and the failure asks for a new password.
    @Test fun aLostOrBusyAnswerIsNotRetried() = runBlocking {
        val lost = Fixture().apply { reply = { throw AbemaAccountException(AbemaAccountFailure.TEMPORARY) } }
        assertEquals(AbemaAccountFailure.TEMPORARY, failed(lost.run()).failure)
        assertEquals(1, lost.sends); assertEquals(1, lost.closes)
        for (status in listOf(429, 503)) {
            val busy = Fixture().apply { answer(status) }
            val result = failed(busy.run())
            assertEquals(AbemaOneTimeSignInFailure.Account(CoreFailure.TEMPORARY), result.oneTime)
            assertEquals(1, busy.sends)
        }
        val other = Fixture().apply { answer(400, "{\"code\":\"FIXTURE\"}") }
        assertEquals(AbemaOneTimeSignInFailure.Account(CoreFailure.REFUSED), failed(other.run()).oneTime)
    }

    @Test fun nothingIsSentWithoutAFreshGuestOrWithMalformedFields() = runBlocking {
        val noGuest = Fixture().apply { guest = null }
        assertEquals(AbemaAccountFailure.TEMPORARY, failed(noGuest.run()).failure)
        assertEquals(0, noGuest.sends); assertEquals(1, noGuest.closes)
        val stale = Fixture().apply { now = 40_000 }
        assertEquals(AbemaAccountFailure.TEMPORARY, failed(stale.run()).failure)
        assertEquals(0, stale.sends)
        for ((id, password) in listOf("intended-account" to "abc12", "intended-account" to "abc\"123", "bad id" to "abc123")) {
            val malformed = Fixture()
            assertEquals(AbemaAccountFailure.REFUSED, failed(malformed.run(id, password)).failure)
            assertEquals(0, malformed.sends); assertEquals(0, malformed.prepares)
        }
    }

    @Test fun anUnconfirmedCleanupKeepsNothing() = runBlocking {
        val f = Fixture().apply { closeFails = true }
        assertEquals(AbemaAccountFailure.CLEANUP_FAILED, failed(f.run()).failure)
    }
}
