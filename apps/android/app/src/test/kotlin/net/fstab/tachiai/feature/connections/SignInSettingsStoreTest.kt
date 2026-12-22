package net.fstab.tachiai.feature.connections

import net.fstab.tachiai.platform.storage.PrivateSecretStore
import org.junit.Assert.*
import org.junit.Test

// The sign-in header's Translate checkbox (#1936): off the first time, then as
// the device last left it.
class SignInSettingsStoreTest {
    private class Memory(var bytes: ByteArray? = null) : PrivateSecretStore {
        override fun read(): ByteArray? = bytes?.copyOf()
        override fun write(plaintext: ByteArray) { bytes = plaintext.copyOf() }
        override fun delete() { bytes = null }
    }

    @Test fun offTheFirstTimeThenRemembered() {
        val memory = Memory()
        val store = SignInSettingsStore(memory)
        assertFalse(store.translate())
        assertNull(memory.bytes)
        store.setTranslate(true)
        assertTrue(SignInSettingsStore(memory).translate())
        assertEquals("""{"format":"tachiai-sign-in-settings","schema":{"major":1,"minor":0},"translate":true}""",
            String(checkNotNull(memory.bytes), Charsets.UTF_8))
        store.setTranslate(false)
        assertFalse(SignInSettingsStore(memory).translate())
    }

    @Test fun aLaterVersionsFieldsAreKept() {
        val memory = Memory("""{"format":"tachiai-sign-in-settings","schema":{"major":1,"minor":2},"later":[1]}""".toByteArray())
        val store = SignInSettingsStore(memory)
        assertFalse(store.translate())
        store.setTranslate(true)
        assertEquals("""{"format":"tachiai-sign-in-settings","schema":{"major":1,"minor":2},"translate":true,"later":[1]}""",
            String(checkNotNull(memory.bytes), Charsets.UTF_8))
    }
}
