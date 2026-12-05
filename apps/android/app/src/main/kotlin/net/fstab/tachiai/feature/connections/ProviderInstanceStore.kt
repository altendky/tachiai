package net.fstab.tachiai.feature.connections

import java.io.File
import java.util.Collections
import java.util.UUID
import net.fstab.tachiai.model.MigrationException
import net.fstab.tachiai.model.ProviderRegistry
import net.fstab.tachiai.model.migrateFromAndroidLegacySetups
import net.fstab.tachiai.model.migrateFromAndroidProviderInstances
import net.fstab.tachiai.model.providerRegistryCreate
import net.fstab.tachiai.model.providerRegistryFromJson
import net.fstab.tachiai.model.providerRegistryRemove
import net.fstab.tachiai.model.providerRegistryRename
import net.fstab.tachiai.model.providerRegistrySetRoutes
import net.fstab.tachiai.model.providerRegistryReorder
import net.fstab.tachiai.model.providerRegistryToJson
import net.fstab.tachiai.platform.storage.ModelDocumentSlot
import net.fstab.tachiai.platform.storage.PrivateSecretRevision
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.platform.storage.StoreLockKind
import net.fstab.tachiai.platform.storage.StoreLockStats
import net.fstab.tachiai.platform.storage.StoreLockUse
import net.fstab.tachiai.platform.storage.StoreReadStep
import net.fstab.tachiai.platform.storage.processFileLocked
import net.fstab.tachiai.presentation.*

// Provenance describes this one locked read, never a cached existence check.
// Legacy-derived views may span other files and are not single-file snapshots.
internal class ProviderInstanceRegistrySnapshot internal constructor(instances: List<ProviderInstance>, val committed: Boolean) {
    val instances: List<ProviderInstance> = Collections.unmodifiableList(instances.map { instance ->
        instance.copy(setup = instance.setup.copy(
            previousRoutes = Collections.unmodifiableList(ArrayList(instance.setup.previousRoutes)),
            fallbackRoutes = Collections.unmodifiableList(ArrayList(instance.setup.fallbackRoutes))))
    })
    override fun toString() = "ProviderInstanceRegistrySnapshot(redacted)"
}

// Android's legacy `provider-setup` and `source-setup` records as stored, null
// for an absent record. Nothing writes them any more; while no registry is
// stored they are its read-only legacy view.
internal class LegacySetups(val providerSetup: ByteArray?, val sourceSetup: ByteArray?) {
    companion object { val ABSENT = LegacySetups(null, null) }
    override fun toString() = "LegacySetups(redacted)"
}

