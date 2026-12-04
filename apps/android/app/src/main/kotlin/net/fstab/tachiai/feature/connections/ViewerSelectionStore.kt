package net.fstab.tachiai.feature.connections

import android.content.Context
import java.io.File
import java.io.RandomAccessFile
import net.fstab.tachiai.model.DocumentException
import net.fstab.tachiai.model.MigrationException
import net.fstab.tachiai.model.ViewerSelection
import net.fstab.tachiai.model.migrateFromAndroidViewerSelection
import net.fstab.tachiai.model.viewerSelectionFromJson
import net.fstab.tachiai.model.viewerSelectionToJson
import net.fstab.tachiai.platform.storage.AndroidPrivateSecretStore
import net.fstab.tachiai.platform.storage.ModelDocumentSlot
import net.fstab.tachiai.platform.storage.PrivateAuthorizationSlot
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.presentation.ConfiguredFeedAssignments

internal enum class ViewerSelectionStoreFailure { STORAGE, INVALID_RECORD }
internal class ViewerSelectionStoreException(val failure: ViewerSelectionStoreFailure) : Exception(failure.name)

internal fun viewerSelectionStore(context: Context) = ViewerSelectionStore(
    AndroidPrivateSecretStore(context.applicationContext, PrivateAuthorizationSlot.MODEL_VIEWER_SELECTION),
    File(context.applicationContext.noBackupFilesDir, "viewer-selection.lock"),
    AndroidPrivateSecretStore(context.applicationContext, PrivateAuthorizationSlot.VIEWER_SELECTION),
)

// Worker-only. This independent encrypted record contains local choice IDs and,
// for a collection item, the chosen episode's public identity and title (#550),
// preserving empty/partial assignments and duplicate feeds exactly as selected.
// The record is the shared model's viewer selection document (#991); Android's
// binary `viewer-selection` record is migrated to it once and deleted.
internal class ViewerSelectionStore(store: PrivateSecretStore, private val lockFile: File? = null,
    legacy: PrivateSecretStore? = null) {
    private companion object { val lock = Any() }
    private val slot = ModelDocumentSlot(store, legacy, ::viewerSelectionFromJson, ::viewerSelectionToJson,
        ::migrateFromAndroidViewerSelection)

    private fun <T> locked(action: () -> T): T = try {
        synchronized(lock) {
            val file = lockFile
            if (file == null) action() else RandomAccessFile(file, "rw").use { handle ->
                handle.channel.lock().use { action() }
            }
        }
    } catch (error: ViewerSelectionStoreException) { throw error }
    catch (_: DocumentException) { throw ViewerSelectionStoreException(ViewerSelectionStoreFailure.INVALID_RECORD) }
    catch (_: MigrationException) { throw ViewerSelectionStoreException(ViewerSelectionStoreFailure.INVALID_RECORD) }
    catch (_: Exception) { throw ViewerSelectionStoreException(ViewerSelectionStoreFailure.STORAGE) }

    private fun readUnlocked(): ViewerSelection? = slot.read()

    fun read(): ConfiguredFeedAssignments? = locked {
        val stored = readUnlocked() ?: return@locked null
        try { stored.android() }
        catch (_: Exception) { throw ViewerSelectionStoreException(ViewerSelectionStoreFailure.INVALID_RECORD) }
    }

    fun save(assignments: ConfiguredFeedAssignments): Unit = locked {
        // A corrupt or unreadable record must be surfaced, never silently reset.
        val stored = readUnlocked()
        slot.write(assignments.model(stored))
    }
}
