package net.fstab.tachiai.feature.connections

import android.content.Context
import java.io.File
import java.io.RandomAccessFile
import java.util.UUID
import net.fstab.tachiai.core.FindStreamsField
import net.fstab.tachiai.model.ProviderDataStore
import net.fstab.tachiai.model.Service
import net.fstab.tachiai.model.StreamField
import net.fstab.tachiai.model.StreamList
import net.fstab.tachiai.model.StreamReplayLength
import net.fstab.tachiai.model.isResourceKind
import net.fstab.tachiai.model.migrateFromAndroidStreamList
import net.fstab.tachiai.model.serviceFromToken
import net.fstab.tachiai.model.streamListAdd
import net.fstab.tachiai.model.streamListFromJson
import net.fstab.tachiai.model.streamListMergeProviderData
import net.fstab.tachiai.model.streamListMove
import net.fstab.tachiai.model.streamListProblem
import net.fstab.tachiai.model.streamListRecordReplayLengths
import net.fstab.tachiai.model.streamListRefresh
import net.fstab.tachiai.model.streamListRemove
import net.fstab.tachiai.model.streamListReorderShown
import net.fstab.tachiai.model.streamListSetQuality
import net.fstab.tachiai.model.streamListToJson
import net.fstab.tachiai.platform.media.*
import net.fstab.tachiai.platform.storage.AndroidPrivateSecretStore
import net.fstab.tachiai.platform.storage.ModelDocumentSlot
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.platform.storage.configuredProviderInstanceBindingName
import net.fstab.tachiai.presentation.*
import net.fstab.tachiai.provider.catalog.*

internal fun configuredSourceStore(context: Context, instance: ProviderInstance) = ConfiguredSourceStore(
    AndroidPrivateSecretStore.modelStreamList(context, instance.id), instance.id,
    ProviderId(instance.service.name.lowercase(java.util.Locale.ROOT)),
    File(context.noBackupFilesDir, "${configuredProviderInstanceBindingName(instance.id)}.lock"),
    AndroidPrivateSecretStore.configuredProviderInstance(context, instance.id),
)

