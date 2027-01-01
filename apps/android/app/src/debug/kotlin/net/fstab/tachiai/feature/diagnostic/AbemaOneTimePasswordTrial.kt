package net.fstab.tachiai.feature.diagnostic

import net.fstab.tachiai.core.AbemaDeviceGrantCheck
import net.fstab.tachiai.core.AbemaDeviceLinkCookie
import net.fstab.tachiai.core.AbemaDeviceLinkRenewal
import net.fstab.tachiai.core.AbemaDeviceSessionAnswer
import net.fstab.tachiai.core.AbemaOneTimeSignInAnswer
import net.fstab.tachiai.core.AbemaOneTimeSignInStep
import net.fstab.tachiai.core.abemaDeviceGrantCheck
import net.fstab.tachiai.core.abemaDeviceLinkRenewal
import net.fstab.tachiai.core.abemaDeviceLinkRenewalBody
import net.fstab.tachiai.core.abemaDeviceLinkSameDevice
import net.fstab.tachiai.core.abemaOneTimeSignInAnswer
import net.fstab.tachiai.core.abemaSessionAnswerCookies
import net.fstab.tachiai.core.revealAbemaDeviceSessionCookie
import net.fstab.tachiai.core.revealAbemaOneTimePasswordLoginBody
import net.fstab.tachiai.provider.abema.account.*

internal enum class AbemaOneTimePasswordEnd { ANSWERED, FIELDS_REFUSED, UNANSWERED, STOPPED, OWNER_CHANGED, FAILED }

// Closed values only: no ID, password, bearer, refresh token, cookie value
// or provider text beyond cookie names and attributes.
internal class AbemaOneTimePasswordReport(val end: AbemaOneTimePasswordEnd, val cleanupConfirmed: Boolean,
    val answered: AbemaOneTimePasswordAnswered? = null)

// What the one sign-in request got back. sameDevice and grantCheck are for a
// 200 whose body is an object; renewal is null when it was not tried.
internal class AbemaOneTimePasswordAnswered(val status: Int, val answer: AbemaOneTimeSignInAnswer,
    val cookies: List<AbemaDeviceLinkCookie>, val sessionCookie: Boolean, val sameDevice: Boolean,
    val grantCheck: AbemaDeviceGrantCheck?, val renewal: AbemaOneTimePasswordRenewalReport?)

// The one renewal tried with the answer's session cookie. status is null
// when it was not sent or got no answer.
internal class AbemaOneTimePasswordRenewalReport(val status: Int?, val answer: AbemaDeviceLinkRenewal?,
    val cookies: List<AbemaDeviceLinkCookie>)

// The developer trial of ABEMA's sign-in with an ID and one-time password
// (#2040). With a fresh guest from the isolated runtime it sends the sign-in
// once, never again by itself. An answer whose bearer names the account makes
// one bearer renewal with the session cookie it set, as a TV's device session
// renews; everything is dropped with this object. It has no store: nothing
// can be saved or replace a saved account.
internal class AbemaOneTimePasswordTrial(private val guestId: String, private val guestBearer: String,
    private val ownerCurrent: () -> Boolean,
    private val wallMs: () -> Long,
    createTransport: (gate: () -> Boolean) -> AbemaAccountTransport) {
    @Volatile private var stopped = false
    private val transport = createTransport { !stopped }

    // Never waits, so the activity may call it; run() confirms the cleanup.
    fun stop() { stopped = true }
    // Cancels a request in flight; off the main thread, like run().
    fun cancelRequest() = transport.cancelActiveRequest()

    // The ID and password go only into the request body.
    fun run(id: String, password: String): AbemaOneTimePasswordReport {
        val (end, answered) = try { send(id, password) } catch (_: Exception) { AbemaOneTimePasswordEnd.FAILED to null }
        val closed = runCatching { transport.close() }.isSuccess
        return AbemaOneTimePasswordReport(end, closed, answered)
    }

    private fun send(id: String, password: String): Pair<AbemaOneTimePasswordEnd, AbemaOneTimePasswordAnswered?> {
        if (stopped) return AbemaOneTimePasswordEnd.STOPPED to null
        if (!ownerCurrent()) return AbemaOneTimePasswordEnd.OWNER_CHANGED to null
        val body = try { revealAbemaOneTimePasswordLoginBody(id, password) }
        catch (_: net.fstab.tachiai.core.AbemaAccountException) { return AbemaOneTimePasswordEnd.FIELDS_REFUSED to null }
        val reply = try { transport.oneTimePasswordLogin(body, guestBearer) }
        catch (_: AbemaAccountException) { return (if (stopped) AbemaOneTimePasswordEnd.STOPPED else AbemaOneTimePasswordEnd.UNANSWERED) to null }
        val now = wallMs()
        val answer = try { abemaOneTimeSignInAnswer(reply.status, reply.body, guestId, now) }
        catch (_: CharacterCodingException) { abemaOneTimeSignInAnswer(reply.status, null, guestId, now) }
        val session = revealAbemaDeviceSessionCookie(AbemaDeviceSessionAnswer.ONE_TIME_PASSWORD, reply.cookies, null)
        val signedIn = reply.body.takeIf { answer.step == AbemaOneTimeSignInStep.SIGNED_IN && answer.grant != null }
        val renewal = if (signedIn != null && session != null && answer.grant?.accepted == true) renew(signedIn, session) else null
        return AbemaOneTimePasswordEnd.ANSWERED to AbemaOneTimePasswordAnswered(reply.status, answer,
            abemaSessionAnswerCookies(AbemaDeviceSessionAnswer.ONE_TIME_PASSWORD, reply.cookies), session != null,
            signedIn != null && abemaDeviceLinkSameDevice(guestBearer, guestId, signedIn, now),
            signedIn?.let { abemaDeviceGrantCheck(it, guestId, guestBearer, now) }, renewal)
    }

    // One renewal as a TV's device session sends it: the account bearer's
    // device ID and the session cookie, no bearer. Not sent when stopped or
    // the route changed; status stays null then and when it got no answer.
    private fun renew(signedIn: String, cookie: String): AbemaOneTimePasswordRenewalReport {
        val none = AbemaOneTimePasswordRenewalReport(null, null, emptyList())
        if (stopped || !ownerCurrent()) return none
        val body = try { abemaDeviceLinkRenewalBody(signedIn, guestId, wallMs()) }
        catch (_: net.fstab.tachiai.core.AbemaAccountException) { return none }
        val reply = try { transport.accessToken(body, cookie) } catch (_: AbemaAccountException) { return none }
        return AbemaOneTimePasswordRenewalReport(reply.status, abemaDeviceLinkRenewal(reply.status, reply.body, signedIn, guestId, wallMs()),
            abemaSessionAnswerCookies(AbemaDeviceSessionAnswer.RENEWAL, reply.cookies))
    }
    override fun toString() = "AbemaOneTimePasswordTrial(redacted)"
}

