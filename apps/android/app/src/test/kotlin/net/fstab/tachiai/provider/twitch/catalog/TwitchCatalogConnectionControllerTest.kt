package net.fstab.tachiai.provider.twitch.catalog

import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.core.TwitchAccountStatus
import net.fstab.tachiai.core.TwitchAuthFailure
import net.fstab.tachiai.core.TwitchSignInFailure
import net.fstab.tachiai.core.TwitchSignInProgress
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.twitchAccountStatusText
import net.fstab.tachiai.provider.twitch.*
import net.fstab.tachiai.platform.diagnostics.*
import org.junit.Assert.*
import org.junit.Test

class TwitchCatalogConnectionControllerTest {
    private class Storage : PrivateSecretStore {
        var bytes: ByteArray? = null
        var failWrites = false
        var reads = 0
        var beforeWrite: () -> Unit = {}
        var onRead: () -> Unit = {}
        override fun read(): ByteArray? { reads++; onRead(); return bytes?.copyOf() }
        override fun write(plaintext: ByteArray) {
            beforeWrite()
            if (failWrites) throw java.io.IOException()
            bytes = plaintext.copyOf()
        }
    }
    private class Fixture : TwitchCatalogConnectionBinding {
        val id = UUID.randomUUID().toString()
        var selected = TwitchCatalogConnectionOwner(id, "Fixture Twitch", "Fixture route", "first")
        val storage = Storage()
        var clock = 1_000L
        val store = TwitchCatalogGrantStore(storage, id, wallMs = { 1_000_000L + clock })
        val polls = AtomicInteger()
        val devices = AtomicInteger()
        val validations = AtomicInteger()
        val ownerReads = AtomicInteger()
        val revoked = java.util.Collections.synchronizedList(mutableListOf<String>())
        var closeFailure = false
        var sharedMaintenance = false
        lateinit var createdSession: TwitchCatalogSession
        private class Scheduled(val due: Long, val callback: () -> Unit) { var cancelled = false }
        private val scheduled = mutableListOf<Scheduled>()
        private val maintenanceWork = ArrayDeque<() -> Unit>()
        private val maintenance by lazy { TwitchCatalogMaintenanceCoordinator(store,
            transportFactory = { gate -> transport(gate) }, canCommit = { !closed && !ownerFailure },
            wallMs = { 1_000_000L + clock }, monotonicMs = { clock },
            schedule = { delay, callback ->
                Scheduled(clock + delay, callback).also(scheduled::add).let { pending ->
                    AutoCloseable { pending.cancelled = true }
                }
            }, dispatch = { work -> maintenanceWork.addLast(work); true }) }
        fun runNextMaintenance() {
            val next = checkNotNull(scheduled.filter { !it.cancelled }.minByOrNull { it.due })
            clock = next.due; next.cancelled = true; next.callback()
        }
        fun drainMaintenance() { while (maintenanceWork.isNotEmpty()) maintenanceWork.removeFirst().invoke() }
        fun runOneMaintenance() { maintenanceWork.removeFirst().invoke() }
        fun saveProviderBounded() {
            val wall = 1_000_000L + clock
            checkNotNull(store.commitConnection(store.beginConnection(), TwitchCatalogReplacement(
                TwitchCatalogCredentials("fixture-access", "fixture-refresh", 120_000),
                TwitchCatalogValidation("fixture-user", setOf(TWITCH_CATALOG_SCOPE), null), 120_000,
                providerExpiresAtMs = wall + 120_000, savedAtMs = wall)))
        }
        var pollStatus = 200
        var pollOverrides: Map<String, Any?> = emptyMap()
        var validationOverrides: Map<String, Any?> = emptyMap()
        var validationNetworkFailure = false
        var validationStatus = 200
        var onValidation: () -> Unit = {}
        var onClose: () -> Unit = {}
        var onRevoke: () -> Unit = {}
        @Volatile var closed = false
        var ownerFailure = false
        // Legacy recreation cases reuse this fixture after close; that flag
        // records teardown, not the admission of a newly created binding.
        override fun canPublishLocally() = !sharedMaintenance || maintenance.canPublishLocally
        override fun owner(): TwitchCatalogConnectionOwner {
            ownerReads.incrementAndGet()
            if (ownerFailure) throw java.io.IOException("fixture-access")
            return selected
        }
        override fun session() = TwitchCatalogSession(store, { transport { true } },
            wallMs = { 1_000_000L + clock }, monotonicMs = { clock },
            maintenance = if (sharedMaintenance) maintenance else null).also { createdSession = it }
        override fun transport(canRequest: () -> Boolean) = object : TwitchCatalogTransport {
            override fun device(): DeviceAuthResponse {
                check(canRequest()); devices.incrementAndGet()
                return DeviceAuthResponse(200, mapOf("device_code" to "fixture-device", "user_code" to "FIXTURE123",
                    "verification_uri" to "https://www.twitch.tv/activate", "expires_in" to 60, "interval" to 1))
            }
            override fun poll(deviceCode: String): DeviceAuthResponse {
                check(canRequest()); polls.incrementAndGet()
                return DeviceAuthResponse(pollStatus, mapOf("access_token" to "fixture-access", "refresh_token" to "fixture-refresh",
                    "token_type" to "bearer", "scope" to listOf(TWITCH_CATALOG_SCOPE), "expires_in" to 3600) + pollOverrides)
            }
            override fun validate(accessToken: String): DeviceAuthResponse {
                check(canRequest()); validations.incrementAndGet()
                onValidation()
                if (validationNetworkFailure) throw java.io.IOException("fixture-private-response")
                return DeviceAuthResponse(validationStatus, mapOf("client_id" to SMART_TV_TWITCH_CLIENT_ID, "user_id" to "fixture-user",
                    "scopes" to listOf(TWITCH_CATALOG_SCOPE), "expires_in" to 3600) + validationOverrides)
            }
            override fun refresh(refreshToken: String): DeviceAuthResponse = error("No refresh in this fixture")
            override fun revoke(accessToken: String): DeviceAuthResponse { revoked.add(accessToken); onRevoke(); return DeviceAuthResponse(200, emptyMap()) }
            override fun close() { onClose(); if (closeFailure) throw java.io.IOException("fixture-cleanup") }
        }
        override fun close() { closed = true }
        fun controller(scope: CoroutineScope, io: CoroutineDispatcher = Dispatchers.Unconfined,
            wait: suspend (Long) -> Unit = { clock += it }, diagnostics: FailureReporter = FailureReporter.NONE,
            debugLog: (String) -> Unit = {}, signInEndMs: Long = 5_000) =
            TwitchCatalogConnectionController(this, selected, session(), scope, io, { clock }, wait,
                initiallyForeground = true, diagnostics = diagnostics, debugLog = debugLog, signInEndMs = signInEndMs)
    }
    private suspend fun idle(controller: TwitchCatalogConnectionController) = withTimeout(5_000) {
        controller.state.first { !it.busy && it.ready }
    }