// A missing record is an empty list; built-ins are never seeded. The fallback
// parameter remains only for older fixtures until plumbing cleanup. An explicit
// mutation commits only this instance's catalog; routes, grants and legacy slots are untouched.
// The record is the shared model's stream list document (#991); Android's
// binary `configured-provider-instance-<id>` record is migrated to it once and
// deleted. The list's rules (limits, distinct IDs and resources, lengths) and
// its changes are the model's; a stream this version cannot show stays in the
// document and out of the returned list.
internal class ConfiguredSourceStore(
    store: PrivateSecretStore,
    private val instanceId: String,
    private val providerId: ProviderId,
    private val lockFile: File? = null,
    legacy: PrivateSecretStore? = null,
) {
    private val service: Service = checkNotNull(serviceFromToken(providerId.value))
    init {
        require(validProviderInstanceId(instanceId))
        require(isResourceKind(providerId.value))
    }
    private val slot = ModelDocumentSlot(store, legacy, { streamListFromJson(it, instanceId, service) }, ::streamListToJson,
        { migrateFromAndroidStreamList(it, instanceId, service) })
    companion object { private val lock = Any() }
    private fun <T> locked(action: () -> T): T = synchronized(lock) {
        val file = lockFile
        if (file == null) action() else RandomAccessFile(file, "rw").use { handle ->
            handle.channel.lock().use { action() }
        }
    }

    fun read(legacy: () -> List<ConfiguredSource> = { emptyList() }): List<ConfiguredSource> = locked { readUnlocked(legacy).shown() }

    // The stored list, or the fixtures' list, which is not written until a mutation.
    private fun readUnlocked(legacy: () -> List<ConfiguredSource>): StreamList = slot.read() ?: run {
        val fixtures = legacy().toList()
        check(fixtures.all { it.instanceId == instanceId && it.entry.resource.providerId == providerId })
        StreamList(instanceId, service, fixtures.map { it.model() }, 0u, emptyList()).also { list ->
            streamListProblem(list)?.let { error("Invalid fixture list") }
        }
    }

    private fun StreamList.shown(): List<ConfiguredSource> = streams.mapNotNull { it.android(instanceId, providerId) }

    fun add(entry: CatalogEntry, legacy: () -> List<ConfiguredSource>) = add(entry, null, legacy)
    fun add(entry: CatalogEntry, replayLengthSeconds: Long?, legacy: () -> List<ConfiguredSource>): List<ConfiguredSource> = mutate(legacy) { list ->
        require(entry.resource.providerId == providerId)
        streamListAdd(list, configuredStream(UUID.randomUUID().toString(), entry, NativeQualityPreferences(), replayLengthSeconds))
    }

    fun remove(id: String, legacy: () -> List<ConfiguredSource>): List<ConfiguredSource> = mutate(legacy) { list ->
        streamListRemove(list, id)
    }

    // A removed provider instance's whole list: the document and its legacy record.
    fun delete() = locked { slot.delete() }

    // Names every stream this version shows; the model keeps any it cannot show at the end.
    fun reorder(ids: List<String>, legacy: () -> List<ConfiguredSource>): List<ConfiguredSource> = mutate(legacy) { list ->
        streamListReorderShown(list, ids)
    }

    fun move(id: String, delta: Int, legacy: () -> List<ConfiguredSource>): List<ConfiguredSource> = mutate(legacy) { list ->
        check(delta in setOf(-1, 1))
        streamListMove(list, id, delta.toLong())
    }

    fun refresh(id: String, entry: CatalogEntry, legacy: () -> List<ConfiguredSource>) =
        refresh(id, entry, entry.unread, null, legacy)
    // Merged by the shared model's rule (#1990): the fields the refresh did
    // not read, and a known real replay length unless a newer one is given,
    // are kept.
    fun refresh(id: String, entry: CatalogEntry, unread: List<FindStreamsField>, replayLengthSeconds: Long?,
        legacy: () -> List<ConfiguredSource>): List<ConfiguredSource> = mutate(legacy) { list ->
        val existing = list.streams.single { it.id == id }
        streamListRefresh(list, existing.copy(resource = entry.resource.model(), title = entry.title,
            availability = entry.availability.model(),
            scheduledStartMs = entry.scheduledStartEpochMs, durationSeconds = entry.durationSeconds,
            replayLengthSeconds = replayLengthSeconds), unread.map { StreamField.valueOf(it.name) })
    }

    // Saves real replay lengths read for configured broadcasts lacking one,
    // by the shared model's rule (#991). Writes only when a length is new;
    // removed items are not recreated.
    fun recordReplayLengths(lengths: Map<CatalogResource, Long>, legacy: () -> List<ConfiguredSource>): List<ConfiguredSource> = locked {
        val list = readUnlocked(legacy)
        val updated = streamListRecordReplayLengths(list, lengths.filterKeys { it.providerId == providerId }
            .map { (resource, seconds) -> StreamReplayLength(resource.model(), seconds) })
        if (updated != null) slot.write(updated)
        (updated ?: list).shown()
    }

    // Saves the provider-data store's newer reads into the stored streams by
    // the shared model's rule (#1995). Writes, and returns the streams, only
    // when one changes; a list never stored stays unwritten.
    fun mergeProviderData(data: ProviderDataStore): List<ConfiguredSource>? = locked {
        val list = slot.read() ?: return@locked null
        val updated = streamListMergeProviderData(list, data) ?: return@locked null
        slot.write(updated)
        updated.shown()
    }

    // The shown streams with the store's newer reads, by the same rule, for
    // rows already on screen; null when none changes. Nothing is read or written.
    fun withProviderData(shown: List<ConfiguredSource>, data: ProviderDataStore): List<ConfiguredSource>? =
        streamListMergeProviderData(StreamList(instanceId, service, shown.map { it.model() }, 0u, emptyList()), data)?.shown()

    fun saveQuality(id: String, kind: NativeQualityKind, request: NativeQualityRequest,
        legacy: () -> List<ConfiguredSource> = { emptyList() }): List<ConfiguredSource> = mutate(legacy) { list ->
        val existing = checkNotNull(list.shown().singleOrNull { it.id == id })
        streamListSetQuality(list, id, existing.quality.with(kind, request).model())
    }

    private fun mutate(legacy: () -> List<ConfiguredSource>, update: (StreamList) -> StreamList): List<ConfiguredSource> = locked {
        val updated = update(readUnlocked(legacy))
        slot.write(updated)
        updated.shown()
    }
}
