package net.fstab.tachiai.feature.connections

import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.io.File
import net.fstab.tachiai.model.MigrationException
import net.fstab.tachiai.model.decodeAndroidSourceSetup
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.platform.storage.PRIVATE_SECRET_LIMIT
import net.fstab.tachiai.platform.storage.processFileLocked
import net.fstab.tachiai.presentation.PrototypeSource
import net.fstab.tachiai.presentation.SourceSetup
import net.fstab.tachiai.presentation.SourceRouteChoice
import net.fstab.tachiai.presentation.SourceRouteMode
import net.fstab.tachiai.presentation.defaultSourceSetups

internal class ObsoleteSourceSetupException : IllegalStateException("Stream settings need an explicit reset")

// The legacy `source-setup` record (version 1) for `entries`, which name
// every source. Only the obsolete-record reset writes it.
internal fun encodeSourceSetups(entries: Map<PrototypeSource, SourceSetup>): ByteArray =
    ByteArrayOutputStream().also { output ->
        DataOutputStream(output).use { data ->
            data.writeInt(1); data.writeInt(entries.size)
            fun choice(value: SourceRouteChoice) {
                data.writeUTF(value.mode.name)
                if (value.mode == SourceRouteMode.SAVED_CONNECTION) {
                    data.writeUTF(checkNotNull(value.connectionId)); data.writeUTF(checkNotNull(value.connectionName))
                }
            }
            PrototypeSource.entries.forEach { key ->
                val value = checkNotNull(entries[key])
                data.writeUTF(key.name); data.writeUTF(value.name)
                choice(value.defaultRoute); choice(value.feedA); choice(value.feedB)
            }
        }
    }.toByteArray().also { check(it.size <= PRIVATE_SECRET_LIMIT) }

// Playback reads in separate processes. Hold both locks across the entire AtomicFile operation.
// Nothing writes the record but the obsolete-record reset; the shared model
// reads it (#991).
internal class SourceSetupStore(private val store: PrivateSecretStore, private val lockFile: File? = null) {
    companion object { private val lock = Any() }
    private fun <T> locked(action: () -> T): T = synchronized(lock) {
        val file = lockFile
        if (file == null) action() else processFileLocked(file, action)
    }

    fun read(): Map<PrototypeSource, SourceSetup> = locked { readUnlocked() }

    // The record as stored, for the provider registry's legacy view (#991).
    fun record(): ByteArray? = locked { store.read() }

    // The model reads the record and refuses the obsolete four-source set,
    // which is recognized but never migrated and needs an explicit reset.
    private fun readUnlocked(): Map<PrototypeSource, SourceSetup> {
        val bytes = store.read() ?: return defaultSourceSetups()
        check(bytes.size <= PRIVATE_SECRET_LIMIT)
        val entries = try { decodeAndroidSourceSetup(bytes) } catch (_: MigrationException.ObsoleteLegacy) {
            throw ObsoleteSourceSetupException()
        }
        return entries.associate { entry ->
            PrototypeSource.valueOf(entry.source) to SourceSetup(entry.name, entry.defaultRoute.android(),
                entry.feedA?.android() ?: SourceRouteChoice.inherit, entry.feedB?.android() ?: SourceRouteChoice.inherit)
        }.also { check(it.keys == PrototypeSource.entries.toSet()) }
    }

    fun resetObsolete(): Unit = locked {
        try {
            readUnlocked()
            error("Only obsolete stream settings can be reset")
        } catch (_: ObsoleteSourceSetupException) {
            store.write(encodeSourceSetups(defaultSourceSetups()))
        }
    }
}
