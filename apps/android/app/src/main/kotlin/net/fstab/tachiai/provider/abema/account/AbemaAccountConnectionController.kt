package net.fstab.tachiai.provider.abema.account

import java.util.concurrent.Executor
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.UUID
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay as coroutineDelay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.job
import kotlinx.coroutines.runBlocking
import net.fstab.tachiai.core.AbemaDeviceSignInProgress
import net.fstab.tachiai.core.AbemaOneTimeSignInFailure
import net.fstab.tachiai.core.AbemaOneTimeSignInProgress
import net.fstab.tachiai.core.abemaDeviceSignInAccountProgress
import net.fstab.tachiai.core.abemaOneTimeSignInAccountProgress
import net.fstab.tachiai.core.abemaDeviceSignInShowsActivation
import net.fstab.tachiai.provider.twitch.DeviceAuthorizationForeground
import net.fstab.tachiai.core.AbemaAccountAction
import net.fstab.tachiai.core.AbemaAccountActivity
import net.fstab.tachiai.core.AbemaAccountStart
import net.fstab.tachiai.core.AbemaApprovalProfileChoice
import net.fstab.tachiai.core.AbemaRenewalMethod
import net.fstab.tachiai.core.AbemaAccountForegroundAction
import net.fstab.tachiai.core.AbemaSignInReturn
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.core.abemaAccountActionEnd
import net.fstab.tachiai.core.abemaAccountActionStart
import net.fstab.tachiai.core.abemaAccountExpiryWaitMs
import net.fstab.tachiai.core.abemaAccountMaintenanceAllowed
import net.fstab.tachiai.core.abemaAccountForegroundAction
import net.fstab.tachiai.core.abemaRenewalFailureResult
import net.fstab.tachiai.core.abemaRenewalMethod
import net.fstab.tachiai.core.abemaSignInOffersFinish
import net.fstab.tachiai.core.abemaSignInReplacement
import net.fstab.tachiai.core.abemaSignInEndedUnsavedFields
import net.fstab.tachiai.core.abemaSignInReturn
import net.fstab.tachiai.provider.abema.AbemaCatalogRouteOwner
import net.fstab.tachiai.platform.diagnostics.*

// The account page a sign-in or an automatic renewal opens first: the shared
// core's (#1494).
internal val ABEMA_ACCOUNT_START_URL = net.fstab.tachiai.core.abemaApprovalPolicy().startUrl

// A sign-in the user started ended with nothing saved: the core's
// `event=ENDED_UNSAVED` (#1937), as the iPhone and desktop write it.
internal fun logAbemaSignInEndedUnsaved() =
    logDiagnostic(android.util.Log.DEBUG, DiagnosticTag.ABEMA_ACCOUNT, abemaSignInEndedUnsavedFields())

internal interface AbemaAccountConnectionBinding {
    val store: AbemaAccountGrantStore
    // Memory-only configuration admission, independent of foreground/cleanup.
    val routeCurrent: Boolean get() = true
    // Closed first cause of a lost route admission (#729), for diagnostics only.
    val routeRefusal: net.fstab.tachiai.platform.network.ProviderRouteRefusal? get() = null
    fun owner(): AbemaCatalogRouteOwner
    fun sameOwner(owner: AbemaCatalogRouteOwner): Boolean
    // R12: a playing feed's account lease follows its route rather than the
    // captured pool. True while the settings still configure the owner's route
    // (same choice and configuration); sameOwner where nothing follows.
    fun keepsRoute(owner: AbemaCatalogRouteOwner): Boolean = sameOwner(owner)
    fun transport(owner: AbemaCatalogRouteOwner, gate: () -> Boolean): AbemaAccountTransport
    fun accepted() {}
    fun forgotten() {}
    // A TV sign-in's challenge from the isolated runtime (#1989); null where
    // none can be prepared. canRequest may read protected settings on a
    // worker; canRemainActive is cheap and may run on the main thread.
    fun deviceLinkBootstrap(owner: AbemaCatalogRouteOwner, canRequest: () -> Boolean,
        canRemainActive: () -> Boolean): AbemaAccountBootstrap? = null
    // The approval-browser profile this instance's sign-in or renewal uses
    // (#1467), and the approval slot holding it (#1483): the shared one in
    // slot 0 unless the host has per-instance profiles.
    fun approvalProfile(interactive: Boolean): AbemaApprovalProfileChoice = ABEMA_SHARED_APPROVAL_PROFILE
    // An interactive sign-in in the instance's own profile, in `slot`, was
    // saved, so its renewals use that profile there from now on.
    fun approvalProfileMoved(slot: Int) {}
}
internal enum class AbemaAccountProgress { IDLE, READING, PREPARING, CHECKING, WAITING_APPROVAL, FORGETTING }
internal data class AbemaAccountConnectionState(val status: AbemaAccountStatus = AbemaAccountStatus.MISSING,
    val progress: AbemaAccountProgress = AbemaAccountProgress.READING, val busy: Boolean = false,
    val canContinue: Boolean = false, val device: AbemaDeviceSignInView? = null)
// A TV sign-in's display (#1989): the shared core's progress, and the QR
// code's URI and the user code while the core shows them; for an ID and
// one-time password sign-in (#2040) its own progress alone. Nothing else of
// the sign-in reaches the screen.
internal data class AbemaDeviceSignInView(val progress: AbemaDeviceSignInProgress?, val activation: AbemaDeviceActivation?,
    val oneTime: AbemaOneTimeSignInProgress? = null)

