package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.core.AbemaScheduleProjection
import net.fstab.tachiai.core.abemaScheduleProjection
import net.fstab.tachiai.provider.catalog.*

// Only the normalized, bounded public projection crosses the private IPC.
// The shared core reads the projection (#991); the snapshot checks here
// apply its identity and title rules (#1554).
internal fun decodeAbemaScheduleProjection(text: String, expected: AbemaScheduleRequest = AbemaScheduleRequest()): AbemaScheduleSnapshot? = try {
    abemaScheduleProjection(text, expected.channelId)?.let { abemaScheduleSnapshot(it, expected) }
} catch (_: Throwable) { null }

// The core's schedule (its projection or the timetable it read, #1300) as a snapshot.
internal fun abemaScheduleSnapshot(value: AbemaScheduleProjection, expected: AbemaScheduleRequest): AbemaScheduleSnapshot {
    val entries = value.slots.map { slot ->
        CatalogEntry(AbemaSlotRequest(slot.channelId, slot.slotId).resource, slot.title, durationSeconds = slot.durationSeconds)
    }
    val times = value.slots.map { slot -> slot.startAt?.let { AbemaSlotTimes(it, checkNotNull(slot.endAt)) } }
    return AbemaScheduleSnapshot(entries, value.truncated, expected, times.takeIf { expected.channelId != null })
}
