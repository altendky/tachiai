package net.fstab.tachiai.provider.twitch.catalog

import android.content.Context
import java.io.File
import java.net.URL
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import net.fstab.tachiai.core.SettingsLine
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.settingsText
import net.fstab.tachiai.feature.connections.*
import net.fstab.tachiai.model.providerMayHoldTwitchCatalog
import net.fstab.tachiai.platform.network.*
import net.fstab.tachiai.platform.diagnostics.*
import net.fstab.tachiai.platform.storage.AndroidPrivateSecretStore
import net.fstab.tachiai.platform.storage.twitchCatalogInstanceBindingName
import net.fstab.tachiai.presentation.*
import net.fstab.tachiai.provider.twitch.DeviceAuthResponse
import net.fstab.tachiai.provider.twitch.DeviceRequestPaused
import net.fstab.tachiai.provider.twitch.SMART_TV_TWITCH_CLIENT_ID

private val twitchCatalogMaintenance = TwitchCatalogMaintenanceRegistry()

// Constructing a competing registry entry allocates no timer or worker. Only
// admitted proof schedules work; cancelled entries leave no delayed queue item.
private object TwitchCatalogMaintenanceScheduling {
    private val timer by lazy { ScheduledThreadPoolExecutor(1, { task ->
        Thread(task, "twitch-maintenance-timer").apply { isDaemon = true }
    }).apply { removeOnCancelPolicy = true } }
    private val workers by lazy { ThreadPoolExecutor(2, 2, 0, TimeUnit.MILLISECONDS,
        ArrayBlockingQueue(32), { task -> Thread(task, "twitch-maintenance-worker").apply { isDaemon = true } }) }
    fun schedule(delayMs: Long, callback: () -> Unit): AutoCloseable {
        val pending = timer.schedule(Runnable { callback() }, delayMs, TimeUnit.MILLISECONDS)
        return AutoCloseable { pending.cancel(false) }
    }
    fun dispatch(work: () -> Unit): Boolean = try { workers.execute(work); true }
        catch (_: RejectedExecutionException) { false }
}

// All registry/profile/keystore calls stay on workers. A saved System choice is
// intentional; an absent, inherited or broken imported choice is never System.
internal class TwitchCatalogRouteOwner(val effective: ProviderEffectiveRoute) {
    val routes get() = effective.routes
    val instance = effective.effectiveInstance
    val profile = effective.profile
    val proof get() = effective.proof
    val routeIdentity get() = effective.routeIdentity
    // Fixture compatibility. Production captures every profile in the saved
    // pool together through ConnectionProfileStore.snapshot.
    constructor(instance: ProviderInstance, profile: ConnectionProfile?) : this(
        captureProviderRoutePool(instance.id, instance.service, { listOf(instance) }, { ids ->
            check(instance.setup.routes.size <= 1)
            ids.associateWith { checkNotNull(profile) }
        }).resolve())
    private val choice = checkNotNull(instance.setup.route)
    val presentation = TwitchCatalogConnectionOwner(instance.id, instance.name, choice.title,
        proof)
    override fun toString() = "TwitchCatalogRouteOwner(redacted)"
}

internal fun captureTwitchCatalogRouteOwner(instanceId: String, readInstances: () -> List<ProviderInstance>,
    readProfiles: (Set<String>) -> Map<String, ConnectionProfile>, expectedProof: String? = null,
    onInstanceObserved: (ProviderInstance) -> Unit = {}): TwitchCatalogRouteOwner =
    TwitchCatalogRouteOwner(captureProviderRoutePool(instanceId, PrototypeService.TWITCH,
        { readInstances().also { instances ->
            instances.singleOrNull { it.id == instanceId && it.service == PrototypeService.TWITCH }
                ?.let(onInstanceObserved)
        } }, readProfiles).resolve(expectedProof))

