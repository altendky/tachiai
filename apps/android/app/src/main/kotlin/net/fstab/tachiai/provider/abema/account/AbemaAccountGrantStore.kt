package net.fstab.tachiai.provider.abema.account

import java.util.concurrent.ConcurrentHashMap
import net.fstab.tachiai.model.AbemaGrantRecord
import net.fstab.tachiai.model.abemaGrantEmpty
import net.fstab.tachiai.model.abemaGrantFromStorageBytes
import net.fstab.tachiai.model.abemaGrantInfo
import net.fstab.tachiai.model.abemaGrantReplace
import net.fstab.tachiai.model.abemaGrantReplaceDevice
import net.fstab.tachiai.model.abemaGrantToStorageBytes
import net.fstab.tachiai.model.migrateFromAndroidAbemaGrant
import net.fstab.tachiai.model.revealAbemaBearer
import net.fstab.tachiai.model.revealAbemaDeviceCookie
import net.fstab.tachiai.model.revealAbemaDeviceId
import net.fstab.tachiai.model.revealAbemaUserId
import net.fstab.tachiai.platform.storage.ModelDocumentSlot
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.presentation.validProviderInstanceId

internal interface AbemaAccountStorage : PrivateSecretStore {
    fun markForgetPending()
    fun forgetPending(): Boolean
    fun finishForget()
}

// [model] is the shared-model record this account was read from or written
// as (#991); a record built elsewhere has none and is never written.
// [deviceSession]: the record keeps a TV sign-in's device session (#1989),
// which renews it without a browser.
internal class AbemaStoredAccount(val grant: AbemaAccountGrant, val acceptedWallMs: Long, val generation: Long,
    internal val model: AbemaGrantRecord? = null, val deviceSession: Boolean = false) {
    // The device session's ID and cookie (secret), revealed only for the one
    // renewal request that sends them; nothing keeps them (#1989).
    internal fun revealDeviceId(): String? = model?.let(::revealAbemaDeviceId)
    internal fun revealDeviceCookie(): String? = model?.let(::revealAbemaDeviceCookie)
    override fun toString() = "AbemaStoredAccount(redacted)"
}
internal class AbemaAccountSnapshot(val record: AbemaStoredAccount?, val revision: Long,
    internal val previous: AbemaStoredAccount? = null, internal val replacementOwner: Any? = null) {
    override fun toString() = "AbemaAccountSnapshot(redacted)"
}

// The closed kind of the latest revision change (#729), for diagnostics only.
internal enum class AbemaAccountStoreChange { REPLACED, ROLLED_BACK, FORGET, FORGET_PENDING, STORAGE_FAILED }

