package net.fstab.tachiai.platform.network

import java.util.Collections
import net.fstab.tachiai.core.InstanceRoutes
import net.fstab.tachiai.core.RoutePool
import net.fstab.tachiai.core.RouteResolution
import net.fstab.tachiai.core.routePool
import net.fstab.tachiai.core.routePoolResolve
import net.fstab.tachiai.presentation.*

// The shared core's RoutePoolFailure, by name.
internal enum class ProviderRoutePoolFailure { CHOICE_REQUIRED, PROFILE_MISSING, SNAPSHOT_CHANGED, OWNER_MISMATCH }

internal class ProviderRoutePoolException(val reason: ProviderRoutePoolFailure) :
    IllegalStateException("Provider route is unavailable")

private fun <T> frozen(values: List<T>): List<T> = Collections.unmodifiableList(ArrayList(values))

private fun frozenInstance(instance: ProviderInstance) = instance.copy(setup = instance.setup.copy(
    previousRoutes = frozen(instance.setup.previousRoutes), fallbackRoutes = frozen(instance.setup.fallbackRoutes)))

private fun choiceIdentity(choice: SourceRouteChoice) = "${choice.mode.name}|${choice.connectionId.orEmpty()}"

internal class ProviderRouteCandidate internal constructor(
    val choice: SourceRouteChoice,
    val profile: ConnectionProfile?,
    val available: Boolean,
    val proof: String,
    val routeIdentity: String,
    // "SYSTEM", the saved route's configuration key or MISSING: the opaque
    // value the shared core sees for this candidate, never the configuration.
    val configuration: String = profile?.let(::routeConfigurationKey)
        ?: if (choice.mode == SourceRouteMode.SYSTEM) SYSTEM_ROUTE_CONFIGURATION else MISSING_ROUTE_CONFIGURATION,
) {
    override fun toString() = "ProviderRouteCandidate(redacted)"
}

// Profile objects contain immutable strings and remain worker-owned. Neither
// this snapshot nor its proofs belong in saved state, diagnostics or preferences.
internal class ProviderEffectiveRoute internal constructor(
    configuredInstance: ProviderInstance,
    val candidate: ProviderRouteCandidate,
    val poolProof: String,
    candidateProofs: List<String>,
    // The pool's configured routes as the route engine sees them, for a
    // binding's check (R4).
    val routes: InstanceRoutes,
) {
    val configuredInstance: ProviderInstance = frozenInstance(configuredInstance)
    // Every candidate proof issued with this same pool snapshot, in pool order.
    val candidateProofs: List<String> = frozen(candidateProofs)
    val choice get() = candidate.choice
    val profile get() = candidate.profile
    val proof get() = candidate.proof
    // Cleanup identity excludes pool order, aliases and runtime scope identity.
    val routeIdentity get() = candidate.routeIdentity
    val effectiveInstance get() = configuredInstance.copy(setup = ProviderSetup(choice,
        previousRoutes = configuredInstance.setup.previousRoutes))
    override fun toString() = "ProviderEffectiveRoute(redacted)"
}

internal class ProviderRoutePoolSnapshot internal constructor(
    configuredInstance: ProviderInstance,
    candidates: List<ProviderRouteCandidate>,
    // The shared core's pool these candidates were built from, in its order.
    internal val core: RoutePool,
) {
    val configuredInstance: ProviderInstance = frozenInstance(configuredInstance)
    val candidates: List<ProviderRouteCandidate> = frozen(candidates)
    val proof: String get() = core.proof

    // The shared core's resolution (route_pool_resolve): a missing first
    // choice never selects a later candidate implicitly, and only an exact
    // proof issued for this snapshot can select another saved choice.
    fun resolve(expectedProof: String? = null): ProviderEffectiveRoute {
        val candidate = when (val resolution = routePoolResolve(core, expectedProof)) {
            is RouteResolution.Resolved -> candidates[resolution.candidate.ordinal - 1]
            is RouteResolution.Failed ->
                throw ProviderRoutePoolException(ProviderRoutePoolFailure.valueOf(resolution.failure.name))
        }
        return ProviderEffectiveRoute(configuredInstance, candidate, proof, candidates.map { it.proof }, instanceRoutes())
    }

    override fun toString() = "ProviderRoutePoolSnapshot(redacted)"
}

// Worker-only bounded reconciliation, not a cross-store transaction. Double
// reads detect observed registry/profile changes; they cannot detect an ABA
// mutation between reads. Existing operation gates must recheck ownership at
// request/publication boundaries and retain observed revocation locally.
internal fun captureProviderRoutePool(
    instanceId: String,
    service: PrototypeService,
    readInstances: () -> List<ProviderInstance>,
    readProfiles: (Set<String>) -> Map<String, ConnectionProfile>,
): ProviderRoutePoolSnapshot {
    require(validProviderInstanceId(instanceId))
    fun instance(): ProviderInstance {
        val current = readInstances().singleOrNull { it.id == instanceId }
            ?.takeIf { it.service == service }
            ?: throw ProviderRoutePoolException(ProviderRoutePoolFailure.OWNER_MISMATCH)
        return frozenInstance(current)
    }
    fun identities(value: ProviderInstance) = value.setup.routes.map(::choiceIdentity)
    val first = instance()
    val ids = first.setup.routes.mapNotNull { it.connectionId }.toSet()
    fun profiles(): Map<String, ConnectionProfile> {
        if (ids.isEmpty()) return emptyMap()
        return readProfiles(ids).also { check(it.keys.all(ids::contains)) }.toMap()
    }
    fun keys(values: Map<String, ConnectionProfile>) = ids.associateWith { id ->
        values[id]?.let(::routeConfigurationKey) ?: MISSING_ROUTE_CONFIGURATION
    }
    val initialProfiles = profiles()
    val initialKeys = keys(initialProfiles)
    val latest = instance()
    if (identities(first) != identities(latest))
        throw ProviderRoutePoolException(ProviderRoutePoolFailure.SNAPSHOT_CHANGED)
    val latestProfiles = profiles()
    val latestKeys = keys(latestProfiles)
    if (initialKeys != latestKeys) throw ProviderRoutePoolException(ProviderRoutePoolFailure.SNAPSHOT_CHANGED)
    return providerRoutePoolSnapshot(latest, latestProfiles, latestKeys)
}

// Only proof construction is shared with the explicitly opted-in single-file
// SYSTEM snapshot. Callers own validation/reconciliation, not this pure builder.
// The proofs, identities and availability are the shared core's (R1).
internal fun providerRoutePoolSnapshot(instance: ProviderInstance, profiles: Map<String, ConnectionProfile>,
    profileKeys: Map<String, String>): ProviderRoutePoolSnapshot {
    val routes = instance.setup.routes
    val pool = routePool(InstanceRoutes(instance.id, instance.service.toRouteService(), routes.map { choice ->
        val id = choice.connectionId
        configuredRoute(choice, id?.let(profileKeys::getValue), id != null && profiles.containsKey(id))
    }))
    val candidates = routes.zip(pool.candidates) { choice, candidate ->
        ProviderRouteCandidate(choice, choice.connectionId?.let(profiles::get), candidate.available, candidate.proof,
            candidate.identity, candidate.configuration)
    }
    return ProviderRoutePoolSnapshot(instance, candidates, pool)
}

// The snapshot's instance as the core's configured routes: the same proofs.
internal fun ProviderRoutePoolSnapshot.instanceRoutes() = InstanceRoutes(configuredInstance.id,
    configuredInstance.service.toRouteService(), candidates.map { candidate ->
        configuredRoute(candidate.choice, candidate.configuration, candidate.available)
    })
