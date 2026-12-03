package net.fstab.tachiai.feature.presentation

import java.io.IOException
import java.util.concurrent.Executor
import java.util.concurrent.Executors
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.security.cert.Certificate
import javax.net.ssl.HttpsURLConnection
import net.fstab.tachiai.platform.diagnostics.FailureReporter
import net.fstab.tachiai.platform.diagnostics.FailureStage
import net.fstab.tachiai.provider.abema.CachedAbemaHelperCleanup
import net.fstab.tachiai.provider.abema.CachedCleanupWorker
import net.fstab.tachiai.provider.abema.AbemaPublicBundleHttp
import net.fstab.tachiai.provider.abema.AbemaBorrowedSlotProfile
import net.fstab.tachiai.platform.media.NativeCleanupReceipt
import org.junit.Assert.*
import org.junit.Test

class CachedViewerCleanupCoordinatorTest {
    private class Queue : Executor {
        val tasks = ArrayDeque<Runnable>()
        var refusal: Throwable? = null
        override fun execute(command: Runnable) { refusal?.let { throw it }; tasks.add(command) }
        fun drain() { while (tasks.isNotEmpty()) tasks.removeFirst().run() }
    }
    private class Fixture {
        val events = mutableListOf<String>()
        val worker = Queue()
        val main = Queue()
        val timers = mutableListOf<Pair<Long, () -> Unit>>()
        val acknowledgments = mutableListOf<() -> Unit>()
        var clearFailure: Throwable? = null
        val owner = CachedViewerCleanupCoordinator(
            post = { main.execute(it) }, delay = { millis, task -> timers.add(millis to task) },
            closeWorker = worker, clearProxy = { _, complete ->
                events.add("clear")
                clearFailure?.let { throw it }
                acknowledgments.add(complete)
            }, changed = { events.add("changed") },
        )
        fun begin() = checkNotNull(owner.begin(FailureReporter.NONE))
        fun route(run: CachedViewerCleanupCoordinator.Run, name: String = "route", failure: Throwable? = null): AutoCloseable {
            val resource = AutoCloseable { events.add("close:$name"); failure?.let { throw it } }
            owner.route(run, resource)
            return resource
        }
        fun helper(run: CachedViewerCleanupCoordinator.Run, result: Boolean = true, failure: Throwable? = null): Any {
            val retained = Any()
            owner.helper(run, retained, { events.add("destroy"); failure?.let { throw it }; result })
            return retained
        }
        fun finish() { worker.drain(); main.drain() }
        fun timeout(millis: Long) { timers.filter { it.first == millis }.toList().forEach { it.second() } }
        fun assertPoisoned() {
            assertTrue(owner.failed); assertTrue(owner.unavailable)
            assertNull(owner.begin(FailureReporter.NONE))
        }
    }


    // #783: the first step that left a run unconfirmed is named once.
    private class CauseFixture {
        val causes = mutableListOf<ViewerCleanupCause>()
        val worker = Queue(); val main = Queue()
        val owner = CachedViewerCleanupCoordinator(post = { main.execute(it) }, delay = { _, _ -> },
            closeWorker = worker, clearProxy = { _, complete -> complete() }, changed = {}, unconfirmed = { causes += it })
        fun finish() { worker.drain(); main.drain() }
    }

    @Test fun aRefusedPreparationCancelIsTheRunsFirstCause() {
        val f = CauseFixture(); val run = checkNotNull(f.owner.begin(FailureReporter.NONE))
        f.owner.preparation(run) { false }
        f.owner.helper(run, Any(), { false })
        f.owner.end(run); f.finish()
        assertTrue(f.owner.failed)
        assertEquals(listOf(ViewerCleanupCause.CANCEL_PREPARATION), f.causes)
        assertEquals(ViewerCleanupCause.CANCEL_PREPARATION, run.firstCause)
    }

    @Test fun eachFeedAndHelperFailureNamesItsOwnFirstCause() {
        val cases = listOf<Pair<ViewerCleanupCause, (CauseFixture, CachedViewerCleanupCoordinator.Run) -> Unit>>(
            ViewerCleanupCause.FEED_KNOWN_FAILED to { f, run -> f.owner.feed(run, 0, AutoCloseable {}, knownFailed = { true }) { true } },
            ViewerCleanupCause.FEED_UNCONFIRMED to { f, run -> f.owner.feed(run, 0, AutoCloseable {}) { false } },
            ViewerCleanupCause.FEED_CLOSE to { f, run -> f.owner.feed(run, 0, AutoCloseable { throw IOException("fixture") }) { true } },
            ViewerCleanupCause.HELPER_DESTROY to { f, run -> f.owner.helper(run, Any(), { false }) },
            ViewerCleanupCause.HELPER_UNCONFIRMED to { f, run -> f.owner.helper(run, Any(), { true }) { false } },
        )
        for ((expected, setup) in cases) {
            val f = CauseFixture(); val run = checkNotNull(f.owner.begin(FailureReporter.NONE))
            setup(f, run)
            f.owner.end(run); f.finish()
            assertTrue("$expected", f.owner.failed)
            assertEquals("$expected", listOf(expected), f.causes)
        }
    }