    private class QueuedDispatcher : CoroutineDispatcher() {
        var hold = false
        private val pending = ArrayDeque<Runnable>()
        override fun isDispatchNeeded(context: CoroutineContext) = hold
        override fun dispatch(context: CoroutineContext, block: Runnable) { pending.addLast(block) }
        fun drain() { hold = false; while (pending.isNotEmpty()) pending.removeFirst().run() }
    }

    @Test fun sharedTimerUpdatesTheControllerLeaseWithoutConsentOrAnotherValidationRequest() = runBlocking {
        val fixture = Fixture().apply {
            sharedMaintenance = true
            pollOverrides = mapOf("expires_in" to 7200)
            validationOverrides = mapOf("expires_in" to 7200)
        }
        val controller = fixture.controller(this)
        try {
            idle(controller); controller.connect(); idle(controller)
            val previous = checkNotNull(fixture.createdSession.validate().lease)
            assertEquals(1, fixture.validations.get())
            fixture.runNextMaintenance()
            assertEquals(1, fixture.validations.get())
            fixture.drainMaintenance()
            val current = checkNotNull(fixture.createdSession.validate().lease)
            assertTrue(current.deadlineMs > previous.deadlineMs)
            assertFalse(fixture.createdSession.isCurrent(previous))
            assertTrue(fixture.createdSession.isCurrent(current))
            assertTrue(controller.state.value.ready)
            assertEquals("Twitch account validated for this foreground session.", controller.state.value.status)
            assertEquals(2, fixture.validations.get())
            assertEquals(1, fixture.devices.get()); assertEquals(1, fixture.polls.get())
        } finally { controller.close() }
    }

