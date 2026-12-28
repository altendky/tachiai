package net.fstab.tachiai.feature.connections

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import net.fstab.tachiai.core.DiagnosticKey
import net.fstab.tachiai.core.accountActionsPendingText
import net.fstab.tachiai.core.render
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import net.fstab.tachiai.feature.presentation.TachiaiPrototypeTheme
import net.fstab.tachiai.feature.presentation.restartMainProcess
import net.fstab.tachiai.feature.presentation.RemoteButton as Button
import net.fstab.tachiai.feature.presentation.RemoteTextButton as TextButton
import net.fstab.tachiai.feature.presentation.tvFocusGroup
import net.fstab.tachiai.model.isResourceKind
import net.fstab.tachiai.model.providerMayHoldTwitchCatalog
import net.fstab.tachiai.platform.diagnostics.*
import net.fstab.tachiai.platform.network.*
import net.fstab.tachiai.presentation.*
import net.fstab.tachiai.provider.abema.androidAbemaChannelCatalog
import net.fstab.tachiai.provider.abema.prepareAndroidAbemaChannelCatalogStartup
import net.fstab.tachiai.provider.abema.account.AbemaAccountReadiness
import net.fstab.tachiai.provider.abema.account.AbemaAccountReadinessResult
import net.fstab.tachiai.provider.abema.account.AbemaReadinessTarget
import net.fstab.tachiai.provider.abema.account.ABEMA_ACCOUNT_CHECKING_MESSAGE
import net.fstab.tachiai.provider.abema.account.ABEMA_ACCOUNT_RENEWING_MESSAGE
import net.fstab.tachiai.provider.abema.account.abemaAccountReadinessMessage
import net.fstab.tachiai.provider.catalog.ProviderCatalog
import net.fstab.tachiai.provider.twitch.catalog.androidTwitchProviderCatalog
import net.fstab.tachiai.provider.twitch.catalog.prepareAndroidTwitchCatalogStartup
import net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogConnectionWrites
import net.fstab.tachiai.provider.twitch.catalog.hasPendingAndroidTwitchCatalogForget
import net.fstab.tachiai.core.RouteStartupStatus
import net.fstab.tachiai.core.SettingsLine
import net.fstab.tachiai.core.routeStartupStatusText

// The Connection status before its route starts, in the core's English.
private fun waitingForRoute() = routeStartupStatusText(RouteStartupStatus.WaitingForRoute).render()

