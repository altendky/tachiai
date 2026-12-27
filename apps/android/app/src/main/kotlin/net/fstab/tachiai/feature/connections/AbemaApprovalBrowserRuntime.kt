package net.fstab.tachiai.feature.connections

import android.app.Application
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.webkit.*
import androidx.webkit.Profile
import androidx.webkit.ProfileStore
import androidx.webkit.WebStorageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import net.fstab.tachiai.BuildConfig
import net.fstab.tachiai.core.DiagnosticField
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.platform.diagnostics.diagnosticFields
import net.fstab.tachiai.platform.diagnostics.logDiagnostic
import net.fstab.tachiai.platform.diagnostics.logTag
import net.fstab.tachiai.core.abemaApprovalRegionRequestAllowed
import net.fstab.tachiai.core.abemaEmailRequestOriginsAllowed
import net.fstab.tachiai.platform.network.*
import net.fstab.tachiai.platform.web.configureSecureSettings
import net.fstab.tachiai.presentation.SourceRouteMode
import net.fstab.tachiai.provider.abema.abemaRequestedOwnerCurrent
import net.fstab.tachiai.provider.abema.captureAbemaCatalogRouteOwner
import net.fstab.tachiai.provider.abema.account.*
import net.fstab.tachiai.provider.abema.account.AbemaRenewalDiagnostic.Phase
import net.fstab.tachiai.provider.abema.account.AbemaRenewalDiagnostic.Reason
import net.fstab.tachiai.provider.abema.account.AbemaRenewalDiagnostic.Progress
import java.io.ByteArrayInputStream
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import net.fstab.tachiai.core.AbemaApprovalLine
import net.fstab.tachiai.core.SignInTextEvent
import net.fstab.tachiai.core.AbemaApprovalRegionReply
import net.fstab.tachiai.core.abemaApprovalInstructionLine
import net.fstab.tachiai.core.abemaApprovalPolicy
import net.fstab.tachiai.core.abemaApprovalRegionReply
import net.fstab.tachiai.core.abemaApprovalStallKind
import net.fstab.tachiai.core.abemaApprovalProfileName
import net.fstab.tachiai.core.abemaApprovalText
import net.fstab.tachiai.core.render

// The approval browser's title, controls and status lines, in the shared core's English (#991).
internal fun approvalText(line: AbemaApprovalLine) = abemaApprovalText(line).render()

// Shared only inside the approval process. The visible Activity retains its
// foreground policy; an operation host supplies its own bounded admission.
internal enum class AbemaApprovalObservation {
    ROUTE_APPLIED, PAGE_STARTED, PAGE_COMMITTED, CANDIDATE_CAPTURED,
    REGION_ALLOWED, REGION_REJECTED, NETWORK_ERROR, HTTP_ERROR, TLS_REFUSED,
    RENDERER_GONE, CLEANUP_CONFIRMED, CLEANUP_UNCONFIRMED,
}

// The preparation worker publishes its actual scope here before constructing a
// backend. Cancellation can therefore retire a late factory without losing its owner.
internal class AbemaApprovalNetworkOwner {
    private val lock = Any()
    private var factoryStarted = false
    private var creating = false
    private var cancelled = false
    private var cleanupFailed = false
    private var closeStarted = false
    private var closeResult: Boolean? = null
    private var egress: RouteNetworkEgress? = null

    fun create(factory: () -> RouteNetworkEgress): RouteNetworkEgress {
        synchronized(lock) {
            if (factoryStarted || cancelled) throw IOException("Approval network refused")
            factoryStarted = true; creating = true
        }
        val value = try { factory() } catch (_: Throwable) {
            synchronized(lock) { creating = false }
            throw IOException("Approval network refused")
        }
        val keep = synchronized(lock) {
            egress = value; creating = false
            !cancelled && !cleanupFailed && !closeStarted
        }
        if (!keep) {
            val failed = runCatching(value::cancel).isFailure
            // Cancellation can precede a pure factory's return without losing
            // cleanup ownership. Preserve an earlier unknown verdict, while
            // allowing the joined preparation owner to explicitly close it.
            if (failed || synchronized(lock) { cleanupFailed }) refuseCleanup()
            throw IOException("Approval network refused")
        }
        try { value.checkActive() } catch (_: Throwable) {
            cancel()
            throw IOException("Approval network refused")
        }
        return value
    }

    fun cancel() {
        val value = synchronized(lock) { cancelled = true; egress }
        if (runCatching { value?.cancel() }.isFailure) refuseCleanup()
    }

    fun refuseCleanup(): Boolean {
        val value = synchronized(lock) {
            cleanupFailed = true; cancelled = true; closeResult = false
            egress
        }
        runCatching { value?.reportCleanupUnconfirmed() }
        return false
    }

    fun closeConfirmed(): Boolean {
        val allowed = synchronized(lock) {
            closeResult?.let { return it }
            if (closeStarted || creating) false else { closeStarted = true; true }
        }
        if (!allowed) return refuseCleanup()
        cancel()
        val value = synchronized(lock) { egress }
        val confirmed = runCatching {
            value?.closeOwnedSockets()
            value?.isCleanupConfirmed() != false
        }.getOrDefault(false)
        if (!confirmed) return refuseCleanup()
        return synchronized(lock) {
            if (cleanupFailed) false else { closeResult = true; true }
        }
    }

    override fun toString() = "AbemaApprovalNetworkOwner(redacted)"
}

