package net.fstab.tachiai.platform.network

import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.crypto.spec.SecretKeySpec
import net.fstab.tachiai.feature.connections.LegacyMemory
import net.fstab.tachiai.model.MigrationException
import net.fstab.tachiai.model.RecordException
import net.fstab.tachiai.platform.storage.EnvelopeSecretStore
import net.fstab.tachiai.platform.storage.MODEL_DOCUMENT_LIMIT
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.platform.storage.encryptPrivateSecret
import net.fstab.tachiai.platform.storage.decryptPrivateSecret
import org.junit.Assert.*
import org.junit.Test

class ConnectionProfileStoreTest {
    private class MemorySecrets : PrivateSecretStore {
        var bytes: ByteArray? = null
        var writes = 0
        override fun read() = bytes?.copyOf()
        override fun write(plaintext: ByteArray) { bytes = plaintext.copyOf(); writes++ }
        override fun delete() { bytes = null }
    }
    private fun profile() = parseConnectionProfile(fixtureWireGuard().toByteArray())
    private fun document(secrets: MemorySecrets) = String(checkNotNull(secrets.bytes), Charsets.UTF_8)
    // Android's binary `connection-profiles` record, as the store wrote it before
    // the shared model's route inventory replaced it (#991).
    private fun legacyRecord(version: Int, vararg profiles: Triple<String, String, Pair<String?, String>>) =
        ByteArrayOutputStream().also { output -> DataOutputStream(output).use { data ->
            data.writeInt(version); data.writeInt(profiles.size)
            profiles.forEach { (id, name, route) ->
                data.writeUTF(id); data.writeUTF(name)
                route.first?.let(data::writeUTF); data.writeUTF(route.second)
            }
        } }.toByteArray()

    @Test fun mutationWakeupObservesTheCommittedProfileOutsideItsLockAndIsIsolated() {
        val memory = MemorySecrets(); val worker = Executors.newSingleThreadExecutor()
        var calls = 0; var observed = -1
        val store = ConnectionProfileStore(memory, mutated = {
            calls++
            observed = worker.submit<Int> { ConnectionProfileStore(memory).summaries().size }.get(5, TimeUnit.SECONDS)
            throw IllegalStateException("Fixture notification refused")
        })
        try {
            val saved = store.add("First", profile()).single()
            assertEquals(1, calls); assertEquals(1, observed)
            store.summaries(); assertEquals(1, calls)
            store.remove(saved.id); assertEquals(2, calls); assertEquals(0, observed)
            assertThrows(Exception::class.java) { store.remove(saved.id) }
            assertEquals(2, calls)
        } finally { worker.shutdownNow() }
    }

    @Test fun requestedProfileSnapshotUsesOneReadAndDistinguishesMissingFromUnreadable() {
        val memory = MemorySecrets()
        var reads = 0
        val counted = object : PrivateSecretStore {
            override fun read(): ByteArray? { reads++; return memory.read() }
            override fun write(plaintext: ByteArray) = memory.write(plaintext)
        }
        val store = ConnectionProfileStore(counted)
        val first = store.add("First", profile()).single().id
        val second = store.add("Second", profile()).last().id
        val missing = "12345678-1234-1234-1234-123456789abc"
        reads = 0
        val snapshot = store.snapshot(setOf(first, second, missing))
        assertEquals(1, reads); assertEquals(setOf(first, second), snapshot.keys)
        val captured = routeConfigurationKey(snapshot.getValue(first))
        store.remove(first)
        assertEquals(captured, routeConfigurationKey(snapshot.getValue(first)))
        assertFalse(store.snapshot(setOf(first)).containsKey(first))
        memory.bytes = byteArrayOf(1, 2)
        assertThrows(Exception::class.java) { store.snapshot(setOf(first, missing)) }
        reads = 0
        assertTrue(store.snapshot(emptySet()).isEmpty()); assertEquals(0, reads)
    }

    @Test fun saveReloadAndDeleteHaveStableIdentityWithoutLeakingConfiguration() {
        val secrets = MemorySecrets()
        val store = ConnectionProfileStore(secrets)
        assertTrue(store.summaries().isEmpty())
        store.add("Japan", profile())
        val summary = store.summaries().single()
        assertEquals("Japan", summary.name)
        assertFalse(summary.toString().contains("PrivateKey"))
        assertEquals(listOf(summary), ConnectionProfileStore(secrets).summaries())
        store.remove(summary.id)
        assertTrue(ConnectionProfileStore(secrets).summaries().isEmpty())
        assertNotNull(secrets.bytes) // Explicit empty encrypted record, no plaintext fallback.
    }