class ManageStreamsActivity : ComponentActivity() {
    companion object {
        const val INSTANCE_ID = "PROVIDER_INSTANCE_ID"
        const val PROVIDER_DETAILS = "PROVIDER_DETAILS"
        private const val SHARED_OWNER_PROVIDER = "SHARED_OWNER_PROVIDER"
    }
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var controller by mutableStateOf<StreamManagementController?>(null)
    private var reading by mutableStateOf(true)
    private var checkingAccount by mutableStateOf(false)
    private var renewingAccount by mutableStateOf(false) // Read only while checkingAccount.
    private var message by mutableStateOf<String?>(null)
    private var cleanupRestart by mutableStateOf(false)
    private var restartingForCleanup by mutableStateOf(false)
    @Volatile private var revision = 0L
    @Volatile private var resumed = false
    private var readJob: Job? = null
    private var awaitingFinish: Job? = null
    private var savingWhileLeaving by mutableStateOf(false)
    private val diagnostics by lazy { FailureDiagnostics.create(this) }
    private var selectedInstanceId: String? = null
    private var pendingPreview: SharedCatalogPreviewHandoff? = null
    private var sharedOwnerProvider: ProviderId? = null
    private var rejectedPreview = false
    private val accountReadiness by lazy { AbemaAccountReadiness(this) }
    private var renewalHandoff = false
    private var preferences by mutableStateOf<ProviderPreferencesController?>(null)
    private var profiles by mutableStateOf(emptyList<ConnectionSummary>())
    private var catalogRoutes: List<SourceRouteChoice>? = null
    private var detailOwnerProof by mutableStateOf<String?>(null)
    private var routeStartup: ProviderRouteStartup? = null
    private var pendingStartupOwner: ProviderEffectiveRoute? = null
    private var startupStatus by mutableStateOf(waitingForRoute())
    private var accountExitCheck: (suspend () -> Boolean)? = null
    private var accountActionPending = false
    // The streams shown were read after a cancelled check, without asking Twitch.
    private var accountUnchecked by mutableStateOf(false)
    private var discardUnsaved = false
    private val providerDetails get() = intent.getBooleanExtra(PROVIDER_DETAILS, false)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        selectedInstanceId = try { intent.getStringExtra(INSTANCE_ID)?.takeIf(::validProviderInstanceId) }
            catch (_: Exception) { null }
        val shared = SharedCatalogPreviewHandoff.isPresent(intent)
        val requestedProviderDetails = providerDetails
        pendingPreview = SharedCatalogPreviewHandoff.consume(intent, allowPreview = savedInstanceState == null)
        sharedOwnerProvider = pendingPreview?.providerId
        if (savedInstanceState?.containsKey(SHARED_OWNER_PROVIDER) == true) {
            val restored = try { savedInstanceState.getString(SHARED_OWNER_PROVIDER) }
                catch (_: Exception) { null }
            if (restored == null || !isResourceKind(restored)) rejectedPreview = true
            else sharedOwnerProvider = ProviderId(restored)
        }
        rejectedPreview = rejectedPreview || shared && pendingPreview == null
        // Android may retain the Activity Intent through recreation. It must
        // contain no shared entry, input URL, ClipData or sender extras.
        intent = Intent(this, ManageStreamsActivity::class.java).also { clean ->
            selectedInstanceId?.let { clean.putExtra(INSTANCE_ID, it) }
            if (!shared) clean.putExtra(PROVIDER_DETAILS, requestedProviderDetails)
        }
        enableEdgeToEdge()
        net.fstab.tachiai.platform.web.DeveloperAccess.allowScreenCapture(window)
        setContent { TachiaiPrototypeTheme {
            BackHandler { if (controller?.back() != true) finish() }
            val preferenceState = preferences?.state?.collectAsState()?.value
            preferenceState?.error?.let {
                AlertDialog(onDismissRequest = {}, title = { Text(SettingsLine.ChangesNotSaved.render()) }, text = { Text(it) },
                    confirmButton = { TextButton(onClick = { if (!savingWhileLeaving) preferences?.retry() },
                        enabled = !preferenceState.saving && !savingWhileLeaving) { Text(SettingsLine.RetrySaving.render()) } },
                    dismissButton = { TextButton(onClick = { discardUnsaved = true; finish() },
                        enabled = !preferenceState.saving && !savingWhileLeaving) { Text(SettingsLine.DiscardUnsavedChanges.render()) } })
            }
            val page: @Composable ((@Composable () -> Unit)?) -> Unit = { accountContent ->
            val header: (@Composable () -> Unit)? = if (providerDetails && preferenceState != null) ({
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    ProviderDetailHeading(preferenceState.instance, preferenceState.nameDraft, preferenceState.validName,
                        { if (!savingWhileLeaving) preferences?.nameChanged(it) }, ::finish, enabled = !savingWhileLeaving,
                        saving = preferenceState.saving, error = preferenceState.error)
                    ProviderRoutePoolSettings(preferenceState.instance, profiles, preferenceState.selectedRoutes,
                        { if (!savingWhileLeaving) preferences?.routesChanged(it) }, {
                            if (!savingWhileLeaving)
                            scope.launch { ProviderPreferenceWrites.await(preferenceState.instance.id)
                                if (resumed && !isDestroyed && !savingWhileLeaving)
                                    startActivity(Intent(this@ManageStreamsActivity, ConnectionProfilesActivity::class.java)) }
                        }, enabled = !savingWhileLeaving, startupStatus = startupStatus)
                    ProviderTextSettings(preferenceState.instance, preferenceState.instances, enabled = !savingWhileLeaving)
                    ProviderSourceLanguageSettings(preferenceState.instance, preferenceState.instances, enabled = !savingWhileLeaving)
                    ProviderFrameTextSettings(preferenceState.instance, preferenceState.instances, enabled = !savingWhileLeaving)
                    accountContent?.invoke() ?: Text(accountActionsPendingText(checkingAccount).render())
                }
            }) else null
            val current = controller
            if (current != null && message == null) {
                val state by current.state.collectAsState()
                StreamManagementScreen(state.copy(loading = reading || state.loading, saving = savingWhileLeaving || state.saving || preferenceState?.saving == true,
                    message = if (savingWhileLeaving) SettingsLine.SavingBeforeReturning.render() else state.message), current::search, current::all,
                    current::collection, current::children, current::more,
                    current::add, current::remove, current::move,
                    { if (accountUnchecked) readOwner() else current.retry() }, ::finish,
                    backLabel = (if (sharedOwnerProvider != null || rejectedPreview) SettingsLine.Done else SettingsLine.BackToProviders).render(),
                    onRefresh = current::refresh, onDiscoveryBack = { current.back() }, header = header,
                    onReorder = current::reorder, onOpenLink = current::openLink,
                    onResolveLink = current::resolveLink, onDismissLink = current::dismissLink,
                    onAddLink = current::addLink, onEditLink = current::editLink, onChildGroup = current::childGroup,
                    onRetryPage = current::retryPage)
            } else LazyColumn(Modifier.fillMaxSize().safeDrawingPadding().tvFocusGroup(!reading).padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (header != null) item { header() }
                else item { SettingsPageHeader((if (providerDetails) SettingsLine.ProviderDetails else SettingsLine.ManageStreams).render(), onBack = ::finish,
                    backDescription = (if (sharedOwnerProvider != null || rejectedPreview) SettingsLine.Done else SettingsLine.BackToProviders).render()) }
                item {
                Text(if (savingWhileLeaving) SettingsLine.SavingBeforeReturning.render() else message ?:
                    if (checkingAccount) (if (renewingAccount) ABEMA_ACCOUNT_RENEWING_MESSAGE else ABEMA_ACCOUNT_CHECKING_MESSAGE)
                    else SettingsLine.ReadingConfiguredStreams.render())
                if (!reading) {
                    if (cleanupRestart) Button(onClick = ::restartForCleanup, enabled = !restartingForCleanup) { Text(SettingsLine.Restart.render()) }
                    else Button(onClick = ::readOwner) { Text(SettingsLine.Retry.render()) }
                }
                }
            }
            }
            // Own account operations outside the lazy header: scrolling or a
            // catalog reload must not dispose an in-progress sign-in controller.
            if (providerDetails && preferenceState != null && detailOwnerProof != null &&
                preferenceState.selectedRoutes == preferenceState.instance.setup.routes)
                key(preferenceState.instance.id, preferenceState.instance.setup.routes, detailOwnerProof) {
                    when (preferenceState.instance.service) {
                        PrototypeService.ABEMA -> AbemaAccountSettings(preferenceState.instance.id, ::accountActionStarted, ::accountActionFinished,
                            enabled = !reading && !preferenceState.saving && !savingWhileLeaving &&
                                (accountActionPending || ProviderStartupScopeCleanup.isReady(preferenceState.instance.id)) &&
                                routeStartup?.progress?.phase != ProviderStartupPhase.CLEANUP_UNCONFIRMED,
                            expectedOwnerProof = detailOwnerProof) { page(it) }
                        PrototypeService.TWITCH -> TwitchCatalogSettings(preferenceState.instance.id, ::accountActionStarted, ::accountActionFinished,
                            enabled = !reading && !preferenceState.saving && !savingWhileLeaving &&
                                (accountActionPending || ProviderStartupScopeCleanup.isReady(preferenceState.instance.id)) &&
                                routeStartup?.progress?.phase != ProviderStartupPhase.CLEANUP_UNCONFIRMED,
                            onExitCheck = { accountExitCheck = it }, expectedOwnerProof = detailOwnerProof,
                            onCheckCancelled = { accountActionFinished(checksAccount = false) }) { page(it) }
                    }
                }
            else page(null)
        } }
    }
    override fun onResume() {
        super.onResume(); resumed = true; renewalHandoff = false
        if (!accountActionPending) {
            accountReadiness.onResume()
            readOwner()
        }
    }

    // Without [checksAccount] the page reads its streams again but keeps its
    // account section, whose check the user cancelled, and asks Twitch nothing.
    // For a [retry] in the lists (#1709) they stay and get the catalog found.
    private fun readOwner(checksAccount: Boolean = true, retry: CompletableDeferred<ProviderCatalog?>? = null) {
        if (!resumed || isDestroyed || savingWhileLeaving || accountActionPending) return
        if (rejectedPreview) {
            reading = false; message = SettingsLine.SharedPreviewUnavailable.render(); return
        }
        val id = selectedInstanceId
        if (id == null || !validProviderInstanceId(id)) {
            reading = false; message = SettingsLine.InstanceUnavailableReturn.render(); return
        }
        val current = ++revision
        retireRouteStartup()
        readJob?.cancel()
        if (retry == null) {
            controller?.close()
            controller = null
        }
        val keptOwnerProof = detailOwnerProof.takeUnless { checksAccount }
        detailOwnerProof = keptOwnerProof
        accountUnchecked = keptOwnerProof != null
        reading = true; checkingAccount = false; message = null; cleanupRestart = false
        startupStatus = waitingForRoute()
        readJob = scope.launch {
            try {
                StreamManagementWrites.await(id)
                ProviderPreferenceWrites.await(id)
                TwitchCatalogConnectionWrites.await(id)
                if (providerDetails) {
                    val loaded = withContext(Dispatchers.IO) {
                        providerInstanceStore(applicationContext).read { legacyProviderSettings(applicationContext) } to
                            connectionProfileStore(applicationContext).summaries(publicKeys = false)
                    }
                    if (!resumed || revision != current) return@launch
                    val owner = loaded.first.singleOrNull { it.id == id }
                    if (owner == null) {
                        preferences?.close(); preferences = null
                        reading = false; message = SettingsLine.InstanceUnavailableReturn.render()
                        return@launch
                    }
                    profiles = loaded.second
                    if (preferences == null) {
                        val app = applicationContext
                        preferences = ProviderPreferencesController(owner, loaded.first,
                            { name, routes -> providerInstanceStore(app).saveRoutes(id, name, routes) { legacyProviderSettings(app) } },
                            { action -> runOnUiThread(action) },
                            { if (preferences?.state?.value?.let { it.selectedRoutes != it.instance.setup.routes } == true) {
                                // Changing route disposes the account owner bound to
                                // the old route, including its pending action.
                                accountActionPending = false
                                pendingStartupOwner = null
                                accountReadiness.onPause()
                                if (resumed) accountReadiness.onResume()
                                invalidateCatalog()
                            } },
                            { committed -> if (controller == null || catalogRoutes != committed.setup.routes) readOwner() })
                    }
                }
                val routeScope = withContext(Dispatchers.IO) {
                    val app = applicationContext
                    fun instances() = providerInstanceStore(app).read { legacyProviderSettings(app) }
                    val instance = instances().single { it.id == id }
                    captureProviderRoutePool(id, instance.service, ::instances, connectionProfileStore(app)::snapshot)
                }
                if (!resumed || revision != current) return@launch
                if (routeScope.candidates.isEmpty()) {
                    reading = false
                    startupStatus = SettingsLine.ChooseRoute.render()
                    message = SettingsLine.ChooseRouteToUse.render()
                    return@launch
                }
                val waitBegan = android.os.SystemClock.elapsedRealtime()
                val cleanup = withContext(Dispatchers.IO) { ProviderStartupScopeCleanup.awaitReady(id,
                    android.os.SystemClock.elapsedRealtime() + ROUTE_STARTUP_LIMITS.scopeCleanupWaitMs, { resumed && revision == current }) }
                if (!resumed || revision != current) return@launch
                val notice = providerCleanupNotice(cleanup)
                if (cleanup != ProviderStartupCleanupAdmission.READY) {
                    // Closed gate result (#764): no instance, route or provider value.
                    ProviderStartupScopeCleanup.event(
                        DiagnosticKey.SCREEN to (if (providerDetails) "PROVIDER_DETAILS" else "MANAGE_STREAMS"),
                        DiagnosticKey.SERVICE to routeScope.configuredInstance.service, DiagnosticKey.ADMISSION to cleanup,
                        DiagnosticKey.WAITED_MS to (android.os.SystemClock.elapsedRealtime() - waitBegan).coerceIn(0, 60_000))
                    reading = false
                    if (notice != null) {
                        message = notice.message; startupStatus = notice.status
                        cleanupRestart = notice.action == ProviderCleanupAction.RESTART
                    }
                    return@launch
                }
                // Opening the scope reads the settings for the route engine. A
                // screen that ends meanwhile retires the scope it opened.
                var opened: ProviderRouteStartup? = null
                val startup = try {
                    withContext(Dispatchers.IO) {
                        androidProviderRouteStartup(this@ManageStreamsActivity, routeScope) { progress ->
                            runOnUiThread { if (resumed && revision == current) startupStatus = providerStartupStatus(progress) }
                        }.also { opened = it }
                    }
                } catch (error: kotlinx.coroutines.CancellationException) {
                    opened?.let { ProviderStartupScopeCleanup.retire(id, it) }
                    throw error
                }.also { routeStartup = it }
                if (!resumed || revision != current) { if (routeStartup === startup) retireRouteStartup(); return@launch }
                val handoffOwner = pendingStartupOwner.also { pendingStartupOwner = null }
                val prepared = withContext(Dispatchers.IO) {
                    if (keptOwnerProof != null) return@withContext startup.holdForMutation(keptOwnerProof)
                    if (handoffOwner != null) {
                        check(handoffOwner.poolProof == routeScope.proof)
                        check(startup.holdForMutation(handoffOwner.proof) is ProviderStartupResult.HeldForMutation)
                    }
                    val setups = sourceSetupStore(this@ManageStreamsActivity).read()
                    when (routeScope.configuredInstance.service) {
                        PrototypeService.ABEMA -> prepareAndroidAbemaChannelCatalogStartup(this@ManageStreamsActivity, id, setups, startup,
                            canUse = { resumed && revision == current })
                        PrototypeService.TWITCH -> prepareAndroidTwitchCatalogStartup(this@ManageStreamsActivity, id, startup,
                            canUse = { resumed && revision == current })
                    }
                }
                if (!resumed || revision != current) return@launch
                val effective = when (prepared) {
                    is ProviderStartupResult.Ready -> prepared.owner
                    is ProviderStartupResult.HeldForMutation -> prepared.owner
                    is ProviderStartupResult.Failed -> routeScope.candidates
                        .getOrNull(startup.progress.ordinal - 1)?.let { runCatching { routeScope.resolve(it.proof) }.getOrNull() }
                }
                val ownerProof = keptOwnerProof ?: effective?.proof ?: routeScope.candidates.first().proof
                val needsAccountCheck = routeScope.configuredInstance.service == PrototypeService.ABEMA && prepared !is ProviderStartupResult.Failed
                if (needsAccountCheck) {
                    checkingAccount = true; renewingAccount = false
                    val readiness = suspendCancellableCoroutine { continuation ->
                        accountReadiness.ensure(listOf(AbemaReadinessTarget(id, checkNotNull(ownerProof))),
                            renewing = { if (resumed && revision == current) renewingAccount = true }) { result ->
                            if (continuation.isActive) continuation.resumeWith(Result.success(result))
                        }
                    }
                    if (!resumed || revision != current) return@launch
                    checkingAccount = false
                    if (readiness != AbemaAccountReadinessResult.READY) {
                        renewalHandoff = readiness == AbemaAccountReadinessResult.HANDOFF
                        if (renewalHandoff) pendingStartupOwner = effective
                        if (resumed && revision == current) {
                            reading = readiness == AbemaAccountReadinessResult.HANDOFF
                            message = abemaAccountReadinessMessage(readiness)
                        }
                        if (!providerDetails || readiness == AbemaAccountReadinessResult.HANDOFF) return@launch
                        // Keep configured streams usable/visible. The adapter
                        // still decides which public/account operations can run.
                        message = null
                    }
                }
                // Account readiness can replace the grant under the same route
                // proof. Mount its owner only after that operation has settled,
                // so its first load cannot retain the expired prior record.
                detailOwnerProof = ownerProof
                if (retry != null && prepared is ProviderStartupResult.Failed) { reading = false; return@launch }
                val loaded = withContext(Dispatchers.IO) {
                    val owner = routeScope.configuredInstance
                    check(sharedOwnerProvider == null || sharedOwnerProvider ==
                        ProviderId(owner.service.name.lowercase(java.util.Locale.ROOT)))
                    val setups = sourceSetupStore(this@ManageStreamsActivity).read()
                    val catalog = if (prepared is ProviderStartupResult.Ready) prepared.value
                        else when (owner.service) {
                        PrototypeService.ABEMA -> androidAbemaChannelCatalog(this@ManageStreamsActivity, owner.id, setups,
                            canUse = { resumed && revision == current && prepared !is ProviderStartupResult.Failed }, expectedOwnerProof = ownerProof)
                        PrototypeService.TWITCH -> androidTwitchProviderCatalog(this@ManageStreamsActivity, owner.id,
                            canUse = { resumed && revision == current && prepared !is ProviderStartupResult.Failed }, expectedOwnerProof = ownerProof,
                            checksAccount = keptOwnerProof == null)
                        }
                    Triple(owner, catalog, configuredSourceStore(this@ManageStreamsActivity, owner))
                }
                if (isDestroyed || revision != current) { withContext(Dispatchers.IO) { loaded.second.close() }; return@launch }
                val parts = loaded
                catalogRoutes = parts.first.setup.routes
                if (retry != null) { reading = false; retry.complete(parts.second); return@launch }
                controller = StreamManagementController(parts.first, parts.second, parts.third, { emptyList() }, scope,
                    diagnostics = diagnostics, providerData = providerDataFile(this@ManageStreamsActivity),
                    notice = when (parts.first.service) {
                    PrototypeService.ABEMA -> SettingsLine.AbemaCatalogHelp.render()
                    PrototypeService.TWITCH -> SettingsLine.TwitchCatalogHelp.render()
                    }).also {
                        if (prepared is ProviderStartupResult.Failed) it.noRoute(::findRoute)
                        it.load()
                    }
                reading = false
                val handoff = pendingPreview
                if (handoff != null) {
                    val target = checkNotNull(controller)
                    val ready = target.state.first { !it.loading && !it.saving }
                    if (!resumed || isDestroyed || revision != current || controller !== target) {
                        handoff.discard(); return@launch
                    }
                    val previewOwner = withContext(Dispatchers.IO) {
                        providerInstanceStore(this@ManageStreamsActivity).read { legacyProviderSettings(this@ManageStreamsActivity) }
                            .singleOrNull { it.id == id }
                    }
                    if (!resumed || isDestroyed || revision != current || controller !== target) {
                        handoff.discard(); return@launch
                    }
                    val entry = if (previewOwner == null) { handoff.discard(); null } else handoff.take(previewOwner)
                    pendingPreview = null
                    if (ready.configured == null || ready.storageFailed || entry == null || !target.preview(entry))
                        message = SettingsLine.SharedPreviewFailed.render()
                }
            } catch (_: CancellationException) { }
            catch (error: Exception) {
                pendingPreview?.discard(); pendingPreview = null
                diagnostics.report(FailureStage.CONFIGURED_SOURCES_READ, error)
                if (!isDestroyed && revision == current) {
                    reading = false
                    // After a retry the lists show their failure again.
                    if (retry == null) message = SettingsLine.StreamSettingsUnreadable.render()
                }
            } finally {
                if (revision == current) checkingAccount = false
            }
        }.also { job -> job.invokeOnCompletion { retry?.complete(null) } }
    }
    // Retry in the lists, when no route worked (#1709): the page tries its
    // routes again as when it opened. Null when none works. Choosing another
    // list ends the search and leaves the page as it was.
    private suspend fun findRoute(): ProviderCatalog? {
        val id = selectedInstanceId ?: return null
        val proof = detailOwnerProof
        val status = startupStatus
        val before = revision
        val found = CompletableDeferred<ProviderCatalog?>()
        readOwner(retry = found)
        val current = revision
        if (current == before) return null
        try { return found.await() }
        catch (cancelled: CancellationException) {
            if (revision == current) {
                val stopped = ++revision
                readJob?.cancel()
                retireRouteStartup()
                reading = false; startupStatus = status
                // The account section comes back once the route it uses may be.
                readJob = scope.launch {
                    withContext(Dispatchers.IO) { ProviderStartupScopeCleanup.awaitReady(id,
                        android.os.SystemClock.elapsedRealtime() + ROUTE_STARTUP_LIMITS.scopeCleanupWaitMs,
                        { resumed && revision == stopped }) }
                    if (revision == stopped) detailOwnerProof = proof
                }
            }
            throw cancelled
        }
    }
    // #764: an unconfirmed startup cleanup blocks this provider until the main
    // process restarts. Pending saves for this instance finish first.
    private fun restartForCleanup() {
        if (!cleanupRestart || restartingForCleanup) return
        restartingForCleanup = true
        val id = selectedInstanceId
        scope.launch {
            try {
                if (id != null) {
                    StreamManagementWrites.await(id)
                    ProviderPreferenceWrites.await(id)
                    TwitchCatalogConnectionWrites.await(id)
                }
                restartMainProcess(this@ManageStreamsActivity)
            } catch (error: CancellationException) { restartingForCleanup = false; throw error }
            catch (error: Exception) {
                diagnostics.report(FailureStage.RECOVERY_RESTART, error)
                restartingForCleanup = false
                if (!isDestroyed) message = PROVIDER_CLEANUP_RESTART_FAILED_MESSAGE
            }
        }
    }
    private fun accountActionStarted() {
        // An explicit browser return owns account verification. Do not start
        // automatic renewal from onResume while that verification is pending.
        // A second action while one is pending, such as a QR Cancel (#2002),
        // keeps the route the first one saved: its startup is already retired.
        val route = routeStartup?.selectedRoute ?: pendingStartupOwner.takeIf { accountActionPending }
        accountActionPending = true
        pendingStartupOwner = route
        accountReadiness.onPause()
        invalidateCatalog()
    }
    private fun accountActionFinished(checksAccount: Boolean = true) {
        accountActionPending = false
        if (resumed) accountReadiness.onResume()
        readOwner(checksAccount)
    }
    private fun invalidateCatalog() {
        // The next revision first (#2002): the retired startup's own cancelled
        // phase must not replace the route the Connection row shows.
        revision++
        retireRouteStartup()
        readJob?.cancel(); controller?.close(); controller = null
        if (!accountActionPending) detailOwnerProof = null
        reading = false; checkingAccount = false; message = SettingsLine.UpdatingProviderAccess.render()
    }
    override fun onPause() {
        resumed = false
        accountReadiness.onPause()
        // A known renewal handoff retains only this normalized public request.
        // Resume still rereads its owner and uses the existing take() admission.
        if (!renewalHandoff) { pendingPreview?.discard(); pendingPreview = null }
        revision++; readJob?.cancel()
        controller?.close()
        retireRouteStartup()
        super.onPause()
    }
    override fun finish() {
        val id = selectedInstanceId
        if (id == null) { super.finish(); return }
        if (awaitingFinish?.isActive == true) return
        val discardThisAttempt = discardUnsaved
        discardUnsaved = false
        savingWhileLeaving = true
        val wait = scope.launch(start = CoroutineStart.LAZY) {
            StreamManagementWrites.await(id)
            ProviderPreferenceWrites.await(id)
            TwitchCatalogConnectionWrites.await(id)
            val accountSafe = runCatching {
                if (!providerDetails) true else {
                    val readSafe = accountExitCheck?.invoke() != false
                    val pendingForget = withContext(Dispatchers.IO) {
                        providerMayHoldTwitchCatalog(id) && hasPendingAndroidTwitchCatalogForget(applicationContext, id)
                    }
                    readSafe && !pendingForget
                }
            }.getOrDefault(false)
            if (!discardThisAttempt && preferences?.state?.value?.error != null) savingWhileLeaving = false
            else if (accountSafe && !TwitchCatalogConnectionWrites.isFailed(id)) finishAfterWrites()
            else { savingWhileLeaving = false; message = SettingsLine.AccountChangesUnconfirmed.render() }
        }
        awaitingFinish = wait; wait.start()
    }
    private fun finishAfterWrites() { super.finish() }
    override fun onSaveInstanceState(outState: Bundle) {
        sharedOwnerProvider?.let { outState.putString(SHARED_OWNER_PROVIDER, it.value) }
        super.onSaveInstanceState(outState)
    }
    private fun retireRouteStartup() {
        val previous = routeStartup ?: return
        routeStartup = null
        selectedInstanceId?.let { ProviderStartupScopeCleanup.retire(it, previous) } ?: previous.cancel()
    }
    override fun onDestroy() { revision++; retireRouteStartup(); accountReadiness.close(); preferences?.close(); controller?.close(); scope.cancel(); super.onDestroy() }
}
