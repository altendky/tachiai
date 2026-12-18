package net.fstab.tachiai.provider.abema

import net.fstab.tachiai.provider.abema.account.AbemaAccountAccessIpc
import org.junit.Assert.*
import org.junit.Test

class AbemaPageOpeningTest {
    private val modernChannels = "https://api.p-c3-e.abema-tv.com/v1/channels"
    private val deviceType = "https://api.p-c3-e.abema-tv.com/v1/media/deviceTypeId"
    private val guestLogin = "https://abema.tv/api/auth/login/guest"

    // The session's continuous slot: its page's policy, as computed when the
    // page is served, from the account status known at that moment.
    private class Slot(awaitsAccount: Boolean) {
        val opening = AbemaPageOpening(awaitsAccount).apply { begin(1) }
        var status: AbemaAccountAccessIpc.Status? = null
        var policy: String? = null
        var opened = 0
        fun open() {
            opened++
            policy = AbemaNativeBootstrapPolicy.contentSecurityPolicy(slotIdentity = "channel-A/slot-A",
                modernChannelContext = status == AbemaAccountAccessIpc.Status.ACCOUNT, continuousSlotPlayback = true)
        }
    }

    @Test fun aPageThatDoesNotWaitGetsTheGuestPolicyBeforeTheAccountArrives() {
        // The race (#1816): the bundles are ready before the account, so the
        // page opened before the account status was set.
        val slot = Slot(awaitsAccount = false)
        assertFalse(slot.opening.hostReady(1, slot::open))
        slot.status = AbemaAccountAccessIpc.Status.ACCOUNT
        slot.opening.accountDecided(1)
        val policy = checkNotNull(slot.policy)
        assertFalse(policy.contains(modernChannels)); assertFalse(policy.contains(deviceType))
        assertEquals(1, slot.opened)
    }

    @Test fun anAccountsSlotPageOpensWithTheModernPolicyWhenItsHostIsReadyFirst() {
        val slot = Slot(awaitsAccount = true)
        assertTrue(slot.opening.hostReady(1, slot::open))
        assertNull(slot.policy)
        slot.status = AbemaAccountAccessIpc.Status.ACCOUNT
        slot.opening.accountDecided(1)
        val policy = checkNotNull(slot.policy)
        assertTrue(policy.contains(modernChannels)); assertTrue(policy.contains(deviceType))
        assertFalse(policy.contains(guestLogin))
        slot.opening.accountDecided(1)
        assertEquals(1, slot.opened)
    }

    @Test fun aGuestsSlotPageOpensWithTheGuestPolicy() {
        val slot = Slot(awaitsAccount = true)
        assertTrue(slot.opening.hostReady(1, slot::open))
        slot.status = AbemaAccountAccessIpc.Status.GUEST
        slot.opening.accountDecided(1)
        val policy = checkNotNull(slot.policy)
        assertFalse(policy.contains(modernChannels)); assertFalse(policy.contains(deviceType))
        assertTrue(policy.contains(guestLogin))
    }

    @Test fun anAccountDecidedFirstOpensThePageAtOnce() {
        val slot = Slot(awaitsAccount = true)
        slot.status = AbemaAccountAccessIpc.Status.ACCOUNT
        slot.opening.accountDecided(1)
        assertFalse(slot.opening.hostReady(1, slot::open))
        assertTrue(checkNotNull(slot.policy).contains(modernChannels))
        assertEquals(1, slot.opened)
    }

    @Test fun aSupersededOrCancelledRunNeverOpensItsPage() {
        val slot = Slot(awaitsAccount = true)
        assertTrue(slot.opening.hostReady(1, slot::open))
        slot.opening.begin(2)
        slot.opening.accountDecided(1)
        slot.opening.accountDecided(2)
        assertEquals(0, slot.opened)
        assertFalse(slot.opening.hostReady(1, slot::open))
        assertEquals(0, slot.opened)
        assertFalse(slot.opening.hostReady(2, slot::open))
        assertEquals(1, slot.opened)

        val cancelled = Slot(awaitsAccount = true)
        assertTrue(cancelled.opening.hostReady(1, cancelled::open))
        cancelled.opening.cancel()
        cancelled.opening.accountDecided(1)
        assertFalse(cancelled.opening.hostReady(1, cancelled::open))
        assertEquals(0, cancelled.opened)
    }
}