    @Test fun corruptOrFullRecordsAreNotOverwrittenOrEvicted() {
        val secrets = MemorySecrets()
        val store = ConnectionProfileStore(secrets)
        repeat(8) { store.add("Connection $it", profile()) }
        val original = secrets.bytes!!.copyOf()
        assertThrows(RecordException::class.java) { store.add("Ninth", profile()) }
        assertArrayEquals(original, secrets.bytes)
        secrets.bytes = byteArrayOf(1, 2)
        assertThrows(Exception::class.java) { store.add("Replacement", profile()) }
        assertArrayEquals(byteArrayOf(1, 2), secrets.bytes)
    }

    // Q3: the documented count of the largest profiles fits (core-data-model.md).
    @Test fun eightLargeProfilesFitAndFailedWritesKeepPreviousRecord() {
        val secrets = MemorySecrets()
        val store = ConnectionProfileStore(secrets)
        val large = fixtureWireGuard().replace("AllowedIPs = 0.0.0.0/0, ::/0",
            "AllowedIPs = " + List(16) { "2001:db8:1234:5678:1234:5678:1234:5678/128" }.joinToString(", "))
            // Import admission requires the DNS server to stay inside the peer's routes.
            .replace("DNS = 10.2.0.1, fd00::1", "DNS = 2001:db8:1234:5678:1234:5678:1234:5678")
        val imported = parseConnectionProfile(large.toByteArray())
        repeat(8) { store.add("Long connection name $it", imported) }
        val previous = secrets.bytes!!.copyOf()
        assertTrue(previous.size <= MODEL_DOCUMENT_LIMIT)
        assertEquals(8, store.summaries().size)
        assertThrows(RecordException::class.java) { store.add("Long connection name next", imported) }
        assertArrayEquals(previous, secrets.bytes)
        // A failed storage write must not be reported as success.
        val unavailable = object : PrivateSecretStore {
            override fun read() = previous
            override fun write(plaintext: ByteArray) { error("unavailable") }
        }
        assertThrows(IllegalStateException::class.java) { ConnectionProfileStore(unavailable).remove(store.summaries().first().id) }
    }

    @Test fun storesAcrossActivityInstancesSerializeUpdates() {
        val secrets = MemorySecrets()
        val ready = CountDownLatch(1)
        val threads = (1..2).map { index -> Thread { ready.await(); ConnectionProfileStore(secrets).add("Profile $index", profile()) }.apply { start() } }
        ready.countDown(); threads.forEach { it.join() }
        assertEquals(2, ConnectionProfileStore(secrets).summaries().size)
    }

    @Test fun connectionRecordsRoundTripThroughTheExistingEncryptedEnvelope() {
        val key = SecretKeySpec(ByteArray(32) { (it + 2).toByte() }, "AES")
        val binding = "test-only:connection-profiles:v1".toByteArray()
        var envelope: ByteArray? = null
        val secrets = object : PrivateSecretStore {
            override fun read() = envelope?.let { decryptPrivateSecret(key, binding, it) }
            override fun write(plaintext: ByteArray) { envelope = encryptPrivateSecret(key, binding, plaintext) }
        }
        val store = ConnectionProfileStore(secrets)
        store.add("Synthetic", profile())
        assertFalse(String(envelope!!, Charsets.ISO_8859_1).contains("PrivateKey"))
        assertFalse(String(checkNotNull(envelope), Charsets.ISO_8859_1).contains("vpn.example.test"))
        assertEquals("Synthetic", ConnectionProfileStore(secrets).summaries().single().name)
        store.remove(store.summaries().single().id)
        assertTrue(ConnectionProfileStore(secrets).summaries().isEmpty())
    }

    @Test fun committedMutationDoesNotNeedAnotherReadToReportSuccess() {
        var wrote = false
        val secrets = object : PrivateSecretStore {
            override fun read(): ByteArray? { check(!wrote); return null }
            override fun write(plaintext: ByteArray) { wrote = true }
        }
        assertEquals("Saved", ConnectionProfileStore(secrets).add("Saved", profile()).single().name)
    }

    @Test fun routeChoiceSummariesSkipOnlyThePublicKeyTheRoutesScreenShows() {
        val store = ConnectionProfileStore(MemorySecrets())
        store.add("WireGuard", profile())
        val shown = store.summaries().single()
        assertNotNull(shown.publicKey)
        assertEquals(shown.copy(publicKey = null), store.summaries(publicKeys = false).single())
    }

