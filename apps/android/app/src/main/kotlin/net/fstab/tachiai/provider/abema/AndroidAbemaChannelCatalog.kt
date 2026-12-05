package net.fstab.tachiai.provider.abema

import android.content.Context
import java.io.IOException
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import javax.net.ssl.HttpsURLConnection
import net.fstab.tachiai.feature.connections.*
import net.fstab.tachiai.platform.diagnostics.*
import net.fstab.tachiai.platform.network.*
import net.fstab.tachiai.presentation.*
import net.fstab.tachiai.provider.catalog.*
import net.fstab.tachiai.provider.abema.account.*

internal class AbemaCatalogRouteOwner private constructor(val instance: ProviderInstance, val profile: ConnectionProfile?,
    val configuredInstance: ProviderInstance, private val candidateProof: String?,
    private val poolProof: String?, private val poolCandidateProofs: List<String>,
    // The captured pool's routes for a binding's check (R4); none without a pool.
    val routes: net.fstab.tachiai.core.InstanceRoutes?) {
    // Direct construction is retained for provider-free ownership fixtures.
    constructor(instance: ProviderInstance, profile: ConnectionProfile?) : this(instance, profile, instance, null, null, emptyList(), null)
    // A viewer's worker-built route plan supplies this proof. The first worker
    // ownership check still reconciles its choice/profile with protected state.
    constructor(instance: ProviderInstance, profile: ConnectionProfile?, expectedProof: String) :
        this(instance, profile, instance, expectedProof, null, emptyList(), null)
    constructor(route: ProviderEffectiveRoute) : this(route.effectiveInstance, route.profile, route.configuredInstance, route.proof,
        route.poolProof, route.candidateProofs, route.routes)
    init { require(candidateProof == null || candidateProof.matches(Regex("[a-f0-9]{64}"))) }
    private val choice = checkNotNull(instance.setup.route)
    private val fingerprint = "${instance.id}|${instance.service.name}|${choice.mode.name}|${choice.connectionId ?: ""}|" +
        (profile?.let(::routeConfigurationKey) ?: "SYSTEM")
    fun sameOwnership(other: AbemaCatalogRouteOwner) = proof() == other.proof() && fingerprint == other.fingerprint
    // The route as the shared core's engine compares owners (R12): its choice
    // and opaque configuration, never the profile itself.
    val routeChoice get() = choice
    val routeConfiguration: String get() = profile?.let(::routeConfigurationKey)
        ?: if (choice.mode == SourceRouteMode.SYSTEM) SYSTEM_ROUTE_CONFIGURATION else MISSING_ROUTE_CONFIGURATION
    fun proof(): String = candidateProof ?: MessageDigest.getInstance("SHA-256").digest(fingerprint.toByteArray(Charsets.UTF_8))
        .joinToString("") { "%02x".format(it.toInt() and 255) }
    // Account-level route identity (#635 step 2): every candidate captured from
    // one route pool shares it, and a changed route list or profile
    // configuration changes it. An owner built without a pool uses its own proof.
    fun routePoolProof(): String = poolProof ?: proof()
    // Whether a caller's candidate proof was issued with this owner's pool.
    fun inRoutePool(candidateProof: String) = candidateProof == proof() || candidateProof in poolCandidateProofs
    override fun toString() = "AbemaCatalogRouteOwner(redacted)"
}

internal fun readAbemaCatalogRouteOwner(instanceId: String, readInstances: () -> List<ProviderInstance>,
    readProfile: (String) -> ConnectionProfile): AbemaCatalogRouteOwner =
    captureAbemaCatalogRouteOwner(instanceId, readInstances, { ids -> ids.associateWith(readProfile) })

// Production callers supply one coherent protected profile snapshot. A null
// proof chooses only the first configured candidate; no fallback happens here.
internal fun captureAbemaCatalogRouteOwner(instanceId: String, readInstances: () -> List<ProviderInstance>,
    readProfiles: (Set<String>) -> Map<String, ConnectionProfile>, expectedProof: String? = null): AbemaCatalogRouteOwner =
    AbemaCatalogRouteOwner(captureProviderRoutePool(instanceId, PrototypeService.ABEMA, readInstances, readProfiles).resolve(expectedProof))

