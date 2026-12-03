package net.fstab.tachiai.platform.network

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import net.fstab.tachiai.core.InstanceRoutes
import net.fstab.tachiai.presentation.*
import org.junit.Assert.*
import org.junit.Test

// The binding is the route engine's (#991 R4): each check supplies the
// instance's routes as read, and the engine pins and refuses.
class ProviderRouteAdmissionTest {
    private val original = defaultProviderInstances().first().copy(setup = ProviderSetup(SourceRouteChoice.system))
    private val edited = original.copy(setup = ProviderSetup(SourceRouteChoice.system, fallbackRoutes = listOf(
        SourceRouteChoice(SourceRouteMode.SAVED_CONNECTION, "12345678-1234-1234-1234-123456789abc", "Unused alternative"))))
    private fun pool(instance: ProviderInstance): ProviderRoutePoolSnapshot =
        captureProviderRoutePool(instance.id, instance.service, { listOf(instance) }, { emptyMap() })
    // The instance's routes before and after an edit, and their first candidates.
    private val firstRoutes: InstanceRoutes = pool(original).instanceRoutes()
    private val secondRoutes: InstanceRoutes = pool(edited).instanceRoutes()
    private val first: String = pool(original).candidates.first().proof
    private val second: String = pool(edited).candidates.first().proof

    @Test fun typedRouteFailureAlwaysRevokesEvenIfItsReadWasInterrupted() {
        for (reason in ProviderRoutePoolFailure.entries) {
            val admission = ProviderRouteAdmission(first)
            try {
                assertFalse(admission.check(readCancelled = { Thread.currentThread().isInterrupted }) {
                    Thread.currentThread().interrupt()
                    throw ProviderRoutePoolException(reason)
                })
                assertTrue(Thread.currentThread().isInterrupted)
                assertFalse(admission.canContinue())
            } finally { Thread.interrupted() }
            assertFalse(admission.check { firstRoutes })
        }
    }

    @Test fun canceledUnknownReadRefusesOnlyItsCallerButObservedMismatchStillRevokes() {
        val admission = ProviderRouteAdmission(first)
        var canceled = true
        var reads = 0
        assertFalse(admission.check(readCancelled = { canceled }) { reads++; firstRoutes })
        assertEquals(0, reads); assertTrue(admission.canContinue())
        canceled = false
        assertFalse(admission.check(readCancelled = { canceled }) { canceled = true; null })
        assertTrue(admission.canContinue()); assertEquals(first, admission.ownerProof)
        canceled = false
        assertTrue(admission.check(readCancelled = { canceled }) { firstRoutes })
        val changed = ProviderRouteAdmission(first)
        canceled = false
        assertFalse(changed.check(readCancelled = { canceled }) { canceled = true; secondRoutes })
        assertFalse(changed.canContinue())
    }

    @Test fun cancellationCannotUndoConcurrentActualOwnerRevocation() {
        val admission = ProviderRouteAdmission(first)
        var canceled = false
        assertTrue(admission.check { firstRoutes })
        assertFalse(admission.check(readCancelled = { canceled }) {
            assertFalse(admission.check { secondRoutes })
            canceled = true
            null
        })
        assertFalse(admission.canContinue())
    }

    @Test fun aStandaloneBindingPinsFirstCandidateAndCannotReselectAfterAnObservedPoolEdit() {
        var instance = original
        fun owner(expected: String?): InstanceRoutes = pool(instance).also { it.resolve(expected) }.instanceRoutes()
        val admission = ProviderRouteAdmission()
        assertTrue(admission.check(readOwner = ::owner))
        val captured = checkNotNull(admission.ownerProof)
        assertEquals(first, captured)
        instance = edited
        assertFalse(admission.check(readOwner = ::owner))
        instance = original
        assertFalse(admission.check(readOwner = ::owner))
        assertEquals(captured, admission.ownerProof)
        assertTrue(ProviderRouteAdmission().check(readOwner = ::owner))
    }

    @Test fun aReadOfAnotherInstanceIsNotThisBindingsPool() {
        val other = defaultProviderInstances().last()
        val admission = ProviderRouteAdmission()
        assertTrue(admission.check { firstRoutes })
        assertFalse(admission.check { pool(other).instanceRoutes() })
        assertEquals(ProviderRouteRefusal.POOL_CHANGED, admission.refusal)
    }