    @Test fun aConfirmedRunReportsNoCause() {
        val f = CauseFixture(); val run = checkNotNull(f.owner.begin(FailureReporter.NONE))
        f.owner.feed(run, 0, AutoCloseable {}) { true }
        f.owner.helper(run, Any(), { true })
        f.owner.end(run); f.finish()
        assertFalse(f.owner.failed); assertFalse(f.owner.unavailable)
        assertTrue(f.causes.isEmpty()); assertNull(run.firstCause)
    }
    @Test fun destructionRefusalExceptionAndErrorRetainContextAndNeverClearOrClose() {
        for (failure in listOf(null, IOException("fixture"), AssertionError("fixture"))) {
            val f = Fixture(); val run = f.begin(); f.route(run)
            val retained = f.helper(run, result = false, failure = failure)
            f.owner.proxyWillChange(run)
            f.owner.end(run); f.finish(); f.timeout(20_000)
            f.assertPoisoned()
            assertSame(retained, run.helpers.single().retained)
            assertEquals(1, run.routes.size)
            assertFalse("clear after failed destruction", "clear" in f.events)
            assertFalse(f.events.any { it.startsWith("close:") })
        }
    }

    @Test fun successfulDuplicateFeedsDestroyBeforeAcknowledgmentAndCloseSharedRouteOnce() {
        val f = Fixture(); val run = f.begin(); val route = f.route(run)
        f.owner.route(run, route)
        repeat(2) { slot ->
            f.helper(run)
            f.owner.feed(run, slot, AutoCloseable { f.events.add("feed:$slot") }) { true }
        }
        f.owner.proxyWillChange(run)
        f.owner.end(run); f.owner.end(run)
        assertEquals(2, f.events.count { it == "destroy" })
        assertTrue(f.events.lastIndexOf("destroy") < f.events.indexOf("clear"))
        f.finish(); assertFalse("close:route" in f.events)
        f.acknowledgments.single()(); f.acknowledgments.single()()
        f.finish()
        assertEquals(1, f.events.count { it == "close:route" })
        assertFalse(f.owner.unavailable)
        assertTrue(run.helpers.isEmpty()); assertTrue(run.routes.isEmpty())
        assertNotNull(f.owner.begin(FailureReporter.NONE))
    }

    @Test fun lostOrLateClearAfterTimeoutNeverClosesRoutesOrReadmits() {
        val f = Fixture(); val run = f.begin(); f.route(run); f.helper(run)
        f.owner.proxyWillChange(run); f.owner.end(run)
        f.timeout(3_000); f.assertPoisoned()
        f.acknowledgments.single()(); f.finish()
        assertFalse("close:route" in f.events); f.assertPoisoned()
    }

    @Test fun clearExceptionAndErrorKeepBackendStronglyOwned() {
        for (failure in listOf(IOException("fixture"), AssertionError("fixture"))) {
            val f = Fixture(); f.clearFailure = failure
            val run = f.begin(); f.route(run); f.helper(run)
            f.owner.proxyWillChange(run); f.owner.end(run); f.finish()
            f.assertPoisoned(); assertEquals(1, run.routes.size)
            assertFalse("close:route" in f.events)
        }
    }

    @Test fun cancelledProducerRegistersLateRouteBeforeActivityDeliveryAndCleanupWaitsForCompletion() {
        val f = Fixture(); val run = f.begin(); var cancellation = 0
        f.owner.preparation(run) { cancellation++; true }
        f.owner.end(run)
        f.route(run) // Worker registration happens before an Activity callback.
        f.finish(); assertFalse("close:route" in f.events)
        assertEquals(1, cancellation); assertFalse(f.owner.current(run))
        f.owner.prepared(run, true); f.finish()
        assertEquals(1, f.events.count { it == "close:route" })
        assertFalse(f.owner.unavailable)
    }

    @Test fun producerTimeoutRetainsLateRoutesAndFailedCancellationNeverReopensAdmission() {
        for (confirmed in listOf(true, false)) {
            val f = Fixture(); val run = f.begin()
            f.owner.preparation(run) { confirmed }
            f.owner.end(run); f.timeout(20_000)
            f.route(run); f.owner.prepared(run, confirmed); f.finish()
            f.assertPoisoned(); assertEquals(1, run.routes.size)
            assertFalse("close:route" in f.events)
        }
    }