// The stores' current owner for a captured owner's instance: the captured
// owner itself while they still resolve to it, kept across unchanged store
// revisions (#745), or the differing owner they now resolve to.
internal fun abemaCatalogRouteOwnerRead(reads: ProviderRouteOwnerReads, captured: AbemaCatalogRouteOwner,
    instanceId: String, expectedProof: String?): AbemaCatalogRouteOwner {
    var observed: AbemaCatalogRouteOwner? = null
    // The observed owner carries its pool's routes; it is the same owner.
    return reads.current(Triple(captured, instanceId, expectedProof)) { instances, profiles ->
        captureAbemaCatalogRouteOwner(instanceId, instances, profiles, expectedProof).also { observed = it }
            .takeIf(captured::sameOwnership)
    } ?: checkNotNull(observed)
}

// R12: whether the route settings still configure the captured owner's route,
// the same choice and configuration, after any other change to its instance's
// routes (the shared core's route_pool_repin). A failed or cancelled read, a
// removed instance or an edited or removed route keeps nothing.
internal fun abemaCatalogRouteKept(read: () -> net.fstab.tachiai.core.OwnerRead, captured: AbemaCatalogRouteOwner): Boolean {
    val settings = (read() as? net.fstab.tachiai.core.OwnerRead.Snapshot)?.settings ?: return false
    val routes = settings.instances.singleOrNull {
        it.instanceId == captured.instance.id && it.service == net.fstab.tachiai.core.RouteService.ABEMA
    } ?: return false
    return net.fstab.tachiai.core.routePoolRepin(routes, captured.routeChoice.toCore(), captured.routeConfiguration) != null
}

// The captured owner's proof while the stores still resolve to it, or null
// (#752): a catalog's owner check through its revision verdicts.
// The routes a binding checks (R4): the observed owner's pool. A pool that no
// longer resolves the pinned candidate throws its typed failure.
internal fun abemaCatalogOwnerRoutes(reads: ProviderRouteOwnerReads, captured: AbemaCatalogRouteOwner,
    instanceId: String, expectedProof: String?): net.fstab.tachiai.core.InstanceRoutes? =
    abemaCatalogRouteOwnerRead(reads, captured, instanceId, expectedProof).routes

// Whether the stores still resolve to the candidate an approval request names
// (#752). A mismatch throws or returns false, and only a match is kept.
internal fun abemaRequestedOwnerCurrent(reads: ProviderRouteOwnerReads, instanceId: String, ownerProof: String): Boolean =
    reads.current(instanceId to ownerProof) { instances, profiles ->
        captureAbemaCatalogRouteOwner(instanceId, instances, profiles, ownerProof).proof().takeIf { it == ownerProof }
    } != null

// Protected owner reads run on workers, outside lifecycle locks. A successful
// read cannot resurrect admission revoked while that read was in progress.
internal fun abemaCatalogOwnerCurrent(canRemainActive: () -> Boolean, readOwnerMatches: () -> Boolean): Boolean =
    canRemainActive() && (try { readOwnerMatches() } catch (_: Throwable) { false }) && canRemainActive()

