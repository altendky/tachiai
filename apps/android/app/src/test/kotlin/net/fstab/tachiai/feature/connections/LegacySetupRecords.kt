package net.fstab.tachiai.feature.connections

import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import net.fstab.tachiai.platform.media.NativeQualityKind
import net.fstab.tachiai.platform.media.NativeQualityRequest
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.presentation.ConfiguredFeedAssignments
import net.fstab.tachiai.presentation.ConfiguredSource
import net.fstab.tachiai.presentation.ProviderInstance
import net.fstab.tachiai.presentation.ProviderTextTranslationSettings
import net.fstab.tachiai.presentation.PrototypeService
import net.fstab.tachiai.presentation.SourceRouteChoice
import net.fstab.tachiai.presentation.SourceRouteMode

// Android's binary setup records as its stores wrote them before the shared
// model's documents replaced them (#991). The encoders are the removed store
// code, kept here to build legacy records for the migration tests.

internal class LegacyMemory(var bytes: ByteArray? = null) : PrivateSecretStore {
    var deletes = 0
    override fun read() = bytes?.copyOf()
    override fun write(plaintext: ByteArray) = error("A legacy record is never written")
    override fun delete() { bytes = null; deletes++ }
}

internal fun legacyStreamList(instanceId: String, providerId: String, entries: List<ConfiguredSource>, version: Int = 2): ByteArray =
    ByteArrayOutputStream().also { output -> DataOutputStream(output).use { data ->
        data.writeInt(version); data.writeUTF(instanceId); data.writeUTF(providerId); data.writeInt(entries.size)
        fun request(value: NativeQualityRequest) {
            val track = value.track
            data.writeBoolean(track != null)
            if (track != null) {
                data.writeUTF(track.codec.name); data.writeInt(track.bitrateBps ?: -1)
                data.writeInt((if (track.kind == NativeQualityKind.VIDEO) track.width else track.channelCount) ?: -1)
                data.writeInt((if (track.kind == NativeQualityKind.VIDEO) track.height else track.sampleRateHz) ?: -1)
            }
        }
        entries.forEach { source ->
            val entry = source.entry; val resource = entry.resource
            data.writeUTF(source.id); data.writeUTF(resource.kind); data.writeUTF(resource.identity); data.writeUTF(resource.intent.name)
            data.writeUTF(entry.title); data.writeUTF(entry.availability.name)
            data.writeBoolean(entry.scheduledStartEpochMs != null); entry.scheduledStartEpochMs?.let(data::writeLong)
            if (version >= 2) for (length in listOf(entry.durationSeconds, source.replayLengthSeconds)) {
                data.writeBoolean(length != null); length?.let { data.writeInt(it.toInt()) }
            }
            request(source.quality.video); request(source.quality.audio)
        }
    } }.toByteArray()

internal fun legacyRegistry(entries: List<ProviderInstance>): ByteArray =
    ByteArrayOutputStream().also { output -> DataOutputStream(output).use { data ->
        data.writeInt(3); data.writeInt(entries.size)
        fun choice(value: SourceRouteChoice) {
            data.writeUTF(value.mode.name)
            if (value.mode == SourceRouteMode.SAVED_CONNECTION) {
                data.writeUTF(checkNotNull(value.connectionId)); data.writeUTF(checkNotNull(value.connectionName))
            }
        }
        entries.forEach {
            data.writeUTF(it.id); data.writeUTF(it.service.name); data.writeUTF(it.defaultName)
            data.writeBoolean(it.customName != null); it.customName?.let(data::writeUTF)
            data.writeInt(it.setup.routes.size); it.setup.routes.forEach(::choice)
            data.writeInt(it.setup.previousRoutes.size); it.setup.previousRoutes.forEach(::choice)
        }
    } }.toByteArray()

// `provider-setup`: one explicit route per service.
internal fun legacyProviderSetup(routes: Map<PrototypeService, SourceRouteChoice>): ByteArray =
    ByteArrayOutputStream().also { output -> DataOutputStream(output).use { data ->
        data.writeInt(1); data.writeInt(routes.size)
        PrototypeService.entries.filter { it in routes }.forEach { key ->
            val choice = checkNotNull(routes[key])
            data.writeUTF(key.name); data.writeUTF(choice.mode.name)
            if (choice.mode == SourceRouteMode.SAVED_CONNECTION) {
                data.writeUTF(checkNotNull(choice.connectionId)); data.writeUTF(checkNotNull(choice.connectionName))
            }
        }
    } }.toByteArray()

internal fun legacySelection(assignments: ConfiguredFeedAssignments): ByteArray =
    ByteArrayOutputStream().also { output -> DataOutputStream(output).use { data ->
        val episodes = assignments.aEpisode != null || assignments.bEpisode != null
        data.writeInt(0x5456534c); data.writeInt(if (episodes) 2 else 1)
        for ((choice, episode) in listOf(assignments.a to assignments.aEpisode, assignments.b to assignments.bEpisode)) {
            data.writeByte(if (choice == null) 0 else 1)
            if (choice != null) {
                data.write(choice.itemId.toByteArray(Charsets.US_ASCII))
                data.write(choice.instanceId.toByteArray(Charsets.US_ASCII))
                if (episodes) {
                    data.writeByte(if (episode == null) 0 else 1)
                    if (episode != null) data.writeUTF(episode.encode())
                }
            }
        }
    } }.toByteArray()

internal fun legacyTextSettings(settings: ProviderTextTranslationSettings): ByteArray =
    ByteArrayOutputStream().also { output -> DataOutputStream(output).use { data ->
        data.writeInt(3); data.writeInt(settings.sourceLanguages.size)
        settings.sourceLanguages.forEach { (id, language) -> data.writeUTF(id); data.writeUTF(language.tag) }
        data.writeInt(settings.frameTextInstances.size)
        settings.frameTextInstances.forEach(data::writeUTF)
        data.writeInt(settings.providerTextInstances.size)
        settings.providerTextInstances.forEach(data::writeUTF)
    } }.toByteArray()