    @Test fun oldCallbacksCannotCloseReplacementRunOrOverwriteItsAdmission() {
        val f = Fixture(); val old = f.begin(); f.route(old, "old"); f.helper(old)
        f.owner.proxyWillChange(old); f.owner.end(old)
        val oldAck = f.acknowledgments.single(); oldAck(); f.finish()
        val replacement = f.begin(); f.route(replacement, "new")
        oldAck(); f.owner.end(old); f.owner.prepared(old, false)
        f.timeout(3_000); f.timeout(20_000); f.finish()
        assertTrue(f.owner.current(replacement))
        assertFalse("close:new" in f.events); assertFalse(f.owner.failed)
    }

    @Test fun reentrantFeedDisposalAndFailedFeedCloseAreOnceOnlyAndRetained() {
        val f = Fixture(); val run = f.begin(); f.route(run); f.helper(run)
        f.owner.proxyWillChange(run)
        f.owner.feed(run, 0, AutoCloseable { f.events.add("feed:0"); f.owner.end(run); throw AssertionError("fixture") }) { false }
        assertFalse(f.owner.closeFeed(run, 0)); f.owner.end(run); f.finish()
        assertEquals(1, f.events.count { it == "feed:0" })
        f.assertPoisoned(); assertEquals(1, run.feeds.size)
        assertFalse("close:route" in f.events)
    }

    @Test fun backendFailurePoisonsAcrossNewActivityAndNoOpRetryIsNotConfirmation() {
        val f = Fixture(); val run = f.begin(); f.route(run, failure = AssertionError("fixture")); f.helper(run)
        f.owner.proxyWillChange(run); f.owner.end(run); f.acknowledgments.single()(); f.finish()
        f.assertPoisoned()
        f.owner.end(run); f.finish()
        assertEquals(1, f.events.count { it == "close:route" })
        assertEquals(1, run.routes.size)
    }

    @Test fun twitchOnlyRunClosesWithoutTouchingChromiumProxy() {
        val f = Fixture(); val run = f.begin(); f.route(run)
        f.owner.feed(run, 0, AutoCloseable { f.events.add("twitch") }) { true }
        f.owner.end(run); f.finish()
        assertEquals(listOf("twitch", "close:route"), f.events.filter { it == "twitch" || it.startsWith("close:") })
        assertFalse("clear" in f.events); assertFalse(f.owner.unavailable)
    }

    @Test fun helperRegisteredBeforeConfigurationFailureRetainsDestructionReceiptSeparately() {
        for (failureStage in listOf(FailureStage.WEBVIEW_STOP, FailureStage.WEBVIEW_DESTROY)) {
            val f = Fixture(); val run = f.begin(); f.route(run)
            val helper = CachedAbemaHelperCleanup(Any(), listOf(
                FailureStage.WEBVIEW_STOP to { if (failureStage == FailureStage.WEBVIEW_STOP) throw AssertionError("fixture") },
                FailureStage.WEBVIEW_DESTROY to { f.events.add("destroy"); if (failureStage == FailureStage.WEBVIEW_DESTROY) throw IOException("fixture") },
            ), FailureReporter.NONE)
            f.owner.helper(run, helper, helper::destroy) { !helper.cleanupFailed }
            f.owner.proxyWillChange(run)
            // Browser configuration failed before a session was returned.
            f.owner.end(run); f.finish()
            assertEquals(failureStage != FailureStage.WEBVIEW_DESTROY, helper.destructionConfirmed)
            assertTrue(helper.cleanupFailed); f.assertPoisoned()
            assertFalse("clear" in f.events); assertFalse("close:route" in f.events)
        }
    }

    @Test fun failedAbemaSlotWithConfirmedCleanupKeepsHealthyTwitchAndSharedRouteAlive() {
        val f = Fixture(); val run = f.begin(); val shared = f.route(run)
        f.owner.route(run, shared); f.helper(run)
        f.owner.feed(run, 0, AutoCloseable { f.events.add("abema") }) { true }
        f.owner.feed(run, 1, AutoCloseable { f.events.add("twitch") }) { true }
        f.owner.proxyWillChange(run)
        assertTrue(f.owner.closeFeed(run, 0))
        assertTrue(f.owner.current(run)); assertFalse("twitch" in f.events)
        assertFalse("clear" in f.events); assertFalse("close:route" in f.events)
        f.owner.end(run); f.acknowledgments.single()(); f.finish()
        assertEquals(1, f.events.count { it == "abema" })
        assertEquals(1, f.events.count { it == "twitch" })
        assertEquals(1, f.events.count { it == "close:route" })
    }

