package net.fstab.tachiai.feature.connections

import android.content.Context
import java.io.File
import java.io.RandomAccessFile
import java.util.Collections
import net.fstab.tachiai.core.PairOffsetIdentity
import net.fstab.tachiai.model.DocumentException
import net.fstab.tachiai.model.MigrationException
import net.fstab.tachiai.model.PairOffsets
import net.fstab.tachiai.model.Reason
import net.fstab.tachiai.model.RecordException
import net.fstab.tachiai.model.migrateFromAndroidPairOffsets
import net.fstab.tachiai.model.pairOffsetsFromJson
import net.fstab.tachiai.model.pairOffsetsPut
import net.fstab.tachiai.model.pairOffsetsToJson
import net.fstab.tachiai.platform.storage.AndroidPrivateSecretStore
import net.fstab.tachiai.platform.storage.ModelDocumentSlot
import net.fstab.tachiai.platform.storage.PrivateAuthorizationSlot
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.presentation.PairOffsetPreference
import net.fstab.tachiai.presentation.core
import net.fstab.tachiai.presentation.native
import net.fstab.tachiai.presentation.validPairOffsetKey

internal val MAX_PAIR_OFFSET_RECORDS: Int = net.fstab.tachiai.presentation.MODEL_LIMITS.maxPairOffsetRecords.toInt()
internal enum class PairOffsetStoreFailure { STORAGE, INVALID_RECORD, CAPACITY }
internal class PairOffsetStoreException(val failure: PairOffsetStoreFailure) : Exception(failure.name)

internal fun pairOffsetStore(context: Context) = PairOffsetStore(
    AndroidPrivateSecretStore(context.applicationContext, PrivateAuthorizationSlot.MODEL_PAIR_OFFSETS),
    File(context.applicationContext.noBackupFilesDir, "pair-offsets.lock"),
    AndroidPrivateSecretStore(context.applicationContext, PrivateAuthorizationSlot.PAIR_OFFSETS),
)

// Worker-only, independent encrypted atomic record. A rejected read/write never
// resets the record, invents a successful save, or modifies another setting.
// The record is the shared model's pair-offset document (#991); Android's
// binary `pair-offsets` record is migrated to it once and deleted. Keys and
// canonical orientation are unchanged; the record rules are the model's.
internal class PairOffsetStore(store: PrivateSecretStore, private val lockFile: File? = null,
    legacy: PrivateSecretStore? = null) {
    companion object { private val lock = Any() }
    private val slot = ModelDocumentSlot(store, legacy, { pairOffsetsFromJson(it.toString(Charsets.UTF_8)) },
        { pairOffsetsToJson(it).toByteArray(Charsets.UTF_8) }, ::migrateFromAndroidPairOffsets)
    private fun <T> locked(action: () -> T): T = try {
        synchronized(lock) {
            val file = lockFile
            if (file == null) action() else RandomAccessFile(file, "rw").use { handle ->
                handle.channel.lock().use { action() }
            }
        }
    } catch (error: PairOffsetStoreException) { throw error }
    catch (_: DocumentException) { throw PairOffsetStoreException(PairOffsetStoreFailure.INVALID_RECORD) }
    catch (_: MigrationException) { throw PairOffsetStoreException(PairOffsetStoreFailure.INVALID_RECORD) }
    catch (_: Exception) { throw PairOffsetStoreException(PairOffsetStoreFailure.STORAGE) }

    private fun readUnlocked(): PairOffsets = slot.read() ?: PairOffsets(emptyList(), 0u, emptyList())

    private fun PairOffsets.android(): Map<String, PairOffsetPreference> = try {
        Collections.unmodifiableMap(records.associateTo(linkedMapOf()) { record ->
            record.key to PairOffsetPreference(record.offsetMs, record.enabled, record.correspondence?.native())
        })
    } catch (_: Exception) { throw PairOffsetStoreException(PairOffsetStoreFailure.INVALID_RECORD) }

    fun read(): Map<String, PairOffsetPreference> = locked { readUnlocked().android() }
    fun save(key: String, preference: PairOffsetPreference): Map<String, PairOffsetPreference> {
        require(validPairOffsetKey(key))
        return locked {
            val previous = readUnlocked()
            // The key is already canonical, so the preference is stored as given.
            val updated = try { pairOffsetsPut(previous, PairOffsetIdentity(key, false), preference.core()) }
                catch (error: RecordException.Invalid) {
                    throw PairOffsetStoreException(if (error.error.reason is Reason.TooMany) PairOffsetStoreFailure.CAPACITY
                        else PairOffsetStoreFailure.INVALID_RECORD)
                }
            slot.write(updated)
            updated.android()
        }
    }
}