    @Test fun readsDecryptAndDecodeOutsideTheStoreLockSoWritesAndRevisionsProceed() {
        val secrets = EnvelopeSecretStore()
        val dir = java.nio.file.Files.createTempDirectory("profile-store").toFile()
        val lock = java.io.File(dir, "connection-profiles.lock")
        val store = ConnectionProfileStore(secrets, lock)
        val first = store.add("First", profile()).single()
        val entered = CountDownLatch(1); val release = CountDownLatch(1)
        secrets.decryptHook = {
            if (Thread.currentThread().name == "slow-read") { entered.countDown(); check(release.await(10, TimeUnit.SECONDS)) }
        }
        val pool = Executors.newFixedThreadPool(2)
        try {
            val slow = pool.submit<List<ConnectionSummary>> {
                Thread.currentThread().name = "slow-read"; ConnectionProfileStore(secrets, lock).summaries()
            }
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            val before = store.revision()
            // Neither waits for that decryption: the read holds no lock now.
            pool.submit { ConnectionProfileStore(secrets, lock).remove(first.id) }.get(5, TimeUnit.SECONDS)
            assertNotEquals(before, pool.submit<Any?> { ConnectionProfileStore(secrets, lock).revision() }.get(5, TimeUnit.SECONDS))
            release.countDown()
            // The slow read returns the record it read under the lock.
            assertEquals(listOf(first.id), slow.get(5, TimeUnit.SECONDS).map { it.id })
            assertEquals(emptyList<ConnectionSummary>(), store.summaries())
        } finally { pool.shutdownNow(); dir.deleteRecursively() }
    }

    @Test fun selectedRouteIsAReadOnlySnapshotAndMissingIdsNeverFallback() {
        val secrets = MemorySecrets()
        val store = ConnectionProfileStore(secrets)
        val imported = profile()
        val id = store.add("Selected", imported).single().id
        val original = secrets.bytes!!.copyOf()
        val snapshot = store.selected(id)
        assertEquals(imported.kind, snapshot.kind)
        assertEquals(imported.configuration, snapshot.configuration)
        assertArrayEquals(original, secrets.bytes)
        assertFalse(snapshot.toString().contains("PrivateKey"))
        assertThrows(IllegalStateException::class.java) { store.selected("missing") }
        assertArrayEquals(original, secrets.bytes)
        store.remove(id)
        assertThrows(IllegalStateException::class.java) { store.selected(id) }
    }

    @Test fun wireGuardRegistryIgnoresFieldOrderingButDetectsConflictingPeerSettings() {
        val original = profile()
        val reordered = parseConnectionProfile(fixtureWireGuard().replace(
            "AllowedIPs = 0.0.0.0/0, ::/0", "AllowedIPs = 0.0.0.0/0,::/0",
        ).lineSequence().let { lines ->
            val groups = lines.joinToString("\n").split("[Peer]")
            groups[0] + "[Peer]\n" + groups[1].lines().filter { it.isNotBlank() }.reversed().joinToString("\n")
        }.toByteArray())
        assertEquals(routeConfigurationKey(original), routeConfigurationKey(reordered))
        assertEquals(routeConflictKey(original), routeConflictKey(reordered))
        val different = parseConnectionProfile(fixtureWireGuard().replace("PersistentKeepalive = 25", "PersistentKeepalive = 20").toByteArray())
        assertNotEquals(routeConfigurationKey(original), routeConfigurationKey(different))
        assertEquals(routeConflictKey(original), routeConflictKey(different))
        val endpointChanged = parseConnectionProfile(fixtureWireGuard().replace("Endpoint = ", "Endpoint = alternative.").toByteArray())
        assertNotEquals(routeConfigurationKey(original), routeConfigurationKey(endpointChanged))
        assertEquals(routeConflictKey(original), routeConflictKey(endpointChanged))
    }