// Constructed/called on workers. Local import owns the instance separately from
// metadata admission, so a broken saved route never becomes a System request.
internal fun androidAbemaChannelCatalog(context: Context, instanceId: String,
    setups: Map<PrototypeSource, SourceSetup>, canUse: () -> Boolean = { true }, expectedOwnerProof: String? = null,
    startupObservation: AbemaChannelStartupObservation? = null): ProviderCatalog {
    val application = context.applicationContext
    val diagnostics = FailureDiagnostics.create(application)
    fun instances() = providerInstanceStore(application).read { legacyProviderSettings(application) }
    val instance = checkNotNull(instances().singleOrNull { it.id == instanceId && it.service == PrototypeService.ABEMA })
    fun readOwner(expected: String?) = captureAbemaCatalogRouteOwner(instanceId, ::instances,
        { connectionProfileStore(application).snapshot(it) }, expected)
    val captured = runCatching { readOwner(expectedOwnerProof) }.onFailure { diagnostics.report(FailureStage.CATALOG_LOAD, it) }.getOrNull()
    val routeAdmission = ProviderRouteAdmission(captured?.proof() ?: expectedOwnerProof)
    // Every catalog request, publication and account gate re-checks the
    // captured owner (#752); unchanged store revisions keep its last verdict.
    val ownerReads = ProviderRouteOwnerReads(providerInstanceStore(application), connectionProfileStore(application),
        { legacyProviderSettings(application) })
    val lock = Any()
    var closed = false
    var cleanupFailed = false
    fun canRemainActive(): Boolean = canUse() && routeAdmission.canContinue() && !ProviderStartupScopeCleanup.isPoisoned(instanceId) &&
        !synchronized(lock) { closed || cleanupFailed }
    fun current(): Boolean = routeAdmission.check(::canRemainActive) { expected ->
        if (captured == null) null else runCatching { abemaCatalogOwnerRoutes(ownerReads, captured, instanceId, expected) }
            .onFailure { if (it is ProviderRoutePoolException) throw it; diagnostics.report(FailureStage.CATALOG_LOAD, it) }.getOrNull()
    }
    startupObservation?.bindCurrent(::current)
    fun canImport(): Boolean = canUse() && !synchronized(lock) { closed } &&
        runCatching { instances().any { it.id == instanceId && it.service == PrototypeService.ABEMA } }
            .onFailure { diagnostics.report(FailureStage.CATALOG_LOAD, it) }.getOrDefault(false)
    val channels = AbemaChannelCatalog(instanceId, transportFactory = { gate ->
        OwnedAbemaChannelTransport(captured?.profile, canRequest = { gate() && current() },
            onCleanupFailure = { synchronized(lock) { cleanupFailed = true } }, diagnostics = diagnostics,
            onTransportFailure = { startupObservation?.failure(it) },
            onResponse = { startupObservation?.response(it) }).also { owned -> startupObservation?.own { owned.cleanupConfirmed } }
    }, canPublish = ::current, episodeTransportFactory = if (captured == null) null else { gate ->
        AndroidAbemaEpisodeMetadataClient(application, instanceId, captured.proof(),
            canRequest = { gate() && current() }, canRemainActive = ::canRemainActive)
    }, slotTransportFactory = if (captured == null) null else { gate ->
        AndroidAbemaSlotMetadataClient(application, instanceId, captured.proof(),
            canRequest = { gate() && current() }, canRemainActive = ::canRemainActive)
    })
    val schedule = AbemaScheduleCatalog(channels,
        transportFactory = if (captured == null || android.os.Build.VERSION.SDK_INT < 28) null else { gate ->
            AndroidAbemaSeriesMetadataClient(application, instanceId, captured.proof(),
                canRequest = { gate() && current() }, canRemainActive = ::canRemainActive)
        }, canPublish = ::current)
    val search = AbemaSearchCatalog(schedule,
        transportFactory = if (captured == null || android.os.Build.VERSION.SDK_INT < 28) null else { gate ->
            AndroidAbemaSeriesMetadataClient(application, instanceId, captured.proof(),
                canRequest = { gate() && current() }, canRemainActive = ::canRemainActive)
        }, canPublish = ::current)
    val publicCatalog = AbemaSeriesChildrenCatalog(search,
        transportFactory = if (captured == null || android.os.Build.VERSION.SDK_INT < 28) null else { gate ->
            AndroidAbemaSeriesMetadataClient(application, instanceId, captured.proof(),
                canRequest = { gate() && current() }, canRemainActive = ::canRemainActive)
        }, canPublish = ::current,
        replayTransportFactory = if (captured == null || android.os.Build.VERSION.SDK_INT < 28) null else { gate ->
            AndroidAbemaSeriesMetadataClient(application, instanceId, captured.proof(),
                canRequest = { gate() && current() }, canRemainActive = ::canRemainActive)
        })
    // Account proof is worker-owned and cannot start Connect or mutate storage.
    // Its cleanup gate is separate so an unverified collection does not disable
    // independently usable public discovery or local configured-item management.
    val accountPoisoned = AbemaAccountWorkers.poisoned(instanceId)
    fun accountCurrent() = !accountPoisoned.get() && current()
    fun accountActive() = !accountPoisoned.get() && canRemainActive()
    fun accountBinding(kind: AbemaCollectionKind) = captured?.let { owner ->
        AbemaCollectionAccountBinding(
            store = AbemaAccountGrantStore(instanceId, AndroidAbemaAccountStorage(application, instanceId)),
            instanceId = instanceId,
            ownerProof = owner.proof(),
            sameOwner = ::accountCurrent,
            canRemainActive = ::accountActive,
            prepareValidationFactory = { gate, foreground ->
                AndroidAbemaAccountBootstrapClient(application, instanceId, owner.proof(),
                    canRequest = { gate() && accountCurrent() }, canRemainActive = foreground)
            },
            profileTransportFactory = { gate ->
                OwnedAbemaAccountTransport(owner.profile, { gate() && accountCurrent() }, { accountPoisoned.set(true) })
            },
            collectionTransportFactory = { bearer, gate ->
                OwnedAbemaMyListTransport(owner.profile, bearer, { gate() && accountCurrent() },
                    onCleanupFailure = { accountPoisoned.set(true) }, diagnostics = diagnostics, kind = kind)
            },
            elapsedMs = android.os.SystemClock::elapsedRealtime,
            wallMs = System::currentTimeMillis,
            onCleanupFailure = { accountPoisoned.set(true) },
            kind = kind,
            sharedAccountFactory = {
                AndroidAbemaAccountAccessOwners.attach(application, instanceId, owner.proof(), refresh = true)
            },
        )
    }
    val account = accountBinding(AbemaCollectionKind.MY_LIST)
    val history = accountBinding(AbemaCollectionKind.HISTORY)
    fun access(binding: AbemaCollectionAccountBinding?, selected: AbemaCollectionKind): AbemaCollectionAccountAccess =
        binding ?: object : AbemaCollectionAccountAccess {
        override val kind = selected
        override fun access() = CatalogAccess.NOT_VERIFIED
        override fun lease(): AbemaCollectionLease? = null
    }
    val catalog = AbemaAccountCollectionsCatalog(publicCatalog, access(account, AbemaCollectionKind.MY_LIST),
        canUse = ::canRemainActive, history = access(history, AbemaCollectionKind.HISTORY))
    val owned = object : ProviderCatalog by catalog {
        override fun close() {
            if (!synchronized(lock) { if (closed) false else { closed = true; true } }) return
            try { catalog.close() } finally { try { account?.close() } finally { history?.close() } }
        }
        override fun toString() = "AndroidAbemaChannelCatalog(redacted)"
    }
    return AbemaLocalImportCatalog(instance, setups, metadata = owned, canImport = ::canImport)
}

