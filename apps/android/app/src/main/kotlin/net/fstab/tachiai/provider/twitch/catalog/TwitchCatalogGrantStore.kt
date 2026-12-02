package net.fstab.tachiai.provider.twitch.catalog

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.io.RandomAccessFile
import java.nio.channels.FileChannel
import java.nio.file.StandardOpenOption
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import net.fstab.tachiai.platform.storage.PRIVATE_SECRET_LIMIT
import net.fstab.tachiai.platform.storage.PrivateSecretRevision
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.presentation.PrototypeService
import net.fstab.tachiai.presentation.defaultProviderInstanceId
import net.fstab.tachiai.presentation.validProviderInstanceId
import net.fstab.tachiai.provider.twitch.SMART_TV_TWITCH_CLIENT_ID
import net.fstab.tachiai.provider.twitch.validTwitchClientId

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
internal class TwitchCatalogGrantStore(
    private val storage: PrivateSecretStore,
    val instanceId: String,
    private val lockFile: File? = null,
    private val wallMs: () -> Long = System::currentTimeMillis,
) {
    init {
        require(validProviderInstanceId(instanceId))
        require(instanceId != defaultProviderInstanceId(PrototypeService.ABEMA))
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

    private fun readUnlocked(ignorePendingClear: Boolean = false): TwitchCatalogStoredGrant? {
        if (!ignorePendingClear) checkPendingClear()
        val bytes = try { storage.read() }
        catch (error: Exception) { throwIfTwitchCatalogReadCancelled(error); throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.STORAGE) }
        return parseUnlocked(bytes)
    }

    // Admission checks the stored grant on every Twitch media request (#902).
    // Decrypting it costs keystore work each time (about 7 ms on a SHIELD), so
    // an unchanged record, identified by its encrypted envelope's revision,
    // reuses the summary of its last decryption. Every write, by any process,
    // encrypts with a fresh IV and so changes the revision. A store that can't
    // name revisions decrypts every time.
    private fun summaryUnlocked(): Summary? {
        checkPendingClear()
        val revision = try { storage.revision() }
        catch (error: Exception) { throwIfTwitchCatalogReadCancelled(error); throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.STORAGE) }
        shared.summary?.let { (known, summary) -> if (revision != null && known == revision) return summary }
        val read = try { storage.readRevisioned() }
        catch (error: Exception) { throwIfTwitchCatalogReadCancelled(error); throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.STORAGE) }
        val summary = parseUnlocked(read.plaintext)?.let {
            Summary(it.state, it.generation, it.savedAtMs, it.expiresAtMs)
        }
        shared.summary = read.revision?.let { it to summary }
        return summary
    }

    private fun parseUnlocked(bytes: ByteArray?): TwitchCatalogStoredGrant? {
        if (bytes == null) return null
        try {
            check(bytes.size in 1..PRIVATE_SECRET_LIMIT)
            return DataInputStream(ByteArrayInputStream(bytes)).use { input ->
                val version = input.readInt().also { check(it in 1..2) }
                check(input.readUTF() == instanceId)
                val client = input.readUTF().also { check(validTwitchClientId(it)) }
                // A differently bound grant needs explicit reconnection. Never
                // interpret its credentials or implicitly rewrite its record.
                if (client != SMART_TV_TWITCH_CLIENT_ID)
                    throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.CLIENT_MISMATCH)
                check(input.readUTF() == TWITCH_CATALOG_SCOPE)
                val generation = input.readUTF().also { check(validProviderInstanceId(it)) }
                val state = TwitchCatalogGrantState.valueOf(input.readUTF())
                val grant = if (state == TwitchCatalogGrantState.READY) {
                    val user = input.readUTF().also { check(validCatalogUserId(it)) }
                    val saved = input.readLong()
                    val provider = if (version == 1 || input.readBoolean()) input.readLong() else null
                    // Records written before 2026-12-02 may carry Tachiai's
                    // former local retention deadline. It no longer bounds
                    // access; only the provider-stated expiry does.
                    if (version == 2 && input.readBoolean()) input.readLong()
                    check(saved >= 0)
                    check(provider == null || provider > saved)
                    val duration = provider?.let { Math.subtractExact(it, saved) }
                    val credentials = TwitchCatalogCredentials(input.readUTF(), input.readUTF(), duration)
                    TwitchCatalogStoredGrant(generation, state, revision(), user, saved, provider, credentials)
                } else TwitchCatalogStoredGrant(generation, state, revision())
                check(input.read() == -1)
                grant
            }
        } catch (error: TwitchCatalogStoreException) {
            throw error
        } catch (_: Exception) {
            throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.INVALID_RECORD)
        } finally { bytes.fill(0) }
    }

    private fun writeUnlocked(grant: TwitchCatalogStoredGrant) {
        val bytes = try {
            ByteArrayOutputStream().also { buffer ->
                DataOutputStream(buffer).use { output ->
                    output.writeInt(2)
                    output.writeUTF(instanceId)
                    output.writeUTF(SMART_TV_TWITCH_CLIENT_ID)
                    output.writeUTF(TWITCH_CATALOG_SCOPE)
                    output.writeUTF(grant.generation)
                    output.writeUTF(grant.state.name)
                    if (grant.state == TwitchCatalogGrantState.READY) {
                        val credentials = checkNotNull(grant.credentials)
                        output.writeUTF(checkNotNull(grant.userId))
                        output.writeLong(checkNotNull(grant.savedAtMs))
                        output.writeBoolean(grant.expiresAtMs != null)
                        grant.expiresAtMs?.let(output::writeLong)
                        // Former local retention deadline: never written now.
                        output.writeBoolean(false)
                        output.writeUTF(credentials.accessToken)
                        output.writeUTF(credentials.refreshToken)
                    }
                }
            }.toByteArray().also { check(it.size <= PRIVATE_SECRET_LIMIT) }
        } catch (_: Exception) { throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.INVALID_RECORD) }
        try { storage.write(bytes) }
        catch (_: Exception) { throw TwitchCatalogStoreException(TwitchCatalogStoreFailure.STORAGE) }
        finally { bytes.fill(0) }
    }

    fun beginConnection(): TwitchCatalogConnectionAttempt {
        // A pending failed clear can only be retried, never replaced by Connect.
        checkPendingClear()
        val revision = invalidate()
        return locked {
            checkPendingClear()
            val generation = UUID.randomUUID().toString()
            writeUnlocked(TwitchCatalogStoredGrant(generation, TwitchCatalogGrantState.RECONNECT, revision))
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
            // validation and refresh never overwrite corruption.
            writeUnlocked(TwitchCatalogStoredGrant(UUID.randomUUID().toString(), TwitchCatalogGrantState.CLEARED, revision))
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
        val previous = readUnlocked() ?: return@locked null
        if (previous.generation != attempt.generation || previous.state != TwitchCatalogGrantState.RECONNECT ||
            !isRevisionCurrent(attempt.revision) || !canCommit()) return@locked null
        val ready = ready(attempt.generation, attempt.revision, replacement)
        writeUnlocked(ready)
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

    private fun ready(generation: String, revision: Long, replacement: TwitchCatalogReplacement): TwitchCatalogStoredGrant {
        val now = wallMs()
        val saved = replacement.savedAtMs ?: now
        check(saved >= 0)
        val expires = replacement.providerExpiresAtMs ?: replacement.remainingMs?.let { Math.addExact(saved, it) }
        if (now < saved || expires != null && now >= expires) throw TwitchCatalogAuthException(TwitchCatalogAuthFailure.EXPIRED)
        return TwitchCatalogStoredGrant(generation, TwitchCatalogGrantState.READY, revision,
            replacement.validation.userId, saved, expires,
            TwitchCatalogCredentials(replacement.credentials.accessToken, replacement.credentials.refreshToken,
                expires?.let { Math.subtractExact(it, saved) }))
    }

    private fun abandonUnlocked(grant: TwitchCatalogStoredGrant, revision: Long): TwitchCatalogStoredGrant? {
        try {
            val current = readUnlocked()
            if (current?.generation != grant.generation || current.state != TwitchCatalogGrantState.READY) return null
            val marker = TwitchCatalogStoredGrant(grant.generation, TwitchCatalogGrantState.RECONNECT, revision)
            writeUnlocked(marker)
            return marker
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
        val previous = readUnlocked() ?: return@locked null
        if (previous.generation != grant.generation || !isRevisionCurrent(grant.revision)) return@locked null
        invalidate()
        val revision = revision()
        val marker = TwitchCatalogStoredGrant(UUID.randomUUID().toString(), TwitchCatalogGrantState.RECONNECT, revision)
        writeUnlocked(marker)
        allowRevision(revision)
        marker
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
        val current = readUnlocked() ?: return@locked null
        if (current.state != TwitchCatalogGrantState.READY || current.generation != grant.generation ||
            !isRevisionCurrent(grant.revision) || !canCommit()) return@locked null
        val provider = minOf(current.expiresAtMs ?: Long.MAX_VALUE, expiresAtMs)
        if (wallMs() < checkNotNull(current.savedAtMs) || wallMs() >= provider)
            throw TwitchCatalogAuthException(TwitchCatalogAuthFailure.EXPIRED)
        if (provider == current.expiresAtMs) return@locked current
        val saved = checkNotNull(current.savedAtMs)
        val credentials = checkNotNull(current.credentials)
        val tightened = TwitchCatalogStoredGrant(current.generation, current.state, current.revision,
            current.userId, saved, provider,
            TwitchCatalogCredentials(credentials.accessToken, credentials.refreshToken, provider - saved))
        writeUnlocked(tightened)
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
        val current = readUnlocked() ?: return@locked null
        if (current.generation != grant.generation || current.state != TwitchCatalogGrantState.READY ||
            !isRevisionCurrent(grant.revision) || !canCommit()) return@locked null
        val credentials = checkNotNull(current.credentials)
        writeUnlocked(TwitchCatalogStoredGrant(current.generation, TwitchCatalogGrantState.REFRESHING, grant.revision))
        if (!isRevisionCurrent(grant.revision) || !canCommit()) return@locked null
        val replacement = exchange(credentials)
        check(replacement.validation.userId == current.userId)
        if (!isRevisionCurrent(grant.revision) || !canCommit()) return@locked null
        val ready = ready(UUID.randomUUID().toString(), grant.revision, replacement)
        writeUnlocked(ready)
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