    @Test fun confirmedClosedSlotCanBeReplacedWithoutClosingHealthyFeedOrRoute() {
        val f = Fixture(); val run = f.begin(); f.route(run); f.helper(run)
        var oldCloses = 0; var healthyCloses = 0; var replacementCloses = 0
        val old = AutoCloseable { oldCloses++ }
        f.owner.feed(run, 0, old) { true }
        f.owner.feed(run, 1, AutoCloseable { healthyCloses++ }) { true }
        assertFalse(f.owner.feedClosed(run, 0))
        assertFalse(f.owner.retireClosedFeed(run, 0))
        assertTrue(f.owner.closeFeed(run, 0))
        assertTrue(f.owner.feedClosed(run, 0))
        assertSame(old, run.feeds.getValue(0).resource)
        assertTrue(f.owner.retireClosedFeed(run, 0))
        assertSame(old, run.retiredFeeds.single().resource)
        assertEquals(0, healthyCloses)
        assertFalse(f.events.any { it.startsWith("close:") || it == "destroy" || it == "clear" })
        f.owner.feed(run, 0, AutoCloseable { replacementCloses++ }) { true }
        assertFalse(f.owner.feedClosed(run, 0))
        assertFalse(f.owner.retireClosedFeed(run, 0))
        assertThrows(IllegalStateException::class.java) {
            f.owner.feed(run, 0, AutoCloseable {}) { true }
        }
        f.owner.end(run); f.finish()
        assertEquals(1, oldCloses); assertEquals(1, healthyCloses); assertEquals(1, replacementCloses)
        assertEquals(1, f.events.count { it == "close:route" })
        assertTrue(run.retiredFeeds.isEmpty())
    }

    @Test fun repeatedReplacementsKeepEveryRetiredReceiptWithoutClosingAnyTwice() {
        val f = Fixture(); val run = f.begin(); f.route(run)
        var closes = 0
        repeat(3) {
            f.owner.feed(run, 0, AutoCloseable { closes++ }) { true }
            assertTrue(f.owner.closeFeed(run, 0))
            assertTrue(f.owner.retireClosedFeed(run, 0))
            assertTrue(f.owner.retireClosedFeed(run, 0))
        }
        assertEquals(3, run.retiredFeeds.size)
        assertEquals(3, closes)
        f.owner.end(run); f.finish()
        assertEquals(3, closes); assertFalse(f.owner.unavailable)
    }

    @Test fun pendingOrUncertainCleanupCannotRetireItsSlot() {
        for (uncertainty in listOf("pending", "unconfirmed", "failed", "unknown")) {
            val f = Fixture(); val run = f.begin(); f.route(run)
            var pending = true; var confirmed = false; var failed = false; var unknown = false
            val old = AutoCloseable {}
            f.owner.feed(run, 0, old, pending = { pending }, knownFailed = { failed }) {
                if (unknown) throw IOException("Synthetic receipt failure")
                confirmed
            }
            assertTrue(f.owner.closeFeed(run, 0))
            when (uncertainty) {
                "pending" -> confirmed = true
                "unconfirmed" -> pending = false
                "failed" -> { pending = false; confirmed = true; failed = true }
                "unknown" -> { pending = false; unknown = true }
            }
            assertFalse(uncertainty, f.owner.feedClosed(run, 0))
            assertFalse(uncertainty, f.owner.retireClosedFeed(run, 0))
            assertSame(old, run.feeds.getValue(0).resource)
            assertTrue(run.retiredFeeds.isEmpty())
            if (uncertainty == "pending") {
                pending = false
                assertTrue(f.owner.feedClosed(run, 0))
                assertTrue(f.owner.retireClosedFeed(run, 0))
            }
        }
    }

    @Test fun refusedCloseCannotRetireEvenIfReceiptClaimsConfirmation() {
        val f = Fixture(); val run = f.begin(); f.route(run)
        val resource = AutoCloseable { throw IOException("Synthetic close refusal") }
        f.owner.feed(run, 0, resource) { true }
        assertFalse(f.owner.closeFeed(run, 0))
        assertFalse(f.owner.feedClosed(run, 0)); assertFalse(f.owner.retireClosedFeed(run, 0))
        assertSame(resource, run.feeds.getValue(0).resource)
        assertTrue(run.retiredFeeds.isEmpty())
    }

    @Test fun absentSlotIsReusableOnlyInCurrentActiveRun() {
        val f = Fixture(); val old = f.begin()
        assertTrue(f.owner.feedClosed(old, 0)); assertTrue(f.owner.retireClosedFeed(old, 0))
        f.owner.end(old); f.finish()
        val next = f.begin()
        f.owner.feed(next, 0, AutoCloseable {}) { true }
        assertFalse(f.owner.feedClosed(old, 0)); assertFalse(f.owner.retireClosedFeed(old, 0))
        assertEquals(1, next.feeds.size)
        assertTrue(f.owner.current(next))
        f.owner.end(next)
        assertFalse(f.owner.feedClosed(next, 1)); assertFalse(f.owner.retireClosedFeed(next, 1))
    }

