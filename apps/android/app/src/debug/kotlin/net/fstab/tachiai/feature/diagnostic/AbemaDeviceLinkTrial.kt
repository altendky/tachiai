package net.fstab.tachiai.feature.diagnostic

import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.common.BitMatrix
import com.google.zxing.qrcode.QRCodeWriter
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel
import net.fstab.tachiai.core.AbemaDeviceLinkAnswer
import net.fstab.tachiai.core.AbemaDeviceLinkNext
import net.fstab.tachiai.core.AbemaDeviceLinkStep
import net.fstab.tachiai.core.AbemaGuestField
import net.fstab.tachiai.core.abemaDeviceLinkAnswer
import net.fstab.tachiai.core.abemaDeviceLinkNext
import net.fstab.tachiai.core.revealAbemaDeviceLinkValue
import net.fstab.tachiai.core.twitchActivationQr
import net.fstab.tachiai.provider.abema.AbemaDeviceLink
import net.fstab.tachiai.provider.abema.account.*

internal enum class AbemaDeviceLinkEnd { APPROVED, REFUSED, EXPIRED, UNANSWERED, UNRECOGNIZED, STOPPED, OWNER_CHANGED, FAILED }

// Closed values only: no code, token, account ID or provider text.
internal class AbemaDeviceLinkReport(val end: AbemaDeviceLinkEnd, val requests: Int, val status: Int?,
    val answer: AbemaDeviceLinkAnswer?, val email: AbemaAccountEmailResult?, val cleanupConfirmed: Boolean)

// The developer trial of ABEMA's device sign-in (#196). After the isolated
// runtime ended with one challenge, this asks for its token until the user
// approved, refused, let it expire or stopped, at the shared core's pace. An
// approved grant makes one email-registration read and is dropped with this
// object. It has no store: nothing can be saved or replace a saved account.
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
        val end = try { poll({ requests = it; asked(it) }) { replied, read, checked -> status = replied; answer = read; email = checked } }
        catch (_: Exception) { AbemaDeviceLinkEnd.FAILED }
        val closed = runCatching { transport.close() }.isSuccess
        return AbemaDeviceLinkReport(end, requests, status, answer, email, closed)
    }

    private fun poll(asked: (Int) -> Unit, answered: (Int, AbemaDeviceLinkAnswer, AbemaAccountEmailResult?) -> Unit): AbemaDeviceLinkEnd {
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
                    if (answer.grant?.accepted == true)
                        answered(reply.status, answer, email(checkNotNull(reply.body), now))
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
    lines += if (report.cleanupConfirmed) "The code and any grant were discarded. Nothing was saved."
        else "The code and any grant were dropped and nothing was saved, but route cleanup could not be confirmed. Force-stop the app before another trial."
    return lines.joinToString("\n")
}

// The complete verification link as local QR modules, with the product QR
// code's quiet zone and error correction.
internal fun abemaDeviceLinkQr(uri: String): BitMatrix {
    val encoding = twitchActivationQr()
    return QRCodeWriter().encode(uri, BarcodeFormat.QR_CODE, 0, 0, mapOf(EncodeHintType.MARGIN to encoding.margin.toInt(),
        EncodeHintType.ERROR_CORRECTION to ErrorCorrectionLevel.valueOf(encoding.errorCorrection.name)))
}
