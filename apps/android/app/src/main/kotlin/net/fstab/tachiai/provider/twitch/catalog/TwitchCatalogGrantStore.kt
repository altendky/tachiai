package net.fstab.tachiai.provider.twitch.catalog

import java.io.File
import java.io.RandomAccessFile
import java.nio.channels.FileChannel
import java.nio.file.StandardOpenOption
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import net.fstab.tachiai.core.twitchExpiryTightens
import net.fstab.tachiai.model.DocumentException
import net.fstab.tachiai.model.MigrationException
import net.fstab.tachiai.model.TwitchGrantException
import net.fstab.tachiai.model.TwitchGrantRecord
import net.fstab.tachiai.model.TwitchGrantState
import net.fstab.tachiai.model.TwitchValidation
import net.fstab.tachiai.model.migrateFromAndroidTwitchGrant
import net.fstab.tachiai.model.revealTwitchAccessToken
import net.fstab.tachiai.model.revealTwitchRefreshToken
import net.fstab.tachiai.model.revealTwitchRetiringAccessToken
import net.fstab.tachiai.model.twitchGrantAbandon
import net.fstab.tachiai.model.twitchGrantBeginRefresh
import net.fstab.tachiai.model.twitchGrantCleared
import net.fstab.tachiai.model.twitchGrantCompleteConnection
import net.fstab.tachiai.model.twitchGrantCompleteRefresh
import net.fstab.tachiai.model.twitchGrantConnecting
import net.fstab.tachiai.model.twitchGrantForget
import net.fstab.tachiai.model.twitchGrantFromStorageBytes
import net.fstab.tachiai.model.twitchGrantInfo
import net.fstab.tachiai.model.twitchGrantReconnecting
import net.fstab.tachiai.model.twitchGrantRetiredToken
import net.fstab.tachiai.model.twitchGrantTighten
import net.fstab.tachiai.model.twitchGrantToStorageBytes
import net.fstab.tachiai.model.twitchTokenGrant
import net.fstab.tachiai.platform.storage.ModelDocumentSlot
import net.fstab.tachiai.platform.storage.PrivateSecretRevision
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.presentation.PrototypeService
import net.fstab.tachiai.presentation.defaultProviderInstanceId
import net.fstab.tachiai.presentation.validProviderInstanceId

internal enum class TwitchCatalogGrantState { READY, REFRESHING, RECONNECT, CLEARED }
internal enum class TwitchCatalogStoreFailure { STORAGE, INVALID_RECORD, CLIENT_MISMATCH }
internal class TwitchCatalogStoreException(val failure: TwitchCatalogStoreFailure) : Exception(failure.name)

internal class TwitchCatalogConnectionAttempt internal constructor(
    internal val generation: String,
    internal val revision: Long,
) {
    override fun toString() = "TwitchCatalogConnectionAttempt(redacted)"
}

// Secrets remain in worker-only provider objects. Neither a persisted marker nor
// a UI summary contains the old pair once a refresh has been accepted.
// A READY grant's expiresAtMs is the provider-stated bound, or null when Twitch
// states none: Tachiai imposes no lifetime of its own (user decision, 2026-12-02).
internal class TwitchCatalogStoredGrant internal constructor(
    val generation: String,
    val state: TwitchCatalogGrantState,
    val revision: Long,
    val userId: String? = null,
    val savedAtMs: Long? = null,
    val expiresAtMs: Long? = null,
    val credentials: TwitchCatalogCredentials? = null,
) {
    val providerExpiresAtMs: Long? get() = expiresAtMs
    override fun toString() = "TwitchCatalogStoredGrant($state, redacted)"
}

// Worker-only ownership of a marker written by this operation. It contains no
// credentials/account values and never adopts an arbitrary replacement read.
internal class TwitchCatalogAbandonedGrantException(val marker: TwitchCatalogStoredGrant) :
    TwitchCatalogAuthException(TwitchCatalogAuthFailure.EXPIRED) {
    init { require(marker.state == TwitchCatalogGrantState.RECONNECT && marker.credentials == null && marker.userId == null) }
}

