package net.fstab.tachiai.platform.network

import android.content.Context
import net.fstab.tachiai.core.InstanceRoutes
import net.fstab.tachiai.core.OwnerRead
import net.fstab.tachiai.core.RouteSettings
import net.fstab.tachiai.feature.connections.legacyProviderSettings
import net.fstab.tachiai.feature.connections.providerInstanceStore
import net.fstab.tachiai.presentation.ProviderInstance
import net.fstab.tachiai.presentation.SourceRouteMode

// The route engine's settings (#991 R1): every provider instance's configured
// routes in registry order, each saved route as its configuration key (or
// MISSING) and display name. Profiles, credentials and URLs stay here.
//
// Read twice like a pool capture (#752): a registry or profile change between
// the reads is an inconsistent read and fails, never a mixed snapshot.
internal fun captureRouteSettings(readInstances: () -> List<ProviderInstance>,
    readProfiles: (Set<String>) -> Map<String, ConnectionProfile>): RouteSettings {
    fun identities(instances: List<ProviderInstance>) = instances.map { instance ->
        Triple(instance.id, instance.service, instance.setup.routes.map { it.mode to it.connectionId })
    }
    fun keys(instances: List<ProviderInstance>): Pair<Map<String, ConnectionProfile>, Map<String, String>> {
        val ids = instances.flatMap { it.setup.routes }.mapNotNull { it.connectionId }.toSet()
        if (ids.isEmpty()) return emptyMap<String, ConnectionProfile>() to emptyMap()
        val profiles = readProfiles(ids).also { check(it.keys.all(ids::contains)) }.toMap()
        return profiles to ids.associateWith { id -> profiles[id]?.let(::routeConfigurationKey) ?: MISSING_ROUTE_CONFIGURATION }
    }
    val first = readInstances()
    val (_, initialKeys) = keys(first)
    val latest = readInstances()
    if (identities(first) != identities(latest)) throw ProviderRoutePoolException(ProviderRoutePoolFailure.SNAPSHOT_CHANGED)
    val (profiles, latestKeys) = keys(latest)
    if (initialKeys != latestKeys) throw ProviderRoutePoolException(ProviderRoutePoolFailure.SNAPSHOT_CHANGED)
    return RouteSettings(latest.map { instance ->
        // A stream-route choice cannot configure a provider: such an instance
        // has no route the engine could use, as its pool capture fails.
        val routes = instance.setup.routes.takeIf { routes -> routes.none { it.mode == SourceRouteMode.SOURCE_DEFAULT } }.orEmpty()
        InstanceRoutes(instance.id, instance.service.toRouteService(), routes.map { choice ->
            val id = choice.connectionId
            configuredRoute(choice, id?.let(latestKeys::getValue), id != null && profiles.containsKey(id))
        })
    })
}

// Process-wide settings reads for the route engine. An unchanged store
// revision keeps the last snapshot (ProviderRouteOwnerReads); any committed
// change by any process is read in full at the next read.
internal class RouteSettingsReads(private val reads: ProviderRouteOwnerReads) {
    private object Key
    fun read(): OwnerRead = try {
        reads.current(Key) { instances, profiles -> captureRouteSettings(instances, profiles) }
            ?.let { OwnerRead.Snapshot(it) } ?: OwnerRead.Failed
    } catch (error: Throwable) {
        // A cancelled read is not evidence of a change.
        if (Thread.currentThread().isInterrupted || interrupted(error)) OwnerRead.Cancelled else OwnerRead.Failed
    }
    private fun interrupted(error: Throwable): Boolean = generateSequence(error) { it.cause.takeIf { cause -> cause !== it } }
        .take(8).any { it is InterruptedException || it is java.nio.channels.ClosedByInterruptException ||
            it is java.nio.channels.FileLockInterruptionException }
    override fun toString() = "RouteSettingsReads(redacted)"
}

private object ProcessRouteSettings {
    @Volatile private var reads: RouteSettingsReads? = null
    fun of(context: Context): RouteSettingsReads = reads ?: synchronized(this) {
        reads ?: context.applicationContext.let { application ->
            RouteSettingsReads(ProviderRouteOwnerReads(providerInstanceStore(application), connectionProfileStore(application),
                { legacyProviderSettings(application) }))
        }.also { reads = it }
    }
}

// Worker only: the process's settings read for the route engine.
internal fun androidRouteSettingsRead(context: Context): () -> OwnerRead {
    val application = context.applicationContext
    return { ProcessRouteSettings.of(application).read() }
}
