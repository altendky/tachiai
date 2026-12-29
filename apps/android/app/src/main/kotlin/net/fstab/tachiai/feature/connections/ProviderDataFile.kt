package net.fstab.tachiai.feature.connections

import android.content.Context
import java.io.File
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import net.fstab.tachiai.model.ProviderDataEntry
import net.fstab.tachiai.model.ProviderDataRead
import net.fstab.tachiai.model.ProviderDataStore
import net.fstab.tachiai.model.providerDataLoad
import net.fstab.tachiai.model.providerDataMerge
import net.fstab.tachiai.model.providerDataNew
import net.fstab.tachiai.model.providerDataPrune
import net.fstab.tachiai.model.providerDataToJson
import net.fstab.tachiai.model.serviceFromToken
import net.fstab.tachiai.platform.storage.AndroidPrivateSecretStore
import net.fstab.tachiai.platform.storage.PrivateAuthorizationSlot
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.platform.storage.processFileLocked
import net.fstab.tachiai.presentation.model
import net.fstab.tachiai.provider.catalog.CatalogEntry

// This process's provider-data file; every screen in the process shares its state.
internal fun providerDataFile(context: Context): ProviderDataFile = ProviderDataFile.shared(context.applicationContext)

// What Tachiai last read from providers, with when each field was read
// (#1995): the shared model's provider-data document in one encrypted,
// app-private record beside the app's other records. The model merges,
// prunes and encodes; this only loads, saves and publishes. Like replay
// positions it is a cache: an unreadable record loads as empty and the next
// save replaces it. Manage streams and the picker read providers from separate
// processes, so the file lock covers each whole read-modify-write. state is
// this process's latest load or merge, which screens observe.
internal class ProviderDataFile(private val store: PrivateSecretStore, private val lockFile: File? = null,
    private val clockMs: () -> Long = System::currentTimeMillis) {
    companion object {
        private val lock = Any()
        @Volatile private var shared: ProviderDataFile? = null
        fun shared(context: Context): ProviderDataFile = shared ?: synchronized(lock) {
            shared ?: ProviderDataFile(AndroidPrivateSecretStore(context, PrivateAuthorizationSlot.MODEL_PROVIDER_DATA),
                File(context.noBackupFilesDir, "provider-data.lock")).also { shared = it }
        }
    }
    private val mutableState = MutableStateFlow(providerDataNew())
    val state: StateFlow<ProviderDataStore> = mutableState

    private fun <T> locked(action: () -> T): T = synchronized(lock) {
        val file = lockFile
        if (file == null) action() else processFileLocked(file, action)
    }

    private fun readUnlocked(): ProviderDataStore =
        providerDataLoad(runCatching { store.read() }.getOrNull()?.toString(Charsets.UTF_8))

    // The stored records without those unread for 30 days, published. Nothing is written.
    fun load(): ProviderDataStore = locked {
        providerDataPrune(readUnlocked(), clockMs()).also { mutableState.value = it }
    }

    // Merges reads by the model's one rule (which also prunes), saves and
    // publishes the result, then hands it to saved while still holding the
    // lock, so stored streams take exactly this store's reads and never an
    // older one's. The model refuses a batch holding an invalid read, which
    // changes nothing.
    fun <T> merge(reads: List<ProviderDataRead>, saved: (ProviderDataStore) -> T): T = locked {
        val merged = providerDataMerge(readUnlocked(), reads, clockMs())
        store.write(providerDataToJson(merged).toByteArray(Charsets.UTF_8))
        mutableState.value = merged
        saved(merged)
    }
}

// A catalog entry as the model's provider-data entry; the model decides what
// a listing or a refresh read of it.
internal fun CatalogEntry.providerData(instanceId: String) = ProviderDataEntry(instanceId,
    checkNotNull(serviceFromToken(resource.providerId.value)), resource.model(), title, availability.model(),
    scheduledStartEpochMs, durationSeconds, broadcastTimes)
