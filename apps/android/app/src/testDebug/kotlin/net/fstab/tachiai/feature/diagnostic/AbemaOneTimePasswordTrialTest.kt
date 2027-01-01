package net.fstab.tachiai.feature.diagnostic

import java.util.Base64
import net.fstab.tachiai.provider.abema.account.*
import org.junit.Assert.*
import org.junit.Test

class AbemaOneTimePasswordTrialTest {
    private val wall = 1_700_000_000_000L
    private val session = "user_session=PRIVATE-cookie; Path=/; Expires=Wed, 01 Jan 2031 00:00:00 GMT; HttpOnly; Secure; SameSite=Strict"
    private fun bearer(user: String = "PRIVATE-account", expires: Long = wall / 1000 + 12 * 3_600, device: String = "PRIVATE-device") =
        "PRIVATE-header." + Base64.getUrlEncoder().withoutPadding()
            .encodeToString("{\"sub\":\"$user\",\"exp\":$expires,\"dev\":\"$device\"}".toByteArray()) + ".PRIVATE-signature"
    private fun signedIn(user: String = "PRIVATE-account", bearer: String = bearer(user), cookies: List<String> = listOf(session)) =
        AbemaDeviceTokenReply(200, "{\"user_id\":\"$user\",\"access_token\":\"$bearer\",\"refresh_token\":\"PRIVATE-refresh\"}", cookies)

    private inner class Fixture(val reply: Any) : AbemaAccountTransport {
        var current = true; var failClose = false; var onSignIn: () -> Unit = {}
        lateinit var gate: () -> Boolean
        val signIns = mutableListOf<Pair<String, String>>(); val renewals = mutableListOf<Pair<String, String?>>(); var closes = 0
        var renewalReply: Any = AbemaAccountException(AbemaAccountFailure.TEMPORARY)
        val guestBearer = bearer("PRIVATE-guest")
        val trial = AbemaOneTimePasswordTrial("PRIVATE-guest", guestBearer, ownerCurrent = { current }, wallMs = { wall },
            createTransport = { gate = it; this })
        override fun profile(id: String, bearer: String): AbemaAccountProfileResult = error("No profile read")
        override fun oneTimePasswordLogin(body: String, bearer: String): AbemaDeviceTokenReply {
            assertTrue(gate()); signIns += body to bearer; onSignIn()
            return reply as? AbemaDeviceTokenReply ?: throw reply as Exception
        }
        override fun accessToken(body: String, cookie: String?): AbemaDeviceTokenReply {
            assertTrue(gate()); renewals += body to cookie
            return renewalReply as? AbemaDeviceTokenReply ?: throw renewalReply as Exception
        }
        override fun cancelActiveRequest() {}
        override fun close() { closes++; if (failClose) throw AbemaAccountException(AbemaAccountFailure.CLEANUP_FAILED) }
        fun run(id: String = "PRIVATE-id", password: String = "PRIVATE123") = trial.run(id, password).also {
            assertEquals(1, closes); assertTrue(signIns.size <= 1)
            assertFalse(abemaOneTimePasswordReportText(it).contains("PRIVATE"))
        }
    }

