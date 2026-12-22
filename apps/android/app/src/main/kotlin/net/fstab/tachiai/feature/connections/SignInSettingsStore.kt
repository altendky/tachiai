package net.fstab.tachiai.feature.connections

import android.content.Context
import java.io.File
import net.fstab.tachiai.model.signInSettingsFromJson
import net.fstab.tachiai.model.signInSettingsNew
import net.fstab.tachiai.model.signInSettingsSetTranslate
import net.fstab.tachiai.model.signInSettingsToJson
import net.fstab.tachiai.platform.storage.AndroidPrivateSecretStore
import net.fstab.tachiai.platform.storage.ModelDocumentSlot
import net.fstab.tachiai.platform.storage.PrivateAuthorizationSlot
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.platform.storage.processFileLocked

internal fun signInSettingsStore(context: Context) = SignInSettingsStore(
    AndroidPrivateSecretStore(context.applicationContext, PrivateAuthorizationSlot.MODEL_SIGN_IN_SETTINGS),
    File(context.applicationContext.noBackupFilesDir, "sign-in-settings.lock"),
)

// Worker-only record of the sign-in header's Translate checkbox (#1936), as
// this device last left it: the shared model's sign-in settings document,
// local and never synced. Off the first time, when nothing is stored. It holds
// no page text, recognized text or translations.
internal class SignInSettingsStore(store: PrivateSecretStore, private val lockFile: File? = null) {
    private companion object { val lock = Any() }
    // There is no earlier record to migrate.
    private val slot = ModelDocumentSlot(store, null, ::signInSettingsFromJson, ::signInSettingsToJson,
        { signInSettingsNew() })

    private fun <T> locked(action: () -> T): T = synchronized(lock) {
        val file = lockFile
        if (file == null) action() else processFileLocked(file, action)
    }

    /** Whether the checkbox is checked; off when nothing is stored. */
    fun translate(): Boolean = locked { (slot.read() ?: signInSettingsNew()).translate }

    /** Remembers the checkbox as the user left it, keeping what a later version stored beside it. */
    fun setTranslate(on: Boolean) = locked { slot.write(signInSettingsSetTranslate(slot.read() ?: signInSettingsNew(), on)) }
}