// #991 R6, R12: a playing feed's connection follows its playback run's owner
// instead of failing closed at any change to its instance's routes (R4). After
// the binding's first read pins its route, each owner check asks the run:
// true while the run still plays through that route, false once it does not
// (for good), null for a cancelled read (refusing only that check).
internal class TwitchCatalogRunOwner(private val followRun: () -> Boolean?) {
    private val refused = AtomicBoolean()
    fun canContinue() = !refused.get()
    fun follows(): Boolean? {
        if (refused.get()) return false
        val follows = try { followRun() } catch (error: Throwable) {
            if (runCatching { throwIfTwitchCatalogReadCancelled(error) }.isFailure) return null
            false
        }
        if (follows == false) refused.set(true)
        return follows
    }
    override fun toString() = "TwitchCatalogRunOwner(redacted)"
}

// `followRun`: the binding belongs to a playing feed (see TwitchCatalogRunOwner).
// Its shared maintenance is separate from bindings that fail closed, so their
// refusal after a route-list edit cannot stop the playing feed.
internal fun androidTwitchCatalogConnectionBinding(context: Context,
    instanceId: String, canUse: () -> Boolean = { true }, expectedOwnerProof: String? = null,
    followRun: (() -> Boolean?)? = null): TwitchCatalogConnectionBinding {
    val application = context.applicationContext
    AndroidPrivateSecretStore.removeRetiredTwitchRegistration(application)
    val diagnostics = FailureDiagnostics.create(application)
    // Retain wrappers and key handles only. Each reconciliation still reads
    // the current encrypted files. Every request, commit and maintenance gate
    // re-checks the owner (#752): unchanged store revisions keep its last
    // verdict, and any changed record is decrypted and reconciled afresh.
    val instances = providerInstanceStore(application, reuseReadKey = true)
    val profiles = connectionProfileStore(application, reuseReadKey = true)
    val ownerReads = ProviderRouteOwnerReads(instances, profiles, { legacyProviderSettings(application) })
    class Snapshot(val presentation: TwitchCatalogConnectionOwner, val profile: ConnectionProfile?, val proof: String? = null)
    val routeAdmission = ProviderRouteAdmission(expectedOwnerProof)
    val sharedMaintenance = AtomicReference<TwitchCatalogMaintenanceRegistry.Handle?>()
    val displayInstance = AtomicReference<ProviderInstance?>()
    val runOwner = followRun?.let(::TwitchCatalogRunOwner)
    val pinned = AtomicReference<Snapshot?>()
    fun unavailable(): Snapshot {
        val instance = displayInstance.get()
        val choice = instance?.setup?.route
        return Snapshot(TwitchCatalogConnectionOwner(instanceId, instance?.name ?: "Twitch", settingsText(SettingsLine.SavedRouteUnavailable).render(),
            "UNAVAILABLE|$instanceId|${choice?.mode}|${choice?.connectionId}", routeUsable = false), null)
    }
    fun readOwner(): Snapshot {
        require(validProviderInstanceId(instanceId))
        // A playing feed's later checks follow its run rather than this pool.
        if (runOwner != null) pinned.get()?.let { owner ->
            val follows = runOwner.follows()
            throwIfTwitchCatalogReadCancelled()
            return if (follows == true) owner else unavailable()
        }
        var resolved: TwitchCatalogRouteOwner? = null
        val matched = routeAdmission.check({ sharedMaintenance.get()?.canContinue() != false },
            readCancelled = { Thread.currentThread().isInterrupted }) { expected ->
            twitchCatalogOwnerProof({
                twitchCatalogRouteOwnerRead(ownerReads, instanceId, expected, displayInstance::set)
                    .also { resolved = it }.routes
            }, { error -> diagnostics.report(FailureStage.CATALOG_AUTH_OWNER, error) })
        }
        if (!routeAdmission.canContinue()) sharedMaintenance.get()?.revoke()
        throwIfTwitchCatalogReadCancelled()
        if (!matched) resolved = null
        val owner = resolved
        return if (owner != null) Snapshot(owner.presentation, owner.profile, owner.proof) else unavailable()
    }
    val captured = readOwner()
    if (captured.presentation.routeUsable) pinned.set(captured)
    // [finishing]: a refresh that may not be stopped outlives its viewer. A
    // run that ended no longer answers, while a changed route still refuses.
    fun ownerCurrent(finishing: Boolean): Boolean = if (finishing && runOwner != null) runOwner.follows() != false
        else readOwner().presentation.let { it.routeUsable && captured.presentation.sameOwnership(it) }
    fun maintenanceOwner(finishing: Boolean): Boolean = captured.presentation.routeUsable &&
        !ProviderStartupScopeCleanup.isPoisoned(instanceId) &&
        routeAdmission.canContinue() && sharedMaintenance.get()?.canContinue() != false &&
        !TwitchContinueWatchingAdmission.poisoned(instanceId) &&
        !TwitchCatalogConnectionWrites.isPending(instanceId) && !TwitchCatalogConnectionWrites.isFailed(instanceId) &&
        runCatching { ownerCurrent(finishing) }.onFailure { throwIfTwitchCatalogReadCancelled(it); diagnostics.report(FailureStage.CATALOG_AUTH_OWNER, it) }.getOrDefault(false)
    val storage = "${application.packageName}|${application.noBackupFilesDir.canonicalPath}|" +
        twitchCatalogInstanceBindingName(instanceId)
    val maintenance = twitchCatalogMaintenance.acquire(TwitchCatalogMaintenanceScope(storage,
        captured.presentation, SMART_TV_TWITCH_CLIENT_ID, TWITCH_CATALOG_SCOPE, followsRun = runOwner != null)) { onIdle ->
        TwitchCatalogMaintenanceCoordinator(androidTwitchCatalogGrantStore(application, instanceId),
            // canRequest asks canCommit, which knows whether a refresh is finishing.
            transportFactory = { canRequest ->
                check(maintenanceOwner(true))
                lateinit var owned: OwnedTwitchCatalogTransport
                owned = OwnedTwitchCatalogTransport(captured.profile,
                    canRequest = canRequest,
                    onCleanupFailure = { TwitchContinueWatchingAdmission.poison(instanceId, owned) },
                    diagnostics = diagnostics)
                owned
            }, canCommit = ::maintenanceOwner, onIdle = onIdle,
            schedule = TwitchCatalogMaintenanceScheduling::schedule, dispatch = TwitchCatalogMaintenanceScheduling::dispatch)
    }
    sharedMaintenance.set(maintenance)
    val store = maintenance.coordinator.store
    return object : TwitchCatalogConnectionBinding {
        private val lock = Any()
        private var closed = false
        private var cleanupFailed = false
        private val transports = mutableSetOf<TwitchCatalogTransport>()
        private val sessions = mutableSetOf<TwitchCatalogSession>()
        // Main-looper publication admission must never reread the registry,
        // imported profile or encrypted grant. Durable checks remain below.
        override fun canPublishLocally(): Boolean = canUse() && captured.presentation.routeUsable &&
            !ProviderStartupScopeCleanup.isPoisoned(instanceId) &&
            routeAdmission.canContinue() && runOwner?.canContinue() != false && maintenance.canContinue() &&
            !TwitchContinueWatchingAdmission.poisoned(instanceId) &&
            !synchronized(lock) { closed || cleanupFailed }
        private fun currentOwner(): Boolean = canPublishLocally() &&
            runCatching { val current = readOwner().presentation
                current.routeUsable && captured.presentation.sameOwnership(current)
            }.onFailure { throwIfTwitchCatalogReadCancelled(it); diagnostics.report(FailureStage.CATALOG_AUTH_OWNER, it) }.getOrDefault(false)
        override fun owner() = readOwner().presentation
        override val cleanupConfirmed get() = !TwitchContinueWatchingAdmission.poisoned(instanceId) &&
            synchronized(lock) { !cleanupFailed && transports.all { (it as? OwnedTwitchCatalogTransport)?.cleanupConfirmed == true } &&
                sessions.none { it.cleanupUncertain } }
        private fun newSession(attach: Boolean) = synchronized(lock) {
            check(!closed)
            TwitchCatalogSession(store, transportFactory = ::transport, canCommit = ::currentOwner,
                maintenance = maintenance.coordinator, canParticipate = ::canPublishLocally).also {
                    if (attach) it.attach()
                    sessions.add(it)
                }
        }
        override fun session() = newSession(true)
        override fun startupSession() = newSession(false)
        override fun transport(canRequest: () -> Boolean): TwitchCatalogTransport {
            check(currentOwner())
            // The accepted account action may outlive the catalog scope it
            // retired. Wait on this worker before allocating another backend;
            // a cancelled startup predicate exits its own retirement promptly.
            if (!awaitTwitchCatalogStartupCleanup(instanceId,
                    android.os.SystemClock.elapsedRealtime() + 30_000L,
                    { canRequest() && currentOwner() })) throw DeviceRequestPaused()
            lateinit var owned: OwnedTwitchCatalogTransport
            owned = OwnedTwitchCatalogTransport(captured.profile,
                canRequest = { canRequest() && currentOwner() },
                onCleanupFailure = {
                    synchronized(lock) { cleanupFailed = true }
                    TwitchContinueWatchingAdmission.poison(instanceId, owned)
                },
                diagnostics = diagnostics,
                onClose = { synchronized(lock) { transports.remove(owned) } })
            synchronized(lock) { check(!closed); transports.add(owned) }
            return owned
        }
        override fun close() {
            val owned = synchronized(lock) {
                closed = true
                (transports.toList() to sessions.toList()).also { transports.clear(); sessions.clear() }
            }
            var failure: Throwable? = null
            val resources: List<AutoCloseable> = owned.second + owned.first
            for (resource in resources) {
                try { resource.close() } catch (error: Throwable) { if (failure == null) failure = error }
            }
            try { maintenance.close() } catch (error: Throwable) { if (failure == null) failure = error }
            failure?.let { throw it }
        }
        override fun toString() = "TwitchCatalogConnectionBinding(redacted)"
    }
}