    @Test fun queuedControllerAdoptionRetainsItsOriginalSignalBudgetAndDoesNotRevalidate() = runBlocking {
        val fixture = Fixture().apply {
            sharedMaintenance = true
            pollOverrides = mapOf("expires_in" to 7200)
            validationOverrides = mapOf("expires_in" to 7200)
        }
        val dispatcher = QueuedDispatcher()
        val controller = fixture.controller(this, io = dispatcher)
        try {
            idle(controller); controller.connect(); idle(controller)
            val previous = checkNotNull(fixture.createdSession.validate().lease)
            dispatcher.hold = true
            fixture.runNextMaintenance()
            assertEquals(1, fixture.validations.get())
            fixture.drainMaintenance()
            assertEquals(2, fixture.validations.get())
            fixture.clock += 30_000
            assertTrue(fixture.clock < previous.deadlineMs)
            val ownerReads = fixture.ownerReads.get(); val storageReads = fixture.storage.reads
            dispatcher.drain()
            assertEquals(ownerReads, fixture.ownerReads.get()); assertEquals(storageReads, fixture.storage.reads)
            assertEquals(2, fixture.validations.get())
            assertEquals(1, fixture.devices.get()); assertEquals(1, fixture.polls.get())
            assertTrue(fixture.createdSession.isCurrent(previous))
            assertTrue(controller.state.value.status.contains("temporarily"))
            fixture.clock = previous.deadlineMs
            assertFalse(fixture.createdSession.isCurrent(previous))
        } finally { dispatcher.drain(); controller.close() }
    }

    @Test fun failedDueValidationUpdatesTheControllerWithoutRevokingStillValidProof() = runBlocking {
        val fixture = Fixture().apply {
            sharedMaintenance = true
            pollOverrides = mapOf("expires_in" to 7200)
            validationOverrides = mapOf("expires_in" to 7200)
        }
        val controller = fixture.controller(this)
        try {
            idle(controller); controller.connect(); idle(controller)
            val previous = checkNotNull(fixture.createdSession.validate().lease)
            val durable = fixture.storage.bytes!!.copyOf()
            fixture.validationStatus = 503
            fixture.runNextMaintenance(); fixture.drainMaintenance()
            assertTrue(controller.state.value.status.contains("temporarily"))
            assertTrue(fixture.createdSession.isCurrent(previous))
            assertArrayEquals(durable, fixture.storage.bytes)
            assertEquals(2, fixture.validations.get())
            assertEquals(1, fixture.devices.get()); assertEquals(1, fixture.polls.get())
            fixture.clock = previous.deadlineMs
            assertFalse(fixture.createdSession.isCurrent(previous))
            assertFalse(controller.state.value.status.contains("validated for"))
            assertEquals(2, fixture.validations.get())
        } finally { controller.close() }
    }

    @Test fun uncertainDueCleanupReportsTemporaryBlockedAccessWithoutAdoptingProof() = runBlocking {
        val fixture = Fixture().apply {
            sharedMaintenance = true
            pollOverrides = mapOf("expires_in" to 7200)
            validationOverrides = mapOf("expires_in" to 7200)
        }
        val controller = fixture.controller(this)
        try {
            idle(controller); controller.connect(); idle(controller)
            val previous = checkNotNull(fixture.createdSession.validate().lease)
            val durable = fixture.storage.bytes!!.copyOf()
            fixture.closeFailure = true
            fixture.runNextMaintenance(); fixture.drainMaintenance()
            assertFalse(controller.state.value.ready)
            assertTrue(controller.state.value.status.contains("temporarily"))
            assertFalse(fixture.createdSession.isCurrent(previous))
            assertArrayEquals(durable, fixture.storage.bytes)
            assertEquals(2, fixture.validations.get())
            assertEquals(1, fixture.devices.get()); assertEquals(1, fixture.polls.get())
        } finally { controller.close() }
    }