    @Test fun lateRetiredReceiptFailureStopsReplacementAndRetainsRoute() {
        val f = Fixture(); val run = f.begin(); val route = f.route(run)
        var failed = false; var replacementCloses = 0
        f.owner.feed(run, 0, AutoCloseable {}, knownFailed = { failed }) { !failed }
        assertTrue(f.owner.closeFeed(run, 0)); assertTrue(f.owner.retireClosedFeed(run, 0))
        f.owner.feed(run, 0, AutoCloseable { replacementCloses++ }) { true }
        failed = true
        assertFalse(f.owner.feedClosed(run, 1)); assertFalse(f.owner.retireClosedFeed(run, 1))
        f.owner.feedCleanupChanged(run); f.finish()
        f.assertPoisoned(); assertEquals(1, replacementCloses)
        assertSame(route, run.routes.single()); assertEquals(1, run.retiredFeeds.size)
        assertFalse("close:route" in f.events)
    }

    @Test fun nativeCleanupFailureRemainsUncertainEvenWhenHelperDestructionSucceeds() {
        val f = Fixture(); val run = f.begin(); f.route(run)
        val helper = CachedAbemaHelperCleanup(Any(), listOf(FailureStage.WEBVIEW_DESTROY to {}), FailureReporter.NONE)
        f.owner.helper(run, helper, helper::destroy)
        f.owner.feed(run, 0, AutoCloseable { throw IOException("Synthetic native close") }) { false }
        f.owner.proxyWillChange(run); f.owner.end(run); f.finish()
        assertTrue(helper.destructionConfirmed); f.assertPoisoned()
        assertFalse("clear" in f.events); assertFalse("close:route" in f.events)
    }

    @Test fun refusedOrTimedOutCleanupWorkerCannotLaterCloseRetainedRoute() {
        for (refusal in listOf(null, AssertionError("Synthetic dispatch failure"))) {
            val f = Fixture(); val run = f.begin(); f.route(run)
            f.worker.refusal = refusal
            f.owner.end(run); f.timeout(20_000); f.finish()
            f.assertPoisoned(); assertFalse("close:route" in f.events)
        }
    }

    @Test fun synchronousClearAndWorkerCallbacksFinishBeforeNextRunWithoutStaleTimeoutEffects() {
        val timers = mutableListOf<() -> Unit>(); val events = mutableListOf<String>()
        val owner = CachedViewerCleanupCoordinator(post = { it() }, delay = { _, task -> timers.add(task) },
            closeWorker = Executor { it.run() }, clearProxy = { _, complete -> events.add("clear"); complete(); complete() }, changed = {})
        val old = checkNotNull(owner.begin(FailureReporter.NONE))
        owner.route(old, AutoCloseable { events.add("close") })
        owner.helper(old, Any(), { events.add("destroy"); owner.end(old); true })
        owner.proxyWillChange(old); owner.end(old)
        assertEquals(listOf("destroy", "clear", "close"), events)
        val next = checkNotNull(owner.begin(FailureReporter.NONE))
        timers.forEach { it() }
        assertTrue(owner.current(next)); assertFalse(owner.failed)
    }

    @Test fun nativeSelfCloseFailureThenSessionDisposalKeepsActualCleanupReceiptUnconfirmed() {
        val f = Fixture(); val run = f.begin(); f.route(run); f.helper(run)
        val native = NativeCleanupReceipt(); var releases = 0
        native.own(30) { releases++; throw AssertionError("Synthetic player self-close") }
        assertThrows(AssertionError::class.java) { native.close() }
        f.owner.feed(run, 0, AutoCloseable { native.close() }) { native.confirmed }
        f.owner.proxyWillChange(run); f.owner.end(run); f.finish()
        f.assertPoisoned(); assertEquals(1, releases)
        assertFalse("clear" in f.events); assertFalse("close:route" in f.events)
    }

    @Test fun workerDisconnectFailureRacingMainDisposalSettlesBeforeRouteCleanupAdmission() {
        val f = Fixture(); val run = f.begin(); f.route(run); f.helper(run)
        val entered = CountDownLatch(1); val release = CountDownLatch(1); val settled = CountDownLatch(1)
        val failure = AtomicBoolean(); val finalized = AtomicBoolean()
        val receipt = NativeCleanupReceipt()
        val http = AbemaPublicBundleHttp(open = { url -> object : HttpsURLConnection(url) {
            override fun getResponseCode(): Int {
                entered.countDown()
                while (true) { try { check(release.await(5, TimeUnit.SECONDS)); break } catch (_: InterruptedException) {} }
                return 503
            }
            override fun disconnect() { throw IOException("Synthetic disconnect refusal") }
            override fun connect() = error("No network permitted")
            override fun usingProxy() = false
            override fun getCipherSuite() = "fixture"
            override fun getLocalCertificates(): Array<Certificate>? = null
            override fun getServerCertificates(): Array<Certificate> = emptyArray()
        } }, onFailure = { failure.set(true) }, onConnectionOwned = { connection -> receipt.own(10) { connection.disconnect() } })
        val executor = Executors.newSingleThreadExecutor()
        val worker = CachedCleanupWorker(executor) {
            try { receipt.close() } catch (_: Throwable) { failure.set(true) }
            finalized.set(true)
            f.main.execute { f.owner.feedCleanupChanged(run) }
            settled.countDown()
        }
        f.owner.feed(run, 0, AutoCloseable {
            try { http.close() } finally { worker.shutdownNow() }
        }, pending = { worker.pending || !finalized.get() }) { !failure.get() }
        f.owner.proxyWillChange(run)
        worker.execute { try { http.fetch() } catch (_: Throwable) { /* Fixed synthetic failure. */ } }
        try {
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            f.owner.end(run)
            assertFalse("clear" in f.events); assertFalse("close:route" in f.events)
            release.countDown(); assertTrue(settled.await(5, TimeUnit.SECONDS)); f.finish()
            f.assertPoisoned(); assertFalse("clear" in f.events); assertFalse("close:route" in f.events)
            assertFalse(receipt.confirmed)
        } finally { release.countDown(); executor.shutdownNow() }
    }

