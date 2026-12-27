package net.fstab.tachiai.feature.diagnostic

import com.google.zxing.BinaryBitmap
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import java.util.Base64
import net.fstab.tachiai.provider.abema.AbemaDeviceChallenge
import net.fstab.tachiai.provider.abema.AbemaDeviceLink
import net.fstab.tachiai.provider.abema.AbemaGuestIdentity
import net.fstab.tachiai.provider.abema.account.*
import org.junit.Assert.*
import org.junit.Test

class AbemaDeviceLinkTrialTest {
    private val wall = 1_700_000_000_000L
    private val pending = AbemaDeviceTokenReply(400, "{\"code\":16,\"message\":\"PRIVATE_MESSAGE\"}")
    private val uri = "https://abema.tv/account/transfer?code=PRIVATE-USER"
    private fun bearer(user: String = "PRIVATE-account", expires: Long = wall / 1000 + 90 * 86_400) = "PRIVATE-header." +
        Base64.getUrlEncoder().withoutPadding().encodeToString("{\"sub\":\"$user\",\"exp\":$expires,\"dev\":\"PRIVATE-device\"}".toByteArray()) + ".PRIVATE-signature"
    private fun granted(user: String = "PRIVATE-account", bearer: String = bearer(user)) = AbemaDeviceTokenReply(200,
        "{\"access_token\":\"$bearer\",\"token_type\":\"Bearer\",\"refresh_token\":\"PRIVATE-refresh\",\"user_id\":\"$user\"}")

    private inner class Fixture(vararg answers: Any) : AbemaAccountTransport {
        val answers = answers.toMutableList()
        var now = 2_000L; var foreground = true; var current = true
        var email = AbemaAccountEmailResult.REGISTERED
        var onToken: () -> Unit = {}; var onSleep: () -> Unit = {}; var failClose = false
        lateinit var gate: () -> Boolean
        val tokens = mutableListOf<Long>(); val emails = mutableListOf<Pair<String, String>>(); var closes = 0; var cancels = 0
        var renewalReply: Any = AbemaAccountException(AbemaAccountFailure.TEMPORARY)
        val renewals = mutableListOf<Pair<String, String?>>()
        val guestBearer = bearer("PRIVATE-guest")
        val trial = AbemaDeviceLinkTrial(AbemaDeviceLink(AbemaGuestIdentity("PRIVATE-guest", guestBearer),
            AbemaDeviceChallenge("PRIVATE-device-code", uri, "PRIVATE-USER", 300), "PRIVATE-token-body", 1_000),
            ownerCurrent = { current }, foreground = { foreground }, elapsedMs = { now }, wallMs = { wall },
            sleep = { now += it; onSleep() }, createTransport = { gate = it; this })
        override fun profile(id: String, bearer: String): AbemaAccountProfileResult = error("No profile read")
        override fun subscriptionProfile(id: String, bearer: String): AbemaSubscriptionProfileResult = error("No profile read")
        override fun deviceToken(body: String, bearer: String): AbemaDeviceTokenReply {
            assertEquals("PRIVATE-token-body", body); assertEquals(guestBearer, bearer); assertTrue(gate())
            tokens += now; onToken()
            return when (val next = if (answers.size > 1) answers.removeAt(0) else answers.single()) {
                is AbemaDeviceTokenReply -> next
                else -> throw next as Exception
            }
        }
        override fun emailRegistration(id: String, bearer: String): AbemaAccountEmailResult { emails += id to bearer; return email }
        override fun accessToken(body: String, cookie: String?): AbemaDeviceTokenReply {
            assertTrue(gate()); renewals += body to cookie
            return renewalReply as? AbemaDeviceTokenReply ?: throw renewalReply as Exception
        }
        override fun cancelActiveRequest() { cancels++ }
        override fun close() { closes++; if (failClose) throw AbemaAccountException(AbemaAccountFailure.CLEANUP_FAILED) }
        fun run() = trial.run().also { assertEquals(1, closes); assertEquals(tokens.size, it.requests)
            assertFalse(abemaDeviceLinkReportText(it).contains("PRIVATE")) }
    }
    private val temporary get() = AbemaAccountException(AbemaAccountFailure.TEMPORARY)