// One ordinary application process owns account storage. Shared revisions make
// Forget invalidate all in-memory leases synchronously before worker I/O.
// The record is the shared model's ABEMA grant (#991); a [legacy] Android
// record is migrated on the first read, its generation kept exactly.
internal class AbemaAccountGrantStore(private val instanceId: String, private val storage: AbemaAccountStorage,
    legacy: PrivateSecretStore? = null) {
    // The state monitor protects only scalars. It must never cover storage or
    // owner checks: Forget revocation is available while a disk write is held.
    private class Shared {
        val disk = Any(); var revision = 0L; var forgetGeneration = 0L; var blocked = false; var poisoned = false
        var replacement: AbemaAccountSnapshot? = null
        var lastChange: AbemaAccountStoreChange? = null
    }
    companion object { private val owners = ConcurrentHashMap<String, Shared>() }
    private val shared = owners.computeIfAbsent(instanceId) { Shared() }
    private class Rollback(val revision: Long, val forgetGeneration: Long, val mayUnblock: Boolean)
    private class Restoration(val confirmed: Boolean, val fatal: Boolean)
    init { require(validProviderInstanceId(instanceId)) }
    // Every call holds shared.disk. Decrypted plaintext is zero-filled once parsed.
    private val slot = ModelDocumentSlot(storage, legacy,
        { bytes -> try { abemaGrantFromStorageBytes(bytes, instanceId) } finally { bytes.fill(0) } },
        ::abemaGrantToStorageBytes,
        { bytes -> try { migrateFromAndroidAbemaGrant(bytes, instanceId) } finally { bytes.fill(0) } },
        { stored, migrated -> sameCanonical(stored, migrated) })
    private fun sameCanonical(a: AbemaGrantRecord, b: AbemaGrantRecord): Boolean {
        val first = abemaGrantToStorageBytes(a); val second = abemaGrantToStorageBytes(b)
        return try { first.contentEquals(second) } finally { first.fill(0); second.fill(0) }
    }
    fun revision(): Long = synchronized(shared) {
        if (shared.poisoned) throw AbemaAccountException(AbemaAccountFailure.STORAGE_FAILED)
        shared.revision
    }
    fun usable(revision: Long) = synchronized(shared) { !shared.blocked && !shared.poisoned && shared.revision == revision }
    fun lastChange(): AbemaAccountStoreChange? = synchronized(shared) { shared.lastChange }
    private fun invalidate(): Pair<Long, Long> = synchronized(shared) {
        shared.replacement = null; shared.lastChange = AbemaAccountStoreChange.FORGET
        shared.blocked = true; shared.forgetGeneration++; ++shared.revision to shared.forgetGeneration
    }
    fun invalidateForget(): Long = invalidate().first

    fun read(): AbemaStoredAccount? = readSnapshot().record
    fun readSnapshot(): AbemaAccountSnapshot = synchronized(shared.disk) {
        val revision = revision()
        if (!usable(revision)) return AbemaAccountSnapshot(null, revision)
        val record = readDisk()
        // A concurrent Forget may revoke this read without waiting for it.
        synchronized(shared) {
            AbemaAccountSnapshot(record.takeIf { !shared.blocked && !shared.poisoned && shared.revision == revision }, revision)
        }
    }
    private fun readDisk(): AbemaStoredAccount? {
        try {
            if (storage.forgetPending()) {
                synchronized(shared) {
                    shared.replacement = null
                    if (!shared.blocked) { shared.blocked = true; shared.revision++; shared.lastChange = AbemaAccountStoreChange.FORGET_PENDING }
                }
                return null
            }
        } catch (error: Throwable) { storageFailed(error); }
        // An unreadable record or legacy record that cannot be migrated is a
        // storage failure, as before; nothing is reset (#991 Q9).
        try {
            val record = slot.read() ?: return null
            val info = abemaGrantInfo(record)
            if (!info.connected) return null
            return AbemaStoredAccount(AbemaAccountGrant(checkNotNull(revealAbemaUserId(record)),
                checkNotNull(revealAbemaBearer(record)), checkNotNull(info.expiresAtMs)),
                checkNotNull(info.acceptedAtMs), checkNotNull(info.generation), record, info.deviceSession)
        } catch (error: Throwable) { storageFailed(error) }
    }
    // An email sign-in or a browser renewal: the record keeps no device session.
    fun replaceSnapshot(grant: AbemaAccountGrant, wallMs: Long, expectedRevision: Long,
        onRestored: (AbemaAccountSnapshot) -> Unit = {}, canCommit: () -> Boolean): AbemaAccountSnapshot =
        replaceRecord(grant, wallMs, expectedRevision, onRestored, canCommit, deviceSession = false) { base ->
            abemaGrantReplace(base, grant.userId, grant.bearer, wallMs)
        }
    // A TV sign-in or a device session's renewal (#1989): the bearer with its
    // device ID and newest session cookie, in one write.
    fun replaceDeviceSnapshot(grant: AbemaAccountGrant, deviceId: String, cookie: String, wallMs: Long,
        expectedRevision: Long, onRestored: (AbemaAccountSnapshot) -> Unit = {},
        canCommit: () -> Boolean): AbemaAccountSnapshot =
        replaceRecord(grant, wallMs, expectedRevision, onRestored, canCommit, deviceSession = true) { base ->
            abemaGrantReplaceDevice(base, grant.userId, grant.bearer, deviceId, cookie, wallMs)
        }
    private fun replaceRecord(grant: AbemaAccountGrant, wallMs: Long, expectedRevision: Long,
        onRestored: (AbemaAccountSnapshot) -> Unit, canCommit: () -> Boolean, deviceSession: Boolean,
        replace: (AbemaGrantRecord) -> AbemaGrantRecord): AbemaAccountSnapshot = synchronized(shared.disk) {
        if (!usable(expectedRevision) || !canCommit() || wallMs < 0 || grant.expiresAtMs <= wallMs) accountRefused()
        val old = readDisk()
        if (!usable(expectedRevision) || (old != null && (wallMs < old.acceptedWallMs || old.generation == Long.MAX_VALUE))) accountRefused()
        // The core accepts the bearer again (its exp claim and subject) and
        // numbers the generation; it must agree with the grant as decoded.
        val generation = (old?.generation ?: 0) + 1
        val model = try { replace(old?.let { checkNotNull(it.model) } ?: abemaGrantEmpty(instanceId)) }
            catch (_: Exception) { accountRefused() }
        val info = abemaGrantInfo(model)
        if (info.expiresAtMs != grant.expiresAtMs || info.acceptedAtMs != wallMs || info.generation != generation ||
            info.deviceSession != deviceSession) accountRefused()
        val record = AbemaStoredAccount(grant, wallMs, generation, model, deviceSession)
        val bytes = encode(record)
        try {
            if (!canCommit() || !usable(expectedRevision)) accountRefused()
            try { storage.write(bytes) }
            catch (error: Throwable) {
                val revoked = revokeRollback(fatal = error !is Exception)!!
                val restored = restore(old)
                finishRollback(revoked, old, restored)?.let(onRestored)
                throw AbemaAccountException(AbemaAccountFailure.STORAGE_FAILED)
            }
            val allowed = try { canCommit() } catch (error: Throwable) {
                val revoked = revokeRollback(fatal = error !is Exception)!!
                val restored = restore(old)
                finishRollback(revoked, old, restored)?.let(onRestored)
                throw AbemaAccountException(AbemaAccountFailure.STORAGE_FAILED)
            }
            val snapshot = synchronized(shared) {
                if (!allowed || shared.blocked || shared.poisoned || shared.revision != expectedRevision) null
                else AbemaAccountSnapshot(record, ++shared.revision, old, shared).also {
                    shared.replacement = it; shared.lastChange = AbemaAccountStoreChange.REPLACED
                }
            }
            if (snapshot != null) return snapshot
            // Lifecycle/Forget loss during publication restores the prior
            // record before the serialized Forget worker can clear it.
            val revoked = revokeRollback()!!
            val restored = restore(old)
            finishRollback(revoked, old, restored)?.let(onRestored)
            throw AbemaAccountException(if (restored.confirmed && !restored.fatal) AbemaAccountFailure.REFUSED else AbemaAccountFailure.STORAGE_FAILED)
        } finally { bytes.fill(0) }
    }
    // The store's current record when it directly replaced exactly [previous]
    // with a later grant for the same account. Any other revision change
    // (Forget, rollback, storage failure, a second replacement) has no successor.
    fun successor(previous: AbemaAccountSnapshot): AbemaAccountSnapshot? = synchronized(shared) {
        val next = shared.replacement ?: return null
        val prior = previous.record ?: return null
        val record = next.record ?: return null
        if (shared.blocked || shared.poisoned || shared.revision != next.revision || previous.revision == Long.MAX_VALUE ||
            next.revision != previous.revision + 1 || !sameRecord(next.previous, prior) ||
            record.grant.userId != prior.grant.userId || record.grant.expiresAtMs <= prior.grant.expiresAtMs ||
            prior.generation == Long.MAX_VALUE || record.generation != prior.generation + 1) return null
        AbemaAccountSnapshot(record, next.revision)
    }
    // A replacement does not alter the prior record until all validation and
    // owner gates have passed. Uncertain writes invalidate this process's leases.
    fun replace(grant: AbemaAccountGrant, wallMs: Long, expectedRevision: Long, canCommit: () -> Boolean): AbemaStoredAccount =
        replaceSnapshot(grant, wallMs, expectedRevision, canCommit = canCommit).record ?: accountRefused()
    // The receipt is tied to this exact publication and its prior projection.
    // A later replacement or Forget owns the slot instead and is never undone.
    fun rollbackPublished(snapshot: AbemaAccountSnapshot): AbemaAccountSnapshot? = synchronized(shared.disk) {
        if (snapshot.replacementOwner !== shared || snapshot.record == null) accountRefused()
        val revoked = revokeRollback(snapshot.revision) ?: return null
        val published = try { readDisk() } catch (_: Throwable) {
            finishRollback(revoked, snapshot.previous, Restoration(false, false))
            throw AbemaAccountException(AbemaAccountFailure.STORAGE_FAILED)
        }
        if (!rollbackCurrent(revoked)) return null
        if (!sameRecord(published, snapshot.record)) {
            finishRollback(revoked, snapshot.previous, Restoration(false, false))
            throw AbemaAccountException(AbemaAccountFailure.STORAGE_FAILED)
        }
        val restored = restore(snapshot.previous)
        val result = finishRollback(revoked, snapshot.previous, restored)
        if (!restored.confirmed || restored.fatal) throw AbemaAccountException(AbemaAccountFailure.STORAGE_FAILED)
        result
    }
    private fun revokeRollback(expectedRevision: Long? = null, fatal: Boolean = false): Rollback? = synchronized(shared) {
        if (expectedRevision != null && (shared.blocked || shared.poisoned || shared.revision != expectedRevision)) return null
        val mayUnblock = !shared.blocked && !shared.poisoned
        shared.replacement = null; shared.lastChange = AbemaAccountStoreChange.ROLLED_BACK
        shared.blocked = true; if (fatal) shared.poisoned = true
        Rollback(++shared.revision, shared.forgetGeneration, mayUnblock)
    }
    private fun rollbackCurrent(receipt: Rollback) = synchronized(shared) {
        shared.revision == receipt.revision && shared.forgetGeneration == receipt.forgetGeneration && !shared.poisoned
    }
    private fun finishRollback(receipt: Rollback, old: AbemaStoredAccount?, restored: Restoration): AbemaAccountSnapshot? = synchronized(shared) {
        if (!restored.confirmed || restored.fatal) { shared.blocked = true; shared.poisoned = true; return null }
        if (!receipt.mayUnblock || shared.poisoned || shared.revision != receipt.revision || shared.forgetGeneration != receipt.forgetGeneration) return null
        shared.blocked = false
        AbemaAccountSnapshot(old, receipt.revision)
    }
    private fun sameRecord(a: AbemaStoredAccount?, b: AbemaStoredAccount?) =
        a != null && b != null && a.grant.userId == b.grant.userId && a.grant.bearer == b.grant.bearer &&
            a.grant.expiresAtMs == b.grant.expiresAtMs && a.acceptedWallMs == b.acceptedWallMs && a.generation == b.generation
    private fun restore(old: AbemaStoredAccount?): Restoration {
        val bytes = encode(old)
        return try { storage.write(bytes); Restoration(true, false) }
        catch (error: Throwable) {
            var fatal = error !is Exception
            // AtomicFile may have restored its prior bytes before reporting a
            // failed write. Confirm that exact plaintext projection locally;
            // failure to establish it keeps every process lease closed.
            val confirmed = try {
                val existing = storage.read()
                try { if (existing == null) old == null else existing.contentEquals(bytes) }
                finally { existing?.fill(0) }
            } catch (readError: Throwable) { fatal = fatal || readError !is Exception; false }
            if (confirmed) return Restoration(true, fatal)
            try { storage.markForgetPending() } catch (markerError: Throwable) { fatal = fatal || markerError !is Exception }
            Restoration(false, fatal)
        } finally { bytes.fill(0) }
    }
    fun forget() {
        val revoked = invalidate().second
        synchronized(shared.disk) {
            try {
                storage.markForgetPending()
                val bytes = encode(null)
                try { storage.write(bytes) } finally { bytes.fill(0) }
                // The empty record supersedes a legacy record never read since
                // the upgrade (#991); a failure keeps the pending marker.
                slot.deleteLegacy()
                storage.finishForget()
                synchronized(shared) {
                    // A newer Forget keeps admission blocked until its own
                    // known cleared record is confirmed.
                    if (shared.forgetGeneration == revoked) {
                        shared.revision++; shared.blocked = false; shared.poisoned = false
                        shared.lastChange = AbemaAccountStoreChange.FORGET
                    }
                }
            } catch (error: Throwable) { storageFailed(error) }
        }
    }
    private fun storageFailed(error: Throwable): Nothing {
        synchronized(shared) {
            shared.replacement = null; shared.revision++; shared.lastChange = AbemaAccountStoreChange.STORAGE_FAILED
            if (error !is Exception) shared.poisoned = true
        }
        throw AbemaAccountException(AbemaAccountFailure.STORAGE_FAILED)
    }
    // The shared-model record's canonical plaintext; no account is the empty record.
    private fun encode(record: AbemaStoredAccount?): ByteArray = try {
        abemaGrantToStorageBytes(if (record == null) abemaGrantEmpty(instanceId) else checkNotNull(record.model))
    } catch (_: Exception) { accountRefused() }
    override fun toString() = "AbemaAccountGrantStore(redacted)"
}
