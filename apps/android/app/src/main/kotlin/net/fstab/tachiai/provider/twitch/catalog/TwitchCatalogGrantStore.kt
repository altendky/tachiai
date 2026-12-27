package net.fstab.tachiai.provider.twitch.catalog

import java.io.File
import java.io.RandomAccessFile
import java.nio.channels.FileChannel
import java.nio.file.StandardOpenOption
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import net.fstab.tachiai.core.TwitchUpkeepState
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
internal typealias TwitchCatalogStoreFailure = net.fstab.tachiai.core.TwitchGrantStoreFailure
internal class TwitchCatalogStoreException(val failure: TwitchCatalogStoreFailure) : Exception(failure.name)

// One sign-in, from its start until Twitch accepted it. It changes nothing
// saved before then, so it names what it may replace: the number of its
// sign-in, which Forget and a newer Connect pass, and the record it began
// beside. [upkeep] is the shared core's Connect, waiting to replace that record.
internal class TwitchCatalogConnectionAttempt internal constructor(
    internal val generation: String,
    internal val signIn: Long,
    internal val savedGeneration: String?,
    internal val savedUserId: String?,
) {
    @Volatile internal var upkeep: TwitchUpkeepState? = null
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
// Forget, the refresh marker, a rejected pair) keeps its access
// token as the record's retiring token until Reconnect or Forget attempts its
// revocation (decision Q4); a completed refresh drops the old token without one.
internal class TwitchCatalogGrantStore(
    private val storage: PrivateSecretStore,
    val instanceId: String,
    private val lockFile: File? = null,
    internal val wallMs: () -> Long = System::currentTimeMillis,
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
        // The latest sign-in. Forget and a newer Connect end an older one.
        val signIn = AtomicLong()
        // The generation a sign-in saved while a Forget was accepted: that
        // Forget clears it too.
        @Volatile var forgottenSignIn: String? = null
        // The generations this process's refreshes saved, each with the one it
        // replaced. Written under lock. A refresh that finished after its page
        // stopped waiting leaves the page the earlier one (#1618).
        val refreshedFrom = HashMap<String, String>()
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

    // Called synchronously when Forget is accepted, before waiting for a
    // worker or an outstanding refresh. Failed disk writes stay blocked.
    fun invalidate(): Long = synchronized(shared.signalLock) {
        shared.signIn.incrementAndGet()
        replaced()
    }

    // Ends every use of the record's earlier pair.
    private fun replaced(): Long = synchronized(shared.signalLock) {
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

    // A credential-free marker for a sign-in's pair to complete.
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

    // Decision Q4: the access token a transition left awaiting revocation.
    fun retiringAccessToken(): String? = locked {
        val record = openUnlocked { slot.read() } ?: return@locked null
        transition { revealTwitchRetiringAccessToken(record) }
    }

    // Drops that token once its revocation was attempted, whether or not
    // Twitch confirmed it. The request ran without the store lock: a token
    // another transition has since replaced is left for its own attempt.
    fun dropRetiringAccessToken(token: String): Unit = locked {
        val record = openUnlocked { slot.read() } ?: return@locked
        val retired = transition { twitchGrantRetiredToken(record, token) }
        if (twitchGrantInfo(retired).retiringAccessToken != twitchGrantInfo(record).retiringAccessToken) writeUnlocked(retired)
    }

    // A sign-in changes nothing saved until commitConnection (#1618).
    fun beginConnection(): TwitchCatalogConnectionAttempt = locked {
        // A pending failed clear can only be retried, never replaced by Connect.
        checkPendingClear()
        val saved = connectable()
        TwitchCatalogConnectionAttempt(UUID.randomUUID().toString(), shared.signIn.incrementAndGet(),
            saved?.generation, saved?.userId)
    }

    // The record a sign-in would replace; null for one it may replace unread.
    private fun connectable(): TwitchCatalogStoredGrant? = try { readUnlocked() }
    catch (_: TwitchCatalogStoreException) { null }

    // Neither Forget nor a newer Connect of this process ended the sign-in.
    fun isConnecting(attempt: TwitchCatalogConnectionAttempt): Boolean = attempt.signIn == shared.signIn.get()

    // Whether another process forgot the account or connected another one since
    // the sign-in began. Its check may have refreshed or given up the pair.
    private fun superseded(attempt: TwitchCatalogConnectionAttempt, saved: TwitchCatalogStoredGrant?): Boolean =
        when (saved?.state) {
            TwitchCatalogGrantState.CLEARED -> saved.generation != attempt.savedGeneration
            TwitchCatalogGrantState.READY -> saved.userId != attempt.savedUserId
            else -> false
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
                if (current != null && current.generation != shared.forgottenSignIn &&
                    current.state != TwitchCatalogGrantState.CLEARED &&
                    expectedGeneration !in generateSequence(current.generation, shared.refreshedFrom::get)) return@locked false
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

    // Saves an accepted sign-in in place of the earlier record in one write,
    // keeping that record's access token for revocation (decision Q4). Null
    // without a write when the sign-in no longer holds, and null after one when
    // a Forget was accepted meanwhile, which then clears the new pair. A Forget
    // accepted later finds what [onSaved] made of the new generation.
    fun commitConnection(
        attempt: TwitchCatalogConnectionAttempt,
        replacement: TwitchCatalogReplacement,
        onSaved: (generation: String) -> Unit = {},
        canCommit: () -> Boolean = { true },
    ): TwitchCatalogStoredGrant? = locked {
        checkPendingClear()
        if (superseded(attempt, connectable()) || !isConnecting(attempt) || !canCommit()) return@locked null
        val generation = attempt.generation
        val marker = replacementUnlocked({ twitchGrantReconnecting(it, generation) }) { reconnectMarker(generation) }
        val (record, ready) = ready(marker, null, revision(), replacement)
        writeUnlocked(record)
        synchronized(shared.signalLock) {
            if (!isConnecting(attempt)) {
                shared.forgottenSignIn = generation
                return@locked null
            }
            val revision = replaced()
            allowRevision(revision)
            onSaved(generation)
            TwitchCatalogStoredGrant(generation, ready.state, revision, ready.userId, ready.savedAtMs, ready.expiresAtMs,
                ready.credentials)
        }
    }

    // The ready record completing [from], a sign-in's marker (keeping its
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

    fun requireReconnect(grant: TwitchCatalogStoredGrant): TwitchCatalogStoredGrant? = locked {
        val (record, previous) = readRecordUnlocked() ?: return@locked null
        // A Forget accepted meanwhile keeps its own invalidation.
        val revision = synchronized(shared.signalLock) {
            if (previous.generation != grant.generation || !isRevisionCurrent(grant.revision)) return@locked null
            replaced()
        }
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

    // One upkeep operation's exclusive use of the record: the shared core's
    // machine (twitch_upkeep_apply, #1605) orders what it reads and writes,
    // and the lock is held across all of it, including a refresh's requests.
    fun <T> exclusive(grant: TwitchCatalogStoredGrant, action: (Held) -> T): T = locked { action(Held(grant)) }

    internal inner class Held(private val grant: TwitchCatalogStoredGrant) {
        private var record: TwitchGrantRecord? = null
        private fun record() = checkNotNull(record)

        // The stored pair if it is still the one the operation began with.
        fun read(): TwitchCatalogStoredGrant? {
            val (stored, current) = readRecordUnlocked() ?: return null
            if (current.state != TwitchCatalogGrantState.READY || current.generation != grant.generation ||
                !isRevisionCurrent(grant.revision)) return null
            record = stored
            return current
        }

        // Same-token validation may only reduce a durable provider bound. Keep the
        // pair generation so concurrent consumers remain valid until the tightened
        // deadline, which every worker admission rereads from durable storage.
        fun saveExpiry(current: TwitchCatalogStoredGrant, expiresAtMs: Long): TwitchCatalogStoredGrant {
            val saved = checkNotNull(current.savedAtMs)
            val credentials = checkNotNull(current.credentials)
            val tightened = TwitchCatalogStoredGrant(current.generation, current.state, current.revision,
                current.userId, saved, expiresAtMs,
                TwitchCatalogCredentials(credentials.accessToken, credentials.refreshToken, expiresAtMs - saved))
            writeUnlocked(try { twitchGrantTighten(record(), expiresAtMs, wallMs()) }
                catch (_: TwitchGrantException.Expiry) { throw TwitchCatalogAuthException(TwitchCatalogAuthFailure.EXPIRED) }
                catch (_: Exception) { throw TwitchCatalogAuthException(TwitchCatalogAuthFailure.INVALID_RESPONSE) })
            return tightened
        }

        // The marker keeps the old access token for revocation (decision Q4)
        // and durably removes the pair before its refresh token is sent.
        fun saveRefreshMarker() {
            val marker = try { twitchGrantBeginRefresh(record()) }
            catch (_: Exception) { throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.INVALID_RECORD) }
            writeUnlocked(marker)
            record = marker
        }

        fun saveRefreshed(replacement: TwitchCatalogReplacement): TwitchCatalogStoredGrant {
            check(replacement.validation.userId == grant.userId)
            val (refreshed, ready) = ready(record(), UUID.randomUUID().toString(), grant.revision, replacement)
            writeUnlocked(refreshed)
            shared.refreshedFrom[ready.generation] = grant.generation
            return ready
        }
    }

    override fun toString() = "TwitchCatalogGrantStore(redacted)"
}
