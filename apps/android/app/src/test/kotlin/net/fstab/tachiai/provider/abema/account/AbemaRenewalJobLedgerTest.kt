package net.fstab.tachiai.provider.abema.account

import java.io.IOException
import java.util.concurrent.atomic.AtomicInteger
import org.junit.Assert.*
import org.junit.Test

class AbemaRenewalJobLedgerTest {
    private class Storage : AbemaRenewalJobStorage {
        var bytes: ByteArray? = null
        var writes = 0
        var failRead = false
        var failWrite = false
        var failAfterWrite = false
        override fun read(): ByteArray? { check(!failRead); return bytes?.clone() }
        override fun write(bytes: ByteArray) {
            writes++
            if (failWrite) throw IOException("Fixture write refused")
            this.bytes = bytes.clone()
            if (failAfterWrite) throw IOException("Fixture acknowledgement refused")
        }
    }
    private class Fixture {
        val storage = Storage()
        val ids = AtomicInteger()
        fun ledger() = AbemaRenewalJobLedger(storage) { ids.incrementAndGet().toString(16).padStart(32, '0')
            .let { "${it.substring(0, 8)}-${it.substring(8, 12)}-${it.substring(12, 16)}-${it.substring(16, 20)}-${it.substring(20)}" } }
            .also { it.recoverCold() }
        val ledger = ledger()
        fun seed() = checkNotNull(ledger.reconcile(INSTANCE, generation))
    }
    companion object {
        private const val INSTANCE = "00000000-0000-0000-0000-000000000001"
        private const val SECOND = "00000000-0000-0000-0000-000000000002"
        private val generation = AbemaRenewalGeneration(1, 1_000, 10_000)
        private fun refused(action: () -> Unit) {
            try { action(); fail("Expected refusal") } catch (_: Exception) { }
        }
    }

    @Test fun repeatedReconcileAndEarlyDeliveryCannotConsumeOrResetAnEra() {
        val f = Fixture(); val entry = f.seed(); val writes = f.storage.writes
        assertSame(entry, f.ledger.reconcile(INSTANCE, generation))
        assertEquals(writes, f.storage.writes)
        assertNull(f.ledger.consume(entry.key, generation, entry.dueWallMs - 1))
        assertNull(f.ledger.consume(entry.key, generation.copy(generation = 2), 10_000))
        assertEquals(writes, f.storage.writes)
        val attempt = checkNotNull(f.ledger.consume(entry.key, generation, entry.dueWallMs))
        assertEquals(1, attempt.number)
        assertEquals(AbemaRenewalJobDisposition.RUNNING, f.ledger.snapshot().single().disposition)
        assertNull(f.ledger.consume(entry.key, generation, 10_000))
        assertEquals(AbemaRenewalJobDisposition.RUNNING, f.ledger.reconcile(INSTANCE, generation)!!.disposition)
    }

    @Test fun everyRearmPublishesADistinctDurableInvocationEvenWhenSchedulingFails() {
        val f = Fixture(); val initial = f.seed()
        val armed = checkNotNull(f.ledger.rearm(initial.key))
        assertNotEquals(initial.key.schedule, armed.key.schedule)
        assertEquals(initial.dueWallMs, armed.dueWallMs); assertEquals(0, armed.attempts)
        var scheduleCalls = 0
        fun schedule(): Boolean {
            scheduleCalls++
            assertEquals(armed, f.ledger().snapshot().single()) // Durable before the platform side effect.
            return false
        }
        assertFalse(schedule()); assertEquals(1, scheduleCalls)
        assertTrue(f.ledger.snapshot().single().pending)
        assertNull(f.ledger.consume(initial.key, generation, 10_000))
        assertNull(f.ledger.rearm(initial.key))
        val rearmed = checkNotNull(f.ledger.rearm(armed.key))
        assertNotEquals(armed.key.schedule, rearmed.key.schedule)
        assertEquals(0, rearmed.attempts); assertEquals(initial.dueWallMs, rearmed.dueWallMs)
    }

