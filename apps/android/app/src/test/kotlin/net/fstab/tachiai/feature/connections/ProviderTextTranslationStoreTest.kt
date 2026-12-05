package net.fstab.tachiai.feature.connections

import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.io.IOException
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.presentation.ProviderInstance
import net.fstab.tachiai.presentation.ProviderSourceLanguage
import net.fstab.tachiai.presentation.ProviderTextTranslationSettings
import net.fstab.tachiai.presentation.PrototypeService
import org.junit.Assert.*
import org.junit.Test

class ProviderTextTranslationStoreTest {
    private class Memory : PrivateSecretStore {
        var bytes: ByteArray? = null
        var writes = 0
        var failWrite = false
        override fun read(): ByteArray? = bytes?.copyOf()
        override fun write(plaintext: ByteArray) {
            if (failWrite) throw IOException("Synthetic private storage detail")
            bytes = plaintext.copyOf(); writes++
        }
        override fun delete() { bytes = null }
    }
    private val id = "12345678-1234-1234-1234-123456789abc"
    // A store over Android's binary record, which it migrates to the shared model's document (#991).
    private fun legacyStore(bytes: ByteArray, memory: Memory = Memory()) =
        ProviderTextTranslationStore(memory, legacy = LegacyMemory(bytes))
    private fun document(memory: Memory) = String(checkNotNull(memory.bytes), Charsets.UTF_8)

    @Test fun missingRecordIsOffAndRoundTripKeepsChoices() {
        val memory = Memory(); val store = ProviderTextTranslationStore(memory)
        assertEquals(ProviderTextTranslationSettings(), store.read()); assertEquals(0, memory.writes)
        val saved = store.update { it.copy(sourceLanguages = mapOf(id to ProviderSourceLanguage.AUTO), providerTextInstances = setOf(id)) }
        assertEquals(saved, store.read())
        assertTrue(store.read().providerText(id))
        assertEquals(1, memory.writes)
        assertTrue(document(memory).startsWith("{\"format\":\"tachiai-text-settings\""))
    }

    @Test fun legacyRecordMigratesOnceAndIsDeleted() {
        val settings = ProviderTextTranslationSettings(mapOf(id to ProviderSourceLanguage("ja")), setOf(id), setOf(id))
        val legacy = LegacyMemory(legacyTextSettings(settings)); val memory = Memory()
        assertEquals(settings, ProviderTextTranslationStore(memory, legacy = legacy).read())
        assertNull(legacy.bytes); assertEquals(1, legacy.deletes); assertEquals(1, memory.writes)
        assertEquals(settings, ProviderTextTranslationStore(memory, legacy = legacy).read())
        assertEquals(1, memory.writes)
    }

    @Test fun failedWriteKeepsPreviousRecord() {
        val memory = Memory(); val store = ProviderTextTranslationStore(memory)
        store.update { it.copy(providerTextInstances = setOf(id)) }
        memory.failWrite = true
        assertThrows(IOException::class.java) { store.update { it.copy(providerTextInstances = emptySet()) } }
        assertTrue(store.read().providerText(id))
    }

    @Test fun malformedRecordsAreRejected() {
        fun encoded(version: Int = 1, tag: String = "ja", duplicate: Boolean = false, trailing: Boolean = false) =
            ByteArrayOutputStream().also { output -> DataOutputStream(output).use { data ->
                data.writeInt(version); data.writeBoolean(true); data.writeInt(if (duplicate) 2 else 1)
                repeat(if (duplicate) 2 else 1) { data.writeUTF(id); data.writeUTF(tag) }
                if (trailing) data.writeByte(0)
            } }.toByteArray()
        val store = legacyStore(encoded())
        assertEquals(ProviderSourceLanguage("ja"), store.read().sourceLanguages[id])
        // Version 1 records (before #664) read with no text-in-video choices; a
        // version 2 record without its text-in-video list is truncated.
        assertEquals(emptySet<String>(), store.read().frameTextInstances)
        // A record that cannot be migrated stays untouched and nothing replaces it.
        listOf(encoded(version = 2), encoded(version = 3), encoded(version = 4), encoded(tag = "xx"), encoded(duplicate = true),
            encoded(trailing = true)).forEach { bytes ->
            val legacy = LegacyMemory(bytes.copyOf()); val memory = Memory()
            val broken = ProviderTextTranslationStore(memory, legacy = legacy)
            assertThrows(Exception::class.java) { broken.read() }
            assertThrows(Exception::class.java) { broken.update { it.copy(providerTextInstances = emptySet()) } }
            assertArrayEquals(bytes, legacy.bytes); assertNull(memory.bytes); assertEquals(0, memory.writes)
        }
    }