    @Test fun pollsEveryFiveSecondsUntilApprovedThenMakesOneAccountRead() {
        val f = Fixture(pending, pending, granted()); val report = f.run()
        assertEquals(AbemaDeviceLinkEnd.APPROVED, report.end); assertEquals(listOf(7_000L, 12_000L, 17_000L), f.tokens)
        assertEquals(listOf("PRIVATE-account" to bearer()), f.emails)
        assertEquals(AbemaAccountEmailResult.REGISTERED, report.email); assertTrue(report.cleanupConfirmed)
        val text = abemaDeviceLinkReportText(report)
        for (line in listOf("Trial ended: APPROVED. Token requests: 3. Last HTTP status: 200.", "Refresh credential: yes. Lifetime: LONGER.",
            "Account check (email registration): REGISTERED.", "Same kind of signed-in account as the email sign-in: yes.", "Nothing was saved."))
            assertTrue(line, text.contains(line))
        assertFalse(f.trial.toString().contains("PRIVATE"))
    }
    @Test fun aGrantTheEmailSignInWouldNotTakeIsNeverUsed() {
        for (reply in listOf(granted("PRIVATE-guest"), granted(bearer = bearer("PRIVATE-other")), granted(bearer = bearer(expires = wall / 1000)),
            AbemaDeviceTokenReply(200, "{}"), AbemaDeviceTokenReply(200, "[]"))) {
            val f = Fixture(reply); val report = f.run()
            assertEquals(AbemaDeviceLinkEnd.APPROVED, report.end); assertTrue(f.emails.isEmpty()); assertNull(report.email)
            assertFalse(abemaDeviceLinkReportText(report).contains("email sign-in: yes"))
        }
        val shared = Fixture(granted()); shared.email = AbemaAccountEmailResult.UNREGISTERED
        assertTrue(abemaDeviceLinkReportText(shared.run()).contains("Same kind of signed-in account as the email sign-in: no."))
    }
    @Test fun refusedExpiredAndUnrecognizedAnswersEndAtOnce() {
        for ((reply, end) in listOf(
            AbemaDeviceTokenReply(403, "{\"code\":8,\"message\":\"PRIVATE\"}") to AbemaDeviceLinkEnd.REFUSED,
            AbemaDeviceTokenReply(400, "{\"code\":12,\"message\":\"PRIVATE\"}") to AbemaDeviceLinkEnd.EXPIRED,
            AbemaDeviceTokenReply(404, null) to AbemaDeviceLinkEnd.UNRECOGNIZED)) {
            val f = Fixture(reply); assertEquals(end, f.run().end); assertEquals(1, f.tokens.size); assertTrue(f.emails.isEmpty())
        }
    }
    @Test fun endsAtTheChallengesDeadlineWithoutARequestThere() {
        val f = Fixture(pending); assertEquals(AbemaDeviceLinkEnd.EXPIRED, f.run().end)
        assertEquals(297_000L, f.tokens.last()); assertEquals(301_000L, f.now)
    }
    @Test fun threeUnansweredRequestsInARowEndItAndAPendingAnswerStartsOver() {
        val f = Fixture(temporary, AbemaDeviceTokenReply(503, null), pending, temporary, temporary, temporary)
        assertEquals(AbemaDeviceLinkEnd.UNANSWERED, f.run().end); assertEquals(6, f.tokens.size)
        val cleanup = Fixture(AbemaAccountException(AbemaAccountFailure.CLEANUP_FAILED)); cleanup.failClose = true
        val report = cleanup.run(); assertEquals(1, cleanup.tokens.size); assertFalse(report.cleanupConfirmed)
        assertTrue(abemaDeviceLinkReportText(report).contains("could not be confirmed"))
    }
    @Test fun requestsNothingInTheBackgroundAndGoesOnWhenTheScreenReturns() {
        val f = Fixture(granted()); f.foreground = false
        f.onSleep = { if (f.now >= 60_000) f.foreground = true }
        assertEquals(AbemaDeviceLinkEnd.APPROVED, f.run().end); assertEquals(listOf(60_000L), f.tokens)
        val never = Fixture(granted()); never.foreground = false
        assertEquals(AbemaDeviceLinkEnd.EXPIRED, never.run().end); assertTrue(never.tokens.isEmpty())
    }
    @Test fun stopOrAChangedRouteEndsItWithoutAnotherRequest() {
        val waiting = Fixture(pending); waiting.onSleep = { waiting.trial.stop() }
        assertEquals(AbemaDeviceLinkEnd.STOPPED, waiting.run().end); assertTrue(waiting.tokens.isEmpty()); assertFalse(waiting.gate())
        val asking = Fixture(AbemaAccountException(AbemaAccountFailure.CANCELLED)); asking.onToken = { asking.trial.stop() }
        assertEquals(AbemaDeviceLinkEnd.STOPPED, asking.run().end); assertEquals(1, asking.tokens.size)
        val approved = Fixture(granted()); approved.onToken = { approved.current = false }
        assertEquals(AbemaDeviceLinkEnd.APPROVED, approved.run().end); assertTrue(approved.emails.isEmpty())
        val changed = Fixture(pending); changed.current = false
        assertEquals(AbemaDeviceLinkEnd.OWNER_CHANGED, changed.run().end); assertTrue(changed.tokens.isEmpty())
    }
    @Test fun anApprovedGrantTriesOneRenewalWithTheCookiesItsAnswerSet() {
        val cookies = listOf("abm_rt=PRIVATE-cookie; Path=/api/auth; Domain=.abema.tv; HttpOnly; Secure; SameSite=Lax",
            "abm_other=PRIVATE-other; Path=/api/auth/oauth")
        val f = Fixture(AbemaDeviceTokenReply(200, granted().body, cookies))
        f.renewalReply = AbemaDeviceTokenReply(200, "{\"access_token\":\"${bearer(expires = wall / 1000 + 12 * 3_600)}\"}")
        val text = abemaDeviceLinkReportText(f.run())
        assertEquals(listOf("{\"device_id\":\"PRIVATE-device\"}" to "abm_rt=PRIVATE-cookie"), f.renewals)
        for (line in listOf("Cookies set by the approved answer: abm_rt HttpOnly Secure SameSite=Lax Domain=.abema.tv Path=/api/auth " +
                "sent with renewal; abm_other Path=/api/auth/oauth.",
            "The account's bearer names the trial guest's device: yes.",
            "Renewal (cookie sent: yes): HTTP 200. New bearer: yes, other fields 0, same account yes, same device yes, " +
                "different from the approved one yes, lifetime UNDER_DAY.", "any grant and its cookies were discarded"))
            assertTrue(line, text.contains(line))
    }
    @Test fun aRefusedRenewalIsReportedAndNoneIsSentOnceTheRouteChanged() {
        val refused = Fixture(granted()); refused.renewalReply = AbemaDeviceTokenReply(401, null)
        val text = abemaDeviceLinkReportText(refused.run())
        assertEquals(listOf("{\"device_id\":\"PRIVATE-device\"}" to null), refused.renewals)
        for (line in listOf("Cookies set by the approved answer: none.", "Renewal (cookie sent: no): HTTP 401. New bearer: no"))
            assertTrue(line, text.contains(line))
        val unanswered = Fixture(granted())
        assertTrue(abemaDeviceLinkReportText(unanswered.run()).contains("Renewal: not sent or no answer."))
        val changed = Fixture(granted()); changed.onToken = { changed.current = false }
        assertEquals(AbemaDeviceLinkEnd.APPROVED, changed.run().end); assertTrue(changed.renewals.isEmpty())
    }
    @Test fun theQrCodeHoldsTheCompleteVerificationLink() {
        val qr = abemaDeviceLinkQr(uri); val scale = 4; val side = qr.width * scale
        val pixels = IntArray(side * side) { if (qr[it % side / scale, it / side / scale]) 0xff000000.toInt() else -1 }
        assertEquals(uri, QRCodeReader().decode(BinaryBitmap(HybridBinarizer(RGBLuminanceSource(side, side, pixels)))).text)
    }
}
