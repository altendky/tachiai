package net.fstab.tachiai.provider.abema.account

import android.app.Activity
import android.app.Service
import net.fstab.tachiai.core.abemaApprovalSlotKey
import net.fstab.tachiai.feature.connections.AbemaApprovalBrowserActivity
import net.fstab.tachiai.feature.connections.AbemaApprovalBrowserActivity1
import net.fstab.tachiai.feature.connections.AbemaApprovalBrowserActivity2

// The approval slots (#1483): the approval processes the manifest declares.
// A WebView's route (its proxy override) is process-wide, so each process
// holds one approval browser; renewals of instances in different slots run
// at the same time. Each slot has its own WebView data directory, holding
// the own profiles (#1467) of the instances at home there; slot 0 is the
// original approval process and also holds the shared profile. The shared
// core assigns slots (abemaApprovalProfile) and keys their turns.
internal object AbemaApprovalSlots {
    // Matches the manifest: one browser Activity and one renewal Service per slot.
    const val COUNT = 3
    private val services: List<Class<out Service>> = listOf(AbemaRenewalBrowserService::class.java,
        AbemaRenewalBrowserService1::class.java, AbemaRenewalBrowserService2::class.java)
    private val activities: List<Class<out Activity>> = listOf(AbemaApprovalBrowserActivity::class.java,
        AbemaApprovalBrowserActivity1::class.java, AbemaApprovalBrowserActivity2::class.java)

    fun valid(slot: Int) = slot in 0 until COUNT
    // The manifest's process names; slot 0 keeps the original one.
    fun process(slot: Int): String { require(valid(slot)); return if (slot == 0) ":abema_approval_browser" else ":abema_approval_browser_$slot" }
    // Slot 0 keeps the original data directory and with it every profile created before #1483.
    fun dataSuffix(slot: Int): String {
        require(valid(slot))
        return if (slot == 0) AbemaApprovalBrowserPolicy.PROFILE_SUFFIX else "${AbemaApprovalBrowserPolicy.PROFILE_SUFFIX}-$slot"
    }
    // The slot this process is, or null for any other process.
    fun of(processName: String?, packageName: String): Int? =
        (0 until COUNT).firstOrNull { processName == packageName + process(it) }
    fun service(slot: Int): Class<out Service> { require(valid(slot)); return services[slot] }
    fun activity(slot: Int): Class<out Activity> { require(valid(slot)); return activities[slot] }
    // The renewal readiness key: renewals in one slot take turns.
    fun key(slot: Int): String { require(valid(slot)); return abemaApprovalSlotKey(slot.toUInt()) }
}
