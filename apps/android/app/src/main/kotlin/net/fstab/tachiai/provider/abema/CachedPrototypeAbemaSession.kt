package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.platform.diagnostics.diagnosticFields
import net.fstab.tachiai.core.DiagnosticField
import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.net.http.SslError
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Base64
import android.util.Log
import android.view.View
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.HttpAuthHandler
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.media3.common.C
import androidx.media3.common.DrmInitData
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.CookieHandler
import java.net.URI
import java.net.URL
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import net.fstab.tachiai.platform.media.BoundedDashManifestParser
import net.fstab.tachiai.platform.media.BoundedMediaRequests
import net.fstab.tachiai.platform.media.BoundedNativeDashPlayer
import net.fstab.tachiai.platform.media.DASH_MANIFEST
import net.fstab.tachiai.platform.media.NativeLiveSegmentCache
import net.fstab.tachiai.platform.media.DeclaredDashMediaPolicy
import net.fstab.tachiai.platform.media.DashManifestLoads
import net.fstab.tachiai.platform.media.DashManifestPolicyEvent
import net.fstab.tachiai.platform.media.NativeDashEvent
import net.fstab.tachiai.platform.media.NativeDashManifestShape
import net.fstab.tachiai.platform.media.nativeDashManifestShape
import net.fstab.tachiai.platform.media.NativePairMember
import net.fstab.tachiai.platform.media.NativePlaybackBudget
import net.fstab.tachiai.platform.media.NativeMediaEvent
import net.fstab.tachiai.platform.media.NativeFailureStage
import net.fstab.tachiai.platform.media.NativeMediaRequestException
import net.fstab.tachiai.platform.media.NativeMediaRequestFailure
import net.fstab.tachiai.platform.media.PrototypeFeedEvent
import net.fstab.tachiai.platform.media.PrototypeFeedSession
import net.fstab.tachiai.platform.media.awaitOpaqueResponse
import net.fstab.tachiai.platform.media.closePlayer
import net.fstab.tachiai.platform.media.standardClearKeyLicense
import net.fstab.tachiai.platform.network.RouteSession
import net.fstab.tachiai.platform.web.configureSecureSettings
import net.fstab.tachiai.presentation.PrototypeFeedFailure
import net.fstab.tachiai.presentation.PrototypeFeedFailureLatch
import net.fstab.tachiai.presentation.PrototypeFailureReason
import net.fstab.tachiai.presentation.failureHttpStatus
import net.fstab.tachiai.presentation.feedReason
import net.fstab.tachiai.presentation.providerMedia
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.DiagnosticTag
import net.fstab.tachiai.core.ProviderMediaEvent
import net.fstab.tachiai.core.abemaSetupRequestEvent
import net.fstab.tachiai.provider.catalog.CatalogResource
import net.fstab.tachiai.provider.abema.account.AndroidAbemaAccountAccessClient
import net.fstab.tachiai.provider.abema.account.AbemaAccountAccessIpc
import net.fstab.tachiai.provider.abema.account.AbemaAccountCheckStats
import net.fstab.tachiai.provider.abema.account.logAbemaCheckStats
import net.fstab.tachiai.provider.abema.account.AbemaAccountException
import net.fstab.tachiai.provider.abema.account.AbemaAccountFailure
import net.fstab.tachiai.provider.abema.account.AbemaSubscriptionProfileResult
import net.fstab.tachiai.provider.abema.account.AbemaChaseFieldState
import org.json.JSONObject
import org.json.JSONTokener
import javax.net.ssl.HttpsURLConnection
import net.fstab.tachiai.platform.diagnostics.OperationStats
import net.fstab.tachiai.platform.diagnostics.logDiagnostic
import net.fstab.tachiai.platform.diagnostics.ViewerMainSteps
import net.fstab.tachiai.platform.diagnostics.FailureReporter
import net.fstab.tachiai.platform.diagnostics.FailureCategory
import net.fstab.tachiai.platform.diagnostics.FailureStage
import net.fstab.tachiai.platform.diagnostics.nativeObserver
import net.fstab.tachiai.platform.diagnostics.nativeTransportObserver

