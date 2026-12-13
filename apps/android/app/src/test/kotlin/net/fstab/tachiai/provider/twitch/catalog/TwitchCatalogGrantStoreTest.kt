package net.fstab.tachiai.provider.twitch.catalog

import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.nio.channels.OverlappingFileLockException
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import net.fstab.tachiai.model.migrateFromAndroidTwitchGrant
import net.fstab.tachiai.model.twitchGrantCleared
import net.fstab.tachiai.model.twitchGrantToStorageBytes
import net.fstab.tachiai.platform.storage.PRIVATE_SECRET_LIMIT
import net.fstab.tachiai.platform.storage.PrivateSecretRevision
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.platform.storage.RevisionedPrivateSecret
import net.fstab.tachiai.platform.storage.SealedPrivateSecret
import net.fstab.tachiai.presentation.PrototypeService
import net.fstab.tachiai.presentation.defaultProviderInstanceId
import net.fstab.tachiai.provider.twitch.SMART_TV_TWITCH_CLIENT_ID
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class TwitchCatalogGrantStoreTest {
    @get:Rule val temporary = TemporaryFolder()
    private class Memory : PrivateSecretStore {
        @Volatile var bytes: ByteArray? = null
        @Volatile var failWrite = false
        @Volatile var failDelete = false
        var writes = 0
        override fun read() = bytes?.copyOf()
        override fun write(plaintext: ByteArray) {
            if (failWrite) throw IOException("fixture storage failure")
            bytes = plaintext.copyOf(); writes++
        }
        override fun delete() { if (failDelete) throw IOException("fixture storage failure"); bytes = null }
    }
    // Names each record's revision without decrypting it and decrypts only
    // when opened, as the Android store does (#745, #771), counting decrypts.
    private class RevisionedMemory : PrivateSecretStore {
        @Volatile var bytes: ByteArray? = null
        @Volatile var failRevision = false
        @Volatile var failOpen = false
        var decrypts = 0
        override fun read() = readRevisioned().plaintext
        override fun readRevisioned(): RevisionedPrivateSecret =
            readSealed().let { RevisionedPrivateSecret(it.open(), it.revision) }
        override fun readSealed(): SealedPrivateSecret {
            if (failRevision) throw IOException("fixture storage failure")
            val value = bytes
            return SealedPrivateSecret(value == null, PrivateSecretRevision.of(value)) {
                if (failOpen) throw IOException("fixture decrypt failure")
                decrypts++; value?.copyOf()
            }
        }
        override fun revision(): PrivateSecretRevision = readSealed().revision!!
        override fun write(plaintext: ByteArray) { bytes = plaintext.copyOf() }
    }
    private fun clearedRecord(id: String) = twitchGrantToStorageBytes(twitchGrantCleared(id, UUID.randomUUID().toString()))
    // A legacy record bound to another client: only its binding header.
    private fun otherClientRecord(id: String) = ByteArrayOutputStream().also { buffer ->
        DataOutputStream(buffer).use { out ->
            out.writeInt(1); out.writeUTF(id); out.writeUTF("FixturePriorClient123456789")
        }
    }.toByteArray()
    private fun replacement(token: String = "fixture-access", refresh: String = "fixture-refresh", user: String = "123",
        lifetime: Long = 7_200_000L) = TwitchCatalogReplacement(
        TwitchCatalogCredentials(token, refresh, lifetime),
        TwitchCatalogValidation(user, setOf(TWITCH_CATALOG_SCOPE), lifetime), lifetime)
    private fun store(memory: PrivateSecretStore, id: String = UUID.randomUUID().toString(), legacy: PrivateSecretStore? = null) =
        TwitchCatalogGrantStore(memory, id, wallMs = { 1_000_000L }, legacy = legacy)
    private fun connect(store: TwitchCatalogGrantStore, replacement: TwitchCatalogReplacement = replacement()) =
        store.commitConnection(store.beginConnection(), replacement)!!

    @Test fun absentReadIsReadOnlyAndExplicitEmptyTombstoneSurvivesRestart() {
        val memory = Memory(); val id = UUID.randomUUID().toString(); val first = store(memory, id)
        assertNull(first.read()); assertEquals(0, memory.writes)
        val ready = connect(first)
        assertEquals("123", ready.userId); assertTrue(first.isStoredCurrent(ready))
        first.forget()
        // The forgotten access token stays only until its revoke attempt (Q4).
        assertTrue(String(memory.bytes!!, Charsets.ISO_8859_1).contains("fixture-access"))
        val attempted = mutableListOf<String>()
        // A request that fails is not a confirmation.
        assertFalse(first.revokeRetiring { attempted += it; throw java.io.IOException("fixture revoke failure") })
        assertEquals(listOf("fixture-access"), attempted)
        val tombstone = memory.bytes!!.copyOf()
        assertEquals(TwitchCatalogGrantState.CLEARED, store(memory, id).read()!!.state)
        assertArrayEquals(tombstone, memory.bytes); assertFalse(first.isStoredCurrent(ready))
        assertFalse(String(tombstone, Charsets.ISO_8859_1).contains("fixture-access"))
        assertFalse(String(tombstone, Charsets.ISO_8859_1).contains("fixture-refresh"))
    }

    @Test fun exactInstanceClientScopeVersionAndCompleteCodecAreRequiredWithoutImplicitOverwrite() {
        val memory = Memory(); val id = UUID.randomUUID().toString(); val grantStore = store(memory, id)
        val ready = connect(grantStore); val original = memory.bytes!!.copyOf()
        val text = String(original, Charsets.UTF_8)
        fun model(from: String, to: String) = text.replace(from, to).also { check(it != text) }.toByteArray()
        val malformed = listOf(byteArrayOf(), byteArrayOf(1), original + 0.toByte(), ByteArray(PRIVATE_SECRET_LIMIT + 1),
            model(id, UUID.randomUUID().toString()), model(TWITCH_CATALOG_SCOPE, "other:scope"),
            model(ready.generation, "../slot"), model("\"state\":\"ready\"", "\"state\":\"Ready\""))
        malformed.forEach { bytes ->
            memory.bytes = bytes.copyOf(); val writes = memory.writes
            val error = assertThrows(TwitchCatalogStoreException::class.java) { grantStore.read() }
            assertEquals(TwitchCatalogStoreFailure.INVALID_RECORD, error.failure)
            assertArrayEquals(bytes, memory.bytes); assertEquals(writes, memory.writes)
        }
        grantStore.forget() // Explicit user intent can clear an unreadable record.
        assertEquals(TwitchCatalogGrantState.CLEARED, grantStore.read()!!.state)
    }

    // A legacy record that cannot be migrated stays untouched and the read
    // fails; nothing is written (#991 Q9).
    @Test fun unmigratableLegacyRecordsAreInvalidAndUntouched() {
        val id = UUID.randomUUID().toString()
        fun marker(version: Int = 1, instance: String = id, client: String = SMART_TV_TWITCH_CLIENT_ID,
            scope: String = TWITCH_CATALOG_SCOPE, generation: String = UUID.randomUUID().toString(),
            state: String = "CLEARED") = ByteArrayOutputStream().also { buffer ->
            DataOutputStream(buffer).use { out ->
                out.writeInt(version); listOf(instance, client, scope, generation, state).forEach(out::writeUTF)
            }
        }.toByteArray()
        val malformed = listOf(byteArrayOf(), byteArrayOf(1), marker() + 0.toByte(), ByteArray(PRIVATE_SECRET_LIMIT + 1),
            marker(version = 3), marker(instance = UUID.randomUUID().toString()), marker(client = "unrelated-client"),
            marker(scope = ""), marker(generation = "../slot"), marker(state = "UNKNOWN"), marker(state = "READY"))
        malformed.forEach { bytes ->
            val memory = Memory(); val legacy = Memory().apply { this.bytes = bytes.copyOf() }
            val grantStore = store(memory, id, legacy)
            val error = assertThrows(TwitchCatalogStoreException::class.java) { grantStore.read() }
            assertEquals(TwitchCatalogStoreFailure.INVALID_RECORD, error.failure)
            assertArrayEquals(bytes, legacy.bytes); assertNull(memory.bytes); assertEquals(0, memory.writes)
            grantStore.forget() // Explicit user intent can clear an unreadable record.
            assertEquals(TwitchCatalogGrantState.CLEARED, grantStore.read()!!.state)
            assertNull(legacy.bytes)
        }
    }

    @Test fun boundedMaximumPairRoundTripsWithoutPersistingTransientLogin() {
        val memory = Memory(); val grantStore = store(memory)
        val credentials = TwitchCatalogCredentials("a".repeat(2048), "r".repeat(2048), 1_000L)
        val validation = TwitchCatalogValidation("123", setOf(TWITCH_CATALOG_SCOPE), 1_000L, "fixturelogin")
        grantStore.commitConnection(grantStore.beginConnection(), TwitchCatalogReplacement(credentials, validation, 1_000L))
        assertTrue(memory.bytes!!.size <= PRIVATE_SECRET_LIMIT)
        assertEquals(credentials.accessToken, grantStore.read()!!.credentials!!.accessToken)
        assertFalse(String(memory.bytes!!, Charsets.ISO_8859_1).contains("fixturelogin"))
        assertThrows(IllegalArgumentException::class.java) { TwitchCatalogCredentials("a".repeat(2049), "r", 1000L) }
    }

    @Test fun versionOnePositiveRecordMigratesProviderBoundWithItsGeneration() {
        val memory = Memory(); val legacy = Memory(); val id = UUID.randomUUID().toString(); val generation = UUID.randomUUID().toString()
        val original = ByteArrayOutputStream().also { buffer ->
            DataOutputStream(buffer).use { out ->
                out.writeInt(1)
                listOf(id, SMART_TV_TWITCH_CLIENT_ID, TWITCH_CATALOG_SCOPE, generation, "READY", "123").forEach(out::writeUTF)
                out.writeLong(1_000_000L); out.writeLong(1_100_000L)
                out.writeUTF("legacy-access"); out.writeUTF("legacy-refresh")
            }
        }.toByteArray()
        legacy.bytes = original.copyOf()
        val grant = store(memory, id, legacy).read()!!
        assertEquals(1_100_000L, grant.providerExpiresAtMs); assertEquals(grant.providerExpiresAtMs, grant.expiresAtMs)
        assertEquals(100_000L, grant.credentials!!.expiresInMs)
        assertEquals(generation, grant.generation); assertEquals("123", grant.userId)
        assertEquals("legacy-access", grant.credentials.accessToken); assertEquals("legacy-refresh", grant.credentials.refreshToken)
        assertEquals(1, memory.writes); assertNull(legacy.bytes)
        val migrated = memory.bytes!!.copyOf()
        assertEquals(generation, store(memory, id).read()!!.generation); assertArrayEquals(migrated, memory.bytes)
    }

    private fun unbounded(token: String = "fixture-access", refresh: String = "fixture-refresh", savedAtMs: Long? = null) =
        TwitchCatalogReplacement(TwitchCatalogCredentials(token, refresh, null),
            TwitchCatalogValidation("123", setOf(TWITCH_CATALOG_SCOPE), null), null, savedAtMs = savedAtMs)

    // User decision 2026-12-02: without a provider-stated expiry the grant has
    // no local lifetime. Validation can later adopt a provider-stated bound.
    @Test fun unboundedGrantRoundTripsWithoutLocalLifetimeAndTighteningAdoptsProviderBoundOnce() {
        val memory = Memory(); val grantStore = store(memory)
        val old = connect(grantStore, unbounded(savedAtMs = 1_000_000L))
        val read = grantStore.read()!!
        assertNull(read.expiresAtMs); assertNull(read.providerExpiresAtMs); assertNull(read.credentials!!.expiresInMs)
        assertTrue(grantStore.isStoredCurrent(old))
        val tightened = grantStore.tightenProviderExpiry(old, 1_060_000L)!!
        assertEquals(old.generation, tightened.generation); assertTrue(grantStore.isStoredCurrent(old))
        assertEquals(1_000_000L, tightened.savedAtMs)
        assertEquals(1_060_000L, tightened.providerExpiresAtMs); assertEquals(1_060_000L, tightened.expiresAtMs)
        assertEquals(60_000L, grantStore.read()!!.credentials!!.expiresInMs)
        val writes = memory.writes
        assertEquals(tightened.generation, grantStore.tightenProviderExpiry(tightened, 1_120_000L)!!.generation)
        assertEquals(writes, memory.writes)
    }

    @Test fun unboundedGrantStaysCurrentIndefinitelyAndRefreshesWithoutAnyLocalCap() {
        val memory = Memory(); var wall = 1_000_000L
        val grantStore = TwitchCatalogGrantStore(memory, UUID.randomUUID().toString(), wallMs = { wall })
        val old = connect(grantStore, unbounded(savedAtMs = wall))
        wall += 30L * 24 * 60 * 60 * 1000
        assertTrue(grantStore.isStoredCurrent(old)); assertTrue(grantStore.isStoredPairCurrent(old))
        val finite = grantStore.refresh(old) {
            TwitchCatalogReplacement(TwitchCatalogCredentials("new-access", "new-refresh", 120_000),
                TwitchCatalogValidation("123", setOf(TWITCH_CATALOG_SCOPE), 120_000), 120_000,
                providerExpiresAtMs = wall + 120_000, savedAtMs = wall)
        }!!
        assertEquals(wall, finite.savedAtMs); assertEquals(wall + 120_000, finite.expiresAtMs)
        val again = grantStore.refresh(finite) { unbounded("newer-access", "newer-refresh", wall) }!!
        assertNull(again.expiresAtMs); assertEquals(wall, again.savedAtMs)
        assertEquals("newer-access", grantStore.read()!!.credentials!!.accessToken)
    }

    @Test fun providerBoundIsAbsoluteAcrossDelayedCommitAndPassedBoundStillPermitsRefresh() {
        val memory = Memory(); var wall = 1_000_000L
        val grantStore = TwitchCatalogGrantStore(memory, UUID.randomUUID().toString(), wallMs = { wall })
        val replacement = TwitchCatalogReplacement(TwitchCatalogCredentials("fixture-access", "fixture-refresh", 1000),
            TwitchCatalogValidation("123", setOf(TWITCH_CATALOG_SCOPE), null), 1000,
            providerExpiresAtMs = wall + 1000, savedAtMs = wall)
        val attempt = grantStore.beginConnection(); wall += 500
        val old = grantStore.commitConnection(attempt, replacement)!!
        assertEquals(1_001_000L, old.expiresAtMs); assertEquals(1_000_000L, old.savedAtMs)
        wall = 1_001_000L
        assertFalse(grantStore.isStoredCurrent(old)); assertTrue(grantStore.isStoredPairCurrent(old))
        val next = grantStore.refresh(old) { unbounded("new-access", "new-refresh", wall) }!!
        assertNull(next.expiresAtMs); assertTrue(grantStore.isStoredCurrent(next))
        // A sign-in whose pair has expired leaves the saved one.
        val newAttempt = grantStore.beginConnection()
        assertThrows(TwitchCatalogAuthException::class.java) { grantStore.commitConnection(newAttempt, replacement) }
        assertTrue(grantStore.isStoredCurrent(next))
    }

    @Test fun versionTwoRejectsNonpositiveProviderBoundsWithoutImplicitWrite() {
        val memory = Memory(); val legacy = Memory(); val id = UUID.randomUUID().toString()
        val grantStore = store(memory, id, legacy)
        listOf(encodedVersionTwo(id, 0L, null), encodedVersionTwo(id, -1L, 1_100_000L),
            encodedVersionTwo(id, 1_000_000L, null)).forEach { original ->
            legacy.bytes = original.copyOf()
            val failure = assertThrows(TwitchCatalogStoreException::class.java) { grantStore.read() }
            assertEquals(TwitchCatalogStoreFailure.INVALID_RECORD, failure.failure)
            assertArrayEquals(original, legacy.bytes); assertEquals(0, memory.writes)
        }
    }

    // Records written before 2026-12-02 carry Tachiai's former seven-day local
    // deadline. It is ignored: such a grant stays usable long after it passes,
    // without any implicit rewrite, until Twitch itself rejects the pair.
    @Test fun formerLocalRetentionDeadlineNoLongerBoundsExistingRecords() {
        val id = UUID.randomUUID().toString(); val week = 7L * 24 * 60 * 60 * 1000
        var wall = 1_000_000L + 2 * week
        var grantStore: TwitchCatalogGrantStore? = null
        listOf(null to null, null to 1_000_000L + week, 1_000_000L + 2 * week + 60_000 to 1_000_000L + week).forEach { (provider, local) ->
            val memory = Memory(); val legacy = Memory().apply { bytes = encodedVersionTwo(id, provider, local) }
            val migrating = TwitchCatalogGrantStore(memory, id, wallMs = { wall }, legacy = legacy)
            val grant = migrating.read()!!
            assertEquals(TwitchCatalogGrantState.READY, grant.state)
            assertEquals(provider, grant.expiresAtMs)
            assertTrue(migrating.isStoredCurrent(grant))
            assertNull(legacy.bytes); assertEquals(1, memory.writes)
            assertFalse(String(memory.bytes!!, Charsets.UTF_8).contains((1_000_000L + week).toString()))
            grantStore = migrating
        }
        wall += 60_000
        val bounded = grantStore!!.read()!!
        assertFalse(grantStore!!.isStoredCurrent(bounded)); assertTrue(grantStore!!.isStoredPairCurrent(bounded))
    }

    private fun encodedVersionTwo(id: String, provider: Long?, local: Long?) = ByteArrayOutputStream().also { buffer ->
        DataOutputStream(buffer).use { out ->
            out.writeInt(2)
            listOf(id, SMART_TV_TWITCH_CLIENT_ID, TWITCH_CATALOG_SCOPE,
                UUID.randomUUID().toString(), "READY", "123").forEach(out::writeUTF)
            out.writeLong(1_000_000L)
            out.writeBoolean(provider != null); provider?.let(out::writeLong)
            out.writeBoolean(local != null); local?.let(out::writeLong)
            out.writeUTF("fixture-access"); out.writeUTF("fixture-refresh")
        }
    }.toByteArray()

    // Forget and instance removal retire a legacy record no read has migrated
    // since the upgrade, including one the model cannot migrate (#991). A
    // migratable one is migrated first, so its access token is revoked (Q4).
    @Test fun forgetAndRemovalWithoutAnyReadDeleteTheLegacyRecord() {
        for (remove in listOf(false, true)) for (unmigratable in listOf(false, true)) {
            val memory = Memory(); val id = UUID.randomUUID().toString()
            val legacy = Memory().apply { bytes = if (unmigratable) byteArrayOf(9) else encodedVersionTwo(id, 1_100_000L, null) }
            val grantStore = store(memory, id, legacy)
            if (remove) {
                val forgotten = mutableListOf<Boolean>(); val failures = mutableListOf<Throwable?>()
                TwitchCatalogInstanceRemoval(id, grantStore, { it.run() }, {}, { forgotten += it }, { failures += it }).remove()
                assertEquals(listOf(true), forgotten); assertTrue(failures.isEmpty())
            } else { assertTrue(grantStore.forget()); grantStore.revokeRetiring { true } }
            // Migration, the cleared record and, after the revoke attempt, the record without its token.
            assertNull(legacy.bytes); assertEquals(if (unmigratable) 1 else 3, memory.writes)
            assertFalse(String(memory.bytes!!, Charsets.ISO_8859_1).contains("fixture-access"))
            assertEquals(TwitchCatalogGrantState.CLEARED, store(memory, id).read()!!.state)
        }
    }

    // A legacy record Forget could not delete is retired by the next read,
    // which finds the cleared record valid; it is never migrated again.
    @Test fun aLegacyRecordForgetCouldNotDeleteIsRetiredByTheNextRead() {
        val memory = Memory(); val id = UUID.randomUUID().toString()
        val legacy = Memory().apply { bytes = encodedVersionTwo(id, 1_100_000L, null); failDelete = true }
        val grantStore = store(memory, id, legacy)
        assertEquals(TwitchCatalogStoreFailure.STORAGE,
            assertThrows(TwitchCatalogStoreException::class.java) { grantStore.forget() }.failure)
        assertNotNull(legacy.bytes)
        legacy.failDelete = false
        assertEquals(TwitchCatalogGrantState.CLEARED, store(memory, id, legacy).read()!!.state)
        // The migration and the cleared record; the read writes nothing.
        assertNull(legacy.bytes); assertEquals(2, memory.writes)
    }

    // A document that fails to open (a Keystore or decrypt failure) is a
    // storage failure; it is never replaced by migrating the legacy record
    // again, which would bring a forgotten grant back.
    @Test fun aFailedOpenNeverReplacesTheDocumentWithTheLegacyRecord() {
        val memory = RevisionedMemory(); val id = UUID.randomUUID().toString()
        val legacy = Memory().apply { bytes = encodedVersionTwo(id, 1_100_000L, null) }
        memory.bytes = clearedRecord(id); val cleared = memory.bytes!!.copyOf()
        memory.failOpen = true
        assertEquals(TwitchCatalogStoreFailure.STORAGE,
            assertThrows(TwitchCatalogStoreException::class.java) { store(memory, id, legacy).read() }.failure)
        assertArrayEquals(cleared, memory.bytes); assertNotNull(legacy.bytes)
        memory.failOpen = false
        assertEquals(TwitchCatalogGrantState.CLEARED, store(memory, id, legacy).read()!!.state)
        assertArrayEquals(cleared, memory.bytes); assertNull(legacy.bytes)
    }

    @Test fun aRefreshedPairThatExpiredWhileItWasSavedIsKept() {
        val memory = Memory(); var wall = 1_000_000L
        val delayed = object : PrivateSecretStore {
            override fun read() = memory.read()
            override fun write(plaintext: ByteArray) {
                memory.write(plaintext)
                if (String(plaintext, Charsets.ISO_8859_1).contains("new-access")) wall += 1000
            }
        }
        val grantStore = TwitchCatalogGrantStore(delayed, UUID.randomUUID().toString(), wallMs = { wall })
        val original = connect(grantStore, unbounded(savedAtMs = wall))
        val saved = grantStore.refresh(original) {
            TwitchCatalogReplacement(TwitchCatalogCredentials("new-access", "new-refresh", 1000),
                TwitchCatalogValidation("123", setOf(TWITCH_CATALOG_SCOPE), null), 1000,
                providerExpiresAtMs = wall + 1000, savedAtMs = wall)
        }!!
        // Its refresh token is the only one Twitch still takes, so it is kept
        // for the next check to refresh (#1618).
        val kept = grantStore.read()!!
        assertEquals(TwitchCatalogGrantState.READY, kept.state); assertEquals(saved.generation, kept.generation)
        assertEquals("new-refresh", kept.credentials!!.refreshToken)
        assertFalse(grantStore.isStoredCurrent(kept)); assertTrue(grantStore.isStoredPairCurrent(kept))
    }

    @Test fun differentValidClientRequiresExplicitReconnectBeforeAnyCredentialsAreReadOrRecordIsChanged() {
        val memory = Memory(); val legacy = Memory(); val id = UUID.randomUUID().toString()
        val grantStore = store(memory, id, legacy)
        // Only the binding header is present: the different client's token
        // schema is never read or accepted as this connection's credentials.
        // It migrates as its own outcome, still bound to that client.
        legacy.bytes = otherClientRecord(id)
        val error = assertThrows(TwitchCatalogStoreException::class.java) { grantStore.read() }
        assertEquals(TwitchCatalogStoreFailure.CLIENT_MISMATCH, error.failure)
        assertNull(legacy.bytes); assertEquals(1, memory.writes)
        val migrated = memory.bytes!!.copyOf()
        assertTrue(String(migrated, Charsets.UTF_8).contains("FixturePriorClient123456789"))
        assertEquals(TwitchCatalogStoreFailure.CLIENT_MISMATCH,
            assertThrows(TwitchCatalogStoreException::class.java) { grantStore.read() }.failure)
        assertEquals(1, memory.writes); assertArrayEquals(migrated, memory.bytes)
        val connected = connect(grantStore)
        assertEquals(TwitchCatalogGrantState.READY, grantStore.read()!!.state)
        assertEquals(connected.generation, grantStore.read()!!.generation)
        assertTrue(String(memory.bytes!!, Charsets.ISO_8859_1).contains(SMART_TV_TWITCH_CLIENT_ID))
        assertFalse(String(memory.bytes!!, Charsets.ISO_8859_1).contains("FixturePriorClient123456789"))
    }

    @Test fun explicitForgetCanReplaceDifferentClientEvenWithLastObservedGeneration() {
        val memory = Memory(); val id = UUID.randomUUID().toString(); val grantStore = store(memory, id)
        val old = connect(grantStore)
        memory.bytes = twitchGrantToStorageBytes(migrateFromAndroidTwitchGrant(otherClientRecord(id), id))
        val revision = grantStore.invalidate()
        assertTrue(grantStore.forget(revision, old.generation))
        assertEquals(TwitchCatalogGrantState.CLEARED, grantStore.read()!!.state)
        assertFalse(grantStore.isRevisionCurrent(old.revision))
    }

    @Test fun rejectedIdentityAndGenerationCannotReplaceAnotherInstanceOrAccount() {
        val memory = Memory(); val first = store(memory); val ready = connect(first)
        val otherMemory = Memory(); val other = store(otherMemory); val otherReady = connect(other, replacement(user = "456"))
        assertFalse(other.isStoredCurrent(ready)); assertFalse(first.isStoredCurrent(otherReady))
        assertThrows(IllegalArgumentException::class.java) { store(memory, "../slot") }
        assertThrows(IllegalArgumentException::class.java) { store(memory, defaultProviderInstanceId(PrototypeService.ABEMA)) }
        val prior = first.beginConnection(); val newest = first.beginConnection()
        assertNull(first.commitConnection(prior, replacement(user = "old-user")))
        assertNotNull(first.commitConnection(newest, replacement(user = "new-user")))
        val newestBytes = memory.bytes!!.copyOf()
        first.requireReconnect(ready)
        assertArrayEquals(newestBytes, memory.bytes)
        assertTrue(other.isStoredCurrent(otherReady))
    }

    @Test fun refreshDurablyRemovesTheOldPairBeforeOneExchangeAndRotatesPairTogether() {
        val memory = Memory(); val grantStore = store(memory); val old = connect(grantStore)
        var calls = 0
        val next = grantStore.refresh(old) { credentials ->
            calls++
            assertEquals("fixture-refresh", credentials.refreshToken)
            val marker = grantStore.read()!!
            assertEquals(TwitchCatalogGrantState.REFRESHING, marker.state); assertNull(marker.credentials)
            // The old access token stays only for revocation (Q4).
            val encoded = String(memory.bytes!!, Charsets.ISO_8859_1)
            assertTrue(encoded.contains("fixture-access")); assertFalse(encoded.contains("fixture-refresh"))
            replacement("new-access", "new-refresh")
        }!!
        // A completed refresh drops the old access token without a revocation.
        assertFalse(String(memory.bytes!!, Charsets.ISO_8859_1).contains("fixture-access"))
        assertTrue(grantStore.revokeRetiring { error("Nothing awaits revocation") })
        assertEquals(1, calls); assertNotEquals(old.generation, next.generation)
        assertEquals("new-access", next.credentials!!.accessToken); assertEquals("new-refresh", next.credentials.refreshToken)
        assertFalse(grantStore.isStoredCurrent(old)); assertTrue(grantStore.isStoredCurrent(next))
        assertNull(grantStore.refresh(old) { error("Single-use credential must not be retried") })
    }

    @Test fun lostResponseAndFailedPairCommitKeepInterruptedMarkerAndNeverRetrySingleUsePair() {
        listOf(false, true).forEach { failCommit ->
            val memory = Memory(); val id = UUID.randomUUID().toString(); val grantStore = store(memory, id)
            val old = connect(grantStore)
            assertThrows(Exception::class.java) {
                grantStore.refresh(old) {
                    if (!failCommit) throw IOException("fixture lost response")
                    memory.failWrite = true
                    replacement("new-access", "new-refresh")
                }
            }
            memory.failWrite = false
            val restarted = store(memory, id)
            assertEquals(TwitchCatalogGrantState.REFRESHING, restarted.read()!!.state)
            assertNull(restarted.read()!!.credentials)
            assertNull(restarted.refresh(old) { error("No retry after ambiguous consumption") })
        }
    }

    @Test fun failedMarkerWriteDoesNotStartRequestAndFailedForgetImmediatelyBlocksAllLocalLeases() {
        val memory = Memory(); val id = UUID.randomUUID().toString(); val first = store(memory, id)
        val other = store(memory, id); val old = connect(first); val original = memory.bytes!!.copyOf()
        memory.failWrite = true
        assertThrows(TwitchCatalogStoreException::class.java) { first.refresh(old) { error("Marker must commit first") } }
        assertArrayEquals(original, memory.bytes)
        assertThrows(TwitchCatalogStoreException::class.java) { first.forget() }
        assertFalse(other.isStoredCurrent(old))
        memory.failWrite = false
        first.forget(); assertEquals(TwitchCatalogGrantState.CLEARED, other.read()!!.state)
    }

    @Test fun immediateForgetGuardRejectsLateRefreshBeforeTheClearCanAcquireTransactionLock() {
        val memory = Memory(); val id = UUID.randomUUID().toString(); val first = store(memory, id)
        val other = store(memory, id); val old = connect(first)
        val entered = CountDownLatch(1); val release = CountDownLatch(1); val workers = Executors.newFixedThreadPool(2)
        try {
            val refreshing = workers.submit<TwitchCatalogStoredGrant?> {
                first.refresh(old) { entered.countDown(); check(release.await(5, TimeUnit.SECONDS)); replacement("late", "late-refresh") }
            }
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            other.invalidate() // Accepted clear must invalidate before queuing the IO job.
            val forgetting = workers.submit { other.forget() }
            assertFalse(first.isRevisionCurrent(old.revision))
            release.countDown()
            assertNull(refreshing.get(5, TimeUnit.SECONDS)); forgetting.get(5, TimeUnit.SECONDS)
            assertEquals(TwitchCatalogGrantState.CLEARED, first.read()!!.state)
        } finally { release.countDown(); workers.shutdownNow() }
    }

    @Test fun completeRefreshHoldsOsLockAndTwoControllersSpendSingleUsePairAtMostOnce() {
        val file = temporary.newFile("catalog.lock"); val memory = Memory(); val id = UUID.randomUUID().toString()
        fun assertLocked() = RandomAccessFile(file, "rw").use { handle ->
            assertThrows(OverlappingFileLockException::class.java) { handle.channel.tryLock() }
        }
        val guarded = object : PrivateSecretStore {
            override fun read(): ByteArray? { assertLocked(); return memory.read() }
            override fun write(plaintext: ByteArray) { assertLocked(); memory.write(plaintext) }
        }
        val first = TwitchCatalogGrantStore(guarded, id, file, { 1_000_000L })
        val other = TwitchCatalogGrantStore(guarded, id, file, { 1_000_000L }); val old = connect(first)
        val workers = Executors.newFixedThreadPool(2); val entered = CountDownLatch(1); val release = CountDownLatch(1)
        try {
            val one = workers.submit<TwitchCatalogStoredGrant?> {
                first.refresh(old) { assertLocked(); entered.countDown(); check(release.await(5, TimeUnit.SECONDS)); replacement("new", "new-refresh") }
            }
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            val two = workers.submit<TwitchCatalogStoredGrant?> { other.refresh(old) { error("Already spent by another controller") } }
            release.countDown()
            assertNotNull(one.get(5, TimeUnit.SECONDS)); assertNull(two.get(5, TimeUnit.SECONDS))
            RandomAccessFile(file, "rw").use { handle -> handle.channel.tryLock().use { assertNotNull(it) } }
        } finally { release.countDown(); workers.shutdownNow() }
    }

    @Test fun aSignInChangesNothingBeforeItsPairAndAnOwnerChangeFailureOrForgetKeepsTheSavedOne() {
        val memory = Memory(); val grantStore = store(memory); val old = connect(grantStore)
        val bytes = memory.bytes!!.copyOf(); val writes = memory.writes
        val attempt = grantStore.beginConnection()
        assertTrue(grantStore.isStoredCurrent(old))
        assertNull(grantStore.commitConnection(attempt, replacement("new", "new-refresh")) { false })
        memory.failWrite = true
        assertThrows(TwitchCatalogStoreException::class.java) {
            grantStore.commitConnection(attempt, replacement("new", "new-refresh"))
        }
        memory.failWrite = false
        assertEquals(writes, memory.writes); assertArrayEquals(bytes, memory.bytes)
        assertTrue(grantStore.isStoredCurrent(old)); assertNull(grantStore.retiringAccessToken())
        // The accepted one replaces it in one write and keeps its token for revocation.
        val next = grantStore.commitConnection(attempt, replacement("new", "new-refresh"))!!
        assertEquals(writes + 1, memory.writes)
        assertFalse(grantStore.isRevisionCurrent(old.revision)); assertTrue(grantStore.isStoredCurrent(next))
        assertEquals("fixture-access", grantStore.retiringAccessToken())
        val late = grantStore.beginConnection(); grantStore.forget()
        assertNull(grantStore.commitConnection(late, replacement("late", "late-refresh")))
        assertEquals(TwitchCatalogGrantState.CLEARED, grantStore.read()!!.state)
    }

    @Test fun aForgetAcceptedWhileASignInIsSavedClearsTheNewPair() {
        val memory = Memory(); val id = UUID.randomUUID().toString(); val first = store(memory, id)
        val old = connect(first)
        val entered = CountDownLatch(1); val release = CountDownLatch(1)
        val delayed = object : PrivateSecretStore {
            override fun read() = memory.read()
            override fun write(plaintext: ByteArray) {
                entered.countDown(); check(release.await(5, TimeUnit.SECONDS)); memory.write(plaintext)
            }
        }
        val connecting = store(delayed, id); val attempt = connecting.beginConnection()
        val workers = Executors.newFixedThreadPool(2)
        try {
            val saving = workers.submit<TwitchCatalogStoredGrant?> { connecting.commitConnection(attempt, replacement("new", "new-refresh")) }
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            val revision = first.invalidate()
            val forgetting = workers.submit<Boolean> { first.forget(revision, old.generation) }
            release.countDown()
            assertNull(saving.get(5, TimeUnit.SECONDS)); assertTrue(forgetting.get(5, TimeUnit.SECONDS))
            assertEquals(TwitchCatalogGrantState.CLEARED, first.read()!!.state)
        } finally { release.countDown(); workers.shutdownNow() }
    }

    @Test fun anotherProcessesForgetOrAccountEndsASignInAndItsRefreshDoesNot() {
        for (change in 0..2) {
            val memory = Memory(); val id = UUID.randomUUID().toString(); val first = store(memory, id)
            connect(first); val attempt = first.beginConnection()
            val bindings = TwitchCatalogGrantStore::class.java.getDeclaredField("sharedBindings").apply { isAccessible = true }
                .get(null) as java.util.concurrent.ConcurrentHashMap<*, *>
            bindings.remove(id)
            val other = store(memory, id)
            when (change) {
                0 -> other.forget()
                1 -> connect(other, replacement(user = "456"))
                else -> assertNotNull(other.refresh(other.read()!!) { replacement("rotated", "rotated-refresh") })
            }
            val bytes = memory.bytes!!.copyOf()
            val saved = first.commitConnection(attempt, replacement("new", "new-refresh"))
            if (change < 2) { assertNull(saved); assertArrayEquals(bytes, memory.bytes) }
            else { assertEquals("new", first.read()!!.credentials!!.accessToken); assertEquals("rotated", first.retiringAccessToken()) }
        }
    }

    @Test fun failedClearPersistsNoSecretIntentAndRestartCannotValidateOrConnectUntilRetry() {
        val file = temporary.newFile("durable-clear.lock"); val memory = Memory(); val id = UUID.randomUUID().toString()
        val first = TwitchCatalogGrantStore(memory, id, file, { 1_000_000L }); val old = connect(first)
        memory.failWrite = true
        assertThrows(TwitchCatalogStoreException::class.java) { first.forget() }
        val marker = java.io.File(file.parentFile, "${file.name}.forget-pending")
        assertTrue(marker.exists()); assertEquals(4, marker.length())
        assertFalse(String(marker.readBytes(), Charsets.ISO_8859_1).contains("fixture"))
        // Model process death: discard only this binding's in-memory signals.
        val bindings = TwitchCatalogGrantStore::class.java.getDeclaredField("sharedBindings").apply { isAccessible = true }
            .get(null) as java.util.concurrent.ConcurrentHashMap<*, *>
        bindings.remove(id)
        val restarted = TwitchCatalogGrantStore(memory, id, file, { 1_000_000L })
        val read = assertThrows(TwitchCatalogStoreException::class.java) { restarted.read() }
        assertEquals(TwitchCatalogStoreFailure.STORAGE, read.failure)
        assertThrows(TwitchCatalogStoreException::class.java) { restarted.beginConnection() }
        assertThrows(TwitchCatalogStoreException::class.java) { restarted.refresh(old) { error("Pending clear denies refresh") } }
        memory.failWrite = false
        assertTrue(restarted.forget())
        assertFalse(marker.exists()); assertEquals(TwitchCatalogGrantState.CLEARED, restarted.read()!!.state)
        assertNotNull(restarted.beginConnection())
    }

    @Test fun staleAcceptedClearCannotEraseNewDurableGenerationEvenWithIndependentProcessRevision() {
        val memory = Memory(); val id = UUID.randomUUID().toString(); val first = store(memory, id)
        val old = connect(first); val expectedRevision = first.invalidate()
        // Another process shares the encrypted record, but no in-memory revision.
        val bindings = TwitchCatalogGrantStore::class.java.getDeclaredField("sharedBindings").apply { isAccessible = true }
            .get(null) as java.util.concurrent.ConcurrentHashMap<*, *>
        bindings.remove(id)
        val other = store(memory, id); val newer = connect(other, replacement(user = "456"))
        assertFalse(first.forget(expectedRevision, old.generation))
        assertEquals(newer.generation, other.read()!!.generation)
        assertEquals("456", other.read()!!.userId)
    }

    @Test fun oldClearIntentMayFinishDurabilityAfterPairWasAlreadyReplacedWithEmptyTombstone() {
        val memory = Memory(); val id = UUID.randomUUID().toString(); val first = store(memory, id)
        val old = connect(first); val expectedRevision = first.invalidate()
        val bindings = TwitchCatalogGrantStore::class.java.getDeclaredField("sharedBindings").apply { isAccessible = true }
            .get(null) as java.util.concurrent.ConcurrentHashMap<*, *>
        bindings.remove(id)
        val other = store(memory, id)
        other.forget()
        assertEquals(TwitchCatalogGrantState.CLEARED, other.read()!!.state)
        // Equivalent to a committed tombstone followed by failed marker-removal
        // directory sync: the known old identity must still allow empty Retry.
        assertTrue(first.forget(expectedRevision, old.generation))
        assertEquals(TwitchCatalogGrantState.CLEARED, first.read()!!.state)
        assertNull(first.read()!!.credentials)
    }

    @Test fun admissionDecryptsAnUnchangedRecordOnlyOnce() {
        val memory = RevisionedMemory(); val grantStore = store(memory)
        val ready = connect(grantStore)
        val before = memory.decrypts
        repeat(50) { assertTrue(grantStore.isStoredCurrent(ready)); assertTrue(grantStore.isStoredPairCurrent(ready)) }
        assertEquals(1, memory.decrypts - before)
    }

    @Test fun anotherProcessesWriteIsSeenOnTheNextAdmission() {
        val memory = RevisionedMemory(); val id = UUID.randomUUID().toString(); val grantStore = store(memory, id)
        val ready = connect(grantStore)
        assertTrue(grantStore.isStoredCurrent(ready))
        // Written behind this process's back, so its local revision is unchanged.
        memory.bytes = clearedRecord(id)
        assertFalse(grantStore.isStoredCurrent(ready)); assertFalse(grantStore.isStoredPairCurrent(ready))
        memory.bytes = null
        assertFalse(grantStore.isStoredCurrent(ready))
    }

    @Test fun reusedSummariesStillExpireByTheClock() {
        val memory = RevisionedMemory(); var now = 1_000_000L
        val grantStore = TwitchCatalogGrantStore(memory, UUID.randomUUID().toString(), wallMs = { now })
        val ready = connect(grantStore, replacement(lifetime = 60_000L))
        assertTrue(grantStore.isStoredCurrent(ready))
        val decrypts = memory.decrypts
        now += 60_000L
        assertFalse(grantStore.isStoredCurrent(ready))
        now = 999_999L // A clock rolled back before the save is refused too.
        assertFalse(grantStore.isStoredCurrent(ready))
        assertEquals(decrypts, memory.decrypts)
    }

    @Test fun admissionFailsClosedWhenTheRevisionCannotBeReadOrAClearIsPending() {
        val memory = RevisionedMemory(); val lock = temporary.newFile("grant.lock")
        val grantStore = TwitchCatalogGrantStore(memory, UUID.randomUUID().toString(), lock, wallMs = { 1_000_000L })
        val ready = connect(grantStore)
        assertTrue(grantStore.isStoredCurrent(ready))
        memory.failRevision = true
        assertEquals(TwitchCatalogStoreFailure.STORAGE,
            assertThrows(TwitchCatalogStoreException::class.java) { grantStore.isStoredCurrent(ready) }.failure)
        memory.failRevision = false
        assertTrue(grantStore.isStoredCurrent(ready))
        java.io.File(lock.parentFile, "grant.lock.forget-pending").writeBytes(byteArrayOf(0, 0, 0, 1))
        assertEquals(TwitchCatalogStoreFailure.STORAGE,
            assertThrows(TwitchCatalogStoreException::class.java) { grantStore.isStoredCurrent(ready) }.failure)
    }

    @Test fun anInvalidatedRevisionRefusesBeforeAnyRead() {
        val memory = RevisionedMemory(); val grantStore = store(memory)
        val ready = connect(grantStore)
        assertTrue(grantStore.isStoredCurrent(ready))
        grantStore.invalidate()
        assertFalse(grantStore.isStoredCurrent(ready))
    }
}
