package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.core.AbemaSlotMode
import net.fstab.tachiai.core.abemaSlotModeSelect
import net.fstab.tachiai.core.abemaSlotNeedsPremium
import net.fstab.tachiai.core.abemaSlotPremiumCurrent
import net.fstab.tachiai.platform.media.NativeTimingSnapshot
import net.fstab.tachiai.platform.media.NativeSeekOutcome
import net.fstab.tachiai.platform.media.nativeLiveDefaultPlan

// Selection only. The session independently checks its account, owner and
// source binding. An opt-in linear source never consumes an unused Premium
// candidate; ended sources and the default path retain that candidate gate.
// The mode rules are the shared core's (#1374).
internal class AbemaSlotLinearAdmission(private val allowed: Boolean = false) {
    private var mode = AbemaSlotMode.UNSELECTED

    @get:Synchronized val linearSelected get() = mode == AbemaSlotMode.LINEAR

    @Synchronized fun initialLiveStartAllowed(snapshot: NativeTimingSnapshot?): Boolean {
        if (mode == AbemaSlotMode.REFUSED) return false
        if (mode != AbemaSlotMode.LINEAR) return true
        return snapshot != null && snapshot.state == 3 && !snapshot.playWhenReady &&
            nativeLiveDefaultPlan(snapshot).outcome in setOf(NativeSeekOutcome.REQUESTED, NativeSeekOutcome.NO_CHANGE)
    }

    @Synchronized fun select(linear: Boolean): Boolean {
        mode = abemaSlotModeSelect(mode, if (linear) AbemaSlotMode.LINEAR else AbemaSlotMode.ORDINARY, allowed)
        return mode != AbemaSlotMode.REFUSED
    }

    @Synchronized fun current(premiumCurrent: () -> Boolean): Boolean {
        if (mode == AbemaSlotMode.REFUSED) return false
        // The candidate is read only while the run depends on it.
        if (!abemaSlotNeedsPremium(mode, allowed)) return true
        // Read the mode after the candidate: it may re-enter and refuse.
        val candidate = runCatching(premiumCurrent).getOrDefault(false)
        mode = abemaSlotPremiumCurrent(mode, candidate)
        return mode != AbemaSlotMode.REFUSED
    }

    override fun toString() = "AbemaSlotLinearAdmission(redacted)"
}