internal class OwnedAbemaChannelTransport(
    private val profile: ConnectionProfile?,
    private val canRequest: () -> Boolean,
    private val createRoute: (ConnectionProfile?, RoutePreparation) -> RouteSession = { selected, preparation ->
        RouteSession.createAbemaCatalog(selected, preparation)
    },
    private val createTransport: ((URL) -> HttpsURLConnection, () -> Boolean) -> AbemaChannelTransport = { open, gate ->
        AbemaChannelHttpTransport(open = open, canRequest = gate)
    },
    private val onCleanupFailure: () -> Unit = {},
    private val diagnostics: FailureReporter = FailureReporter.NONE,
    private val onTransportFailure: (ProviderTransportEvidence?) -> Unit = {},
    private val onResponse: (Int) -> Unit = {},
    private val cleanupWaitMs: Long = 1000,
) : AbemaChannelTransport {
    companion object {
        private val retained = java.util.concurrent.ConcurrentLinkedQueue<List<Any>>()
        private val cancellationWorkers = ThreadPoolExecutor(2, 2, 0, TimeUnit.MILLISECONDS,
            ArrayBlockingQueue(32), { task -> Thread(task, "abema-catalog-cancel").apply { isDaemon = true } })
    }
    private val lock = Any()
    private var closed = false
    private var revision = 0L
    private var preparation: RoutePreparation? = null
    private var active: AbemaChannelTransport? = null
    private var activeRoute: RouteSession? = null
    private var cancelSignalled: AbemaChannelTransport? = null
    private var preparationCancelSignalled: RoutePreparation? = null
    private var cancellationDone: CountDownLatch? = null
    private var finishing = false
    private var cleanupPoisoned = false
    val cleanupConfirmed: Boolean get() = synchronized(lock) {
        !cleanupPoisoned && preparation == null && active == null
    }

    override fun fetch(): AbemaChannelResponse {
        val preparing = RoutePreparation(diagnostics)
        val current = synchronized(lock) {
            check(!closed && preparation == null)
            preparation = preparing
            finishing = false
            revision
        }
        fun allowed() = synchronized(lock) { !closed && revision == current } && canRequest()
        var route: RouteSession? = null
        var transport: AbemaChannelTransport? = null
        try {
            if (!allowed()) throw IOException("Channel catalog unavailable")
            route = createRoute(profile, preparing)
            synchronized(lock) { activeRoute = route }
            if (!allowed()) throw IOException("Channel catalog unavailable")
            val ownedRoute = route
            transport = createTransport({ url ->
                check(validAbemaChannelUrl(url))
                if (!allowed()) throw IOException("Channel catalog unavailable")
                ownedRoute.open(url)
            }, ::allowed)
            synchronized(lock) {
                if (closed || revision != current) throw IOException("Channel catalog unavailable")
                active = transport
            }
            val response = transport.fetch()
            if (!allowed()) throw IOException("Channel catalog unavailable")
            onResponse(response.status)
            return response
        } catch (error: Exception) {
            onTransportFailure((error as? ProviderTransportFailureCarrier)?.transportFailure)
            if (allowed()) diagnostics.report(FailureStage.CATALOG_LOAD, error)
            throw error
        } finally {
            val cancellation = synchronized(lock) { finishing = true; cancellationDone }
            var failed = false
            // Lifecycle cancellation only signals. Its HTTP worker must finish
            // before the request worker releases the dependent route.
            try { if (cancellation?.await(cleanupWaitMs, TimeUnit.MILLISECONDS) == false) failed = true }
            catch (_: InterruptedException) { Thread.currentThread().interrupt(); failed = true }
            synchronized(lock) { failed = failed || cleanupPoisoned }
            try { transport?.close() } catch (error: Throwable) { diagnostics.report(FailureStage.CATALOG_CLOSE, error); failed = true }
            if (!preparing.cleanupConfirmed) failed = true
            if (!failed) {
                try { route?.close() } catch (error: Throwable) { diagnostics.report(FailureStage.CATALOG_CLOSE, error); failed = true }
            }
            if (!preparing.cleanupConfirmed) failed = true
            if (failed) {
                retained.add(listOfNotNull(this, preparing, route, transport))
                failCleanup()
            }
            synchronized(lock) {
                if (preparation === preparing) {
                    preparation = null; active = null; activeRoute = null; cancelSignalled = null
                    preparationCancelSignalled = null; cancellationDone = null
                }
            }
            if (failed) throw IOException("Catalog route cleanup failed")
            if (!allowed()) throw IOException("Channel catalog unavailable")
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
                try { transport.cancelActiveRequest() } catch (error: Throwable) {
                    diagnostics.report(FailureStage.CATALOG_CLOSE, error); failCleanup()
                } finally { pending.third?.countDown() }
            } } catch (error: RejectedExecutionException) {
                diagnostics.report(FailureStage.CATALOG_CLOSE, error)
                try { failCleanup() } finally { pending.third?.countDown() }
            }
        }
    }
    private fun failCleanup() {
        val first = synchronized(lock) {
            val first = !cleanupPoisoned
            cleanupPoisoned = true
            if (first) retained.add(listOfNotNull(this, preparation, active, activeRoute))
            first
        }
        close(); if (first) onCleanupFailure()
    }
    override fun close() {
        if (!synchronized(lock) { if (closed) false else { closed = true; true } }) return
        cancelActiveRequest()
    }
    override fun toString() = "OwnedAbemaChannelTransport(redacted)"
}