// Minimal app-owned bootstrap, not a provider player page. Each slot owns its
// unchanged cached helper, instance account lease and fresh one-exchange CDM.
// Historical page-backed PrototypeAbemaSession remains a separate example.
@UnstableApi
internal class CachedPrototypeAbemaSession(
    context: Context,
    private val replay: Boolean,
    private val active: () -> Boolean,
    private val onEvent: (PrototypeFeedEvent) -> Unit,
    private val route: RouteSession? = null,
    private val diagnostics: FailureReporter = FailureReporter.NONE,
    private val onHelperCreated: (CachedAbemaHelperCleanup) -> Unit = {},
    private val onCleanupChanged: () -> Unit = {},
    private val episodeResource: CatalogResource? = null,
    private val ownership: AbemaEpisodePlaybackOwnership? = null,
    private val channelResource: CatalogResource? = null,
    private val slotResource: CatalogResource? = null,
    private val onSlotSourceDiagnostic: ((AbemaSlotSourceDiagnostic) -> Unit)? = null,
    private val manifestOnlySlot: AbemaSlotRequest? = null,
    private val onManifestOnlyPrepared: ((AbemaInitialManifestSnapshot) -> Unit)? = null,
    private val observeChannelPreparation: Boolean = false,
    private val observeModernChannelContext: Boolean = false,
    private val continuousSlotPlayback: Boolean = false,
    private val requireSavedAccount: Boolean = false,
    // Historical guest live playback has no account/resource owner, but still
    // belongs to the viewer's immutable provider route scope.
    private val routeOwnership: AbemaEpisodePlaybackOwnership? = null,
    private val cleanupExecutor: Executor = transportCleanupWorkers,
    // #598 stage 1: run the unchanged helper in a JavaScriptSandbox isolate
    // instead of this WebView. Development builds only, until parity.
    useIsolateHelper: Boolean = false,
) : PrototypeFeedSession {
    companion object {
        private val accountCleanup = Executors.newFixedThreadPool(2) { task ->
            Thread(task, "abema-playback-account-release").apply { isDaemon = true }
        }
        private val transportCleanupWorkers = ThreadPoolExecutor(2, 2, 0, TimeUnit.MILLISECONDS,
            ArrayBlockingQueue(32), { task -> Thread(task, "abema-playback-transport-release").apply { isDaemon = true } })
    }
    init {
        require(episodeResource == null || replay && supportedConfiguredAbemaEpisode(episodeResource) && route != null && ownership != null)
        require(channelResource == null || !replay && episodeResource == null && supportedConfiguredAbemaChannel(channelResource) && route != null && ownership != null)
        require(slotResource == null || replay && episodeResource == null && channelResource == null &&
            supportedConfiguredAbemaSlot(slotResource) && route != null && ownership != null)
        require(episodeResource != null || channelResource != null || slotResource != null || ownership == null)
        require((manifestOnlySlot == null) == (onManifestOnlyPrepared == null))
        require(manifestOnlySlot == null || channelResource != null && !replay &&
            episodeResource == null && slotResource == null && channelResource.identity == manifestOnlySlot.channelId)
        require(!observeChannelPreparation || manifestOnlySlot != null)
        require(!observeModernChannelContext || observeChannelPreparation && manifestOnlySlot != null)
        require(!continuousSlotPlayback || slotResource != null && manifestOnlySlot == null &&
            !observeChannelPreparation && !observeModernChannelContext)
        require(!requireSavedAccount || ownership != null)
        require(routeOwnership == null || route != null)
    }
    private val initialManifest = manifestOnlySlot?.let(::AbemaInitialManifestObservation)
    private val helperPreparationEvidence = AbemaChannelPreparationEvidence()
    private val nativePreparationEvidence = AbemaNativePreparationEvidence()
    val nativePreparationDiagnostic get() = nativePreparationEvidence.snapshot(
        sourcePending.get()?.isDone == false, pending.get()?.isDone == false)
    val helperPreparationDiagnostic get() = helperPreparationEvidence.snapshot
    val channelPreparationDiagnostic get() = helperPreparationDiagnostic.takeIf { observeChannelPreparation }
    @Volatile var nativeReadinessDeadlineReached: Boolean = false
        private set
    private val episodeId get() = episodeResource?.identity ?: "394-72_s10_p8529"
    private val channelId get() = if (slotLinearAdmission.linearSelected) slotChannelId else channelResource?.identity ?: "abema-news"
    private val effectiveReplay get() = replay && !slotLinearAdmission.linearSelected
    private val modernChannelPreparation get() = observeModernChannelContext ||
        continuousSlotPlayback && accountStatus == AbemaAccountAccessIpc.Status.ACCOUNT
    private val slotChannelId get() = checkNotNull(slotResource).identity.substringBefore('/')
    private val slotId get() = checkNotNull(slotResource).identity.substringAfter('/')
    private val application = context.applicationContext
    private val isolateHelper = if (useIsolateHelper) AbemaIsolateHelperHost(application, ::record) else null
    private val handler = Handler(Looper.getMainLooper())
    private val worker: CachedCleanupWorker = CachedCleanupWorker(Executors.newSingleThreadExecutor()) {
        finishTransportCleanup(); onCleanupChanged()
    }
    // Prepares bundles and starts the host while the worker acquires the saved
    // account (#603). The account result then reaches that host once.
    private val hostWorker: CachedCleanupWorker = CachedCleanupWorker(Executors.newSingleThreadExecutor()) {
        finishTransportCleanup(); onCleanupChanged()
    }
    private val deferredAccount = AbemaDeferredAccount()
    // Kotlin reads the page's provider answers with the shared core (#1300).
    // The slot authority it handed the page, for the slot read; memory only.
    @Volatile private var bootstrapSlotAccount: AbemaBootstrapSlotAccount? = null
    private var bootstrapDriver: AbemaBootstrapDriver? = null
    // A deferred host waits for its account without a provider-wait status.
    @Volatile private var awaitingAccount = false
    private var hostReadyRecorded = false
    private val transportFinalizing = AtomicBoolean()
    private val transportFinalized = AtomicBoolean()
    private val transportCancellationPending = AtomicBoolean()
    private val cleanupSetupComplete = AtomicBoolean()
    private val helperFinalized = AtomicBoolean()
    private val accountCleanupPending = AtomicBoolean()
    private val slotProfileCleanupPending = AtomicBoolean()
    private val slotProfile = AtomicReference<AbemaBorrowedSlotProfile?>()
    private val slotPremiumScope = AtomicReference<AbemaSlotAuthorityScope?>()
    private val slotPremiumReceipt = AtomicReference<AbemaSlotAuthorityReceipt?>()
    private val slotChaseScope = AtomicReference<AbemaSlotAuthorityScope?>()
    private val slotChaseReceipt = AtomicReference<AbemaSlotAuthorityReceipt?>()
    private val slotChaseAdmission = AbemaSlotChaseAdmission { slotChaseCandidateCurrent(revision.get()) }
    private val slotLinearAdmission = AbemaSlotLinearAdmission(continuousSlotPlayback)
    val resolvedSlotLinear get() = slotLinearAdmission.linearSelected
    private val slotChaseTimelineAccepted = AtomicBoolean()
    private val accountAdmitted = AtomicBoolean()
    private val accountClient = AtomicReference<AndroidAbemaAccountAccessClient?>()
    @Volatile var accountStatus: AbemaAccountAccessIpc.Status? = null
        private set
    private val accountLock = Any()
    private val privateInitialization = AtomicReference<ByteArray?>()
    val cleanupPending get() = worker.pending || hostWorker.pending || accountCleanupPending.get() || slotProfileCleanupPending.get() ||
        transportCancellationPending.get() || nativeCleanup?.pending == true ||
        (closed.get() && (!transportFinalized.get() || !helperFinalized.get()))
    private val transportCleanup = net.fstab.tachiai.platform.media.NativeCleanupReceipt { failCleanup(CachedCleanupPart.TRANSPORT_RECEIPT); onCleanupChanged() }
    @Volatile private var nativeCleanup: net.fstab.tachiai.platform.media.NativeCleanupReceipt? = null
    // The first part of this feed's cleanup that was not confirmed (#783),
    // logged and journaled once with a closed name only.
    private val firstCleanupPart = AtomicReference<CachedCleanupPart?>()
    private fun failCleanup(part: CachedCleanupPart) {
        cleanupFailed = true
        if (firstCleanupPart.compareAndSet(null, part)) runCatching {
            logDiagnostic(Log.DEBUG, DiagnosticTag.ABEMA_PLAYBACK, cachedCleanupFields(part))
            diagnostics.reportCategory(FailureStage.CACHED_ABEMA_CLEANUP, part.category)
        }
    }
    private val closed = AtomicBoolean(false)
    private val networkReviewNeeded = AtomicBoolean(false)
    private val cdnJournal = AbemaCdnReviewJournal(File(context.noBackupFilesDir, "abema-cdn-review.tsv"))
    private val revision = AtomicLong()
    private val routeCurrent = AtomicBoolean(false)
    private val bundleTransport = AtomicReference<AbemaPublicBundleHttp?>()
    private val sourceRequests = AtomicReference<BoundedMediaRequests?>()
    private val sourcePending = AtomicReference<CompletableFuture<URI?>?>()
    private val pending = AtomicReference<CompletableFuture<ByteArray?>?>()
    private val nonce = UUID.randomUUID().toString().replace("-", "")
    private val name = "__tachiaiNative_$nonce"
    @Volatile private var ownedResources: Map<String, ByteArray> = emptyMap()
    @Volatile private var nativeHost: BoundedNativeDashPlayer? = null
    @Volatile private var budget: NativePlaybackBudget? = null
    @Volatile private var deadline = 0L
    private val playbackAvailability = AtomicReference<AbemaPlaybackAvailability?>()
    // The selected replay's public timeline sprites (#673), bound to its slot
    // or program; null when it has none. Scrub previews only, never eligibility.
    @Volatile var timelineThumbnailPrefix: String? = null
        private set
    private var started = false
    private var documentStarted = false
    private var preparingNative = false
    private var lastEvent: PrototypeFeedEvent? = null
    private var lastHelperState: String? = null
    private var lastMetadata: String? = null
    private val helperEvidence = AbemaCachedHelperEvidence()
    private val firstFailure = PrototypeFeedFailureLatch()
    private val continuationRefusalReported = AtomicBoolean(false)
    private var helperFailure: PrototypeFeedFailure? = null
    override val failure: PrototypeFeedFailure? get() = firstFailure.failure
    @Volatile override var cleanupFailed: Boolean = false
        private set

    val cleanupConfirmed get() = closed.get() && !cleanupFailed && !cleanupPending &&
        transportCleanup.confirmed && (nativeCleanup?.confirmed != false) && slotProfile.get()?.cleanupConfirmed != false

    // Main-thread feed start steps are timed as closed counters (#769).
    override val providerView: View = ViewerMainSteps.time("startWebView") { WebView(context) }
    private val view get() = providerView as WebView
    private val helperCleanup = CachedAbemaHelperCleanup.forView(view, diagnostics)
    override val member: NativePairMember? get() = nativeHost
    override val player: Player? get() = nativeHost?.player

    init {
        check(Looper.myLooper() == Looper.getMainLooper())
        onHelperCreated(helperCleanup)
        ViewerMainSteps.time("startBrowserConfig") { configureBrowser() }
    }

    private fun allows(value: String?) = value == AbemaNativeBootstrapPolicy.PAGE
    private fun preparationRefusal(run: Long) = abemaBootstrapRefusal(
        lifetime = { when {
            closed.get() -> AbemaBootstrapRefusal.CLOSED
            revision.get() != run -> AbemaBootstrapRefusal.SUPERSEDED
            !active() -> AbemaBootstrapRefusal.OWNER_INACTIVE
            budget?.active != true -> AbemaBootstrapRefusal.BUDGET_INACTIVE
            else -> null
        } },
        selection = { ownership?.canContinue() != false },
        route = { routeOwnership?.canContinue() != false },
        account = { !accountAdmitted.get() || accountClient.get()?.current() == true },
        availability = { playbackAvailability.get()?.current() != false },
        premium = { slotPremiumCurrent(run) }, chase = { slotChaseCurrent(run) })
    private fun preparationAdmitted(run: Long) = preparationRefusal(run) == null
    private fun preparationCurrent(run: Long) = SystemClock.elapsedRealtime() < deadline && preparationAdmitted(run)
    private fun current(run: Long) = preparationCurrent(run) && routeCurrent.get()
    // parts, when given, receives each step's closed time (#752).
    private fun workerRefusal(parts: OperationStats? = null): AbemaBootstrapRefusal? {
        fun step(event: String, check: () -> Boolean): () -> Boolean = if (parts == null) check else ({
            val began = SystemClock.elapsedRealtime()
            try { check() } finally { runCatching { SystemClock.elapsedRealtime().let { parts.time(event, it - began, it) } } }
        })
        return abemaBootstrapRefusal(
            selection = step("selection") { ownership?.checkWorker() != false },
            route = step("route") { routeOwnership == null || routeOwnership === ownership || routeOwnership.checkWorker() },
            account = step("account") { !accountAdmitted.get() || accountClient.get()?.checkWorker() == true },
            availability = step("availability") { playbackAvailability.get()?.current() != false },
            premium = step("premium") { slotPremiumCurrent(revision.get()) },
            chase = step("chase") { slotChaseCurrent(revision.get()) })
    }
    private fun workerOwned(): Boolean = workerRefusal() == null
    private fun reportBootstrapRefusal(stage: FailureStage, refusal: AbemaBootstrapRefusal?) {
        val category = when (refusal) {
            null -> FailureCategory.ABEMA_BOOTSTRAP_POLICY
            AbemaBootstrapRefusal.CLOSED -> FailureCategory.ABEMA_BOOTSTRAP_CLOSED
            AbemaBootstrapRefusal.SUPERSEDED -> FailureCategory.ABEMA_BOOTSTRAP_SUPERSEDED
            AbemaBootstrapRefusal.OWNER_INACTIVE -> FailureCategory.ABEMA_BOOTSTRAP_OWNER_INACTIVE
            AbemaBootstrapRefusal.BUDGET_INACTIVE -> FailureCategory.ABEMA_BOOTSTRAP_BUDGET_INACTIVE
            AbemaBootstrapRefusal.DEADLINE -> FailureCategory.ABEMA_BOOTSTRAP_DEADLINE
            AbemaBootstrapRefusal.SELECTION -> FailureCategory.ABEMA_BOOTSTRAP_SELECTION
            AbemaBootstrapRefusal.ROUTE -> FailureCategory.ABEMA_BOOTSTRAP_ROUTE
            AbemaBootstrapRefusal.ACCOUNT -> FailureCategory.ABEMA_BOOTSTRAP_ACCOUNT
            AbemaBootstrapRefusal.AVAILABILITY -> FailureCategory.ABEMA_BOOTSTRAP_AVAILABILITY
            AbemaBootstrapRefusal.PREMIUM -> FailureCategory.ABEMA_BOOTSTRAP_PREMIUM
            AbemaBootstrapRefusal.CHASE -> FailureCategory.ABEMA_BOOTSTRAP_CHASE
        }
        diagnostics.reportCategory(stage, category)
    }
    private fun slotPremiumCurrent(run: Long): Boolean {
        return slotLinearAdmission.current {
            val receipt = slotPremiumReceipt.get()
            val scope = slotPremiumScope.get()
            receipt == null || scope != null && slotAuthorityCurrent(run, receipt, scope)
        }
    }
    private fun slotChaseCurrent(run: Long): Boolean = revision.get() == run && slotChaseAdmission.current()
    private fun slotChaseCandidateCurrent(run: Long): Boolean {
        val receipt = slotChaseReceipt.get() ?: return false
        val scope = slotChaseScope.get() ?: return false
        return slotAuthorityCurrent(run, receipt, scope)
    }
    private fun slotAuthorityCurrent(run: Long, receipt: AbemaSlotAuthorityReceipt,
        scope: AbemaSlotAuthorityScope): Boolean {
        return scope.client === accountClient.get() && scope.run == run && slotResource != null &&
            scope.instanceId == ownership?.instanceId && scope.ownerProof == ownership.ownerProof &&
            scope.channelId == slotChannelId && scope.slotId == slotId && scope.playbackDeadline == deadline &&
            receipt.current(scope, System::currentTimeMillis, SystemClock::elapsedRealtime)
    }
    private fun openConnection(url: URL): HttpsURLConnection {
        // Each media request's admission cost, as closed counters (#745).
        val admissionStarted = SystemClock.elapsedRealtime()
        val admission = workerRefusal(AbemaAccountCheckStats.media)
        AbemaAccountCheckStats.record(AbemaAccountCheckStats.media, "admission", admissionStarted,
            SystemClock.elapsedRealtime(), admission == null)
        logAbemaCheckStats(AbemaAccountCheckStats.media, DiagnosticTag.ABEMA_PLAYBACK)
        admission?.let { refusal ->
            // A seek can interrupt this request's durable check without
            // revoking its account lease. Do not turn that into a feed failure.
            if (Thread.currentThread().isInterrupted)
                throw NativeMediaRequestException(NativeMediaRequestFailure.CANCELLED)
            reportBootstrapRefusal(FailureStage.CACHED_ABEMA_CONNECTION_REFUSED, refusal)
            throw NativeMediaRequestException(NativeMediaRequestFailure.REQUEST_ADMISSION_REFUSED)
        }
        return route?.open(url) ?: (url.openConnection() as HttpsURLConnection)
    }
    private fun rememberContinuationRefusal(refusal: AbemaBootstrapRefusal,
        reason: PrototypeFailureReason = refusal.failureReason(budget?.isTimeBounded == true)) {
        if (closed.get() || refusal in setOf(AbemaBootstrapRefusal.CLOSED, AbemaBootstrapRefusal.SUPERSEDED)) return
        if (continuationRefusalReported.compareAndSet(false, true)) {
            reportBootstrapRefusal(FailureStage.CACHED_ABEMA_SOURCE_PREPARE, refusal)
            // Which part of the account lease's scope lapsed (#729), as closed
            // flags; the account client separately names a revoked lease.
            if (refusal == AbemaBootstrapRefusal.ACCOUNT) runCatching {
                record(DiagnosticKey.EVENT to "ACCOUNT_REFUSED", DiagnosticKey.SELECTION to (ownership?.canContinue() != false),
                    DiagnosticKey.ROUTE_CURRENT to routeCurrent.get(), DiagnosticKey.BUDGET to (budget?.active == true),
                    DiagnosticKey.ACTIVE to active(), DiagnosticKey.DEADLINE to (SystemClock.elapsedRealtime() < deadline))
            }
        }
        firstFailure.rememberTerminalFailure(PrototypeFeedFailure(reason),
            fromInactivePlayerBudget = refusal == AbemaBootstrapRefusal.BUDGET_INACTIVE)
    }
    override fun canContinue(): Boolean {
        val run = revision.get()
        // Preserve admission order and evaluate each protected check only once.
        // This terminal-facing poll must expose why a healthy native player is
        // being retired; background current() checks remain observation-only.
        val refusal = if (SystemClock.elapsedRealtime() >= deadline) AbemaBootstrapRefusal.DEADLINE
            else preparationRefusal(run) ?: if (!routeCurrent.get()) AbemaBootstrapRefusal.ROUTE else null
        if (refusal != null) rememberContinuationRefusal(refusal)
        return refusal == null
    }
    override fun checkAuthorization(): Boolean {
        val refusal = if (!closed.get() && accountAdmitted.get()) when {
            accountClient.get()?.current() != true -> AbemaBootstrapRefusal.ACCOUNT
            !slotPremiumCurrent(revision.get()) -> AbemaBootstrapRefusal.PREMIUM
            !slotChaseCurrent(revision.get()) -> AbemaBootstrapRefusal.CHASE
            else -> null
        } else null
        if (refusal != null) {
            rememberContinuationRefusal(refusal, PrototypeFailureReason.ABEMA_ACCOUNT_UNAVAILABLE)
            return false
        }
        return canContinue()
    }

    private fun monitorAccount(run: Long) {
        if (closed.get() || revision.get() != run) return
        if (active() && budget?.active == true && SystemClock.elapsedRealtime() < deadline && accountAdmitted.get()) {
            val refusal = when {
                accountClient.get()?.current() != true -> AbemaBootstrapRefusal.ACCOUNT
                !slotPremiumCurrent(run) -> AbemaBootstrapRefusal.PREMIUM
                !slotChaseCurrent(run) -> AbemaBootstrapRefusal.CHASE
                else -> null
            }
            if (refusal != null) {
                rememberContinuationRefusal(refusal, PrototypeFailureReason.ABEMA_ACCOUNT_UNAVAILABLE)
                fail(PrototypeFeedFailure(PrototypeFailureReason.ABEMA_ACCOUNT_UNAVAILABLE)); return
            }
        }
        handler.postDelayed({ monitorAccount(run) }, 200)
    }

    private fun emit(event: PrototypeFeedEvent) {
        if (lastEvent == event) return
        lastEvent = event
        onEvent(event)
    }

    // One closed line through the core (#1320), led by the playback kind.
    private fun record(fields: List<DiagnosticField>) {
        logDiagnostic(Log.DEBUG, DiagnosticTag.ABEMA_PLAYBACK,
            diagnosticFields(DiagnosticKey.KIND to if (effectiveReplay) "REPLAY" else "LIVE") + fields)
    }

    private fun record(vararg entries: Pair<DiagnosticKey, Any?>) = record(diagnosticFields(*entries))

    @SuppressLint("MissingOnRenderProcessGone")
    private fun configureBrowser() {
        // Activity chooses its dedicated process/profile before construction.
        net.fstab.tachiai.platform.web.DeveloperAccess.configureWebInspection()
        view.configureSecureSettings()
        view.settings.domStorageEnabled = false
        view.settings.blockNetworkImage = true
        view.settings.cacheMode = WebSettings.LOAD_NO_CACHE
        view.settings.setSupportMultipleWindows(false)
        CookieManager.getInstance().setAcceptThirdPartyCookies(view, false)
        view.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(message: ConsoleMessage): Boolean = true
            override fun onPermissionRequest(request: PermissionRequest) { request.deny() }
            override fun onCreateWindow(view: WebView, dialog: Boolean, gesture: Boolean, result: android.os.Message): Boolean = false
            override fun onJsAlert(view: WebView, url: String, message: String, result: android.webkit.JsResult): Boolean { result.cancel(); return true }
            override fun onJsConfirm(view: WebView, url: String, message: String, result: android.webkit.JsResult): Boolean { result.cancel(); return true }
            override fun onJsBeforeUnload(view: WebView, url: String, message: String, result: android.webkit.JsResult): Boolean { result.cancel(); return true }
            override fun onJsPrompt(view: WebView, url: String, message: String, defaultValue: String?, result: android.webkit.JsPromptResult): Boolean { result.cancel(); return true }
        }
        view.webViewClient = object : WebViewClient() {
            override fun onReceivedHttpAuthRequest(view: WebView, auth: HttpAuthHandler, host: String, realm: String) {
                // A generated local-proxy credential, never a provider login or
                // persistent browser credential. Reject every other challenger.
                if (current(revision.get()) && route?.matchesProxyChallenge(host, realm) == true)
                    auth.proceed(route.proxyUsername, route.proxyPassword)
                else auth.cancel()
            }
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (request.isForMainFrame && allows(request.url.toString()) && !documentStarted) return false
                fail(PrototypeFeedFailure(PrototypeFailureReason.MEDIA_BLOCKED)); return true
            }
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                val uri = runCatching { URI(request.url.toString()) }.getOrNull()
                val refusal = if (SystemClock.elapsedRealtime() >= deadline) AbemaBootstrapRefusal.DEADLINE
                    else preparationRefusal(revision.get()) ?: workerRefusal()
                val live = refusal == null
                val allowed = uri != null && live &&
                    AbemaNativeBootstrapPolicy.allows(uri, request.isForMainFrame, request.method, episodeResource?.identity,
                        channelResource?.identity, slotResource?.identity, modernChannelContext = modernChannelPreparation,
                        continuousSlotPlayback = continuousSlotPlayback)
                if (!allowed) {
                    val category = if (!live) "LIFECYCLE" else
                        AbemaNativeBootstrapPolicy.refusalCategory(uri, request.isForMainFrame, request.method)
                    handler.post { if (!closed.get()) {
                        record(DiagnosticKey.RESOURCE to "REFUSED", DiagnosticKey.CATEGORY to category)
                        reportBootstrapRefusal(FailureStage.CACHED_ABEMA_RESOURCE_REFUSED, refusal)
                        fail(PrototypeFeedFailure(refusal?.failureReason(budget?.isTimeBounded == true)
                            ?: PrototypeFailureReason.MEDIA_BLOCKED))
                    } }
                    return refusedResource()
                }
                val local = ownedResources[uri.path]
                if (uri.host == "abema.tv" && uri.path.startsWith("/_tachiai/native/")) {
                    if (local == null) {
                        handler.post { if (!closed.get()) fail() }
                        return refusedResource()
                    }
                    return WebResourceResponse(if (request.isForMainFrame) "text/html" else "application/javascript", "UTF-8",
                        200, "OK", mapOf("Content-Security-Policy" to AbemaNativeBootstrapPolicy.contentSecurityPolicy(episodeResource?.identity,
                            channelResource?.identity, slotResource?.identity, modernChannelContext = modernChannelPreparation,
                            continuousSlotPlayback = continuousSlotPlayback),
                            "Cache-Control" to "no-store", "X-Content-Type-Options" to "nosniff"), ByteArrayInputStream(local))
                }
                return null // Only exact policy-approved provider API endpoints.
            }
            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                if (!documentStarted && (url == null || url == "about:blank")) return
                if (closed.get()) return
                if (!allows(url) || documentStarted) { fail(PrototypeFeedFailure(PrototypeFailureReason.MEDIA_BLOCKED)); return }
                documentStarted = true
                routeCurrent.set(true)
            }
            override fun onPageFinished(view: WebView, url: String?) {
                if (!allows(url) && documentStarted) fail(PrototypeFeedFailure(PrototypeFailureReason.MEDIA_BLOCKED))
            }
            override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                if (!allows(url) && documentStarted) fail(PrototypeFeedFailure(PrototypeFailureReason.MEDIA_BLOCKED))
            }
            override fun onReceivedSslError(view: WebView, ssl: SslErrorHandler, error: SslError) {
                ssl.cancel()
                if (!closed.get()) diagnostics.reportCategory(FailureStage.CACHED_ABEMA_SOURCE_PREPARE, FailureCategory.TRANSPORT_TLS)
                fail(PrototypeFeedFailure(PrototypeFailureReason.NETWORK_SECURITY_FAILED))
            }
            override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                if (!closed.get()) diagnostics.reportCategory(FailureStage.CACHED_ABEMA_RENDERER_GONE,
                    if (detail.didCrash()) FailureCategory.ABEMA_RENDERER_CRASHED else FailureCategory.ABEMA_RENDERER_KILLED)
                fail(PrototypeFeedFailure(PrototypeFailureReason.PREPARATION_FAILED)); return true
            }
        }
    }

    private fun refusedResource() = WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden",
        emptyMap(), ByteArrayInputStream(byteArrayOf()))

    override fun prepare(budget: NativePlaybackBudget) {
        check(Looper.myLooper() == Looper.getMainLooper())
        if (started || closed.get()) return
        started = true
        this.budget = budget
        deadline = budget.deadlineAt(SystemClock.elapsedRealtime())
        if (!active() || !budget.active) { fail(); return }
        emit(PrototypeFeedEvent.PREPARING)
        val run = revision.incrementAndGet()
        val readinessDeadline = minOf(deadline, SystemClock.elapsedRealtime() + 45_000)
        if (budget.isTimeBounded) handler.postDelayed({ if (!closed.get() && revision.get() == run)
            fail(PrototypeFeedFailure(PrototypeFailureReason.PLAYBACK_LIMIT)) }, budget.remainingMs)
        handler.postDelayed({ if (!closed.get() && revision.get() == run && !preparingNative) {
            if (!preparationAdmitted(run)) fail(PrototypeFeedFailure(PrototypeFailureReason.STOPPED), admissionLost = true)
            else {
                val reached = SystemClock.elapsedRealtime() >= readinessDeadline
                fail(PrototypeFeedFailure(if (reached) PrototypeFailureReason.PREPARATION_TIMEOUT
                    else PrototypeFailureReason.STOPPED), readinessDeadline = reached)
            }
        } },
            maxOf(0L, readinessDeadline - SystemClock.elapsedRealtime()))
        // A saved-account host starts beside the account check (#603). The
        // diagnostic channel modes still require the account at start.
        val deferHost = ownership != null && !observeChannelPreparation && !observeModernChannelContext
        deferredAccount.begin(run)
        awaitingAccount = deferHost
        fun cached(identity: AbemaPublicBundleIdentity): AbemaBundlePrepared {
            val http = AbemaPublicBundleHttp(
                canRun = { preparationCurrent(run) && SystemClock.elapsedRealtime() < readinessDeadline },
                identity = identity,
                open = { url -> transportCleanup.allocate(10, { openConnection(url) }) { it.disconnect() } },
                onFailure = { transportCleanup.failed(); failCleanup(CachedCleanupPart.BUNDLE_DISCONNECT); diagnostics.report(FailureStage.BUNDLE_DISCONNECT, it) },
                openInput = { request -> transportCleanup.input { request.inputStream } },
            )
            bundleTransport.set(http)
            return try {
                AbemaPublicBundleCache(File(view.context.cacheDir, "abema-helper-bundle"),
                    { preparationCurrent(run) && SystemClock.elapsedRealtime() < readinessDeadline }, identity)
                    .prepare(http::fetch)
            } finally {
                try { http.close(); bundleTransport.compareAndSet(http, null) }
                catch (error: Throwable) { failCleanup(CachedCleanupPart.BUNDLE_CLOSE); throw error }
            }
        }
        // Before its account arrives a deferred host holds no account data, so
        // it rechecks only the run; the account worker owns the account checks.
        fun hostCurrent() = preparationCurrent(run) && (deferHost || workerOwned())
        fun startHost(accountArgument: String) {
            record(DiagnosticKey.STARTUP to "BUNDLES_BEGIN")
            val prepared = cached(AbemaPublicBundleIdentity())
            isolateHelper?.start(prepared.bytes, readinessDeadline)
            val support = cached(AbemaPublicBundleIdentity.bootstrapSupport())
            val legacy = cached(AbemaPublicBundleIdentity.legacySource())
            val utilities = cached(AbemaPublicBundleIdentity.sourceUtilities())
            record(DiagnosticKey.STARTUP to "BUNDLES_READY")
            val arguments = mapOf("__NONCE__" to nonce, "__NATIVE_REPLAY__" to replay.toString(),
                "__EPISODE_ARGUMENT__" to (episodeResource?.let { JSONObject.quote(it.identity) } ?: "undefined"),
                "__CHANNEL_ARGUMENT__" to (channelResource?.let { JSONObject.quote(it.identity) } ?: "undefined"),
                "__SLOT_ARGUMENT__" to (slotResource?.let { JSONObject.quote(it.identity) } ?: "undefined"),
                "__ACCOUNT_ARGUMENT__" to accountArgument,
                "__CHANNEL_DIAGNOSTIC__" to observeChannelPreparation.toString(),
                "__MODERN_CHANNEL_CONTEXT__" to observeModernChannelContext.toString(),
                "__CONTINUOUS_SLOT_PLAYBACK__" to continuousSlotPlayback.toString(),
                "__ACCOUNT_DEFERRED__" to deferHost.toString(),
                "__ISOLATE_HELPER__" to (isolateHelper != null).toString())
            val template = view.context.assets.open("abema/native-bootstrap-initialize.js")
                .bufferedReader().use { it.readText() }
            val initialization = Regex("__[A-Z_]+__").replace(template) { checkNotNull(arguments[it.value]) }
                .toByteArray(Charsets.UTF_8)
            privateInitialization.set(initialization)
            if (!hostCurrent()) {
                privateInitialization.getAndSet(null)?.fill(0)
                throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
            }
            val resources = mapOf(
                "/_tachiai/native/index.html" to view.context.assets.open("abema/native-bootstrap.html").use { it.readBytes() },
                "/_tachiai/native/control.js" to abemaHelperScript(view.context, "abema/native-bootstrap.js"),
                "/_tachiai/native/bundle.js" to prepared.bytes,
                "/_tachiai/native/support.js" to support.bytes,
                "/_tachiai/native/legacy.js" to legacy.bytes,
                "/_tachiai/native/utilities.js" to utilities.bytes,
                "/_tachiai/native/initialize.js" to initialization,
            )
            handler.post {
                if (preparationCurrent(run) && SystemClock.elapsedRealtime() < readinessDeadline) {
                    record(DiagnosticKey.CACHE to prepared.origin, DiagnosticKey.SUPPORT to support.origin, DiagnosticKey.LEGACY to legacy.origin,
                        DiagnosticKey.UTILITIES to utilities.origin)
                    ownedResources = resources
                    view.loadUrl(AbemaNativeBootstrapPolicy.PAGE)
                    waitForHelper(run, readinessDeadline)
                }
            }
        }
        fun failAccount(error: AbemaAccountException) {
            if (!closed.get() && revision.get() == run)
                diagnostics.report(FailureStage.CACHED_ABEMA_ACCOUNT_PREPARE, error)
            val reason = when (error.category) {
                AbemaAccountFailure.TEMPORARY -> PrototypeFailureReason.NETWORK_FAILED
                AbemaAccountFailure.TIME_LIMIT_REACHED -> PrototypeFailureReason.PREPARATION_TIMEOUT
                AbemaAccountFailure.CLEANUP_FAILED -> PrototypeFailureReason.CLEANUP_FAILED
                else -> PrototypeFailureReason.ABEMA_ACCOUNT_UNAVAILABLE
            }
            val transient = error.category == AbemaAccountFailure.TEMPORARY
            handler.post { if (!closed.get() && revision.get() == run)
                fail(PrototypeFeedFailure(reason, transientPreparation = transient)) }
        }
        fun failHost(error: Throwable) {
            if (error is AbemaBundleException) {
                if (preparationCurrent(run) && error.category != AbemaBundleFailure.CANCELLED)
                    diagnostics.report(FailureStage.CACHED_ABEMA_BUNDLE_PREPARE, error)
                val reason = when (error.category) {
                    AbemaBundleFailure.NETWORK_FAILED -> PrototypeFailureReason.NETWORK_FAILED
                    AbemaBundleFailure.HTTP_REFUSED -> PrototypeFailureReason.HTTP_REJECTED
                    AbemaBundleFailure.TIME_LIMIT_REACHED -> PrototypeFailureReason.PREPARATION_TIMEOUT
                    AbemaBundleFailure.POLICY_REFUSED, AbemaBundleFailure.COOKIE_HANDLER_REFUSED -> PrototypeFailureReason.MEDIA_BLOCKED
                    AbemaBundleFailure.PIN_REFUSED, AbemaBundleFailure.SIZE_REFUSED, AbemaBundleFailure.ASSET_TYPE_REFUSED -> PrototypeFailureReason.UNSUPPORTED_MEDIA
                    else -> PrototypeFailureReason.PREPARATION_FAILED
                }
                handler.post { if (!closed.get() && revision.get() == run) fail(PrototypeFeedFailure(reason)) }
                return
            }
            // Cleanup Errors must remain a safe retained failure, never
            // escape this owned worker to Android's uncaught handler.
            if (preparationCurrent(run)) diagnostics.report(FailureStage.CACHED_ABEMA_BUNDLE_PREPARE, error)
            handler.post { if (!closed.get() && revision.get() == run) fail() }
        }
        if (deferHost) hostWorker.execute {
            try {
                check(preparationCurrent(run) && CookieHandler.getDefault() == null)
                record(DiagnosticKey.STARTUP to "HOST_BEGIN")
                startHost("undefined")
            } catch (error: AbemaAccountException) { failAccount(error) }
            catch (error: Throwable) { failHost(error) }
        }
        worker.execute {
            try {
                check(preparationCurrent(run) && workerOwned() && CookieHandler.getDefault() == null)
                record(DiagnosticKey.STARTUP to "WORKER_BEGIN")
                var accountArgument = "undefined"
                ownership?.let { selectedOwner ->
                    val resource = checkNotNull(episodeResource ?: channelResource ?: slotResource)
                    val sourceBinding = "${selectedOwner.instanceId}|${selectedOwner.ownerProof}|native-playback|" +
                        "${resource.providerId.value}|${resource.kind}|${resource.intent.name}|${resource.identity}"
                    val proof = MessageDigest.getInstance("SHA-256").digest(sourceBinding.toByteArray(Charsets.UTF_8))
                        .joinToString("") { "%02x".format(it.toInt() and 255) }
                    val client = AndroidAbemaAccountAccessClient(application, selectedOwner.instanceId,
                        selectedOwner.ownerProof, proof,
                        if (budget.isTimeBounded) deadline else minOf(deadline, SystemClock.elapsedRealtime() + 30_000),
                        playback = true, continuousPlayback = !budget.isTimeBounded, canUse = {
                            !closed.get() && revision.get() == run && active() && budget.active &&
                                SystemClock.elapsedRealtime() < deadline && selectedOwner.canContinue()
                        })
                    synchronized(accountLock) {
                        if (closed.get()) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
                        accountClient.set(client); accountCleanupPending.set(true)
                    }
                    val access = client.acquire()
                    record(DiagnosticKey.STARTUP to "ACCOUNT_ACQUIRED", DiagnosticKey.STATUS to access.status, DiagnosticKey.CATEGORY to access.failure)
                    when (access.status) {
                        AbemaAccountAccessIpc.Status.ACCOUNT -> {
                            val grant = checkNotNull(access.grant)
                            val argument = JSONObject().put("userId", grant.userId).put("bearer", grant.bearer)
                                .put("expiresAtMs", grant.expiresAtMs).put("deviceId", checkNotNull(access.deviceId))
                            var slotAccountPremium: Long? = null
                            var slotAccountChase: Pair<Long, List<String>>? = null
                            if (slotResource != null) {
                                val beganWall = System.currentTimeMillis()
                                val beganElapsed = SystemClock.elapsedRealtime()
                                val profile = AbemaBorrowedSlotProfile(::openConnection,
                                    { preparationCurrent(run) && client.checkWorker() && selectedOwner.checkWorker() },
                                    SystemClock::elapsedRealtime, System::currentTimeMillis, readinessDeadline)
                                synchronized(accountLock) {
                                    if (closed.get() || revision.get() != run)
                                        throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
                                    slotProfile.set(profile)
                                }
                                val subscription = try { profile.read(grant.userId, grant.bearer) }
                                finally { if (!profile.cleanupConfirmed) failCleanup(CachedCleanupPart.SLOT_PROFILE_READ) }
                                if (subscription !is AbemaSubscriptionProfileResult.Identity || subscription.id != grant.userId ||
                                    !preparationCurrent(run) || !client.checkWorker() || !selectedOwner.checkWorker())
                                    throw AbemaAccountException(AbemaAccountFailure.NOT_VERIFIED)
                                subscription.premiumExpiresAtMs?.let { expiry ->
                                    val scope = AbemaSlotAuthorityScope(client, selectedOwner.instanceId,
                                        selectedOwner.ownerProof, proof, slotChannelId, slotId, run, deadline)
                                    val receipt = AbemaSlotAuthorityReceipt.publish(scope, expiry, beganWall, beganElapsed,
                                        readinessDeadline, System.currentTimeMillis(), SystemClock.elapsedRealtime())
                                    if (receipt == null && !continuousSlotPlayback)
                                        throw AbemaAccountException(AbemaAccountFailure.EXPIRED)
                                    // A candidate that cannot be published grants no authority.
                                    // Linear playback does not require Premium; ended selection
                                    // without a candidate must independently pass Free admission.
                                    if (receipt != null) {
                                        synchronized(accountLock) {
                                            if (closed.get() || revision.get() != run || accountClient.get() !== client)
                                                throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
                                            slotPremiumScope.set(scope); slotPremiumReceipt.set(receipt)
                                        }
                                        argument.put("slotPremium", JSONObject().put("channelId", slotChannelId)
                                            .put("slotId", slotId).put("expiresAtMs", expiry))
                                        slotAccountPremium = expiry
                                    }
                                }
                                val chase = subscription.chase
                                if (chase.state == AbemaChaseFieldState.VERIFIED && chase.claims.isNotEmpty()) {
                                    val expiry = chase.claims.minOf { it.expiresAtMs }
                                    val scope = AbemaSlotAuthorityScope(client, selectedOwner.instanceId,
                                        selectedOwner.ownerProof, proof, slotChannelId, slotId, run, deadline)
                                    val receipt = AbemaSlotAuthorityReceipt.publish(scope, expiry, beganWall, beganElapsed,
                                        readinessDeadline, System.currentTimeMillis(), SystemClock.elapsedRealtime())
                                    // An expired unused candidate cannot truncate an ordinary
                                    // broadcast. Only a fresh Chase source binding activates it.
                                    if (receipt != null) {
                                        synchronized(accountLock) {
                                            if (closed.get() || revision.get() != run || accountClient.get() !== client)
                                                throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
                                            slotChaseScope.set(scope); slotChaseReceipt.set(receipt)
                                        }
                                        // The driver claims the authorities with the shared
                                        // core; the page needs only the candidate's window.
                                        val authorityIds = chase.claims.map { it.id }.distinct()
                                        argument.put("slotChase", JSONObject().put("channelId", slotChannelId)
                                            .put("slotId", slotId).put("expiresAtMs", expiry))
                                        slotAccountChase = expiry to authorityIds
                                    }
                                }
                            }
                            accountArgument = argument.toString()
                            bootstrapSlotAccount = AbemaBootstrapSlotAccount(slotAccountPremium,
                                slotAccountChase?.first, slotAccountChase?.second.orEmpty())
                            record(DiagnosticKey.STARTUP to "ACCOUNT_ARGUMENT_READY")
                        }
                        AbemaAccountAccessIpc.Status.GUEST -> {
                            if (initialManifest != null || requireSavedAccount)
                                throw AbemaAccountException(AbemaAccountFailure.NOT_VERIFIED)
                        }
                        AbemaAccountAccessIpc.Status.FAILURE -> throw AbemaAccountException(checkNotNull(access.failure))
                    }
                    accountAdmitted.set(true)
                    accountStatus = access.status
                    handler.post { monitorAccount(run) }
                    if (!preparationCurrent(run) || !workerOwned() || SystemClock.elapsedRealtime() >= readinessDeadline)
                        throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
                }
                if (deferHost) {
                    val payload = if (accountArgument == "undefined") AbemaDeferredAccount.GUEST
                        else AbemaDeferredAccount.encode(accountArgument)
                    if (!deferredAccount.offer(run, payload)) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
                    record(DiagnosticKey.STARTUP to "ACCOUNT_OFFERED")
                    handler.post { deliverAccount(run) }
                } else startHost(accountArgument)
            } catch (error: AbemaAccountException) { failAccount(error) }
            catch (error: Throwable) { failHost(error) }
        }
    }

    // Hands this run's saved-account result to its host once both are ready (#603).
    private fun deliverAccount(run: Long) {
        if (!current(run) || !allows(view.url)) return
        val payload = deferredAccount.take(run) ?: return
        view.evaluateJavascript("window['$name']?.account('$payload') || 'REFUSED'") { raw ->
            if (closed.get() || revision.get() != run) return@evaluateJavascript
            if (quoted(raw, 20) == "ACCEPTED") { awaitingAccount = false; record(DiagnosticKey.STARTUP to "ACCOUNT_DELIVERED") }
            else { record(DiagnosticKey.ACCOUNT to "REFUSED"); fail() }
        }
    }

    private fun waitForHelper(run: Long, readinessDeadline: Long) {
        if (closed.get() || revision.get() != run) return
        if (!preparationAdmitted(run)) {
            fail(PrototypeFeedFailure(PrototypeFailureReason.STOPPED), admissionLost = true); return
        }
        if (SystemClock.elapsedRealtime() >= readinessDeadline) {
            fail(PrototypeFeedFailure(PrototypeFailureReason.PREPARATION_TIMEOUT), readinessDeadline = true); return
        }
        if (!allows(view.url) || !routeCurrent.get()) {
            handler.postDelayed({ waitForHelper(run, readinessDeadline) }, 100); return
        }
        view.evaluateJavascript("window['$name']?.status() || 'UNAVAILABLE'") { raw ->
            if (!current(run) || SystemClock.elapsedRealtime() >= readinessDeadline || !allows(view.url)) return@evaluateJavascript
            val state = quoted(raw, 100)?.takeIf { it in setOf("WAITING_SESSION", "WAITING_ACCOUNT", "WAITING_SOURCE", "READY",
                "WORKING", "RESPONSE", "FAILED", "STOPPED", "UNAVAILABLE") } ?: "FAILED"
            if (lastHelperState != state) { lastHelperState = state; record(DiagnosticKey.HELPER to state) }
            pollMetadata(run, readinessDeadline) { metadata ->
                if (helperEvidence.firstFailure != AbemaCachedHelperFailure.NONE) {
                    fail(helperFailure ?: PrototypeFeedFailure(PrototypeFailureReason.PREPARATION_FAILED)); return@pollMetadata
                }
                when (state) {
                    "READY" -> if (!helperEvidence.permitsPreparation(state, metadata)) fail()
                        else if (!preparingNative) { preparingNative = true; prepareNative(run) }
                    "WAITING_ACCOUNT" -> {
                        if (deferredAccount.hostReady(run) && !hostReadyRecorded) {
                            hostReadyRecorded = true; record(DiagnosticKey.STARTUP to "HOST_READY")
                        }
                        deliverAccount(run)
                        handler.postDelayed({ waitForHelper(run, readinessDeadline) }, 100)
                    }
                    "WAITING_SESSION", "WAITING_SOURCE", "UNAVAILABLE" -> {
                        // The page waits for Kotlin to drive its media token and source.
                        if (state == "WAITING_SESSION" && metadata?.phase == "MEDIA_TOKEN") bootstrapDriver(run).start()
                        if (!awaitingAccount) emit(PrototypeFeedEvent.WAITING_PROVIDER)
                        handler.postDelayed({ waitForHelper(run, readinessDeadline) }, 100)
                    }
                    else -> fail(helperFailure ?: PrototypeFeedFailure(PrototypeFailureReason.PREPARATION_FAILED))
                }
            }
        }
    }

    private fun bootstrapDriver(run: Long): AbemaBootstrapDriver = bootstrapDriver ?: AbemaBootstrapDriver(
        source = when {
            slotResource != null -> AbemaBootstrapSource.Slot(slotChannelId, slotId, continuousSlotPlayback)
            !replay -> AbemaBootstrapSource.Channel(channelResource?.identity ?: "abema-news", channelResource != null,
                observeChannelPreparation, observeModernChannelContext)
            else -> AbemaBootstrapSource.Replay(episodeId, episodeResource != null)
        },
        page = AbemaBootstrapWebPage({ view }, name) { allows(view.url) },
        main = AbemaBootstrapHandlerMain(handler),
        worker = { command -> worker.execute { command.run() } },
        live = { current(run) && allows(view.url) },
        slotAccount = { bootstrapSlotAccount },
        onFailure = { error -> if (current(run)) diagnostics.report(FailureStage.CACHED_ABEMA_SOURCE_PREPARE, error) },
    ).also { bootstrapDriver = it }

    private fun pollMetadata(run: Long, readDeadline: Long, onRead: (AbemaCachedHelperMetadata?) -> Unit) {
        if (!current(run) || SystemClock.elapsedRealtime() >= readDeadline || !allows(view.url)) return
        view.evaluateJavascript("window['$name']?.metadata() || null") { raw ->
            if (!current(run) || SystemClock.elapsedRealtime() >= readDeadline || !allows(view.url)) return@evaluateJavascript
            if (raw == "null") { onRead(null); return@evaluateJavascript }
            val value = parseAbemaCachedHelperMetadataCallback(raw)
            if (value == null) {
                helperPreparationEvidence.refuse()
                record(DiagnosticKey.METADATA to "REFUSED"); fail(); return@evaluateJavascript
            }
            helperPreparationEvidence.observe(value)
            val first = helperEvidence.observe(value)
            // A slot before its start (#587) and a channel ABEMA isn't opening for
            // viewing (#632) are waited for, not journaled as failures.
            if (first && value.phase != "SLOT_NOT_STARTED" && value.phase != "CHANNEL_UNAVAILABLE") diagnostics.reportCategory(FailureStage.CACHED_ABEMA_SOURCE_PREPARE,
                value.failure.diagnosticCategory())
            val phase = value.phase
            val http = value.http
            val diagnostic = value.closedSummary()
            if (lastMetadata != diagnostic) { lastMetadata = diagnostic; record(value.closedFields()) }
            // The helper's last request, as the core's rule takes it (#1185).
            val request = value.setupRequest()?.let(::abemaSetupRequestEvent)
            if (first || helperEvidence.firstFailure == AbemaCachedHelperFailure.NONE) helperFailure = when {
                value.failure == AbemaCachedHelperFailure.TIMER_EXPIRED -> PrototypeFeedFailure(PrototypeFailureReason.PREPARATION_TIMEOUT)
                value.failure == AbemaCachedHelperFailure.OWNED_CANCELLED -> PrototypeFeedFailure(PrototypeFailureReason.STOPPED)
                request == ProviderMediaEvent.REQUEST_FAILED -> PrototypeFeedFailure(request.feedReason(0))
                request != null -> request.feedReason(http).let { PrototypeFeedFailure(it, httpStatus = it.failureHttpStatus(http)) }
                // A future slot (#587): the viewer waits for its start.
                phase == "SLOT_NOT_STARTED" -> PrototypeFeedFailure(PrototypeFailureReason.NOT_LIVE_YET,
                    scheduledStartEpochMs = value.startAtEpochSeconds?.let { it * 1000 })
                // The provider isn't opening this channel for viewing (#632).
                phase == "CHANNEL_UNAVAILABLE" -> PrototypeFeedFailure(PrototypeFailureReason.CHANNEL_NOT_OPEN)
                phase == "SOURCE_SESSION_REQUIRED" || phase == "SOURCE_MODE_UNSUPPORTED" ||
                    phase.startsWith("REPLAY_") || phase.startsWith("SLOT_") ->
                    PrototypeFeedFailure(PrototypeFailureReason.UNSUPPORTED_MEDIA)
                phase == "LICENSE" -> PrototypeFeedFailure(PrototypeFailureReason.LICENSE_FAILED)
                else -> null
            }
            onRead(value)
        }
    }

    private fun prepareNative(run: Long) {
        if (!current(run) || !allows(view.url)) { fail(); return }
        nativePreparationEvidence.observe(AbemaNativePreparationPhase.WORKER_QUEUED, true)
        emit(PrototypeFeedEvent.PREPARING)
        worker.execute {
            try {
                check(current(run) && workerOwned() && CookieHandler.getDefault() == null)
                nativePreparationEvidence.observe(AbemaNativePreparationPhase.SOURCE_SELECT, true)
                val uri = selectedSource(run, minOf(deadline, SystemClock.elapsedRealtime() + 10_000))
                    ?: throw IllegalStateException()
                val requests = BoundedMediaRequests(checkNotNull(budget).child(), { current(run) && it == uri }, { event, code ->
                    record(DiagnosticKey.MANIFEST to event, DiagnosticKey.CODE to code)
                    rememberMedia(event, code)
                }, canRequest = { current(run) },
                    openConnection = { url -> transportCleanup.allocate(10, { openConnection(url) }) { it.disconnect() } },
                    openInput = { request -> transportCleanup.input { request.inputStream } },
                    openErrorInput = { request -> transportCleanup.optionalInput { request.errorStream } },
                    onFailure = { stage, error ->
                        if (stage == NativeFailureStage.MEDIA_DISCONNECT) { transportCleanup.failed(); failCleanup(CachedCleanupPart.SOURCE_DISCONNECT) }
                        diagnostics.nativeObserver()(stage, error)
                    }, transportObserver = diagnostics.nativeTransportObserver())
                sourceRequests.set(requests)
                nativePreparationEvidence.observe(AbemaNativePreparationPhase.MANIFEST_READ, current(run))
                val source = try { readSource(uri, requests) }
                finally {
                    try { requests.close(); sourceRequests.compareAndSet(requests, null) }
                    catch (error: Throwable) { failCleanup(CachedCleanupPart.SOURCE_CLOSE); throw error }
                }
                nativePreparationEvidence.observe(AbemaNativePreparationPhase.SOURCE_RECHECK, current(run))
                check(current(run) && workerOwned() && selectedSource(run, minOf(deadline, SystemClock.elapsedRealtime() + 10_000)) == uri)
                nativePreparationEvidence.observe(AbemaNativePreparationPhase.NATIVE_DISPATCH, true)
                handler.post {
                    if (!current(run) || !allows(view.url)) return@post
                    // The diagnostic completes after the original source/transport
                    // close and exact binding recheck. It can never reach a player,
                    // CDM, license exchange or media segment request.
                    if (initialManifest != null) {
                        if (cleanupFailed || source !is AbemaChannelNativeSource || source.channelId != channelId ||
                            initialManifest.snapshot.reason != AbemaInitialManifestReason.OBSERVED) { fail(); return@post }
                        try { checkNotNull(onManifestOnlyPrepared)(initialManifest.snapshot) }
                        catch (_: Throwable) { fail() }
                        return@post
                    }
                    nativePreparationEvidence.observe(AbemaNativePreparationPhase.NATIVE_CREATE, true)
                    createNative(source, run)
                }
            } catch (error: Throwable) {
                if (current(run)) {
                    nativePreparationEvidence.fail(error, true)
                    diagnostics.report(FailureStage.CACHED_ABEMA_SOURCE_PREPARE, error)
                }
                // Same refusal; only an unprotected channel start is worded specifically.
                val notAiring = error is AbemaChannelNotAiringException && !cleanupFailed
                handler.post {
                    if (!closed.get() && revision.get() == run)
                        fail(if (notAiring) PrototypeFeedFailure(PrototypeFailureReason.CHANNEL_NOT_AIRING) else null)
                }
            }
        }
    }

    private fun readSource(uri: URI, requests: BoundedMediaRequests): AbemaNativeDashSource {
        // Closed structural categories only, never identifiers or manifest text.
        val initialization: (AbemaInitializationDiagnostic) -> Unit = { record(it.closedFields()) }
        if (slotLinearAdmission.linearSelected) return resolveAbemaChannelNativeSource(uri, requests, slotChannelId,
            modernChannelContext = modernChannelPreparation, allowModernPlayback = modernChannelPreparation,
            onInitializationDiagnostic = initialization)
        if (slotResource != null) return resolveAbemaSlotNativeSource(uri, requests, slotChannelId, slotId,
            onSlotSourceDiagnostic)
        if (replay) return resolveAbemaReplayNativeSource(uri, requests, AbemaReplayCdnScope.APPROVED_PROTOTYPE, episodeId)
        if (channelResource != null) return resolveAbemaChannelNativeSource(uri, requests, channelId, initialManifest,
            modernChannelContext = observeModernChannelContext, onInitializationDiagnostic = initialization)
        check(AbemaNativeBootstrapPolicy.allowsNewsSource(uri, approvedPrototype = true, channelId = channelId))
        val source = requests.create(C.DATA_TYPE_MANIFEST)
        return try {
            source.openUri(uri)
            val body = ByteArrayOutputStream()
            val buffer = ByteArray(4096)
            while (true) {
                val count = source.read(buffer, 0, buffer.size)
                if (count < 0) break
                check(body.size() + count <= DASH_MANIFEST.bytes)
                body.write(buffer, 0, count)
            }
            val initialization = checkNotNull(parseAbemaRequestInitialization(body.toString("UTF-8")))
            AbemaNewsNativeSource(uri, initialization.kids)
        } finally { source.close() }
    }

    private fun createNative(source: AbemaNativeDashSource, run: Long) {
        if (initialManifest != null) { fail(); return }
        val slotSourceMatches = when {
            slotResource == null -> true
            slotLinearAdmission.linearSelected -> source is AbemaChannelNativeSource && source.channelId == slotChannelId
            else -> source is AbemaSlotNativeSource && source.channelId == slotChannelId && source.slotId == slotId
        }
        if (!slotSourceMatches) { fail(); return }
        if (replay && slotResource == null && (source !is AbemaReplayNativeSource || source.episodeId != episodeId)) { fail(); return }
        if (channelResource != null && (source !is AbemaChannelNativeSource || source.channelId != channelId)) { fail(); return }
        val policy = DeclaredDashMediaPolicy(source.uri) { uri ->
            reviewCdn(uri, AbemaCdnStage.DECLARED_MEDIA)
            allowsAbemaDeclaredMedia(uri, source.uri)
        }
        val transitions = if (effectiveReplay) null else AbemaManifestTransitionPolicy(source.kids)
        // Closed shape of each accepted refresh, logged on change (serial loader thread).
        var lastShape: NativeDashManifestShape? = null
        // #568: live feeds keep an in-memory rewind buffer beyond ABEMA's window.
        val liveCache = if (effectiveReplay) null else NativeLiveSegmentCache()
        val parser = BoundedDashManifestParser(source.uri, policy, liveCache = liveCache,
            preflight = { body -> transitions?.accepts(body) ?: (parseAbemaRequestInitialization(body)?.kids?.toSet() == source.kids.toSet()) },
            canRun = { current(run) }, onEvent = { event, _ ->
                if (event == DashManifestPolicyEvent.REFUSED) remember(PrototypeFeedFailure(PrototypeFailureReason.UNSUPPORTED_MEDIA))
            },
            onRefusal = { stage -> handler.post { if (current(run)) record(DiagnosticKey.MANIFEST to "REFUSED", DiagnosticKey.STAGE to stage) } },
            onOutOfSync = { handler.post { if (current(run)) record(DiagnosticKey.MANIFEST to "OUT_OF_SYNC") } },
            validateModel = { parsed -> (transitions?.requiresDeclarationFreeModel != true ||
                (0 until parsed.periodCount).all { period -> parsed.getPeriod(period).adaptationSets.all { adaptation ->
                    adaptation.representations.all { it.format.drmInitData == null }
                } }).also { valid ->
                    if (valid && current(run)) nativeDashManifestShape(parsed, transitions?.verdict?.name).takeIf { it != lastShape }
                        ?.let { shape -> lastShape = shape; record(shape.closedFields()) }
                } })
        try {
            val created = ViewerMainSteps.time("startPlayer") { BoundedNativeDashPlayer(view.context, checkNotNull(budget), source.kids,
                allowedUri = policy::allows, manifestUri = source.uri, manifestParser = parser,
                manifestLoads = DashManifestLoads(dynamic = !effectiveReplay),
                exchange = { challenge -> broker(challenge, run, minOf(deadline, SystemClock.elapsedRealtime() + 30_000)) },
                onEvent = { event, code ->
                    rememberNative(event, code)
                    handler.post {
                        if (closed.get() || revision.get() != run || !active()) return@post
                        record(DiagnosticKey.NATIVE to event)
                        when (event) {
                            NativeDashEvent.READY -> {
                                if ((slotChaseAdmission.chaseSelected || slotLinearAdmission.linearSelected) && !slotChaseTimelineAccepted.get()) {
                                    val snapshot = nativeHost?.timingSnapshot()
                                    if (!slotChaseAdmission.initialLiveStartAllowed(snapshot) ||
                                        !slotLinearAdmission.initialLiveStartAllowed(snapshot)) {
                                        fail(PrototypeFeedFailure(PrototypeFailureReason.UNSUPPORTED_MEDIA)); return@post
                                    }
                                    slotChaseTimelineAccepted.set(true)
                                }
                                emit(PrototypeFeedEvent.READY)
                            }
                            NativeDashEvent.DRM_REQUESTED -> emit(PrototypeFeedEvent.LICENSE_REQUESTED)
                            NativeDashEvent.DRM_KEYS_LOADED -> emit(PrototypeFeedEvent.LICENSE_READY)
                            NativeDashEvent.VIDEO_FRAME -> emit(PrototypeFeedEvent.VIDEO_FRAME)
                            NativeDashEvent.PLAYER_FAILED, NativeDashEvent.DRM_REFUSED, NativeDashEvent.DRM_FAILED,
                            NativeDashEvent.DRM_PREWARM_FAILED, NativeDashEvent.LIMIT_REACHED, NativeDashEvent.STOPPED -> fail()
                            else -> Unit
                        }
                    }
                }, onMediaEvent = { event, code ->
                    rememberMedia(event, code)
                    if (current(run)) record(DiagnosticKey.MEDIA to event, DiagnosticKey.CODE to code)
                },
                beforeRelease = { policy.close(); pending.getAndSet(null)?.complete(null) },
                keepDrmSessionForClearTransitions = !effectiveReplay,
                initialDrmFormat = if (effectiveReplay) null else Format.Builder().setSampleMimeType(MimeTypes.VIDEO_H264)
                    .setDrmInitData(DrmInitData(C.CENC_TYPE_cenc, DrmInitData.SchemeData(
                        C.COMMON_PSSH_UUID, MimeTypes.VIDEO_MP4, commonPssh(source.kids)))).build(),
                openConnection = ::openConnection, onFailure = diagnostics.nativeObserver(),
                transportObserver = diagnostics.nativeTransportObserver(),
                onPeriodChange = { change -> handler.post { if (current(run)) record(change.closedFields()) } },
                // #722: posted before PLAYER_FAILED, which ends this run.
                onPlayerFailure = { failure -> handler.post { if (current(run)) record(diagnosticFields(DiagnosticKey.EVENT to "PLAYER_FAILURE") + failure.closedFields()) } },
                // #1346: synchronously before PLAYER_FAILED, as rememberNative.
                onMediaGaveUp = { outcome -> if (!closed.get() && active()) firstFailure.rememberMediaGaveUp(outcome) },
                liveCache = liveCache,
                onCleanupOwner = { nativeCleanup = it },
                onCleanupChanged = ::nativeCleanupChanged,
                onCleanupUnconfirmed = { failCleanup(CachedCleanupPart.NATIVE_RECEIPT); onCleanupChanged() }) }
            nativeHost = created
            nativePreparationEvidence.observe(AbemaNativePreparationPhase.HOST_CREATED, true)
            created.start(source.uri, playWhenReady = false)
        } catch (error: Exception) {
            if (current(run)) diagnostics.report(FailureStage.ABEMA_PLAYER_CREATE, error)
            policy.close(); fail()
        }
    }

    private fun selectedSource(run: Long, sourceDeadline: Long): URI? {
        val completion = CompletableFuture<URI?>()
        check(sourcePending.compareAndSet(null, completion))
        handler.post {
            if (!current(run) || SystemClock.elapsedRealtime() >= sourceDeadline || !allows(view.url)) completion.complete(null)
            else view.evaluateJavascript("(() => { const h = window['$name']; return JSON.stringify({" +
                "binding: h?.${when { slotResource != null -> "slotBinding"; episodeResource != null -> "sourceBinding"; channelResource != null -> "channelBinding"; else -> "selectedSource" }}() || null," +
                "availability: h?.playbackAvailability() || null," +
                "timeline: h?.timelineThumbnails?.() || null}); })()") { raw ->
                if (!current(run) || SystemClock.elapsedRealtime() >= sourceDeadline || !allows(view.url)) completion.complete(null)
                else {
                    val projection = runCatching { org.json.JSONObject(quoted(raw, 24_000) ?: "") }.getOrNull()
                    val selected = projection?.opt("binding") as? String
                    val slotBinding = if (slotResource != null)
                        parseAbemaSlotPlaybackBinding(selected, slotChannelId, slotId,
                            allowLinear = continuousSlotPlayback, modernChannelContext = modernChannelPreparation) else null
                    val uri = when {
                        slotResource != null -> slotBinding?.uri
                        episodeResource != null -> parseAbemaEpisodeSourceBinding(selected, episodeId)
                        channelResource != null -> parseAbemaChannelSourceBinding(selected, channelId,
                            modernChannelContext = observeModernChannelContext)
                        else -> runCatching { URI(selected ?: "") }.getOrNull()
                    }
                    if (uri != null) {
                        try { reviewCdn(uri, AbemaCdnStage.SELECTED_MANIFEST) }
                        catch (_: Exception) {
                            record(DiagnosticKey.CDN_REVIEW to "UNAVAILABLE"); completion.complete(null); return@evaluateJavascript
                        }
                    }
                    val availability = uri?.let { parseAbemaPlaybackAvailability(
                        projection?.opt("availability") as? String, it,
                        requireExpiry = replay && slotBinding?.linear != true, wallMs = System.currentTimeMillis()) }
                    val allowed = uri != null && availability != null && if (slotBinding?.linear == true)
                        AbemaNativeBootstrapPolicy.allowsNewsSource(uri, approvedPrototype = true, channelId = slotChannelId,
                            modernChannelContext = modernChannelPreparation)
                    else if (slotResource != null) allowsAbemaSlotSource(uri, slotChannelId, slotId)
                    else if (replay)
                        abemaReplaySelectedSourcePolicy(uri, AbemaReplayCdnScope.APPROVED_PROTOTYPE, episodeId) == AbemaReplayUriPolicy.ALLOWED
                    else AbemaNativeBootstrapPolicy.allowsNewsSource(uri, approvedPrototype = true, channelId = channelId,
                        modernChannelContext = observeModernChannelContext)
                    if (allowed && slotBinding != null) {
                        if ((slotBinding.chase && accountStatus != AbemaAccountAccessIpc.Status.ACCOUNT) ||
                            !slotLinearAdmission.select(slotBinding.linear) ||
                            !slotChaseAdmission.select(slotBinding.chase) || !slotPremiumCurrent(run)) {
                            remember(PrototypeFeedFailure(PrototypeFailureReason.ABEMA_ACCOUNT_UNAVAILABLE))
                            completion.complete(null); return@evaluateJavascript
                        }
                    }
                    record(DiagnosticKey.SOURCE to if (allowed) "ALLOWED" else "REFUSED")
                    if (!allowed && uri != null) remember(PrototypeFeedFailure(PrototypeFailureReason.MEDIA_BLOCKED))
                    if (!allowed && replay && slotResource == null) {
                        val category = uri?.let { abemaReplaySelectedSourcePolicy(it, AbemaReplayCdnScope.APPROVED_PROTOTYPE).name } ?: "INVALID_URI"
                        val shape = when {
                            uri == null -> "INVALID_URI"
                            uri.toString().length > 2048 -> "TOO_LONG"
                            uri.scheme != "https" -> "SCHEME"
                            uri.port !in listOf(-1, 443) -> "PORT"
                            uri.host == "ds-vod-abematv.akamaized.net" -> "DS_VOD_AKAMAI"
                            uri.host == "vod-abematv.akamaized.net" -> "VOD_AKAMAI"
                            uri.host == "vod-cf.p-c3-e.abema-tv.com" -> "VOD_CLOUDFRONT"
                            else -> "OTHER_HOST"
                        }
                        record(DiagnosticKey.SOURCE_POLICY to category, DiagnosticKey.SHAPE to shape)
                    }
                    if (allowed) playbackAvailability.compareAndSet(null, availability)
                    if (allowed && replay && slotBinding?.linear != true && slotBinding?.chase != true) {
                        val timeline = projection?.opt("timeline") as? String
                        timelineThumbnailPrefix = when {
                            slotResource != null -> abemaTimelineThumbnailPrefix(timeline, AbemaTimelineKind.SLOT, slotId)
                            episodeResource != null -> abemaTimelineThumbnailPrefix(timeline, AbemaTimelineKind.PROGRAM, episodeId)
                            else -> null
                        }
                    }
                    completion.complete(uri?.takeIf { allowed && playbackAvailability.get()?.current() == true })
                }
            }
        }
        return try { completion.get(maxOf(1L, sourceDeadline - SystemClock.elapsedRealtime()), TimeUnit.MILLISECONDS) }
        catch (_: Exception) { null }
        finally { sourcePending.compareAndSet(completion, null) }
    }

    private fun broker(challenge: ByteArray, run: Long, exchangeDeadline: Long): ByteArray? {
        if (!workerOwned()) return null
        val completion = CompletableFuture<ByteArray?>()
        check(pending.compareAndSet(null, completion))
        val encoded = Base64.encodeToString(challenge, Base64.NO_WRAP)
        handler.post {
            if (!current(run) || SystemClock.elapsedRealtime() >= exchangeDeadline || !allows(view.url)) completion.complete(null)
            else view.evaluateJavascript("window['$name']?.begin('$encoded') || 'REFUSED'") { raw ->
                if (!current(run) || SystemClock.elapsedRealtime() >= exchangeDeadline || !allows(view.url) || quoted(raw, 100) != "WORKING") completion.complete(null)
                else pollResponse(completion, run, exchangeDeadline)
            }
        }
        return try {
            awaitOpaqueResponse(completion, exchangeDeadline - SystemClock.elapsedRealtime())?.let { bytes ->
                if (!workerOwned() || !current(run)) { bytes.fill(0); null }
                else if (isolateHelper == null) bytes
                else try { isolateExchange(isolateHelper, bytes, challenge, run, exchangeDeadline) } finally { bytes.fill(0) }
            }?.let { licence ->
                // The page or isolate normalized the helper's answer; the
                // shared core checks it is exactly the standard licence for
                // this challenge (#1373) before the same fresh CDM reads it.
                if (standardClearKeyLicense(licence, challenge)) licence else { licence.fill(0); null }
            }
        }
        finally { pending.compareAndSet(completion, null) }
    }

    // The page returned {input, userId}: the opaque license response and the
    // helper's identity argument. The isolate helper turns them into the same
    // Clear Key JWK the page produced before, for the same fresh CDM.
    private fun isolateExchange(host: AbemaIsolateHelperHost, payload: ByteArray, challenge: ByteArray,
            run: Long, exchangeDeadline: Long): ByteArray? {
        val fields = runCatching { JSONObject(String(payload, Charsets.UTF_8)) }.getOrNull() ?: return null
        val kids = runCatching { JSONObject(String(challenge, Charsets.UTF_8)).getJSONArray("kids")
            .let { array -> List(array.length()) { array.getString(it) } } }.getOrNull() ?: return null
        val encoded = fields.optString("input"); val userId = fields.optString("userId")
        if (fields.length() != 2 || encoded.isEmpty() || userId.isEmpty() || !encoded.matches(Regex("[A-Za-z0-9+/]+={0,2}"))) return null
        val input = runCatching { Base64.decode(encoded, Base64.NO_WRAP) }.getOrNull() ?: return null
        return try {
            if (!workerOwned() || !current(run)) null
            else runCatching { host.exchange(input, userId, kids, exchangeDeadline) }.getOrNull()
                ?.takeIf { workerOwned() && current(run) || run { it.fill(0); false } }
        } finally { input.fill(0) }
    }

    private fun pollResponse(completion: CompletableFuture<ByteArray?>, run: Long, exchangeDeadline: Long) {
        if (completion.isDone) return
        if (!current(run) || !allows(view.url) || SystemClock.elapsedRealtime() >= exchangeDeadline) { completion.complete(null); return }
        view.evaluateJavascript("window['$name']?.status() || 'UNAVAILABLE'") { raw ->
            if (!current(run) || !allows(view.url) || SystemClock.elapsedRealtime() >= exchangeDeadline) completion.complete(null)
            else when (quoted(raw, 100)) {
                "WORKING" -> handler.postDelayed({ pollResponse(completion, run, exchangeDeadline) }, 100)
                "RESPONSE" -> view.evaluateJavascript("window['$name']?.take()") { opaque ->
                    val encoded = quoted(opaque, if (isolateHelper == null) 90_000 else 140_000)
                    val response = try {
                        if (encoded == null || !encoded.matches(Regex("[A-Za-z0-9+/]+={0,2}"))) null
                        else Base64.decode(encoded, Base64.NO_WRAP).let { bytes ->
                            if (bytes.size in 1..(if (isolateHelper == null) 65536 else 98304) &&
                                Base64.encodeToString(bytes, Base64.NO_WRAP) == encoded) bytes
                            else { bytes.fill(0); null }
                        }
                    } catch (_: Exception) { null }
                    if (!current(run) || !allows(view.url) || SystemClock.elapsedRealtime() >= exchangeDeadline ||
                        !completion.complete(response)) response?.fill(0)
                    if (!current(run) || SystemClock.elapsedRealtime() >= exchangeDeadline) completion.complete(null)
                }
                // Collect the same bounded closed evidence before handing a
                // terminal helper failure back to the CDM/cleanup path. Never
                // read after close or extend the original exchange deadline.
                else -> pollMetadata(run, exchangeDeadline) {
                    remember(helperFailure ?: PrototypeFeedFailure(PrototypeFailureReason.LICENSE_FAILED))
                    completion.complete(null)
                }
            }
        }
    }

    override fun pauseOriginal(onResult: (Boolean) -> Unit) {
        check(Looper.myLooper() == Looper.getMainLooper())
        // No provider media element was created by this runtime.
        onResult(current(revision.get()) && allows(view.url) && nativeHost?.timingSnapshot()?.state == Player.STATE_READY)
    }

    private fun quoted(raw: String?, limit: Int): String? = try {
        if (raw == null || raw.length > limit) null else JSONTokener(raw).nextValue() as? String
    } catch (_: Exception) { null }

    private fun reviewCdn(uri: URI, stage: AbemaCdnStage) {
        val value = AbemaCdnApprovalPolicy.review(uri, stage, System.currentTimeMillis()) ?: return
        try { cdnJournal.record(value) }
        catch (_: Exception) { record(DiagnosticKey.CDN_REVIEW to "UNAVAILABLE"); throw IllegalStateException("CDN review unavailable") }
        if (value.decision == AbemaCdnDecision.PENDING) {
            networkReviewNeeded.set(true)
            remember(PrototypeFeedFailure(PrototypeFailureReason.MEDIA_APPROVAL_REQUIRED))
            record(DiagnosticKey.CDN_REVIEW to "PENDING", DiagnosticKey.STAGE to stage)
        }
    }

    private fun remember(value: PrototypeFeedFailure) {
        if (!closed.get() && active()) firstFailure.remember(value)
    }

    private fun rememberMedia(event: NativeMediaEvent, code: Int) {
        // The reason is the shared core's (#991); the player's own failure is
        // remembered from its native event.
        val media = event.providerMedia()?.takeIf { it != ProviderMediaEvent.PLAYER_FAILED } ?: return
        val reason = media.feedReason(code)
        remember(PrototypeFeedFailure(reason, httpStatus = reason.failureHttpStatus(code)))
    }

    private fun rememberNative(event: NativeDashEvent, code: Int) {
        if (event == NativeDashEvent.PLAYER_FAILED) {
            if (!closed.get() && active()) firstFailure.rememberPlayerFailure(code.takeIf { it in 1000..9999 })
            return
        }
        val reason = event.providerMedia()?.feedReason(code) ?: return
        if (event == NativeDashEvent.STOPPED) remember(PrototypeFeedFailure(reason))
        else if (!closed.get() && active()) firstFailure.rememberTerminalFailure(PrototypeFeedFailure(reason))
    }

    private fun fail(value: PrototypeFeedFailure? = null,
        readinessDeadline: Boolean = false, admissionLost: Boolean = false) {
        val prior = failure
        val reviewNeeded = networkReviewNeeded.get()
        val observed = if (reviewNeeded) PrototypeFeedFailure(PrototypeFailureReason.MEDIA_APPROVAL_REQUIRED)
            else value ?: prior ?: PrototypeFeedFailure(PrototypeFailureReason.PREPARATION_FAILED)
        // A current native readiness callback owns its STOPPED result even
        // after active admission is lost. Request/teardown callbacks keep
        // their existing active guard; an earlier cause always wins.
        // A default failure finishes the already observed cause; it does not
        // invent a second preparation refusal after a terminal player event.
        if (value != null || prior == null || reviewNeeded) {
            if (!closed.get() && (admissionLost || active())) {
                if (value == null && !reviewNeeded) firstFailure.rememberFallbackIfEmpty(observed)
                else firstFailure.rememberTerminalFailure(observed)
            }
        }
        // The existing atomic latch decides the first cause. A concurrent
        // unrelated failure cannot acquire this native deadline marker.
        if (readinessDeadline && observed.reason == PrototypeFailureReason.PREPARATION_TIMEOUT && failure === observed)
            nativeReadinessDeadlineReached = true
        finish(if (failure?.reason == PrototypeFailureReason.MEDIA_APPROVAL_REQUIRED)
            PrototypeFeedEvent.NETWORK_APPROVAL_REQUIRED else PrototypeFeedEvent.FAILED)
    }
    override fun close() {
        if (Looper.myLooper() != Looper.getMainLooper()) { handler.post { close() }; return }
        // This owner explicitly cancels an outstanding helper operation. Do
        // not read after close, delay cleanup, or classify ordinary successful
        // playback/take cleanup as cancellation.
        if (!closed.get() && documentStarted && (!preparingNative || pending.get()?.isDone == false) &&
            helperEvidence.remember(AbemaCachedHelperFailure.OWNED_CANCELLED))
            diagnostics.reportCategory(FailureStage.CACHED_ABEMA_SOURCE_PREPARE, FailureCategory.ABEMA_CACHED_OWNED_CANCELLED)
        finish(PrototypeFeedEvent.STOPPED)
    }

    private fun nativeCleanupChanged() {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            if (!handler.post(::nativeCleanupChanged)) { failCleanup(CachedCleanupPart.NATIVE_DISPATCH); onCleanupChanged() }
            return
        }
        if (nativeCleanup?.confirmed == true) nativeHost = null
        finishTransportCleanup()
        finishHelperCleanup()
        onCleanupChanged()
    }

    private fun cancelTransports() {
        // Interrupt reads promptly, but this task is only a cancellation attempt.
        // The tracked preparation finally and final receipt still own confirmation.
        transportCancellationPending.set(true)
        try {
            cleanupExecutor.execute {
                try {
                    for ((stage, close) in listOf<Pair<FailureStage, () -> Unit>>(
                        FailureStage.BUNDLE_TRANSPORT_CLOSE to {
                            // A body still held by the tracked fetch is not a failure;
                            // that worker's finally closes and confirms its receipt.
                            bundleTransport.get()?.let { owned ->
                                owned.cancel(); if (owned.cleanupConfirmed) bundleTransport.compareAndSet(owned, null)
                            }
                        },
                        FailureStage.SOURCE_REQUESTS_CLOSE to {
                            val owned = sourceRequests.get(); owned?.close(); sourceRequests.compareAndSet(owned, null)
                        },
                    )) {
                        if (!diagnostics.cleanupAll(stage, close)) failCleanup(CachedCleanupPart.TRANSPORT_CANCEL)
                    }
                } finally {
                    transportCancellationPending.set(false)
                    finishTransportCleanup()
                    onCleanupChanged()
                }
            }
        } catch (error: Throwable) {
            failCleanup(CachedCleanupPart.TRANSPORT_CANCEL_REJECTED)
            transportCancellationPending.set(false)
            diagnostics.report(FailureStage.SOURCE_REQUESTS_CLOSE, error)
        }
    }

    private fun finishTransportCleanup() {
        // A queued worker can settle synchronously during shutdownNow. Do not
        // finalize while main is still sealing/cancelling the other owners.
        if (!closed.get() || !cleanupSetupComplete.get() || worker.pending || hostWorker.pending || accountCleanupPending.get() ||
            slotProfileCleanupPending.get() || transportCancellationPending.get() || nativeCleanup?.pending == true ||
            !transportFinalizing.compareAndSet(false, true)) return
        if (slotProfile.get()?.cleanupConfirmed == false) failCleanup(CachedCleanupPart.SLOT_PROFILE_FINAL)
        try {
            transportCleanup.closeAsync(cleanupExecutor, Executor { task ->
                if (Looper.myLooper() == Looper.getMainLooper()) task.run()
                else check(handler.post(task)) { "ABEMA cleanup dispatch rejected" }
            }, onComplete = {
                transportFinalized.set(true)
                finishHelperCleanup()
                onCleanupChanged()
            }, onFailure = { error ->
                failCleanup(CachedCleanupPart.TRANSPORT_CLOSE)
                diagnostics.report(FailureStage.SOURCE_REQUESTS_CLOSE, error)
            })
        } catch (error: Throwable) {
            failCleanup(CachedCleanupPart.TRANSPORT_CLOSE_REJECTED)
            transportFinalized.set(true)
            diagnostics.report(FailureStage.SOURCE_REQUESTS_CLOSE, error)
            finishHelperCleanup()
            onCleanupChanged()
        }
    }

    private fun finishHelperCleanup() {
        if (!closed.get() || !cleanupSetupComplete.get() || !transportFinalized.get() ||
            nativeCleanup?.pending == true || helperFinalized.get()) return
        if (Looper.myLooper() != Looper.getMainLooper()) {
            if (!handler.post(::finishHelperCleanup)) { failCleanup(CachedCleanupPart.HELPER_DISPATCH); helperFinalized.set(true); onCleanupChanged() }
            return
        }
        try {
            if (!ViewerMainSteps.time("helperDestroy") { helperCleanup.destroy() } || helperCleanup.cleanupFailed) failCleanup(CachedCleanupPart.HELPER_DESTROY)
        } finally { helperFinalized.set(true); onCleanupChanged() }
    }

    private fun finish(event: PrototypeFeedEvent) {
        if (Looper.myLooper() != Looper.getMainLooper()) { handler.post { finish(event) }; return }
        if (!closed.compareAndSet(false, true)) return
        bootstrapDriver?.close()
        bootstrapSlotAccount = null
        helperPreparationEvidence.seal()
        nativePreparationEvidence.seal(sourcePending.get()?.isDone == false, pending.get()?.isDone == false)
        deferredAccount.cancel()
        synchronized(accountLock) {
            accountClient.get()?.close()
            slotPremiumReceipt.set(null); slotPremiumScope.set(null)
            slotChaseReceipt.set(null); slotChaseScope.set(null)
        }
        slotProfile.get()?.let { profile ->
            slotProfileCleanupPending.set(true)
            try {
                accountCleanup.execute {
                    try { profile.cancel() }
                    finally { slotProfileCleanupPending.set(false); finishTransportCleanup(); onCleanupChanged() }
                }
            } catch (error: Throwable) {
                failCleanup(CachedCleanupPart.SLOT_PROFILE_CANCEL_REJECTED); slotProfileCleanupPending.set(false)
                diagnostics.report(FailureStage.CATALOG_AUTH_CLEANUP, error)
            }
        }
        accountClient.get()?.let { client ->
            try {
                accountCleanup.execute {
                    try { if (!client.awaitCleanup()) failCleanup(CachedCleanupPart.ACCOUNT_CLIENT) }
                    finally { accountCleanupPending.set(false); finishTransportCleanup(); onCleanupChanged() }
                }
            } catch (error: Throwable) {
                // Continue every local teardown stage while retaining this
                // unconfirmed client with the failed session/coordinator.
                failCleanup(CachedCleanupPart.ACCOUNT_CLEANUP_REJECTED); accountCleanupPending.set(false)
                diagnostics.report(FailureStage.CATALOG_AUTH_CLEANUP, error)
            }
        }
        transportCleanup.seal()
        revision.incrementAndGet()
        routeCurrent.set(false)
        budget?.stop()
        handler.removeCallbacksAndMessages(null)
        sourcePending.getAndSet(null)?.complete(null)
        pending.getAndSet(null)?.complete(null)
        cancelTransports()
        for ((stage, cleanup) in listOf<Pair<FailureStage, () -> Unit>>(
            FailureStage.HELPER_STOP to { if (allows(view.url)) view.evaluateJavascript("window['$name']?.stop()", null) },
            FailureStage.HELPER_STOP to { isolateHelper?.close() },
            FailureStage.NATIVE_HOST_CLOSE to {
                val host = nativeHost
                if (host != null) host.close()
                else nativeCleanup?.closePlayer(handler, diagnostics.nativeObserver(), ::nativeCleanupChanged)
            },
            FailureStage.RESOURCES_CLEAR to { ownedResources = emptyMap(); privateInitialization.getAndSet(null)?.fill(0) },
            FailureStage.WORKER_SHUTDOWN to { worker.shutdownNow() },
            FailureStage.WORKER_SHUTDOWN to { hostWorker.shutdownNow() },
        )) {
            if (!diagnostics.cleanupAll(stage, cleanup)) failCleanup(CachedCleanupPart.FINISH_STAGE)
        }
        cleanupSetupComplete.set(true)
        finishTransportCleanup()
        emit(event)
    }
}