    @Test fun signsInOnceWithTheGuestBearerAndRenewsOnceWithTheSessionCookie() {
        val f = Fixture(signedIn())
        f.renewalReply = AbemaDeviceTokenReply(200, "{\"access_token\":\"${bearer(expires = wall / 1000 + 3_600 * 20)}\"}", listOf(session))
        val report = f.run()
        assertEquals(listOf("{\"login_target_user_id\":\"PRIVATE-id\",\"one_time_password\":\"PRIVATE123\",\"device_type\":3}" to f.guestBearer), f.signIns)
        assertEquals(listOf("{\"device_id\":\"PRIVATE-device\"}" to "user_session=PRIVATE-cookie"), f.renewals)
        assertEquals(AbemaOneTimePasswordEnd.ANSWERED, report.end); assertTrue(report.cleanupConfirmed)
        val text = abemaOneTimePasswordReportText(report)
        for (line in listOf("Trial ended: ANSWERED. HTTP status: 200. Answer: SIGNED_IN.",
            "Fields: access_token yes, token_type no, refresh_token yes, user_id yes, expires_in no, others 0.",
            "Refresh credential: yes. Lifetime: UNDER_DAY.",
            "Same account as the temporary guest: no. The bearer names the account: yes. Names a playback device: yes.",
            "The account's bearer names the trial guest's device: yes.", "The TV sign-in's grant check: accepted.",
            "Cookies set by the answer: user_session HttpOnly Secure SameSite=Strict Path=/ Expires reaches renewal.",
            "A user_session cookie reaches the renewal: yes.",
            "Renewal: HTTP 200. New bearer: yes, other fields 0, same account yes, same device yes, different from the first one yes, lifetime UNDER_DAY.",
            "Cookies set by the renewal: user_session", "Nothing was saved."))
            assertTrue(line, text.contains(line))
        assertFalse(f.trial.toString().contains("PRIVATE"))
    }
    @Test fun refusalsAreReportedByTheirStatusWithoutARenewal() {
        for ((status, step) in listOf(404 to "WRONG_CREDENTIALS", 409 to "ALREADY_SIGNED_IN", 412 to "PASSWORD_USED", 503 to "UNANSWERED", 400 to "UNRECOGNIZED")) {
            val f = Fixture(AbemaDeviceTokenReply(status, "{\"code\":1,\"message\":\"PRIVATE\"}")); val text = abemaOneTimePasswordReportText(f.run())
            assertTrue(text, text.contains("HTTP status: $status. Answer: $step."))
            assertTrue(text.contains("Answer words: FLAT_CODE_MESSAGE, NOT_FOUND, ABSENT."))
            assertTrue(text.contains("Renewal: not tried, because no bearer for the account came back."))
            assertTrue(f.renewals.isEmpty())
        }
    }
    @Test fun aGuestsAnswerOrOneWithoutTheSessionCookieIsNotRenewed() {
        val guest = Fixture(signedIn("PRIVATE-guest")); val text = abemaOneTimePasswordReportText(guest.run())
        assertTrue(text.contains("Same account as the temporary guest: yes. The bearer names the account: no."))
        assertTrue(text.contains("The TV sign-in's grant check: REFUSED.")); assertTrue(guest.renewals.isEmpty())
        val elsewhere = Fixture(signedIn(bearer = bearer(device = "PRIVATE-other")))
        elsewhere.renewalReply = AbemaDeviceTokenReply(401, null)
        val other = abemaOneTimePasswordReportText(elsewhere.run())
        assertTrue(other.contains("The account's bearer names the trial guest's device: no."))
        assertTrue(other.contains("Renewal: HTTP 401. New bearer: no"))
        val pathless = Fixture(signedIn(cookies = listOf("user_session=PRIVATE-cookie; HttpOnly")))
        val cookieless = abemaOneTimePasswordReportText(pathless.run())
        assertTrue(cookieless.contains("Cookies set by the answer: user_session HttpOnly."))
        assertTrue(cookieless.contains("Renewal: not tried, because no user_session cookie reaches it.")); assertTrue(pathless.renewals.isEmpty())
    }
    @Test fun nothingIsSentForRefusedFieldsAStopOrAChangedRoute() {
        val refused = Fixture(signedIn()); assertEquals(AbemaOneTimePasswordEnd.FIELDS_REFUSED, refused.run(password = "PRIVATE-1").end)
        assertTrue(refused.signIns.isEmpty())
        val changed = Fixture(signedIn()); changed.current = false
        assertEquals(AbemaOneTimePasswordEnd.OWNER_CHANGED, changed.run().end); assertTrue(changed.signIns.isEmpty())
        val stopped = Fixture(signedIn()); stopped.trial.stop()
        assertEquals(AbemaOneTimePasswordEnd.STOPPED, stopped.run().end); assertTrue(stopped.signIns.isEmpty())
        val late = Fixture(signedIn()); late.onSignIn = { late.current = false }
        assertEquals(AbemaOneTimePasswordEnd.ANSWERED, late.run().end); assertTrue(late.renewals.isEmpty())
    }
    @Test fun aRequestWithoutAnAnswerIsNeverRepeated() {
        val f = Fixture(AbemaAccountException(AbemaAccountFailure.TEMPORARY)); val report = f.run()
        assertEquals(AbemaOneTimePasswordEnd.UNANSWERED, report.end); assertEquals(1, f.signIns.size)
        assertTrue(abemaOneTimePasswordReportText(report).startsWith("Trial ended: UNANSWERED. HTTP status: none."))
        val cleanup = Fixture(AbemaAccountException(AbemaAccountFailure.CLEANUP_FAILED)); cleanup.failClose = true
        val failed = cleanup.run(); assertFalse(failed.cleanupConfirmed)
        assertTrue(abemaOneTimePasswordReportText(failed).contains("could not be confirmed"))
    }
}
