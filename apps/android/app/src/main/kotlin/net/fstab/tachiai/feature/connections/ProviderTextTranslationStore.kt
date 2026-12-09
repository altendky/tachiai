package net.fstab.tachiai.feature.connections

import android.content.Context
import java.io.File
import net.fstab.tachiai.model.migrateFromAndroidTextSettings
import net.fstab.tachiai.model.textSettingsFromJson
import net.fstab.tachiai.model.textSettingsToJson
import net.fstab.tachiai.platform.storage.AndroidPrivateSecretStore
import net.fstab.tachiai.platform.storage.ModelDocumentSlot
import net.fstab.tachiai.platform.storage.PrivateAuthorizationSlot
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.platform.storage.processFileLocked
import net.fstab.tachiai.presentation.ProviderTextTranslationSettings
import net.fstab.tachiai.presentation.android

internal fun providerTextTranslationStore(context: Context) = ProviderTextTranslationStore(
    AndroidPrivateSecretStore(context.applicationContext, PrivateAuthorizationSlot.MODEL_TEXT_SETTINGS),
    File(context.applicationContext.noBackupFilesDir, "provider-text-translation.lock"),
    AndroidPrivateSecretStore(context.applicationContext, PrivateAuthorizationSlot.PROVIDER_TEXT_TRANSLATION),
)

// Worker-only record of explicit per-instance Source language choices, the
// instances whose Translate text in video default is on (#664) and the
// instances whose Translate provider text is on (#765). It holds no provider
// text, recognized text, translations, frames or account data. The record is
// the shared model's text settings document (#991); Android's binary
// `provider-text-translation` record is migrated to it once and deleted. That
// record's versions 1 and 2 held one global Translate provider text switch,
// which the migration drops, as Android's own read did (#765).
internal class ProviderTextTranslationStore(store: PrivateSecretStore, private val lockFile: File? = null,
    legacy: PrivateSecretStore? = null) {
    companion object { private val lock = Any() }
    private val slot = ModelDocumentSlot(store, legacy, ::textSettingsFromJson, ::textSettingsToJson,
        ::migrateFromAndroidTextSettings)
    private fun <T> locked(action: () -> T): T = synchronized(lock) {
        val file = lockFile
        if (file == null) action() else processFileLocked(file, action)
    }

    fun read(): ProviderTextTranslationSettings = locked { slot.read()?.android() ?: ProviderTextTranslationSettings() }

    fun update(transform: (ProviderTextTranslationSettings) -> ProviderTextTranslationSettings): ProviderTextTranslationSettings = locked {
        val stored = slot.read()
        val next = transform(stored?.android() ?: ProviderTextTranslationSettings())
        slot.write(next.model(stored))
        next
    }
}
