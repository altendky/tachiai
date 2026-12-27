package net.fstab.tachiai.provider.abema.account

import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicReference
import net.fstab.tachiai.core.AbemaAccountCheck
import net.fstab.tachiai.core.AbemaDeviceRenewal
import net.fstab.tachiai.core.AbemaDeviceSessionAnswer
import net.fstab.tachiai.core.AbemaRenewalCandidateStep
import net.fstab.tachiai.core.abemaDeviceRenewalAnswer
import net.fstab.tachiai.core.abemaDeviceRenewalSession
import net.fstab.tachiai.core.abemaDeviceRenewalUndone
import net.fstab.tachiai.core.abemaRenewalCandidateVerdict
import net.fstab.tachiai.core.revealAbemaDeviceRenewalBearer
import net.fstab.tachiai.core.revealAbemaDeviceRenewalBody
import net.fstab.tachiai.core.revealAbemaDeviceSessionCookie
import net.fstab.tachiai.platform.network.ProviderStartupCleanupAdmission
import net.fstab.tachiai.platform.network.ProviderTransportEvidence
import net.fstab.tachiai.provider.abema.AbemaCatalogRouteOwner
import net.fstab.tachiai.provider.abema.account.AbemaRenewalDiagnostic.Phase
import net.fstab.tachiai.provider.abema.account.AbemaRenewalDiagnostic.Progress
import net.fstab.tachiai.provider.abema.account.AbemaRenewalDiagnostic.Reason