    @Test fun crashAfterDurableConsumeDefersInsteadOfReplayingAndRecoveryIsPersisted() {
        val f = Fixture(); val entry = f.seed()
        f.ledger.consume(entry.key, generation, 10_000)
        val recovered = f.ledger()
        assertEquals(AbemaRenewalJobDisposition.DEFERRED_INTERRUPTED, recovered.snapshot().single().disposition)
        assertNull(recovered.consume(entry.key, generation, 900_000))
        assertEquals(AbemaRenewalJobDisposition.DEFERRED_INTERRUPTED,
            recovered.reconcile(INSTANCE, generation)!!.disposition)
        assertEquals(recovered.snapshot(), f.ledger().snapshot())
    }

    @Test fun confirmedTransientRetriesAreDelayedAndExhaustAfterThreeProviderAttempts() {
        val f = Fixture(); var entry = f.seed()
        for (number in 1..3) {
            // Attempts at or after natural expiry; earlier ones fall back to it instead.
            val at = maxOf(entry.dueWallMs, generation.expiresWallMs)
            val attempt = checkNotNull(f.ledger.consume(entry.key, generation, at))
            assertEquals(number, attempt.number)
            f.ledger.settle(attempt, AbemaRenewalJobDisposition.DEFERRED_FAILURE, at, retrySafe = true)
            val next = f.ledger.snapshot().single()
            if (number < 3) {
                assertEquals(AbemaRenewalJobDisposition.RETRY, next.disposition)
                assertEquals(at + if (number == 1) 120_000 else 600_000, next.dueWallMs)
                assertNull(f.ledger.consume(next.key, generation, next.dueWallMs - 1))
            } else {
                assertEquals(AbemaRenewalJobDisposition.EXHAUSTED, next.disposition)
                assertNull(f.ledger.consume(next.key, generation, Long.MAX_VALUE))
            }
            entry = next
        }
        assertEquals(entry, f.ledger.reconcile(INSTANCE, generation))
    }

    @Test fun cleanupInteractionStorageAndStopDeferralsDoNotAcquireRetryAuthority() {
        for (disposition in listOf(AbemaRenewalJobDisposition.DEFERRED_CLEANUP,
            AbemaRenewalJobDisposition.DEFERRED_INTERACTION, AbemaRenewalJobDisposition.DEFERRED_STORAGE,
            AbemaRenewalJobDisposition.DEFERRED_STOP)) {
            val f = Fixture(); val entry = f.seed()
            val attempt = checkNotNull(f.ledger.consume(entry.key, generation, 10_000))
            refused { f.ledger.settle(attempt, disposition, 10_000, retrySafe = true) }
            f.ledger.settle(attempt, disposition, 10_000)
            f.ledger.settle(attempt, AbemaRenewalJobDisposition.COMPLETED, 10_000)
            assertEquals(disposition, f.ledger().reconcile(INSTANCE, generation)!!.disposition)
        }
    }

    @Test fun renewalIsDueTheLeadBeforeNaturalExpiryButNeverBeforeHalfItsLifetime() {
        val long = AbemaRenewalGeneration(1, 1_000, 4 * 3_600_000L)
        assertEquals(long.expiresWallMs - ABEMA_RENEWAL_LEAD_MS, abemaRenewalDueWallMs(long))
        assertEquals(5_500, abemaRenewalDueWallMs(generation))
        val f = Fixture()
        val entry = checkNotNull(f.ledger.reconcile(INSTANCE, long))
        assertEquals(long.expiresWallMs - ABEMA_RENEWAL_LEAD_MS, entry.dueWallMs)
        assertNull(f.ledger.consume(entry.key, long, entry.dueWallMs - 1))
        assertNotNull(f.ledger.consume(entry.key, long, entry.dueWallMs))
    }

