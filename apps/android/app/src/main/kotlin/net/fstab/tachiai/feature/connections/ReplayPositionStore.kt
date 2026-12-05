package net.fstab.tachiai.feature.connections

import android.content.Context
import java.io.File
import java.util.Collections
import net.fstab.tachiai.model.ReplayPositionUpdate
import net.fstab.tachiai.model.ReplayPositions
import net.fstab.tachiai.model.migrateFromAndroidReplayPositions
import net.fstab.tachiai.model.replayPositionsForget
import net.fstab.tachiai.model.replayPositionsFromJson
import net.fstab.tachiai.model.replayPositionsRecord
import net.fstab.tachiai.model.replayPositionsToJson
import net.fstab.tachiai.platform.storage.AndroidPrivateSecretStore
import net.fstab.tachiai.platform.storage.ModelDocumentSlot
import net.fstab.tachiai.platform.storage.PrivateAuthorizationSlot
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.platform.storage.processFileLocked
import net.fstab.tachiai.presentation.MAX_REPLAY_POSITION_MS
import net.fstab.tachiai.presentation.validReplayPositionKey

internal fun replayPositionStore(context: Context) = ReplayPositionStore(
    AndroidPrivateSecretStore(context.applicationContext, PrivateAuthorizationSlot.MODEL_REPLAY_POSITIONS),
    File(context.applicationContext.noBackupFilesDir, "replay-positions.lock"),
    AndroidPrivateSecretStore(context.applicationContext, PrivateAuthorizationSlot.REPLAY_POSITIONS),
)

// Worker-only, encrypted, app-private record of remembered replay positions
// (#655 part 2): hashed item keys and positions, most recently saved first, at
// most MAX_REPLAY_POSITION_RECORDS. Playback reads and writes from separate
// processes, so the file lock covers each whole read-modify-write. These are
// conveniences, not settings: an unreadable or invalid record reads as empty
// and the next save replaces it rather than blocking playback.
// The record is the shared model's replay-position document (#991); Android's
// binary `replay-positions` record is migrated to it once and deleted. One that
// cannot be migrated reads as empty, as before, and is deleted once a later
// read finds the replacing document.
internal class ReplayPositionStore(store: PrivateSecretStore, private val lockFile: File? = null,
    legacy: PrivateSecretStore? = null) {
    companion object { private val lock = Any() }
    private val slot = ModelDocumentSlot(store, legacy, { replayPositionsFromJson(it.toString(Charsets.UTF_8)) },
        { replayPositionsToJson(it).toByteArray(Charsets.UTF_8) }, ::migrateFromAndroidReplayPositions)
    private fun <T> locked(action: () -> T): T = synchronized(lock) {
        val file = lockFile
        if (file == null) action() else processFileLocked(file, action)
    }

    private fun readUnlocked(): ReplayPositions =
        runCatching { slot.read() }.getOrNull() ?: ReplayPositions(emptyList(), 0u, emptyList())

    private fun ReplayPositions.android(): Map<String, Long> =
        Collections.unmodifiableMap(entries.associateTo(linkedMapOf()) { it.key to it.positionMs })

    // Most recently saved first.
    fun read(): Map<String, Long> = locked { readUnlocked().android() }

    // The given items become the most recent; the least recent beyond the cap are dropped.
    fun record(positions: Map<String, Long>): Map<String, Long> {
        require(positions.all { (key, position) -> validReplayPositionKey(key) && position in 0..MAX_REPLAY_POSITION_MS })
        return locked {
            val previous = readUnlocked()
            if (positions.isEmpty()) return@locked previous.android()
            val updated = replayPositionsRecord(previous, positions.map { (key, position) -> ReplayPositionUpdate(key, position) })
            slot.write(updated)
            updated.android()
        }
    }

    fun forget(keys: Set<String>): Map<String, Long> {
        require(keys.all(::validReplayPositionKey))
        return locked {
            val previous = readUnlocked()
            if (keys.none { key -> previous.entries.any { it.key == key } }) return@locked previous.android()
            val updated = replayPositionsForget(previous, keys.toList())
            slot.write(updated)
            updated.android()
        }
    }
}
