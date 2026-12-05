package net.fstab.tachiai.feature.connections

import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.io.RandomAccessFile
import java.nio.channels.OverlappingFileLockException
import java.util.UUID
import javax.crypto.AEADBadTagException
import javax.crypto.KeyGenerator
import net.fstab.tachiai.platform.media.*
import net.fstab.tachiai.platform.storage.*
import net.fstab.tachiai.presentation.*
import net.fstab.tachiai.provider.catalog.*
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ConfiguredSourceStoreTest {
    @get:Rule val temporary = TemporaryFolder()
    private class Memory : PrivateSecretStore {
        var bytes: ByteArray? = null
        var writes = 0
        var failWrite = false
        override fun read() = bytes?.copyOf()
        override fun write(plaintext: ByteArray) { check(!failWrite); bytes = plaintext.copyOf(); writes++ }
        override fun delete() { bytes = null }
    }
    private val instance = defaultProviderInstances().single { it.service == PrototypeService.TWITCH }
    private val secondInstance = ProviderInstance("12345678-1234-1234-1234-123456789abc", PrototypeService.TWITCH, "Twitch 2")
    private val provider = ProviderId("twitch")
    private val video = NativeQualityRequest(NativeQualityTrack(NativeQualityKind.VIDEO, NativeQualityCodec.AVC, 2_000_000, 1280, 720))
    private val audio = NativeQualityRequest(NativeQualityTrack(NativeQualityKind.AUDIO, NativeQualityCodec.AAC, 192_000,
        channelCount = 2, sampleRateHz = 48_000))
    private fun entry(identity: String = "newchannel", intent: CatalogIntent = CatalogIntent.CHANNEL) =
        CatalogEntry(CatalogResource(provider, "channel", identity, intent), "New channel", CatalogAvailability.OFFLINE)
    private fun store(memory: Memory, owner: ProviderInstance = instance) = ConfiguredSourceStore(memory, owner.id, provider)
    private fun legacy(owner: ProviderInstance = instance) =
        legacyConfiguredSources(owner, defaultSourceSetups(), emptyMap()).filterNot(::legacyTwitchLiveSource)

    // Removing a provider instance deletes its list: the document and any
    // binary record not yet migrated (#991). Other instances are untouched.
    @Test fun deleteRemovesTheListAndItsLegacyRecord() {
        val memory = Memory(); val other = Memory()
        store(memory).add(entry(), { emptyList() }); store(other, secondInstance).add(entry(), { emptyList() })
        val otherBytes = other.bytes!!.copyOf()
        val legacyRecord = LegacyMemory(legacyStreamList(instance.id, "twitch",
            listOf(ConfiguredSource(UUID.randomUUID().toString(), instance.id, entry("legacychannel")))))
        ConfiguredSourceStore(memory, instance.id, provider, legacy = legacyRecord).delete()
        assertNull(memory.bytes); assertNull(legacyRecord.bytes); assertArrayEquals(otherBytes, other.bytes)
        assertTrue(store(memory).read().isEmpty())
        // An instance whose list was never read: only its binary record exists.
        val unread = LegacyMemory(legacyStreamList(instance.id, "twitch",
            listOf(ConfiguredSource(UUID.randomUUID().toString(), instance.id, entry()))))
        ConfiguredSourceStore(Memory(), instance.id, provider, legacy = unread).delete()
        assertNull(unread.bytes)
    }

    @Test fun absentListIsEmptyWithoutSeedingBuiltInsOrTouchingLegacySlots() {
        val sourceMemory = Memory(); val sourceStore = SourceSetupStore(sourceMemory)
        sourceStore.save(PrototypeSource.TWITCH_REPLAY, SourceSetup("My replay"))
        val qualityMemory = Memory(); val qualityStore = StreamQualityStore(qualityMemory)
        qualityStore.save(PrototypeSource.TWITCH_REPLAY, NativeQualityKind.AUDIO, audio)
        val originalSources = sourceMemory.bytes!!.copyOf(); val originalQuality = qualityMemory.bytes!!.copyOf()
        val memory = Memory(); val configured = store(memory)
        assertTrue(configured.read().isEmpty()); assertNull(memory.bytes); assertEquals(0, memory.writes)
        val added = configured.add(entry(), { emptyList() })
        assertEquals(listOf(entry()), added.map { it.entry }); assertEquals(1, memory.writes)
        assertEquals(added, store(memory).read { error("Committed list must not read legacy slots") })
        assertArrayEquals(originalSources, sourceMemory.bytes); assertArrayEquals(originalQuality, qualityMemory.bytes)
    }

    // The migration from Android's binary record (#991) drops saved built-in
    // Twitch live entries, as Android's read of that record did.
    @Test fun savedBuiltInTwitchLiveEntriesAreDroppedByTheMigrationWhileOtherSavedItemsStay() {
        val saved = legacyConfiguredSources(instance, defaultSourceSetups(), emptyMap())
        val added = ConfiguredSource(UUID.randomUUID().toString(), instance.id, entry())
        val legacyRecord = LegacyMemory(legacyStreamList(instance.id, "twitch", saved + added)); val memory = Memory()
        val expected = (saved + added).filterNot(::legacyTwitchLiveSource)
        assertEquals(listOf(prototypeCatalogResource(PrototypeSource.TWITCH_REPLAY), entry().resource), expected.map { it.entry.resource })
        assertEquals(expected, ConfiguredSourceStore(memory, instance.id, provider, legacy = legacyRecord).read())
        assertEquals(1, memory.writes); assertNull(legacyRecord.bytes)
        assertEquals(expected, store(memory).read { error("Migrated list must not read legacy slots") })
        assertEquals(1, memory.writes)
        // Saved built-in ABEMA items are ordinary configured items and stay untouched.
        val abema = defaultProviderInstances().single { it.service == PrototypeService.ABEMA }
        val abemaSaved = legacyConfiguredSources(abema, defaultSourceSetups(), emptyMap())
        val abemaMemory = Memory()
        val abemaStore = ConfiguredSourceStore(abemaMemory, abema.id, ProviderId("abema"),
            legacy = LegacyMemory(legacyStreamList(abema.id, "abema", abemaSaved)))
        assertEquals(abemaSaved, abemaStore.read()); assertEquals(1, abemaMemory.writes)
    }

    @Test fun deduplicationOrderingRefreshAndEmptyListsSurviveRestart() {
        val memory = Memory(); val configured = store(memory)
        val first = configured.add(entry(), { emptyList() }).single()
        val duplicate = configured.add(entry().copy(title = "Renamed upstream"), { error("No legacy read") })
        assertEquals(listOf(first), duplicate)
        val second = configured.add(entry("nextchannel"), { emptyList() }).last()
        assertNotEquals(first.id, second.id)
        assertEquals(listOf(second, first), configured.reorder(listOf(second.id, first.id), { emptyList() }))
        val upcoming = first.entry.copy(availability = CatalogAvailability.UPCOMING, scheduledStartEpochMs = 1234)
        val refreshed = configured.refresh(first.id, upcoming, { emptyList() })
        assertEquals(upcoming, refreshed.last().entry)
        configured.remove(first.id, { emptyList() }); configured.remove(second.id, { emptyList() })
        assertTrue(store(memory).read { error("Explicit empty list must not resurrect defaults") }.isEmpty())
        configured.add(entry(), { error("Explicit empty list is committed") })
        assertEquals(1, store(memory).read { emptyList() }.size)
    }

    @Test fun qualityChangesArePerInstanceAndPreserveOtherItemsAndKinds() {
        val firstMemory = Memory(); val secondMemory = Memory()
        val first = store(firstMemory); val second = store(secondMemory, secondInstance)
        val firstItems = first.read { legacy() }; val secondItems = second.read { legacy(secondInstance) }
        val id = firstItems.first().id
        first.saveQuality(id, NativeQualityKind.VIDEO, video, { firstItems })
        val saved = first.saveQuality(id, NativeQualityKind.AUDIO, audio, { firstItems })
        assertEquals(NativeQualityPreferences(video, audio), saved.first().quality)
        assertEquals(firstItems.drop(1), saved.drop(1))
        val reset = first.saveQuality(id, NativeQualityKind.VIDEO, NativeQualityRequest.auto, { firstItems })
        assertEquals(NativeQualityPreferences(audio = audio), reset.first().quality)
        assertEquals(reset, store(firstMemory).read { error("No legacy read") })
        assertEquals(secondItems, second.read { legacy(secondInstance) }); assertEquals(0, secondMemory.writes)
        assertThrows(Exception::class.java) { second.saveQuality(id, NativeQualityKind.AUDIO, audio, { secondItems }) }
        assertNull(secondMemory.bytes)
    }

    @Test fun incrementalMoveUsesLatestLockedOrderAndPreservesAnotherWritersAddedItem() {
        val memory = Memory(); val first = store(memory); val second = store(memory)
        val initial = first.add(entry("first"), { emptyList() }).single()
        val next = first.add(entry("second"), { emptyList() }).last()
        val staleView = first.read { emptyList() }
        val added = second.add(entry("third"), { emptyList() }).last()
        second.reorder(listOf(added.id, initial.id, next.id), { emptyList() })
        val moved = first.move(next.id, -1, { emptyList() })
        assertEquals(listOf(initial.id, next.id), staleView.map { it.id })
        assertEquals(listOf(added.id, next.id, initial.id), moved.map { it.id })
        assertEquals(moved, second.read { emptyList() })
        val bytes = memory.bytes!!.copyOf(); val writes = memory.writes
        listOf<() -> Unit>(
            { first.move(added.id, -1, { emptyList() }) },
            { first.move(initial.id, 1, { emptyList() }) },
            { first.move(next.id, 2, { emptyList() }) },
            { first.move(UUID.randomUUID().toString(), -1, { emptyList() }) },
        ).forEach { action -> assertThrows(Exception::class.java) { action() } }
        assertArrayEquals(bytes, memory.bytes); assertEquals(writes, memory.writes)
    }

    @Test fun staleIdsChangedResourcesAndInvalidPermutationsNeverWrite() {
        val memory = Memory(); val configured = store(memory)
        val items = configured.add(entry(), { emptyList() }); val old = items.single()
        val committed = memory.bytes!!.copyOf(); val writes = memory.writes
        val stale = UUID.randomUUID().toString()
        listOf<() -> Unit>(
            { configured.remove(stale, { emptyList() }) },
            { configured.refresh(stale, entry(), { emptyList() }) },
            { configured.saveQuality(stale, NativeQualityKind.AUDIO, audio, { emptyList() }) },
            { configured.refresh(old.id, entry("different"), { emptyList() }) },
            { configured.refresh(old.id, entry(intent = CatalogIntent.COLLECTION), { emptyList() }) },
            { configured.reorder(listOf(old.id, old.id), { emptyList() }) },
            { configured.reorder(listOf(stale), { emptyList() }) },
            { configured.add(CatalogEntry(CatalogResource(ProviderId("abema"), "channel", "sumo", CatalogIntent.CHANNEL), "Sumo"), { emptyList() }) },
        ).forEach { action -> assertThrows(Exception::class.java) { action() } }
        assertArrayEquals(committed, memory.bytes); assertEquals(writes, memory.writes)
    }

    private fun record(version: Int = 1, owner: String = instance.id, providerName: String = "twitch", count: Int = 0) =
        ByteArrayOutputStream().also { output -> DataOutputStream(output).use { data ->
            data.writeInt(version); data.writeUTF(owner); data.writeUTF(providerName); data.writeInt(count)
        } }.toByteArray()

    @Test fun malformedAndOversizedRecordsNeverFallBackOrGetOverwritten() {
        val item = ConfiguredSource(UUID.randomUUID().toString(), instance.id, entry())
        val valid = legacyStreamList(instance.id, "twitch", listOf(item))
        val badQualityMarker = valid.copyOf().apply { this[lastIndex] = 2 }
        val textFields = listOf(item.id, item.entry.resource.kind, item.entry.resource.identity,
            item.entry.resource.intent.name, item.entry.title, item.entry.availability.name)
        val startMarkerIndex = record(count = 1).size + textFields.sumOf { 2 + it.length }
        val badStartMarker = valid.copyOf().apply { this[startMarkerIndex] = 2 }
        // Version 2 (#713): the listed and real length markers follow the start marker.
        val badDurationMarker = valid.copyOf().apply { this[startMarkerIndex + 1] = 2 }
        val badReplayMarker = valid.copyOf().apply { this[startMarkerIndex + 2] = 2 }
        fun withLength(value: Int) = valid.copyOfRange(0, startMarkerIndex + 1) + byteArrayOf(1) +
            java.nio.ByteBuffer.allocate(4).putInt(value).array() + valid.copyOfRange(startMarkerIndex + 2, valid.size)
        fun migrating(bytes: ByteArray) = ConfiguredSourceStore(Memory(), instance.id, provider, legacy = LegacyMemory(bytes))
        assertEquals(3_600L, migrating(withLength(3_600)).read().single().entry.durationSeconds)
        // A legacy record that cannot be migrated stays untouched and is never replaced.
        val invalid = listOf(byteArrayOf(1), record(version = 0), record(version = 3),
            record(owner = secondInstance.id),
            record(providerName = "abema"), record(count = -1), record(count = 33), record(count = 1),
            valid + byteArrayOf(0), valid.dropLast(1).toByteArray(), badQualityMarker, badStartMarker,
            badDurationMarker, badReplayMarker, withLength(0), withLength(-1), withLength(MAX_CATALOG_DURATION_SECONDS.toInt() + 1),
            ByteArray(PRIVATE_SECRET_LIMIT + 1))
        invalid.forEach { bytes ->
            val legacy = LegacyMemory(bytes.copyOf()); val current = Memory()
            val configured = ConfiguredSourceStore(current, instance.id, provider, legacy = legacy)
            assertThrows(Exception::class.java) { configured.read { error("Must not fall back") } }
            assertThrows(Exception::class.java) { configured.add(entry("another"), { error("Must not fall back") }) }
            assertArrayEquals(bytes, legacy.bytes); assertEquals(0, legacy.deletes)
            assertNull(current.bytes); assertEquals(0, current.writes)
        }
        // A stored document that does not parse is never replaced either.
        val stored = Memory(); store(stored).add(entry(), { emptyList() })
        val document = stored.bytes!!
        listOf(byteArrayOf(1), document + byteArrayOf(' '.code.toByte(), '{'.code.toByte()), document.dropLast(1).toByteArray(),
            String(document).replace(instance.id, secondInstance.id).toByteArray(),
            String(document).replace("\"twitch\"", "\"abema\"").toByteArray()).forEach { bytes ->
            val broken = Memory().apply { this.bytes = bytes.copyOf() }; val configured = store(broken)
            assertThrows(Exception::class.java) { configured.read { error("Must not fall back") } }
            assertThrows(Exception::class.java) { configured.add(entry("another"), { error("Must not fall back") }) }
            assertArrayEquals(bytes, broken.bytes); assertEquals(0, broken.writes)
        }
    }

    // Any failure before the legacy record's deletion removes the new document
    // and keeps the legacy record (core-data-model.md "Procedure").
    @Test fun failedOrUnverifiedMigrationWritesKeepTheLegacyRecord() {
        val item = ConfiguredSource(UUID.randomUUID().toString(), instance.id, entry())
        val original = legacyStreamList(instance.id, "twitch", listOf(item))
        val legacy = LegacyMemory(original.copyOf()); val memory = Memory().apply { failWrite = true }
        val configured = ConfiguredSourceStore(memory, instance.id, provider, legacy = legacy)
        assertThrows(Exception::class.java) { configured.read() }
        assertArrayEquals(original, legacy.bytes); assertNull(memory.bytes)
        // A document that does not read back as written is removed again.
        var deletes = 0
        val garbled = object : PrivateSecretStore {
            var bytes: ByteArray? = null
            override fun read() = bytes?.let { it.copyOf(it.size - 1) }
            override fun write(plaintext: ByteArray) { bytes = plaintext.copyOf() }
            override fun delete() { bytes = null; deletes++ }
        }
        assertThrows(Exception::class.java) { ConfiguredSourceStore(garbled, instance.id, provider, legacy = legacy).read() }
        assertArrayEquals(original, legacy.bytes); assertNull(garbled.bytes); assertEquals(1, deletes)
        memory.failWrite = false
        assertEquals(listOf(item), configured.read()); assertNull(legacy.bytes); assertEquals(1, legacy.deletes)
    }

    @Test fun invalidLegacyOwnershipDuplicatesAndSizeLimitsNeverCommit() {
        val memory = Memory(); val configured = store(memory)
        val first = legacy().first()
        val wrongProvider = first.copy(entry = CatalogEntry(CatalogResource(ProviderId("abema"), "channel", "sumo", CatalogIntent.CHANNEL), "Sumo"))
        listOf(listOf(first.copy(instanceId = secondInstance.id)), listOf(wrongProvider), listOf(first, first),
            listOf(first, first.copy(id = UUID.randomUUID().toString()))).forEach { entries ->
            assertThrows(Exception::class.java) { configured.read { entries } }
        }
        fun large(index: Int) = ConfiguredSource(UUID.randomUUID().toString(), instance.id,
            entry("channel$index" + "x".repeat(230)).copy(title = "x".repeat(160)))
        val tooMany = (0..MAX_CONFIGURED_SOURCES).map(::large)
        assertThrows(Exception::class.java) { configured.read { tooMany } }
        val tooLarge = tooMany.take(MAX_CONFIGURED_SOURCES)
        assertThrows(Exception::class.java) { configured.add(entry(), { tooLarge }) }
        assertNull(memory.bytes); assertEquals(0, memory.writes)
    }

    @Test fun countLimitRejectsAdditionalItemAndPreservesTheFullCommittedList() {
        val memory = Memory(); val configured = store(memory)
        repeat(MAX_CONFIGURED_SOURCES) { configured.add(entry("channel$it"), { emptyList() }) }
        val committed = memory.bytes!!.copyOf()
        val before = configured.read { emptyList() }
        assertEquals(MAX_CONFIGURED_SOURCES, before.size)
        assertThrows(Exception::class.java) { configured.add(entry("overflow"), { emptyList() }) }
        assertArrayEquals(committed, memory.bytes)
        assertEquals(before, store(memory).read { emptyList() })
    }

    @Test fun failedWritesKeepCommittedListAndDoNotInventMigration() {
        val memory = Memory(); val configured = store(memory)
        configured.add(entry(), { emptyList() }); val original = memory.bytes!!.copyOf()
        memory.failWrite = true
        assertThrows(Exception::class.java) { configured.add(entry("second"), { emptyList() }) }
        assertArrayEquals(original, memory.bytes)
        val absent = Memory().apply { failWrite = true }
        assertThrows(Exception::class.java) { store(absent).add(entry(), { legacy() }) }
        assertNull(absent.bytes); assertEquals(legacy(), store(absent).read { legacy() })
    }

    @Test fun completeReadModifyWriteHoldsFileLockAndReadsLatestOtherWriter() {
        val file = temporary.newFile("configured.lock"); val memory = Memory()
        val guarded = object : PrivateSecretStore {
            fun locked() = RandomAccessFile(file, "rw").use { handle ->
                assertThrows(OverlappingFileLockException::class.java) { handle.channel.tryLock() }
            }
            override fun read(): ByteArray? { locked(); return memory.read() }
            override fun write(plaintext: ByteArray) { locked(); memory.write(plaintext) }
        }
        val first = ConfiguredSourceStore(guarded, instance.id, provider, file)
        val second = ConfiguredSourceStore(guarded, instance.id, provider, file)
        val one = first.add(entry(), { emptyList() }).single()
        second.add(entry("next"), { emptyList() })
        val latest = first.saveQuality(one.id, NativeQualityKind.VIDEO, video, { emptyList() })
        assertEquals(2, latest.size); assertEquals(latest, second.read { error("No legacy read") })
        assertThrows(Exception::class.java) { first.remove(UUID.randomUUID().toString(), { emptyList() }) }
        RandomAccessFile(file, "rw").use { handle -> handle.channel.tryLock().use { lock -> assertNotNull(lock) } }
    }

    // Replay lengths (#713) on an ABEMA instance's list.
    private val abema = defaultProviderInstances().single { it.service == PrototypeService.ABEMA }
    private fun abemaStore(memory: Memory) = ConfiguredSourceStore(memory, abema.id, ProviderId("abema"))
    private fun slot(id: String, listed: Long? = 17_100) = CatalogEntry(CatalogResource(ProviderId("abema"), "slot", "sumo/$id",
        CatalogIntent.BROADCAST), "Broadcast $id", CatalogAvailability.AVAILABLE, durationSeconds = listed)
    private val abemaVideo = CatalogEntry(CatalogResource(ProviderId("abema"), "episode", "394-72_s10_p1", CatalogIntent.VIDEO),
        "Digest", CatalogAvailability.AVAILABLE, durationSeconds = 1_800)

    @Test fun addedLengthsSurviveRestartAndRefreshKeepsAKnownRealLength() {
        val memory = Memory(); val configured = abemaStore(memory)
        val day15 = configured.add(slot("day15"), 12_240, { emptyList() }).single()
        configured.add(abemaVideo, { emptyList() })
        val reopened = abemaStore(memory).read { error("No legacy read") }
        assertEquals(listOf(17_100L, 1_800L), reopened.map { it.entry.durationSeconds })
        assertEquals(listOf(12_240L, null), reopened.map { it.replayLengthSeconds })
        // The real length replaces the listed slot span where it is shown.
        assertEquals(listOf(12_240L, 1_800L), reopened.map { it.shownEntry.durationSeconds })
        assertEquals(slot("day15"), reopened.first().entry)
        // Refresh metadata replaces the listing's metadata and keeps the real length unless given a newer one.
        val renamed = slot("day15").copy(title = "Renamed broadcast")
        assertEquals(12_240L, configured.refresh(day15.id, renamed, { emptyList() }).first().replayLengthSeconds)
        assertEquals(renamed, abemaStore(memory).read().first().entry)
        assertEquals(12_300L, configured.refresh(day15.id, renamed, 12_300, { emptyList() }).first().replayLengthSeconds)
        assertEquals(12_300L, abemaStore(memory).read().first().shownEntry.durationSeconds)
        // Only a broadcast holds a real length, within the display bounds.
        listOf<() -> Unit>(
            { ConfiguredSource(day15.id, abema.id, abemaVideo, replayLengthSeconds = 60) },
            { ConfiguredSource(day15.id, abema.id, slot("day15"), replayLengthSeconds = 0) },
            { ConfiguredSource(day15.id, abema.id, slot("day15"), replayLengthSeconds = MAX_CATALOG_DURATION_SECONDS + 1) },
        ).forEach { assertThrows(IllegalArgumentException::class.java) { it() } }
    }

    @Test fun recordedReplayLengthsFillOnlyMissingBroadcastLengthsAndWriteOnlyWhenNew() {
        val memory = Memory(); val configured = abemaStore(memory)
        configured.add(slot("day14"), { emptyList() })
        configured.add(slot("day15"), 12_240, { emptyList() })
        configured.add(abemaVideo, { emptyList() })
        val writes = memory.writes
        val removed = slot("day13").resource
        val updated = configured.recordReplayLengths(mapOf(slot("day14").resource to 8_853L, slot("day15").resource to 99L,
            abemaVideo.resource to 100L, removed to 5L), { error("No legacy read") })
        assertEquals(listOf(8_853L, 12_240L, null), updated.map { it.replayLengthSeconds })
        assertEquals(writes + 1, memory.writes)
        assertEquals(updated, abemaStore(memory).read())
        // A removed item is not recreated, and nothing new writes nothing.
        assertEquals(3, updated.size)
        assertEquals(updated, configured.recordReplayLengths(mapOf(slot("day14").resource to 8_900L, removed to 5L), { emptyList() }))
        assertEquals(writes + 1, memory.writes)
        assertEquals(updated, configured.recordReplayLengths(mapOf(slot("day15").resource to 0L), { emptyList() }))
        assertEquals(writes + 1, memory.writes)
    }

    // A record as builds before #713 wrote it: version 1, without lengths.
    private fun versionOneRecord(items: List<ConfiguredSource>) = ByteArrayOutputStream().also { output ->
        DataOutputStream(output).use { data ->
            data.writeInt(1); data.writeUTF(abema.id); data.writeUTF("abema"); data.writeInt(items.size)
            items.forEach { source ->
                val entry = source.entry; val resource = entry.resource
                data.writeUTF(source.id); data.writeUTF(resource.kind); data.writeUTF(resource.identity); data.writeUTF(resource.intent.name)
                data.writeUTF(entry.title); data.writeUTF(entry.availability.name)
                data.writeBoolean(entry.scheduledStartEpochMs != null); entry.scheduledStartEpochMs?.let(data::writeLong)
                val track = source.quality.video.track
                data.writeBoolean(track != null)
                if (track != null) { data.writeUTF(track.codec.name); data.writeInt(track.bitrateBps ?: -1)
                    data.writeInt(track.width ?: -1); data.writeInt(track.height ?: -1) }
                data.writeBoolean(false)
            }
        }
    }.toByteArray()

    @Test fun versionOneRecordsMigrateToTheModelDocument() {
        val day15 = ConfiguredSource(UUID.randomUUID().toString(), abema.id,
            slot("day15", listed = null).copy(scheduledStartEpochMs = 1_763_773_200_000L), NativeQualityPreferences(video = video))
        val digest = ConfiguredSource(UUID.randomUUID().toString(), abema.id, abemaVideo.copy(durationSeconds = null))
        val original = versionOneRecord(listOf(day15, digest))
        val legacy = LegacyMemory(original.copyOf()); val memory = Memory()
        val configured = ConfiguredSourceStore(memory, abema.id, ProviderId("abema"), legacy = legacy)
        // The first read migrates the record to the model's document and deletes it.
        assertEquals(listOf(day15, digest), configured.read { error("No legacy read") })
        assertNull(legacy.bytes); assertEquals(1, legacy.deletes); assertEquals(1, memory.writes)
        assertTrue(String(memory.bytes!!).startsWith("{\"format\":\"tachiai-stream-list\""))
        assertEquals(listOf(day15, digest), abemaStore(memory).read { error("No legacy read") })
        // A real length read later is saved with the item.
        val updated = configured.recordReplayLengths(mapOf(day15.entry.resource to 12_240L), { error("No legacy read") })
        assertEquals(listOf(day15.copy(replayLengthSeconds = 12_240), digest), updated)
        assertEquals(updated, abemaStore(memory).read { error("No legacy read") })
        // Other mutations keep every older field.
        val reordered = configured.reorder(listOf(digest.id, day15.id), { error("No legacy read") })
        assertEquals(listOf(digest, day15.copy(replayLengthSeconds = 12_240)), reordered)
        assertEquals(reordered, abemaStore(memory).read())
    }

    @Test fun catalogBindingsAcceptReservedInstancesAndRejectNoncanonicalIdsWithoutChangingLegacyBindings() {
        assertEquals("configured-provider-instance-${instance.id}", configuredProviderInstanceBindingName(instance.id))
        assertEquals("model-stream-list-${instance.id}", modelStreamListBindingName(instance.id))
        listOf("../slot", secondInstance.id.uppercase(), "${instance.id} ").forEach { id ->
            assertThrows(Exception::class.java) { configuredProviderInstanceBindingName(id) }
            assertThrows(Exception::class.java) { modelStreamListBindingName(id) }
        }
        val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        fun binding(id: String) = "net.fstab.tachiai:${configuredProviderInstanceBindingName(id)}:v1".toByteArray()
        val ciphertext = encryptPrivateSecret(key, binding(instance.id), byteArrayOf(1))
        assertThrows(AEADBadTagException::class.java) { decryptPrivateSecret(key, binding(secondInstance.id), ciphertext) }
        assertEquals("source-setup", PrivateAuthorizationSlot.SOURCE_SETUP.bindingName)
        assertEquals("stream-quality", PrivateAuthorizationSlot.STREAM_QUALITY.bindingName)
    }
}