    @Test fun earlyAttemptsRunFifteenTenAndFiveMinutesBeforeExpiryThenAtExpiry() {
        val long = AbemaRenewalGeneration(1, 1_000, 4 * 3_600_000L)
        val expiry = long.expiresWallMs
        assertEquals(listOf(expiry - 900_000, expiry - 600_000, expiry - 300_000), abemaRenewalEarlyDueTimes(long))
        val f = Fixture()
        var entry = checkNotNull(f.ledger.reconcile(INSTANCE, long))
        for ((number, due) in abemaRenewalEarlyDueTimes(long).withIndex()) {
            assertEquals(due, entry.dueWallMs)
            assertNull(f.ledger.consume(entry.key, long, due - 1))
            val attempt = checkNotNull(f.ledger.consume(entry.key, long, due))
            assertTrue(attempt.early); assertEquals(number + 1, attempt.number)
            entry = checkNotNull(f.ledger.settle(attempt, AbemaRenewalJobDisposition.DEFERRED_FAILURE, due + 90_000))
            assertEquals(AbemaRenewalJobDisposition.RETRY, entry.disposition)
            assertEquals(0, entry.attempts); assertEquals(number + 1, entry.earlyAttempts)
        }
        assertEquals(expiry, entry.dueWallMs)
        val last = checkNotNull(f.ledger.consume(entry.key, long, expiry))
        assertFalse(last.early); assertEquals(1, last.number)
        // After natural expiry the ordinary transient retries still apply.
        val retry = checkNotNull(f.ledger.settle(last, AbemaRenewalJobDisposition.DEFERRED_FAILURE, expiry, retrySafe = true))
        assertEquals(expiry + 120_000, retry.dueWallMs); assertEquals(1, retry.attempts)
        assertEquals(retry, f.ledger().snapshot().single())
    }

    @Test fun aLateEarlyAttemptSkipsStepsAlreadyPassed() {
        val long = AbemaRenewalGeneration(1, 1_000, 4 * 3_600_000L)
        val f = Fixture(); val entry = checkNotNull(f.ledger.reconcile(INSTANCE, long))
        val late = long.expiresWallMs - 400_000 // Delivered after the ten-minute step.
        val attempt = checkNotNull(f.ledger.consume(entry.key, long, late))
        val next = checkNotNull(f.ledger.settle(attempt, AbemaRenewalJobDisposition.DEFERRED_STOP, late + 1_000))
        assertEquals(long.expiresWallMs - 300_000, next.dueWallMs)
    }

    @Test fun anEarlyAttemptThatDoesNotRenewRetriesOnceAtNaturalExpiry() {
        for (disposition in listOf(AbemaRenewalJobDisposition.DEFERRED_FAILURE,
            AbemaRenewalJobDisposition.DEFERRED_INTERACTION, AbemaRenewalJobDisposition.DEFERRED_STOP)) {
            val f = Fixture(); val entry = f.seed()
            val attempt = checkNotNull(f.ledger.consume(entry.key, generation, entry.dueWallMs))
            val fallback = checkNotNull(f.ledger.settle(attempt, disposition, entry.dueWallMs))
            assertEquals(AbemaRenewalJobDisposition.RETRY, fallback.disposition)
            assertEquals(generation.expiresWallMs, fallback.dueWallMs)
            assertNotEquals(entry.key.schedule, fallback.key.schedule)
            assertNull(f.ledger.consume(fallback.key, generation, generation.expiresWallMs - 1))
            val late = checkNotNull(f.ledger.consume(fallback.key, generation, generation.expiresWallMs))
            assertEquals(1, late.number); assertFalse(late.early)
            // At natural expiry the ordinary disposition applies again.
            assertEquals(disposition, f.ledger.settle(late, disposition, generation.expiresWallMs)!!.disposition)
        }
        for (disposition in listOf(AbemaRenewalJobDisposition.COMPLETED, AbemaRenewalJobDisposition.DEFERRED_CLEANUP,
            AbemaRenewalJobDisposition.DEFERRED_STORAGE)) {
            val f = Fixture(); val entry = f.seed()
            val attempt = checkNotNull(f.ledger.consume(entry.key, generation, entry.dueWallMs))
            assertEquals(disposition, f.ledger.settle(attempt, disposition, entry.dueWallMs)!!.disposition)
        }
    }