internal fun awaitTwitchCatalogStartupCleanup(instanceId: String, deadlineElapsedMs: Long,
    canUse: () -> Boolean,
    isReady: (String) -> Boolean = ProviderStartupScopeCleanup::isReady,
    awaitReady: (String, Long, () -> Boolean) -> ProviderStartupCleanupAdmission = ProviderStartupScopeCleanup::awaitReady,
): Boolean = canUse() && (isReady(instanceId) ||
    awaitReady(instanceId, deadlineElapsedMs, canUse) == ProviderStartupCleanupAdmission.READY) && canUse()

// The shared-model grant, migrating the legacy authorization record on first read (#991).
internal fun androidTwitchCatalogGrantStore(context: Context, instanceId: String) =
    TwitchCatalogGrantStore(AndroidPrivateSecretStore.modelTwitchGrant(context, instanceId, reuseReadKey = true),
        instanceId, File(context.noBackupFilesDir, "twitch-catalog-$instanceId.lock"),
        legacy = AndroidPrivateSecretStore.twitchCatalogInstance(context, instanceId))

// Explicit failed-clear recovery needs neither a readable registry nor a route.
// The immutable internal activity UUID selects only its isolated catalog record.
internal fun forgetAndroidTwitchCatalogConnection(context: Context, instanceId: String): TwitchCatalogSessionResult =
    TwitchCatalogSession(androidTwitchCatalogGrantStore(context.applicationContext, instanceId),
        transportFactory = { error("Local clearing cannot open a transport") }, canCommit = { false }).use { it.forget() }