// Renews a saved grant that keeps a TV sign-in's device session (#1989): one
// POST of the device ID with the session cookie, in this process, with no
// browser and no email inbox. It keeps the browser renewal's owner, scope,
// clock, deadline and cancellation gates and its cleanup receipt.
//
// ABEMA may replace the session cookie with each renewal, so a renewed bearer
// and the newest cookie are saved as soon as ABEMA answers, before the
// account checks. Those checks then run on the saved record; only ABEMA
// refusing the renewed bearer for the account undoes the write (the shared
// core's abema_device_renewal_undone). The device ID and cookie are revealed
// from the record for the one request as local strings; no diagnostic,
// log or toString carries them, the answer's cookies or the bearer.
internal class AbemaDeviceRenewalOperation(
    private val binding: AbemaAccountConnectionBinding,
    private val owner: AbemaCatalogRouteOwner,
    private val expected: AbemaAccountSnapshot,
    private val deadline: Long,
    private val worker: Executor,
    private val cancellation: Executor,
    private val post: (() -> Unit) -> Unit,
    private val delay: (Long, () -> Unit) -> Unit,
    private val elapsedMs: () -> Long,
    private val wallMs: () -> Long,
    private val scopeCurrent: () -> Boolean,
    private val beforeRenewal: (String, Long, () -> Boolean) -> ProviderStartupCleanupAdmission,
    private val completed: (AbemaRenewalOperationOutcome) -> Unit,
    private val completionUnavailable: ((AbemaRenewalOperationOutcome) -> Unit)? = null,
) : AbemaRenewalOwnedOperation {
    private val diagnostics = AbemaRenewalDiagnostics()
    @Volatile private var phase = Phase.ADMISSION
    private val lock = Any()
    private val transport = AtomicReference<AbemaAccountTransport?>()
    private var lastElapsed = -1L
    private var lastWall = -1L
    private var refusedClock = false
    private var started = false
    private var ended = false
    private var revoked = false
    private var committed = false
    private var requested: AbemaAutomaticRenewalResult? = null
    private var workers = 0
    private var watching = false
    private var cleanupUncertain = false
    private var cleanupAlarm = false
    // The store's receipt for the renewal this operation saved, while it is
    // still saved; the gates then follow it instead of the expected record.
    private var written: AbemaAccountSnapshot? = null
    private val retained = mutableListOf<Any>()

    // Only scalar time/configuration checks, safe inside the store CAS.
    private fun scalarCurrent(): Boolean {
        val local = synchronized(lock) {
            val elapsed = elapsedMs()
            val wall = wallMs()
            if (elapsed < 0 || wall < 0 || elapsed < lastElapsed || wall < lastWall) refusedClock = true
            lastElapsed = maxOf(lastElapsed, elapsed); lastWall = maxOf(lastWall, wall)
            !ended && !revoked && !committed && !refusedClock && elapsed < deadline
        }
        return local && binding.routeCurrent && scopeCurrent()
    }
    private fun originalCurrent(): Boolean = scalarCurrent() && binding.sameOwner(owner) &&
        binding.store.usable(expected.revision) && abemaRenewalSnapshotMatches(expected,
            binding.store.readSnapshot(), wallMs()) && binding.store.usable(expected.revision) && scalarCurrent()
    private fun writtenCurrent(receipt: AbemaAccountSnapshot): Boolean = scalarCurrent() && binding.sameOwner(owner) &&
        abemaReplacementReceiptCurrent(binding.store, receipt) && scalarCurrent()
    private fun accountCurrent(): Boolean = synchronized(lock) { written }?.let(::writtenCurrent) ?: originalCurrent()

    override fun start() {
        synchronized(lock) { check(!started); started = true }
        diagnostics.progress(Progress.STARTED)
        val began = elapsedMs()
        if (began < 0 || deadline <= began || deadline - began > ABEMA_ACCOUNT_LIMITS.renewalMs || !scalarCurrent()) {
            requestEnd(AbemaAutomaticRenewalResult.TEMPORARY_FAILURE,
                if (began < 0 || synchronized(lock) { refusedClock }) Reason.CLOCK_REFUSED
                else if (deadline <= began) Reason.DEADLINE else Reason.REFUSED); return
        }
        delay(deadline - began) { requestEnd(AbemaAutomaticRenewalResult.TEMPORARY_FAILURE, Reason.DEADLINE, Phase.LIFETIME) }
        execute {
            if (!originalCurrent()) {
                requestEnd(if (elapsedMs() >= deadline) AbemaAutomaticRenewalResult.TEMPORARY_FAILURE
                    else AbemaAutomaticRenewalResult.CANCELLED, Reason.OWNER_CHANGED)
                return@execute
            }
            phase = Phase.STARTUP_CLEANUP
            val admission = beforeRenewal(owner.instance.id, deadline, ::originalCurrent)
            if (admission != ProviderStartupCleanupAdmission.READY || !originalCurrent()) {
                requestEnd(if (elapsedMs() >= deadline) AbemaAutomaticRenewalResult.TEMPORARY_FAILURE
                    else AbemaAutomaticRenewalResult.CANCELLED, Reason.REFUSED, startup = admission)
                return@execute
            }
            diagnostics.progress(Progress.STARTUP_READY)
            renew()
        }
        watch()
    }

    private fun watch() {
        if (synchronized(lock) { ended || committed || requested != null }) return
        if (!scalarCurrent()) {
            val clockRefused = synchronized(lock) { refusedClock }
            val expired = clockRefused || elapsedMs() >= deadline
            requestEnd(if (expired)
                AbemaAutomaticRenewalResult.TEMPORARY_FAILURE else AbemaAutomaticRenewalResult.CANCELLED,
                if (clockRefused) Reason.CLOCK_REFUSED else if (expired) Reason.DEADLINE else Reason.OWNER_CHANGED,
                if (expired) Phase.LIFETIME else Phase.OPERATION)
            return
        }
        val check = synchronized(lock) { if (watching) false else { watching = true; true } }
        if (check) execute {
            try { if (!accountCurrent()) requestEnd(AbemaAutomaticRenewalResult.CANCELLED, Reason.OWNER_CHANGED, Phase.OPERATION) }
            finally { synchronized(lock) { watching = false } }
        }
        delay(1000, ::watch)
    }

    // One owned transport per request. A reply is used only while [gate]
    // still holds after it, as in the browser renewal's checks.
    private fun <T> request(gate: () -> Boolean, action: (AbemaAccountTransport) -> T): T {
        if (!gate()) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
        val owned = binding.transport(owner, gate)
        check(transport.compareAndSet(null, owned))
        try {
            val value = action(owned)
            if (!gate()) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
            return value
        } catch (failure: AbemaAccountException) {
            diagnostics.refuse(phase, Reason.ACCOUNT_FAILURE, account = failure.category, transport = failure.transportFailure)
            throw failure
        } catch (failure: Throwable) {
            diagnostics.refuse(phase, Reason.EXCEPTION)
            throw failure
        } finally {
            try { owned.close() }
            catch (_: Throwable) {
                diagnostics.cleanup(false)
                diagnostics.refuse(Phase.CLEANUP, Reason.CLEANUP_REFUSED)
                synchronized(lock) { cleanupUncertain = true; retained.add(owned) }
                throw AbemaAccountException(AbemaAccountFailure.CLEANUP_FAILED)
            }
            finally { transport.compareAndSet(owned, null) }
        }
    }

    private fun renew() {
        phase = Phase.DEVICE_RENEWAL
        val record = checkNotNull(expected.record)
        val userId = record.grant.userId
        // Local to this request; never logged or kept beyond the write below.
        val deviceId = record.revealDeviceId()
        val cookie = record.revealDeviceCookie()
        if (!record.deviceSession || deviceId == null || cookie == null) {
            requestEnd(AbemaAutomaticRenewalResult.TEMPORARY_FAILURE, Reason.REFUSED); return
        }
        val body = coreAccount { revealAbemaDeviceRenewalBody(deviceId) }
        val reply = request(::originalCurrent) { it.accessToken(body, cookie) }
        val answeredWall = wallMs()
        val answer = abemaDeviceRenewalAnswer(reply.status, reply.body, userId, deviceId, answeredWall)
        // The newest session cookie after this answer: the saved one unless it set another.
        val newest = if (answer != AbemaDeviceRenewal.RENEWED) null
            else revealAbemaDeviceSessionCookie(AbemaDeviceSessionAnswer.RENEWAL, reply.cookies, cookie)
        val renewal = abemaDeviceRenewalSession(answer, newest != null)
        verdict(AbemaRenewalCandidateStep.DeviceAnswer(renewal))?.let {
            requestEnd(it, when {
                renewal == AbemaDeviceRenewal.SIGNED_OUT && answer == AbemaDeviceRenewal.RENEWED -> Reason.DEVICE_SESSION_DELETED
                renewal == AbemaDeviceRenewal.SIGNED_OUT -> Reason.DEVICE_SIGNED_OUT
                renewal == AbemaDeviceRenewal.TEMPORARY -> Reason.DEVICE_TEMPORARY
                else -> Reason.DEVICE_REFUSED
            })
            return
        }
        diagnostics.progress(Progress.DEVICE_RENEWED)
        val grant = decodedAbemaGrant(coreAccount {
            revealAbemaDeviceRenewalBearer(checkNotNull(reply.body), userId, deviceId, answeredWall)
        }, userId, answeredWall)
        phase = Phase.ADOPTION
        val sameUser = grant.userId == userId
        val eligible = originalCurrent() && wallMs() < grant.expiresAtMs
        val extends = sameUser && eligible && abemaRenewalCandidateExtends(expected, grant, wallMs())
        verdict(AbemaRenewalCandidateStep.Adoption(sameUser, eligible, extends))?.let {
            requestEnd(it, if (!sameUser) Reason.ACCOUNT_DIFFERENT else if (!eligible) Reason.REFUSED
                else Reason.CANDIDATE_NOT_EXTENDING)
            return
        }
        // Saved at once, with the gates of any other adoption: a cancellation
        // before this write saves nothing.
        val receipt = binding.store.replaceDeviceSnapshot(grant, deviceId, checkNotNull(newest), wallMs(), expected.revision,
            canCommit = ::scalarCurrent)
        val saved = receipt.record
        if (saved == null || !saved.deviceSession || saved.grant.userId != grant.userId || saved.grant.bearer != grant.bearer ||
            saved.grant.expiresAtMs != grant.expiresAtMs || saved.generation != record.generation + 1) {
            undo(receipt)
            requestEnd(AbemaAutomaticRenewalResult.CANCELLED, Reason.ADOPTION_REFUSED); return
        }
        synchronized(lock) { written = receipt }
        diagnostics.progress(Progress.DEVICE_SAVED)
        verify(receipt, grant)
    }

    // The account checks on the saved renewal. A check that ends it undoes the
    // write only when the core says ABEMA refused the bearer for the account;
    // an inconclusive check, a failed request or a cancellation keeps it.
    private fun verify(receipt: AbemaAccountSnapshot, grant: AbemaAccountGrant) {
        fun eligible() = writtenCurrent(receipt) && wallMs() < grant.expiresAtMs
        fun refusal(check: AbemaAccountCheck) = Reason.valueOf(check.name)
        fun ends(step: AbemaRenewalCandidateStep, check: AbemaAccountCheck): Boolean {
            val result = verdict(step) ?: return false
            if (abemaDeviceRenewalUndone(step)) undo(receipt)
            requestEnd(result, refusal(check))
            return true
        }
        phase = Phase.PROFILE
        val profile = request(::eligible) { transport -> transport.profile(grant.userId, grant.bearer).check(grant.userId).also { check ->
            if (check != AbemaAccountCheck.VERIFIED) diagnostics.refuse(Phase.PROFILE, refusal(check))
        } }
        if (ends(AbemaRenewalCandidateStep.Profile(profile), profile)) return
        diagnostics.progress(Progress.PROFILE_VERIFIED)
        phase = Phase.EMAIL
        val email = request(::eligible) { transport -> transport.emailRegistration(grant.userId, grant.bearer).check().also { check ->
            if (check != AbemaAccountCheck.VERIFIED) diagnostics.refuse(Phase.EMAIL, refusal(check))
        } }
        if (ends(AbemaRenewalCandidateStep.Email(email), email)) return
        diagnostics.progress(Progress.EMAIL_VERIFIED)
        phase = Phase.ADOPTION
        val verified = eligible()
        val done = synchronized(lock) {
            if (!verified || !scalarCurrent() || wallMs() !in lastWall until grant.expiresAtMs ||
                !binding.store.usable(receipt.revision)) false
            else { committed = true; requested = AbemaAutomaticRenewalResult.SUCCESS; true }
        }
        if (!done) requestEnd(AbemaAutomaticRenewalResult.CANCELLED, Reason.OWNER_CHANGED)
        else diagnostics.progress(Progress.ADOPTED)
    }

    // Restores the record this renewal replaced, only while its write still
    // owns the slot. A failed restoration is a storage failure.
    private fun undo(receipt: AbemaAccountSnapshot) {
        synchronized(lock) { if (written === receipt) written = null }
        binding.store.rollbackPublished(receipt)
    }

    private fun execute(action: () -> Unit) {
        synchronized(lock) { if (ended) return; workers++ }
        try { worker.execute {
            try { action() }
            catch (failure: AbemaAccountException) {
                if (failure.category == AbemaAccountFailure.CLEANUP_FAILED) synchronized(lock) { cleanupUncertain = true }
                requestEnd(checkNotNull(verdict(AbemaRenewalCandidateStep.Failed(failure.category.core()))),
                    Reason.ACCOUNT_FAILURE, account = failure.category, transportEvidence = failure.transportFailure)
            } catch (_: Throwable) { requestEnd(AbemaAutomaticRenewalResult.TEMPORARY_FAILURE, Reason.EXCEPTION) }
            finally { synchronized(lock) { workers-- }; maybeFinish() }
        } } catch (_: Throwable) {
            synchronized(lock) { workers-- }
            requestEnd(AbemaAutomaticRenewalResult.TEMPORARY_FAILURE, Reason.EXCEPTION)
        }
    }

    private fun verdict(step: AbemaRenewalCandidateStep): AbemaAutomaticRenewalResult? =
        abemaRenewalCandidateVerdict(step)?.let { AbemaAutomaticRenewalResult.valueOf(it.name) }

    override fun cancel() = requestEnd(AbemaAutomaticRenewalResult.CANCELLED, Reason.CANCELLED, Phase.OPERATION)
    private fun requestEnd(result: AbemaAutomaticRenewalResult, reason: Reason = Reason.REFUSED, at: Phase = phase,
        account: AbemaAccountFailure? = null, transportEvidence: ProviderTransportEvidence? = null,
        startup: ProviderStartupCleanupAdmission? = null) {
        val begin = synchronized(lock) {
            if (ended || committed) return
            diagnostics.refuse(at, reason, account = account, transport = transportEvidence, startup = startup)
            revoked = true
            if (requested == null) requested = result
            val first = !cleanupAlarm; cleanupAlarm = true; first
        }
        transport.get()?.let { owned ->
            try { cancellation.execute { runCatching(owned::cancelActiveRequest) } }
            catch (_: Throwable) { synchronized(lock) { cleanupUncertain = true } }
        }
        if (begin) {
            val expireCleanup = {
                synchronized(lock) { if (!ended && (workers != 0 || transport.get() != null)) cleanupUncertain = true }
                maybeFinish(force = true)
            }
            try { delay(7000, expireCleanup) } catch (_: Throwable) { expireCleanup() }
        }
        maybeFinish()
    }
    private fun maybeFinish(force: Boolean = false) {
        var kept = false
        val outcome = synchronized(lock) {
            val result = requested ?: return
            if (ended || !force && (workers != 0 || transport.get() != null)) return
            ended = true
            kept = written != null && (result != AbemaAutomaticRenewalResult.SUCCESS || cleanupUncertain)
            diagnostics.cleanup(!cleanupUncertain)
            if (cleanupUncertain) diagnostics.refuse(Phase.CLEANUP, Reason.CLEANUP_REFUSED)
            AbemaRenewalOperationOutcome(if (cleanupUncertain) AbemaAutomaticRenewalResult.TEMPORARY_FAILURE else result,
                !cleanupUncertain, diagnostics.freeze())
        }
        // A renewal saved but not verified stays saved; its renewal schedule
        // follows the new grant as after a success.
        val deliver = {
            if (kept) runCatching(binding::accepted)
            completed(outcome)
        }
        try { post(deliver) }
        catch (error: Throwable) {
            if (kept) runCatching(binding::accepted)
            val delivered = completionUnavailable?.let { fallback -> runCatching { fallback(outcome) }.isSuccess } ?: false
            if (!delivered) throw error
        }
    }
    override fun toString() = "AbemaDeviceRenewalOperation(redacted)"
}