    @Test fun anUntouchedEntryDueAtNaturalExpiryMovesToTheEarlyDueTime() {
        val long = AbemaRenewalGeneration(1, 1_000, 4 * 3_600_000L)
        val f = Fixture()
        f.storage.bytes = java.io.ByteArrayOutputStream().also { out -> java.io.DataOutputStream(out).use {
            it.writeInt(1); it.writeInt(1)
            it.writeUTF(INSTANCE); it.writeUTF(SECOND); it.writeInt(AbemaRenewalJobLedger.JOB_IDS.first)
            it.writeLong(1); it.writeLong(long.acceptedWallMs); it.writeLong(long.expiresWallMs)
            it.writeLong(long.expiresWallMs); it.writeInt(0); it.writeUTF(AbemaRenewalJobDisposition.DUE.name)
        } }.toByteArray()
        val ledger = f.ledger()
        val legacy = ledger.snapshot().single()
        assertEquals(long.expiresWallMs, legacy.dueWallMs)
        val moved = checkNotNull(ledger.reconcile(INSTANCE, long))
        assertEquals(abemaRenewalDueWallMs(long), moved.dueWallMs)
        assertNotEquals(legacy.key.schedule, moved.key.schedule)
        assertEquals(moved, ledger.reconcile(INSTANCE, long))
        assertEquals(listOf(moved), f.ledger().snapshot())
    }

    @Test fun stoppedBeforeDispatchCanDeferWithoutBurningAProviderAttempt() {
        val f = Fixture(); val entry = f.seed()
        f.ledger.defer(entry.key, AbemaRenewalJobDisposition.DEFERRED_STOP)
        val saved = f.ledger.snapshot().single()
        assertEquals(0, saved.attempts); assertFalse(saved.pending)
        assertNull(f.ledger.consume(entry.key, generation, Long.MAX_VALUE))
        assertEquals(saved, f.ledger().snapshot().single())
    }

    @Test fun newAcceptedGenerationRotatesEraAndIgnoresOldOutcomeAndCancellation() {
        val f = Fixture(); val old = f.seed()
        val attempt = checkNotNull(f.ledger.consume(old.key, generation, 10_000))
        val nextGeneration = AbemaRenewalGeneration(2, 11_000, 20_000)
        val next = checkNotNull(f.ledger.reconcile(INSTANCE, nextGeneration))
        assertEquals(old.key.jobId, next.key.jobId); assertNotEquals(old.key.schedule, next.key.schedule)
        f.ledger.settle(attempt, AbemaRenewalJobDisposition.DEFERRED_CLEANUP, 12_000)
        f.ledger.defer(old.key, AbemaRenewalJobDisposition.DEFERRED_STOP)
        assertEquals(next, f.ledger.snapshot().single()); assertEquals(0, next.attempts)
    }

    @Test fun forgetAndJobIdReuseDoNotLetAnOldAttemptModifyAnotherInstance() {
        val f = Fixture(); val old = f.seed()
        val attempt = checkNotNull(f.ledger.consume(old.key, generation, 10_000))
        assertNull(f.ledger.reconcile(INSTANCE, null))
        val other = checkNotNull(f.ledger.reconcile(SECOND, generation))
        assertEquals(old.key.jobId, other.key.jobId)
        f.ledger.settle(attempt, AbemaRenewalJobDisposition.COMPLETED, 10_001)
        assertEquals(other, f.ledger.snapshot().single())
    }

    @Test fun failedConsumeNeverReturnsAuthorityAndAmbiguousWriteRecoversConservatively() {
        for (afterWrite in listOf(false, true)) {
            val f = Fixture(); val entry = f.seed()
            f.storage.failWrite = !afterWrite; f.storage.failAfterWrite = afterWrite
            refused { f.ledger.consume(entry.key, generation, 10_000) }
            refused { f.ledger.snapshot() }
            f.storage.failWrite = false; f.storage.failAfterWrite = false
            assertEquals(if (afterWrite) AbemaRenewalJobDisposition.DEFERRED_INTERRUPTED else AbemaRenewalJobDisposition.DUE,
                f.ledger().snapshot().single().disposition)
        }
    }

