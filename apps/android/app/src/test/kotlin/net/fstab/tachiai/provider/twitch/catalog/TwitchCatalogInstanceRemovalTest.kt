package net.fstab.tachiai.provider.twitch.catalog

import java.io.IOException
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.TimeUnit
import net.fstab.tachiai.platform.storage.PrivateSecretRevision
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.platform.storage.RevisionedPrivateSecret
import net.fstab.tachiai.provider.twitch.SMART_TV_TWITCH_CLIENT_ID
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class TwitchCatalogInstanceRemovalTest {
    @get:Rule val temporary = TemporaryFolder()
    private class Memory : PrivateSecretStore {
        @Volatile var bytes: ByteArray? = null
        @Volatile var failWrite = false
        @Volatile var writeHook: (ByteArray) -> Unit = {}
        override fun read() = bytes?.copyOf()
        // Names revisions as the Android store does, so admission caches summaries.
        override fun revision(): PrivateSecretRevision = PrivateSecretRevision.of(bytes)
        override fun readRevisioned() = bytes.let { RevisionedPrivateSecret(it?.copyOf(), PrivateSecretRevision.of(it)) }
        override fun write(plaintext: ByteArray) {
            if (failWrite) throw IOException("fixture storage failure")
            writeHook(plaintext)
            bytes = plaintext.copyOf()
        }
        fun holds(text: String) = bytes?.let { String(it, Charsets.ISO_8859_1).contains(text) } == true
    }
    private inner class Fixture(lock: Boolean = false) {
        val instance = UUID.randomUUID().toString()
        val memory = Memory()
        val store = TwitchCatalogGrantStore(memory, instance,
            if (lock) temporary.newFile("$instance.lock") else null, { 1_000_000L })
        var revoked = 0
        val forgotten = mutableListOf<Boolean>()
        val failures = mutableListOf<Throwable?>()
        fun removal(worker: Executor = Executor { it.run() }) = TwitchCatalogInstanceRemoval(instance, store, worker,
            { revoked++ }, { forgotten += it }, { failures += it })
    }
    private fun replacement(token: String = "fixture-access", refresh: String = "fixture-refresh") = TwitchCatalogReplacement(
        TwitchCatalogCredentials(token, refresh, 7_200_000L),
        TwitchCatalogValidation("123", setOf(TWITCH_CATALOG_SCOPE), 7_200_000L), 7_200_000L)
    private fun connect(store: TwitchCatalogGrantStore) = store.commitConnection(store.beginConnection(), replacement())!!

    @Test fun removalClearsTheSavedGrantAndRevokesItsMaintenance() {
        val f = Fixture(); val ready = connect(f.store)
        f.removal().remove()
        assertEquals(TwitchCatalogGrantState.CLEARED, f.store.read()!!.state)
        assertNull(f.store.read()!!.credentials)
        assertFalse(f.memory.holds("fixture-access")); assertFalse(f.memory.holds("fixture-refresh"))
        assertFalse(f.store.isStoredCurrent(ready))
        assertEquals(1, f.revoked); assertEquals(listOf(true), f.forgotten); assertTrue(f.failures.isEmpty())
        assertEquals("TwitchCatalogInstanceRemoval(redacted)", f.removal().toString())
    }

    @Test fun leasesRefreshAndSaveLoseAdmissionBeforeTheQueuedForgetRuns() {
        val f = Fixture(); val ready = connect(f.store)
        assertTrue(f.store.isStoredCurrent(ready))
        // A device authorization began before the instance was deleted.
        val other = TwitchCatalogGrantStore(f.memory, f.instance, wallMs = { 1_000_000L })
        val queued = mutableListOf<Runnable>()
        f.removal(Executor { queued += it }).remove()
        assertFalse(f.store.isRevisionCurrent(ready.revision)); assertFalse(other.isStoredCurrent(ready))
        assertNull(f.store.refresh(ready) { error("A deleted instance's pair is never spent") })
        assertEquals(1, f.revoked); assertTrue(f.forgotten.isEmpty())
        queued.single().run()
        assertEquals(TwitchCatalogGrantState.CLEARED, f.store.read()!!.state)
        assertFalse(f.memory.holds("fixture-access")); assertEquals(listOf(true), f.forgotten)
    }

    @Test fun removalRacingADeviceAuthorizationSaveLeavesNoGrant() {
        val f = Fixture(); val attempt = f.store.beginConnection()
        val writing = CountDownLatch(1); val release = CountDownLatch(1)
        f.memory.writeHook = { plaintext ->
            if (String(plaintext, Charsets.ISO_8859_1).contains("fixture-access")) {
                writing.countDown(); release.await(5, TimeUnit.SECONDS)
            }
        }
        val save = Executors.newSingleThreadExecutor(); val worker = Executors.newSingleThreadExecutor()
        try {
            val saved = save.submit<TwitchCatalogStoredGrant?> { f.store.commitConnection(attempt, replacement()) }
            assertTrue(writing.await(5, TimeUnit.SECONDS))
            // The approved grant is being written but not yet published.
            f.removal(worker).remove()
            assertFalse(f.store.isRevisionCurrent(attempt.revision))
            release.countDown()
            assertNull(saved.get(5, TimeUnit.SECONDS))
            worker.submit {}.get(5, TimeUnit.SECONDS)
            assertEquals(TwitchCatalogGrantState.CLEARED, f.store.read()!!.state)
            assertFalse(f.memory.holds("fixture-access")); assertEquals(listOf(true), f.forgotten)
        } finally { release.countDown(); save.shutdownNow(); worker.shutdownNow() }
    }

    @Test fun removalRacingARefreshLeavesNoRotatedGrant() {
        val f = Fixture(); val old = connect(f.store)
        val exchanging = CountDownLatch(1); val release = CountDownLatch(1)
        val refresh = Executors.newSingleThreadExecutor(); val worker = Executors.newSingleThreadExecutor()
        try {
            val refreshed = refresh.submit<TwitchCatalogStoredGrant?> {
                f.store.refresh(old) { exchanging.countDown(); check(release.await(5, TimeUnit.SECONDS)); replacement("late-access", "late-refresh") }
            }
            assertTrue(exchanging.await(5, TimeUnit.SECONDS))
            // The refresh holds the store lock in its exchange; invalidation does not wait for it.
            f.removal(worker).remove()
            assertFalse(f.store.isRevisionCurrent(old.revision))
            release.countDown()
            assertNull(refreshed.get(5, TimeUnit.SECONDS))
            worker.submit {}.get(5, TimeUnit.SECONDS)
            assertEquals(TwitchCatalogGrantState.CLEARED, f.store.read()!!.state)
            assertFalse(f.memory.holds("late-access")); assertFalse(f.memory.holds("fixture-access"))
            assertEquals(listOf(true), f.forgotten); assertTrue(f.failures.isEmpty())
        } finally { release.countDown(); refresh.shutdownNow(); worker.shutdownNow() }
    }

    @Test fun failedForgetIsReportedAndItsPendingClearKeepsTheRecordUnreadable() {
        val f = Fixture(lock = true); val ready = connect(f.store)
        f.memory.failWrite = true
        f.removal().remove()
        assertEquals(listOf(false), f.forgotten); assertEquals(1, f.failures.size)
        assertFalse(f.store.isRevisionCurrent(ready.revision))
        assertEquals(TwitchCatalogStoreFailure.STORAGE,
            assertThrows(TwitchCatalogStoreException::class.java) { f.store.read() }.failure)
        // Forget's own retry still clears it.
        f.memory.failWrite = false
        assertTrue(f.store.forget()); assertEquals(TwitchCatalogGrantState.CLEARED, f.store.read()!!.state)
    }

    @Test fun refusedWorkerIsReportedAndTheStoreStaysInvalidated() {
        val f = Fixture(); val ready = connect(f.store)
        f.removal(Executor { throw RejectedExecutionException() }).remove()
        assertEquals(1, f.revoked); assertEquals(listOf(false), f.forgotten); assertEquals(1, f.failures.size)
        assertFalse(f.store.isRevisionCurrent(ready.revision)); assertFalse(f.store.isStoredCurrent(ready))
    }

    @Test fun removalRevokesOnlyTheDeletedInstancesMaintenance() {
        val registry = TwitchCatalogMaintenanceRegistry()
        fun scope(id: String) = TwitchCatalogMaintenanceScope("fixture-storage-$id",
            TwitchCatalogConnectionOwner(id, "Twitch", "Route title", "SYSTEM"), SMART_TV_TWITCH_CLIENT_ID, TWITCH_CATALOG_SCOPE)
        fun coordinator(onIdle: () -> Unit) = TwitchCatalogMaintenanceCoordinator(
            TwitchCatalogGrantStore(Memory(), UUID.randomUUID().toString()),
            transportFactory = { error("Registry checks cannot open transports") },
            canCommit = { error("Registry checks cannot read the owner") }, onIdle = onIdle)
        val deleted = UUID.randomUUID().toString(); val kept = UUID.randomUUID().toString()
        val first = registry.acquire(scope(deleted), ::coordinator)
        val second = registry.acquire(scope(deleted)) { error("Must share the captured owner") }
        val other = registry.acquire(scope(kept), ::coordinator)
        registry.revokeInstance(deleted)
        assertFalse(first.canContinue()); assertFalse(second.canContinue()); assertTrue(other.canContinue())
        // A later binding for the deleted id cannot adopt the revoked coordinator.
        val later = registry.acquire(scope(deleted), ::coordinator)
        assertNotSame(first.coordinator, later.coordinator)
        listOf(first, second, other, later).forEach { it.close() }
    }

    @Test fun invalidationDropsTheCachedAdmissionSummary() {
        val f = Fixture(); val ready = connect(f.store)
        assertTrue(f.store.isStoredCurrent(ready))
        val bindings = TwitchCatalogGrantStore::class.java.getDeclaredField("sharedBindings").apply { isAccessible = true }
            .get(null) as java.util.concurrent.ConcurrentHashMap<*, *>
        val shared = checkNotNull(bindings[f.instance])
        val summary = shared.javaClass.getDeclaredField("summary").apply { isAccessible = true }
        assertNotNull(summary.get(shared))
        f.removal(Executor { }).remove()
        assertNull(summary.get(shared))
    }
}
