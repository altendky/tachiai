package net.fstab.tachiai.platform.network

import java.io.File
import java.util.UUID
import net.fstab.tachiai.model.RouteInventory
import net.fstab.tachiai.model.isCanonicalUuid
import net.fstab.tachiai.model.migrateFromAndroidRouteInventory
import net.fstab.tachiai.model.routeInventoryAdd
import net.fstab.tachiai.model.routeInventoryEmpty
import net.fstab.tachiai.model.routeInventoryFromStorageBytes
import net.fstab.tachiai.model.routeInventoryRemove
import net.fstab.tachiai.model.routeInventoryRoute
import net.fstab.tachiai.model.routeInventorySummaries
import net.fstab.tachiai.model.routeInventoryToStorageBytes
import net.fstab.tachiai.platform.storage.ModelDocumentSlot
import net.fstab.tachiai.platform.storage.PrivateSecretRevision
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.platform.storage.StoreLockKind
import net.fstab.tachiai.platform.storage.StoreLockStats
import net.fstab.tachiai.platform.storage.StoreLockUse
import net.fstab.tachiai.platform.storage.StoreReadStep
import net.fstab.tachiai.platform.storage.processFileLocked
import net.fstab.tachiai.presentation.MAX_PROVIDER_ROUTES
import net.fstab.tachiai.presentation.wellFormedUtf16

// publicKey: a non-secret key to match against the provider's list (WireGuard), or null.
internal data class ConnectionSummary(val id: String, val name: String, val kind: ConnectionKind, val endpoint: String,
    val publicKey: String? = null)

// Default-process mutations and playback-process snapshots share the same fixed file lock.
// The record is the shared model's route inventory document (#991,
// `tachiai-route-inventory`); Android's binary `connection-profiles` record is
// migrated to it once and deleted. The inventory's rules (eight profiles, names,
// every stored profile restoring) are the model's. A profile of a kind this
// version cannot run stays in the document and out of the returned lists.
internal class ConnectionProfileStore(private val secrets: PrivateSecretStore, private val lockFile: File? = null,
    private val protocols: RouteProtocols = routeProtocols, private val mutated: () -> Unit = {},
    legacyRecord: PrivateSecretStore? = null) {
    companion object { private val lock = Any() } // Also serializes stores across Activity recreation.
    private class Entry(val id: String, val name: String, val profile: ConnectionProfile)
    // The inventory is opaque, so a read-back compares its canonical bytes.
    private val slot = ModelDocumentSlot(secrets, legacyRecord, ::routeInventoryFromStorageBytes, ::routeInventoryToStorageBytes,
        ::migrateFromAndroidRouteInventory) { stored, migrated ->
        routeInventoryToStorageBytes(stored).contentEquals(routeInventoryToStorageBytes(migrated))
    }
    private fun <T> locked(use: StoreLockUse = StoreLockUse.READ, action: () -> T): T =
        StoreLockStats.measure(StoreLockKind.CONNECTION_PROFILES, use, { inner -> synchronized(lock) {
            val file = lockFile
            if (file == null) inner() else processFileLocked(file, inner)
        } }, action)

    private fun entries(inventory: RouteInventory?): List<Entry> = if (inventory == null) emptyList()
        else routeInventorySummaries(inventory).mapNotNull { summary ->
            protocols.stored(summary.kind) { routeInventoryRoute(inventory, summary.id) }?.let { Entry(summary.id, summary.name, it) }
        }

    private fun readUnlocked(): RouteInventory = slot.read() ?: routeInventoryEmpty()

    // Only the record read holds the store's locks. Decryption, parsing and
    // the caller's selection follow outside them, so revision reads and other
    // readers never wait behind keystore work or parsing (#771). Mutations
    // still read, decode and write under the locks.
    private fun <T> readOutsideLock(select: (List<Entry>) -> T): Pair<T, PrivateSecretRevision?> {
        val sealed = locked { slot.readSealed() }
        val inventory = StoreLockStats.measure(StoreLockKind.CONNECTION_PROFILES, StoreReadStep.DECRYPT, sealed::open)
        return StoreLockStats.measure(StoreLockKind.CONNECTION_PROFILES, StoreReadStep.DECODE) { select(entries(inventory)) } to
            sealed.revision
    }

    // publicKeys = false skips deriving WireGuard public keys, which only the
    // Routes screen shows (#771).
    fun summaries(publicKeys: Boolean = true): List<ConnectionSummary> = readOutsideLock { summaries(it, publicKeys) }.first

    private fun summaries(entries: List<Entry>, publicKeys: Boolean = true) = entries.map { entry ->
        ConnectionSummary(entry.id, entry.name, entry.profile.kind, entry.profile.endpoint,
            if (!publicKeys) null else entry.profile.publicKey)
    }

    // Worker-only secret snapshot; never sent through intents, UI state or diagnostics.
    fun selected(id: String): ConnectionProfile = readOutsideLock { checkNotNull(it.find { entry -> entry.id == id }).profile }.first

    // Route-owner lookup: a lease client names a profile only by its route
    // configuration digest, so configuration never crosses process boundaries.
    fun configured(configurationKey: String): ConnectionProfile? = readOutsideLock { entries ->
        entries.map { it.profile }.firstOrNull { routeConfigurationKey(it) == configurationKey }
    }.first

    // One protected read captures all requested profiles. An absent ID is a
    // missing candidate; an unreadable/corrupt record fails the whole snapshot.
    fun snapshot(ids: Set<String>): Map<String, ConnectionProfile> {
        require(ids.size <= MAX_PROVIDER_ROUTES && ids.all { isCanonicalUuid(it) })
        if (ids.isEmpty()) return emptyMap()
        return readOutsideLock { entries -> entries.filter { it.id in ids }.associate { it.id to it.profile } }.first
    }

    // The record's revision without decrypting it (#745); an absent record
    // has its own revision. Null when the secret store cannot name one.
    fun revision(): PrivateSecretRevision? = locked(StoreLockUse.REVISION) { secrets.revision() }

    // snapshot(ids) with the revision of exactly the record it decoded.
    fun snapshotRevisioned(ids: Set<String>): Pair<Map<String, ConnectionProfile>, PrivateSecretRevision?> {
        require(ids.size <= MAX_PROVIDER_ROUTES && ids.all { isCanonicalUuid(it) })
        if (ids.isEmpty()) return emptyMap<String, ConnectionProfile>() to null
        return readOutsideLock { entries -> entries.filter { it.id in ids }.associate { it.id to it.profile } }
    }

    fun add(name: String, profile: ConnectionProfile) = locked(StoreLockUse.WRITE) {
        // The binding would replace a lone surrogate rather than refuse it.
        check(wellFormedUtf16(name))
        val route = checkNotNull(protocols.validate(profile).route)
        val updated = routeInventoryAdd(readUnlocked(), UUID.randomUUID().toString(), name, route)
        slot.write(updated) // No partial save, plaintext fallback or silent eviction.
        summaries(entries(updated))
    }.also { runCatching(mutated) }

    fun remove(id: String) = locked(StoreLockUse.WRITE) {
        val updated = routeInventoryRemove(readUnlocked(), id)
        slot.write(updated)
        summaries(entries(updated))
    }.also { runCatching(mutated) }
}
