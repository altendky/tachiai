package net.fstab.tachiai.feature.connections

import net.fstab.tachiai.core.CatalogBroadcastTimes
import net.fstab.tachiai.model.Intent
import net.fstab.tachiai.model.ProviderDataTitle
import net.fstab.tachiai.model.RecordException
import net.fstab.tachiai.model.Resource
import net.fstab.tachiai.model.StreamReplayLength
import net.fstab.tachiai.model.providerDataListed
import net.fstab.tachiai.model.providerDataRecords
import net.fstab.tachiai.model.providerDataReplayLengths
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.presentation.*
import net.fstab.tachiai.provider.catalog.*
import org.junit.Assert.*
import org.junit.Test

// The provider-data file (#1995): synthetic reads through the model's store,
// merge and document. The rules are the model's (conformance/model/provider-data/).
class ProviderDataFileTest {
    private class Memory : PrivateSecretStore {
        var bytes: ByteArray? = null
        var writes = 0
        override fun read(): ByteArray? = bytes?.copyOf()
        override fun write(plaintext: ByteArray) { bytes = plaintext.copyOf(); writes++ }
    }
    private val instance = defaultProviderInstances().single { it.service == PrototypeService.ABEMA }
    private val provider = ProviderId("abema")
    private val day15 = CatalogEntry(CatalogResource(provider, "slot", "sumo/day15", CatalogIntent.BROADCAST), "Day 15",
        CatalogAvailability.AVAILABLE, durationSeconds = 17_100)
    private var now = 1_800_000_000_000L
    private val day = 86_400_000L
    private fun file(memory: Memory) = ProviderDataFile(memory) { now }
    private fun listed(entry: CatalogEntry) = providerDataListed(entry.providerData(instance.id), now)
    private fun title(data: ProviderDataFile) = (providerDataRecords(data.state.value).single().title as ProviderDataTitle.Present).value

    @Test fun anAbsentOrUnreadableRecordLoadsAsEmptyAndTheNextSaveReplacesIt() {
        val memory = Memory()
        assertTrue(providerDataRecords(file(memory).load()).isEmpty())
        memory.bytes = "not a provider-data document".toByteArray()
        val data = file(memory)
        assertTrue(providerDataRecords(data.load()).isEmpty())
        assertEquals(0, memory.writes)
        data.merge(listOf(listed(day15))) {}
        val reopened = file(memory)
        reopened.load()
        assertEquals("Day 15", title(reopened))
    }

    @Test fun aMergeIsSavedAndPublishedThenHandedOnAndReadBackByAnotherFile() {
        val memory = Memory()
        val first = file(memory)
        val merged = first.merge(listOf(listed(day15))) { it }
        assertSame(merged, first.state.value)
        assertEquals(1, memory.writes)
        assertEquals("Day 15", title(first))
        val other = file(memory)
        assertTrue(providerDataRecords(other.state.value).isEmpty())
        assertEquals(providerDataRecords(merged), providerDataRecords(other.load()))
        assertEquals(providerDataRecords(merged), providerDataRecords(other.state.value))
    }

    @Test fun loadingDropsRecordsUnreadForThirtyDaysWithoutWriting() {
        val memory = Memory()
        val data = file(memory)
        val day14 = day15.copy(resource = day15.resource.copy(identity = "sumo/day14"), title = "Day 14")
        data.merge(listOf(listed(day14))) {}
        now += day
        data.merge(listOf(listed(day15))) {}
        val writes = memory.writes
        now += 29 * day
        assertEquals(listOf(day15.resource.model()), providerDataRecords(file(memory).load()).map { it.resource })
        assertEquals(writes, memory.writes)
        now += day
        assertTrue(providerDataRecords(file(memory).load()).isEmpty())
    }

    @Test fun aBatchTheModelRefusesChangesNothing() {
        val memory = Memory()
        val data = file(memory)
        data.merge(listOf(listed(day15))) {}
        val writes = memory.writes
        val stored = data.state.value
        // Only a broadcast has a replay length.
        val refused = providerDataReplayLengths(instance.id, listOf(StreamReplayLength(Resource("channel", "abema-news",
            Intent.Channel), 60)), now)
        assertThrows(RecordException::class.java) { data.merge(listOf(listed(day15.copy(title = "Other"))) + refused) {} }
        assertEquals(writes, memory.writes)
        assertSame(stored, data.state.value)
    }

    @Test fun savedStreamsTakeTheStoresNewerReadsAndRowsOnScreenTheSame() {
        val streams = Memory()
        val store = ConfiguredSourceStore(streams, instance.id, provider)
        val saved = store.add(day15) { emptyList() }.single()
        val data = file(Memory())
        val writes = streams.writes
        // A listing that states no availability or length reads only the title.
        val listing = day15.copy(title = "Day 15 (final)", availability = CatalogAvailability.UNKNOWN, durationSeconds = null)
        val renamed = data.merge(listOf(listed(listing))) { store.mergeProviderData(it) }
        val expected = listOf(saved.copy(entry = saved.entry.copy(title = "Day 15 (final)")))
        assertEquals(expected, renamed)
        assertEquals(expected, store.read())
        assertEquals(writes + 1, streams.writes)
        // Nothing newer: nothing is written.
        assertNull(store.mergeProviderData(data.state.value))
        assertEquals(writes + 1, streams.writes)
        // Rows already on screen take the same reads without a read or write.
        assertEquals(expected, store.withProviderData(listOf(saved), data.state.value))
        assertNull(store.withProviderData(expected, data.state.value))
        // A list never stored stays unwritten.
        val empty = Memory()
        assertNull(ConfiguredSourceStore(empty, instance.id, provider).mergeProviderData(data.state.value))
        assertEquals(0, empty.writes)
    }

    // A schedule slot's listed times reach the model, whose rule reads their
    // start as the scheduled start (#2028).
    @Test fun aScheduleSlotsStartReachesItsSavedStream() {
        val store = ConfiguredSourceStore(Memory(), instance.id, provider)
        val saved = store.add(day15) { emptyList() }.single()
        val start = now + 3_600_000
        val listing = day15.copy(broadcastTimes = CatalogBroadcastTimes(start, start + 17_100_000))
        val merged = file(Memory()).merge(listOf(listed(listing))) { store.mergeProviderData(it) }
        assertEquals(listOf(saved.copy(entry = saved.entry.copy(scheduledStartEpochMs = start))), merged)
    }
}
