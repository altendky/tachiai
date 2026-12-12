package net.fstab.tachiai.provider.twitch

import androidx.media3.common.util.UnstableApi
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import android.os.Looper
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import net.fstab.tachiai.platform.media.NativePlaybackBudget
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

// Disposable device fixtures: injected preparations only, no networking,
// provider media, account login or saved device authorization.
@UnstableApi
@RunWith(AndroidJUnit4::class)
class PrototypeTwitchSessionDeviceTest {
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()

    @Test fun closeKeepsPreparationFinallyPendingAndCancelsTransportOffMain() {
        val entered = CountDownLatch(1)
        val holding = CountDownLatch(1)
        val finalizing = CountDownLatch(1)
        val releaseFinally = CountDownLatch(1)
        val cancelled = CountDownLatch(1)
        val settled = CountDownLatch(1)
        lateinit var session: PrototypeTwitchSession
        fun awaitFinallyRelease() {
            while (true) {
                try { check(releaseFinally.await(10, TimeUnit.SECONDS)); return }
                catch (_: InterruptedException) { /* Shutdown is not a completed finally block. */ }
            }
        }
        val preparation = object : TwitchPlaybackPreparation {
            override val acceptanceDeadlineMs = Long.MAX_VALUE
            override fun canContinue() = false
            override fun checkStored(force: Boolean) = false
            override fun resolve(replay: Boolean, resource: String,
                onStep: (net.fstab.tachiai.core.TwitchPreparationStep?, Int) -> Unit): TwitchPlaybackSource {
                try {
                    entered.countDown()
                    holding.await()
                    throw IOException("Fixture preparation ended")
                } finally {
                    finalizing.countDown()
                    awaitFinallyRelease()
                }
            }
            override fun close() {
                check(Looper.myLooper() != Looper.getMainLooper())
                cancelled.countDown()
            }
        }
        instrumentation.runOnMainSync {
            session = PrototypeTwitchSession(instrumentation.targetContext, true, "789", { true }, {},
                preparationFactory = { preparation },
                onCleanupChanged = { if (session.cleanupConfirmed) settled.countDown() })
            session.prepare(NativePlaybackBudget(60_000L, { true }))
        }
        try {
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            instrumentation.runOnMainSync { session.close() }
            assertTrue(cancelled.await(5, TimeUnit.SECONDS))
            assertTrue(finalizing.await(5, TimeUnit.SECONDS))
            assertTrue(session.cleanupPending)
            assertFalse(session.cleanupConfirmed)
            assertFalse(session.cleanupFailed)
            releaseFinally.countDown()
            assertTrue(settled.await(5, TimeUnit.SECONDS))
            assertFalse(session.cleanupPending)
            assertTrue(session.cleanupConfirmed)
        } finally {
            holding.countDown(); releaseFinally.countDown()
            instrumentation.runOnMainSync { session.close() }
        }
    }

    @Test fun failedBackgroundPreparationCloseCannotBecomeConfirmed() {
        val settled = CountDownLatch(1)
        lateinit var session: PrototypeTwitchSession
        val preparation = object : TwitchPlaybackPreparation {
            override val acceptanceDeadlineMs = Long.MAX_VALUE
            override fun canContinue() = false
            override fun checkStored(force: Boolean) = false
            override fun resolve(replay: Boolean, resource: String,
                onStep: (net.fstab.tachiai.core.TwitchPreparationStep?, Int) -> Unit): TwitchPlaybackSource = error("Must not prepare")
            override fun close() {
                check(Looper.myLooper() != Looper.getMainLooper())
                throw IOException("Fixture cancellation failed")
            }
        }
        instrumentation.runOnMainSync {
            session = PrototypeTwitchSession(instrumentation.targetContext, true, "789", { true }, {},
                preparationFactory = { preparation },
                onCleanupChanged = { if (session.cleanupFailed && !session.cleanupPending) settled.countDown() })
            session.close()
        }
        assertTrue(settled.await(5, TimeUnit.SECONDS))
        assertTrue(session.cleanupFailed)
        assertFalse(session.cleanupConfirmed)
        instrumentation.runOnMainSync { session.close() }
        assertFalse(session.cleanupConfirmed)
    }
}
