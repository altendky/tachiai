package net.fstab.tachiai.platform.storage

import java.io.IOException
import javax.crypto.AEADBadTagException
import net.fstab.tachiai.model.DocumentException
import net.fstab.tachiai.model.textSettingsFromJson
import org.junit.Assert.*
import org.junit.Test

// The migration procedure shared by every model document slot (#991,
// core-data-model.md "Migration"), with a stand-in document type.
class ModelDocumentSlotTest {
    private class Store(var bytes: ByteArray? = null) : PrivateSecretStore {
        var openFailure: Throwable? = null
        override fun read() = readSealed().open()
        override fun readSealed(): SealedPrivateSecret {
            val value = bytes
            return SealedPrivateSecret(value == null, PrivateSecretRevision.of(value)) {
                openFailure?.let { throw it }; value?.copyOf()
            }
        }
        override fun revision() = PrivateSecretRevision.of(bytes)
        override fun write(plaintext: ByteArray) { bytes = plaintext.copyOf() }
        override fun delete() { bytes = null }
    }

    // A real refusal from the model, as every slot's parse throws.
    private val refused: DocumentException =
        try { textSettingsFromJson(byteArrayOf()); error("An empty document was accepted") } catch (error: DocumentException) { error }
    private val encoded = mutableListOf<ByteArray>()
    private fun slot(current: Store, legacy: Store?) = ModelDocumentSlot(current, legacy,
        { bytes -> String(bytes, Charsets.UTF_8).let { if (it.startsWith("doc:")) it.removePrefix("doc:") else throw refused } },
        { value: String -> "doc:$value".toByteArray().also { encoded += it } },
        { bytes -> "migrated ${String(bytes, Charsets.UTF_8)}" })

    @Test fun aFailureToOpenTheDocumentChangesNothing() {
        for (failure in listOf(IOException("fixture"), AEADBadTagException("fixture"), IllegalStateException("fixture"),
            OutOfMemoryError("fixture"))) {
            val current = Store("doc:newer".toByteArray()); val legacy = Store("legacy".toByteArray())
            current.openFailure = failure
            val thrown = assertThrows(Throwable::class.java) { slot(current, legacy).read() }
            assertSame(failure, thrown)
            assertEquals("doc:newer", String(current.bytes!!)); assertEquals("legacy", String(legacy.bytes!!))
            // Once the document opens, it supersedes the legacy record.
            current.openFailure = null
            assertEquals("newer", slot(current, legacy).read()); assertNull(legacy.bytes)
        }
    }

    @Test fun aDocumentTheModelRefusesIsMigratedAgainFromTheLegacyRecord() {
        val current = Store("garbage".toByteArray()); val legacy = Store("legacy".toByteArray())
        assertEquals("migrated legacy", slot(current, legacy).read())
        assertEquals("doc:migrated legacy", String(current.bytes!!)); assertNull(legacy.bytes)
    }

    @Test fun migrationZeroFillsItsEncodedPlaintext() {
        val current = Store(); val legacy = Store("legacy".toByteArray())
        assertEquals("migrated legacy", slot(current, legacy).read())
        assertTrue(encoded.isNotEmpty())
        encoded.forEach { bytes -> assertTrue(bytes.all { it == 0.toByte() }) }
    }

    @Test fun deleteLegacyRetiresAnUnreadLegacyRecord() {
        val current = Store(); val legacy = Store("legacy".toByteArray())
        val slot = slot(current, legacy)
        slot.write("cleared"); slot.deleteLegacy()
        assertNull(legacy.bytes); assertEquals("cleared", slot.read())
        slot(current, null).deleteLegacy()
    }
}
