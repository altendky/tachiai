package net.fstab.tachiai.feature.diagnostic

import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.common.BitMatrix
import com.google.zxing.qrcode.QRCodeWriter
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel
import net.fstab.tachiai.core.AbemaDeviceLinkAnswer
import net.fstab.tachiai.core.AbemaDeviceLinkCookie
import net.fstab.tachiai.core.AbemaDeviceLinkRenewal
import net.fstab.tachiai.core.AbemaDeviceLinkNext
import net.fstab.tachiai.core.AbemaDeviceLinkStep
import net.fstab.tachiai.core.AbemaGuestField
import net.fstab.tachiai.core.abemaDeviceLinkAnswer
import net.fstab.tachiai.core.revealAbemaDeviceLinkCookieHeader
import net.fstab.tachiai.core.abemaDeviceLinkCookies
import net.fstab.tachiai.core.abemaDeviceLinkNext
import net.fstab.tachiai.core.abemaDeviceLinkRenewal
import net.fstab.tachiai.core.abemaDeviceLinkRenewalBody
import net.fstab.tachiai.core.abemaDeviceLinkSameDevice
import net.fstab.tachiai.core.revealAbemaDeviceLinkValue
import net.fstab.tachiai.core.twitchActivationQr
import net.fstab.tachiai.provider.abema.AbemaDeviceLink
import net.fstab.tachiai.provider.abema.account.*

internal enum class AbemaDeviceLinkEnd { APPROVED, REFUSED, EXPIRED, UNANSWERED, UNRECOGNIZED, STOPPED, OWNER_CHANGED, FAILED }

// Closed values only: no code, token, account ID, cookie value or provider
// text beyond cookie names and attributes.
internal class AbemaDeviceLinkReport(val end: AbemaDeviceLinkEnd, val requests: Int, val status: Int?,
    val answer: AbemaDeviceLinkAnswer?, val email: AbemaAccountEmailResult?, val cleanupConfirmed: Boolean,
    val renewal: AbemaDeviceLinkRenewalReport? = null)

// The approved answer's cookies and the one renewal tried with them (#1989).
// status is null when the renewal was not sent or got no answer.
internal class AbemaDeviceLinkRenewalReport(val cookies: List<AbemaDeviceLinkCookie>, val sameDevice: Boolean,
    val cookieSent: Boolean, val status: Int?, val answer: AbemaDeviceLinkRenewal?, val renewalCookies: List<AbemaDeviceLinkCookie>)

