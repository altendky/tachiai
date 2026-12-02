package net.fstab.tachiai.provider.abema.account

import java.io.File
import java.nio.file.Files
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Test

class AbemaAccountInstanceRemovalTest {
    private val wall = 1_000_000L
    private val proof = "01".repeat(32)
    private class Fixture(val instance: String = UUID.randomUUID().toString()) {
        val storage = MemoryAbemaAccountStorage()
        val store = AbemaAccountGrantStore(instance, storage)
        val inbox = AbemaEmailGrantInbox({ 100 }, { 1_000_000 })
        var renewalsForgotten = 0
        var storageFailures = 0
        fun removal(worker: Executor = Executor { it.run() }) = AbemaAccountInstanceRemoval(instance, store, inbox, worker,
            { renewalsForgotten++ }, { storageFailures++ })
    }
    private fun grant(id: String = "intended-account") = decodedAbemaGrant(fixtureAccountToken(id), id, wall)

    @Test fun removalClearsTheSavedGrantEndsItsHandoffsAndStopsItsRenewals() {
        val f = Fixture(); val other = UUID.randomUUID().toString()
        f.store.replace(grant(), wall, f.store.revision()) { true }
        val received = mutableListOf<String>()
        f.inbox.register("01".repeat(16), f.instance, proof, 1000) { received += "removed" }
        f.inbox.registerManual("02".repeat(16), f.instance, proof, 1000) { received += "removed-manual" }
        f.inbox.register("03".repeat(16), other, proof, 1000) { received += "other" }
        f.removal().remove()
        assertNull(f.store.read()); assertFalse(f.storage.pending)
        assertEquals(1, f.renewalsForgotten); assertEquals(0, f.storageFailures)
        assertFalse(f.inbox.deliver("01".repeat(16), f.instance, proof, 1000, grant()))
        assertFalse(f.inbox.deliver("02".repeat(16), f.instance, proof, 1000, grant()))
        assertFalse(f.inbox.manualPending())
        assertTrue(f.inbox.deliver("03".repeat(16), other, proof, 1000, grant()))
        assertEquals(listOf("other"), received)
        assertEquals("AbemaAccountInstanceRemoval(redacted)", f.removal().toString())
    }

    @Test fun leasesAndRenewalLoseAdmissionBeforeTheQueuedForgetRuns() {
        val f = Fixture(); val queued = mutableListOf<Runnable>()
        f.store.replace(grant(), wall, f.store.revision()) { true }
        // A renewal captured the saved record before the instance was deleted.
        val expected = f.store.readSnapshot()
        f.removal(Executor { queued += it }).remove()
        assertFalse(f.store.usable(expected.revision)); assertNull(f.store.read())
        try { f.store.replaceSnapshot(grant(), wall + 1, expected.revision) { true }; fail() }
        catch (error: AbemaAccountException) { assertEquals(AbemaAccountFailure.REFUSED, error.category) }
        assertNull(f.store.successor(expected))
        queued.single().run()
        assertNull(f.store.read()); assertFalse(f.storage.pending); assertEquals(0, f.storageFailures)
        val decoded = f.storage.bytes!!
        assertTrue(decoded.isNotEmpty())
        // The disk holds the cleared record, not the deleted grant.
        assertFalse(String(decoded, Charsets.UTF_8).contains("intended-account"))
    }

    @Test fun removalRacingASaveInFlightLeavesNoGrant() {
        val f = Fixture(); val writing = CountDownLatch(1); val release = CountDownLatch(1)
        var first = true
        f.storage.writeHook = { if (first) { first = false; writing.countDown(); release.await(5, TimeUnit.SECONDS) } }
        val revision = f.store.revision()
        val save = Executors.newSingleThreadExecutor()
        val worker = Executors.newSingleThreadExecutor()
        try {
            val result = save.submit<Throwable?> {
                try { f.store.replace(grant(), wall, revision) { true }; null } catch (error: Throwable) { error }
            }
            assertTrue(writing.await(5, TimeUnit.SECONDS))
            // The save has written but not yet published when the instance is deleted.
            f.removal(worker).remove()
            assertFalse(f.store.usable(revision))
            release.countDown()
            val error = result.get(5, TimeUnit.SECONDS)
            assertTrue(error is AbemaAccountException)
            worker.submit {}.get(5, TimeUnit.SECONDS)
            assertNull(f.store.read()); assertFalse(f.storage.pending)
            assertFalse(String(f.storage.bytes!!, Charsets.UTF_8).contains("intended-account"))
        } finally { release.countDown(); save.shutdownNow(); worker.shutdownNow() }
    }

    @Test fun removalAfterAPublishedSaveOrRenewalClearsIt() {
        val f = Fixture()
        f.store.replace(grant(), wall, f.store.revision()) { true }
        val prior = f.store.readSnapshot()
        // A renewal published its successor just before the deletion.
        f.store.replaceSnapshot(decodedAbemaGrant(fixtureAccountToken(expiry = "3000"), "intended-account", wall), wall + 1, prior.revision) { true }
        assertNotNull(f.store.successor(prior))
        f.removal().remove()
        assertNull(f.store.read()); assertNull(f.store.successor(prior))
    }

    @Test fun failedForgetStaysClosedAndIsReported() {
        val f = Fixture()
        f.store.replace(grant(), wall, f.store.revision()) { true }
        f.storage.failWrite = true
        f.removal().remove()
        assertEquals(1, f.storageFailures)
        // The durable pending marker keeps the record unreadable.
        assertTrue(f.storage.pending); assertNull(f.store.read())
    }

    @Test fun refusedWorkerIsReportedAndTheStoreStaysInvalidated() {
        val f = Fixture()
        f.store.replace(grant(), wall, f.store.revision()) { true }
        val revision = f.store.revision()
        f.removal(Executor { throw RejectedExecutionException() }).remove()
        assertEquals(1, f.storageFailures); assertEquals(1, f.renewalsForgotten)
        assertFalse(f.store.usable(revision)); assertNull(f.store.read())
    }

    @Test fun profileResetMarkerIsDurableUntilCleared() {
        val directory = Files.createTempDirectory("abema-profile-reset").toFile()
        try {
            val marker = AbemaApprovalProfileResetMarker(File(directory, ABEMA_APPROVAL_PROFILE_RESET_FILE))
            assertFalse(marker.pending())
            marker.mark(); assertTrue(marker.pending())
            assertTrue(AbemaApprovalProfileResetMarker(File(directory, ABEMA_APPROVAL_PROFILE_RESET_FILE)).pending())
            assertTrue(marker.clear()); assertFalse(marker.pending())
            assertTrue(marker.clear())
            // A directory that cannot be read cannot prove the profile was cleared.
            assertTrue(AbemaApprovalProfileResetMarker(File(File(directory, "missing"), ABEMA_APPROVAL_PROFILE_RESET_FILE)).pending())
            assertEquals("AbemaApprovalProfileResetMarker(redacted)", marker.toString())
        } finally { directory.deleteRecursively() }
    }
}
