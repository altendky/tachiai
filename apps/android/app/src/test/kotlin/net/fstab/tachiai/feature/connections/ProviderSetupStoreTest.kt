package net.fstab.tachiai.feature.connections

import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.io.RandomAccessFile
import java.nio.channels.OverlappingFileLockException
import net.fstab.tachiai.model.MigrationException
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.presentation.*
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

// The legacy `provider-setup` record is only read: with `source-setup` it is
// the provider registry's legacy view, built by the shared model (#991).
class ProviderSetupStoreTest {
    @get:Rule val temporary = TemporaryFolder()
    private class Memory : PrivateSecretStore {
        var bytes: ByteArray? = null
        override fun read() = bytes?.copyOf()
        override fun write(plaintext: ByteArray) { bytes = plaintext.copyOf() }
    }
    private val japan = SourceRouteChoice(SourceRouteMode.SAVED_CONNECTION, "12345678-1234-1234-1234-123456789abc", "Proton Japan")
    private fun view(providers: ProviderSetupStore, sources: SourceSetupStore) =
        ProviderInstanceStore(Memory()).read { LegacySetups(providers.record(), sources.record()) }

    @Test fun explicitProviderRouteResolvesOnlyThatProviderAndLeavesLegacyBytesUntouched() {
        val sourceMemory = Memory(); val sources = SourceSetupStore(sourceMemory)
        sourceMemory.bytes = encodeSourceSetups(defaultSourceSetups() + mapOf(
            PrototypeSource.ABEMA_REPLAY to SourceSetup("My sumo", japan),
            PrototypeSource.TWITCH_LIVE to SourceSetup("My Twitch", feedA = SourceRouteChoice.system)))
        val originalSources = sourceMemory.bytes!!.copyOf()
        val providerMemory = Memory(); val providers = ProviderSetupStore(providerMemory)
        val pending = view(providers, sources)
        assertNull(pending.single { it.service == PrototypeService.ABEMA }.setup.route)
        assertEquals(listOf(SourceRouteChoice.system, japan), pending.single { it.service == PrototypeService.ABEMA }.setup.previousRoutes)
        assertNull(pending.single { it.service == PrototypeService.TWITCH }.setup.route)
        providerMemory.bytes = legacyProviderSetup(mapOf(PrototypeService.ABEMA to japan))
        val originalProviders = providerMemory.bytes!!.copyOf()
        val explicit = view(providers, sources)
        assertEquals(japan, explicit.single { it.service == PrototypeService.ABEMA }.setup.route)
        assertEquals(emptyList<SourceRouteChoice>(), explicit.single { it.service == PrototypeService.ABEMA }.setup.previousRoutes)
        assertNull(explicit.single { it.service == PrototypeService.TWITCH }.setup.route)
        assertArrayEquals(originalSources, sourceMemory.bytes)
        assertArrayEquals(originalProviders, providerMemory.bytes)
    }

    @Test fun corruptProviderSettingsFailTheViewAndAreNeverReplacedOrBecomeSystem() {
        val providerMemory = Memory().apply { bytes = byteArrayOf(1, 2, 3) }
        val providers = ProviderSetupStore(providerMemory)
        val sources = SourceSetupStore(Memory())
        val registry = Memory(); val store = ProviderInstanceStore(registry)
        val legacy = { LegacySetups(providers.record(), sources.record()) }
        assertThrows(MigrationException::class.java) { store.read(legacy) }
        assertThrows(MigrationException::class.java) { store.create(PrototypeService.ABEMA, legacy) }
        assertArrayEquals(byteArrayOf(1, 2, 3), providerMemory.bytes)
        assertNull(registry.bytes)
    }

    @Test fun obsoleteStreamResetPreservesProviderPreferencesAndImportedRouteSlot() {
        val importedRoutes = Memory().apply { bytes = byteArrayOf(7, 8, 9) }
        val providerMemory = Memory().apply {
            bytes = legacyProviderSetup(mapOf(PrototypeService.ABEMA to japan, PrototypeService.TWITCH to SourceRouteChoice.system))
        }
        val providers = ProviderSetupStore(providerMemory)
        val providerBytes = providerMemory.bytes!!.copyOf()
        val importedBytes = importedRoutes.bytes!!.copyOf()
        val obsolete = ByteArrayOutputStream().also { output -> DataOutputStream(output).use { data ->
            data.writeInt(1); data.writeInt(4)
            listOf("ABEMA_LIVE", "ABEMA_REPLAY", "TWITCH_LIVE", "TWITCH_REPLAY").forEach { identity ->
                data.writeUTF(identity); data.writeUTF("Obsolete stream")
                data.writeUTF("SYSTEM"); data.writeUTF("SOURCE_DEFAULT"); data.writeUTF("SOURCE_DEFAULT")
            }
        } }.toByteArray()
        val sourceMemory = Memory().apply { bytes = obsolete }
        val sources = SourceSetupStore(sourceMemory)
        assertThrows(ObsoleteSourceSetupException::class.java) { sources.read() }
        // The model refuses the obsolete set as Android did, with the same failure.
        assertThrows(ObsoleteSourceSetupException::class.java) { view(providers, sources) }
        sources.resetObsolete()
        val restored = view(providers, sources)
        assertEquals(japan, restored.single { it.service == PrototypeService.ABEMA }.setup.route)
        assertEquals(SourceRouteChoice.system, restored.single { it.service == PrototypeService.TWITCH }.setup.route)
        assertArrayEquals(providerBytes, providerMemory.bytes)
        assertArrayEquals(importedBytes, importedRoutes.bytes)
    }

    @Test fun fileLockProtectsTheRecordRead() {
        val file = temporary.newFile("provider.lock")
        fun assertLocked() = RandomAccessFile(file, "rw").use { handle ->
            assertThrows(OverlappingFileLockException::class.java) { handle.channel.tryLock() }
        }
        val record = legacyProviderSetup(mapOf(PrototypeService.ABEMA to japan))
        val memory = object : PrivateSecretStore {
            override fun read(): ByteArray { assertLocked(); return record.copyOf() }
            override fun write(plaintext: ByteArray) = error("The legacy record is never written")
        }
        assertArrayEquals(record, ProviderSetupStore(memory, file).record())
        RandomAccessFile(file, "rw").use { handle -> handle.channel.tryLock().use { assertNotNull(it) } }
    }
}