// Each part of a cached ABEMA feed's cleanup that can leave it unconfirmed (#783).
internal enum class CachedCleanupPart(val category: FailureCategory) {
    TRANSPORT_RECEIPT(FailureCategory.CACHED_CLEANUP_TRANSPORT_RECEIPT),
    BUNDLE_DISCONNECT(FailureCategory.CACHED_CLEANUP_BUNDLE_DISCONNECT),
    BUNDLE_CLOSE(FailureCategory.CACHED_CLEANUP_BUNDLE_CLOSE),
    SLOT_PROFILE_READ(FailureCategory.CACHED_CLEANUP_SLOT_PROFILE_READ),
    SLOT_PROFILE_FINAL(FailureCategory.CACHED_CLEANUP_SLOT_PROFILE_FINAL),
    SLOT_PROFILE_CANCEL_REJECTED(FailureCategory.CACHED_CLEANUP_SLOT_PROFILE_CANCEL_REJECTED),
    SOURCE_DISCONNECT(FailureCategory.CACHED_CLEANUP_SOURCE_DISCONNECT),
    SOURCE_CLOSE(FailureCategory.CACHED_CLEANUP_SOURCE_CLOSE),
    NATIVE_RECEIPT(FailureCategory.CACHED_CLEANUP_NATIVE_RECEIPT),
    NATIVE_DISPATCH(FailureCategory.CACHED_CLEANUP_NATIVE_DISPATCH),
    TRANSPORT_CANCEL(FailureCategory.CACHED_CLEANUP_TRANSPORT_CANCEL),
    TRANSPORT_CANCEL_REJECTED(FailureCategory.CACHED_CLEANUP_TRANSPORT_CANCEL_REJECTED),
    TRANSPORT_CLOSE(FailureCategory.CACHED_CLEANUP_TRANSPORT_CLOSE),
    TRANSPORT_CLOSE_REJECTED(FailureCategory.CACHED_CLEANUP_TRANSPORT_CLOSE_REJECTED),
    HELPER_DISPATCH(FailureCategory.CACHED_CLEANUP_HELPER_DISPATCH),
    HELPER_DESTROY(FailureCategory.CACHED_CLEANUP_HELPER_DESTROY),
    ACCOUNT_CLIENT(FailureCategory.CACHED_CLEANUP_ACCOUNT_CLIENT),
    ACCOUNT_CLEANUP_REJECTED(FailureCategory.CACHED_CLEANUP_ACCOUNT_CLEANUP_REJECTED),
    FINISH_STAGE(FailureCategory.CACHED_CLEANUP_FINISH_STAGE),
}

internal fun cachedCleanupFields(part: CachedCleanupPart) =
    diagnosticFields(DiagnosticKey.CACHED_CLEANUP to "UNCONFIRMED", DiagnosticKey.PART to part)