    @Test fun delayedFailureSignalCannotLeaveValidatedStatusPastTheOriginalProviderExpiry() = runBlocking {
        val fixture = Fixture().apply {
            sharedMaintenance = true
            validationOverrides = mapOf("expires_in" to 0)
            saveProviderBounded()
        }
        val controller = fixture.controller(this)
        try {
            idle(controller)
            val previous = checkNotNull(fixture.createdSession.validate().lease)
            val durable = fixture.storage.bytes!!.copyOf()
            fixture.validationStatus = 503
            fixture.runNextMaintenance(); fixture.runOneMaintenance()
            fixture.clock = previous.deadlineMs
            fixture.drainMaintenance()
            assertTrue(controller.state.value.status.contains("temporarily"))
            assertFalse(fixture.createdSession.isCurrent(previous))
            assertArrayEquals(durable, fixture.storage.bytes)
            assertEquals(2, fixture.validations.get())
            assertEquals(0, fixture.devices.get()); assertEquals(0, fixture.polls.get())
        } finally { controller.close() }
    }

    @Test fun connectUsesCatalogGrantAndPublishesNoCredentialsOrUserIdentity() = runBlocking {
        val fixture = Fixture(); val controller = fixture.controller(this)
        idle(controller); controller.connect()
        val state = idle(controller)
        assertTrue(state.hasSavedGrant); assertEquals(TwitchSignInProgress.Succeeded, state.progress)
        assertEquals(1, fixture.polls.get()); assertNull(state.activation)
        listOf("fixture-access", "fixture-refresh", "fixture-user", "FIXTURE123").forEach {
            assertFalse(state.toString().contains(it))
        }
        assertEquals(TwitchCatalogGrantState.READY, fixture.store.read()!!.state)
        controller.close()
    }

    @Test fun unchangedOwnerResumesOriginalPausedActivationWithoutAnotherDeviceRequest() = runBlocking {
        val fixture = Fixture(); val waiting = CompletableDeferred<Unit>(); val release = CompletableDeferred<Unit>()
        val controller = fixture.controller(this, wait = { waiting.complete(Unit); release.await(); fixture.clock += it })
        idle(controller); controller.connect(); waiting.await()
        controller.setForeground(false); release.complete(Unit)
        withTimeout(5_000) { controller.state.first { it.progress == TwitchSignInProgress.Paused } }
        assertEquals(0, fixture.polls.get()); assertNotNull(controller.state.value.activation)
        controller.setForeground(true)
        assertTrue(idle(controller).hasSavedGrant); assertEquals(1, fixture.polls.get())
        controller.close()
    }

    @Test fun browserFailureKeepsOriginalChallengeAndCancelStillClearsIt() = runBlocking {
        val fixture = Fixture(); val waiting = CompletableDeferred<Unit>(); val release = CompletableDeferred<Unit>()
        val controller = fixture.controller(this, wait = { waiting.complete(Unit); release.await(); fixture.clock += it })
        idle(controller); controller.connect(); waiting.await()
        val activation = controller.state.value.activation
        assertNotNull(activation)
        controller.setForeground(false)
        controller.browserUnavailable()
        assertSame(activation, controller.state.value.activation)
        assertEquals(TwitchSignInProgress.BrowserUnavailable, controller.state.value.progress)
        assertEquals(TwitchCatalogConnectionOperation.CONNECT, controller.state.value.operation)
        assertEquals(1, fixture.devices.get()); assertEquals(0, fixture.polls.get())
        controller.setForeground(true)
        assertSame(activation, controller.state.value.activation)
        assertEquals(1, fixture.devices.get()); assertEquals(0, fixture.polls.get())
        controller.cancel()
        assertNull(controller.state.value.activation); assertNull(controller.state.value.operation)
        assertEquals(TwitchSignInProgress.Cancelled, controller.state.value.progress)
        release.complete(Unit); controller.close()
    }

    @Test fun consumedChallengeIsRemovedBeforeTokenValidation() = runBlocking {
        val fixture = Fixture(); val controller = fixture.controller(this)
        var removedBeforeValidation = false
        fixture.onValidation = { removedBeforeValidation = controller.state.value.activation == null &&
            controller.state.value.progress == TwitchSignInProgress.Validating }
        idle(controller); controller.connect(); idle(controller)
        assertTrue(removedBeforeValidation); assertNull(controller.state.value.activation)
        assertEquals(1, fixture.devices.get()); assertEquals(1, fixture.polls.get())
        controller.close()
    }