    @Test fun lateFailedReceiptDuringClearOrBeforeWorkerCloseCannotReleaseBackend() {
        for (acknowledge in listOf(false, true)) {
            val f = Fixture(); val run = f.begin(); f.route(run); f.helper(run)
            val native = NativeCleanupReceipt { f.main.execute { f.owner.feedCleanupChanged(run) } }
            f.owner.feed(run, 0, AutoCloseable { native.close() }) { native.confirmed }
            f.owner.proxyWillChange(run); f.owner.end(run)
            assertTrue(native.confirmed)
            if (acknowledge) f.acknowledgments.single()()
            assertThrows(IOException::class.java) { native.own(20) {} }
            // Worker checking the dynamic receipt must be safe even before
            // the queued failure notification arrives.
            f.finish(); f.assertPoisoned()
            assertFalse(f.events.any { it.startsWith("close:") })
            assertEquals(1, run.feeds.size)
        }
    }

    @Test fun borrowedProfileMustSettleAndConfirmBeforeTheNativeRouteCanClose() {
        for (disconnectFails in listOf(false, true)) {
            val f = Fixture(); val run = f.begin(); val route = f.route(run); f.helper(run)
            val entered = CountDownLatch(1); val release = CountDownLatch(1); val settled = CountDownLatch(1)
            val operation = AbemaBorrowedSlotProfile({ url -> object : HttpsURLConnection(url) {
                override fun getResponseCode(): Int {
                    entered.countDown()
                    while (true) {
                        try { check(release.await(5, TimeUnit.SECONDS)); break }
                        catch (_: InterruptedException) { /* Wait for actual transport completion. */ }
                    }
                    return 200
                }
                override fun disconnect() { if (disconnectFails) throw IOException("Synthetic profile close refusal") }
                override fun connect() = error("No network permitted")
                override fun usingProxy() = false
                override fun getCipherSuite() = "fixture"
                override fun getLocalCertificates(): Array<Certificate>? = null
                override fun getServerCertificates(): Array<Certificate> = emptyArray()
            } }, { true }, { 1000 }, { 2000 }, 45000)
            val executor = Executors.newSingleThreadExecutor()
            val worker = CachedCleanupWorker(executor) {
                f.main.execute { f.owner.feedCleanupChanged(run) }; settled.countDown()
            }
            f.owner.feed(run, 0, AutoCloseable { operation.cancel(); worker.shutdownNow() },
                pending = { worker.pending }) { operation.cleanupConfirmed }
            f.owner.proxyWillChange(run)
            worker.execute { try { operation.read("fixture", "private-bearer") } catch (_: Throwable) { } }
            try {
                assertTrue(entered.await(5, TimeUnit.SECONDS))
                f.owner.end(run); f.finish()
                assertFalse("clear" in f.events); assertFalse("close:route" in f.events)
                release.countDown(); assertTrue(settled.await(5, TimeUnit.SECONDS)); f.finish()
                if (disconnectFails) {
                    f.assertPoisoned(); assertSame(route, run.routes.single())
                    assertFalse("clear" in f.events); assertFalse("close:route" in f.events)
                } else {
                    assertTrue(operation.cleanupConfirmed)
                    f.acknowledgments.single()(); f.finish()
                    assertEquals(1, f.events.count { it == "close:route" })
                    assertFalse(f.owner.unavailable)
                }
            } finally { release.countDown(); executor.shutdownNow() }
        }
    }

    @Test fun failedReceiptBeforeQueuedSuccessPublicationRetainsOwnerAndBlocksReplacement() {
        val f = Fixture(); val run = f.begin(); val route = f.route(run); val helper = f.helper(run)
        val native = NativeCleanupReceipt { f.main.execute { f.owner.feedCleanupChanged(run) } }
        f.owner.feed(run, 0, AutoCloseable { native.close() }) { native.confirmed }
        f.owner.proxyWillChange(run); f.owner.end(run)
        f.acknowledgments.single()()
        f.worker.drain()
        assertEquals(1, f.events.count { it == "close:route" })
        assertEquals(CachedViewerCleanupCoordinator.Run.Phase.CLOSING, run.phase)
        assertTrue(f.owner.unavailable)
        native.failed()
        // The queued success callback precedes the failure notification, so
        // publication must inspect the actual receipt rather than its queue.
        f.main.drain()
        f.assertPoisoned()
        assertEquals(1, run.feeds.size)
        assertSame(route, run.routes.single()); assertSame(helper, run.helpers.single().retained)
        assertFalse(native.confirmed)
    }

