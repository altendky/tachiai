package net.fstab.tachiai.presentation

import net.fstab.tachiai.model.isCanonicalUuid
import net.fstab.tachiai.model.modelLimits
import net.fstab.tachiai.model.providerNamesMatch
import net.fstab.tachiai.model.providerReservedInstanceId
import net.fstab.tachiai.model.providerRegistryUncommittedDefault
import net.fstab.tachiai.feature.connections.android

// The model's provider instances, the web app's limit too.
internal val MAX_PROVIDER_INSTANCES: Int = modelLimits().maxProviderInstances.toInt()

// The model's name clash rule: equal ignoring case.
internal fun sameProviderInstanceName(first: String, second: String): Boolean =
    wellFormedUtf16(first) && wellFormedUtf16(second) && providerNamesMatch(first, second)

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

// Source and instance move together. A stale/mismatched ID never becomes the default instance.
internal data class PrototypeFeedAssignments(val a: PrototypeFeedChoice?, val b: PrototypeFeedChoice?) {
    fun assign(slot: PrototypeSlot, choice: PrototypeFeedChoice, checked: Boolean): PrototypeFeedAssignments {
        val previous = if (slot == PrototypeSlot.A) a else b
        val next = if (checked) choice else previous?.takeUnless { it == choice }
        return if (slot == PrototypeSlot.A) copy(a = next) else copy(b = next)
    }
    fun selectionOrNull(instances: List<ProviderInstance>): PrototypeSelection? {
        val first = a ?: return null
        val second = b ?: return null
        return if (first.resolve(instances) != null && second.resolve(instances) != null)
            PrototypeSelection(first.source, second.source, first.instanceId, second.instanceId) else null
    }
}

// WebView's ABEMA proxy override is process-wide, even for independent provider instances.
internal fun compatibleAbemaInstanceRoutes(feeds: List<PrototypeFeedChoice>, canonicalRoutes: Map<String, String>): Boolean {
    val ids = feeds.filter { it.source.service == PrototypeService.ABEMA }.map { it.instanceId }.distinct()
    // The shared core's rule (R5): a single instance's missing route remains
    // an ordinary per-feed route failure.
    return net.fstab.tachiai.core.sharedRouteCompatible(ids.map { canonicalRoutes[it] })
}