// The developer trial of ABEMA's device sign-in (#196). After the isolated
// runtime ended with one challenge, this asks for its token until the user
// approved, refused, let it expire or stopped, at the shared core's pace. An
// approved grant makes one email-registration read and one bearer renewal with
// the cookies its answer set (#1989), and is dropped with this object. It has
// no store: nothing can be saved or replace a saved account.
internal class AbemaDeviceLinkTrial(private val link: AbemaDeviceLink,
    private val ownerCurrent: () -> Boolean,
    private val foreground: () -> Boolean,
    private val elapsedMs: () -> Long,
    private val wallMs: () -> Long,
    private val asked: (Int) -> Unit = {},
    private val sleep: ((Long) -> Unit)? = null,
    createTransport: (gate: () -> Boolean) -> AbemaAccountTransport) {
    private val lock = Object()
    @Volatile private var stopped = false
    private val transport = createTransport { !stopped }

    // Never waits, so the activity may call it; run() confirms the cleanup.
    fun stop() {
        synchronized(lock) { stopped = true; lock.notifyAll() }
    }
    // Cancels a request in flight; off the main thread, like run().
    fun cancelRequest() = transport.cancelActiveRequest()

    private fun pause(ms: Long) {
        sleep?.let { return it(ms) }
        val until = System.nanoTime() + ms * 1_000_000
        synchronized(lock) {
            while (!stopped) {
                val left = (until - System.nanoTime()) / 1_000_000
                if (left <= 0) return
                lock.wait(left)
            }
        }
    }

    fun run(): AbemaDeviceLinkReport {
        var requests = 0
        var status: Int? = null
        var answer: AbemaDeviceLinkAnswer? = null
        var email: AbemaAccountEmailResult? = null
        var renewal: AbemaDeviceLinkRenewalReport? = null
        val end = try { poll({ requests = it; asked(it) }, { renewal = it }) { replied, read, checked -> status = replied; answer = read; email = checked } }
        catch (_: Exception) { AbemaDeviceLinkEnd.FAILED }
        val closed = runCatching { transport.close() }.isSuccess
        return AbemaDeviceLinkReport(end, requests, status, answer, email, closed, renewal)
    }

    private fun poll(asked: (Int) -> Unit, renewed: (AbemaDeviceLinkRenewalReport) -> Unit,
        answered: (Int, AbemaDeviceLinkAnswer, AbemaAccountEmailResult?) -> Unit): AbemaDeviceLinkEnd {
        var requests = 0
        var unanswered = 0
        fun next() = abemaDeviceLinkNext(link.requestedElapsedMs, link.challenge.expiresIn, elapsedMs(), unanswered)
        while (true) {
            when (val step = next()) {
                AbemaDeviceLinkNext.Expired -> return AbemaDeviceLinkEnd.EXPIRED
                AbemaDeviceLinkNext.Unanswered -> return AbemaDeviceLinkEnd.UNANSWERED
                is AbemaDeviceLinkNext.Wait -> pause(step.ms)
            }
            // Nothing is requested while another app (the approving browser)
            // is in front; a request already sent may finish.
            while (!stopped && !foreground() && next() is AbemaDeviceLinkNext.Wait) pause(FOREGROUND_MS)
            if (stopped) return AbemaDeviceLinkEnd.STOPPED
            if (next() !is AbemaDeviceLinkNext.Wait) continue
            if (!ownerCurrent()) return AbemaDeviceLinkEnd.OWNER_CHANGED
            asked(++requests)
            val reply = try { transport.deviceToken(link.tokenBody, link.guest.bearer) }
            catch (error: AbemaAccountException) {
                if (stopped) return AbemaDeviceLinkEnd.STOPPED
                if (error.category == AbemaAccountFailure.CLEANUP_FAILED) return AbemaDeviceLinkEnd.UNANSWERED
                unanswered++; continue
            }
            val now = wallMs()
            val answer = try { abemaDeviceLinkAnswer(reply.status, reply.body, link.guest.userId, now) }
            catch (_: CharacterCodingException) { abemaDeviceLinkAnswer(reply.status, null, link.guest.userId, now) }
            answered(reply.status, answer, null)
            when (answer.step) {
                AbemaDeviceLinkStep.PENDING -> unanswered = 0
                AbemaDeviceLinkStep.UNANSWERED -> unanswered++
                AbemaDeviceLinkStep.REFUSED -> return AbemaDeviceLinkEnd.REFUSED
                AbemaDeviceLinkStep.EXPIRED -> return AbemaDeviceLinkEnd.EXPIRED
                AbemaDeviceLinkStep.UNRECOGNIZED -> return AbemaDeviceLinkEnd.UNRECOGNIZED
                AbemaDeviceLinkStep.APPROVED -> {
                    if (answer.grant?.accepted == true) {
                        val approved = checkNotNull(reply.body)
                        answered(reply.status, answer, email(approved, now))
                        renewed(renew(approved, reply.cookies))
                    }
                    return AbemaDeviceLinkEnd.APPROVED
                }
            }
        }
    }

    // The account check's read (the saved account's, too): whether an email
    // is registered. Null when stopped, the route changed or it got no answer.
    private fun email(body: String, now: Long): AbemaAccountEmailResult? {
        if (stopped || !ownerCurrent()) return null
        fun value(field: AbemaGuestField) = revealAbemaDeviceLinkValue(body, link.guest.userId, now, field)
        return try { transport.emailRegistration(value(AbemaGuestField.USER_ID), value(AbemaGuestField.ACCESS_TOKEN)) }
        catch (_: AbemaAccountException) { null }
    }
    // One renewal as ABEMA's web client sends it: the bearer's device ID and
    // the approved answer's cookies, no bearer. Not sent when stopped or the
    // route changed; status stays null then and when it got no answer.
    private fun renew(approved: String, setCookie: List<String>): AbemaDeviceLinkRenewalReport {
        val now = wallMs()
        val cookies = abemaDeviceLinkCookies(setCookie)
        val sameDevice = abemaDeviceLinkSameDevice(link.guest.bearer, link.guest.userId, approved, now)
        val header = revealAbemaDeviceLinkCookieHeader(setCookie)
        fun report(status: Int? = null, answer: AbemaDeviceLinkRenewal? = null, renewalCookies: List<String> = emptyList()) =
            AbemaDeviceLinkRenewalReport(cookies, sameDevice, header != null, status, answer, abemaDeviceLinkCookies(renewalCookies))
        if (stopped || !ownerCurrent()) return report()
        val body = try { abemaDeviceLinkRenewalBody(approved, link.guest.userId, now) }
        catch (_: net.fstab.tachiai.core.AbemaAccountException) { return report() }
        val reply = try { transport.accessToken(body, header) } catch (_: AbemaAccountException) { return report() }
        return report(reply.status, abemaDeviceLinkRenewal(reply.status, reply.body, approved, link.guest.userId, wallMs()), reply.cookies)
    }
    override fun toString() = "AbemaDeviceLinkTrial(redacted)"
    private companion object { const val FOREGROUND_MS = 500L }
}