    @Test fun failedGrantKeepsFixedReasonAndLogsOnlyAllowlistedShapesAndFailure() = runBlocking {
        val cases = listOf(
            Triple(mapOf<String, Any?>("scope" to emptyList<String>()), TwitchSignInProgress.Failed(TwitchSignInFailure.Auth(TwitchAuthFailure.SCOPE_MISMATCH)),
                "Twitch did not grant exactly the required Following permission. Reconnect this account."),
            Triple(mapOf<String, Any?>("refresh_token" to null), TwitchSignInProgress.Failed(TwitchSignInFailure.Auth(TwitchAuthFailure.INVALID_RESPONSE)),
                "Twitch returned an authorization response Tachiai could not validate. Reconnect to try again."),
        )
        cases.forEach { (overrides, phase, message) ->
            val fixture = Fixture(); fixture.pollOverrides = overrides
            val logs = mutableListOf<String>(); val controller = fixture.controller(this, debugLog = { logs.add(it) })
            idle(controller); controller.connect(); val state = idle(controller)
            assertEquals(phase, state.progress); assertEquals(message, state.message)
            assertNull(state.activation); assertNull(fixture.store.read())
            assertTrue(logs.any { it.startsWith("endpoint=TOKEN lifetime=") })
            assertTrue(logs.any { it.startsWith("phase=AUTH failure=") })
            listOf("fixture-access", "fixture-refresh", "fixture-user", "FIXTURE123", "fixture-device").forEach { value ->
                assertFalse(logs.toString().contains(value)); assertFalse(state.toString().contains(value))
            }
            assertFalse(logs.toString().contains(fixture.id)); assertFalse(logs.toString().contains("Fixture route"))
            controller.close()
        }
    }

    @Test fun declinedConsentWithoutAuthFailureStillDisplaysFixedPhaseReason() = runBlocking {
        val fixture = Fixture(); fixture.pollStatus = 400
        fixture.pollOverrides = mapOf("error" to "access_denied", "message" to "fixture-private-response")
        val logs = mutableListOf<String>(); val controller = fixture.controller(this, debugLog = { logs.add(it) })
        idle(controller); controller.connect(); val state = idle(controller)
        assertEquals(TwitchSignInProgress.Failed(TwitchSignInFailure.Denied), state.progress)
        assertEquals("Twitch authorization was declined. Connect again when ready.", state.message)
        assertTrue(logs.contains("phase=DENIED failure=NONE"))
        assertFalse(logs.toString().contains("fixture-private-response"))
        assertFalse(state.toString().contains("fixture-private-response"))
        controller.close()
    }

    // The core's twitch_sign_in_revokes (#1245): a Connect that does not keep
    // the token Twitch issued asks Twitch to revoke it, without a status line;
    // a saved token is never revoked.
    @Test fun connectRevokesAnIssuedTokenItDidNotSaveButNeverTheSavedOne() = runBlocking {
        val fixture = Fixture(); val controller = fixture.controller(this)
        fixture.validationOverrides = mapOf("client_id" to "fixture-private-client")
        fixture.pollOverrides = mapOf("access_token" to "fixture-unsaved")
        idle(controller); controller.connect(); val failed = idle(controller)
        assertFalse(failed.hasSavedGrant)
        assertEquals(listOf("fixture-unsaved"), fixture.revoked.toList())
        assertFalse(failed.toString().contains("revocation"))
        fixture.validationOverrides = emptyMap(); fixture.pollOverrides = emptyMap()
        controller.connect(); assertTrue(idle(controller).hasSavedGrant)
        assertEquals("fixture-access", fixture.store.read()!!.credentials!!.accessToken)
        assertEquals(listOf("fixture-unsaved"), fixture.revoked.toList())
        controller.close()
    }

    @Test fun validationMismatchAndNetworkFailureExplainStatusWithoutLeakingResponseAndClearAfterRecovery() = runBlocking {
        val fixture = Fixture(); val logs = mutableListOf<String>()
        val controller = fixture.controller(this, debugLog = { logs.add(it) })
        idle(controller); controller.connect(); idle(controller)
        fixture.validationNetworkFailure = true; controller.revalidate()
        val temporary = idle(controller)
        assertEquals("Twitch account unavailable temporarily. Check the saved route and retry.", temporary.status)
        assertEquals("Twitch authorization could not be checked. Check the saved route and retry.", temporary.message)
        assertTrue(logs.contains("state=TEMPORARY_FAILURE failure=NETWORK"))
        assertFalse(logs.toString().contains("fixture-private-response"))
        assertFalse(temporary.toString().contains("fixture-private-response"))
        fixture.validationNetworkFailure = false; controller.revalidate()
        assertNull(idle(controller).message)
        fixture.validationOverrides = mapOf("client_id" to "fixture-private-client")
        controller.revalidate(); val mismatch = idle(controller)
        assertEquals("Twitch account needs reconnection.", mismatch.status)
        assertEquals("Twitch authorization belongs to a different application. Reconnect this account.", mismatch.message)
        assertTrue(logs.contains("state=RECONNECT_REQUIRED failure=CLIENT_MISMATCH"))
        assertFalse(logs.toString().contains("fixture-private-client"))
        assertFalse(mismatch.toString().contains("fixture-private-client"))
        controller.close()
    }