// StateFlow contains finite public categories only. Approved identity, browser
// destination and grants remain private and are never restored after death.
internal class AbemaAccountConnectionController(
    private val binding: AbemaAccountConnectionBinding,
    private val worker: Executor, private val cancellation: Executor,
    private val post: (() -> Unit) -> Unit, private val delay: (Long, () -> Unit) -> Unit,
    private val elapsedMs: () -> Long, private val wallMs: () -> Long,
    initiallyForeground: Boolean = true,
    private val diagnostics: FailureReporter = FailureReporter.NONE,
    private val emailInbox: AbemaEmailGrantInbox? = null,
    private val accountAccess: ((AbemaCatalogRouteOwner) -> AbemaAccountAccessOwner.Attachment)? = null,
    private val beforeEmailApproval: (String, Long, () -> Boolean) -> Boolean = { _, _, gate -> gate() },
    private val endedUnsaved: () -> Unit = ::logAbemaSignInEndedUnsaved,
    // A TV sign-in runs on its own thread for minutes, off the shared worker.
    private val deviceRunner: (Runnable) -> Unit = { Thread(it, "abema-device-sign-in").apply { isDaemon = true }.start() },
    private val deviceWaitMs: suspend (Long) -> Unit = { coroutineDelay(it) },
) : AutoCloseable {
    private val lock = Any()
    @Volatile private var foreground = initiallyForeground
    @Volatile private var closed = false
    private var revision = 0L
    private var busy = false
    private val forgetting = AtomicBoolean()
    private val transport = AtomicReference<AbemaAccountTransport?>()
    private class SharedAccess(val attachment: AbemaAccountAccessOwner.Attachment) {
        @Volatile var lease: AbemaAccountAccessLease? = null
    }
    private val sharedAccess = AtomicReference<SharedAccess?>()
    private class EmailLink(val owner: AbemaCatalogRouteOwner, val nonce: String,
        val deadline: Long, val storeRevision: Long, val renewal: Renewal? = null,
        val profile: AbemaApprovalProfileChoice = ABEMA_SHARED_APPROVAL_PROFILE) {
        var handedOff = false
        var validating = false
        var candidate: AbemaAccountGrant? = null
        var browserReturned = false
        // Its grant was saved: it does not end unsaved.
        @Volatile var stored = false
        override fun toString() = "AbemaEmailConnectionLink(redacted)"
    }
    // A sign-in the user started that ends with nothing saved is noted
    // (#1937); an automatic renewal has its own lines.
    private fun ended(link: EmailLink) { if (link.renewal == null && !link.stored) runCatching(endedUnsaved) }
    @Volatile private var emailLink: EmailLink? = null
    private class Renewal(val expected: AbemaAccountSnapshot, val beganElapsed: Long, val deadline: Long, wall: Long,
        val completed: (AbemaAutomaticRenewalResult) -> Unit) {
        val finished = AtomicBoolean()
        val lastWall = AtomicLong(wall)
        val lastElapsed = AtomicLong(beganElapsed)
        val refusedClock = AtomicBoolean()
        fun clock(elapsed: Long, wall: Long): Boolean {
            if (elapsed < lastElapsed.getAndUpdate { maxOf(it, elapsed) } || wall < lastWall.getAndUpdate { maxOf(it, wall) } ||
                elapsed < 0 || wall < 0) refusedClock.set(true)
            return !refusedClock.get()
        }
        override fun toString() = "AbemaAutomaticRenewal(redacted)"
    }
    @Volatile private var automaticRenewal: Renewal? = null
    // A TV sign-in (#1989) from its start until it saved the account or ended.
    // Leaving the foreground pauses it; Cancel, Forget, another sign-in and
    // closing end it. With credentials it is an ID and one-time password
    // sign-in (#2040): they are sent once and dropped as it starts sending.
    private class DeviceLink(credentials: AbemaOneTimeCredentials? = null) {
        val oneTime = credentials != null
        @Volatile var credentials: AbemaOneTimeCredentials? = credentials
        @Volatile var oneTimeProgress: AbemaOneTimeSignInProgress? = null
        // The saved account's revision the sign-in replaces.
        @Volatile var storeRevision = 0L
        @Volatile var owner: AbemaCatalogRouteOwner? = null
        @Volatile var job: Job? = null
        @Volatile var bootstrap: AbemaAccountBootstrap? = null
        @Volatile var transport: AbemaAccountTransport? = null
        @Volatile var progress: AbemaDeviceSignInProgress? = null
        @Volatile var activation: AbemaDeviceActivation? = null
        // Its account was saved: it does not end unsaved.
        @Volatile var stored = false
        override fun toString() = "AbemaDeviceSignInLink(redacted)"
    }
    @Volatile private var deviceLink: DeviceLink? = null
    // The last TV sign-in's display, kept after it ended for its outcome line
    // until another action starts.
    @Volatile private var deviceView: AbemaDeviceSignInView? = null
    private val deviceForeground = DeviceAuthorizationForeground(initiallyForeground)
    private val session = AbemaAccountSession(binding.store, wallMs) {
        !closed && foreground && capturedOwner?.let(binding::sameOwner) == true
    }
    @Volatile private var capturedOwner: AbemaCatalogRouteOwner? = null
    private val mutable = MutableStateFlow(AbemaAccountConnectionState())
    val state: StateFlow<AbemaAccountConnectionState> = mutable
    // The connected grant's expiry this section reads its status again at,
    // so it shows Reconnect needed then rather than at its next change (#1245).
    private val watchedExpiry = AtomicLong(Long.MIN_VALUE)
    private fun watchExpiry(status: AbemaAccountStatus) {
        if (closed || status != AbemaAccountStatus.CONNECTED) return
        val expires = session.expiresAtMs() ?: return
        if (watchedExpiry.getAndSet(expires) == expires) return
        // Uptime stops while the device sleeps, so a long wait looks again.
        val wait = abemaAccountExpiryWaitMs(expires, wallMs(), ABEMA_ACCOUNT_LIMITS.expiryRecheckMs) ?: return
        delay(wait) { if (watchedExpiry.compareAndSet(expires, Long.MIN_VALUE) && !closed) publish() }
    }
    private fun publish(progress: AbemaAccountProgress = AbemaAccountProgress.IDLE) {
        if (sharedAccess.get()?.lease?.current() == false) session.invalidateValidation()
        val status = session.status()
        watchExpiry(status)
        // A running TV sign-in shows its own progress (the shared core's mapping).
        val device = deviceLink
        val shown = if (device == null || progress != AbemaAccountProgress.IDLE) progress
            else device.progress?.let { AbemaAccountProgress.valueOf(abemaDeviceSignInAccountProgress(it).name) }
                ?: device.oneTimeProgress?.let { AbemaAccountProgress.valueOf(abemaOneTimeSignInAccountProgress(it).name) }
                ?: AbemaAccountProgress.PREPARING
        mutable.value = AbemaAccountConnectionState(status, shown, busy || forgetting.get(),
            // Finish connection for an email sign-in: the core's rule (#1249).
            emailLink?.let { it.handedOff && abemaSignInOffersFinish(it.candidate != null, busy, foreground,
                elapsedMs() < it.deadline) } == true,
            device?.let { AbemaDeviceSignInView(it.progress, it.activation?.takeIf { _ -> abemaDeviceSignInShowsActivation(it.progress) },
                it.oneTimeProgress) } ?: deviceView)
    }
    private fun current(run: Long) = synchronized(lock) { !closed && foreground && revision == run }
    private fun same(run: Long, owner: AbemaCatalogRouteOwner) = current(run) && binding.sameOwner(owner) && current(run)
    // What the section is doing, for the shared core's start rule (#1374).
    private fun activity() = AbemaAccountActivity(closed, foreground, busy, forgetting.get(), deviceLink != null, emailLink != null,
        emailLink?.renewal != null, automaticRenewal != null)
    private fun run(progress: AbemaAccountProgress, kind: AbemaAccountAction, action: (Long) -> Unit) { runAction(progress, kind, action) }
    private fun runAction(progress: AbemaAccountProgress, kind: AbemaAccountAction, action: (Long) -> Unit): Boolean {
        val run = synchronized(lock) {
            if (abemaAccountActionStart(activity(), kind) is AbemaAccountStart.Refused) return false
            busy = true; deviceView = null; ++revision
        }
        publish(progress)
        worker.execute {
            try { action(run) }
            catch (error: AbemaAccountException) {
                diagnostics.report(when (error.category) {
                    AbemaAccountFailure.STORAGE_FAILED -> FailureStage.CATALOG_AUTH_STORAGE
                    AbemaAccountFailure.CLEANUP_FAILED -> FailureStage.CATALOG_AUTH_CLEANUP
                    else -> FailureStage.CATALOG_AUTH_REQUEST
                })
                if (current(run)) { detachAccess(run)
                    val result = renewalFailure(error.category)
                    if (!clearEmailLink(result = result)) automaticRenewal?.let { completeRenewal(it, result) }
                    session.failed(error.category)
                }
            }
            catch (_: Exception) { diagnostics.report(FailureStage.CATALOG_AUTH_REQUEST); if (current(run)) { detachAccess(run)
                if (!clearEmailLink(result = AbemaAutomaticRenewalResult.TEMPORARY_FAILURE))
                    automaticRenewal?.let { completeRenewal(it, AbemaAutomaticRenewalResult.TEMPORARY_FAILURE) }
                session.failed(AbemaAccountFailure.TEMPORARY)
            } }
            finally { post { synchronized(lock) {
                // Still busy, it shows Idle; a sign-in already handed to
                // ABEMA's page keeps what it published (the core's rule).
                if (revision == run && busy) {
                    val shown = AbemaAccountProgress.valueOf(abemaAccountActionEnd(true,
                        net.fstab.tachiai.core.AbemaAccountProgress.valueOf(mutable.value.progress.name)).name)
                    busy = false; if (!closed) publish(shown)
                }
            } } }
        }
        return true
    }
    private fun maintenanceAllowed() = abemaAccountMaintenanceAllowed(activity())
    fun load() {
        if (!maintenanceAllowed()) return
        run(AbemaAccountProgress.READING, AbemaAccountAction.LOAD, ::validateSaved)
    }
    fun connectEmail(launch: (AbemaApprovalBrowserRequest) -> Boolean) { replaceDeviceLink(); beginEmail(false, launch) }
    fun signInAgain(launch: (AbemaApprovalBrowserRequest) -> Boolean) { replaceDeviceLink(); beginEmail(true, launch) }
    // A new email sign-in replaces a waiting TV sign-in, as it replaces a
    // waiting email sign-in (the core's start rule).
    private fun replaceDeviceLink() {
        val removed = synchronized(lock) {
            if (abemaAccountActionStart(activity(), AbemaAccountAction.SIGN_IN) is AbemaAccountStart.Refused) return
            deviceLink?.also { deviceLink = null; deviceView = null }
        } ?: return
        stopDevice(removed)
    }
    // A TV sign-in by ABEMA's QR code (#1989): a fresh guest's challenge from
    // the isolated runtime, approved in ABEMA's phone app, then the email
    // sign-in's account checks; the account is saved with its device session.
    // The shared core's sign-in decides each step (requestAbemaDeviceSignIn).
    // It replaces a waiting email sign-in. False when it did not start.
    fun connectDevice(): Boolean = startDevice(DeviceLink())
    // A TV sign-in by the account's ABEMA ID and a one-time password (#2040):
    // a fresh guest from the isolated runtime sends them once, then the QR
    // sign-in's account checks run and the account is saved with its device
    // session, as the QR sign-in's. False when it did not start; the
    // credentials are dropped either way.
    fun connectOneTime(id: String, password: String): Boolean = startDevice(DeviceLink(AbemaOneTimeCredentials(id, password)))
    private fun startDevice(link: DeviceLink): Boolean {
        val waiting = synchronized(lock) {
            if (deviceLink != null || abemaAccountActionStart(activity(), AbemaAccountAction.DEVICE_LINK) is AbemaAccountStart.Refused)
                return false
            deviceLink = link; deviceView = null
            emailLink
        }
        waiting?.let { clearEmailLink(it) }
        publish(AbemaAccountProgress.PREPARING)
        worker.execute { prepareDevice(link) }
        return true
    }
    private fun deviceCurrent(link: DeviceLink) = !closed && deviceLink === link
    // On the worker: the owner, the isolated runtime's client and the route,
    // then the sign-in on its own thread.
    private fun prepareDevice(link: DeviceLink) {
        try {
            if (!deviceCurrent(link)) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
            detachAccess()
            link.storeRevision = binding.store.revision()
            val owner = binding.owner()
            if (!deviceCurrent(link) || !binding.sameOwner(owner)) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
            link.owner = owner
            // Requests wait while the app is away: the core pauses the sign-in.
            fun active() = deviceCurrent(link) && foreground
            link.bootstrap = binding.deviceLinkBootstrap(owner, { active() && binding.sameOwner(owner) }, ::active)
                ?: throw AbemaAccountException(AbemaAccountFailure.TEMPORARY)
            if (!deviceCurrent(link)) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
            val transport = binding.transport(owner, ::active)
            link.transport = transport
            try { deviceRunner { runDevice(link) } }
            catch (error: Exception) { runCatching { transport.close() }; throw error }
        } catch (error: AbemaAccountException) { finishDevice(link, error.category) }
        catch (_: Exception) { finishDevice(link, AbemaAccountFailure.TEMPORARY) }
    }
    // On the sign-in's thread: the shared core's steps until approved or ended.
    private fun runDevice(link: DeviceLink) {
        var result: AbemaDeviceSignInResult = AbemaDeviceSignInResult.Failed(AbemaAccountFailure.TEMPORARY)
        try {
            runBlocking {
                link.job = coroutineContext.job
                // The driver closes the route; one that never ran closes it here.
                if (!deviceCurrent(link)) {
                    runCatching { link.transport?.close() }
                    throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
                }
                val bootstrap = checkNotNull(link.bootstrap)
                val credentials = link.credentials
                link.credentials = null
                // Stopped since: its credentials were dropped.
                if (link.oneTime && credentials == null) {
                    runCatching { link.transport?.close() }
                    throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
                }
                result = if (credentials != null) requestAbemaOneTimeSignIn({ if (deviceCurrent(link)) bootstrap.prepareValidation() else null },
                    checkNotNull(link.transport), credentials, elapsedMs, wallMs,
                    onProgress = { progress -> link.oneTimeProgress = progress; post { if (deviceLink === link && !closed) publish() } })
                else requestAbemaDeviceSignIn({ if (deviceCurrent(link)) bootstrap.prepareDeviceLink() else null },
                    checkNotNull(link.transport), deviceForeground, elapsedMs, wallMs, deviceWaitMs,
                    onProgress = { progress -> link.progress = progress; post { if (deviceLink === link && !closed) publish() } },
                    onActivation = { activation -> link.activation = activation; post { if (deviceLink === link && !closed) publish() } })
            }
        } catch (error: AbemaAccountException) { result = AbemaDeviceSignInResult.Failed(error.category) }
        catch (_: kotlinx.coroutines.CancellationException) { result = AbemaDeviceSignInResult.Failed(null) }
        catch (_: Exception) { diagnostics.report(FailureStage.CATALOG_AUTH_REQUEST) }
        val ended = result
        worker.execute {
            when (ended) {
                is AbemaDeviceSignInResult.Approved -> acceptDevice(link, ended)
                is AbemaDeviceSignInResult.Failed -> finishDevice(link, ended.failure ?: AbemaAccountFailure.CANCELLED, ended.oneTime)
            }
        }
    }
    // On the worker: the approved account, saved with its device session
    // through the replacement path while the sign-in is current.
    private fun acceptDevice(link: DeviceLink, approved: AbemaDeviceSignInResult.Approved) {
        var failure: AbemaAccountFailure? = null
        try {
            val owner = checkNotNull(link.owner)
            fun committable() = deviceCurrent(link) && foreground
            if (!committable()) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
            capturedOwner = owner
            if (!session.acceptReplacement(approved.grant, approved.grant.userId, link.storeRevision,
                    canCommitLocally = { committable() && binding.routeCurrent }, device = approved.session) {
                    committable() && binding.sameOwner(owner)
                }) throw AbemaAccountException(if (committable()) AbemaAccountFailure.STORAGE_FAILED else AbemaAccountFailure.CANCELLED)
            link.stored = true
            runCatching(binding::accepted)
        } catch (error: AbemaAccountException) { failure = error.category }
        catch (_: Exception) { failure = AbemaAccountFailure.STORAGE_FAILED }
        finishDevice(link, failure)
    }
    // On the worker: the runtime's client closed and the outcome shown.
    private fun finishDevice(link: DeviceLink, failure: AbemaAccountFailure?, oneTime: AbemaOneTimeSignInFailure? = null) {
        link.credentials = null
        link.bootstrap?.let { runCatching { it.close() } }
        if (failure == AbemaAccountFailure.STORAGE_FAILED) diagnostics.report(FailureStage.CATALOG_AUTH_STORAGE)
        else if (failure == AbemaAccountFailure.CLEANUP_FAILED) diagnostics.report(FailureStage.CATALOG_AUTH_CLEANUP)
        endDevice(link, failure, oneTime)
    }
    // The sign-in ended: saved, failed, or cancelled while still current.
    // One removed by Cancel, Forget, another sign-in or closing shows nothing.
    private fun endDevice(link: DeviceLink, failure: AbemaAccountFailure?, oneTime: AbemaOneTimeSignInFailure?) {
        val current = synchronized(lock) {
            (deviceLink === link).also { if (it) {
                deviceLink = null
                val ended = (failure ?: AbemaAccountFailure.CANCELLED).core()
                deviceView = if (link.oneTime) AbemaDeviceSignInView(null, null, if (link.stored) AbemaOneTimeSignInProgress.Succeeded
                        else AbemaOneTimeSignInProgress.Failed(oneTime ?: AbemaOneTimeSignInFailure.Account(ended)))
                    else AbemaDeviceSignInView(if (link.stored) AbemaDeviceSignInProgress.Succeeded
                        else AbemaDeviceSignInProgress.Failed(ended), null)
            } }
        }
        if (!link.stored) runCatching(endedUnsaved)
        if (!current || closed) return
        if (!link.stored) session.failed(failure ?: AbemaAccountFailure.CANCELLED)
        post { if (!closed) publish() }
    }
    private fun stopDevice(link: DeviceLink) {
        link.credentials = null
        link.job?.cancel()
        link.bootstrap?.let { runCatching { it.cancel() } }
        link.transport?.let { active -> cancellation.execute { runCatching { active.cancelActiveRequest() } } }
    }
    fun renewEmail(expectedSnapshot: AbemaAccountSnapshot, launch: (AbemaApprovalBrowserRequest) -> Boolean,
        onComplete: (AbemaAutomaticRenewalResult) -> Unit, originalDeadlineElapsedMs: Long? = null) {
        // A grant with a TV sign-in's device session renews with it, never in
        // the browser (#1989, the shared core's method); this path does not run.
        if (expectedSnapshot.record?.let { abemaRenewalMethod(it.deviceSession) } == AbemaRenewalMethod.DEVICE_SESSION) {
            post { runCatching { onComplete(AbemaAutomaticRenewalResult.CANCELLED) } }; return
        }
        val renewal = try {
            val began = elapsedMs()
            if (began < 0 || began > Long.MAX_VALUE - ABEMA_ACCOUNT_LIMITS.renewalMs) {
                post { runCatching { onComplete(AbemaAutomaticRenewalResult.INTERACTION_REQUIRED) } }; return
            }
            val deadline = minOf(began + ABEMA_ACCOUNT_LIMITS.renewalMs, originalDeadlineElapsedMs ?: Long.MAX_VALUE)
            if (deadline <= began) {
                post { runCatching { onComplete(AbemaAutomaticRenewalResult.INTERACTION_REQUIRED) } }; return
            }
            Renewal(expectedSnapshot, began, deadline, wallMs(), onComplete)
        }
        catch (_: Exception) { post { runCatching { onComplete(AbemaAutomaticRenewalResult.TEMPORARY_FAILURE) } }; return }
        val admitted = synchronized(lock) {
            if (abemaAccountActionStart(activity(), AbemaAccountAction.AUTOMATIC_RENEWAL) is AbemaAccountStart.Refused) false
            else { automaticRenewal = renewal; true }
        }
        if (!admitted) { completeRenewal(renewal, AbemaAutomaticRenewalResult.CANCELLED); return }
        try { beginEmail(false, launch, renewal) }
        catch (_: Exception) {
            synchronized(lock) { if (automaticRenewal === renewal) { revision++; busy = false } }
            completeRenewal(renewal, AbemaAutomaticRenewalResult.TEMPORARY_FAILURE)
            if (!closed) publish()
        }
    }
    private fun beginEmail(resetBrowserSession: Boolean, launch: (AbemaApprovalBrowserRequest) -> Boolean,
        renewal: Renewal? = null) {
        val admitted = runAction(AbemaAccountProgress.PREPARING, AbemaAccountAction.SIGN_IN) { run ->
        if (renewal != null) {
            if (!current(run) || !renewal.clock(elapsedMs(), wallMs())) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
            if (elapsedMs() >= renewal.deadline) throw AbemaAccountException(AbemaAccountFailure.EXPIRED)
        }
        detachAccess(run)
        val inbox = emailInbox ?: throw AbemaAccountException(AbemaAccountFailure.NOT_VERIFIED)
        val owner = binding.owner()
        if (!same(run, owner)) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
        val now = elapsedMs()
        val lifetime = if (renewal == null) ABEMA_ACCOUNT_LIMITS.signInMs else ABEMA_ACCOUNT_LIMITS.renewalMs
        if (now < 0 || now > Long.MAX_VALUE - lifetime) throw AbemaAccountException(AbemaAccountFailure.EXPIRED)
        if (renewal != null && (!renewal.clock(now, wallMs()) || automaticRenewal !== renewal ||
            !renewalOriginalCurrent(renewal))) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
        val expires = renewal?.deadline ?: now + lifetime
        if (now >= expires)
            throw AbemaAccountException(AbemaAccountFailure.EXPIRED)
        val prepared = EmailLink(owner, UUID.randomUUID().toString().replace("-", ""), expires,
            renewal?.expected?.revision ?: binding.store.revision(), renewal,
            runCatching { binding.approvalProfile(interactive = renewal == null) }.getOrDefault(ABEMA_SHARED_APPROVAL_PROFILE))
        val prior = synchronized(lock) {
            if (!current(run)) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
            emailLink.also { emailLink = prepared }
        }
        // A new sign-in replaces the waiting one (the core's rule).
        val replacement = abemaSignInReplacement(prior != null, prior?.renewal != null)
        if (replacement.endWaiting) prior?.let { inbox.unregister(it.nonce); it.candidate = null; ended(it) }
        if (replacement.cancelRenewal) prior?.renewal?.let { value -> completeRenewal(value, AbemaAutomaticRenewalResult.CANCELLED) }
        val register = if (renewal == null) inbox::registerManual else inbox::register
        register(prepared.nonce, owner.instance.id, owner.proof(), prepared.deadline) { candidate ->
            synchronized(lock) {
                if (closed || emailLink !== prepared || !prepared.handedOff || elapsedMs() >= prepared.deadline) return@register
                prepared.candidate = candidate
            }
            publish(AbemaAccountProgress.WAITING_APPROVAL)
        }
        if (!current(run) || emailLink !== prepared) {
            inbox.unregister(prepared.nonce)
            throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
        }
        // This worker remains in the main app process, which owns catalog
        // retirement. The separate browser process cannot observe that registry.
        fun approvalCurrent() = same(run, owner) && emailLink === prepared &&
            elapsedMs() < prepared.deadline && binding.store.usable(prepared.storeRevision) &&
            (renewal == null || renewalOriginalCurrent(renewal))
        if (!beforeEmailApproval(owner.instance.id, prepared.deadline, ::approvalCurrent) || !approvalCurrent())
            throw AbemaAccountException(if (elapsedMs() >= prepared.deadline) AbemaAccountFailure.EXPIRED
                else if (!same(run, owner)) AbemaAccountFailure.CANCELLED else AbemaAccountFailure.TEMPORARY)
        post { if (current(run) && emailLink === prepared) {
            if (elapsedMs() >= prepared.deadline) { failEmail(prepared, AbemaAccountFailure.EXPIRED); return@post }
            if (renewal != null) {
                if (!renewal.clock(elapsedMs(), wallMs())) { failEmail(prepared, AbemaAccountFailure.CANCELLED); return@post }
                if (elapsedMs() >= prepared.deadline) { failEmail(prepared, AbemaAccountFailure.EXPIRED); return@post }
            }
            capturedOwner = owner; prepared.handedOff = true; busy = false
            publish(AbemaAccountProgress.WAITING_APPROVAL)
            val request = AbemaApprovalBrowserRequest(owner.instance.id, owner.proof(), ABEMA_ACCOUNT_START_URL,
                prepared.deadline, prepared.nonce, resetBrowserSession, automaticReturn = renewal != null,
                ownProfile = prepared.profile.own, slot = prepared.profile.slot.toInt())
            val launched = if (renewal == null) launch(request) else runCatching { launch(request) }.getOrDefault(false)
            if (!launched) failEmail(prepared, AbemaAccountFailure.TEMPORARY)
        } else inbox.unregister(prepared.nonce) }
        delay(prepared.deadline - elapsedMs()) {
            if (elapsedMs() >= prepared.deadline) failEmail(prepared, AbemaAccountFailure.EXPIRED)
        }
        }
        if (!admitted && renewal != null) completeRenewal(renewal, AbemaAutomaticRenewalResult.CANCELLED)
    }
    // The sign-in page returned (the shared core's abema_sign_in_return,
    // #1249): a captured grant is verified in the foreground; without one, a
    // sign-in the user started ends at once with its status unchanged, and the
    // section then checks again as on any return to the foreground.
    fun emailBrowserReturned() {
        var action = AbemaSignInReturn.END
        val prepared = synchronized(lock) {
            emailLink?.takeIf { !closed && it.handedOff }?.also {
                action = abemaSignInReturn(it.candidate != null, it.renewal != null)
                if (action == AbemaSignInReturn.VERIFY) it.browserReturned = true
            }
        } ?: return
        when (action) {
            AbemaSignInReturn.VERIFY -> if (foreground && emailLink === prepared) finishEmailConnection()
            AbemaSignInReturn.RENEWAL_NOT_VERIFIED -> failEmail(prepared, AbemaAccountFailure.NOT_VERIFIED)
            AbemaSignInReturn.END -> {
                // As backing out of the page does (cancelAction).
                if (emailLink !== prepared) return
                cancel(false)
                val run = synchronized(lock) { revision }
                publish()
                if (current(run) && abemaAccountForegroundAction(false, !maintenanceAllowed(), forgetting.get()) ==
                    AbemaAccountForegroundAction.CHECK) load()
            }
        }
    }
    fun finishEmailConnection() {
        val prepared = synchronized(lock) { emailLink?.takeIf { it.handedOff && it.candidate != null } } ?: return
        run(AbemaAccountProgress.CHECKING, AbemaAccountAction.FINISH_SIGN_IN) { run ->
            synchronized(lock) { prepared.browserReturned = false; prepared.validating = true }
            val grant = checkNotNull(prepared.candidate)
            val beganWall = wallMs()
            val renewal = prepared.renewal
            if (renewal != null && (!renewal.clock(elapsedMs(), beganWall) || !renewalOriginalCurrent(renewal)))
                throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
            if (renewal != null && !abemaRenewalCandidateExtends(renewal.expected, grant, beganWall))
                throw AbemaAccountException(AbemaAccountFailure.REFUSED)
            if (decodedAbemaGrant(grant.bearer, grant.userId, beganWall).expiresAtMs != grant.expiresAtMs)
                throw AbemaAccountException(AbemaAccountFailure.REFUSED)
            fun grantCurrent(): Boolean {
                val now = wallMs()
                if (renewal != null && !renewal.clock(elapsedMs(), now)) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
                if (now < beganWall || now >= grant.expiresAtMs) throw AbemaAccountException(AbemaAccountFailure.EXPIRED)
                return emailLink === prepared && binding.store.usable(prepared.storeRevision) &&
                    (renewal == null || renewalOriginalCurrent(renewal))
            }
            // An inconclusive answer is temporary only while renewing the saved account.
            request(run, prepared.owner, prepared.deadline, ::grantCurrent) { it.profile(grant.userId, grant.bearer) }
                .check(grant.userId).requireVerified(inconclusiveTemporary = renewal != null)
            request(run, prepared.owner, prepared.deadline, ::grantCurrent) { it.emailRegistration(grant.userId, grant.bearer) }
                .check().requireVerified(inconclusiveTemporary = renewal != null)
            if (!session.acceptReplacement(grant, grant.userId, prepared.storeRevision,
                canCommitLocally = { current(run) && binding.routeCurrent && emailLink === prepared && elapsedMs() < prepared.deadline &&
                    (renewal == null || automaticRenewal === renewal && renewal.clock(elapsedMs(), wallMs())) }) {
                    same(run, prepared.owner) && emailLink === prepared && elapsedMs() < prepared.deadline &&
                        (renewal == null || automaticRenewal === renewal && renewal.clock(elapsedMs(), wallMs()))
                }) throw AbemaAccountException(if (renewal != null && (!same(run, prepared.owner) || emailLink !== prepared ||
                    !renewal.clock(elapsedMs(), wallMs())))
                    AbemaAccountFailure.CANCELLED else AbemaAccountFailure.STORAGE_FAILED)
            prepared.stored = true
            runCatching(binding::accepted)
            // The sign-in ran in the instance's own profile; renewals follow it there (#1467).
            if (renewal == null && prepared.profile.moves) runCatching { binding.approvalProfileMoved(prepared.profile.slot.toInt()) }
            val replacement = if (renewal == null) null else binding.store.readSnapshot().also { saved ->
                val value = saved.record
                if (!same(run, prepared.owner) || emailLink !== prepared || !renewal.clock(elapsedMs(), wallMs()) ||
                    elapsedMs() >= prepared.deadline || !binding.store.usable(saved.revision) || value == null ||
                    value.grant.userId != grant.userId || value.grant.bearer != grant.bearer || value.grant.expiresAtMs != grant.expiresAtMs ||
                    value.generation != checkNotNull(renewal.expected.record).generation + 1 || value.acceptedWallMs < beganWall)
                    throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
            }
            post { if (current(run) && emailLink === prepared) {
                if (renewal == null) clearEmailLink()
                else if (elapsedMs() >= prepared.deadline) clearEmailLink(prepared, AbemaAutomaticRenewalResult.INTERACTION_REQUIRED)
                else clearEmailLink(prepared, AbemaAutomaticRenewalResult.SUCCESS) {
                    current(run) && elapsedMs() < prepared.deadline && binding.store.usable(checkNotNull(replacement).revision) &&
                        session.status() == AbemaAccountStatus.CONNECTED && renewal.clock(elapsedMs(), wallMs()) &&
                        wallMs() < grant.expiresAtMs && elapsedMs() < prepared.deadline
                }
                publish()
            } }
        }
    }
    private fun failEmail(prepared: EmailLink, category: AbemaAccountFailure) {
        val run = synchronized(lock) {
            if (closed || emailLink !== prepared) return
            revision
        }
        worker.execute {
            if (!clearEmailLink(prepared, renewalFailure(category)) || !current(run) || synchronized(lock) { busy }) return@execute
            // Failure can preserve a validated prior grant, which requires a
            // protected owner check. Never evaluate it in a UI callback.
            session.failed(category)
            post { if (current(run) && emailLink == null) publish() }
        }
    }
    private fun clearEmailLink(expected: EmailLink? = null, result: AbemaAutomaticRenewalResult = AbemaAutomaticRenewalResult.CANCELLED,
        successAllowed: () -> Boolean = { true }): Boolean {
        val prior = synchronized(lock) {
            if (expected != null && emailLink !== expected) return false
            emailLink.also { emailLink = null }
        } ?: return false
        emailInbox?.unregister(prior.nonce); prior.candidate = null; ended(prior)
        prior.renewal?.let { completeRenewal(it, result, successAllowed) }
        return true
    }
    private fun renewalOriginalCurrent(renewal: Renewal): Boolean {
        val now = wallMs()
        return automaticRenewal === renewal && renewal.clock(elapsedMs(), now) && binding.store.usable(renewal.expected.revision) &&
            abemaRenewalSnapshotMatches(renewal.expected, binding.store.readSnapshot(), now) &&
            binding.store.usable(renewal.expected.revision)
    }
    private fun renewalFailure(category: AbemaAccountFailure): AbemaAutomaticRenewalResult =
        AbemaAutomaticRenewalResult.valueOf(abemaRenewalFailureResult(category.core()).name)
    private fun completeRenewal(renewal: Renewal, result: AbemaAutomaticRenewalResult,
        successAllowed: () -> Boolean = { true }) {
        if (!renewal.finished.compareAndSet(false, true)) return
        synchronized(lock) { if (automaticRenewal === renewal) automaticRenewal = null }
        post {
            val value = if (result == AbemaAutomaticRenewalResult.SUCCESS && !runCatching(successAllowed).getOrDefault(false))
                AbemaAutomaticRenewalResult.CANCELLED else result
            runCatching { renewal.completed(value) }
        }
    }
    private fun <T> request(run: Long, owner: AbemaCatalogRouteOwner, deadline: Long? = null,
        additionalGate: () -> Boolean = { true }, checkOperationTime: () -> Unit = {}, action: (AbemaAccountTransport) -> T): T {
        fun allowed(): Boolean {
            checkOperationTime()
            val permitted = same(run, owner) && additionalGate() && (deadline == null || elapsedMs() < deadline)
            checkOperationTime()
            return permitted
        }
        fun requireAllowed() {
            if (deadline != null && elapsedMs() >= deadline) throw AbemaAccountException(AbemaAccountFailure.EXPIRED)
            val permitted = allowed()
            if (deadline != null && elapsedMs() >= deadline) throw AbemaAccountException(AbemaAccountFailure.EXPIRED)
            if (!permitted) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
        }
        requireAllowed()
        val active = binding.transport(owner, ::allowed)
        transport.set(active)
        try {
            val result = action(active)
            requireAllowed()
            return result
        } finally { try { active.close() } finally { transport.compareAndSet(active, null) } }
    }
    fun revalidate() {
        if (!maintenanceAllowed()) return
        run(AbemaAccountProgress.CHECKING, AbemaAccountAction.CHECK, ::validateSaved)
    }
    private fun validateSaved(run: Long) {
        if (!maintenanceAllowed() || !current(run)) return
        session.invalidateValidation()
        val began = elapsedMs()
        if (began < 0 || began > Long.MAX_VALUE - ABEMA_ACCOUNT_LIMITS.checkMs)
            throw AbemaAccountException(AbemaAccountFailure.TIME_LIMIT_REACHED)
        val deadline = began + ABEMA_ACCOUNT_LIMITS.checkMs
        fun checkTime() {
            val now = elapsedMs()
            if (now < began || now >= deadline) throw AbemaAccountException(AbemaAccountFailure.TIME_LIMIT_REACHED)
        }
        checkTime()
        val owner = binding.owner()
        checkTime()
        val matchedOwner = same(run, owner)
        checkTime()
        if (!matchedOwner) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
        capturedOwner = owner
        session.load()
        checkTime()
        val candidate = session.candidate()
        checkTime()
        val value = candidate ?: run { detachAccess(run); return }
        fun grantCurrent(): Boolean {
            checkTime()
            val matchedOwner = same(run, owner)
            checkTime()
            if (!matchedOwner) return false
            if (wallMs() >= value.grant.expiresAtMs) throw AbemaAccountException(AbemaAccountFailure.EXPIRED)
            val current = session.candidate() === value
            checkTime()
            val matched = current && same(run, owner)
            checkTime()
            return matched
        }
        post { synchronized(lock) { if (current(run) && busy) publish(AbemaAccountProgress.CHECKING) } }
        accountAccess?.let { factory ->
            val attached = factory(owner)
            val access = SharedAccess(attached)
            var installed = false
            val prior = synchronized(lock) {
                if (current(run)) { installed = true; sharedAccess.getAndSet(access) } else null
            }
            prior?.attachment?.close()
            if (!installed) { attached.close(); throw AbemaAccountException(AbemaAccountFailure.CANCELLED) }
            val acquired = attached.acquire(began, deadline)
            if (acquired is AbemaAccountAccessResult.Failed && acquired.category in
                setOf(AbemaAccountFailure.CLEANUP_FAILED, AbemaAccountFailure.EXPIRED))
                throw AbemaAccountException(acquired.category)
            checkTime()
            val lease = when (acquired) {
                is AbemaAccountAccessResult.Account -> acquired.lease
                is AbemaAccountAccessResult.Failed -> throw AbemaAccountException(acquired.category)
                is AbemaAccountAccessResult.Guest -> throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
            }
            val grant = lease.grant ?: throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
            if (grant.userId != value.grant.userId || grant.bearer != value.grant.bearer ||
                grant.expiresAtMs != value.grant.expiresAtMs || !lease.checkWorker())
                throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
            checkTime()
            if (!attached.cleanupConfirmed) throw AbemaAccountException(AbemaAccountFailure.CLEANUP_FAILED)
            if (!grantCurrent() || !lease.current() || sharedAccess.get() !== access)
                throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
            if (!session.acceptExisting(value, grant.userId)) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
            try {
                if (!grantCurrent() || !lease.current() || sharedAccess.get() !== access)
                    throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
                access.lease = lease
            } catch (error: Throwable) {
                session.invalidateValidation()
                throw error
            }
            return
        }
        val profile = request(run, owner, additionalGate = ::grantCurrent, checkOperationTime = ::checkTime) {
            it.profile(value.grant.userId, value.grant.bearer)
        }
        checkTime()
        profile.check(value.grant.userId).requireVerified()
        val email = request(run, owner, additionalGate = ::grantCurrent, checkOperationTime = ::checkTime) {
            it.emailRegistration(value.grant.userId, value.grant.bearer)
        }
        checkTime()
        email.check().requireVerified()
        if (!grantCurrent()) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
        if (!session.acceptExisting(value, value.grant.userId))
            throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
        try {
            if (!grantCurrent()) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
        } catch (error: Throwable) {
            // A final owner/time check can fail after accepting the matching
            // profile. Never let failed() preserve that just-admitted lease.
            session.invalidateValidation()
            throw error
        }
    }
    fun forget() {
        if (closed) return
        if (!forgetting.compareAndSet(false, true)) return
        cancel(false); session.forgetImmediately(); publish(AbemaAccountProgress.FORGETTING)
        runCatching(binding::forgotten)
        worker.execute {
            try { binding.store.forget() } catch (_: Exception) { diagnostics.report(FailureStage.CATALOG_AUTH_STORAGE); session.failed(AbemaAccountFailure.STORAGE_FAILED) }
            finally { forgetting.set(false) }
            post { if (!closed) publish() }
        }
    }
    fun setForeground(value: Boolean) {
        var cancellation: Cancellation? = null
        val run = synchronized(lock) {
            if (closed || foreground == value) return
            foreground = value
            session.setForeground(value)
            deviceForeground.setForeground(value)
            if (!value) cancellation = revokeAction(true)
            publish()
            revision
        }
        cancellation?.let(::cancelResources)
        if (value && current(run)) {
            // The shared core's rule for a section back in the foreground (#1245).
            val action = abemaAccountForegroundAction(emailLink?.browserReturned == true,
                emailLink != null || automaticRenewal != null, forgetting.get())
            if (action == AbemaAccountForegroundAction.FINISH_SIGN_IN) finishEmailConnection()
            if (action == AbemaAccountForegroundAction.CHECK && current(run) && maintenanceAllowed()) load()
        }
    }
    private fun detachAccess(run: Long? = null) {
        val prior = synchronized(lock) {
            if (run != null && !current(run)) return
            sharedAccess.getAndSet(null)
        }
        prior?.attachment?.close()
    }
    private class Cancellation(val transport: AbemaAccountTransport?, val email: EmailLink?,
        val access: SharedAccess?, val renewal: Renewal?, val device: DeviceLink? = null)
    private fun revokeAction(retainHandoff: Boolean): Cancellation = synchronized(lock) {
        revision++; busy = false
        val removedEmail = emailLink?.takeUnless { retainHandoff && it.handedOff && (it.renewal == null || !it.validating) }
            ?.also { emailLink = null }
        val removedRenewal = automaticRenewal?.takeUnless { retainHandoff && emailLink?.renewal === it && emailLink?.handedOff == true }
            ?.also { automaticRenewal = null }
        // Leaving the foreground pauses a TV sign-in; anything else ends it.
        val removedDevice = deviceLink?.takeUnless { retainHandoff }?.also { deviceLink = null; deviceView = null }
        Cancellation(transport.get(), removedEmail, sharedAccess.getAndSet(null), removedRenewal, removedDevice)
    }
    private fun cancelResources(pending: Cancellation) {
        pending.access?.attachment?.close()
        pending.email?.let { emailInbox?.unregister(it.nonce); it.candidate = null; ended(it) }
        pending.renewal?.let { completeRenewal(it, AbemaAutomaticRenewalResult.CANCELLED) }
        pending.device?.let(::stopDevice)
        pending.transport?.let { active -> cancellation.execute { runCatching { active.cancelActiveRequest() } } }
    }
    private fun cancel(retainHandoff: Boolean) = cancelResources(revokeAction(retainHandoff))
    fun cancelAction() { cancel(false); publish() }
    override fun close() { synchronized(lock) { closed = true }; cancel(false); session.setForeground(false) }
    override fun toString() = "AbemaAccountConnectionController(redacted)"
}