    @Test fun globalSwitchRecordsReadCleanlyWithEveryProviderOff() {
        // Versions 1 and 2 (#643, #664) held one global Translate provider text
        // switch. It is dropped (#765): every provider starts off and the other
        // choices are kept.
        val other = "12345678-1234-1234-1234-123456789abd"
        fun global(version: Int) = ByteArrayOutputStream().also { output -> DataOutputStream(output).use { data ->
            data.writeInt(version); data.writeBoolean(true); data.writeInt(1); data.writeUTF(id); data.writeUTF("ko")
            if (version == 2) { data.writeInt(1); data.writeUTF(other) }
        } }.toByteArray()
        listOf(1, 2).forEach { version ->
            val memory = Memory(); val store = legacyStore(global(version), memory)
            val read = store.read()
            assertEquals(emptySet<String>(), read.providerTextInstances)
            assertFalse(read.providerText(id)); assertFalse(read.providerText(other))
            assertEquals(mapOf(id to ProviderSourceLanguage("ko")), read.sourceLanguages)
            assertEquals(if (version == 2) setOf(other) else emptySet<String>(), read.frameTextInstances)
            // The migration wrote the document without the global switch.
            assertEquals(1, memory.writes)
            assertTrue(document(memory).startsWith("{\"format\":\"tachiai-text-settings\""))
            store.update { it.withProviderText(ProviderInstance(other, PrototypeService.ABEMA, "ABEMA"), true, setOf(id, other)) }
            assertEquals(setOf(other), store.read().providerTextInstances)
            assertEquals(read.sourceLanguages, store.read().sourceLanguages)
        }
    }

    @Test fun textInVideoChoicesRoundTripAndMalformedListsAreRejected() {
        val memory = Memory(); val store = ProviderTextTranslationStore(memory)
        val saved = store.update { it.copy(frameTextInstances = setOf(id)) }
        assertEquals(saved, store.read())
        assertTrue(store.read().frameText(id))
        assertFalse(store.read().providerText(id))
        fun encoded(vararg ids: String) = ByteArrayOutputStream().also { output -> DataOutputStream(output).use { data ->
            data.writeInt(2); data.writeBoolean(false); data.writeInt(0)
            data.writeInt(ids.size); ids.forEach(data::writeUTF)
        } }.toByteArray()
        fun current(frame: List<String>, providerText: List<String>?) = ByteArrayOutputStream().also { output ->
            DataOutputStream(output).use { data ->
                data.writeInt(3); data.writeInt(0)
                data.writeInt(frame.size); frame.forEach(data::writeUTF)
                providerText?.let { data.writeInt(it.size); it.forEach(data::writeUTF) }
            } }.toByteArray()
        legacyStore(current(listOf(id), listOf(id))).let { assertTrue(it.read().frameText(id)); assertTrue(it.read().providerText(id)) }
        // Version 3 has no global switch and requires its provider-text list.
        listOf(encoded(id, id), encoded("not-an-instance"), current(listOf(id), null), current(emptyList(), listOf(id, id)),
            current(emptyList(), listOf("not-an-instance"))).forEach {
            assertThrows(Exception::class.java) { legacyStore(it).read() }
        }
    }
}
