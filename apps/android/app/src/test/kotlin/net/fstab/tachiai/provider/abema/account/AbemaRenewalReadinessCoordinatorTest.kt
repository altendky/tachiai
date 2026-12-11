package net.fstab.tachiai.provider.abema.account

import org.junit.Assert.*
import org.junit.Test

class AbemaRenewalReadinessCoordinatorTest {
    private class Fixture {
        var now = 100L
        var nonce = 0
        val coordinator = AbemaRenewalReadinessCoordinator<String>({ now }, { (++nonce).toString(16).padStart(32, '0') },
            lifetimeMs = 1000, cooldownMs = 500, temporaryCooldownMs = 100)
    }
    @Test fun sameRecordConsumersJoinOneFlightAndOnlyOneClaimObtainsPrivateWork() {
        val f = Fixture()
        val first = f.coordinator.check("instance", "owner-record", "private")
        assertEquals(AbemaRenewalReadinessCoordinator.Status.LAUNCH, first.status)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.WAIT, f.coordinator.check("instance", "owner-record", "other").status)
        assertEquals("private", f.coordinator.claim(checkNotNull(first.ticket)))
        assertNull(f.coordinator.claim(checkNotNull(first.ticket)))
        assertEquals(1, f.nonce)
        f.coordinator.finish(checkNotNull(first.ticket), true)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.READY, f.coordinator.check("instance", "owner-record", "other").status)
    }
    @Test fun busyWhileWorkIsInFlightOrUnconfirmedCleanupHoldsTheSlot() {
        val f = Fixture()
        assertFalse(f.coordinator.busy())
        val first = checkNotNull(f.coordinator.check("a", "record", "private").ticket)
        assertTrue(f.coordinator.busy())
        assertEquals("private", f.coordinator.claim(first))
        f.coordinator.finish(first, true)
        assertFalse(f.coordinator.busy())
        f.now += 5000
        val second = checkNotNull(f.coordinator.check("a", "record", "private").ticket)
        assertEquals("private", f.coordinator.claim(second))
        f.coordinator.finish(second, AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE, cleanupConfirmed = false)
        f.now += 5000
        assertTrue(f.coordinator.busy())
    }
    // Each approval slot holds one browser (#1483): work keyed by different
    // slots runs at once, work in the same slot waits, and busy() sees any slot.
    @Test fun slotsRunAtOnceAndWorkInOneSlotTakesTurns() {
        var now = 100L
        var nonce = 0
        val coordinator = AbemaRenewalReadinessCoordinator<Pair<String, Int>>({ now },
            { (++nonce).toString(16).padStart(32, '0') }, lifetimeMs = 1000, cooldownMs = 500,
            keyOf = { AbemaApprovalSlots.key(it.second) })
        val inOne = checkNotNull(coordinator.check("a", "record", "a" to 1).ticket)
        assertTrue(coordinator.busy())
        assertEquals(AbemaRenewalReadinessCoordinator.Status.LAUNCH, coordinator.check("b", "record", "b" to 0).status)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.WAIT, coordinator.check("c", "record", "c" to 1).status)
        assertEquals("a" to 1, coordinator.claim(inOne))
        coordinator.finish(inOne, true)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.LAUNCH, coordinator.check("c", "record", "c" to 1).status)
        now += 2000
        assertFalse(coordinator.busy())
    }
    // Renewals over one route take turns across slots (#1483); work without
    // a route waits only for its slot.
    @Test fun workOverOneRouteTakesTurnsAcrossSlots() {
        var now = 100L
        var nonce = 0
        val coordinator = AbemaRenewalReadinessCoordinator<Triple<String, Int, String?>>({ now },
            { (++nonce).toString(16).padStart(32, '0') }, lifetimeMs = 1000, cooldownMs = 500,
            keyOf = { AbemaApprovalSlots.key(it.second) }, routeOf = { it.third })
        val first = checkNotNull(coordinator.check("a", "record", Triple("a", 0, "r")).ticket)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.WAIT, coordinator.check("b", "record", Triple("b", 1, "r")).status)
        assertEquals(Triple("a", 0, "r"), coordinator.claim(first))
        coordinator.finish(first, true)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.LAUNCH, coordinator.check("b", "record", Triple("b", 1, "r")).status)
        now += 2000
        assertEquals(AbemaRenewalReadinessCoordinator.Status.LAUNCH, coordinator.check("c", "record", Triple("c", 0, null)).status)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.WAIT, coordinator.check("d", "record", Triple("d", 0, null)).status)
    }
    @Test fun sharedBrowserSerializesDifferentInstancesWithoutDiscardingOriginalFlight() {
        val f = Fixture()
        val first = checkNotNull(f.coordinator.check("a", "route", "a").ticket)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.WAIT, f.coordinator.check("b", "route", "b").status)
        assertTrue(f.coordinator.current(first))
        assertEquals("a", f.coordinator.claim(first)); f.coordinator.finish(first, false)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.LAUNCH, f.coordinator.check("b", "route", "b").status)
    }
    @Test fun unconfirmedCleanupKeepsGlobalReservationAfterFailureAndCooldown() {
        val f = Fixture(); val first = checkNotNull(f.coordinator.check("a", "record", "private").ticket)
        assertEquals("private", f.coordinator.claim(first))
        f.coordinator.finish(first, AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE, cleanupConfirmed = false)
        f.now += 5000
        assertEquals(AbemaRenewalReadinessCoordinator.Status.WAIT, f.coordinator.check("b", "other", "other").status)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE, f.coordinator.check("a", "record", "private").status)
        f.coordinator.finish(first, true) // A later no-op cannot confirm failed cleanup.
        assertEquals(AbemaRenewalReadinessCoordinator.Status.WAIT, f.coordinator.check("b", "other", "other").status)
        assertEquals(1, f.nonce)
    }
    @Test fun observerPollJoinsClaimedPublicationWithoutInvalidatingItsTicketOrReturningReady() {
        val f = Fixture(); val ticket = checkNotNull(f.coordinator.check("a", "old-record", "private").ticket)
        assertEquals("private", f.coordinator.claim(ticket))
        // Readiness polls this before looking at a tentatively published record.
        assertEquals(AbemaRenewalReadinessCoordinator.Status.WAIT,
            f.coordinator.observeClaimed("a") { it == "private" }!!.status)
        assertTrue(f.coordinator.current(ticket))
        assertNull(f.coordinator.observeClaimed("a") { it == "another-owner" })
        f.coordinator.finish(ticket, true)
        assertNull(f.coordinator.observeClaimed("a") { true })
    }
    @Test fun canceledOrFailedAttemptSuppressesImmediateResumeLoopAndLateSuccess() {
        for (claimed in listOf(false, true)) {
            val f = Fixture(); val first = checkNotNull(f.coordinator.check("a", "record", "a").ticket)
            if (claimed) assertEquals("a", f.coordinator.claim(first))
            f.coordinator.finish(first, false); f.coordinator.finish(first, true)
            assertNull(f.coordinator.claim(first)); assertFalse(f.coordinator.current(first))
            assertEquals(AbemaRenewalReadinessCoordinator.Status.FAILURE, f.coordinator.check("a", "record", "a").status)
            assertEquals(1, f.nonce)
            f.now += 500
            assertEquals(AbemaRenewalReadinessCoordinator.Status.LAUNCH, f.coordinator.check("a", "record", "a").status)
        }
    }
    @Test fun typedTemporaryInteractionAndStorageFailuresSurviveCoalescingAndCooldownWithoutAnotherLaunch() {
        for (status in listOf(AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE,
            AbemaRenewalReadinessCoordinator.Status.INTERACTION_REQUIRED, AbemaRenewalReadinessCoordinator.Status.STORAGE_FAILURE)) {
            val f = Fixture(); val first = checkNotNull(f.coordinator.check("a", "record", "private").ticket)
            assertEquals("private", f.coordinator.claim(first))
            f.coordinator.finish(first, status)
            assertEquals(status, f.coordinator.check("a", "record", "private").status)
            f.coordinator.finish(first, true)
            assertEquals(status, f.coordinator.check("a", "record", "private").status)
            assertEquals(1, f.nonce)
        }
    }
    @Test fun changedOwnerOrRecordInvalidatesOldClaimAndAllowsOnlyNewCapturedProjection() {
        val f = Fixture(); val old = checkNotNull(f.coordinator.check("a", "old-owner", "old-record").ticket)
        val fresh = checkNotNull(f.coordinator.check("a", "new-owner", "new-record").ticket)
        assertFalse(f.coordinator.current(old)); assertNull(f.coordinator.claim(old))
        f.coordinator.finish(old, true)
        assertEquals("new-record", f.coordinator.claim(fresh)); assertTrue(f.coordinator.current(fresh))
    }
    // Production scopes are route pools (#635 step 2): another candidate of the
    // same pool joins, so distinct scopes here model a changed pool.
    @Test fun changedRoutePoolCannotAdoptAnotherRoutesReadyResultOrClaimedTicket() {
        val f = Fixture()
        val instance = "00000000-0000-0000-0000-000000000001"
        val firstOwner = AbemaReadinessTarget(instance, "a".repeat(64))
        val secondOwner = firstOwner.copy(ownerProof = "b".repeat(64))
        val first = checkNotNull(f.coordinator.check(instance, firstOwner, "first-route-work").ticket)
        assertEquals("first-route-work", f.coordinator.claim(first))
        f.coordinator.finish(first, true)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.READY,
            f.coordinator.check(instance, firstOwner, "ignored").status)
        val second = checkNotNull(f.coordinator.check(instance, secondOwner, "second-route-work").ticket)
        assertNotEquals(first, second)
        assertEquals("second-route-work", f.coordinator.claim(second))
        assertNull(f.coordinator.claim(first))
        assertTrue(f.coordinator.current(second))
    }
    @Test fun delayedOldCandidateFailureCannotCancelTheNewTicketButExactOwnerRevocationStillDoes() {
        var nonce = 0
        val coordinator = AbemaRenewalReadinessCoordinator<AbemaReadinessTarget>({ 100 },
            { (++nonce).toString(16).padStart(32, '0') })
        val instance = "00000000-0000-0000-0000-000000000001"
        val firstOwner = AbemaReadinessTarget(instance, "a".repeat(64))
        val secondOwner = firstOwner.copy(ownerProof = "b".repeat(64))
        val first = checkNotNull(coordinator.check(instance, firstOwner, firstOwner).ticket)
        val second = checkNotNull(coordinator.check(instance, secondOwner, secondOwner).ticket)
        assertFalse(coordinator.current(first))
        coordinator.invalidate(instance) { it.ownerProof == firstOwner.ownerProof }
        assertTrue(coordinator.current(second))
        assertEquals(secondOwner, coordinator.claim(second))
        coordinator.invalidate(instance) { it.ownerProof == secondOwner.ownerProof }
        assertFalse(coordinator.current(second))
        coordinator.finish(second, true)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.FAILURE,
            coordinator.check(instance, secondOwner, secondOwner).status)
    }
    @Test fun staleClaimedBrowserKeepsExclusiveReservationUntilItsOwnerFinishes() {
        val f = Fixture(); val old = checkNotNull(f.coordinator.check("a", "old", "private").ticket)
        assertEquals("private", f.coordinator.claim(old))
        assertEquals(AbemaRenewalReadinessCoordinator.Status.WAIT, f.coordinator.check("a", "new", "new").status)
        assertFalse(f.coordinator.current(old))
        f.coordinator.cancelUnclaimed(old)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.WAIT, f.coordinator.check("b", "other", "other").status)
        f.coordinator.finish(old, false)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.LAUNCH, f.coordinator.check("a", "new", "new").status)
    }
    @Test fun forgetInvalidatesAlreadyClaimedFlightAndNeverLaundersLateCompletion() {
        val f = Fixture(); val old = checkNotNull(f.coordinator.check("a", "record", "private").ticket)
        assertEquals("private", f.coordinator.claim(old)); f.coordinator.invalidate("a")
        f.coordinator.finish(old, true)
        assertFalse(f.coordinator.current(old))
        assertEquals(AbemaRenewalReadinessCoordinator.Status.FAILURE, f.coordinator.check("a", "record", "private").status)
    }
    @Test fun originalDeadlineSurvivesJoiningClaimAndLateSuccess() {
        val f = Fixture(); val old = checkNotNull(f.coordinator.check("a", "record", "private", 150).ticket)
        f.now = 149; assertEquals("private", f.coordinator.claim(old))
        assertEquals(AbemaRenewalReadinessCoordinator.Status.WAIT, f.coordinator.check("a", "record", "private", 5000).status)
        f.now = 150; assertFalse(f.coordinator.current(old)); f.coordinator.finish(old, true)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE, f.coordinator.check("a", "record", "private").status)
        assertNull(f.coordinator.claim(old))
    }
    @Test fun rollbackIsStickyAcrossClaimAndReturnAndCannotCreateAnotherTicket() {
        val f = Fixture(); val old = checkNotNull(f.coordinator.check("a", "record", "private").ticket)
        f.now--; assertFalse(f.coordinator.current(old)); f.now += 100
        assertNull(f.coordinator.claim(old)); f.coordinator.finish(old, true)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.FAILURE, f.coordinator.check("a", "record", "private").status)
        assertEquals(1, f.nonce)
    }
    @Test fun invalidTicketExpiredDeadlineAndUnclaimedSuccessNeverAdmit() {
        val f = Fixture(); assertNull(f.coordinator.claim("unknown"))
        assertEquals(AbemaRenewalReadinessCoordinator.Status.FAILURE, f.coordinator.check("a", "record", "private", f.now).status)
        val old = checkNotNull(f.coordinator.check("a", "record", "private").ticket)
        f.coordinator.finish(old, true)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.FAILURE, f.coordinator.check("a", "record", "private").status)
        assertEquals("AbemaRenewalReadinessCoordinator(redacted)", f.coordinator.toString())
        assertEquals("AbemaRenewalDecision(FAILURE)", f.coordinator.check("a", "record", "private").toString())
    }

    @Test fun diagnosticAndCompletionAreOneReadOnlyExactScopeSnapshotWithoutClockPruningOrPrivateWork() {
        var reads = 0; var now = 100L
        val coordinator = AbemaRenewalReadinessCoordinator<String>({ reads++; now }, { "a".repeat(32) })
        val ticket = checkNotNull(coordinator.check("instance", "original", "PRIVATE_WORK").ticket)
        coordinator.claim(ticket)
        val diagnostic = AbemaRenewalDiagnostic(AbemaRenewalDiagnostic.Phase.REGION, AbemaRenewalDiagnostic.Reason.REGION_FAILURE,
            region = AbemaApprovalRegionFailure.EXPIRED, cleanup = AbemaRenewalDiagnostic.Cleanup.CONFIRMED)
        val pendingReads = reads
        assertEquals(AbemaRenewalReadinessCoordinator.Evidence(AbemaRenewalReadinessCoordinator.Completion.PENDING),
            coordinator.evidence("instance") { it == "PRIVATE_WORK" })
        assertEquals(pendingReads, reads)
        coordinator.finish(ticket, AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE, true, diagnostic)
        val finishedReads = reads
        now = Long.MAX_VALUE // Observation cannot expire/prune or renew the entry.
        val evidence = coordinator.evidence("instance") { it == "PRIVATE_WORK" }
        assertEquals(AbemaRenewalReadinessCoordinator.Completion.TEMPORARY_FAILURE, evidence.completion)
        assertEquals(diagnostic, evidence.diagnostic)
        assertEquals(AbemaRenewalReadinessCoordinator.Evidence(AbemaRenewalReadinessCoordinator.Completion.ABSENT),
            coordinator.evidence("instance") { it == "different-predecessor" })
        assertEquals(AbemaRenewalReadinessCoordinator.Completion.ABSENT, coordinator.evidence("other-instance") { true }.completion)
        assertEquals(finishedReads, reads)
        assertFalse(evidence.toString().contains("PRIVATE_WORK"))
    }

    @Test fun laterCleanupRefusalCannotRewriteFirstDiagnosticOrBeUpgradedByALaterFinish() {
        val f = Fixture(); val ticket = checkNotNull(f.coordinator.check("instance", "original", "private").ticket)
        f.coordinator.claim(ticket)
        val first = AbemaRenewalDiagnostic(AbemaRenewalDiagnostic.Phase.PROFILE, AbemaRenewalDiagnostic.Reason.PROFILE_REJECTED)
        val later = AbemaRenewalDiagnostic(AbemaRenewalDiagnostic.Phase.OPERATION, AbemaRenewalDiagnostic.Reason.CANCELLED)
        f.coordinator.finish(ticket, AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE, true, first)
        f.coordinator.finish(ticket, AbemaRenewalReadinessCoordinator.Status.FAILURE, false, later)
        f.coordinator.finish(ticket, AbemaRenewalReadinessCoordinator.Status.READY, true, later)
        val evidence = f.coordinator.evidence("instance") { it == "private" }
        assertEquals(AbemaRenewalReadinessCoordinator.Completion.CLEANUP_UNCONFIRMED, evidence.completion)
        assertEquals(first.copy(cleanup = AbemaRenewalDiagnostic.Cleanup.UNCONFIRMED), evidence.diagnostic)
    }

    @Test fun coordinatorDeadlineDoesNotLoseTheActualOperationReceiptWhenCleanupFinishesLater() {
        val f = Fixture(); val ticket = checkNotNull(f.coordinator.check("instance", "record", "private").ticket)
        f.coordinator.claim(ticket)
        f.now += 1000
        assertEquals(AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE,
            f.coordinator.observeClaimed("instance") { it == "private" }!!.status)
        assertEquals(AbemaRenewalReadinessCoordinator.Evidence(AbemaRenewalReadinessCoordinator.Completion.PENDING),
            f.coordinator.evidence("instance") { it == "private" })
        val cause = AbemaRenewalDiagnostic(AbemaRenewalDiagnostic.Phase.REGION, AbemaRenewalDiagnostic.Reason.REGION_FAILURE,
            region = AbemaApprovalRegionFailure.TRANSPORT_FAILED)
        f.coordinator.finish(ticket, AbemaRenewalReadinessCoordinator.Status.FAILURE, true, cause)
        val evidence = f.coordinator.evidence("instance") { it == "private" }
        assertEquals(AbemaRenewalReadinessCoordinator.Completion.TEMPORARY_FAILURE, evidence.completion)
        assertEquals(cause.copy(cleanup = AbemaRenewalDiagnostic.Cleanup.CONFIRMED), evidence.diagnostic)
    }

    @Test fun localGuardAndProducerReceiptPublishAtomicallyAndRetainTheirIndependentCleanupMeaning() {
        val f = Fixture(); val ticket = checkNotNull(f.coordinator.check("instance", "record", "private").ticket)
        f.coordinator.claim(ticket)
        val local = AbemaRenewalDiagnostic(AbemaRenewalDiagnostic.Phase.LIFETIME, AbemaRenewalDiagnostic.Reason.DEADLINE)
        val producer = AbemaRenewalDiagnostic(AbemaRenewalDiagnostic.Phase.REGION, AbemaRenewalDiagnostic.Reason.REGION_FAILURE,
            region = AbemaApprovalRegionFailure.TRANSPORT_FAILED, cleanup = AbemaRenewalDiagnostic.Cleanup.CONFIRMED)
        f.coordinator.finish(ticket, AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE, true, local, producer)
        assertEquals(AbemaRenewalReadinessCoordinator.Evidence(AbemaRenewalReadinessCoordinator.Completion.TEMPORARY_FAILURE,
            local.copy(cleanup = AbemaRenewalDiagnostic.Cleanup.CONFIRMED), producer), f.coordinator.evidence("instance") { it == "private" })
        f.coordinator.finish(ticket, AbemaRenewalReadinessCoordinator.Status.FAILURE, false,
            local.copy(reason = AbemaRenewalDiagnostic.Reason.CANCELLED), producer.copy(region = AbemaApprovalRegionFailure.CANCELLED))
        val evidence = f.coordinator.evidence("instance") { it == "private" }
        assertEquals(local.copy(cleanup = AbemaRenewalDiagnostic.Cleanup.UNCONFIRMED), evidence.diagnostic)
        assertEquals(producer, evidence.producerDiagnostic)
        assertEquals(AbemaRenewalDiagnostic.Cleanup.CONFIRMED, evidence.producerDiagnostic!!.cleanup)
        assertEquals(AbemaRenewalReadinessCoordinator.Completion.CLEANUP_UNCONFIRMED, evidence.completion)
        assertNull(f.coordinator.evidence("instance") { it == "foreign-predecessor" }.producerDiagnostic)
    }
    // #635: a temporary failure is replayed only briefly, so a deliberate Retry
    // starts a fresh renewal; other results keep the full cooldown.
    @Test fun aTemporaryFailureRelaunchesAfterItsShortCooldownOnly() {
        val f = Fixture(); val first = checkNotNull(f.coordinator.check("a", "record", "private").ticket)
        assertEquals("private", f.coordinator.claim(first))
        f.coordinator.finish(first, AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE)
        f.now += 99
        assertEquals(AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE, f.coordinator.check("a", "record", "private").status)
        f.now += 1
        assertEquals(AbemaRenewalReadinessCoordinator.Status.LAUNCH, f.coordinator.check("a", "record", "private").status)
        assertEquals(2, f.nonce)
        for (status in listOf(AbemaRenewalReadinessCoordinator.Status.FAILURE,
            AbemaRenewalReadinessCoordinator.Status.INTERACTION_REQUIRED, AbemaRenewalReadinessCoordinator.Status.STORAGE_FAILURE)) {
            val g = Fixture(); val ticket = checkNotNull(g.coordinator.check("a", "record", "private").ticket)
            assertEquals("private", g.coordinator.claim(ticket))
            g.coordinator.finish(ticket, status)
            g.now += 100
            assertEquals(status, g.coordinator.check("a", "record", "private").status)
        }
    }
    // Unconfirmed cleanup still blocks a relaunch after the short cooldown.
    @Test fun anUnconfirmedTemporaryFailureNeverRelaunchesEarly() {
        val f = Fixture(); val first = checkNotNull(f.coordinator.check("a", "record", "private").ticket)
        assertEquals("private", f.coordinator.claim(first))
        f.coordinator.finish(first, AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE, cleanupConfirmed = false)
        f.now += 1000
        assertEquals(AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE, f.coordinator.check("a", "record", "private").status)
        assertEquals(1, f.nonce)
    }
    // #635 step 1: only the readiness retry loop relaunches a confirmed
    // temporary failure early; ordinary callers keep its replay.
    @Test fun retryLoopRelaunchesAConfirmedTemporaryFailureEarlyWhileOrdinaryCallersKeepTheReplay() {
        val f = Fixture(); val first = checkNotNull(f.coordinator.check("a", "record", "private").ticket)
        assertEquals("private", f.coordinator.claim(first))
        f.coordinator.finish(first, AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE)
        f.now += 1
        assertEquals(AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE, f.coordinator.check("a", "record", "private").status)
        val retry = f.coordinator.relaunch("a", "record", "retry")
        assertEquals(AbemaRenewalReadinessCoordinator.Status.LAUNCH, retry.status)
        assertEquals(2, f.nonce)
        // The relaunched flight is joined, not replaced, by ordinary callers and another retry.
        assertEquals(AbemaRenewalReadinessCoordinator.Status.WAIT, f.coordinator.check("a", "record", "other").status)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.WAIT, f.coordinator.relaunch("a", "record", "other").status)
        assertEquals("retry", f.coordinator.claim(checkNotNull(retry.ticket)))
        f.coordinator.finish(checkNotNull(retry.ticket), AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE, f.coordinator.check("a", "record", "private").status)
        assertEquals(2, f.nonce)
    }
    @Test fun relaunchNeverReplacesFinalUnconfirmedOrRefusedResultsOrOtherDeviceWork() {
        for (status in listOf(AbemaRenewalReadinessCoordinator.Status.FAILURE, AbemaRenewalReadinessCoordinator.Status.READY,
            AbemaRenewalReadinessCoordinator.Status.INTERACTION_REQUIRED, AbemaRenewalReadinessCoordinator.Status.STORAGE_FAILURE)) {
            val f = Fixture(); val ticket = checkNotNull(f.coordinator.check("a", "record", "private").ticket)
            assertEquals("private", f.coordinator.claim(ticket))
            f.coordinator.finish(ticket, status)
            assertEquals(status, f.coordinator.relaunch("a", "record", "private").status)
            assertEquals(1, f.nonce)
        }
        val unconfirmed = Fixture(); val held = checkNotNull(unconfirmed.coordinator.check("a", "record", "private").ticket)
        assertEquals("private", unconfirmed.coordinator.claim(held))
        unconfirmed.coordinator.finish(held, AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE, cleanupConfirmed = false)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE,
            unconfirmed.coordinator.relaunch("a", "record", "private").status)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.WAIT, unconfirmed.coordinator.relaunch("b", "other", "other").status)
        assertEquals(1, unconfirmed.nonce)

        // A retry waits for another instance's flight and does not supersede
        // a different scope of its own instance either.
        val busy = Fixture(); val failed = checkNotNull(busy.coordinator.check("a", "record", "private").ticket)
        assertEquals("private", busy.coordinator.claim(failed))
        busy.coordinator.finish(failed, AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE)
        val other = checkNotNull(busy.coordinator.check("b", "other", "other").ticket)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.WAIT, busy.coordinator.relaunch("a", "record", "private").status)
        assertTrue(busy.coordinator.current(other))
        assertEquals(AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE, busy.coordinator.check("a", "record", "private").status)
        busy.coordinator.finish(other, true)
        assertEquals(AbemaRenewalReadinessCoordinator.Status.LAUNCH, busy.coordinator.relaunch("a", "record", "private").status)

        val rollback = Fixture(); val ticket = checkNotNull(rollback.coordinator.check("a", "record", "private").ticket)
        assertEquals("private", rollback.coordinator.claim(ticket))
        rollback.coordinator.finish(ticket, AbemaRenewalReadinessCoordinator.Status.TEMPORARY_FAILURE)
        rollback.now--
        assertEquals(AbemaRenewalReadinessCoordinator.Status.FAILURE, rollback.coordinator.relaunch("a", "record", "private").status)
    }
}
