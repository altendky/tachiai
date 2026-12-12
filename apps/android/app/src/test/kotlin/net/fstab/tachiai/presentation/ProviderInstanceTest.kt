package net.fstab.tachiai.presentation

import org.junit.Assert.*
import org.junit.Test

class ProviderInstanceTest {
    private val other = ProviderInstance("12345678-1234-1234-1234-123456789abc", PrototypeService.TWITCH, "Twitch 2")
    @Test fun oldEnumSelectionsBindDeterministicDefaults() {
        val initial = PrototypeSelection()
        assertEquals(defaultProviderInstanceId(PrototypeService.ABEMA), initial.aInstanceId)
        assertEquals(defaultProviderInstanceId(PrototypeService.TWITCH), initial.bInstanceId)
    }
    @Test fun instanceIdsMustBeCanonicalAndKeepReservedServices() {
        assertThrows(IllegalArgumentException::class.java) { other.copy(id = "../grant") }
        assertThrows(IllegalArgumentException::class.java) { other.copy(id = defaultProviderInstanceId(PrototypeService.ABEMA)) }
    }
}