// ProvidersActivity's worker, after the registry removal of a Twitch instance
// committed (#924). The clear runs as a tracked Forget write, so a settings
// screen still open for the instance waits for it; failures are diagnostics
// only, since the instance is gone.
internal fun androidTwitchCatalogInstanceRemoved(context: Context, instanceId: String) {
    val application = context.applicationContext
    val diagnostics = runCatching { FailureDiagnostics.create(application) }.getOrNull()
    fun failed(error: Throwable?) { runCatching { diagnostics?.report(FailureStage.CATALOG_AUTH_STORAGE, error) } }
    val worker = Executor { task ->
        val write = CoroutineScope(SupervisorJob() + Dispatchers.IO).launch(start = CoroutineStart.LAZY) { task.run() }
        TwitchCatalogConnectionWrites.track(instanceId, write); write.start()
    }
    try {
        TwitchCatalogInstanceRemoval(instanceId, androidTwitchCatalogGrantStore(application, instanceId), worker,
            { twitchCatalogMaintenance.revokeInstance(instanceId) },
            { cleared -> TwitchCatalogConnectionWrites.markFailure(instanceId, !cleared) }, ::failed).remove()
    } catch (error: Exception) { failed(error) }
}

internal fun hasPendingAndroidTwitchCatalogForget(context: Context, instanceId: String): Boolean {
    require(providerMayHoldTwitchCatalog(instanceId))
    val directory = context.applicationContext.noBackupFilesDir
    check(directory.canRead())
    return File(directory, "twitch-catalog-$instanceId.lock.forget-pending").exists()
}