    @Test fun asynchronousNativeConsumersKeepHelpersAndRoutesUntilBothPlayersRelease() {
        val f = Fixture(); val run = f.begin(); f.route(run); f.helper(run)
        val network = Queue()
        val receipts = (0..1).map { slot ->
            NativeCleanupReceipt().also { receipt ->
                receipt.own(10) { f.events.add("network:$slot") }
                receipt.own(30, ownerThread = true) { f.events.add("player:$slot") }
                f.owner.feed(run, slot, AutoCloseable {
                    receipt.closeAsync(network, f.main, { f.owner.feedCleanupChanged(run) }, { fail("Unexpected failure") })
                }, pending = { receipt.pending }) { receipt.confirmed }
            }
        }
        f.owner.proxyWillChange(run); f.owner.end(run); f.finish()
        assertTrue(receipts.all { it.pending }); assertFalse(f.owner.failed)
        assertFalse("destroy" in f.events); assertFalse("clear" in f.events)
        network.drain()
        assertFalse("destroy" in f.events); assertFalse(f.events.any { it.startsWith("player:") })
        f.main.tasks.removeFirst().run()
        assertFalse("destroy" in f.events); assertNull(f.owner.begin(FailureReporter.NONE))
        f.main.drain()
        assertTrue(receipts.all { it.confirmed }); assertEquals(1, f.events.count { it == "destroy" })
        assertFalse("close:route" in f.events)
        f.acknowledgments.single()(); f.finish()
        assertEquals(1, f.events.count { it == "close:route" }); assertFalse(f.owner.unavailable)
    }

    @Test fun asynchronousTransportFailureStillReleasesPlayerButRetainsRouteOwnership() {
        val f = Fixture(); val run = f.begin(); val route = f.route(run); f.helper(run)
        val network = Queue(); var failed = false; var released = false
        val receipt = NativeCleanupReceipt { failed = true }
        receipt.own(10) { throw IOException("Synthetic disconnect failure") }
        receipt.own(30, ownerThread = true) { released = true }
        f.owner.feed(run, 0, AutoCloseable {
            receipt.closeAsync(network, f.main, { f.owner.feedCleanupChanged(run) }, {})
        }, pending = { receipt.pending }, knownFailed = { failed }) { receipt.confirmed }
        f.owner.proxyWillChange(run); f.owner.end(run)
        network.drain(); f.main.drain(); f.finish()
        assertTrue(released); assertFalse(receipt.pending); assertFalse(receipt.confirmed)
        f.assertPoisoned(); assertSame(route, run.routes.single())
        assertFalse("clear" in f.events); assertFalse("close:route" in f.events)
    }

    @Test fun knownFailureWithPendingWorkerStopsGroupImmediatelyAndStartsCleanupDeadline() {
        val f = Fixture(); val run = f.begin(); f.route(run); f.helper(run)
        var siblingCloses = 0
        f.owner.feed(run, 0, AutoCloseable { /* Already closed session returns Unit. */ },
            pending = { true }, knownFailed = { true }) { false }
        f.owner.feed(run, 1, AutoCloseable { siblingCloses++ }) { true }
        assertFalse(f.owner.closeFeed(run, 0))
        assertEquals(CachedViewerCleanupCoordinator.Run.Phase.ENDING, run.phase)
        assertFalse(f.owner.current(run)); assertEquals(1, siblingCloses)
        assertTrue(f.timers.any { it.first == 20_000L })
        assertFalse("clear" in f.events); f.finish()
        assertFalse(f.events.any { it.startsWith("close:") })
        f.timeout(20_000); f.assertPoisoned(); assertEquals(2, run.feeds.size)
    }
    @Test fun failureArrivingDuringBenignPendingCleanupStopsPreviouslyHealthySiblingNow() {
        val f = Fixture(); val run = f.begin(); f.route(run); f.helper(run)
        var failed = false; var siblingCloses = 0
        f.owner.feed(run, 0, AutoCloseable {}, pending = { true }, knownFailed = { failed }) { false }
        f.owner.feed(run, 1, AutoCloseable { siblingCloses++ }) { true }
        assertTrue(f.owner.closeFeed(run, 0)); assertTrue(f.owner.current(run))
        assertEquals(0, siblingCloses); assertTrue(f.timers.isEmpty())
        failed = true; f.owner.feedCleanupChanged(run)
        assertEquals(CachedViewerCleanupCoordinator.Run.Phase.ENDING, run.phase)
        assertEquals(1, siblingCloses); assertTrue(f.timers.any { it.first == 20_000L })
        assertFalse("clear" in f.events); f.finish()
        assertFalse(f.events.any { it.startsWith("close:") })
        f.timeout(20_000); f.assertPoisoned()
    }