// Missing registry is a read-only legacy view. The first explicit mutation commits
// the whole view atomically; no source/provider/route/grant slot is rewritten.
// The record is the shared model's provider registry document (#991); Android's
// binary `provider-instances` record is migrated to it once and deleted. The
// registry's rules (limits, reserved IDs, unique names per service, default
// names) and its changes are the model's. Android drops instances of retired
// services (YouTube) in that migration; an instance of a service this version
// does not offer stays in the document and out of the returned list.
internal class ProviderInstanceStore(private val store: PrivateSecretStore, private val lockFile: File? = null,
    private val mutated: () -> Unit = {}, legacyRecord: PrivateSecretStore? = null) {
    companion object { private val lock = Any() }
    private val slot = ModelDocumentSlot(store, legacyRecord, ::providerRegistryFromJson, ::providerRegistryToJson,
        ::migrateFromAndroidProviderInstances)
    private fun <T> locked(use: StoreLockUse = StoreLockUse.READ, action: () -> T): T =
        StoreLockStats.measure(StoreLockKind.PROVIDER_INSTANCES, use, { inner -> synchronized(lock) {
            val file = lockFile
            if (file == null) inner() else processFileLocked(file, inner)
        } }, action)
    fun read(legacy: () -> LegacySetups): List<ProviderInstance> = readSnapshot(legacy).instances
    fun readSnapshot(legacy: () -> LegacySetups): ProviderInstanceRegistrySnapshot =
        readSnapshotRevisioned(legacy).first

    // The committed registry's revision without decrypting it (#745), or null
    // for the legacy view, whose contents span other files. A registry still
    // in its legacy record has no revision until a read migrates it.
    fun revision(): PrivateSecretRevision? = locked(StoreLockUse.REVISION) {
        store.revision()?.takeIf { it != PrivateSecretRevision.ABSENT }
    }

    // One locked read and the revision of exactly the committed record it
    // decoded; null revision for the legacy view or a store without revisions.
    fun readRevisioned(legacy: () -> LegacySetups): Pair<List<ProviderInstance>, PrivateSecretRevision?> =
        readSnapshotRevisioned(legacy).let { it.first.instances to it.second }

    // readRevisioned with this read's committed/legacy provenance (#752).
    // Only the record read holds the store's locks. Decryption and decoding
    // follow outside them, so revision reads and other readers never wait
    // behind keystore work (#771). A missing registry's legacy view spans
    // other files and is still built under the locks, as is a migration.
    fun readSnapshotRevisioned(legacy: () -> LegacySetups):
        Pair<ProviderInstanceRegistrySnapshot, PrivateSecretRevision?> {
        var legacyView: ProviderInstanceRegistrySnapshot? = null
        val sealed = locked { slot.readSealed().also { if (it.absent) legacyView = legacySnapshot(legacy) } }
        legacyView?.let { return it to null }
        val registry = checkNotNull(StoreLockStats.measure(StoreLockKind.PROVIDER_INSTANCES, StoreReadStep.DECRYPT, sealed::open))
        return StoreLockStats.measure(StoreLockKind.PROVIDER_INSTANCES, StoreReadStep.DECODE) {
            ProviderInstanceRegistrySnapshot(registry.shown(), committed = true)
        } to sealed.revision?.takeIf { it != PrivateSecretRevision.ABSENT }
    }

    private fun ProviderRegistry.shown(): List<ProviderInstance> = instances.mapNotNull { it.android() }

    // The shared model builds the view from the raw legacy records (#991).
    private fun legacyRegistry(legacy: () -> LegacySetups): ProviderRegistry = legacy().let { records ->
        try {
            migrateFromAndroidLegacySetups(records.providerSetup ?: ByteArray(0), records.sourceSetup ?: ByteArray(0))
        } catch (_: MigrationException.ObsoleteLegacy) {
            throw ObsoleteSourceSetupException()
        }
    }

    private fun legacySnapshot(legacy: () -> LegacySetups) =
        ProviderInstanceRegistrySnapshot(legacyRegistry(legacy).shown(), committed = false)

    private fun readUnlocked(legacy: () -> LegacySetups): ProviderRegistry =
        slot.read() ?: legacyRegistry(legacy)

    fun create(service: PrototypeService, legacy: () -> LegacySetups): List<ProviderInstance> = mutate(legacy) { registry ->
        providerRegistryCreate(registry, service.model(), UUID.randomUUID().toString())
    }

    fun remove(id: String, legacy: () -> LegacySetups): List<ProviderInstance> = mutate(legacy) { registry ->
        providerRegistryRemove(registry, id).registry
    }

    // Names every instance this version shows; any it cannot show keep their places at the end.
    fun reorder(ids: List<String>, legacy: () -> LegacySetups): List<ProviderInstance> = mutate(legacy) { registry ->
        val shown = registry.shown().map { it.id }
        check(ids.size == shown.size && ids.toSet() == shown.toSet())
        providerRegistryReorder(registry, ids + registry.instances.map { it.id }.filterNot { it in shown })
    }

    fun save(id: String, name: String?, route: SourceRouteChoice,
        legacy: () -> LegacySetups): List<ProviderInstance> =
        saveRoutes(id, name, listOf(route), legacy)

    // Replace the complete ordered pool in one write; an empty pool requires an
    // explicit future choice and never implies System network.
    fun saveRoutes(id: String, name: String?, routes: List<SourceRouteChoice>,
        legacy: () -> LegacySetups): List<ProviderInstance> = mutate(legacy) { registry ->
        // Stale IDs are never recreated or redirected.
        check(registry.shown().any { it.id == id })
        providerRegistrySetRoutes(providerRegistryRename(registry, id, name), id, routes.map { it.model() })
    }

    private fun mutate(legacy: () -> LegacySetups, update: (ProviderRegistry) -> ProviderRegistry): List<ProviderInstance> = locked(StoreLockUse.WRITE) {
        val updated = update(readUnlocked(legacy))
        slot.write(updated)
        updated.shown()
    }.also { runCatching(mutated) }
}