    @Test fun failedSettlementLeavesDurableRunningMarkerForColdDeferral() {
        val f = Fixture(); val entry = f.seed()
        val attempt = checkNotNull(f.ledger.consume(entry.key, generation, 10_000))
        f.storage.failWrite = true
        refused { f.ledger.settle(attempt, AbemaRenewalJobDisposition.COMPLETED, 10_000) }
        refused { f.ledger.snapshot() }
        f.storage.failWrite = false
        assertEquals(AbemaRenewalJobDisposition.DEFERRED_INTERRUPTED, f.ledger().snapshot().single().disposition)
    }

    @Test fun malformedOrUnreadableMetadataNeverResetsToAnEmptyLedger() {
        val f = Fixture(); f.seed(); val valid = checkNotNull(f.storage.bytes).clone()
        val samples = listOf(valid.copyOf(0), valid.copyOf(valid.size - 1), valid + 0,
            ByteArray(AbemaRenewalJobLedger.MAX_BYTES + 1), valid.clone().apply { this[3] = 3 })
        for (bytes in samples) {
            f.storage.bytes = bytes
            val ledger = AbemaRenewalJobLedger(f.storage)
            refused { ledger.recoverCold() }; refused { ledger.snapshot() }
            assertArrayEquals(bytes, f.storage.bytes)
        }
        f.storage.failRead = true
        val unreadable = AbemaRenewalJobLedger(f.storage)
        refused { unreadable.recoverCold() }; refused { unreadable.snapshot() }
    }

    // The shared core writes the document byte for byte as this ledger's
    // former DataOutputStream encoder did, so existing files read unchanged.
    @Test fun theCoreDocumentIsTheFormerDataOutputStreamEncoding() {
        fun former(values: List<AbemaRenewalJobEntry>) = java.io.ByteArrayOutputStream().also { output ->
            java.io.DataOutputStream(output).use { data ->
                data.writeInt(2); data.writeInt(values.size)
                values.forEach { value ->
                    data.writeUTF(value.key.instance); data.writeUTF(value.key.schedule); data.writeInt(value.key.jobId)
                    data.writeLong(value.generation.generation); data.writeLong(value.generation.acceptedWallMs)
                    data.writeLong(value.generation.expiresWallMs); data.writeLong(value.dueWallMs)
                    data.writeInt(value.attempts); data.writeUTF(value.disposition.name); data.writeInt(value.earlyAttempts)
                }
            }
        }.toByteArray()
        val f = Fixture(); val entry = f.seed()
        assertArrayEquals(former(f.ledger.snapshot()), f.storage.bytes)
        f.ledger.consume(entry.key, generation, entry.dueWallMs)
        f.ledger.reconcile(SECOND, AbemaRenewalGeneration(3, 2_000, 1_000_000))
        assertEquals(2, f.ledger.snapshot().size)
        assertArrayEquals(former(f.ledger.snapshot()), f.storage.bytes)
        assertEquals(f.ledger.snapshot(), decodeAbemaRenewalJobMetadata(former(f.ledger.snapshot())))
        f.ledger.reconcile(INSTANCE, null); f.ledger.reconcile(SECOND, null)
        assertArrayEquals(former(emptyList()), f.storage.bytes)
    }

    @Test fun publicSchedulingObjectsKeepOpaqueIdentifiersOutOfDiagnostics() {
        val f = Fixture(); val entry = f.seed()
        val attempt = checkNotNull(f.ledger.consume(entry.key, generation, 10_000))
        for (value in listOf(f.ledger, entry, entry.key, generation, attempt)) {
            assertTrue(value.toString().contains("redacted"))
            assertFalse(value.toString().contains(INSTANCE))
        }
    }
}
