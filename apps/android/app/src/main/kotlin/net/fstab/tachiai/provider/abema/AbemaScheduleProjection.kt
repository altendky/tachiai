package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.core.abemaScheduleProjection
import net.fstab.tachiai.provider.catalog.*

// Only the normalized, bounded public projection crosses the private IPC.
// The shared core reads the projection (#991); the snapshot checks stay here.
internal fun decodeAbemaScheduleProjection(text: String, expected: AbemaScheduleRequest = AbemaScheduleRequest()): AbemaScheduleSnapshot? = try {
    abemaScheduleProjection(text, expected.channelId)?.let { value ->
        val entries = value.slots.map { slot ->
            CatalogEntry(AbemaSlotRequest(slot.channelId, slot.slotId).resource, slot.title, durationSeconds = slot.durationSeconds)
        }
        val times = value.slots.map { slot -> slot.startAt?.let { AbemaSlotTimes(it, checkNotNull(slot.endAt)) } }
        AbemaScheduleSnapshot(entries, value.truncated, expected, times.takeIf { expected.channelId != null })
    }
} catch (_: Throwable) { null }