    @Test fun changedSavedRouteOnReturnRejectsPendingConsentAndLeavesStorageEmpty() = runBlocking {
        val fixture = Fixture(); val waiting = CompletableDeferred<Unit>(); val release = CompletableDeferred<Unit>()
        val controller = fixture.controller(this, wait = { waiting.complete(Unit); release.await(); fixture.clock += it })
        idle(controller); controller.connect(); waiting.await(); controller.setForeground(false)
        fixture.selected = TwitchCatalogConnectionOwner(fixture.id, "Fixture Twitch", "Replacement route", "second")
        controller.setForeground(true)
        withTimeout(5_000) { controller.state.first { !it.busy && it.message != null } }
        assertFalse(controller.state.value.ready); assertNull(controller.state.value.activation)
        assertEquals(0, fixture.polls.get()); assertNull(fixture.store.read())
        release.complete(Unit); controller.close()
    }

    @Test fun acceptedForgetSurvivesCloseAndNewControllerWaitsForItsClear() = runBlocking {
        val fixture = Fixture(); val controller = fixture.controller(this)
        idle(controller); controller.connect(); idle(controller)
        val entered = CompletableDeferred<Unit>(); val release = CountDownLatch(1)
        fixture.storage.beforeWrite = { entered.complete(Unit); check(release.await(5, TimeUnit.SECONDS)) }
        // The accepted mutation owns an independent worker, not this UI scope.
        val writerScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val writer = fixture.controller(writerScope, Dispatchers.Default)
        idle(writer); writer.forget(); withTimeout(5_000) { entered.await() }
        writer.close(); writerScope.cancel()
        assertTrue(TwitchCatalogConnectionWrites.isPending(fixture.id))
        val recreated = fixture.controller(this)
        assertFalse(recreated.state.value.ready)
        release.countDown()
        withTimeout(5_000) { TwitchCatalogConnectionWrites.await(fixture.id) }
        assertFalse(idle(recreated).hasSavedGrant)
        assertEquals(TwitchCatalogGrantState.CLEARED, fixture.store.read()!!.state)
        recreated.close(); controller.close()
    }

    @Test fun failedForgetKeepsAccessBlockedAcrossControllerRecreationUntilRetry() = runBlocking {
        val fixture = Fixture(); val controller = fixture.controller(this)
        idle(controller); controller.connect(); idle(controller)
        fixture.storage.failWrites = true; controller.forget()
        withTimeout(5_000) { TwitchCatalogConnectionWrites.await(fixture.id) }
        assertTrue(TwitchCatalogConnectionWrites.isFailed(fixture.id)); assertFalse(controller.state.value.ready)
        assertTrue(controller.state.value.canForget)
        controller.close()
        val recreated = fixture.controller(this)
        withTimeout(5_000) { recreated.state.first { it.canForget } }
        assertFalse(recreated.state.value.ready)
        fixture.storage.failWrites = false; recreated.forget()
        withTimeout(5_000) { TwitchCatalogConnectionWrites.await(fixture.id) }
        assertFalse(TwitchCatalogConnectionWrites.isFailed(fixture.id))
        assertFalse(idle(recreated).hasSavedGrant)
        recreated.close()
    }

