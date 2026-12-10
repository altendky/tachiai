package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.core.AbemaSlotMode
import net.fstab.tachiai.core.abemaSlotChaseCurrent
import net.fstab.tachiai.core.abemaSlotModeSelect
import net.fstab.tachiai.platform.media.NativeTimingSnapshot
import net.fstab.tachiai.platform.media.NativeSeekOutcome
import net.fstab.tachiai.platform.media.nativeLiveDefaultPlan

// The profile supplies candidate capability before the exact source is known.
// Only the canonical app-owned source binding selects Chase. Unused candidates
// must never shorten ordinary catch-up, and no source mode can change later.
// The mode rules are the shared core's (#1374).
internal class AbemaSlotChaseAdmission(private val candidateCurrent: () -> Boolean) {
    private var mode = AbemaSlotMode.UNSELECTED
    @get:Synchronized val chaseSelected get() = mode == AbemaSlotMode.CHASE
    @Synchronized fun initialLiveStartAllowed(snapshot: NativeTimingSnapshot?): Boolean {
        if (!current()) return false
        if (mode != AbemaSlotMode.CHASE) return true
        return snapshot != null && snapshot.state == 3 && !snapshot.playWhenReady &&
            nativeLiveDefaultPlan(snapshot).outcome in setOf(NativeSeekOutcome.REQUESTED, NativeSeekOutcome.NO_CHANGE)
    }
    @Synchronized fun select(chase: Boolean): Boolean {
        mode = abemaSlotModeSelect(mode, if (chase) AbemaSlotMode.CHASE else AbemaSlotMode.ORDINARY, false)
        return mode != AbemaSlotMode.REFUSED && current()
    }
    @Synchronized fun current(): Boolean {
        // The candidate is read only while Chase depends on it.
        // Read the mode after the candidate: it may re-enter and refuse.
        if (mode == AbemaSlotMode.CHASE) {
            val candidate = runCatching(candidateCurrent).getOrDefault(false)
            mode = abemaSlotChaseCurrent(mode, candidate)
        }
        return mode != AbemaSlotMode.REFUSED
    }
    override fun toString() = "AbemaSlotChaseAdmission(redacted)"
}