internal class AbemaApprovalBrowserRuntime(
    private val context: Context,
    private val request: AbemaApprovalBrowserRequest,
    private val operationCurrent: () -> Boolean,
    private val status: (String) -> Unit,
    private val onBrowser: (WebView) -> Unit,
    private val completed: (Boolean) -> Unit,
    private val observation: (AbemaApprovalObservation) -> Unit = {},
    private val networkEgressFactory: (() -> RouteNetworkEgress)? = null,
    // The page started or finished loading, or zoomed: what its translation
    // (#1936) follows. Only the visible Activity listens.
    private val pageEvent: (SignInTextEvent) -> Unit = {},
) {
    private val diagnostics = AbemaRenewalDiagnostics()
    internal val diagnostic get() = diagnostics.snapshot()
    private val stall = AbemaRenewalStallRecord(SystemClock::elapsedRealtime)
    // Closed counts and states of what the page was waiting for (#682).
    internal fun stallLines(deadlineElapsedMs: Long) = stall.lines(deadlineElapsedMs)
    private val applicationContext get() = context.applicationContext
    private val packageName get() = context.packageName
    companion object {
        // One browser at a time in this process, whatever its profile (#1467):
        // the WebView proxy override that carries an instance's route is
        // process-wide, so two browsers could not each keep their own route.
        // Concurrent browsers run in separate approval slots (#1483).
        private val occupied = AtomicBoolean()
        private val poisoned = AtomicBoolean()
        private var profileConfigured = false
        // Profiles this process has loaded besides the default one (#1467).
        // WebView keeps a loaded profile until the process ends, and only a
        // loaded profile can run service workers.
        private val loadedProfiles = linkedSetOf<String>()
        private val proxy = AbemaWebViewRoute()
        private val workers = Executors.newSingleThreadExecutor { Thread(it, "abema-approval").apply { isDaemon = true } }
        private val cleanup = Executors.newSingleThreadExecutor { Thread(it, "abema-approval-close").apply { isDaemon = true } }
        private val retained = mutableListOf<Any>()
        private fun cleanupUnconfirmed(check: String, detail: String? = null) =
            approvalEvent("CLEANUP_UNCONFIRMED", DiagnosticKey.CHECK to check, DiagnosticKey.DETAIL to detail)
        // One closed line through the core (#1316): an event and closed fields only.
        private fun approvalEvent(event: String, vararg fields: Pair<DiagnosticKey, Any?>) =
            logDiagnostic(Log.INFO, DiagnosticTag.ABEMA_APPROVAL, DiagnosticKey.EVENT to event, *fields)
        private fun approvalEvent(event: String, fields: List<DiagnosticField>) =
            logDiagnostic(Log.INFO, DiagnosticTag.ABEMA_APPROVAL, diagnosticFields(DiagnosticKey.EVENT to event) + fields)
    }
    private class Owned {
        val preparation = RoutePreparation()
        val network = AbemaApprovalNetworkOwner()
        val prepared = CountDownLatch(1)
        @Volatile var backend: AbemaAccountCleanupReceipt<RouteBackend>? = null
        @Volatile var route: RouteSession? = null
        @Volatile var routeClose: AbemaAccountCleanupReceipt<RouteSession>? = null
        @Volatile var regionCheck: AbemaApprovalRegionCheck? = null
        // The first failed check is logged as a closed constant (#275 stage 5);
        // the renewal diagnostic keeps its earlier, decisive cause.
        fun closeConfirmed(): Boolean {
            val failed: Pair<String, String?>? = try {
                when {
                    !prepared.await(APPROVAL_POLICY.preparedWaitMs, TimeUnit.MILLISECONDS) -> "PREPARED" to null
                    regionCheck?.closeConfirmed() == false -> "REGION_CHECK" to (regionCheck?.cleanupFailure ?: "UNKNOWN")
                    !(routeClose?.await() ?: (backend?.await() ?: true)) -> if (routeClose == null) "BACKEND_CLOSE" to null
                        else "ROUTE_CLOSE" to (route?.cleanupFailure ?: "UNREPORTED")
                    !preparation.cleanupConfirmed -> "PREPARATION" to null
                    !network.closeConfirmed() -> "NETWORK_SCOPE" to null
                    else -> null
                }
            } catch (_: Throwable) { "EXCEPTION" to null }
            if (failed == null) return true
            cleanupUnconfirmed(failed.first, failed.second)
            return network.refuseCleanup()
        }
    }
    private val main = Handler(Looper.getMainLooper())
    private var view: WebView? = null
    private var owned: Owned? = null
    private var sessionReset: AbemaApprovalSessionReset? = null
    // This process's WebView keeps per-instance profiles (#1467).
    private var profiles = false
    private val serviceWorkers = AbemaApprovalServiceWorkers<ServiceWorkerController>(
        controllers = ::profileServiceWorkers,
        configure = { controller, admit ->
            controller.serviceWorkerWebSettings.apply { allowFileAccess = false; allowContentAccess = false; blockNetworkLoads = true }
            controller.setServiceWorkerClient(object : ServiceWorkerClient() {
                override fun shouldInterceptRequest(resource: WebResourceRequest) = if (admit) intercept(resource) else blocked()
            })
        },
        blockNetwork = { controller, blocked -> controller.serviceWorkerWebSettings.blockNetworkLoads = blocked },
    )
    @Volatile private var active = false
    private var successful = false
    @Volatile private var ready = false
    @Volatile private var ending = false
    private var finishedAfterCleanup = false
    private var claimed = false
    private var checkPending = false
    private var loaded = false
    private var commitWatched = false
    private var committed = false
    @Volatile private var trustedEmailPage = false
    @Volatile private var emailCandidate: AbemaAccountGrant? = null
    private var automaticCandidate: AbemaAccountGrant? = null
    private val automaticReturn = AbemaApprovalAutomaticReturn()

    fun start() {
        check(Looper.myLooper() == Looper.getMainLooper())
        if (Build.VERSION.SDK_INT < 28 ||
            // Only the request's own slot (#1483): the process holding its profile.
            AbemaApprovalSlots.of(Application.getProcessName(), packageName) != request.slot || poisoned.get() ||
            !request.current(SystemClock.elapsedRealtime()) || !operationCurrent() ||
            !occupied.compareAndSet(false, true)) {
            diagnostics.refuse(Phase.ADMISSION, Reason.REFUSED)
            finishDirect(); return
        }
        claimed = true
        stall.started()
        try {
            if (!profileConfigured) {
                WebView.setDataDirectorySuffix(AbemaApprovalSlots.dataSuffix(request.slot))
                profileConfigured = true
            }
            net.fstab.tachiai.platform.web.DeveloperAccess.configureWebInspection()
            profiles = AndroidAbemaApprovalProfiles.supported()
            // The main process chose the instance's own profile; a WebView
            // without profiles cannot honor it, and the shared one is not a substitute.
            if (request.ownProfile && !profiles) { refuse(Phase.BROWSER_START, Reason.REFUSED); return }
            if (profiles && !deletePendingProfiles()) { refuse(Phase.ADMISSION, Reason.REFUSED); return }
            val browser = WebView(context)
            view = browser
            // Before anything else touches the browser (#1467).
            if (request.ownProfile) abemaApprovalProfileName(request.instanceId).let { name ->
                loadedProfiles += name
                WebViewCompat.setProfile(browser, name)
            }
            val profile = if (profiles) WebViewCompat.getProfile(browser) else null
            approvalEvent("APPROVAL_PROFILE", DiagnosticKey.KIND to if (request.ownProfile) "OWN" else "SHARED")
            browser.configureSecureSettings()
            browser.settings.blockNetworkLoads = true
            browser.settings.saveFormData = false
            browser.settings.setGeolocationEnabled(false)
            // This profile's own cookie jar; nothing reads or copies cookies between profiles.
            val cookies = profile?.cookieManager ?: CookieManager.getInstance()
            cookies.setAcceptCookie(true)
            cookies.setAcceptThirdPartyCookies(browser, false)
            browser.webViewClient = client()
            browser.webChromeClient = object : WebChromeClient() {
                override fun onConsoleMessage(message: ConsoleMessage?) = true
                override fun onPermissionRequest(permission: PermissionRequest) { permission.deny() }
                override fun onGeolocationPermissionsShowPrompt(origin: String?, callback: GeolocationPermissions.Callback?) {
                    callback?.invoke(origin, false, false)
                }
                // Default script dialogs do not inherit the secure window and
                // must not present provider text or credential prompts there.
                override fun onJsAlert(browser: WebView?, url: String?, message: String?, result: JsResult): Boolean {
                    result.cancel(); return true
                }
                override fun onJsConfirm(browser: WebView?, url: String?, message: String?, result: JsResult): Boolean {
                    result.cancel(); return true
                }
                override fun onJsBeforeUnload(browser: WebView?, url: String?, message: String?, result: JsResult): Boolean {
                    result.cancel(); return true
                }
                override fun onJsPrompt(browser: WebView?, url: String?, message: String?, defaultValue: String?, result: JsPromptResult): Boolean {
                    result.cancel(); return true
                }
                override fun onShowFileChooser(webView: WebView?, callback: android.webkit.ValueCallback<Array<android.net.Uri>>?, parameters: FileChooserParams?): Boolean {
                    callback?.onReceiveValue(null); return true
                }
            }
            browser.setDownloadListener { _, _, _, _, _ -> status(approvalText(AbemaApprovalLine.DOWNLOADS)) }
            // Every profile's service workers, not only the default profile's (#1467).
            serviceWorkers.install(profile?.serviceWorkerController ?: ServiceWorkerController.getInstance())
            onBrowser(browser)
            // Sign in again clears the browser's own profile. A pending reset of
            // the shared profile, once no remaining instance uses it (#893,
            // #1467), uses the same reset without Sign in again's status line,
            // before a user's approval. Automatic renewal never resets a profile.
            // The shared profile is slot 0's (#1483).
            val sharedPending = request.slot == 0 && !request.automaticReturn &&
                runCatching { profileResetMarker.pending() }.getOrDefault(true)
            val storage = profile?.webStorage ?: WebStorage.getInstance()
            val resets = if (request.ownProfile) listOfNotNull(storage.takeIf { request.resetBrowserSession },
                sharedStorage().takeIf { sharedPending })
                else listOfNotNull(storage.takeIf { request.resetBrowserSession || sharedPending })
            if (resets.isEmpty()) prepareRoute()
            else prepareFreshSession(resets, announce = request.resetBrowserSession,
                clearsShared = !request.ownProfile || sharedPending)
            watchOwner()
        } catch (_: Throwable) { refuse(Phase.BROWSER_START, Reason.EXCEPTION) }
    }

    // The owner watch and every intercepted request re-check the requested
    // owner (#752); unchanged store revisions keep its last matching verdict.
    private val ownerReads by lazy {
        ProviderRouteOwnerReads(providerInstanceStore(applicationContext), connectionProfileStore(applicationContext),
            { legacyProviderSettings(applicationContext) })
    }
    private fun sameOwner() = abemaRequestedOwnerCurrent(ownerReads, request.instanceId, request.ownerProof)
    // A failed re-read is not evidence that the owner changed (#635 step 3).
    private fun ownerMismatch(): Reason? = abemaOwnerMismatch(::sameOwner)
    private fun current() = !ending && ready && active && operationCurrent() && !poisoned.get() && request.current(SystemClock.elapsedRealtime())
    // WebView interception is on Chromium's worker. Protected owner reads never
    // occur in navigation, proxy-authentication or main-thread UI callbacks.
    private fun currentOnWorker(): Boolean {
        if (!current()) return false
        val mismatch = ownerMismatch()
        if (mismatch != null) {
            diagnostics.refuse(Phase.OPERATION, mismatch)
            main.post { close(false) }
        }
        return mismatch == null && current()
    }
    private val profileResetMarker by lazy {
        AbemaApprovalProfileResetMarker(java.io.File(applicationContext.noBackupFilesDir, ABEMA_APPROVAL_PROFILE_RESET_FILE))
    }
    // The shared profile: the default one, which instances that have not moved use.
    private fun sharedStorage(): WebStorage =
        (if (profiles) ProfileStore.getInstance().getProfile(Profile.DEFAULT_PROFILE_NAME)?.webStorage else null)
            ?: WebStorage.getInstance()
    // Every profile this process has loaded: the default one and each one a
    // browser used. A profile it has not loaded runs no service worker here,
    // and loading it only to configure it would also keep it from deletion.
    private fun profileServiceWorkers(): List<ServiceWorkerController> {
        val all = mutableListOf(ServiceWorkerController.getInstance())
        if (profiles) {
            val store = ProfileStore.getInstance()
            store.getProfile(Profile.DEFAULT_PROFILE_NAME)?.serviceWorkerController?.let(all::add)
            for (name in loadedProfiles.toList()) store.getProfile(name)?.serviceWorkerController?.let(all::add)
        }
        return all
    }
    // Deleted instances' own profiles (#1467), before this process's one
    // browser exists, so no browser uses them. WebView refuses to delete a
    // profile this process has loaded, so one used since the process started
    // stays marked until a later approval process deletes it. A request for a
    // deleted instance is refused rather than recreate its profile. Each slot
    // (#1483) has its own marks, for the profiles in its own data directory.
    private fun deletePendingProfiles(): Boolean {
        val deletions = AndroidAbemaApprovalProfiles.deletions(applicationContext, request.slot)
        val pending = runCatching { deletions.pending() }.getOrNull() ?: return !request.ownProfile
        if (request.instanceId in pending) return false
        if (pending.isEmpty()) return true
        val store = ProfileStore.getInstance()
        var deleted = 0
        for (instance in pending) {
            // False: there was no such profile, which is as good as deleted.
            val gone = runCatching { store.deleteProfile(abemaApprovalProfileName(instance)); true }.getOrDefault(false)
            if (gone && runCatching { deletions.clear(instance) }.getOrDefault(false)) deleted++
        }
        approvalEvent("APPROVAL_PROFILES_DELETED", DiagnosticKey.COUNT to deleted)
        return true
    }
    private fun deleteEach(storages: List<WebStorage>, done: () -> Unit) {
        if (storages.isEmpty()) { done(); return }
        // A later deletion that throws never reports completion; the reset's deadline ends the browser.
        WebStorageCompat.deleteBrowsingData(storages.first(), Runnable {
            runCatching { deleteEach(storages.drop(1), done) }
        })
    }
    private fun prepareFreshSession(storages: List<WebStorage>, announce: Boolean, clearsShared: Boolean) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)) {
            // A pending reset cannot complete here; it stays for a later WebView.
            if (!announce) { prepareRoute(); return }
            status(approvalText(AbemaApprovalLine.FRESH_SIGN_IN_UNAVAILABLE))
            return
        }
        if (announce) status(approvalText(AbemaApprovalLine.CLEARING))
        val began = SystemClock.elapsedRealtime()
        fun eligible() = !ending && request.current(SystemClock.elapsedRealtime()) &&
            SystemClock.elapsedRealtime() - began in 0 until APPROVAL_POLICY.sessionResetMs
        val timeout = Runnable { if (!ending) close(false) }
        val reset = AbemaApprovalSessionReset(
            supported = { true },
            deleteBrowsingData = { done -> deleteEach(storages, done) },
            canContinue = ::eligible,
            completed = { cleared -> main.post completion@{
                main.removeCallbacks(timeout)
                if (ending) return@completion
                if (!cleared || !eligible()) { close(false); return@completion }
                workers.execute {
                    // The shared profile is cleared, so no deleted instance's login remains (#893).
                    if (clearsShared) runCatching { profileResetMarker.clear() }
                    val matches = runCatching(::sameOwner).getOrDefault(false)
                    main.post ownership@{
                        if (ending) return@ownership
                        if (!matches || !eligible() || sessionReset?.completionConfirmed != true) { close(false); return@ownership }
                        approvalEvent("BROWSER_SESSION_RESET_CONFIRMED")
                        prepareRoute()
                    }
                }
            } }, cleanupWaitMs = APPROVAL_POLICY.sessionResetMs,
        )
        sessionReset = reset // Retain before dispatch or any owner-check callback.
        main.postDelayed(timeout, APPROVAL_POLICY.sessionResetMs)
        workers.execute {
            val matches = runCatching(::sameOwner).getOrDefault(false)
            main.post {
                if (ending) return@post
                if (!matches || !eligible()) { close(false); return@post }
                reset.begin()
            }
        }
    }
    private fun prepareRoute() {
        val handle = Owned(); owned = handle
        main.postDelayed({ if (!ending && !ready) refuse(Phase.ROUTE, Reason.DEADLINE) }, ROUTE_STARTUP_LIMITS.startupDeadlineMs)
        workers.execute {
            var valid = false
            try {
                if (ending || !request.current(SystemClock.elapsedRealtime())) return@execute
                val owner = captureAbemaCatalogRouteOwner(request.instanceId,
                    { providerInstanceStore(applicationContext).read { legacyProviderSettings(applicationContext) } },
                    { connectionProfileStore(applicationContext).snapshot(it) }, request.ownerProof)
                check(owner.proof() == request.ownerProof)
                check((owner.profile == null) == (owner.instance.setup.route?.mode == SourceRouteMode.SYSTEM))
                if (BuildConfig.LOCAL_INSPECTION) Log.i("TachiaiInspect", "ABEMA_ROUTE mode=${owner.instance.setup.route?.mode?.name} " +
                    "kind=${owner.profile?.kind?.id ?: "SYSTEM"} " +
                    "windscribeNamed=${owner.instance.setup.route?.connectionName?.contains("windscribe", ignoreCase = true) == true}")
                val egress = networkEgressFactory?.let { handle.network.create(it) }
                val ownBackend: (RouteBackend) -> RouteBackend = { backend ->
                    val receipt = AbemaAccountCleanupReceipt(backend, RouteBackend::close, APPROVAL_ROUTE_CLEANUP_MS)
                    handle.backend = receipt
                    object : RouteBackend {
                        override val proxyPort get() = backend.proxyPort
                        override fun close() { check(receipt.await()) }
                    }
                }
                handle.route = if (egress == null) RouteSession.createAbemaApprovalBrowser(owner.profile,
                    handle.preparation, ownBackend = ownBackend)
                else RouteSession.createBoundAbemaApprovalBrowser(owner.profile, egress,
                    handle.preparation, ownBackend = ownBackend)
                handle.routeClose = AbemaAccountCleanupReceipt(checkNotNull(handle.route), RouteSession::close, APPROVAL_ROUTE_CLEANUP_MS)
                handle.regionCheck = AbemaApprovalRegionCheck(checkNotNull(handle.route), ::currentOnWorker,
                    SystemClock::elapsedRealtime, request.deadlineElapsedMs)
                valid = !ending && request.current(SystemClock.elapsedRealtime()) && sameOwner()
            } catch (error: Throwable) {
                diagnostics.refuse(Phase.ROUTE, Reason.ROUTE_PREPARATION, transport = providerTransportEvidence(error))
                valid = false
            }
            finally {
                handle.prepared.countDown()
                main.post {
                    if (ending) return@post
                    if (!valid) { refuse(Phase.ROUTE, Reason.REFUSED); return@post }
                    proxy.install(checkNotNull(handle.route), onComplete = { applied ->
                        if (ending) return@install
                        if (!applied || !request.current(SystemClock.elapsedRealtime())) { refuse(Phase.PROXY, Reason.PROXY_REFUSED); return@install }
                        ready = true
                        approvalEvent("APPROVAL_ROUTE_PROXY_APPLIED"); observed(AbemaApprovalObservation.ROUTE_APPLIED)
                        if (active) resumeBrowser()
                        status(approvalText(abemaApprovalInstructionLine(request.automaticReturn, request.emailNonce != null)))
                    })
                }
            }
        }
    }
    private fun watchOwner() {
        if (ending) return
        if (!request.current(SystemClock.elapsedRealtime())) { refuse(Phase.LIFETIME, Reason.DEADLINE); return }
        if (!operationCurrent()) { refuse(Phase.OPERATION, Reason.CANCELLED); return }
        if (!checkPending) {
            checkPending = true
            workers.execute {
                val mismatch = ownerMismatch()
                logStoreReadStats()
                main.post { checkPending = false; if (mismatch != null) refuse(Phase.OPERATION, mismatch) }
            }
        }
        main.postDelayed(::watchOwner, APPROVAL_POLICY.ownerWatchMs)
    }
    private fun client() = object : WebViewClient() {
        override fun onPageStarted(browser: WebView, url: String?, favicon: android.graphics.Bitmap?) {
            pageEvent(SignInTextEvent.LOAD_STARTED)
            approvalEvent("PAGE_STARTED"); observed(AbemaApprovalObservation.PAGE_STARTED)
            stall.page(AbemaRenewalStallRecord.Page.STARTED)
            watchCommit()
            trustedEmailPage = request.emailNonce != null && url?.let(AbemaApprovalBrowserPolicy::trustedEmailPage) == true
            if (!current() || url == null || !AbemaApprovalBrowserPolicy.allowedNavigation(url)) refuse(Phase.PAGE, Reason.NAVIGATION_REFUSED)
        }
        override fun onPageCommitVisible(browser: WebView, url: String?) {
            approvalEvent("PAGE_COMMITTED"); observed(AbemaApprovalObservation.PAGE_COMMITTED)
            stall.page(AbemaRenewalStallRecord.Page.COMMITTED)
            committed = true
            if (!current() || url == null || !AbemaApprovalBrowserPolicy.allowedNavigation(url)) refuse(Phase.PAGE, Reason.NAVIGATION_REFUSED)
        }
        override fun onPageFinished(browser: WebView, url: String?) {
            pageEvent(SignInTextEvent.LOADED)
            approvalEvent("PAGE_FINISHED"); stall.page(AbemaRenewalStallRecord.Page.FINISHED)
        }
        override fun onScaleChanged(browser: WebView, oldScale: Float, newScale: Float) {
            if (oldScale != newScale) pageEvent(SignInTextEvent.MOVED)
        }
        override fun shouldOverrideUrlLoading(browser: WebView, resource: WebResourceRequest): Boolean {
            val refused = !current() || !AbemaApprovalBrowserPolicy.allowedNavigation(resource.url.toString())
            if (refused && current()) status(approvalText(AbemaApprovalLine.DESTINATION))
            return refused
        }
        override fun shouldInterceptRequest(browser: WebView, resource: WebResourceRequest) = intercept(resource)
        override fun onReceivedSslError(browser: WebView, handler: SslErrorHandler, error: android.net.http.SslError) {
            approvalEvent("TLS_ERROR_REFUSED"); observed(AbemaApprovalObservation.TLS_REFUSED)
            handler.cancel(); refuse(Phase.PAGE, Reason.TLS_REFUSED)
        }
        override fun onReceivedHttpAuthRequest(browser: WebView, handler: HttpAuthHandler, host: String, realm: String) {
            val route = owned?.route
            if (current() && route?.matchesProxyChallenge(host, realm) == true) {
                approvalEvent("APPROVAL_ROUTE_PROXY_AUTH_ACCEPTED")
                handler.proceed(route.proxyUsername, route.proxyPassword)
            } else { approvalEvent("HTTP_AUTH_REFUSED"); handler.cancel() }
        }
        override fun onReceivedError(browser: WebView, resource: WebResourceRequest, error: WebResourceError) {
            observed(AbemaApprovalObservation.NETWORK_ERROR)
            stall.error(stallKind(resource))
            inspectResource("NETWORK_ERROR", resource, error.errorCode.coerceIn(-16, 0))
            if (request.automaticReturn && !ending && fatalAutomaticResource(resource)) { refuse(Phase.PAGE, Reason.NETWORK_ERROR); return }
            if (resource.url.host == AbemaApprovalBrowserPolicy.GATEWAY_HOST)
                approvalEvent("GATEWAY_NETWORK_ERROR", DiagnosticKey.CODE to error.errorCode.coerceIn(-16, 0))
            if (resource.isForMainFrame) {
                approvalEvent("MAIN_FRAME_NETWORK_ERROR", DiagnosticKey.CODE to error.errorCode.coerceIn(-16, 0))
                status(approvalText(AbemaApprovalLine.NETWORK))
            }
        }
        override fun onReceivedHttpError(browser: WebView, resource: WebResourceRequest, response: WebResourceResponse) {
            observed(AbemaApprovalObservation.HTTP_ERROR)
            stall.error(stallKind(resource))
            inspectResource("HTTP_ERROR", resource, response.statusCode.coerceIn(100, 599))
            if (request.automaticReturn && !ending && fatalAutomaticResource(resource)) { refuse(Phase.PAGE, Reason.HTTP_ERROR); return }
            if (resource.url.host == AbemaApprovalBrowserPolicy.GATEWAY_HOST)
                approvalEvent("GATEWAY_HTTP_ERROR_${response.statusCode.coerceIn(100, 599)}")
            if (resource.isForMainFrame) {
                approvalEvent("MAIN_FRAME_HTTP_${response.statusCode.coerceIn(100, 599)}")
                status(approvalText(AbemaApprovalLine.HTTP))
            }
        }
        override fun onRenderProcessGone(browser: WebView, detail: RenderProcessGoneDetail): Boolean {
            // A false crash flag means the system killed the renderer, usually for memory.
            approvalEvent("RENDERER_GONE", DiagnosticKey.CRASHED to detail.didCrash())
            observed(AbemaApprovalObservation.RENDERER_GONE)
            refuse(Phase.PAGE, Reason.RENDERER_GONE); return true
        }
    }
    private fun allowed(resource: WebResourceRequest) = if (resource.isForMainFrame)
        AbemaApprovalBrowserPolicy.allowedNavigation(resource.url.toString())
        else AbemaApprovalBrowserPolicy.allowedResource(resource.url.toString(), resource.method)
    private fun fatalAutomaticResource(resource: WebResourceRequest): Boolean {
        return abemaAutomaticReturnFatalResource(resource.isForMainFrame, resource.url.toString(),
            resource.method, trustedEmailPage, emailCandidate?.userId)
    }
    // The shared core's classification (#1553).
    private fun stallKind(resource: WebResourceRequest) = AbemaRenewalStallRecord.Kind.valueOf(
        abemaApprovalStallKind(resource.isForMainFrame, resource.url.host).name)
    private fun intercept(resource: WebResourceRequest): WebResourceResponse? {
        if (!allowed(resource)) {
            inspectResource("POLICY_REFUSED", resource)
            stall.admission(stallKind(resource), AbemaRenewalStallRecord.Admission.POLICY_REFUSED)
            if (resource.url.host == AbemaApprovalBrowserPolicy.GATEWAY_HOST) approvalEvent("GATEWAY_RESOURCE_REFUSED")
            return blocked()
        }
        if (!currentOnWorker()) {
            stall.admission(stallKind(resource), AbemaRenewalStallRecord.Admission.INACTIVE_REFUSED)
            return blocked()
        }
        stall.admission(stallKind(resource), AbemaRenewalStallRecord.Admission.ADMITTED)
        if (resource.url.host == AbemaApprovalBrowserPolicy.GATEWAY_HOST)
            approvalEvent("GATEWAY_RESOURCE_ADMITTED")
        if (resource.isForMainFrame) approvalEvent("MAIN_FRAME_REQUEST_ADMITTED")
        if (request.emailNonce != null && trustedEmailPage && abemaEmailRegistrationId(resource.url.toString()) != null) {
            val origins = resource.requestHeaders.filterKeys { it.equals("Origin", true) }.values.toList()
            if (coreUrl { abemaEmailRequestOriginsAllowed(origins) }) {
                val candidate = parseAbemaEmailCandidate(resource.url.toString(), resource.method,
                    resource.requestHeaders, System.currentTimeMillis())
                val admitted = currentOnWorker()
                if (admitted && trustedEmailPage) {
                    if (request.automaticReturn) {
                        // Worker owner checks occur outside this monitor. Only
                        // scalar admission and the first candidate are captured
                        // here, so parallel identical requests cannot replace it.
                        val queued = synchronized(automaticReturn) {
                            if (automaticReturn.queue(current(), trustedEmailPage, candidate != null)) {
                                emailCandidate = candidate
                                true
                            } else false
                        }
                        if (!queued) return null
                        observed(AbemaApprovalObservation.CANDIDATE_CAPTURED)
                        if (!main.post {
                            val accepted = synchronized(automaticReturn) {
                                automaticReturn.claim(current(), trustedEmailPage, candidate != null && emailCandidate === candidate)
                                    .also { if (it) automaticCandidate = candidate }
                            }
                            if (!accepted) diagnostics.refuse(Phase.CANDIDATE, Reason.CANDIDATE_INVALID)
                            close(accepted)
                        }) automaticReturn.cancel()
                    } else emailCandidate = candidate
                }
            }
        }
        if (resource.url.host !in AbemaApprovalBrowserPolicy.REGION_HOSTS) return null
        val origins = resource.requestHeaders.filterKeys { it.equals("Origin", true) }.values.toList()
        // Credentials or several origins end the approval here; one origin
        // other than an account page is the check's own refusal.
        val credentialFree = coreUrl {
            abemaApprovalRegionRequestAllowed(resource.url.toString(), resource.requestHeaders.keys.toList(), emptyList())
        }
        if (origins.size > 1 || !credentialFree) {
            diagnostics.refuse(Phase.REGION, Reason.REFUSED)
            main.post { close(false) }
            return blocked()
        }
        approvalEvent(if (resource.url.host == AbemaApprovalBrowserPolicy.REGION_HOST)
            "REGION_RESOURCE_GLOBAL" else "REGION_RESOURCE_LINEAR")
        stall.regionStarted()
        val result = try { owned?.regionCheck?.check(origins.singleOrNull(), resource.url.toString()) }
            finally { stall.regionEnded() }
        if (!currentOnWorker()) return blocked()
        return when (result) {
            is AbemaApprovalRegionResult.Reply -> {
                // The shared core's reading of the reply the check admitted (#1553).
                val reply = abemaApprovalRegionReply(result.status, result.headers.values.toList())
                approvalEvent(when (reply) {
                    AbemaApprovalRegionReply.ALLOWED -> "REGION_HTTP_200"
                    AbemaApprovalRegionReply.REJECTED -> "REGION_HTTP_403"
                    else -> "REGION_HTTP_OTHER"
                })
                if (reply == AbemaApprovalRegionReply.ALLOWED) observed(AbemaApprovalObservation.REGION_ALLOWED)
                if (reply == AbemaApprovalRegionReply.REJECTED) observed(AbemaApprovalObservation.REGION_REJECTED)
                if (reply == AbemaApprovalRegionReply.REJECTED) main.post {
                    if (request.automaticReturn) refuse(Phase.REGION, Reason.REGION_REJECTED)
                    else if (current()) status(approvalText(AbemaApprovalLine.REGION))
                }
                WebResourceResponse("text/plain", "UTF-8", result.status, "Provider region response",
                    result.headers, ByteArrayInputStream(ByteArray(0)))
            }
            is AbemaApprovalRegionResult.Failure -> {
                approvalEvent("REGION_FAILURE_${result.category.name}")
                diagnostics.refuse(Phase.REGION, Reason.REGION_FAILURE, region = result.category)
                main.post { close(false) }
                blocked()
            }
            null -> {
                diagnostics.refuse(Phase.REGION, Reason.REGION_FAILURE)
                main.post { close(false) }
                blocked()
            }
        }
    }
    // Host only: paths, queries, headers, bodies and credentials stay out of logcat.
    private fun inspectResource(event: String, resource: WebResourceRequest, code: Int = 0) {
        if (!BuildConfig.LOCAL_INSPECTION) return
        val host = resource.url.host.orEmpty().takeIf {
            it.length in 1..253 && it.matches(Regex("[A-Za-z0-9.-]+"))
        } ?: "OTHER"
        Log.i("TachiaiInspect", "$event host=$host main=${resource.isForMainFrame} code=$code")
    }
    // Armed once, at the first page start of an automatic renewal. close()
    // removes the pending callback with every other main-thread callback.
    private fun watchCommit() {
        if (commitWatched || committed || ending) return
        val armed = SystemClock.elapsedRealtime()
        val delay = abemaAutomaticCommitDelayMs(request.automaticReturn, armed, request.deadlineElapsedMs) ?: return
        commitWatched = true
        main.postDelayed({
            if (ending || committed) return@postDelayed
            approvalEvent("PAGE_COMMIT_TIMEOUT")
            // The page's state, then one line per request kind (#1320).
            stall.lines(armed + delay).forEach { approvalEvent("PAGE_COMMIT_STALL", it) }
            refuse(Phase.PAGE, Reason.DEADLINE)
        }, delay)
    }
    private fun blocked() = WebResourceResponse("text/plain", "UTF-8", 403, "Unavailable", emptyMap(), ByteArrayInputStream(ByteArray(0)))
    private fun resumeBrowser() {
        if (!current()) return
        view?.settings?.blockNetworkLoads = false
        serviceWorkers.resume()
        view?.onResume(); view?.resumeTimers()
        if (!loaded) { loaded = true; view?.loadUrl(request.verificationUri) }
        if (request.automaticReturn) status(approvalText(AbemaApprovalLine.INSTRUCTIONS_AUTOMATIC))
    }
    fun resume() {
        if (!claimed || ending || finishedAfterCleanup) return
        active = true
        if (ready && !ending) {
            workers.execute {
                val mismatch = ownerMismatch()
                main.post { if (mismatch == null && current()) resumeBrowser() else if (!ending) refuse(Phase.OPERATION, mismatch ?: Reason.OWNER_CHANGED) }
            }
        }
    }
    fun pause() {
        active = false
        // A rejected or completed host must not pause another owner's
        // process-wide WebView timers or service-worker network access.
        if (!claimed || ending || finishedAfterCleanup) return
        view?.settings?.blockNetworkLoads = true
        view?.stopLoading(); view?.onPause(); view?.pauseTimers()
        if (profileConfigured) serviceWorkers.pause()
    }
    fun close(returnRequested: Boolean) {
        if (!returnRequested) automaticReturn.cancel()
        if (ending || !claimed) return
        diagnostics.retireCause()
        ending = true; ready = false
        trustedEmailPage = false
        main.removeCallbacksAndMessages(null)
        val handle = owned
        val reset = sessionReset
        reset?.cancel()
        val browser = view
        var destroyed = true
        try {
            handle?.network?.cancel()
            handle?.preparation?.cancel()
            handle?.regionCheck?.cancel()
            browser?.settings?.blockNetworkLoads = true
            browser?.stopLoading(); browser?.onPause(); browser?.pauseTimers(); browser?.destroy()
            if (profileConfigured) serviceWorkers.close()
            view = null
        } catch (_: Throwable) { destroyed = false }
        fun unconfirmed(check: String) {
            cleanupUnconfirmed(check)
            observed(AbemaApprovalObservation.CLEANUP_UNCONFIRMED)
            poisoned.set(true)
            synchronized(retained) { retained.addAll(listOfNotNull(handle, browser, reset)) }
            finishDirect()
        }
        if (!destroyed) { unconfirmed("DESTROY"); return }
        val clearDeadline = Runnable { if (!finishedAfterCleanup) unconfirmed("CLEAR_DEADLINE") }
        main.postDelayed(clearDeadline, APPROVAL_CLEAR_DEADLINE_MS)
        proxy.clear {
            cleanup.execute {
                val resetConfirmed = runCatching { reset?.awaitCleanup() != false }.getOrDefault(false)
                val routeConfirmed = runCatching { handle?.closeConfirmed() != false }.getOrDefault(false)
                val confirmed = resetConfirmed && routeConfirmed
                main.post {
                    if (finishedAfterCleanup) return@post
                    main.removeCallbacks(clearDeadline)
                    if (!confirmed || poisoned.get()) {
                        // A failed route check already logged its own check.
                        unconfirmed(if (!resetConfirmed) "SESSION_RESET" else if (!routeConfirmed) "ROUTE" else "POISONED")
                        return@post
                    }
                    observed(AbemaApprovalObservation.CLEANUP_CONFIRMED)
                    occupied.set(false)
                    val returning = returnRequested && loaded && request.current(SystemClock.elapsedRealtime()) &&
                        (!request.automaticReturn || automaticReturn.deliveryAllowed(confirmed))
                    val nonce = request.emailNonce
                    val candidate = if (request.automaticReturn) automaticCandidate else emailCandidate
                    automaticCandidate = null
                    emailCandidate = null
                    if (returning && nonce != null && candidate != null) {
                        status(approvalText(AbemaApprovalLine.RETURNING))
                        AndroidAbemaEmailGrantHandoffClient(applicationContext).deliver(nonce, request.instanceId,
                            request.ownerProof, request.deadlineElapsedMs, candidate) { delivered ->
                            if (delivered && (!request.automaticReturn || !finishedAfterCleanup &&
                                request.current(SystemClock.elapsedRealtime()) && automaticReturn.deliveryAllowed(confirmed))) successful = true
                            finishDirect()
                        }
                    } else {
                        if (returning && nonce == null) successful = true
                        finishDirect()
                    }
                }
            }
        }
    }
    private fun finishDirect() {
        if (finishedAfterCleanup) return
        if (!successful) diagnostics.refuse(Phase.CANDIDATE, Reason.CANDIDATE_MISSING)
        if (diagnostics.snapshot().cleanup == AbemaRenewalDiagnostic.Cleanup.UNOBSERVED) diagnostics.cleanup(true)
        val diagnostic = diagnostics.freeze()
        // Closed constants only; no URL, identity, nonce or grant reaches this line.
        logDiagnostic(Log.INFO, DiagnosticTag.ABEMA_APPROVAL, diagnosticFields(DiagnosticKey.EVENT to "APPROVAL_END",
            DiagnosticKey.AUTOMATIC to request.automaticReturn, DiagnosticKey.SUCCESS to successful) + diagnostic.diagnosticFields())
        automaticReturn.cancel(); automaticCandidate = null; emailCandidate = null
        trustedEmailPage = false; finishedAfterCleanup = true
        completed(successful)
    }
    private fun refuse(phase: Phase, reason: Reason) { diagnostics.refuse(phase, reason); close(false) }
    private fun observed(value: AbemaApprovalObservation) {
        when (value) {
            AbemaApprovalObservation.ROUTE_APPLIED -> diagnostics.progress(Progress.ROUTE_APPLIED)
            AbemaApprovalObservation.PAGE_STARTED -> diagnostics.progress(Progress.PAGE_STARTED)
            AbemaApprovalObservation.PAGE_COMMITTED -> diagnostics.progress(Progress.PAGE_COMMITTED)
            AbemaApprovalObservation.REGION_ALLOWED -> diagnostics.progress(Progress.REGION_ALLOWED)
            AbemaApprovalObservation.CANDIDATE_CAPTURED -> diagnostics.progress(Progress.CANDIDATE_CAPTURED)
            AbemaApprovalObservation.CLEANUP_CONFIRMED -> diagnostics.cleanup(true)
            AbemaApprovalObservation.CLEANUP_UNCONFIRMED -> {
                diagnostics.refuse(Phase.CLEANUP, Reason.CLEANUP_REFUSED)
                diagnostics.cleanup(false)
            }
            else -> Unit // A nonfatal resource error is not a decisive refusal.
        }
        runCatching { observation(value) }
    }
}

// A leased route's close waits for the ordinary-process owner's confirmation,
// up to one lease IPC deadline (#275 stage 4); a local device closes at once.
// The margins are the shared core's (#1553).
private val APPROVAL_POLICY = abemaApprovalPolicy()
internal val APPROVAL_ROUTE_CLEANUP_MS = RouteLeaseIpc.IPC_MS + APPROVAL_POLICY.routeCleanupExtraMs
internal val APPROVAL_CLEAR_DEADLINE_MS = APPROVAL_ROUTE_CLEANUP_MS + APPROVAL_POLICY.clearExtraMs
