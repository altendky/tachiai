package net.fstab.tachiai.feature.connections

import java.io.RandomAccessFile
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.nio.channels.OverlappingFileLockException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import net.fstab.tachiai.platform.storage.MODEL_DOCUMENT_LIMIT
import net.fstab.tachiai.platform.storage.PRIVATE_SECRET_LIMIT
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.presentation.*
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ProviderInstanceStoreTest {
    @get:Rule val temporary = TemporaryFolder()
    private class Memory : PrivateSecretStore {
        var bytes: ByteArray? = null
        var writes = 0
        var failWrite = false
        override fun read() = bytes?.copyOf()
        override fun write(plaintext: ByteArray) { check(!failWrite); bytes = plaintext.copyOf(); writes++ }
        override fun delete() { bytes = null }
    }
    // A store over Android's binary `provider-instances` record, which it
    // migrates to the shared model's registry document on first read (#991).
    private fun migrating(memory: Memory, legacy: LegacyMemory) = ProviderInstanceStore(memory, legacyRecord = legacy)
    private fun document(memory: Memory) = String(checkNotNull(memory.bytes), Charsets.UTF_8)
    private val japan = SourceRouteChoice(SourceRouteMode.SAVED_CONNECTION,
        "12345678-1234-1234-1234-123456789abc", "Japan")
    private fun defaults() = LegacySetups.ABSENT

    @Test fun mutationWakeupsRunAfterStorageAndLocksAndCannotChangeTheSaveResult() {
        val memory = Memory(); val file = temporary.newFile("mutation.lock")
        val worker = Executors.newSingleThreadExecutor()
        var calls = 0; var observedCommitted = false
        val store = ProviderInstanceStore(memory, file, mutated = {
            calls++
            observedCommitted = worker.submit<Boolean> {
                ProviderInstanceStore(memory, file).readSnapshot(::defaults).committed
            }.get(5, TimeUnit.SECONDS)
            throw IllegalStateException("Fixture notification refused")
        })
        try {
            store.save(defaultProviderInstanceId(PrototypeService.ABEMA), null, SourceRouteChoice.system, ::defaults)
            assertEquals(1, calls); assertTrue(observedCommitted)
            store.read(::defaults); assertEquals(1, calls)
            memory.failWrite = true
            assertThrows(Exception::class.java) {
                store.save(defaultProviderInstanceId(PrototypeService.ABEMA), "Other", SourceRouteChoice.system, ::defaults)
            }
            assertEquals(1, calls)
        } finally { worker.shutdownNow() }
    }

    @Test fun typedSnapshotProvenanceComesFromTheSameReadAndNeverFallsBackOnCorruption() {
        val committed = Memory()
        ProviderInstanceStore(committed).save(defaultProviderInstanceId(PrototypeService.TWITCH), null,
            SourceRouteChoice.system, ::defaults)
        val memory = Memory()
        var reads = 0
        var legacyReads = 0
        val storage = object : PrivateSecretStore {
            override fun read(): ByteArray? { reads++; return memory.read() }
            override fun write(plaintext: ByteArray) = memory.write(plaintext)
        }
        val store = ProviderInstanceStore(storage)
        val derived = store.readSnapshot {
            legacyReads++
            // A committed file appearing after the read cannot change the
            // provenance of that already captured null result.
            memory.bytes = committed.bytes!!.copyOf()
            defaults()
        }
        assertFalse(derived.committed); assertEquals(1, reads); assertEquals(1, legacyReads)
        val saved = store.readSnapshot { error("Committed snapshot must not consult legacy") }
        assertTrue(saved.committed); assertEquals(2, reads)
        assertEquals(derived.instances, saved.instances)
        for (bytes in listOf(byteArrayOf(1, 2, 3), ByteArray(PRIVATE_SECRET_LIMIT + 1))) {
            memory.bytes = bytes
            val before = reads
            assertThrows(Exception::class.java) { store.readSnapshot { legacyReads++; defaults() } }
            assertEquals(before + 1, reads); assertEquals(1, legacyReads)
            assertArrayEquals(bytes, memory.bytes)
        }
        val failure = IllegalStateException("Synthetic authenticated-read refusal")
        val unreadable = ProviderInstanceStore(object : PrivateSecretStore {
            override fun read(): ByteArray? = throw failure
            override fun write(plaintext: ByteArray) = error("No writes")
        })
        assertSame(failure, assertThrows(IllegalStateException::class.java) {
            unreadable.readSnapshot { error("Read failure is not absence") }
        })
    }

    @Test fun typedSnapshotHoldsTheExistingFileLockAndFreezesEveryReturnedCollection() {
        val file = temporary.newFile("snapshot.lock")
        val memory = Memory()
        var reads = 0
        fun held() = RandomAccessFile(file, "rw").use { handle ->
            assertThrows(OverlappingFileLockException::class.java) { handle.channel.tryLock() }
        }
        val store = ProviderInstanceStore(object : PrivateSecretStore {
            override fun read(): ByteArray? { held(); reads++; return memory.read() }
            override fun write(plaintext: ByteArray) { held(); memory.write(plaintext) }
        }, file)
        val sources = SourceSetupStore(Memory()).apply { save(PrototypeSource.TWITCH_REPLAY, SourceSetup("Replay", japan)) }
        val legacy = store.readSnapshot {
            held()
            LegacySetups(null, sources.record())
        }
        assertFalse(legacy.committed); assertEquals(1, reads)
        assertEquals(listOf(SourceRouteChoice.system, japan),
            legacy.instances.single { it.service == PrototypeService.TWITCH }.setup.previousRoutes)
        assertThrows(UnsupportedOperationException::class.java) { (legacy.instances as MutableList<*>).clear() }
        assertThrows(UnsupportedOperationException::class.java) {
            (legacy.instances.single { it.service == PrototypeService.TWITCH }.setup.previousRoutes as MutableList<*>).clear()
        }
        store.saveRoutes(defaultProviderInstanceId(PrototypeService.TWITCH), null,
            listOf(SourceRouteChoice.system, japan), ::defaults)
        val before = reads
        val saved = store.readSnapshot { error("No legacy read") }
        assertTrue(saved.committed); assertEquals(before + 1, reads)
        assertThrows(UnsupportedOperationException::class.java) {
            (saved.instances.single { it.service == PrototypeService.TWITCH }.setup.fallbackRoutes as MutableList<*>).clear()
        }
        RandomAccessFile(file, "rw").use { it.channel.tryLock().use { lock -> assertNotNull(lock) } }
        assertEquals("ProviderInstanceRegistrySnapshot(redacted)", saved.toString())
    }

    @Test fun migrationIsReadOnlyAndFirstExplicitWritePreservesPendingChoicesAndLegacyBytes() {
        val sourcesMemory = Memory(); val sources = SourceSetupStore(sourcesMemory)
        sources.save(PrototypeSource.ABEMA_REPLAY, SourceSetup("My sumo", japan))
        val providersMemory = Memory().apply { bytes = legacyProviderSetup(mapOf(PrototypeService.TWITCH to japan)) }
        val providers = ProviderSetupStore(providersMemory)
        val originalSources = sourcesMemory.bytes!!.copyOf()
        val originalProviders = providersMemory.bytes!!.copyOf()
        val memory = Memory(); val store = ProviderInstanceStore(memory)
        fun legacy() = LegacySetups(providers.record(), sources.record())
        val initial = store.read(::legacy)
        assertEquals(0, memory.writes)
        assertNull(initial.first { it.service == PrototypeService.ABEMA }.setup.route)
        assertEquals(japan, initial.first { it.service == PrototypeService.TWITCH }.setup.route)
        val created = store.create(PrototypeService.TWITCH, ::legacy)
        assertEquals(initial, created.take(initial.size))
        assertEquals("Twitch 2", created.last().name)
        assertEquals(SourceRouteChoice.system, created.last().setup.route)
        val restored = ProviderInstanceStore(memory).read { error("Explicit registry must not read legacy settings") }
        assertEquals(created, restored)
        assertArrayEquals(originalSources, sourcesMemory.bytes)
        assertArrayEquals(originalProviders, providersMemory.bytes)
        val default = created.first { it.service == PrototypeService.ABEMA }
        val saved = store.save(default.id, "Japan ABEMA", japan, ::legacy)
        assertEquals(default.setup.previousRoutes, saved.first().setup.previousRoutes)
        assertEquals(created.drop(1), saved.drop(1))
    }

    @Test fun failedWritesCorruptionAndStaleIdsNeverReplaceTheCommittedRegistry() {
        val memory = Memory(); val store = ProviderInstanceStore(memory)
        val created = store.create(PrototypeService.TWITCH, ::defaults)
        val committed = memory.bytes!!.copyOf()
        memory.failWrite = true
        assertThrows(Exception::class.java) { store.save(created.last().id, "Other", japan, ::defaults) }
        assertArrayEquals(committed, memory.bytes)
        memory.failWrite = false
        assertThrows(Exception::class.java) { store.save("12345678-1234-1234-1234-123456789abc", null, japan, ::defaults) }
        assertArrayEquals(committed, memory.bytes)
        memory.bytes = byteArrayOf(1, 2, 3)
        assertThrows(Exception::class.java) { store.read(::defaults) }
        assertThrows(Exception::class.java) { store.create(PrototypeService.ABEMA, ::defaults) }
        assertArrayEquals(byteArrayOf(1, 2, 3), memory.bytes)
    }

    @Test fun namesAreStableUniqueBoundedAndResetOnlyToTheInstancesOwnDefault() {
        val memory = Memory(); val store = ProviderInstanceStore(memory)
        val second = store.create(PrototypeService.TWITCH, ::defaults).last()
        val named = store.save(second.id, "My account", japan, ::defaults).last()
        assertEquals(second.id, named.id); assertEquals("Twitch 2", named.defaultName)
        assertThrows(Exception::class.java) { store.save(second.id, "twitch", japan, ::defaults) }
        assertThrows(Exception::class.java) { store.save(second.id, "x".repeat(65), japan, ::defaults) }
        assertThrows(Exception::class.java) { store.save(second.id, "Bad\u200bname", japan, ::defaults) }
        store.save(defaultProviderInstanceId(PrototypeService.TWITCH), "Account İ", SourceRouteChoice.system, ::defaults)
        assertThrows(Exception::class.java) { store.save(second.id, "Account i\u0307", japan, ::defaults) }
        assertTrue(sameProviderInstanceName("Account İ", "Account i\u0307"))
        assertFalse(sameProviderInstanceName("Account İ", "Account I"))
        val reset = store.save(second.id, null, japan, ::defaults).last()
        assertEquals("Twitch 2", reset.name); assertEquals(japan, reset.setup.route)
        while (store.read(::defaults).size < MAX_PROVIDER_INSTANCES) store.create(PrototypeService.ABEMA, ::defaults)
        val bytes = memory.bytes!!.copyOf()
        assertThrows(Exception::class.java) { store.create(PrototypeService.TWITCH, ::defaults) }
        assertArrayEquals(bytes, memory.bytes)
    }

    @Test fun storesReadLatestRegistryAndHoldFileLockAcrossCompleteMutation() {
        val file = temporary.newFile("instances.lock")
        val memory = Memory()
        val guarded = object : PrivateSecretStore {
            fun locked() = RandomAccessFile(file, "rw").use { handle ->
                assertThrows(OverlappingFileLockException::class.java) { handle.channel.tryLock() }
            }
            override fun read(): ByteArray? { locked(); return memory.read() }
            override fun write(plaintext: ByteArray) { locked(); memory.write(plaintext) }
        }
        val first = ProviderInstanceStore(guarded, file)
        val second = ProviderInstanceStore(guarded, file)
        val twitch = first.create(PrototypeService.TWITCH, ::defaults).last()
        val abema = second.create(PrototypeService.ABEMA, ::defaults).last()
        first.save(twitch.id, "Account one", japan, ::defaults)
        val latest = second.save(abema.id, "Japan ABEMA", japan, ::defaults)
        assertEquals("Account one", latest.single { it.id == twitch.id }.name)
        assertEquals("Japan ABEMA", latest.single { it.id == abema.id }.name)
        RandomAccessFile(file, "rw").use { it.channel.tryLock().use { lock -> assertNotNull(lock) } }
    }

    @Test fun originalAndLastProvidersCanBeRemovedWithoutLegacyResurrectionOrIdentityReuse() {
        val memory = Memory(); val store = ProviderInstanceStore(memory)
        val initial = store.read(::defaults)
        val remaining = store.remove(initial.first().id, ::defaults)
        assertEquals(initial.drop(1), remaining)
        var current = remaining
        remaining.forEach { current = store.remove(it.id, ::defaults) }
        assertTrue(current.isEmpty())
        assertTrue(ProviderInstanceStore(memory).read { error("Empty registry must not remigrate") }.isEmpty())
        val empty = memory.bytes!!.copyOf()
        assertThrows(Exception::class.java) { store.save(initial.first().id, null, japan, ::defaults) }
        assertArrayEquals(empty, memory.bytes)
        val replacement = store.create(PrototypeService.ABEMA) { error("Do not remigrate") }.single()
        assertEquals("ABEMA", replacement.name)
        assertTrue(initial.none { it.id == replacement.id })
        assertEquals(SourceRouteChoice.system, replacement.setup.route)
    }

    @Test fun reorderPreservesLatestInstanceDataAndRejectsStaleOrInvalidMembership() {
        val memory = Memory(); val first = ProviderInstanceStore(memory); val second = ProviderInstanceStore(memory)
        val initial = first.create(PrototypeService.TWITCH, ::defaults)
        val ids = initial.map { it.id }.reversed()
        second.save(initial.last().id, "My Twitch", japan, ::defaults)
        val reordered = first.reorder(ids, ::defaults)
        assertEquals(ids, reordered.map { it.id })
        assertEquals("My Twitch", reordered.first().name)
        assertEquals(japan, reordered.first().setup.route)
        assertEquals(reordered, ProviderInstanceStore(memory).read(::defaults))
        val committed = memory.bytes!!.copyOf()
        for (invalid in listOf(ids.drop(1), ids + ids.first(), listOf(ids.first(), ids.first(), ids.last()),
            ids.drop(1) + "00000000-0000-0000-0000-000000009999")) {
            assertThrows(Exception::class.java) { first.reorder(invalid, ::defaults) }
            assertArrayEquals(committed, memory.bytes)
        }
        second.remove(ids.first(), ::defaults)
        val afterRemoval = memory.bytes!!.copyOf()
        assertThrows(Exception::class.java) { first.reorder(ids, ::defaults) }
        assertThrows(Exception::class.java) { first.remove(ids.first(), ::defaults) }
        assertArrayEquals(afterRemoval, memory.bytes)
    }

    @Test fun failedRemovalAndReorderKeepCommittedRegistryAndLegacyFormatsStillRequireDefaults() {
        val memory = Memory(); val store = ProviderInstanceStore(memory)
        val entries = store.create(PrototypeService.TWITCH, ::defaults)
        val committed = memory.bytes!!.copyOf()
        memory.failWrite = true
        assertThrows(Exception::class.java) { store.remove(entries.first().id, ::defaults) }
        assertThrows(Exception::class.java) { store.reorder(entries.map { it.id }.reversed(), ::defaults) }
        assertArrayEquals(committed, memory.bytes)
        for (version in listOf(1, 2, 3)) {
            val legacy = LegacyMemory(ByteArrayOutputStream().also { output -> DataOutputStream(output).use {
                it.writeInt(version); it.writeInt(0)
            } }.toByteArray())
            val migrated = migrating(Memory(), legacy)
            if (version == 3) assertTrue(migrated.read(::defaults).isEmpty())
            else assertThrows(Exception::class.java) { migrated.read(::defaults) }
        }
    }

    @Test fun versionOneRegistryMigratesOnceToTheModelDocumentOnFirstRead() {
        // Hand-written old format: a named route plus an unresolved legacy review.
        val legacy = LegacyMemory(registryFixture(1))
        val memory = Memory()
        val store = migrating(memory, legacy)
        val entries = store.read { error("An explicit old registry cannot fall back to legacy settings") }
        assertEquals("Japan ABEMA", entries.first().name)
        assertEquals(listOf(japan), entries.first().setup.routes)
        assertNull(entries.last().setup.route)
        assertTrue(entries.last().setup.routes.isEmpty())
        assertEquals(listOf(japan, SourceRouteChoice.system), entries.last().setup.previousRoutes)
        assertEquals(1, memory.writes); assertNull(legacy.bytes); assertEquals(1, legacy.deletes)
        assertTrue(document(memory).startsWith("{\"format\":\"tachiai-provider-registry\""))
        assertEquals(entries, ProviderInstanceStore(memory).read { error("Do not consult legacy settings") })

        val saved = store.saveRoutes(entries.first().id, entries.first().customName,
            listOf(japan, SourceRouteChoice.system)) { error("Do not consult legacy settings") }
        assertEquals(2, memory.writes)
        assertEquals(entries.last(), saved.last())
        assertEquals(saved, store.read { error("Do not consult legacy settings") })
    }

    @Test fun routePoolsRoundTripReplacePromoteAndClearWithoutResolvingProfileReferences() {
        val memory = Memory(); val store = ProviderInstanceStore(memory)
        val entries = store.read(::defaults)
        val first = entries.first()
        // A profile may have been removed; persistence retains its ID for explicit repair.
        val missing = japan.copy(connectionId = "00000000-0000-0000-0000-000000009999", connectionName = "Missing exit")
        val pool = listOf(japan, missing, SourceRouteChoice.system)
        val saved = store.saveRoutes(first.id, "Ordered routes", pool, ::defaults)
        assertEquals(pool, saved.first().setup.routes)
        assertEquals(saved, store.read(::defaults))
        assertEquals(entries.drop(1), saved.drop(1))
        assertEquals(pool.drop(1), store.saveRoutes(first.id, null, pool.drop(1), ::defaults).first().setup.routes)
        assertEquals(missing, store.read(::defaults).first().setup.route)
        assertTrue(store.saveRoutes(first.id, null, emptyList(), ::defaults).first().setup.routes.isEmpty())
        assertNull(store.read(::defaults).first().setup.route)
        store.saveRoutes(first.id, null, pool, ::defaults)
        assertEquals(listOf(japan), store.save(first.id, null, japan, ::defaults).first().setup.routes)
    }

    @Test fun invalidPoolsAndFailedWholePoolWritesPreserveCommittedBytes() {
        val memory = Memory(); val store = ProviderInstanceStore(memory)
        val id = store.create(PrototypeService.TWITCH, ::defaults).last().id
        store.saveRoutes(id, "Routes", listOf(japan, SourceRouteChoice.system), ::defaults)
        val original = memory.bytes!!.copyOf()
        for (routes in listOf(listOf(japan, japan.copy(connectionName = "Same ID")),
            listOf(SourceRouteChoice.inherit), List(MAX_PROVIDER_ROUTES + 1) { SourceRouteChoice.system })) {
            assertThrows(Exception::class.java) { store.saveRoutes(id, null, routes, ::defaults) }
            assertArrayEquals(original, memory.bytes)
        }
        assertThrows(Exception::class.java) {
            store.saveRoutes("00000000-0000-0000-0000-000000009999", null, emptyList(), ::defaults)
        }
        assertArrayEquals(original, memory.bytes)
        memory.failWrite = true
        assertThrows(Exception::class.java) { store.saveRoutes(id, null, emptyList(), ::defaults) }
        assertArrayEquals(original, memory.bytes)
    }

    @Test fun retiredServiceInstancesAreDroppedByTheMigration() {
        val japanTwitch = "12345678-1234-1234-1234-123456789abe"
        val original = ByteArrayOutputStream().also { output -> DataOutputStream(output).use { data ->
            data.writeInt(3); data.writeInt(3)
            fun entry(id: String, service: String, name: String) {
                data.writeUTF(id); data.writeUTF(service); data.writeUTF(name); data.writeBoolean(false)
                data.writeInt(1); data.writeUTF("SAVED_CONNECTION")
                data.writeUTF("12345678-1234-1234-1234-123456789abc"); data.writeUTF("Japan")
                data.writeInt(1); data.writeUTF("SYSTEM")
            }
            entry("00000000-0000-0000-0000-000000000001", "ABEMA", "ABEMA")
            entry("00000000-0000-0000-0000-000000000003", "YOUTUBE", "YouTube")
            entry(japanTwitch, "TWITCH", "Twitch")
        } }.toByteArray()
        val memory = Memory()
        val store = migrating(memory, LegacyMemory(original.copyOf()))
        val entries = store.read { error("A committed registry never falls back to legacy settings") }
        assertEquals(listOf(PrototypeService.ABEMA, PrototypeService.TWITCH), entries.map { it.service })
        assertEquals(japanTwitch, entries.last().id)
        assertEquals(listOf(japan), entries.last().setup.routes)
        assertEquals(listOf(SourceRouteChoice.system), entries.last().setup.previousRoutes)
        assertEquals(1, memory.writes)
        assertFalse(document(memory).contains("YouTube"))

        store.reorder(entries.map { it.id }.reversed()) { error("Do not consult legacy settings") }
        assertEquals(2, memory.writes)
        assertEquals(entries.reversed(), store.read { error("Do not consult legacy settings") })
        // Only a retired name is dropped; any other unknown service still fails closed.
        val unknown = LegacyMemory(original.copyOf().also { bytes ->
            val at = String(bytes, Charsets.ISO_8859_1).indexOf("YOUTUBE"); "UNKNOWN".toByteArray().copyInto(bytes, at)
        })
        val refused = Memory()
        assertThrows(Exception::class.java) { migrating(refused, unknown).read(::defaults) }
        assertNotNull(unknown.bytes); assertNull(refused.bytes)
    }

    @Test fun unknownVersionsTruncationDuplicatesAndInvalidCountsFailClosedWithoutMutation() {
        val v2 = registryFixture(2)
        val fixtures = listOf(registryFixture(0), registryFixture(4), registryFixture(2, -1),
            registryFixture(2, MAX_PROVIDER_ROUTES + 1), registryFixture(2, 2),
            registryFixture(1, firstMode = "UNRECOGNIZED"), registryFixture(2, firstMode = "SOURCE_DEFAULT"),
            v2.copyOf(v2.size - 1), v2 + byteArrayOf(0), byteArrayOf(0, 0, 0), ByteArray(PRIVATE_SECRET_LIMIT + 1))
        // A legacy record that cannot be migrated stays untouched and nothing replaces it.
        for (fixture in fixtures) {
            val legacy = LegacyMemory(fixture.copyOf()); val memory = Memory()
            val store = migrating(memory, legacy)
            assertThrows(Exception::class.java) { store.read(::defaults) }
            assertThrows(Exception::class.java) { store.create(PrototypeService.ABEMA, ::defaults) }
            assertEquals(0, memory.writes); assertNull(memory.bytes)
            assertArrayEquals(fixture, legacy.bytes); assertEquals(0, legacy.deletes)
        }
    }

    // The counts are the real limits (core data model Q3): a registry full to
    // its counts, every pool at its longest, fits its document slot.
    @Test fun aRegistryFullToItsCountsWithMaximumPoolsIsStored() {
        val memory = Memory(); val store = ProviderInstanceStore(memory)
        while (store.read(::defaults).size < MAX_PROVIDER_INSTANCES) store.create(PrototypeService.TWITCH, ::defaults)
        val routes = (1..MAX_PROVIDER_ROUTES).map {
            SourceRouteChoice(SourceRouteMode.SAVED_CONNECTION,
                "00000000-0000-0000-0000-%012d".format(it), "x".repeat(64))
        }
        store.read(::defaults).forEachIndexed { index, entry ->
            store.saveRoutes(entry.id, "y".repeat(62) + "%02d".format(index), routes, ::defaults)
        }
        val stored = ProviderInstanceStore(memory).read { error("No legacy read") }
        assertEquals(MAX_PROVIDER_INSTANCES, stored.size)
        assertTrue(stored.all { it.setup.routes == routes })
        assertTrue(memory.bytes!!.size in (PRIVATE_SECRET_LIMIT + 1)..MODEL_DOCUMENT_LIMIT)
        assertThrows(Exception::class.java) { store.create(PrototypeService.ABEMA, ::defaults) }
    }

    private fun registryFixture(version: Int, firstRouteCount: Int = 1, firstMode: String = "SAVED_CONNECTION"): ByteArray =
        ByteArrayOutputStream().also { output ->
        DataOutputStream(output).use { data ->
            data.writeInt(version); data.writeInt(2)
            data.writeUTF("00000000-0000-0000-0000-000000000001"); data.writeUTF("ABEMA")
            data.writeUTF("ABEMA"); data.writeBoolean(true); data.writeUTF("Japan ABEMA")
            if (version == 1) data.writeBoolean(true) else data.writeInt(firstRouteCount)
            repeat(if (version == 1) 1 else firstRouteCount.coerceIn(0, MAX_PROVIDER_ROUTES + 1)) {
                data.writeUTF(firstMode)
                if (firstMode == "SAVED_CONNECTION") {
                    data.writeUTF("12345678-1234-1234-1234-123456789abc"); data.writeUTF("Japan")
                }
            }
            data.writeInt(0)
            data.writeUTF("00000000-0000-0000-0000-000000000002"); data.writeUTF("TWITCH")
            data.writeUTF("Twitch"); data.writeBoolean(false)
            if (version == 1) data.writeBoolean(false) else data.writeInt(0)
            data.writeInt(2)
            data.writeUTF("SAVED_CONNECTION"); data.writeUTF("12345678-1234-1234-1234-123456789abc"); data.writeUTF("Japan")
            data.writeUTF("SYSTEM")
        }
    }.toByteArray()
}