// A null remainingMs means Twitch stated no lifetime for this pair.
internal class TwitchCatalogReplacement(
    val credentials: TwitchCatalogCredentials,
    val validation: TwitchCatalogValidation,
    val remainingMs: Long?,
    val providerExpiresAtMs: Long? = null,
    val savedAtMs: Long? = null,
) {
    init {
        require(remainingMs == null || remainingMs in
            1..minOf(credentials.expiresInMs ?: Long.MAX_VALUE, validation.expiresInMs ?: Long.MAX_VALUE))
        require(remainingMs != null || providerExpiresAtMs == null &&
            credentials.expiresInMs == null && validation.expiresInMs == null)
        require(savedAtMs == null || savedAtMs >= 0)
        require(providerExpiresAtMs == null || providerExpiresAtMs >= 0)
    }
    override fun toString() = "TwitchCatalogReplacement(redacted)"
}

// The Android owner supplies a separate encrypted/noBackup binding and lock file
// for this instance. Every read-modify-write, including the HTTP refresh, holds
// the same process and OS lock. This is deliberately a blocking worker API.
// The record is the shared model's Twitch grant (#991) and every change is one
// of its transitions; a [legacy] Android record is migrated on the first read
// with its generation kept exactly. A transition that ends a pair (Reconnect,
// Forget, the refresh marker, a rejected or abandoned pair) keeps its access
// token as the record's retiring token until [revokeRetiring] attempts its
// revocation on Reconnect or Forget (decision Q4); a completed refresh drops
// the old token without one.
internal class TwitchCatalogGrantStore(
    private val storage: PrivateSecretStore,
    val instanceId: String,
    private val lockFile: File? = null,
    private val wallMs: () -> Long = System::currentTimeMillis,
    legacy: PrivateSecretStore? = null,
) {
    init {
        require(validProviderInstanceId(instanceId))
        require(instanceId != defaultProviderInstanceId(PrototypeService.ABEMA))
    }
    // Every call holds the store lock. Decrypted plaintext is zero-filled once parsed.
    private val slot = ModelDocumentSlot(storage, legacy,
        { bytes -> try { twitchGrantFromStorageBytes(bytes, instanceId) } finally { bytes.fill(0) } },
        ::twitchGrantToStorageBytes,
        { bytes -> try { migrateFromAndroidTwitchGrant(bytes, instanceId) } finally { bytes.fill(0) } },
        { stored, migrated -> sameCanonical(stored, migrated) })
    private fun sameCanonical(a: TwitchGrantRecord, b: TwitchGrantRecord): Boolean {
        val first = twitchGrantToStorageBytes(a); val second = twitchGrantToStorageBytes(b)
        return try { first.contentEquals(second) } finally { first.fill(0); second.fill(0) }
    }

    // What a currency check needs from one exact stored record: its state,
    // generation and time bounds, never its credentials (#902).
    private class Summary(val state: TwitchCatalogGrantState, val generation: String,
        val savedAtMs: Long?, val expiresAtMs: Long?)
    private class Shared {
        val lock = Any()
        val signalLock = Any()
        val revision = AtomicLong()
        val blocked = AtomicBoolean()
        // The summary of the last record decrypted, keyed by that record's
        // revision. Written under lock; invalidation also drops it (#924).
        @Volatile var summary: Pair<PrivateSecretRevision, Summary?>? = null
    }
    companion object {
        private val sharedBindings = ConcurrentHashMap<String, Shared>()
    }
    private val shared = sharedBindings.computeIfAbsent(instanceId) { Shared() }
    private val pendingClearFile = lockFile?.absoluteFile?.let { File(it.parentFile, "${it.name}.forget-pending") }

    fun revision(): Long = shared.revision.get()
    fun isRevisionCurrent(revision: Long): Boolean = synchronized(shared.signalLock) {
        revision == shared.revision.get() && !shared.blocked.get()
    }
    private fun allowRevision(revision: Long) = synchronized(shared.signalLock) {
        if (shared.revision.get() == revision) shared.blocked.set(false)
    }

    // Called synchronously when Forget/replacement is accepted, before waiting
    // for a worker or an outstanding refresh. Failed disk writes stay blocked.
    fun invalidate(): Long = synchronized(shared.signalLock) {
        shared.blocked.set(true)
        shared.summary = null
        shared.revision.incrementAndGet()
    }

    private fun <T> locked(action: () -> T): T = synchronized(shared.lock) {
        val file = lockFile
        if (file == null) action() else {
            val handle = try { RandomAccessFile(file, "rw") }
            catch (error: java.io.IOException) { throwIfTwitchCatalogReadCancelled(error); throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.STORAGE) }
            handle.use {
                val fileLock = try { handle.channel.lock() }
                catch (error: java.io.IOException) { throwIfTwitchCatalogReadCancelled(error); throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.STORAGE) }
                fileLock.use { action() }
            }
        }
    }

    fun read(): TwitchCatalogStoredGrant? = locked { readUnlocked() }

    private fun checkPendingClear() {
        if (pendingClearFile?.exists() == true) throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.STORAGE)
    }

    private fun readUnlocked(ignorePendingClear: Boolean = false): TwitchCatalogStoredGrant? =
        readRecordUnlocked(ignorePendingClear)?.second

    // The stored record and its projection. Reading migrates a legacy record.
    private fun readRecordUnlocked(ignorePendingClear: Boolean = false): Pair<TwitchGrantRecord, TwitchCatalogStoredGrant>? {
        if (!ignorePendingClear) checkPendingClear()
        val record = openUnlocked { slot.read() } ?: return null
        return record to project(record)
    }

    // A record that fails the shared rules, or a legacy record that cannot be
    // migrated, is an invalid record and is left untouched (#991 Q9).
    private fun <T> openUnlocked(read: () -> T): T = try { read() }
    catch (error: DocumentException) { throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.INVALID_RECORD) }
    catch (error: MigrationException) { throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.INVALID_RECORD) }
    catch (error: Exception) { throwIfTwitchCatalogReadCancelled(error); throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.STORAGE) }

    // Admission checks the stored grant on every Twitch media request (#902).
    // Decrypting it costs keystore work each time (about 7 ms on a SHIELD), so
    // an unchanged record, identified by its encrypted envelope's revision,
    // reuses the summary of its last decryption. Every write, by any process,
    // encrypts with a fresh IV and so changes the revision. A store that can't
    // name revisions decrypts every time.
    private fun summaryUnlocked(): Summary? {
        checkPendingClear()
        val sealed = openUnlocked { slot.readSealed() }
        val revision = sealed.revision
        shared.summary?.let { (known, summary) -> if (revision != null && known == revision) return summary }
        val summary = openUnlocked { sealed.open() }?.let(::project)?.let {
            Summary(it.state, it.generation, it.savedAtMs, it.expiresAtMs)
        }
        shared.summary = revision?.let { it to summary }
        return summary
    }

    // A record bound to another client needs explicit reconnection: nothing
    // else in it is read, and it is never implicitly rewritten.
    private fun project(record: TwitchGrantRecord): TwitchCatalogStoredGrant {
        val info = twitchGrantInfo(record)
        if (info.clientMismatch) throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.CLIENT_MISMATCH)
        val generation = info.generation ?: throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.INVALID_RECORD)
        val state = when (info.state) {
            TwitchGrantState.Ready -> TwitchCatalogGrantState.READY
            TwitchGrantState.Refreshing -> TwitchCatalogGrantState.REFRESHING
            TwitchGrantState.Reconnect -> TwitchCatalogGrantState.RECONNECT
            TwitchGrantState.Cleared -> TwitchCatalogGrantState.CLEARED
            // A state from a newer version is kept but not usable here.
            else -> throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.INVALID_RECORD)
        }
        if (state != TwitchCatalogGrantState.READY) return TwitchCatalogStoredGrant(generation, state, revision())
        try {
            val saved = checkNotNull(info.savedAtMs)
            val provider = info.providerExpiresAtMs
            val credentials = TwitchCatalogCredentials(checkNotNull(revealTwitchAccessToken(record)),
                checkNotNull(revealTwitchRefreshToken(record)), provider?.let { Math.subtractExact(it, saved) })
            return TwitchCatalogStoredGrant(generation, state, revision(), info.userId, saved, provider, credentials)
        } catch (_: Exception) { throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.INVALID_RECORD) }
    }

    private fun writeUnlocked(record: TwitchGrantRecord) {
        val bytes = try { twitchGrantToStorageBytes(record) }
        catch (_: Exception) { throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.INVALID_RECORD) }
        try { storage.write(bytes) }
        catch (_: Exception) { throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.STORAGE) }
        finally { bytes.fill(0) }
    }

    // A credential-free marker: a connection attempt, or a pair that must reconnect.
    private fun reconnectMarker(generation: String): TwitchGrantRecord = try { twitchGrantConnecting(instanceId, generation) }
    catch (_: Exception) { throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.INVALID_RECORD) }

    // An explicit Connect or Forget replaces the stored record through
    // [change], keeping its access token for revocation. A record that cannot
    // be read or that the model refuses (another client's, or an unsupported
    // version) is replaced by [fresh]; its token cannot be revoked.
    private fun replacementUnlocked(change: (TwitchGrantRecord) -> TwitchGrantRecord,
        fresh: () -> TwitchGrantRecord): TwitchGrantRecord {
        val previous = try { openUnlocked { slot.read() } } catch (_: TwitchCatalogStoreException) { null }
        return previous?.let { try { change(it) } catch (_: Exception) { null } } ?: fresh()
    }

    // A model transition or reveal the store's own inputs always satisfy.
    private fun <T> transition(change: () -> T): T = try { change() }
    catch (_: Exception) { throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.INVALID_RECORD) }

    // Decision Q4: revoke the access token a transition left awaiting
    // revocation, then clear it from the record whether or not Twitch confirmed
    // it, including when the request could not be sent. The request runs
    // without the store lock; a token another transition has since replaced is
    // left for its own attempt. Answers whether Twitch confirmed the
    // revocation, or none was needed.
    fun revokeRetiring(revoke: (String) -> Boolean): Boolean {
        val token = locked {
            val record = openUnlocked { slot.read() } ?: return@locked null
            transition { revealTwitchRetiringAccessToken(record) }
        } ?: return true
        val confirmed = try { revoke(token) } catch (_: Exception) { false }
        locked {
            val record = openUnlocked { slot.read() } ?: return@locked
            val retired = transition { twitchGrantRetiredToken(record, token) }
            if (twitchGrantInfo(retired).retiringAccessToken != twitchGrantInfo(record).retiringAccessToken) writeUnlocked(retired)
        }
        return confirmed
    }

    fun beginConnection(): TwitchCatalogConnectionAttempt {
        // A pending failed clear can only be retried, never replaced by Connect.
        checkPendingClear()
        val revision = invalidate()
        return locked {
            checkPendingClear()
            val generation = UUID.randomUUID().toString()
            // A ready access token is kept for revocation (decision Q4).
            writeUnlocked(replacementUnlocked({ twitchGrantReconnecting(it, generation) }) { reconnectMarker(generation) })
            allowRevision(revision)
            TwitchCatalogConnectionAttempt(generation, revision)
        }
    }

    private fun syncClearDirectory(file: File) {
        FileChannel.open(checkNotNull(file.parentFile).toPath(), StandardOpenOption.READ).use { it.force(true) }
    }

    fun forget(expectedRevision: Long? = null, expectedGeneration: String? = null): Boolean {
        var revision = expectedRevision ?: invalidate()
        return locked {
            val retryPending = pendingClearFile?.exists() == true
            if (retryPending) revision = invalidate()
            else if (shared.revision.get() != revision) return@locked false
            // A known last-observed identity also protects against another
            // process's newer account/rotation, whose local revision is absent.
            if (!retryPending && expectedGeneration != null) {
                val current = try { readUnlocked(ignorePendingClear = true) }
                catch (error: TwitchCatalogStoreException) {
                    if (error.failure in setOf(TwitchCatalogStoreFailure.INVALID_RECORD,
                            TwitchCatalogStoreFailure.CLIENT_MISMATCH)) null else throw error
                }
                if (current != null && current.generation != expectedGeneration &&
                    current.state != TwitchCatalogGrantState.CLEARED) return@locked false
            }
            val marker = pendingClearFile
            if (marker != null) {
                try {
                    RandomAccessFile(marker, "rw").use { handle ->
                        handle.setLength(0); handle.writeInt(1); handle.fd.sync()
                    }
                    syncClearDirectory(marker)
                } catch (_: Exception) { throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.STORAGE) }
            }
            // Explicit clearing may replace a corrupt record; implicit reads,
            // validation and refresh never overwrite corruption. A readable
            // record's access token is kept for revocation (decision Q4).
            val generation = UUID.randomUUID().toString()
            writeUnlocked(replacementUnlocked({ twitchGrantForget(it, generation) }) {
                transition { twitchGrantCleared(instanceId, generation) }
            })
            // The cleared record supersedes a legacy record never read since the
            // upgrade (#991); a failure leaves the pending clear for the retry.
            try { slot.deleteLegacy() }
            catch (_: Exception) { throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.STORAGE) }
            if (marker != null) {
                try {
                    check(marker.delete()); syncClearDirectory(marker)
                } catch (_: Exception) { throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.STORAGE) }
            }
            allowRevision(revision)
            true
        }
    }

    fun commitConnection(
        attempt: TwitchCatalogConnectionAttempt,
        replacement: TwitchCatalogReplacement,
        canCommit: () -> Boolean = { true },
    ): TwitchCatalogStoredGrant? = locked {
        val (marker, previous) = readRecordUnlocked() ?: return@locked null
        if (previous.generation != attempt.generation || previous.state != TwitchCatalogGrantState.RECONNECT ||
            !isRevisionCurrent(attempt.revision) || !canCommit()) return@locked null
        val (record, ready) = ready(marker, null, attempt.revision, replacement)
        writeUnlocked(record)
        if (!timeCurrent(ready)) expiredAfterWrite(ready, attempt.revision)
        if (!isRevisionCurrent(attempt.revision) || !canCommit()) {
            abandonUnlocked(ready, attempt.revision)
            return@locked null
        }
        ready
    }

    // Wall-clock rollback before the saved anchor or a passed provider bound.
    private fun timeCurrent(grant: TwitchCatalogStoredGrant, now: Long = wallMs()): Boolean =
        now >= checkNotNull(grant.savedAtMs) && grant.expiresAtMs.let { it == null || now < it }

    // The ready record completing [from], the connection marker (keeping its
    // generation, [generation] null) or the refresh marker (a new [generation]).
    // The core accepts the validated pair under the shared rules.
    private fun ready(from: TwitchGrantRecord, generation: String?, revision: Long,
        replacement: TwitchCatalogReplacement): Pair<TwitchGrantRecord, TwitchCatalogStoredGrant> {
        val now = wallMs()
        val saved = replacement.savedAtMs ?: now
        check(saved >= 0)
        val expires = replacement.providerExpiresAtMs ?: replacement.remainingMs?.let { Math.addExact(saved, it) }
        if (now < saved || expires != null && now >= expires) throw TwitchCatalogAuthException(TwitchCatalogAuthFailure.EXPIRED)
        val record = try {
            val token = twitchTokenGrant(replacement.credentials.accessToken, replacement.credentials.refreshToken,
                replacement.credentials.expiresInMs)
            // Android keeps no login display cache.
            val validation = TwitchValidation(replacement.validation.userId, null, replacement.validation.expiresInMs)
            if (generation == null) twitchGrantCompleteConnection(from, token, validation, saved, expires)
            else twitchGrantCompleteRefresh(from, token, validation, generation, saved, expires)
        } catch (_: Exception) { throw TwitchCatalogAuthException(TwitchCatalogAuthFailure.INVALID_RESPONSE) }
        val projected = project(record)
        return record to TwitchCatalogStoredGrant(projected.generation, TwitchCatalogGrantState.READY, revision,
            projected.userId, saved, expires, projected.credentials)
    }

    private fun abandonUnlocked(grant: TwitchCatalogStoredGrant, revision: Long): TwitchCatalogStoredGrant? {
        try {
            val (record, current) = readRecordUnlocked() ?: return null
            if (current.generation != grant.generation || current.state != TwitchCatalogGrantState.READY) return null
            // The pair's access token is kept for revocation (decision Q4).
            writeUnlocked(transition { twitchGrantAbandon(record) })
            return TwitchCatalogStoredGrant(grant.generation, TwitchCatalogGrantState.RECONNECT, revision)
        } catch (error: TwitchCatalogStoreException) {
            invalidate()
            throw error
        }
    }

    private fun expiredAfterWrite(grant: TwitchCatalogStoredGrant, revision: Long): Nothing {
        val marker = abandonUnlocked(grant, revision)
        if (marker != null) throw TwitchCatalogAbandonedGrantException(marker)
        throw TwitchCatalogAuthException(TwitchCatalogAuthFailure.EXPIRED)
    }

    fun requireReconnect(grant: TwitchCatalogStoredGrant): TwitchCatalogStoredGrant? = locked {
        val (record, previous) = readRecordUnlocked() ?: return@locked null
        if (previous.generation != grant.generation || !isRevisionCurrent(grant.revision)) return@locked null
        invalidate()
        val revision = revision()
        val generation = UUID.randomUUID().toString()
        // The rejected access token awaits the next Reconnect or Forget (Q4).
        writeUnlocked(transition { twitchGrantReconnecting(record, generation) })
        allowRevision(revision)
        TwitchCatalogStoredGrant(generation, TwitchCatalogGrantState.RECONNECT, revision)
    }

    fun isStoredCurrent(grant: TwitchCatalogStoredGrant): Boolean = locked {
        if (!isRevisionCurrent(grant.revision)) return@locked false
        val current = summaryUnlocked()
        val now = wallMs()
        pairCurrentUnlocked(grant, current, now) && current?.expiresAtMs.let { it == null || now < it }
    }

    // Refresh may use the current pair after its provider bound has expired,
    // but never a rotated pair or a rolled-back clock.
    fun isStoredPairCurrent(grant: TwitchCatalogStoredGrant): Boolean = locked {
        pairCurrentUnlocked(grant, summaryUnlocked())
    }

    private fun pairCurrentUnlocked(grant: TwitchCatalogStoredGrant, current: Summary?, now: Long = wallMs()): Boolean =
        isRevisionCurrent(grant.revision) && current?.state == TwitchCatalogGrantState.READY &&
            current.generation == grant.generation && now >= checkNotNull(current.savedAtMs)

    // Same-token validation may only reduce a durable provider bound. Keep the
    // pair generation so concurrent consumers remain valid until the tightened
    // deadline, which every worker admission rereads from durable storage.
    fun tightenProviderExpiry(grant: TwitchCatalogStoredGrant, expiresAtMs: Long,
        canCommit: () -> Boolean = { true }): TwitchCatalogStoredGrant? = locked {
        val (record, current) = readRecordUnlocked() ?: return@locked null
        if (current.state != TwitchCatalogGrantState.READY || current.generation != grant.generation ||
            !isRevisionCurrent(grant.revision) || !canCommit()) return@locked null
        // Only a sooner bound is saved (the shared core's rule, #1552).
        val sooner = twitchExpiryTightens(current.expiresAtMs, expiresAtMs)
        val provider = sooner ?: checkNotNull(current.expiresAtMs)
        val now = wallMs()
        if (now < checkNotNull(current.savedAtMs) || now >= provider)
            throw TwitchCatalogAuthException(TwitchCatalogAuthFailure.EXPIRED)
        if (sooner == null) return@locked current
        val saved = checkNotNull(current.savedAtMs)
        val credentials = checkNotNull(current.credentials)
        val tightened = TwitchCatalogStoredGrant(current.generation, current.state, current.revision,
            current.userId, saved, provider,
            TwitchCatalogCredentials(credentials.accessToken, credentials.refreshToken, provider - saved))
        writeUnlocked(try { twitchGrantTighten(record, expiresAtMs, now) }
            catch (_: TwitchGrantException.Expiry) { throw TwitchCatalogAuthException(TwitchCatalogAuthFailure.EXPIRED) }
            catch (_: Exception) { throw TwitchCatalogAuthException(TwitchCatalogAuthFailure.INVALID_RESPONSE) })
        if (!timeCurrent(tightened)) expiredAfterWrite(tightened, grant.revision)
        if (!isRevisionCurrent(grant.revision) || !canCommit()) {
            abandonUnlocked(tightened, grant.revision)
            return@locked null
        }
        tightened
    }

    // The callback runs only once, after the old pair has been durably removed.
    // It must validate the new access token before returning its atomic pair.
    fun refresh(
        grant: TwitchCatalogStoredGrant,
        canCommit: () -> Boolean = { true },
        exchange: (TwitchCatalogCredentials) -> TwitchCatalogReplacement,
    ): TwitchCatalogStoredGrant? = locked {
        val (record, current) = readRecordUnlocked() ?: return@locked null
        if (current.generation != grant.generation || current.state != TwitchCatalogGrantState.READY ||
            !isRevisionCurrent(grant.revision) || !canCommit()) return@locked null
        val credentials = checkNotNull(current.credentials)
        // The marker keeps the old access token for revocation (decision Q4).
        val marker = try { twitchGrantBeginRefresh(record) }
        catch (_: Exception) { throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.INVALID_RECORD) }
        writeUnlocked(marker)
        if (!isRevisionCurrent(grant.revision) || !canCommit()) return@locked null
        val replacement = exchange(credentials)
        check(replacement.validation.userId == current.userId)
        if (!isRevisionCurrent(grant.revision) || !canCommit()) return@locked null
        val (refreshed, ready) = ready(marker, UUID.randomUUID().toString(), grant.revision, replacement)
        writeUnlocked(refreshed)
        if (!timeCurrent(ready)) expiredAfterWrite(ready, grant.revision)
        if (!isRevisionCurrent(grant.revision) || !canCommit()) {
            abandonUnlocked(ready, grant.revision)?.let { throw TwitchCatalogAbandonedGrantException(it) }
            return@locked null
        }
        if (!timeCurrent(ready)) expiredAfterWrite(ready, grant.revision)
        ready
    }

    override fun toString() = "TwitchCatalogGrantStore(redacted)"
}