    @Test fun legacyRecordsMigrateOnceAndExplicitMutationPreservesRemainingProfiles() {
        val wireGuardId = "12345678-1234-1234-1234-123456789abc"
        val proxyId = "abcdefab-abcd-abcd-abcd-abcdefabcdef"
        for (version in 1..2) {
            val legacy = LegacyMemory(legacyRecord(version,
                Triple(wireGuardId, "Legacy WireGuard", (if (version == 2) "wireguard" else null) to fixtureWireGuard()),
                Triple(proxyId, "Legacy proxy", (if (version == 2) "http-connect" else null) to "http://user:secret@proxy.example.test:3128")))
            val secrets = MemorySecrets()
            val store = ConnectionProfileStore(secrets, legacyRecord = legacy)
            assertEquals(listOf(wireGuardId, proxyId), store.summaries().map { it.id })
            assertNull(legacy.bytes); assertEquals(1, legacy.deletes); assertEquals(1, secrets.writes)
            assertTrue(document(secrets).startsWith("{\"format\":\"tachiai-route-inventory\""))
            assertEquals(WireGuardRouteProtocol.kind, store.selected(wireGuardId).kind)
            assertEquals(HttpProxyRouteProtocol.kind, store.selected(proxyId).kind)
            assertEquals(1, secrets.writes)

            store.remove(wireGuardId)
            val reloaded = ConnectionProfileStore(secrets, legacyRecord = legacy)
            assertEquals(proxyId, reloaded.summaries().single().id)
            assertEquals("Legacy proxy", reloaded.summaries().single().name)
            assertEquals("http://user:secret@proxy.example.test:3128", reloaded.selected(proxyId).configuration)
            assertEquals(1, legacy.deletes)
        }
    }

    @Test fun unknownOrMismatchedLegacyProtocolsFailClosedWithoutOverwriting() {
        listOf("unknown-protocol", "wireguard").forEach { protocolId ->
            val legacy = LegacyMemory(legacyRecord(2,
                Triple("12345678-1234-1234-1234-123456789abc", "Existing", protocolId to "http://proxy.example.test:3128")))
            val previous = legacy.bytes!!.copyOf()
            val secrets = MemorySecrets()
            val store = ConnectionProfileStore(secrets, legacyRecord = legacy)
            assertThrows(MigrationException::class.java) { store.summaries() }
            assertThrows(MigrationException::class.java) { store.add("New", profile()) }
            assertArrayEquals(previous, legacy.bytes); assertEquals(0, legacy.deletes)
            assertNull(secrets.bytes)
        }
    }

    // An interrupted migration: a valid document wins and the legacy record goes;
    // an invalid document is replaced by migrating the legacy record again.
    @Test fun interruptedMigrationKeepsAValidDocumentAndRetriesFromAnInvalidOne() {
        val id = "12345678-1234-1234-1234-123456789abc"
        val record = legacyRecord(2, Triple(id, "Legacy", "http-connect" to "http://proxy.example.test:3128"))
        val secrets = MemorySecrets()
        ConnectionProfileStore(secrets).add("Saved", profile())
        val saved = secrets.bytes!!.copyOf()
        val valid = LegacyMemory(record.copyOf())
        assertEquals(listOf("Saved"), ConnectionProfileStore(secrets, legacyRecord = valid).summaries().map { it.name })
        assertNull(valid.bytes); assertArrayEquals(saved, secrets.bytes)
        secrets.bytes = byteArrayOf(1, 2)
        val retried = LegacyMemory(record.copyOf())
        assertEquals(listOf(id), ConnectionProfileStore(secrets, legacyRecord = retried).summaries().map { it.id })
        assertNull(retried.bytes)
    }

    // A kind a later version added is kept in the document and out of the lists.
    @Test fun unsupportedKindsStayInTheDocumentAndOutOfTheLists() {
        val future = "3f9c2b7e-1d2a-4c5b-8e6f-0a1b2c3d4e53"
        val secrets = MemorySecrets()
        secrets.bytes = ("{\"format\":\"tachiai-route-inventory\",\"schema\":{\"major\":1,\"minor\":0},\"profiles\":[" +
            "{\"id\":\"$future\",\"name\":\"Future\",\"kind\":\"future-kind\",\"configuration\":\"opaque\"}]}").toByteArray()
        val store = ConnectionProfileStore(secrets)
        assertTrue(store.summaries().isEmpty())
        assertThrows(IllegalStateException::class.java) { store.selected(future) }
        val added = store.add("Current", profile()).single()
        assertTrue(document(secrets).contains("future-kind"))
        store.remove(added.id)
        assertTrue(document(secrets).contains("future-kind"))
    }

    // The binding would turn a lone surrogate into '?'; the store refuses it first.
    @Test fun aNameThatIsNotWellFormedIsRefusedBeforeTheModel() {
        val secrets = MemorySecrets()
        assertThrows(IllegalStateException::class.java) { ConnectionProfileStore(secrets).add("Bad \uD800", profile()) }
        assertNull(secrets.bytes)
    }
}