// What the screen shows at the end.
internal fun abemaOneTimePasswordReportText(report: AbemaOneTimePasswordReport): String {
    fun yes(value: Boolean) = if (value) "yes" else "no"
    fun cookies(list: List<AbemaDeviceLinkCookie>) =
        list.takeIf { it.isNotEmpty() }?.joinToString("; ") { abemaCookieText(it, "reaches renewal") } ?: "none"
    val answered = report.answered
    val lines = mutableListOf("Trial ended: ${report.end.name}. HTTP status: ${answered?.status ?: "none"}." +
        (answered?.let { " Answer: ${it.answer.step.name}." } ?: ""))
    if (answered != null) {
        answered.answer.refusal?.let { lines += "Answer words: ${it.schema}, ${it.code}, ${it.reason}." }
        val grant = answered.answer.grant
        if (answered.answer.step == AbemaOneTimeSignInStep.SIGNED_IN) {
            if (grant == null) lines += "The answer was not a readable object."
            else {
                lines += "Fields: access_token ${yes(grant.accessToken)}, token_type ${yes(grant.tokenType)}, " +
                    "refresh_token ${yes(grant.refreshToken)}, user_id ${yes(grant.userId)}, expires_in ${yes(grant.expiresIn)}, others ${grant.otherFields}."
                lines += "Refresh credential: ${yes(grant.refreshToken)}. Lifetime: ${grant.lifetime.name}."
                lines += "Same account as the temporary guest: ${yes(grant.guest)}. The bearer names the account: ${yes(grant.accepted)}. " +
                    "Names a playback device: ${yes(grant.playbackDevice)}."
                lines += "The account's bearer names the trial guest's device: ${yes(answered.sameDevice)}."
                answered.grantCheck?.let { lines += "The TV sign-in's grant check: " + (it.failure?.name ?: "accepted") + "." }
            }
        }
        lines += "Cookies set by the answer: ${cookies(answered.cookies)}."
        lines += "A user_session cookie reaches the renewal: ${yes(answered.sessionCookie)}."
        val renewal = answered.renewal
        val answer = renewal?.answer
        lines += when {
            grant?.accepted != true -> "Renewal: not tried, because no bearer for the account came back."
            !answered.sessionCookie -> "Renewal: not tried, because no user_session cookie reaches it."
            renewal?.status == null -> "Renewal: not sent or no answer."
            answer == null -> "Renewal: HTTP ${renewal.status}."
            else -> "Renewal: HTTP ${renewal.status}. " +
                (answer.refusal?.let { "Answer words: ${it.schema}, ${it.code}, ${it.reason}. " } ?: "") +
                "New bearer: ${yes(answer.accessToken)}, other fields ${answer.otherFields}, same account ${yes(answer.sameAccount)}, " +
                "same device ${yes(answer.sameDevice)}, different from the first one ${yes(answer.fresh)}, lifetime ${answer.lifetime.name}."
        }
        if (renewal != null && renewal.cookies.isNotEmpty()) lines += "Cookies set by the renewal: ${cookies(renewal.cookies)}."
    }
    lines += if (report.cleanupConfirmed) "The ID, password, any grant and its cookies were discarded. Nothing was saved."
        else "The ID, password, any grant and its cookies were dropped and nothing was saved, but route cleanup could not be confirmed. Force-stop the app before another trial."
    return lines.joinToString("\n")
}