    @Test fun missingSavedRouteBlocksNetworkActionsButAllowsLocalForget() = runBlocking {
        val fixture = Fixture(); val original = fixture.controller(this)
        idle(original); original.connect(); idle(original); original.close()
        fixture.selected = TwitchCatalogConnectionOwner(fixture.id, "Fixture Twitch", "Saved route unavailable", "unavailable",
            routeUsable = false)
        val controller = fixture.controller(this)
        withTimeout(5_000) { controller.state.first { it.canForget && !it.busy } }
        assertFalse(controller.state.value.ready)
        controller.connect(); controller.revalidate()
        assertEquals(1, fixture.polls.get())
        controller.forget(); withTimeout(5_000) { TwitchCatalogConnectionWrites.await(fixture.id) }
        assertEquals(TwitchCatalogGrantState.CLEARED, fixture.store.read()!!.state)
        assertFalse(controller.state.value.ready); assertFalse(controller.state.value.hasSavedGrant)
        controller.close()
    }

    @Test fun unreadableOwnerReportsOnlyRedactedDiagnosticAndBlocksAccess() = runBlocking {
        val fixture = Fixture(); val observations = mutableListOf<FailureObservation>()
        val controller = fixture.controller(this, diagnostics = FailureReporter({ observations.add(it) }))
        idle(controller); fixture.ownerFailure = true; controller.setForeground(true)
        withTimeout(5_000) { controller.state.first { it.message != null } }
        assertFalse(controller.state.value.ready)
        assertTrue(observations.any { it.stage == FailureStage.CATALOG_AUTH_OWNER })
        assertFalse(observations.toString().contains("fixture-access"))
        controller.close()
    }

    @Test fun failedPostCommitOwnerReadPreservesGrantButEndsAccessUntilReopen() = runBlocking {
        val fixture = Fixture(); val controller = fixture.controller(this)
        idle(controller)
        fixture.storage.beforeWrite = { fixture.ownerFailure = true }
        controller.connect()
        withTimeout(5_000) { controller.state.first { !it.busy && it.message != null } }
        assertEquals(TwitchCatalogGrantState.READY, fixture.store.read()!!.state)
        assertFalse(controller.state.value.ready); assertTrue(controller.state.value.canForget)
        assertFalse(controller.state.value.message!!.contains("Nothing was accepted"))
        fixture.ownerFailure = false
        controller.setForeground(true); controller.revalidate()
        assertFalse(controller.state.value.ready)
        controller.close()
    }

    // #1618: the saved account stays until Twitch accepted another one.
    @Test fun connectThatFailsIsCancelledOrIsNotSavedKeepsAndShowsTheSavedAccount() = runBlocking {
        for (ending in listOf("declined", "unvalidated", "cancelled", "not saved")) {
            val fixture = Fixture(); val wait = CompletableDeferred<Unit>(); var hold = false
            val controller = fixture.controller(this, wait = { if (hold) wait.await(); fixture.clock += it })
            try {
                idle(controller); controller.connect(); val connected = idle(controller)
                val saved = fixture.storage.bytes!!.copyOf()
                when (ending) {
                    "declined" -> { fixture.pollStatus = 400; fixture.pollOverrides = mapOf("error" to "access_denied") }
                    "unvalidated" -> fixture.validationOverrides = mapOf("client_id" to "other-client")
                    "cancelled" -> hold = true
                    else -> fixture.storage.failWrites = true
                }
                fixture.pollOverrides = fixture.pollOverrides + ("access_token" to "fixture-second")
                controller.connect()
                if (hold) { controller.state.first { it.activation != null }; assertTrue(controller.cancel()); wait.complete(Unit) }
                val state = idle(controller)
                assertArrayEquals(ending, saved, fixture.storage.bytes)
                assertFalse(ending, "fixture-access" in fixture.revoked)
                assertTrue(ending, state.hasSavedGrant)
                assertEquals(ending, connected.status, state.status)
                if (ending != "cancelled") assertNotNull(ending, state.message)
                fixture.validationOverrides = emptyMap(); fixture.storage.failWrites = false
                controller.revalidate()
                assertEquals(ending, connected.status, idle(controller).status)
            } finally { controller.close() }
        }
    }

