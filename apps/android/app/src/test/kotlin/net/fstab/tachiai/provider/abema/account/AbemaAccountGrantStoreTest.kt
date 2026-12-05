package net.fstab.tachiai.provider.abema.account

import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.util.UUID
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import org.junit.Assert.*
import org.junit.Test

// The legacy abema-account-<id> record migrates once to the shared-model grant
// (#991): generation, acceptance and expiry are kept exactly, because the
// renewal ledger refers to the generation.
class AbemaAccountGrantStoreTest {
    private class Legacy(var bytes: ByteArray?) : PrivateSecretStore {
        var writes = 0
        var failDelete = false
        override fun read() = bytes?.copyOf()
        override fun write(plaintext: ByteArray) { writes++; bytes = plaintext.copyOf() }
        override fun delete() { if (failDelete) error("fixture storage failure"); bytes = null }
    }

    private val token = fixtureAccountToken()

    private fun legacyRecord(instance: String, present: Boolean = true, version: Int = 1, trailing: Boolean = false) =
        ByteArrayOutputStream().also { buffer ->
            DataOutputStream(buffer).use { out ->
                out.writeInt(version); out.writeUTF(instance); out.writeBoolean(present)
                if (present) {
                    out.writeUTF("intended-account"); out.writeUTF(token)
                    out.writeLong(2_000_000); out.writeLong(1_000_000); out.writeLong(41)
                }
                if (trailing) out.writeByte(0)
            }
        }.toByteArray()

    @Test fun legacyAccountMigratesWithItsGenerationAndIsDeletedOnlyAfterVerification() {
        val instance = UUID.randomUUID().toString()
        val storage = MemoryAbemaAccountStorage(); val legacy = Legacy(legacyRecord(instance))
        val store = AbemaAccountGrantStore(instance, storage, legacy)
        val account = store.read()!!
        assertEquals("intended-account", account.grant.userId); assertEquals(token, account.grant.bearer)
        assertEquals(2_000_000L, account.grant.expiresAtMs); assertEquals(1_000_000L, account.acceptedWallMs)
        assertEquals(41L, account.generation)
        assertNull(legacy.bytes); assertEquals(0, legacy.writes)
        val migrated = storage.bytes!!.copyOf()
        assertTrue(String(migrated, Charsets.UTF_8).startsWith("{\"format\":\"tachiai-abema-grant\""))
        // A later process reads the shared-model record unchanged.
        val again = AbemaAccountGrantStore(instance, storage, Legacy(null)).read()!!
        assertEquals(41L, again.generation); assertArrayEquals(migrated, storage.bytes)
        // A renewal continues the migrated generation.
        val next = decodedAbemaGrant(fixtureAccountToken(expiry = "3000"), "intended-account", 1_500_000)
        assertEquals(42L, store.replace(next, 1_500_000, store.revision()) { true }.generation)
        assertEquals(42L, store.read()!!.generation)
    }

    @Test fun legacyEmptyRecordMigratesToNoAccount() {
        val instance = UUID.randomUUID().toString()
        val storage = MemoryAbemaAccountStorage(); val legacy = Legacy(legacyRecord(instance, present = false))
        assertNull(AbemaAccountGrantStore(instance, storage, legacy).read())
        assertNull(legacy.bytes); assertNotNull(storage.bytes)
    }

    // An unmigratable record is left untouched and reads as a storage failure;
    // nothing is reset (#991 Q9).
    @Test fun unmigratableLegacyRecordIsUntouchedAndUnreadable() {
        val instance = UUID.randomUUID().toString()
        for (record in listOf(legacyRecord(instance, version = 2), legacyRecord(instance, trailing = true),
            legacyRecord(UUID.randomUUID().toString()), byteArrayOf())) {
            val storage = MemoryAbemaAccountStorage(); val legacy = Legacy(record.copyOf())
            val store = AbemaAccountGrantStore(instance, storage, legacy)
            val error = assertThrows(AbemaAccountException::class.java) { store.read() }
            assertEquals(AbemaAccountFailure.STORAGE_FAILED, error.category)
            assertArrayEquals(record, legacy.bytes); assertNull(storage.bytes)
        }
    }

    // Forget and instance removal write the empty record without reading, so
    // they retire a legacy record no read has migrated since the upgrade,
    // including one the model cannot migrate.
    @Test fun forgetBeforeAnyReadSupersedesTheLegacyRecord() {
        for (unmigratable in listOf(false, true)) {
            val instance = UUID.randomUUID().toString()
            val storage = MemoryAbemaAccountStorage()
            val legacy = Legacy(if (unmigratable) byteArrayOf(9) else legacyRecord(instance))
            val store = AbemaAccountGrantStore(instance, storage, legacy)
            store.forget()
            assertNull(legacy.bytes); assertFalse(storage.pending)
            assertFalse(String(storage.bytes!!, Charsets.UTF_8).contains(token))
            assertNull(store.read())
        }
    }

    @Test fun instanceRemovalBeforeAnyReadDeletesTheLegacyRecord() {
        val instance = UUID.randomUUID().toString()
        val storage = MemoryAbemaAccountStorage(); val legacy = Legacy(legacyRecord(instance))
        val store = AbemaAccountGrantStore(instance, storage, legacy)
        var failures = 0
        AbemaAccountInstanceRemoval(instance, store, AbemaEmailGrantInbox({ 100 }, { 1_000_000 }), { it.run() },
            {}, { failures++ }).remove()
        assertEquals(0, failures); assertNull(legacy.bytes)
        assertFalse(String(storage.bytes!!, Charsets.UTF_8).contains(token))
        assertNull(AbemaAccountGrantStore(instance, storage).read())
    }

    // A legacy record Forget could not delete keeps the pending marker, so no
    // account is admitted; a retried Forget deletes it.
    @Test fun aLegacyRecordForgetCouldNotDeleteKeepsForgetPending() {
        val instance = UUID.randomUUID().toString()
        val storage = MemoryAbemaAccountStorage()
        val legacy = Legacy(legacyRecord(instance)).apply { failDelete = true }
        val store = AbemaAccountGrantStore(instance, storage, legacy)
        assertEquals(AbemaAccountFailure.STORAGE_FAILED,
            assertThrows(AbemaAccountException::class.java) { store.forget() }.category)
        assertTrue(storage.pending); assertNotNull(legacy.bytes)
        assertNull(AbemaAccountGrantStore(instance, storage, legacy).read())
        legacy.failDelete = false
        store.forget()
        assertNull(legacy.bytes); assertFalse(storage.pending); assertNull(store.read())
    }
}