    @Test fun foregroundPauseAndLossDuringSuccessfulReadDoNotRevokeThePinnedRoute() {
        val admission = ProviderRouteAdmission(first)
        var active = false; var reads = 0
        assertFalse(admission.check({ active }) { reads++; error("Must not read while paused") })
        assertEquals(0, reads); assertTrue(admission.canContinue())
        active = true
        assertFalse(admission.check({ active }) { expected -> reads++; assertEquals(first, expected); active = false; firstRoutes })
        assertTrue(admission.canContinue()); assertEquals(first, admission.ownerProof)
        active = true
        assertTrue(admission.check({ active }) { firstRoutes })
    }

    @Test fun actualMismatchOrReadFailureRemainsRevokedEvenWhenItCoincidesWithPause() {
        for (observed in listOf(null, secondRoutes)) {
            val admission = ProviderRouteAdmission(first)
            var active = true
            assertFalse(admission.check({ active }) { active = false; observed })
            assertFalse(admission.canContinue())
            active = true
            assertFalse(admission.check({ active }) { error("A revoked binding must not read again") })
        }
        val admission = ProviderRouteAdmission(first)
        assertFalse(admission.check { error("Synthetic unreadable configuration") })
        assertFalse(admission.canContinue())
        assertFalse(admission.check { firstRoutes })
    }

    @Test fun lateMatchingReadCannotPublishAfterAnotherReadObservesRevocation() {
        val admission = ProviderRouteAdmission(first)
        val entered = CountDownLatch(1); val release = CountDownLatch(1)
        var accepted = true
        val worker = thread {
            accepted = admission.check { entered.countDown(); check(release.await(5, TimeUnit.SECONDS)); firstRoutes }
        }
        try {
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            assertFalse(admission.check { secondRoutes })
        } finally { release.countDown(); worker.join(5000) }
        assertFalse(worker.isAlive); assertFalse(accepted); assertFalse(admission.canContinue())
        assertEquals("ProviderRouteAdmission(redacted)", admission.toString())
    }

    @Test fun competingFirstCapturesCannotAdoptTwoDifferentCandidates() {
        val admission = ProviderRouteAdmission()
        val entered = CountDownLatch(1); val release = CountDownLatch(1)
        var accepted = true
        val worker = thread {
            accepted = admission.check { expected ->
                assertNull(expected); entered.countDown(); check(release.await(5, TimeUnit.SECONDS)); firstRoutes
            }
        }
        try {
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            assertTrue(admission.check { expected -> assertNull(expected); secondRoutes })
        } finally { release.countDown(); worker.join(5000) }
        assertFalse(worker.isAlive); assertFalse(accepted)
        assertEquals(second, admission.ownerProof); assertFalse(admission.canContinue())
    }

    @Test fun aMalformedExpectedProofIsRejectedWhenTheBindingOpens() {
        assertThrows(IllegalArgumentException::class.java) { ProviderRouteAdmission("invalid") }
    }

    // #729: the first refusal's closed cause is kept for diagnostics only. The
    // engine computes observed proofs itself, so an unreadable owner (a failed
    // or empty read) is READ_FAILED and a malformed observed proof cannot occur.
    @Test fun firstRefusalNamesItsClosedCauseAndCancellationNamesNone() {
        val cases = listOf<Pair<(String?) -> InstanceRoutes?, ProviderRouteRefusal>>(
            { _: String? -> throw ProviderRoutePoolException(ProviderRoutePoolFailure.SNAPSHOT_CHANGED) } to ProviderRouteRefusal.POOL_CHANGED,
            { _: String? -> error("PRIVATE STORAGE ERROR") } to ProviderRouteRefusal.READ_FAILED,
            { _: String? -> null } to ProviderRouteRefusal.READ_FAILED,
            { _: String? -> secondRoutes } to ProviderRouteRefusal.POOL_CHANGED)
        for ((read, cause) in cases) {
            val admission = ProviderRouteAdmission(first)
            assertTrue(admission.check { firstRoutes }); assertNull(admission.refusal)
            assertFalse(admission.check(readOwner = read)); assertEquals(cause, admission.refusal)
            // A later, different refusal does not replace the first cause.
            assertFalse(admission.check { throw ProviderRoutePoolException(ProviderRoutePoolFailure.OWNER_MISMATCH) })
            assertEquals(cause, admission.refusal)
        }
        val canceled = ProviderRouteAdmission(first)
        assertFalse(canceled.check(readCancelled = { true }) { firstRoutes })
        var cancel = false
        assertFalse(canceled.check(readCancelled = { cancel }) { cancel = true; error("INTERRUPTED READ") })
        assertTrue(canceled.canContinue()); assertNull(canceled.refusal)
    }
}
