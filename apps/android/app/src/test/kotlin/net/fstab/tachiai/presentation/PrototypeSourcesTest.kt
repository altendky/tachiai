package net.fstab.tachiai.presentation

import org.junit.Assert.*
import org.junit.Test

class PrototypeSourcesTest {
    @Test fun `catalogue has live and replay for each initial service`() {
        for (service in PrototypeSource.entries.map { it.service }.distinct()) {
            assertEquals(PrototypePlaybackKind.entries.toSet(),
                PrototypeSource.entries.filter { it.service == service }.map { it.kind }.toSet())
        }
        val twitch = PrototypeSource.entries.filter { it.service == PrototypeService.TWITCH }
        assertTrue(twitch.all { !it.resourceId.isNullOrBlank() })
        assertEquals(twitch.size, twitch.map { it.resourceId }.toSet().size)
    }
}