    @Test fun unattemptedConsumerFailureNotificationStopsGroupBeforeGenericFeedFailureCallback() {
        val f = Fixture(); val run = f.begin(); f.route(run); f.helper(run)
        var failed = false; var consumerCloses = 0; var siblingCloses = 0
        f.owner.feed(run, 0, AutoCloseable { consumerCloses++ }, pending = { true }, knownFailed = { failed }) { false }
        f.owner.feed(run, 1, AutoCloseable { siblingCloses++ }) { true }
        assertFalse(checkNotNull(run.feeds[0]).attempted)
        failed = true; f.owner.feedCleanupChanged(run)
        assertEquals(CachedViewerCleanupCoordinator.Run.Phase.ENDING, run.phase)
        assertEquals(1, consumerCloses); assertEquals(1, siblingCloses)
        assertTrue(f.timers.any { it.first == 20_000L }); assertFalse("clear" in f.events)
        f.finish(); assertFalse(f.events.any { it.startsWith("close:") })
        f.timeout(20_000); f.assertPoisoned()
    }

    // #271: a playback route switch is a producer within the active run.
    @Test fun routeSwitchProducerHoldsRouteClosingAndConfirmedSwitchedAwayRouteLeavesTheRun() {
        val f = Fixture(); val run = f.begin(); val old = f.route(run, "old")
        f.owner.preparation(run) { true }; f.owner.prepared(run, true)
        assertTrue(f.owner.producing(run)); assertFalse(f.owner.producing(run))
        f.owner.retireRoute(run, old, confirmed = true)
        f.owner.end(run)
        f.route(run, "new") // The switch's worker registers before posting its result.
        f.finish(); assertFalse("close:new" in f.events)
        f.owner.prepared(run, true); f.finish()
        assertEquals(listOf("close:new"), f.events.filter { it.startsWith("close:") })
        assertFalse(f.owner.unavailable)
    }

    // A route switch whose new route is then refused (an ABEMA 403 on a
    // non-Japan route) and whose run ends, by all feeds failing or by Stop:
    // cleanup closes both runs' routes at once instead of timing out.
    @Test fun runEndingAfterARouteSwitchClosesItsRoutesWithoutTheDeadline() {
        for (endBeforeResult in listOf(false, true)) {
            val f = Fixture(); val run = f.begin(); val old = f.route(run, "old")
            f.owner.preparation(run) { true }; f.owner.prepared(run, true)
            f.owner.retireRoute(run, old, confirmed = true)
            var started: AutoCloseable? = null
            assertTrue(f.owner.produce(run, f.worker, { true }, create = { f.route(run, "new") }) { started = it })
            if (endBeforeResult) f.owner.end(run)
            f.finish(); f.finish() // The result, then any route close it admits.
            assertNotNull("$endBeforeResult", started)
            if (!endBeforeResult) { assertTrue(f.owner.current(run)); f.owner.end(run); f.finish() }
            assertEquals("$endBeforeResult", listOf("close:new"), f.events.filter { it.startsWith("close:") })
            assertFalse("$endBeforeResult", f.owner.unavailable)
            f.timeout(20_000); assertFalse("$endBeforeResult", f.owner.failed)
        }
    }

    @Test fun aSwitchRouteThatCannotBeCreatedOrQueuedStillLetsTheRunClose() {
        val f = Fixture(); val run = f.begin(); f.route(run, "old")
        f.owner.preparation(run) { true }; f.owner.prepared(run, true)
        var results = 0
        assertTrue(f.owner.produce<AutoCloseable>(run, f.worker, { true }, create = { throw IOException("fixture") }) {
            assertNull(it); results++
        })
        f.finish(); assertEquals(1, results)
        f.worker.refusal = java.util.concurrent.RejectedExecutionException("fixture")
        assertFalse(f.owner.produce(run, f.worker, { true }, create = { f.route(run, "never") }) { results++ })
        f.worker.refusal = null
        assertEquals(1, results)
        f.owner.end(run); f.finish()
        assertEquals(listOf("close:old"), f.events.filter { it.startsWith("close:") })
        assertFalse(f.owner.unavailable)
    }

    @Test fun unconfirmedSwitchedAwayRouteEndsAndPoisonsTheRun() {
        val f = Fixture(); val run = f.begin(); val old = f.route(run, "old")
        f.owner.retireRoute(run, old, confirmed = false)
        assertFalse(f.owner.current(run)); assertFalse(f.owner.producing(run))
        f.finish(); f.assertPoisoned()
        assertEquals(1, run.routes.size)
    }
}
