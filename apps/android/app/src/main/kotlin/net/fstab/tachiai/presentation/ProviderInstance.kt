package net.fstab.tachiai.presentation

import net.fstab.tachiai.model.isCanonicalUuid
import net.fstab.tachiai.model.modelLimits
import net.fstab.tachiai.model.providerReservedInstanceId
import net.fstab.tachiai.model.providerRegistryUncommittedDefault
import net.fstab.tachiai.feature.connections.android

// The model's provider instances, the web app's limit too.
internal val MAX_PROVIDER_INSTANCES: Int = modelLimits().maxProviderInstances.toInt()

// Reserved stable identities retain the original provider settings and LOCAL grant (the model's).
private val reservedProviderInstanceIds = PrototypeService.entries.associateWith {
    checkNotNull(providerReservedInstanceId(it.model()))
}
internal fun defaultProviderInstanceId(service: PrototypeService): String = checkNotNull(reservedProviderInstanceIds[service])

// The model's canonical lowercase UUID (is_canonical_uuid).
internal fun validProviderInstanceId(id: String): Boolean = isCanonicalUuid(id)

internal data class ProviderInstance(
    val id: String,
    val service: PrototypeService,
    val defaultName: String,
    val customName: String? = null,
    val setup: ProviderSetup = ProviderSetup(SourceRouteChoice.system),
) {
    init {
        require(validProviderInstanceId(id) && validSourceSetupName(defaultName))
        require(customName == null || validSourceSetupName(customName))
        PrototypeService.entries.forEach { if (id == defaultProviderInstanceId(it)) require(service == it) }
        require(setup.previousRoutes.size <= MODEL_LIMITS.maxPreviousRoutes.toInt() && setup.previousRoutes.none { it.mode == SourceRouteMode.SOURCE_DEFAULT })
    }
    val name get() = customName ?: defaultName
}

// The model's default instances (#1496): their IDs, names and order.
internal fun defaultProviderInstances(setups: Map<PrototypeService, ProviderSetup> =
    legacyProviderSetups(defaultSourceSetups())): List<ProviderInstance> =
    providerRegistryUncommittedDefault().instances.mapNotNull { it.android() }
        .map { it.copy(setup = checkNotNull(setups[it.service])) }

internal data class PrototypeFeedChoice(val source: PrototypeSource, val instanceId: String) {
    init { require(validProviderInstanceId(instanceId)) }
    fun resolve(instances: List<ProviderInstance>): ProviderInstance? =
        instances.singleOrNull { it.id == instanceId && it.service == source.service }
}

// WebView's ABEMA proxy override is process-wide, even for independent provider instances.
internal fun compatibleAbemaInstanceRoutes(feeds: List<PrototypeFeedChoice>, canonicalRoutes: Map<String, String>): Boolean {
    val ids = feeds.filter { it.source.service == PrototypeService.ABEMA }.map { it.instanceId }.distinct()
    // The shared core's rule (R5): a single instance's missing route remains
    // an ordinary per-feed route failure.
    return net.fstab.tachiai.core.sharedRouteCompatible(ids.map { canonicalRoutes[it] })
}