// What the screen shows at the end.
internal fun abemaDeviceLinkReportText(report: AbemaDeviceLinkReport): String {
    fun yes(value: Boolean) = if (value) "yes" else "no"
    val lines = mutableListOf("Trial ended: ${report.end.name}. Token requests: ${report.requests}. Last HTTP status: ${report.status ?: "none"}.")
    report.answer?.refusal?.let { lines += "Answer words: ${it.schema}, ${it.code}, ${it.reason}." }
    if (report.end == AbemaDeviceLinkEnd.APPROVED) {
        val grant = report.answer?.grant
        if (grant == null) lines += "The approved answer was not a readable object."
        else {
            lines += "Fields: access_token ${yes(grant.accessToken)}, token_type ${yes(grant.tokenType)}, " +
                "refresh_token ${yes(grant.refreshToken)}, user_id ${yes(grant.userId)}, expires_in ${yes(grant.expiresIn)}, others ${grant.otherFields}."
            lines += "Refresh credential: ${yes(grant.refreshToken)}. Lifetime: ${grant.lifetime.name}."
            lines += "Same account as the temporary guest: ${yes(grant.guest)}. Names a playback device: ${yes(grant.playbackDevice)}."
            lines += "Account check (email registration): " + when {
                !grant.accepted -> "not asked, because the email sign-in would not accept this grant"
                report.email == null -> "no answer"
                else -> report.email.name
            } + "."
            lines += "Same kind of signed-in account as the email sign-in: " + when (report.email) {
                AbemaAccountEmailResult.REGISTERED -> "yes"
                AbemaAccountEmailResult.UNREGISTERED -> "no"
                else -> if (grant.accepted) "unknown" else "no"
            } + "."
        }
    }
    report.renewal?.let { renewal ->
        fun cookie(it: AbemaDeviceLinkCookie) = abemaCookieText(it, "sent with renewal")
        lines += "Cookies set by the approved answer: " +
            (renewal.cookies.takeIf { it.isNotEmpty() }?.joinToString("; ") { cookie(it) } ?: "none") + "."
        lines += "The account's bearer names the trial guest's device: ${yes(renewal.sameDevice)}."
        val answer = renewal.answer
        lines += when {
            renewal.status == null -> "Renewal: not sent or no answer."
            answer == null -> "Renewal: HTTP ${renewal.status}."
            else -> "Renewal (cookie sent: ${yes(renewal.cookieSent)}): HTTP ${renewal.status}. " +
                (answer.refusal?.let { "Answer words: ${it.schema}, ${it.code}, ${it.reason}. " } ?: "") +
                "New bearer: ${yes(answer.accessToken)}, other fields ${answer.otherFields}, same account ${yes(answer.sameAccount)}, " +
                "same device ${yes(answer.sameDevice)}, different from the approved one ${yes(answer.fresh)}, lifetime ${answer.lifetime.name}."
        }
        if (renewal.renewalCookies.isNotEmpty())
            lines += "Cookies set by the renewal: " + renewal.renewalCookies.joinToString("; ") { cookie(it) } + "."
    }
    lines += if (report.cleanupConfirmed) "The code, any grant and its cookies were discarded. Nothing was saved."
        else "The code, any grant and its cookies were dropped and nothing was saved, but route cleanup could not be confirmed. Force-stop the app before another trial."
    return lines.joinToString("\n")
}

// A cookie's name and attributes, never its value; renewal names its
// renewal flag. Also the one-time password trial's (#2040).
internal fun abemaCookieText(it: AbemaDeviceLinkCookie, renewal: String) = listOfNotNull(it.name ?: "(unreadable name)",
    if (it.httpOnly) "HttpOnly" else null, if (it.secure) "Secure" else null,
    it.sameSite?.let { value -> "SameSite=$value" }, it.domain?.let { value -> "Domain=$value" },
    it.path?.let { value -> "Path=$value" }, it.maxAge?.let { value -> "Max-Age ${value.name}" },
    if (it.expires) "Expires" else null, if (it.renewal) renewal else null).joinToString(" ")

// The complete verification link as local QR modules, with the product QR
// code's quiet zone and error correction.
internal fun abemaDeviceLinkQr(uri: String): BitMatrix {
    val encoding = twitchActivationQr()
    return QRCodeWriter().encode(uri, BarcodeFormat.QR_CODE, 0, 0, mapOf(EncodeHintType.MARGIN to encoding.margin.toInt(),
        EncodeHintType.ERROR_CORRECTION to ErrorCorrectionLevel.valueOf(encoding.errorCorrection.name)))
}