// A request owns its temporary route and always releases it on the worker that
// performed HTTP. Cancellation signals preparation immediately; disconnect is
// scheduled so lifecycle callbacks never join a native route or network worker.
internal class OwnedTwitchCatalogTransport(
    private val profile: ConnectionProfile?,
    private val canRequest: () -> Boolean,
    private val createRoute: ((ConnectionProfile?, RoutePreparation) -> RouteSession)? = null,
    private val createTransport: ((URL) -> javax.net.ssl.HttpsURLConnection, () -> Boolean) -> TwitchCatalogTransport = { open, gate ->
        TwitchCatalogAuthTransport(open = open, canRequest = gate)
    },
    private val onClose: () -> Unit = {},
    private val onCleanupFailure: () -> Unit = {},
    private val diagnostics: FailureReporter = FailureReporter.NONE,
    private val createBackend: (ConnectionProfile, RouteProxySecurity, RoutePreparation) -> RouteBackend = { selected, security, preparation ->
        selected.protocol.createBackend(selected, security, preparation)
    },
) : TwitchCatalogTransport {
    companion object { private val cancellationWorkers = ThreadPoolExecutor(2, 2, 0, TimeUnit.MILLISECONDS,
        ArrayBlockingQueue(32), { task -> Thread(task, "twitch-catalog-cancel").apply { isDaemon = true } }) }
    private val lock = Any()
    private var closed = false
    private var revision = 0L
    private var preparation: RoutePreparation? = null
    private var active: TwitchCatalogTransport? = null
    private var activeRoute: RouteSession? = null
    private var activeBackend: RouteBackend? = null
    private var cancelSignalled: TwitchCatalogTransport? = null
    private var preparationCancelSignalled: RoutePreparation? = null
    private var cancellationDone: CountDownLatch? = null
    private var cleanupUncertain = false
    private var finishing = false
    val cleanupConfirmed get() = synchronized(lock) { !cleanupUncertain && preparation == null }
    // The shared admission owner retains this transport after uncertainty. Keep
    // the actual route/preparation/HTTP owners alive even after finally clears
    // the active-request fields; a successful sibling close is not their proof.
    private val uncertainOwners = mutableSetOf<Any>()
    override fun device() = exchange { it.device() }
    override fun poll(deviceCode: String) = exchange { it.poll(deviceCode) }
    override fun validate(accessToken: String) = exchange { it.validate(accessToken) }
    override fun refresh(refreshToken: String) = exchange { it.refresh(refreshToken) }
    override fun revoke(accessToken: String) = exchange { it.revoke(accessToken) }

    private fun exchange(request: (TwitchCatalogTransport) -> DeviceAuthResponse): DeviceAuthResponse {
        val preparing = RoutePreparation(diagnostics)
        val current = synchronized(lock) {
            check(!closed && preparation == null)
            preparation = preparing
            finishing = false
            revision
        }
        fun allowed() = synchronized(lock) { !closed && revision == current } && canRequest()
        var route: RouteSession? = null
        var transport: TwitchCatalogTransport? = null
        var backend: RouteBackend? = null
        var fatalConstruction: Throwable? = null
        try {
            if (!allowed()) throw DeviceRequestPaused()
            route = createRoute?.invoke(profile, preparing) ?: RouteSession.createTwitchCatalog(profile, preparing) { selected, security ->
                // Capture before proxy-port access, post-create admission or
                // constructor rollback can fail without returning a route.
                createBackend(selected, security, preparing).also {
                    backend = it; synchronized(lock) { activeBackend = it }
                }
            }
            synchronized(lock) { activeRoute = route }
            if (!allowed()) throw DeviceRequestPaused()
            val ownedRoute = route
            transport = createTransport({ url ->
                check(url.toExternalForm() in setOf("https://id.twitch.tv/oauth2/device",
                    "https://id.twitch.tv/oauth2/token", "https://id.twitch.tv/oauth2/validate",
                    "https://id.twitch.tv/oauth2/revoke"))
                if (!allowed()) throw DeviceRequestPaused()
                ownedRoute.open(url)
            }, ::allowed)
            synchronized(lock) { if (closed || revision != current) throw DeviceRequestPaused(); active = transport }
            val response = request(transport)
            if (!allowed()) throw DeviceRequestPaused()
            return response
        } catch (error: Throwable) {
            if (error !is Exception && route == null && backend != null) fatalConstruction = error
            if (error is Exception) {
                if (!allowed()) throw DeviceRequestPaused()
                diagnostics.report(FailureStage.CATALOG_AUTH_REQUEST, error)
            }
            throw error
        } finally {
            val cancellation = synchronized(lock) { finishing = true; cancellationDone }
            var failed = fatalConstruction != null
            try { transport?.close() } catch (error: Throwable) { diagnostics.report(FailureStage.CATALOG_AUTH_CLEANUP, error); failed = true }
            // Cancellation runs away from lifecycle callbacks. Its disconnect
            // must finish before the worker releases the dependent route or
            // publishes success; an unresolved HTTP owner keeps that route.
            try { if (cancellation?.await(1000, TimeUnit.MILLISECONDS) == false) failed = true }
            catch (_: InterruptedException) { Thread.currentThread().interrupt(); failed = true }
            synchronized(lock) {
                failed = failed || cleanupUncertain
            }
            if (!failed && !preparing.cleanupConfirmed) failed = true
            if (!failed) {
                try { route?.close() } catch (error: Throwable) { diagnostics.report(FailureStage.CATALOG_AUTH_CLEANUP, error); failed = true }
            }
            if (!failed && !preparing.cleanupConfirmed) failed = true
            synchronized(lock) {
                if (failed) uncertainOwners.addAll(listOfNotNull(preparing, transport, route, backend))
            }
            if (failed) failCleanup()
            synchronized(lock) {
                if (preparation === preparing) {
                    preparation = null; active = null; activeRoute = null; activeBackend = null
                    cancelSignalled = null; preparationCancelSignalled = null; cancellationDone = null
                }
            }
            fatalConstruction?.let { throw it }
            if (failed) throw java.io.IOException("Catalog route cleanup failed")
            if (!allowed()) throw DeviceRequestPaused()
        }
    }
    override fun cancelActiveRequest() {
        val pending = synchronized(lock) {
            revision++
            val preparing = preparation?.takeUnless { finishing || it === preparationCancelSignalled }
            val request = active?.takeUnless { finishing || it === cancelSignalled }
            val parts = (if (preparing != null) 1 else 0) + (if (request != null) 1 else 0)
            val done = if (parts > 0) CountDownLatch(parts).also {
                preparationCancelSignalled = preparing; cancelSignalled = request; cancellationDone = it
            } else null
            Triple(preparing, request, done)
        }
        pending.first?.let { preparing ->
            try { if (!preparing.cancel()) failCleanup() }
            finally { pending.third?.countDown() }
        }
        pending.second?.let { transport ->
            try { cancellationWorkers.execute {
                try { transport.cancelActiveRequest() } catch (_: Throwable) { failCleanup() }
                finally { pending.third?.countDown() }
            } } catch (_: RejectedExecutionException) { failCleanup(); pending.third?.countDown() }
        }
    }
    private fun failCleanup() {
        val first = synchronized(lock) {
            val first = !cleanupUncertain
            cleanupUncertain = true
            uncertainOwners.addAll(listOfNotNull(preparation, active, activeRoute, activeBackend))
            first
        }
        close(); if (first) onCleanupFailure()
    }
    override fun close() {
        if (!synchronized(lock) { if (closed) false else { closed = true; true } }) return
        cancelActiveRequest()
        onClose()
    }
    override fun toString() = "OwnedTwitchCatalogTransport(redacted)"
}
