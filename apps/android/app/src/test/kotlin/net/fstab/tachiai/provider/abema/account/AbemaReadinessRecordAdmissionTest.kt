package net.fstab.tachiai.provider.abema.account

import java.util.UUID
import net.fstab.tachiai.core.AbemaRenewalFact
import org.junit.Assert.*
import org.junit.Test

// The readiness service's fact order, as the shared core's admission decides
// it (#1553): the coordinator asks for each fact only once the earlier ones
// passed, and observes claimed work before a stale record can refuse.
class AbemaReadinessRecordAdmissionTest {
    private val waitStatus = AbemaRenewalReadinessCoordinator.Status.WAIT
    private fun coordinator() = AbemaRenewalReadinessCoordinator<String>({ 100 }, { "a".repeat(32) })

    @Test fun publicationDuringProtectedOwnerOrRevisionCheckJoinsInsteadOfInvalidating() {
        for (duringOwnerCheck in listOf(true, false)) {
            val storage = MemoryAbemaAccountStorage()
            val store = AbemaAccountGrantStore(UUID.randomUUID().toString(), storage)
            val old = decodedAbemaGrant(fixtureAccountToken(), "intended-account", 1_000_000)
            store.replace(old, 1_000_000, store.revision()) { true }
            val snapshot = store.readSnapshot()
            val coordinator = coordinator()
            var ticket: String? = null
            var revisionChecks = 0
            val asked = mutableListOf<AbemaRenewalFact>()
            fun publish() {
                ticket = checkNotNull(coordinator.check("instance", "predecessor", "owner").ticket)
                assertEquals("owner", coordinator.claim(checkNotNull(ticket)))
                val replacement = decodedAbemaGrant(fixtureAccountToken("intended-account", "3000"), "intended-account", 2_000_001)
                assertTrue(withAbemaAccountReplacement(store, replacement, replacement.userId, snapshot.revision,
                    1_000_000, { 2_000_001 }, canCommit = { true }) { receipt, _ ->
                    abemaReplacementReceiptCurrent(store, receipt)
                })
            }
            // The first observation, before the owner is read, finds no claim.
            val admission = coordinator.admit("instance", poisoned = false, foreground = false,
                claimed = { it == "owner" }, target = { it == "owner" }) { fact ->
                asked += fact
                when (fact) {
                    AbemaRenewalFact.OWNER_CURRENT -> { if (duringOwnerCheck) publish(); true }
                    AbemaRenewalFact.RECORD_CURRENT -> {
                        revisionChecks++
                        if (!duringOwnerCheck) publish()
                        store.usable(snapshot.revision)
                    }
                    else -> { fail("Read $fact after a stale record"); true }
                }
            }
            assertEquals(waitStatus, (admission as AbemaRenewalReadinessCoordinator.Admission.Observed).status)
            assertTrue(coordinator.current(checkNotNull(ticket)))
            assertEquals(if (duringOwnerCheck) 0 else 1, revisionChecks)
            assertEquals(if (duringOwnerCheck) listOf(AbemaRenewalFact.OWNER_CURRENT)
                else listOf(AbemaRenewalFact.OWNER_CURRENT, AbemaRenewalFact.RECORD_CURRENT), asked)
            assertTrue(store.read()!!.grant.expiresAtMs > 2_000_001)
        }
    }

    @Test fun actualOwnerLossAndUnclaimedStaleRecordStillRefuseAndEndTheCallersWork() {
        for (ownerMatches in listOf(true, false)) {
            val coordinator = coordinator()
            val own = checkNotNull(coordinator.check("instance", "scope", "own").ticket)
            val admission = coordinator.admit("instance", false, false, claimed = { true }, target = { it == "own" }) { fact ->
                when (fact) {
                    AbemaRenewalFact.OWNER_CURRENT -> ownerMatches
                    AbemaRenewalFact.RECORD_CURRENT -> false
                    else -> { fail("Read $fact after a refusal"); true }
                }
            }
            assertEquals(AbemaRenewalReadinessCoordinator.Status.FAILURE,
                (admission as AbemaRenewalReadinessCoordinator.Admission.NoWork).status)
            // Unclaimed and ended, the work no longer runs.
            assertFalse(coordinator.current(own))
        }
        val asked = mutableListOf<AbemaRenewalFact>()
        assertEquals(AbemaRenewalReadinessCoordinator.Admission.Proceed,
            coordinator().admit("instance", false, false, { true }, { true }) { asked += it; true })
        assertEquals(AbemaRenewalFact.entries.toList(), asked)
    }

    @Test fun poisonAnswersFirstAndClaimedWorkIsJoinedBeforeTheOwnerIsRead() {
        val coordinator = coordinator()
        val ticket = checkNotNull(coordinator.check("instance", "scope", "work").ticket)
        assertEquals("work", coordinator.claim(ticket))
        val observed = coordinator.admit("instance", false, foreground = true, { true }, { true }) {
            fail("Read $it while claimed work runs"); true
        }
        observed as AbemaRenewalReadinessCoordinator.Admission.Observed
        assertEquals(waitStatus, observed.status)
        assertTrue(observed.usableServes)
        assertFalse((coordinator.admit("instance", false, foreground = false, { true }, { true }) { true }
            as AbemaRenewalReadinessCoordinator.Admission.Observed).usableServes)
        val poisoned = coordinator.admit("instance", poisoned = true, foreground = false, { true }, { true }) {
            fail("Read $it for a poisoned instance"); true
        }
        assertEquals(AbemaRenewalReadinessCoordinator.Status.CLEANUP_UNCONFIRMED,
            (poisoned as AbemaRenewalReadinessCoordinator.Admission.NoWork).status)
    }

    @Test fun aWithdrawnAdmissionOrAFailedReadEndsAsAndroidDid() {
        val coordinator = coordinator()
        assertEquals(AbemaRenewalReadinessCoordinator.Admission.Deferred,
            coordinator.admit("instance", false, false, { true }, { true }) { null })
        val statuses = mapOf(
            AbemaAccountFailure.STORAGE_FAILED to AbemaRenewalReadinessCoordinator.Status.STORAGE_FAILURE,
            AbemaAccountFailure.CLEANUP_FAILED to AbemaRenewalReadinessCoordinator.Status.CLEANUP_UNCONFIRMED,
            AbemaAccountFailure.CANCELLED to AbemaRenewalReadinessCoordinator.Status.FAILURE,
            AbemaAccountFailure.TEMPORARY to AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE,
        )
        for ((failure, status) in statuses) assertEquals(status, coordinator.fail("instance", failure, false) { true })
        assertEquals(AbemaRenewalReadinessCoordinator.Status.CLEANUP_UNCONFIRMED,
            coordinator.fail("instance", AbemaAccountFailure.CANCELLED, true) { true })
        assertEquals(AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE, coordinator.fail("instance", null, true) { true })
        val own = checkNotNull(coordinator.check("instance", "scope", "own").ticket)
        coordinator.fail("instance", null, false) { it == "own" }
        assertFalse(coordinator.current(own))
    }
}
