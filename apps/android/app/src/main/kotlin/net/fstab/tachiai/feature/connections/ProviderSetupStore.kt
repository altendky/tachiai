package net.fstab.tachiai.feature.connections

import java.io.File
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.platform.storage.processFileLocked

// Android's legacy per-service route record. Nothing writes it any more: while
// no provider registry is stored, the shared model reads it with `source-setup`
// as the registry's legacy view (#991). Never rewrite it or the imported route
// secrets.
internal class ProviderSetupStore(private val store: PrivateSecretStore, private val lockFile: File? = null) {
    companion object { private val lock = Any() }
    private fun <T> locked(action: () -> T): T = synchronized(lock) {
        val file = lockFile
        if (file == null) action() else processFileLocked(file, action)
    }
    fun record(): ByteArray? = locked { store.read() }
}