    // The approved sign-in has the record and looks at it before its write: it
    // may have waited there for a refresh of the earlier account.
    private fun Fixture.beforeTheSignInIsSaved(action: () -> Unit) {
        onValidation = { storage.onRead = { storage.onRead = {}; action() } }
    }
    @Test fun cancelWhileAnApprovedSignInWaitsToBeSavedKeepsTheAccountAndRevokesTheNewToken() = runBlocking {
        val fixture = Fixture()
        fixture.saveProviderBounded()
        fixture.pollOverrides = mapOf("access_token" to "connected-access", "refresh_token" to "connected-refresh")
        val controller = fixture.controller(this)
        idle(controller)
        val saved = fixture.storage.bytes!!.copyOf()
        fixture.beforeTheSignInIsSaved { assertTrue(controller.cancel()) }
        controller.connect(); idle(controller)
        assertArrayEquals(saved, fixture.storage.bytes)
        withTimeout(5_000) { while (fixture.revoked.isEmpty()) kotlinx.coroutines.delay(1) }
        assertEquals(listOf("connected-access"), fixture.revoked.toList())
        controller.close()
    }
    // The page leaves the screen for good while the dropped sign-in ends.
    @Test fun aPageClosedAfterCancelLetsTheUnsavedTokensRevocationFinishWithinItsLimit() = runBlocking {
        for (answered in listOf(true, false)) {
            val fixture = Fixture()
            fixture.saveProviderBounded()
            fixture.pollOverrides = mapOf("access_token" to "connected-access", "refresh_token" to "connected-refresh")
            val entered = CountDownLatch(1); val release = CountDownLatch(1)
            fixture.onRevoke = { entered.countDown(); release.await(5, TimeUnit.SECONDS) }
            val page = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
            val controller = fixture.controller(page, Dispatchers.IO, signInEndMs = if (answered) 5_000 else 100)
            idle(controller)
            val saved = fixture.storage.bytes!!.copyOf()
            fixture.beforeTheSignInIsSaved { controller.cancel(); controller.close(); page.cancel() }
            try {
                controller.connect()
                assertTrue("The token was not revoked", withContext(Dispatchers.IO) { entered.await(5, TimeUnit.SECONDS) })
                assertEquals(listOf("connected-access"), fixture.revoked.toList())
                if (answered) { delay(50); assertFalse(fixture.closed); release.countDown() }
                withTimeout(5_000) { while (!fixture.closed) delay(1) }
                assertArrayEquals(saved, fixture.storage.bytes)
            } finally { release.countDown() }
        }
    }
    @Test fun theSignInsTimeLimitAlreadyEndedWithItsApproval() = runBlocking {
        val fixture = Fixture()
        fixture.saveProviderBounded()
        val controller = fixture.controller(this)
        idle(controller)
        fixture.beforeTheSignInIsSaved { fixture.clock += 60_000 }
        controller.connect(); idle(controller)
        assertNull(controller.state.value.message)
        assertEquals(twitchAccountStatusText(TwitchAccountStatus.CONNECTED).render(), controller.state.value.status)
        controller.close()
    }
    @Test fun cancelDuringValidateStopsItsRequestAndKeepsTheAccount() = runBlocking {
        val fixture = Fixture().apply { sharedMaintenance = true }
        val controller = fixture.controller(this, Dispatchers.Default)
        try {
            idle(controller); controller.connect(); val connected = idle(controller)
            val saved = fixture.storage.bytes!!.copyOf(); val validations = fixture.validations.get()
            val entered = CountDownLatch(1); val closed = CountDownLatch(1)
            fixture.onValidation = { entered.countDown(); check(closed.await(5, TimeUnit.SECONDS)) }
            fixture.onClose = { closed.countDown() }
            controller.revalidate()
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            assertFalse("The page would check again", controller.cancel())
            assertTrue("The request was not stopped", closed.await(5, TimeUnit.SECONDS))
            assertNull(controller.state.value.operation)
            withTimeout(5_000) { controller.state.first { it.status == connected.status } }
            // The page showed that status during the check too. This read waits
            // until the cancelled check put the lease back (#1680).
            assertEquals(TwitchCatalogSessionState.CONNECTED, fixture.createdSession.readSummary().state)
            assertTrue(fixture.createdSession.hasLocallyCurrentLease())
            assertArrayEquals(saved, fixture.storage.bytes)
            assertEquals(validations + 1, fixture.validations.get())
            // Nothing is left to cancel, so a late Cancel starts no check either.
            assertFalse(controller.cancel())
            fixture.onValidation = {}
            controller.revalidate()
            withTimeout(5_000) { controller.state.first { !it.busy && it.status == connected.status } }
            assertEquals(validations + 2, fixture.validations.get())
        } finally { controller.close() }
    }
}
