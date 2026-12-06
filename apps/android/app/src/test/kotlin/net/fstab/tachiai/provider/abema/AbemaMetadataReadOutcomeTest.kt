package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.core.AbemaMetadataRead
import org.junit.Assert.assertEquals
import org.junit.Test

class AbemaMetadataReadOutcomeTest {
    @Test fun eachReadKeepsItsRefusalOutcomes() {
        for ((read, name) in listOf(AbemaMetadataRead.SERIES to "SERIES", AbemaMetadataRead.EPISODE to "EPISODE",
                AbemaMetadataRead.SLOT to "SLOT", AbemaMetadataRead.SCHEDULE to "SCHEDULE", AbemaMetadataRead.SEARCH to "SEARCH")) {
            assertEquals("NOT_FOUND", abemaMetadataReadOutcome(read, "GUEST_${name}_HTTP_404"))
            assertEquals("NOT_FOUND", abemaMetadataReadOutcome(read, "GUEST_${name}_HTTP_410"))
            assertEquals("RATE_LIMITED", abemaMetadataReadOutcome(read, "GUEST_${name}_HTTP_429"))
            for (other in listOf("401", "403", "3XX", "4XX", "5XX", "OTHER"))
                assertEquals("TEMPORARY", abemaMetadataReadOutcome(read, "GUEST_${name}_HTTP_$other"))
            assertEquals("TEMPORARY", abemaMetadataReadOutcome(read, "GUEST_${name}_RESPONSE"))
            assertEquals("TEMPORARY", abemaMetadataReadOutcome(read, "GUEST_${name}_TIMEOUT"))
        }
        assertEquals("TEMPORARY", abemaMetadataReadOutcome(AbemaMetadataRead.REPLAY_LENGTHS, "GUEST_REPLAY_HTTP_404"))
        assertEquals("TEMPORARY", abemaMetadataReadOutcome(AbemaMetadataRead.REPLAY_LENGTHS, "GUEST_REPLAY_HTTP_410"))
        assertEquals("RATE_LIMITED", abemaMetadataReadOutcome(AbemaMetadataRead.REPLAY_LENGTHS, "GUEST_REPLAY_HTTP_429"))
    }

    @Test fun anotherReadsRefusalIsTemporary() {
        assertEquals("TEMPORARY", abemaMetadataReadOutcome(AbemaMetadataRead.SLOT, "GUEST_EPISODE_HTTP_404"))
        assertEquals("TEMPORARY", abemaMetadataReadOutcome(AbemaMetadataRead.EPISODE, "GUEST_SLOT_HTTP_429"))
        assertEquals("TEMPORARY", abemaMetadataReadOutcome(AbemaMetadataRead.SEARCH, "GUEST_SERIES_HTTP_404"))
        assertEquals("TEMPORARY", abemaMetadataReadOutcome(AbemaMetadataRead.SERIES, "GUEST_HTTP"))
    }
}
