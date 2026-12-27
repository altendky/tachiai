package net.fstab.tachiai.provider.twitch.catalog

import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.io.IOException
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import net.fstab.tachiai.platform.storage.PrivateSecretStore
import net.fstab.tachiai.provider.twitch.DeviceAuthResponse
import net.fstab.tachiai.provider.twitch.SMART_TV_TWITCH_CLIENT_ID
import net.fstab.tachiai.provider.twitch.TWITCH_ACCOUNT_POLICY
import org.junit.Assert.*
import org.junit.Test

class TwitchCatalogSessionTest {
    private class Clock {
        var wall = 1_000_000L
        var mono = 10_000L
        fun advance(ms: Long) { wall += ms; mono += ms }
    }
    private class Memory : PrivateSecretStore {
        var bytes: ByteArray? = null
        var failWrite = false
        var denyRead = false
        var reads = 0
        var writes = 0
        var onRead: () -> Unit = {}
        var onWrite: () -> Unit = {}
        override fun read(): ByteArray? { check(!denyRead); reads++; onRead(); return bytes?.copyOf() }
        override fun write(plaintext: ByteArray) {
            if (failWrite) throw IOException("fixture failure")
            bytes = plaintext.copyOf()
            writes++
            onWrite()
        }
        override fun delete() { bytes = null }
    }
    private fun validation(user: String = "123", client: String = SMART_TV_TWITCH_CLIENT_ID,
        scopes: List<String> = listOf(TWITCH_CATALOG_SCOPE), seconds: Int = 7200) = DeviceAuthResponse(200,
        mapOf("client_id" to client, "user_id" to user, "scopes" to scopes, "expires_in" to seconds))
    private fun token(access: String = "rotated-access", refresh: String = "rotated-refresh") = DeviceAuthResponse(200,
        mapOf("access_token" to access, "refresh_token" to refresh, "token_type" to "bearer",
            "scope" to listOf(TWITCH_CATALOG_SCOPE), "expires_in" to 7200))
    private class Requests {
        val validations = AtomicInteger()
        val refreshes = AtomicInteger()
        val closes = AtomicInteger()
        var validate: (String) -> DeviceAuthResponse = { DeviceAuthResponse(500, emptyMap()) }
        var refresh: (String) -> DeviceAuthResponse = { error("Unexpected refresh") }
        val revoked = java.util.Collections.synchronizedList(mutableListOf<String>())
        var revoke: (String) -> DeviceAuthResponse = { DeviceAuthResponse(200, emptyMap()) }
        var onClose: () -> Unit = {}
        fun transport() = object : TwitchCatalogTransport {
            override fun device(): DeviceAuthResponse = error("Session must not request a device code")
            override fun poll(deviceCode: String): DeviceAuthResponse = error("Session must not poll a device code")
            override fun validate(accessToken: String): DeviceAuthResponse { validations.incrementAndGet(); return this@Requests.validate(accessToken) }
            override fun refresh(refreshToken: String): DeviceAuthResponse { refreshes.incrementAndGet(); return this@Requests.refresh(refreshToken) }
            override fun revoke(accessToken: String): DeviceAuthResponse { revoked.add(accessToken); return this@Requests.revoke(accessToken) }
            override fun close() { closes.incrementAndGet(); onClose() }
        }
    }
    private inner class Fixture {
        val clock = Clock()
        val memory = Memory()
        val legacy = Memory()
        val instance = UUID.randomUUID().toString()
        val store = TwitchCatalogGrantStore(memory, instance, wallMs = { clock.wall }, legacy = legacy)
        val requests = Requests()
        var ownerMatches = true
        fun session() = TwitchCatalogSession(store, { requests.transport() }, { clock.wall }, { clock.mono }, { ownerMatches })
        fun connect(lifetime: Long = 7_200_000L): TwitchCatalogStoredGrant = store.commitConnection(store.beginConnection(),
            TwitchCatalogReplacement(TwitchCatalogCredentials("initial-access", "initial-refresh", lifetime),
                TwitchCatalogValidation("123", setOf(TWITCH_CATALOG_SCOPE), lifetime), lifetime))!!
        // A Smart TV grant whose token Twitch states no expiry for, unless providerMs is given.
        fun connectUnknown(providerMs: Long? = null): TwitchCatalogStoredGrant =
            store.commitConnection(store.beginConnection(), TwitchCatalogReplacement(
                TwitchCatalogCredentials("initial-access", "initial-refresh", providerMs),
                TwitchCatalogValidation("123", setOf(TWITCH_CATALOG_SCOPE), providerMs), providerMs,
                providerExpiresAtMs = providerMs?.let { clock.wall + it }, savedAtMs = clock.wall))!!
        init { requests.validate = { validation() }; requests.refresh = { token() } }
    }

    @Test fun readOnlyStartupUsesTheActualValidationAndRetainsItsLeaseWithoutRefreshing() {
        val fixture = Fixture(); fixture.connect()
        val saved = fixture.memory.bytes!!.copyOf(); val writes = fixture.memory.writes
        fixture.session().use { session ->
            val result = session.validateReadOnly()
            assertEquals(TwitchCatalogSessionState.CONNECTED, result.summary.state)
            assertNotNull(result.lease); assertNotNull(result.validationStartedMs)
            assertFalse(result.requiresAuthorization); assertNull(result.transportFailure)
            assertEquals(1, fixture.requests.validations.get()); assertEquals(0, fixture.requests.refreshes.get())
            assertTrue(session.enrollReadOnlyValidation(result))
            assertSame(result.lease, session.validate().lease)
            assertEquals(1, fixture.requests.validations.get())
            assertEquals(writes, fixture.memory.writes); assertArrayEquals(saved, fixture.memory.bytes)
        }
    }

    @Test fun twoFreshConsumersAdoptOneReadOnlyValidationWithTheirOwnLeasesAndTheOriginalDeadline() {
        val f = Fixture(); f.connect()
        val proof = "a".repeat(64)
        val maintenance = TwitchCatalogMaintenanceCoordinator(f.store, { f.requests.transport() }, { f.ownerMatches },
            wallMs = { f.clock.wall }, monotonicMs = { f.clock.mono })
        fun consumer() = TwitchCatalogSession(f.store, { f.requests.transport() }, { f.clock.wall }, { f.clock.mono },
            { f.ownerMatches }, maintenance)
        consumer().use { source ->
            val validated = source.validateReadOnly()
            val original = checkNotNull(validated.lease)
            val receipt = checkNotNull(source.exportReadOnlyValidation(validated, proof))
            assertTrue(source.enrollReadOnlyValidation(validated))
            val saved = f.memory.bytes!!.copyOf(); val writes = f.memory.writes
            f.clock.advance(1000)
            consumer().use { first -> consumer().use { second ->
                val a = checkNotNull(first.adoptReadOnlyValidation(receipt, proof)).lease!!
                f.clock.advance(1000)
                val b = checkNotNull(second.adoptReadOnlyValidation(receipt, proof)).lease!!
                assertNotSame(original, a); assertNotSame(a, b)
                assertEquals(original.deadlineMs, a.deadlineMs); assertEquals(original.deadlineMs, b.deadlineMs)
                assertTrue(first.isCurrent(a)); assertTrue(second.isCurrent(b))
                assertSame(a, first.validate().lease); assertSame(b, second.validate().lease)
                assertNull(first.adoptReadOnlyValidation(receipt, proof)) // Adoption never replaces a consumer's lease.
                assertEquals(1, f.requests.validations.get()); assertEquals(0, f.requests.refreshes.get())
                assertEquals(writes, f.memory.writes); assertArrayEquals(saved, f.memory.bytes)
                first.close(); assertTrue(source.isCurrent(original)); assertTrue(second.isCurrent(b))
            } }
            assertEquals("TwitchCatalogReadOnlyValidation(redacted)", receipt.toString())
        }
    }

    @Test fun receiptCannotCrossInstancesOrRoutesAndOnlyTheActualReadOnlyResultCanExportIt() {
        val f = Fixture(); f.connect(); val proof = "a".repeat(64)
        f.session().use { source ->
            val ordinary = source.validate()
            assertNull(source.exportReadOnlyValidation(ordinary, proof))
            val validated = source.validateReadOnly()
            val receipt = checkNotNull(source.exportReadOnlyValidation(validated, proof))
            assertNull(source.exportReadOnlyValidation(validated, "invalid"))
            val reads = f.memory.reads
            f.session().use { otherRoute -> assertNull(otherRoute.adoptReadOnlyValidation(receipt, "b".repeat(64))) }
            assertEquals(reads, f.memory.reads)
            val foreign = Fixture(); foreign.connect()
            val foreignReads = foreign.memory.reads
            foreign.session().use { otherInstance -> assertNull(otherInstance.adoptReadOnlyValidation(receipt, proof)) }
            assertEquals(foreignReads, foreign.memory.reads)
            assertEquals(2, f.requests.validations.get()); assertEquals(0, foreign.requests.validations.get())
            assertEquals(0, f.requests.refreshes.get()); assertEquals(0, foreign.requests.refreshes.get())
        }
    }

    @Test fun adoptionRejectsRotatedCorruptUnreadableOrClosedSourcesWithoutAnyNewExchange() {
        val proof = "a".repeat(64)
        for (mode in 0..3) {
            val f = Fixture(); f.connect()
            f.session().use { source ->
                val receipt = checkNotNull(source.exportReadOnlyValidation(source.validateReadOnly(), proof))
                when (mode) {
                    0 -> f.connect()
                    1 -> f.memory.bytes = byteArrayOf(0)
                    2 -> f.memory.denyRead = true
                    else -> source.close()
                }
                f.session().use { consumer -> assertNull(consumer.adoptReadOnlyValidation(receipt, proof)) }
                assertEquals(1, f.requests.validations.get()); assertEquals(0, f.requests.refreshes.get())
            }
        }
    }

    @Test fun sameGenerationProviderExpiryTighteningInvalidatesTheOldReceiptWithoutAnExchange() {
        val f = Fixture(); f.connectUnknown(providerMs = 7_200_000L); val proof = "a".repeat(64)
        f.session().use { source ->
            val validated = source.validateReadOnly()
            val original = checkNotNull(validated.lease)
            val receipt = checkNotNull(source.exportReadOnlyValidation(validated, proof))
            val tightened = checkNotNull(f.store.tightenProviderExpiry(original.grant, f.clock.wall + 30_000L))
            assertEquals(original.grant.generation, tightened.generation)
            assertEquals(original.grant.revision, tightened.revision)
            assertTrue(source.isCurrent(original)) // Existing same-pair gate alone is insufficient for receipt transfer.
            assertNull(source.exportReadOnlyValidation(validated, proof))
            f.session().use { consumer -> assertNull(consumer.adoptReadOnlyValidation(receipt, proof)) }
            assertEquals(1, f.requests.validations.get()); assertEquals(0, f.requests.refreshes.get())
        }
    }

    @Test fun adoptionRefusesOriginalDeadlineClockRollbackAndWallExpiryWithoutExtendingAnything() {
        val proof = "a".repeat(64)
        for (mode in 0..3) {
            val f = Fixture(); f.connect()
            f.session().use { source ->
                val validated = source.validateReadOnly()
                val receipt = checkNotNull(source.exportReadOnlyValidation(validated, proof))
                when (mode) {
                    0 -> f.clock.mono = checkNotNull(validated.lease).deadlineMs
                    1 -> f.clock.mono--
                    2 -> f.clock.wall = 999_999L
                    else -> f.clock.wall += 7_200_000L
                }
                val writes = f.memory.writes
                f.session().use { consumer -> assertNull(consumer.adoptReadOnlyValidation(receipt, proof)) }
                assertEquals(writes, f.memory.writes)
                assertEquals(1, f.requests.validations.get()); assertEquals(0, f.requests.refreshes.get())
            }
        }
    }

    @Test fun sourceClosureOwnerLossAndDeadlineDuringProtectedAdoptionReadRejectTheLateLease() {
        val proof = "a".repeat(64)
        for (mode in 0..2) {
            val f = Fixture(); f.connect()
            f.session().use { source ->
                val validated = source.validateReadOnly()
                val receipt = checkNotNull(source.exportReadOnlyValidation(validated, proof))
                f.memory.onRead = {
                    when (mode) {
                        0 -> source.close()
                        1 -> f.ownerMatches = false
                        else -> f.clock.mono = checkNotNull(validated.lease).deadlineMs
                    }
                }
                f.session().use { consumer ->
                    assertNull(consumer.adoptReadOnlyValidation(receipt, proof))
                    assertFalse(consumer.hasLocallyCurrentLease())
                }
                assertEquals(1, f.requests.validations.get()); assertEquals(0, f.requests.refreshes.get())
            }
        }
    }

    @Test fun ownerReconciliationAfterCreatingTheConsumerLeaseCannotSpendItsRemainingDeadline() {
        val f = Fixture(); f.connect(); val proof = "a".repeat(64)
        f.session().use { source ->
            val validated = source.validateReadOnly()
            val receipt = checkNotNull(source.exportReadOnlyValidation(validated, proof))
            lateinit var consumer: TwitchCatalogSession
            consumer = TwitchCatalogSession(f.store, { error("Adoption cannot open HTTP") }, { f.clock.wall }, { f.clock.mono }, {
                if (consumer.hasLocallyCurrentLease()) f.clock.mono = checkNotNull(validated.lease).deadlineMs
                true
            })
            consumer.use {
                assertNull(it.adoptReadOnlyValidation(receipt, proof))
                assertFalse(it.hasLocallyCurrentLease())
            }
            assertEquals(1, f.requests.validations.get()); assertEquals(0, f.requests.refreshes.get())
        }
    }

    @Test fun readOnlyStartupCannotSpendRefreshCredentialsForExpiredOrRejectedAccess() {
        for (expired in listOf(false, true)) {
            val fixture = Fixture(); fixture.connect()
            if (expired) fixture.clock.advance(7_200_000L)
            else fixture.requests.validate = { DeviceAuthResponse(401, emptyMap()) }
            val saved = fixture.memory.bytes!!.copyOf(); val writes = fixture.memory.writes
            fixture.session().use { session ->
                val result = session.validateReadOnly()
                assertNull(result.lease); assertTrue(result.requiresAuthorization)
                assertEquals(if (expired) 0 else 1, fixture.requests.validations.get())
                assertEquals(0, fixture.requests.refreshes.get()); assertFalse(session.enrollReadOnlyValidation(result))
                assertEquals(writes, fixture.memory.writes); assertArrayEquals(saved, fixture.memory.bytes)
            }
        }
    }

    @Test fun missingStartupGrantRequiresProviderAuthorizationWithoutAnyNetworkOperation() {
        val fixture = Fixture()
        fixture.session().use { session ->
            val result = session.validateReadOnly()
            assertEquals(TwitchCatalogSessionState.MISSING, result.summary.state)
            assertNull(result.lease); assertTrue(result.requiresAuthorization)
            assertEquals(0, fixture.requests.validations.get()); assertEquals(0, fixture.requests.refreshes.get())
            assertEquals(0, fixture.memory.writes)
        }
    }

    @Test fun restartIsUnverifiedAndHourlyForegroundGateValidatesBeforeIssuingAnotherLease() {
        val fixture = Fixture(); fixture.connect(); val session = fixture.session()
        assertEquals(TwitchCatalogSessionState.UNVERIFIED, session.readSummary().state)
        val first = session.validate(); assertEquals(TwitchCatalogSessionState.CONNECTED, first.summary.state)
        assertTrue(session.isCurrent(first.lease!!)); assertEquals("123", first.lease.userId)
        assertEquals(1, fixture.requests.validations.get())
        fixture.clock.advance(TWITCH_ACCOUNT_POLICY.validationIntervalMs - 1)
        assertSame(first.lease, session.validate().lease); assertEquals(1, fixture.requests.validations.get())
        fixture.clock.advance(1)
        assertFalse(session.isCurrent(first.lease))
        val revalidated = session.validate()
        assertEquals(2, fixture.requests.validations.get()); assertNotSame(first.lease, revalidated.lease)
        val restarted = fixture.session()
        assertEquals(TwitchCatalogSessionState.UNVERIFIED, restarted.readSummary().state)
        assertNotNull(restarted.validate().lease); assertEquals(3, fixture.requests.validations.get())
    }

    @Test fun differentClientRecordNeedsReconnectWithoutNetworkOrImplicitWriteAndAcceptsExplicitReplacement() {
        val fixture = Fixture()
        fixture.legacy.bytes = ByteArrayOutputStream().also { buffer ->
            DataOutputStream(buffer).use { out ->
                out.writeInt(1); out.writeUTF(fixture.instance); out.writeUTF("FixturePriorClient123456789")
            }
        }.toByteArray()
        val session = fixture.session()
        val summary = session.readSummary()
        // The legacy record migrated as its own outcome, still bound to that client.
        assertNull(fixture.legacy.bytes); assertEquals(1, fixture.memory.writes)
        val previous = fixture.memory.bytes!!.copyOf()
        assertEquals(TwitchCatalogSessionState.RECONNECT_REQUIRED, summary.state)
        assertEquals(TwitchCatalogAuthFailure.CLIENT_MISMATCH, summary.failure)
        val rejected = session.validate(force = true)
        assertEquals(TwitchCatalogSessionState.RECONNECT_REQUIRED, rejected.summary.state)
        assertEquals(TwitchCatalogAuthFailure.CLIENT_MISMATCH, rejected.summary.failure)
        assertNull(rejected.lease); assertEquals(0, fixture.requests.validations.get())
        assertEquals(0, fixture.requests.refreshes.get()); assertEquals(1, fixture.memory.writes)
        assertArrayEquals(previous, fixture.memory.bytes)
        val attempt = session.beginConnection()
        val approved = TwitchCatalogAuthorizationResult.Approved(
            TwitchCatalogCredentials("connected-access", "connected-refresh", 7200_000L),
            TwitchCatalogValidation("123", setOf(TWITCH_CATALOG_SCOPE), 7200_000L),
            fixture.clock.mono + 7200_000L, fixture.clock.mono)
        val accepted = session.accept(approved, attempt)
        assertEquals(TwitchCatalogSessionState.CONNECTED, accepted.summary.state)
        assertTrue(session.isCurrent(accepted.lease!!))
        assertTrue(String(fixture.memory.bytes!!, Charsets.ISO_8859_1).contains(SMART_TV_TWITCH_CLIENT_ID))
        assertFalse(String(fixture.memory.bytes!!, Charsets.ISO_8859_1).contains("FixturePriorClient123456789"))
    }

    @Test fun sharedRefreshAndForgetInvalidatePreviousConsumerLeaseAndCannotSpendOldRefreshAgain() {
        val fixture = Fixture(); fixture.connect()
        val playback = fixture.session(); val catalog = fixture.session()
        val playbackLease = playback.validate(force = true).lease!!
        val catalogLease = catalog.validate().lease!!
        val renewed = catalog.onUnauthorized(catalogLease).lease!!
        assertFalse(playback.isCurrent(playbackLease)); assertFalse(catalog.isCurrent(catalogLease))
        assertTrue(catalog.isCurrent(renewed)); assertEquals(1, fixture.requests.refreshes.get())
        assertNull(playback.onUnauthorized(playbackLease).lease)
        assertEquals(1, fixture.requests.refreshes.get())
        catalog.invalidate()
        assertFalse(catalog.isLocallyCurrent(renewed)); assertFalse(playback.isLocallyCurrent(playbackLease))
        assertEquals(TwitchCatalogSessionState.MISSING, catalog.forget().summary.state)
        assertEquals(TwitchCatalogSessionState.MISSING, playback.validate().summary.state)
    }

    @Test fun localLeaseGatePerformsNoStoreOwnerOrTransportMaintenance() {
        val fixture = Fixture(); fixture.connect()
        var ownerCalls = 0
        var rejectOwner = false
        val session = TwitchCatalogSession(fixture.store, { fixture.requests.transport() },
            { fixture.clock.wall }, { fixture.clock.mono }, { check(!rejectOwner); ownerCalls++; true })
        val lease = session.validate().lease!!
        val reads = fixture.memory.reads; val owners = ownerCalls
        val validations = fixture.requests.validations.get()
        fixture.memory.denyRead = true; rejectOwner = true
        repeat(4) { assertTrue(session.isLocallyCurrent(lease)) }
        assertEquals(reads, fixture.memory.reads); assertEquals(owners, ownerCalls)
        assertEquals(validations, fixture.requests.validations.get())
        fixture.store.invalidate()
        assertFalse(session.isLocallyCurrent(lease))
    }

    @Test fun localGateRejectsForeignReplacedPausedClosedAndExpiredLeases() {
        val fixture = Fixture(); fixture.connect(); val session = fixture.session()
        val lease = session.validate().lease!!
        val foreign = fixture.session()
        assertFalse(foreign.isLocallyCurrent(lease))
        val replacement = session.validate(force = true).lease!!
        assertNotSame(lease, replacement); assertFalse(session.isLocallyCurrent(lease))
        assertTrue(session.isLocallyCurrent(replacement))
        session.setForeground(false); assertFalse(session.isLocallyCurrent(replacement))
        session.setForeground(true); val resumed = session.validate().lease!!
        fixture.clock.advance(TWITCH_ACCOUNT_POLICY.validationIntervalMs)
        assertFalse(session.isLocallyCurrent(resumed))
        val renewed = session.validate().lease!!
        session.close(); assertFalse(session.isLocallyCurrent(renewed))
    }

    @Test fun backgroundClosesActiveLeaseAndResumeRequiresValidationButPreservesPendingConnect() {
        val fixture = Fixture(); fixture.connect(); val session = fixture.session(); val lease = session.validate().lease!!
        session.setForeground(false)
        assertFalse(session.isCurrent(lease)); assertEquals(TwitchCatalogSessionState.PAUSED, session.validate().summary.state)
        assertEquals(1, fixture.requests.validations.get())
        session.setForeground(true)
        assertEquals(TwitchCatalogSessionState.UNVERIFIED, session.readSummary().state)
        assertNotNull(session.validate().lease); assertEquals(2, fixture.requests.validations.get())
        val attempt = session.beginConnection()
        session.setForeground(false); session.setForeground(true)
        val approved = TwitchCatalogAuthorizationResult.Approved(
            TwitchCatalogCredentials("connected-access", "connected-refresh", 7200_000L),
            TwitchCatalogValidation("456", setOf(TWITCH_CATALOG_SCOPE), 7200_000L),
            fixture.clock.mono + 7200_000L, fixture.clock.mono)
        assertEquals(TwitchCatalogSessionState.CONNECTED, session.accept(approved, attempt).summary.state)
        assertEquals("456", fixture.store.read()!!.userId)
    }

    @Test fun approvalTimestampCannotResetHourlyFreshnessAndMissingTimestampRequiresValidation() {
        val fixture = Fixture(); val session = fixture.session()
        val attempt = session.beginConnection(); val started = fixture.clock.mono
        fixture.clock.advance(TWITCH_ACCOUNT_POLICY.validationIntervalMs)
        val approved = TwitchCatalogAuthorizationResult.Approved(
            TwitchCatalogCredentials("connected-access", "connected-refresh", 7200_000L),
            TwitchCatalogValidation("123", setOf(TWITCH_CATALOG_SCOPE), 7200_000L), started + 7200_000L, started)
        val delayed = session.accept(approved, attempt)
        assertEquals(TwitchCatalogSessionState.UNVERIFIED, delayed.summary.state); assertNull(delayed.lease)
        assertNotNull(session.validate().lease)
        val second = session.beginConnection()
        val imported = TwitchCatalogAuthorizationResult.Approved(approved.credentials, approved.validation, fixture.clock.mono + 1000)
        assertEquals(TwitchCatalogSessionState.UNVERIFIED, session.accept(imported, second).summary.state)
    }

    @Test fun monotonicExpiryEndsLeaseAndExpiredSavedTokenRefreshesOnceWithoutOldTokenValidation() {
        val fixture = Fixture(); fixture.connect(1000); val session = fixture.session()
        fixture.requests.validate = { validation(seconds = 1) }
        val lease = session.validate().lease!!
        fixture.clock.advance(1000)
        assertFalse(session.isCurrent(lease))
        fixture.requests.validate = { tokenValue -> assertEquals("rotated-access", tokenValue); validation() }
        val renewed = session.validate()
        assertEquals(TwitchCatalogSessionState.CONNECTED, renewed.summary.state)
        assertEquals(1, fixture.requests.refreshes.get()); assertEquals(2, fixture.requests.validations.get())
        assertEquals("rotated-refresh", fixture.store.read()!!.credentials!!.refreshToken)
        assertEquals("rotated-access", renewed.lease!!.accessToken)
    }

    @Test fun unauthorizedValidationRotatesAndValidatesReplacementAndStaleUnauthorizedCannotSpendAgain() {
        val fixture = Fixture(); fixture.connect(); val session = fixture.session()
        fixture.requests.validate = { value -> if (value == "initial-access") DeviceAuthResponse(401, emptyMap()) else validation() }
        fixture.requests.refresh = { value -> assertEquals("initial-refresh", value); token() }
        val result = session.validate()
        assertEquals(TwitchCatalogSessionState.CONNECTED, result.summary.state)
        assertEquals(1, fixture.requests.refreshes.get()); assertEquals(2, fixture.requests.validations.get())
        val first = result.lease!!
        fixture.requests.refresh = { value -> assertEquals("rotated-refresh", value); token("second-access", "second-refresh") }
        val second = session.onUnauthorized(first)
        assertEquals("second-access", second.lease!!.accessToken)
        assertEquals(TwitchCatalogSessionState.SUPERSEDED, session.onUnauthorized(first).summary.state)
        assertEquals(2, fixture.requests.refreshes.get())
        assertTrue(session.isCurrent(second.lease)) // Late 401 cannot discard the new lease.
    }

    @Test fun omittedRefreshLifetimeRotatesOnlyAfterPositiveValidationAndStoresFiniteRemainingDuration() {
        val fixture = Fixture(); val previous = fixture.connect(1000); val session = fixture.session()
        fixture.clock.advance(1000)
        fixture.requests.refresh = {
            fixture.clock.advance(1000)
            DeviceAuthResponse(200, token().fields - "expires_in")
        }
        fixture.requests.validate = { access ->
            assertEquals("rotated-access", access); fixture.clock.advance(2000); validation(seconds = 120)
        }
        val result = session.validate()
        assertEquals(TwitchCatalogSessionState.CONNECTED, result.summary.state)
        assertEquals(1, fixture.requests.refreshes.get()); assertEquals(1, fixture.requests.validations.get())
        val saved = fixture.store.read()!!
        assertNotEquals(previous.generation, saved.generation)
        assertEquals(118_000L, saved.credentials!!.expiresInMs)
        assertEquals(fixture.clock.wall + 118_000L, saved.expiresAtMs)
        assertEquals(fixture.clock.mono + 118_000L, result.lease!!.deadlineMs)
        assertFalse(fixture.store.isStoredCurrent(previous)); assertTrue(session.isCurrent(result.lease))
    }

    @Test fun omittedRefreshBudgetRejectsBeforeValidationOrAfterLateValidationAndCannotRetryConsumedPair() {
        listOf(true, false).forEach { delayRefresh ->
            val fixture = Fixture(); fixture.connect(1000); val session = fixture.session()
            fixture.clock.advance(1000)
            fixture.requests.refresh = {
                if (delayRefresh) fixture.clock.advance(TWITCH_ACCOUNT_POLICY.acceptanceMs)
                DeviceAuthResponse(200, token().fields - "expires_in")
            }
            fixture.requests.validate = {
                if (!delayRefresh) fixture.clock.advance(TWITCH_ACCOUNT_POLICY.acceptanceMs)
                validation()
            }
            val result = session.validate()
            assertEquals(TwitchCatalogSessionState.RECONNECT_REQUIRED, result.summary.state)
            assertEquals(TwitchCatalogAuthFailure.EXPIRED, result.summary.failure); assertNull(result.lease)
            assertEquals(if (delayRefresh) 0 else 1, fixture.requests.validations.get())
            assertEquals(1, fixture.requests.refreshes.get())
            assertEquals(TwitchCatalogGrantState.REFRESHING, fixture.store.read()!!.state)
            assertNull(fixture.store.read()!!.credentials)
            assertNull(session.validate().lease); assertNull(fixture.session().validate().lease)
            assertEquals(1, fixture.requests.refreshes.get())
        }
    }

    // User decision 2026-12-02: a refreshed pair without any provider-stated
    // lifetime is stored without a bound rather than requiring reconnection.
    @Test fun omittedOrZeroRefreshLifetimeWithZeroValidationStoresAnUnboundedPair() {
        listOf(token().fields - "expires_in", token().fields + ("expires_in" to 0)).forEach { fields ->
            val fixture = Fixture(); fixture.connect(1000); val session = fixture.session()
            fixture.clock.advance(1000)
            fixture.requests.refresh = { DeviceAuthResponse(200, fields) }; fixture.requests.validate = { validation(seconds = 0) }
            val result = session.validate()
            assertEquals(TwitchCatalogSessionState.CONNECTED, result.summary.state)
            assertEquals("rotated-access", result.lease!!.accessToken)
            assertEquals(fixture.clock.mono + TWITCH_ACCOUNT_POLICY.validationIntervalMs, result.lease!!.deadlineMs)
            val saved = fixture.store.read()!!
            assertNull(saved.expiresAtMs); assertNull(saved.credentials!!.expiresInMs)
            assertEquals(fixture.clock.wall, saved.savedAtMs)
            assertEquals(1, fixture.requests.refreshes.get()); assertEquals(1, fixture.requests.validations.get())
        }
    }

    @Test fun omittedRefreshCannotStoreMissingRefreshOrMalformedTokenLifetime() {
        val cases = listOf(
            DeviceAuthResponse(200, (token().fields - "expires_in") + ("refresh_token" to null)) to validation(),
            DeviceAuthResponse(200, token().fields + ("expires_in" to null)) to validation(),
        )
        cases.forEach { (tokenResponse, validationResponse) ->
            val fixture = Fixture(); fixture.connect(1000); val session = fixture.session()
            fixture.clock.advance(1000)
            fixture.requests.refresh = { tokenResponse }; fixture.requests.validate = { validationResponse }
            val result = session.validate()
            assertEquals(TwitchCatalogSessionState.RECONNECT_REQUIRED, result.summary.state); assertNull(result.lease)
            assertEquals(0, fixture.requests.validations.get())
            assertEquals(1, fixture.requests.refreshes.get())
            assertEquals(TwitchCatalogGrantState.REFRESHING, fixture.store.read()!!.state)
            assertNull(fixture.store.read()!!.credentials)
            assertNull(session.validate().lease); assertNull(fixture.session().validate().lease)
            assertEquals(1, fixture.requests.refreshes.get())
        }
    }

    @Test fun temporaryValidationFailureSuspendsLeaseWithoutDeletingOrClaimingRevocation() {
        val fixture = Fixture(); fixture.connect(); val session = fixture.session(); val old = session.validate().lease!!
        val original = fixture.memory.bytes!!.copyOf()
        fixture.requests.validate = { throw IOException("fixture lost validation") }
        val result = session.validate(force = true)
        assertEquals(TwitchCatalogSessionState.TEMPORARY_FAILURE, result.summary.state)
        assertEquals(TwitchCatalogAuthFailure.NETWORK, result.summary.failure); assertNull(result.lease)
        assertFalse(session.isCurrent(old)); assertArrayEquals(original, fixture.memory.bytes)
        assertEquals(0, fixture.requests.refreshes.get())
        fixture.requests.validate = { validation() }
        assertNotNull(session.validate().lease)
    }

    @Test fun userClientAndScopeMismatchRequireReconnectWithoutUsingRefreshOrSubstitutingAccount() {
        listOf(validation(user = "456"), validation(client = "other-client"), validation(scopes = emptyList())).forEach { response ->
            val fixture = Fixture(); fixture.connect(); val session = fixture.session()
            fixture.requests.validate = { response }
            val result = session.validate()
            assertEquals(TwitchCatalogSessionState.RECONNECT_REQUIRED, result.summary.state)
            assertNull(result.lease); assertEquals(0, fixture.requests.refreshes.get())
            assertEquals(TwitchCatalogGrantState.RECONNECT, fixture.store.read()!!.state)
            assertNull(fixture.store.read()!!.credentials)
        }
    }

    @Test fun lostRefreshResponseAndFailedRotationCannotRetryOnThisSessionOrRestart() {
        listOf(false, true).forEach { failCommit ->
            val fixture = Fixture(); fixture.connect(); val session = fixture.session()
            fixture.requests.validate = { value -> if (value == "initial-access") DeviceAuthResponse(401, emptyMap()) else validation() }
            fixture.requests.refresh = {
                if (!failCommit) throw IOException("fixture lost consumed response")
                fixture.memory.failWrite = true
                token()
            }
            val result = session.validate()
            assertEquals(if (failCommit) TwitchCatalogSessionState.STORAGE_FAILURE else TwitchCatalogSessionState.RECONNECT_REQUIRED,
                result.summary.state)
            assertNull(result.lease); fixture.memory.failWrite = false
            assertEquals(TwitchCatalogGrantState.REFRESHING, fixture.store.read()!!.state)
            assertNull(session.validate().lease); assertNull(fixture.session().validate().lease)
            assertEquals(1, fixture.requests.refreshes.get())
        }
    }

    @Test fun ownerChangeBeforeRequestDeniesTransportAndOwnerChangeDuringRefreshSavesThePairWithoutUsingIt() {
        val fixture = Fixture(); fixture.connect(); val session = fixture.session()
        fixture.ownerMatches = false
        assertNull(session.validate().lease); assertEquals(0, fixture.requests.validations.get())
        fixture.ownerMatches = true
        fixture.requests.validate = { if (it == "initial-access") DeviceAuthResponse(401, emptyMap()) else validation() }
        fixture.requests.refresh = { fixture.ownerMatches = false; token() }
        assertNull(session.validate().lease)
        assertEquals(1, fixture.requests.refreshes.get()); assertEquals(2, fixture.requests.validations.get())
        assertEquals("rotated-access", fixture.store.read()!!.credentials!!.accessToken)
    }

    // #1618: the route's owner may stop answering for good, once, or fail,
    // before the answer or before the save. The refresh still finishes.
    @Test fun aRefreshThatBeganIgnoresItsRoutesOwnerUntilItsPairIsSaved() {
        for (ending in listOf("changed", "refused once", "failed once")) for (atValidation in listOf(false, true)) {
            val label = "$ending, validating $atValidation"
            val fixture = Fixture(); fixture.connect()
            var began = false; var asked = 0
            val maintenance = TwitchCatalogMaintenanceCoordinator(fixture.store, { fixture.requests.transport() }, {
                if (!began) true else {
                    asked++
                    if (ending == "failed once" && asked == 1) throw IOException("fixture settings")
                    ending != "changed" && asked > 1
                }
            }, wallMs = { fixture.clock.wall }, monotonicMs = { fixture.clock.mono })
            fixture.requests.validate = {
                if (it == "initial-access") DeviceAuthResponse(401, emptyMap()) else { if (atValidation) began = true; validation() }
            }
            fixture.requests.refresh = { if (!atValidation) began = true; token() }
            TwitchCatalogSession(fixture.store, { fixture.requests.transport() }, { fixture.clock.wall },
                { fixture.clock.mono }, { fixture.ownerMatches }, maintenance).use { it.validate() }
            assertEquals(label, "rotated-access", fixture.store.read()!!.credentials?.accessToken)
            assertEquals(label, 1, fixture.requests.refreshes.get())
        }
    }

    // #1618: a viewer reopened while the closed one's refresh finishes has
    // maintenance of its own, which waits for the saved pair.
    @Test fun aReopenedViewerWaitsForTheClosedOnesRefreshAndStarts() {
        val fixture = Fixture(); fixture.connect()
        var firstRun = true
        fun viewer(owner: () -> Boolean) = TwitchCatalogSession(fixture.store, { fixture.requests.transport() },
            { fixture.clock.wall }, { fixture.clock.mono }, owner, TwitchCatalogMaintenanceCoordinator(fixture.store,
                { fixture.requests.transport() }, owner, wallMs = { fixture.clock.wall }, monotonicMs = { fixture.clock.mono }))
        val entered = CountDownLatch(1); val release = CountDownLatch(1); val workers = Executors.newFixedThreadPool(2)
        fixture.requests.validate = { if (it == "initial-access") DeviceAuthResponse(401, emptyMap()) else validation() }
        fixture.requests.refresh = { entered.countDown(); check(release.await(5, TimeUnit.SECONDS)); token() }
        val closing = viewer { firstRun }; val reopened = viewer { true }
        try {
            workers.submit<TwitchCatalogSessionResult> { closing.validate() }
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            firstRun = false; closing.close()
            val start = workers.submit<TwitchCatalogSessionResult> { reopened.readSummary(); reopened.validate(force = true) }
            assertThrows(java.util.concurrent.TimeoutException::class.java) { start.get(100, TimeUnit.MILLISECONDS) }
            release.countDown()
            assertEquals("rotated-access", start.get(5, TimeUnit.SECONDS).lease!!.accessToken)
            assertEquals(1, fixture.requests.refreshes.get())
        } finally { release.countDown(); workers.shutdownNow(); closing.close(); reopened.close() }
    }

    // Another page holds the pair, but nobody else waits for the check.
    @Test fun cancelBeforeTheChecksThreadBeganStopsIt() {
        val fixture = Fixture(); fixture.connect()
        val queued = java.util.concurrent.LinkedBlockingQueue<() -> Unit>()
        var hold = false
        val maintenance = TwitchCatalogMaintenanceCoordinator(fixture.store, { fixture.requests.transport() },
            { fixture.ownerMatches }, wallMs = { fixture.clock.wall }, monotonicMs = { fixture.clock.mono },
            runCheck = { if (hold) queued.add(it) else it() })
        fun open() = TwitchCatalogSession(fixture.store, { fixture.requests.transport() }, { fixture.clock.wall },
            { fixture.clock.mono }, { fixture.ownerMatches }, maintenance)
        val session = open(); val holder = open(); val workers = Executors.newSingleThreadExecutor()
        try {
            holder.validate()
            val before = fixture.requests.validations.get()
            hold = true
            val work = workers.submit<TwitchCatalogSessionResult> { session.validate(force = true) }
            val check = checkNotNull(queued.poll(5, TimeUnit.SECONDS))
            session.cancelCheck(); check()
            assertNull(work.get(5, TimeUnit.SECONDS).lease)
            assertEquals(before, fixture.requests.validations.get())
        } finally { workers.shutdownNow(); session.close(); holder.close() }
    }

    // The old token's revocation may take a while after the new pair's save.
    @Test fun forgetRightAfterAReconnectWasSavedClearsIt() {
        val fixture = Fixture(); fixture.connect(); val page = fixture.session()
        assertNotNull(page.validate().lease)
        val entered = CountDownLatch(1); val release = CountDownLatch(1); val workers = Executors.newSingleThreadExecutor()
        fixture.requests.revoke = { entered.countDown(); release.await(5, TimeUnit.SECONDS); DeviceAuthResponse(200, emptyMap()) }
        try {
            val attempt = page.beginConnection()
            val accepted = workers.submit<TwitchCatalogSessionResult> { page.accept(TwitchCatalogAuthorizationResult.Approved(
                TwitchCatalogCredentials("connected-access", "connected-refresh", 7200_000L),
                TwitchCatalogValidation("123", setOf(TWITCH_CATALOG_SCOPE), 7200_000L),
                fixture.clock.mono + 7200_000L, fixture.clock.mono), attempt) }
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            page.invalidate(); release.countDown()
            assertNull(accepted.get(5, TimeUnit.SECONDS).lease)
            assertEquals(TwitchCatalogSessionState.MISSING, page.forget().summary.state)
            assertEquals(TwitchCatalogGrantState.CLEARED, fixture.store.read()!!.state)
        } finally { release.countDown(); workers.shutdownNow(); page.close() }
    }

    @Test fun forgetInvalidatesOtherControllerAndStaleConnectCannotResurrectAfterClearOrReplacement() {
        val fixture = Fixture(); fixture.connect(); val first = fixture.session(); val second = fixture.session()
        val otherLease = second.validate().lease!!
        val attempt = first.beginConnection()
        first.invalidate()
        assertFalse(second.isCurrent(otherLease))
        assertEquals(TwitchCatalogSessionState.MISSING, first.forget().summary.state)
        val approved = TwitchCatalogAuthorizationResult.Approved(TwitchCatalogCredentials("late", "late-refresh", 1000),
            TwitchCatalogValidation("123", setOf(TWITCH_CATALOG_SCOPE), 1000), fixture.clock.mono + 1000, fixture.clock.mono)
        assertNull(first.accept(approved, attempt).lease)
        assertEquals(TwitchCatalogGrantState.CLEARED, fixture.store.read()!!.state)
        val previous = first.beginConnection(); val newest = second.beginConnection()
        assertNull(first.accept(approved, previous).lease)
        assertNotNull(second.accept(approved, newest).lease)
    }

    @Test fun failedAcceptedClearRemainsBlockedUntilRetryAndDoesNotAffectDifferentInstance() {
        val fixture = Fixture(); fixture.connect(); val session = fixture.session(); val old = session.validate().lease!!
        val other = Fixture(); other.connect(); val otherSession = other.session(); val otherLease = otherSession.validate().lease!!
        session.invalidate(); fixture.memory.failWrite = true
        assertEquals(TwitchCatalogSessionState.STORAGE_FAILURE, session.forget().summary.state)
        assertFalse(session.isCurrent(old)); assertNull(fixture.session().validate().lease)
        assertTrue(otherSession.isCurrent(otherLease))
        fixture.memory.failWrite = false
        assertEquals(TwitchCatalogSessionState.MISSING, session.forget().summary.state)
    }

    @Test fun backgroundDuringValidateClosesTransportAndRejectsCompletionWithoutChangingSavedPair() {
        val fixture = Fixture(); fixture.connect(); val original = fixture.memory.bytes!!.copyOf()
        val session = fixture.session(); val entered = CountDownLatch(1); val release = CountDownLatch(1)
        val workers = Executors.newSingleThreadExecutor()
        fixture.requests.validate = { entered.countDown(); check(release.await(5, TimeUnit.SECONDS)); validation() }
        try {
            val work = workers.submit<TwitchCatalogSessionResult> { session.validate() }
            assertTrue(entered.await(5, TimeUnit.SECONDS)); session.setForeground(false)
            assertTrue(fixture.requests.closes.get() >= 1)
            release.countDown()
            assertEquals(TwitchCatalogSessionState.PAUSED, work.get(5, TimeUnit.SECONDS).summary.state)
            assertArrayEquals(original, fixture.memory.bytes)
            session.setForeground(true); fixture.requests.validate = { validation() }
            assertNotNull(session.validate().lease)
        } finally { release.countDown(); workers.shutdownNow() }
    }

    // #1618: from the marker on only a Forget or another record stops it.
    @Test fun aRefreshThatBeganFinishesAfterTheAppLeavesCancelCloseOrAnInterruptedCaller() {
        for (ending in listOf("leave", "cancel", "close", "interrupt")) for (atValidation in listOf(false, true)) {
            val label = "$ending, validating $atValidation"
            val fixture = Fixture(); fixture.connect()
            val maintenance = TwitchCatalogMaintenanceCoordinator(fixture.store, { fixture.requests.transport() },
                { fixture.ownerMatches }, wallMs = { fixture.clock.wall }, monotonicMs = { fixture.clock.mono })
            fun open() = TwitchCatalogSession(fixture.store, { fixture.requests.transport() }, { fixture.clock.wall },
                { fixture.clock.mono }, { fixture.ownerMatches }, maintenance)
            val session = open()
            val entered = CountDownLatch(1); val release = CountDownLatch(1)
            fun hold() { entered.countDown(); check(release.await(5, TimeUnit.SECONDS)) }
            fixture.requests.validate = {
                if (it == "initial-access") DeviceAuthResponse(401, emptyMap()) else { if (atValidation) hold(); validation() }
            }
            fixture.requests.refresh = { if (!atValidation) hold(); token() }
            val workers = Executors.newSingleThreadExecutor()
            try {
                val work = workers.submit<TwitchCatalogSessionResult> { session.validate() }
                assertTrue(label, entered.await(5, TimeUnit.SECONDS))
                val closes = fixture.requests.closes.get()
                when (ending) {
                    "leave" -> session.setForeground(false)
                    "cancel" -> session.cancelCheck()
                    "close" -> session.close()
                    else -> work.cancel(true)
                }
                assertEquals(label, closes, fixture.requests.closes.get())
                release.countDown()
                open().use { assertEquals(label, TwitchCatalogSessionState.CONNECTED, it.validate().summary.state) }
                assertEquals(label, "rotated-access", fixture.store.read()!!.credentials!!.accessToken)
                assertEquals(label, 1, fixture.requests.refreshes.get())
            } finally { release.countDown(); workers.shutdownNow(); session.close() }
        }
    }

    @Test fun forgetWinsOverARefreshThatMayNotBeStopped() {
        val fixture = Fixture(); fixture.connect(); val session = fixture.session(); val other = fixture.session()
        val entered = CountDownLatch(1); val release = CountDownLatch(1); val workers = Executors.newFixedThreadPool(2)
        fixture.requests.validate = { DeviceAuthResponse(401, emptyMap()) }
        fixture.requests.refresh = { entered.countDown(); check(release.await(5, TimeUnit.SECONDS)); token() }
        try {
            val work = workers.submit<TwitchCatalogSessionResult> { session.validate() }
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            other.invalidate()
            val forgotten = workers.submit<TwitchCatalogSessionResult> { other.forget() }
            release.countDown()
            assertNull(work.get(5, TimeUnit.SECONDS).lease)
            assertEquals(TwitchCatalogSessionState.MISSING, forgotten.get(5, TimeUnit.SECONDS).summary.state)
            assertEquals(TwitchCatalogGrantState.CLEARED, fixture.store.read()!!.state)
            assertFalse(fixture.holds("rotated-access"))
        } finally { release.countDown(); workers.shutdownNow() }
    }

    @Test fun aPageThatStoppedWaitingForARefreshCanForgetItsPair() {
        val fixture = Fixture(); fixture.connect(); val page = fixture.session()
        assertEquals(TwitchCatalogSessionState.UNVERIFIED, page.readSummary().state)
        fixture.requests.validate = { if (it == "initial-access") DeviceAuthResponse(401, emptyMap()) else validation() }
        assertNotNull(fixture.session().validate().lease)
        page.invalidate()
        assertEquals(TwitchCatalogSessionState.MISSING, page.forget().summary.state)
        assertEquals(TwitchCatalogGrantState.CLEARED, fixture.store.read()!!.state)
    }

    @Test fun aRefreshHasItsOwnThirtySecondsAfterASlowValidation() {
        val fixture = Fixture(); fixture.connect()
        fixture.requests.validate = {
            if (it == "initial-access") { fixture.clock.advance(29_000); DeviceAuthResponse(401, emptyMap()) } else validation()
        }
        fixture.requests.refresh = { fixture.clock.advance(29_000); token() }
        assertEquals(TwitchCatalogSessionState.CONNECTED, fixture.session().validate().summary.state)
        assertEquals("rotated-access", fixture.store.read()!!.credentials!!.accessToken)
    }

    // Cancel stops one consumer's check; another that waits keeps it.
    @Test fun cancellingOneCheckKeepsTheLeaseAndNeverFailsAnotherCheck() {
        for (joined in listOf(false, true)) {
            val fixture = Fixture(); fixture.connect()
            val maintenance = TwitchCatalogMaintenanceCoordinator(fixture.store, { fixture.requests.transport() },
                { fixture.ownerMatches }, wallMs = { fixture.clock.wall }, monotonicMs = { fixture.clock.mono })
            fun open() = TwitchCatalogSession(fixture.store, { fixture.requests.transport() }, { fixture.clock.wall },
                { fixture.clock.mono }, { fixture.ownerMatches }, maintenance)
            val session = open(); val other = open()
            val lease = session.validate().lease!!
            val entered = CountDownLatch(1); val release = CountDownLatch(1); val workers = Executors.newFixedThreadPool(2)
            fixture.requests.validate = { entered.countDown(); release.await(5, TimeUnit.SECONDS); validation() }
            fixture.requests.onClose = { if (!joined) release.countDown() }
            try {
                val wanted = java.util.concurrent.atomic.AtomicBoolean(true)
                val work = workers.submit<TwitchCatalogSessionResult> { session.validate(force = true, wanted = wanted::get) }
                assertTrue(entered.await(5, TimeUnit.SECONDS))
                val waiting = if (joined) java.util.concurrent.FutureTask { other.validate() } else null
                // It waits for the check under way.
                waiting?.let { task -> Thread(task).apply { start(); while (state != Thread.State.TIMED_WAITING) Thread.sleep(1) } }
                val before = fixture.requests.validations.get()
                wanted.set(false); session.cancelCheck()
                assertNull(work.get(5, TimeUnit.SECONDS).lease)
                assertTrue(session.isCurrent(lease))
                assertEquals(TwitchCatalogSessionState.CONNECTED, session.readSummary().state)
                release.countDown()
                if (waiting != null) {
                    assertEquals(TwitchCatalogSessionState.CONNECTED, waiting.get(5, TimeUnit.SECONDS).summary.state)
                    assertEquals(before, fixture.requests.validations.get())
                } else assertEquals(TwitchCatalogSessionState.CONNECTED, other.validate().summary.state)
                assertEquals(0, fixture.requests.refreshes.get())
            } finally { release.countDown(); workers.shutdownNow(); session.close(); other.close() }
        }
    }

    // An interrupted Connect leaves its replaced token beside the new pair.
    @Test fun aCheckRevokesTheTokenAnInterruptedConnectLeft() {
        val fixture = Fixture(); fixture.connect()
        fixture.store.commitConnection(fixture.store.beginConnection(), TwitchCatalogReplacement(
            TwitchCatalogCredentials("second-access", "second-refresh", 7_200_000L),
            TwitchCatalogValidation("123", setOf(TWITCH_CATALOG_SCOPE), 7_200_000L), 7_200_000L))!!
        assertEquals("initial-access", fixture.store.retiringAccessToken())
        val session = fixture.session()
        assertEquals(TwitchCatalogSessionState.CONNECTED, session.validate().summary.state)
        assertEquals(1, fixture.requests.revoked.size); assertNull(fixture.store.retiringAccessToken())
        session.validate(force = true)
        assertEquals(1, fixture.requests.revoked.size)
    }

    @Test fun corruptionAndClockRollbackNeverIssueLeaseOrOverwriteUnrelatedDataAndAllSecretObjectsAreRedacted() {
        val fixture = Fixture(); fixture.connect(); val session = fixture.session(); val lease = session.validate().lease!!
        listOf(lease, fixture.store.read()!!, fixture.store.read()!!.credentials!!, session, fixture.store).forEach { value ->
            assertFalse(value.toString().contains("initial-access")); assertFalse(value.toString().contains("initial-refresh"))
            assertFalse(value.toString().contains("123"))
        }
        session.close(); assertFalse(session.isCurrent(lease))
        fixture.memory.bytes = byteArrayOf(1, 2, 3); val original = fixture.memory.bytes!!.copyOf()
        assertEquals(TwitchCatalogSessionState.STORAGE_FAILURE, fixture.session().validate().summary.state)
        assertArrayEquals(original, fixture.memory.bytes)
        val rollback = Fixture(); rollback.connect(); rollback.clock.wall--
        assertEquals(TwitchCatalogSessionState.RECONNECT_REQUIRED, rollback.session().validate().summary.state)
        assertEquals(0, rollback.requests.validations.get())
    }

    @Test fun delayedMismatchFromOldGenerationDoesNotMisclassifyOrInvalidateOtherControllersNewGrant() {
        val fixture = Fixture(); fixture.connect(); val first = fixture.session(); val second = fixture.session()
        val secondLease = second.validate().lease!!
        val entered = CountDownLatch(1); val release = CountDownLatch(1); val workers = Executors.newSingleThreadExecutor()
        fixture.requests.validate = { value ->
            if (value == "initial-access") {
                entered.countDown(); check(release.await(5, TimeUnit.SECONDS)); validation(user = "mismatched-user")
            } else validation()
        }
        try {
            val oldValidation = workers.submit<TwitchCatalogSessionResult> { first.validate() }
            assertTrue(entered.await(5, TimeUnit.SECONDS))
            val renewed = second.onUnauthorized(secondLease)
            assertNotNull(renewed.lease)
            release.countDown()
            assertEquals(TwitchCatalogSessionState.SUPERSEDED, oldValidation.get(5, TimeUnit.SECONDS).summary.state)
            assertTrue(second.isCurrent(renewed.lease!!))
            assertEquals(TwitchCatalogGrantState.READY, fixture.store.read()!!.state)
        } finally { release.countDown(); workers.shutdownNow() }
    }

    @Test fun unknownProviderExpiryRequiresFreshHourlyAndResumeValidationWithoutWritingAnyLifetime() {
        val fixture = Fixture(); val original = fixture.connectUnknown()
        fixture.requests.validate = { validation(seconds = 0) }
        val bytes = fixture.memory.bytes!!.copyOf(); val writes = fixture.memory.writes
        val session = fixture.session(); val first = session.validate().lease!!
        assertEquals(fixture.clock.mono + TWITCH_ACCOUNT_POLICY.validationIntervalMs, first.deadlineMs)
        fixture.clock.advance(TWITCH_ACCOUNT_POLICY.validationIntervalMs)
        assertFalse(session.isCurrent(first)); assertNotNull(session.validate().lease)
        session.setForeground(false); session.setForeground(true); assertNotNull(session.validate().lease)
        assertNotNull(session.validate(force = true).lease)
        assertEquals(4, fixture.requests.validations.get()); assertEquals(0, fixture.requests.refreshes.get())
        assertEquals(writes, fixture.memory.writes); assertArrayEquals(bytes, fixture.memory.bytes)
        val current = fixture.store.read()!!
        assertEquals(original.savedAtMs, current.savedAtMs)
        assertNull(current.providerExpiresAtMs); assertNull(current.expiresAtMs)
    }

    @Test fun positiveValidationDurablyTightensUnknownTokenAndBothConsumersObeyLatestBoundWithoutPairInvalidation() {
        val fixture = Fixture(); val original = fixture.connectUnknown()
        fixture.requests.validate = { validation(seconds = 0) }
        val playback = fixture.session(); val playbackLease = playback.validate().lease!!
        val catalog = fixture.session()
        fixture.clock.advance(1000); fixture.requests.validate = { validation(seconds = 60) }
        val tightened = catalog.validate(force = true).lease!!
        val grant = fixture.store.read()!!
        assertEquals(original.generation, grant.generation)
        assertEquals(original.savedAtMs, grant.savedAtMs)
        assertEquals(fixture.clock.wall + 60_000, grant.providerExpiresAtMs)
        assertTrue(playback.isCurrent(playbackLease)); assertTrue(catalog.isCurrent(tightened))
        assertEquals(0, fixture.requests.refreshes.get())
        fixture.requests.validate = { validation(seconds = 120) }
        catalog.validate(force = true)
        assertEquals(grant.providerExpiresAtMs, fixture.store.read()!!.providerExpiresAtMs)
        assertEquals(grant.generation, fixture.store.read()!!.generation)
        val writes = fixture.memory.writes
        fixture.requests.validate = { validation(seconds = 0) }; catalog.validate(force = true)
        assertEquals(writes, fixture.memory.writes)
        assertEquals(grant.providerExpiresAtMs, fixture.store.read()!!.providerExpiresAtMs)
        fixture.clock.advance(60_000)
        assertFalse(playback.isCurrent(playbackLease)); assertFalse(catalog.isCurrent(tightened))
        assertTrue(fixture.store.isStoredPairCurrent(original))
        val rotated = playback.onUnauthorized(playbackLease).lease!!
        assertEquals(1, fixture.requests.refreshes.get()); assertNotEquals(grant.generation, rotated.grant.generation)
        assertNull(catalog.onUnauthorized(tightened).lease); assertEquals(1, fixture.requests.refreshes.get())
    }

    @Test fun refreshedPairCarriesOnlyItsOwnProviderStatedLifetimeAndAnchor() {
        val fixture = Fixture(); fixture.connectUnknown(providerMs = 1000)
        fixture.clock.advance(1000)
        fixture.requests.refresh = { DeviceAuthResponse(200, token().fields - "expires_in") }
        fixture.requests.validate = { validation(seconds = 0) }
        val session = fixture.session(); val unknown = session.validate().lease!!
        var grant = fixture.store.read()!!
        assertNull(grant.providerExpiresAtMs); assertNull(grant.expiresAtMs); assertEquals(fixture.clock.wall, grant.savedAtMs)
        fixture.clock.advance(8L * 24 * 60 * 60 * 1000)
        fixture.requests.refresh = { token("next-access", "next-refresh") }
        fixture.requests.validate = { validation(seconds = 60) }
        val rotated = session.onUnauthorized(unknown).lease!!
        grant = fixture.store.read()!!
        assertEquals(fixture.clock.wall + 60_000, grant.providerExpiresAtMs); assertEquals(fixture.clock.wall, grant.savedAtMs)
        assertEquals("next-access", rotated.accessToken); assertEquals(2, fixture.requests.refreshes.get())
        session.invalidate(); assertFalse(session.isCurrent(rotated)); session.forget()
        assertEquals(TwitchCatalogGrantState.CLEARED, fixture.store.read()!!.state)
    }

    @Test fun refreshCannotCrossOriginalBudgetOrClockAnchorDuringCleanupOrWrite() {
        for (seam in 0..5) {
            val fixture = Fixture(); val original = fixture.connectUnknown()
            fixture.requests.validate = { validation(seconds = 0) }
            val session = fixture.session(); val old = session.validate().lease!!
            fixture.clock.advance(100); fixture.requests.validate = { validation(seconds = 120) }
            fun loseAdmission() = when (seam % 2) {
                0 -> { fixture.clock.mono += 30000 }
                else -> { fixture.clock.wall = original.savedAtMs!! - 1 }
            }
            if (seam < 2) fixture.requests.onClose = { loseAdmission() }
            else fixture.memory.onWrite = {
                if (String(fixture.memory.bytes!!, Charsets.ISO_8859_1).contains("rotated-access")) {
                    fixture.memory.onWrite = {}
                    if (seam < 4) loseAdmission()
                    else fixture.memory.onRead = { fixture.memory.onRead = {}; loseAdmission() }
                }
            }
            val result = session.onUnauthorized(old)
            assertEquals(1, fixture.requests.refreshes.get())
            if (seam == 1) {
                assertNull(result.lease)
                assertNotEquals(TwitchCatalogGrantState.READY, fixture.store.read()!!.state)
                assertNull(fixture.session().validate().lease)
            } else {
                // Saved, the new pair is kept, however late that was (#1618).
                assertEquals(TwitchCatalogGrantState.READY, fixture.store.read()!!.state)
                assertEquals("rotated-access", fixture.store.read()!!.credentials!!.accessToken)
                assertEquals(seam % 2 == 0, result.lease != null)
                // A clock rolled back before the save is the next check's to find.
                assertEquals(seam % 2 == 0, fixture.session().validate().lease != null)
            }
            assertEquals(1, fixture.requests.refreshes.get())
        }
    }

    @Test fun originalRefreshBudgetRejectsValidationCallbackAndDeferredTransportBeforeNetworkAdmission() {
        for (deferredFactory in listOf(false, true)) {
            val fixture = Fixture(); fixture.connectUnknown()
            fixture.requests.validate = { validation(seconds = 0) }
            var delayFactory = false; var requestGate: (() -> Boolean)? = null
            val session = TwitchCatalogSession(fixture.store, { gate ->
                requestGate = gate
                if (delayFactory) {
                    assertTrue(gate()); fixture.clock.mono += 30_000; assertFalse(gate())
                }
                fixture.requests.transport()
            }, { fixture.clock.wall }, { fixture.clock.mono })
            val old = session.validate().lease!!
            fixture.requests.validate = { validation(seconds = 120) }
            val expired = if (deferredFactory) {
                delayFactory = true; session.onUnauthorized(old)
            } else session.maintainExpected(TwitchCatalogMaintenanceOrigin(old.grant), true, {},
                { fixture.clock.mono += 30_000 }, {}, {})
            assertNull(expired.lease); assertEquals(TwitchCatalogAuthFailure.EXPIRED, expired.summary.failure)
            assertEquals(1, fixture.requests.validations.get())
            assertEquals(if (deferredFactory) 0 else 1, fixture.requests.refreshes.get())
            assertEquals(2, fixture.requests.closes.get()); assertFalse(requestGate!!())
            assertEquals(TwitchCatalogGrantState.REFRESHING, fixture.store.read()!!.state)
        }
    }

    // User decision 2026-12-02: Tachiai imposes no local lifetime. A grant far
    // past the former seven-day cap stays usable at startup, cached and fresh.
    @Test fun grantPastFormerSevenDayCapStaysReadyThroughStartupCachedAndFreshValidation() {
        val fixture = Fixture(); val original = fixture.connectUnknown()
        fixture.requests.validate = { validation(seconds = 0) }
        val session = fixture.session(); val cached = session.validate().lease!!
        val bytes = fixture.memory.bytes!!.copyOf(); val writes = fixture.memory.writes
        fixture.clock.advance(8L * 24 * 60 * 60 * 1000)
        assertFalse(session.isCurrent(cached)) // Only the hourly validation deadline has passed.
        assertEquals(TwitchCatalogSessionState.UNVERIFIED, session.readSummary().state)
        fixture.session().use { startup ->
            val validated = startup.validateReadOnly()
            assertEquals(TwitchCatalogSessionState.CONNECTED, validated.summary.state)
            assertFalse(validated.requiresAuthorization); assertNotNull(validated.lease)
        }
        assertNotNull(session.validate().lease); assertNotNull(fixture.session().validate(force = true).lease)
        assertEquals(0, fixture.requests.refreshes.get())
        assertEquals(writes, fixture.memory.writes); assertArrayEquals(bytes, fixture.memory.bytes)
        assertEquals(original.generation, fixture.store.read()!!.generation)
        assertEquals(TwitchCatalogGrantState.READY, fixture.store.read()!!.state)
    }

    // Startup is read-only because its route candidate may be abandoned and a
    // refresh consumes the single-use refresh token. A rejected or provider-
    // expired grant therefore stays READY for the admitted path to refresh.
    @Test fun readOnlyStartupLeavesRejectedOrExpiredOldGrantReadyAndAdmittedUseRefreshesIt() {
        for (providerExpired in listOf(false, true)) {
            val fixture = Fixture()
            val original = if (providerExpired) fixture.connectUnknown(providerMs = 1000) else fixture.connectUnknown()
            fixture.clock.advance(8L * 24 * 60 * 60 * 1000)
            // Twitch rejects only the old access token; the refreshed one validates.
            fixture.requests.validate = { if (it == "initial-access") DeviceAuthResponse(401, emptyMap()) else validation() }
            val bytes = fixture.memory.bytes!!.copyOf(); val writes = fixture.memory.writes
            fixture.session().use { startup ->
                val held = startup.validateReadOnly()
                assertTrue(held.requiresAuthorization); assertNull(held.lease)
                assertEquals(TwitchCatalogSessionState.UNVERIFIED, held.summary.state)
            }
            assertEquals(writes, fixture.memory.writes); assertArrayEquals(bytes, fixture.memory.bytes)
            assertEquals(TwitchCatalogGrantState.READY, fixture.store.read()!!.state)
            assertEquals(0, fixture.requests.refreshes.get())
            val refreshed = fixture.session().validate(force = true)
            assertEquals(TwitchCatalogSessionState.CONNECTED, refreshed.summary.state)
            assertEquals("rotated-access", refreshed.lease!!.accessToken)
            assertEquals(1, fixture.requests.refreshes.get())
            assertNotEquals(original.generation, fixture.store.read()!!.generation)
            assertEquals(fixture.clock.wall + 7_200_000, fixture.store.read()!!.expiresAtMs)
        }
    }

    @Test fun providerRejectedRefreshRequiresReconnectWithoutRetryingTheConsumedPair() {
        for (status in listOf(400, 401)) {
            val fixture = Fixture(); fixture.connectUnknown()
            fixture.requests.validate = { validation(seconds = 0) }
            val session = fixture.session(); val old = session.validate().lease!!
            fixture.requests.refresh = { DeviceAuthResponse(status, mapOf("status" to status, "message" to "Invalid refresh token")) }
            val rejected = session.onUnauthorized(old)
            assertEquals(TwitchCatalogSessionState.RECONNECT_REQUIRED, rejected.summary.state)
            assertEquals(TwitchCatalogAuthFailure.REJECTED, rejected.summary.failure); assertNull(rejected.lease)
            assertNotEquals(TwitchCatalogGrantState.READY, fixture.store.read()!!.state)
            assertNull(fixture.store.read()!!.credentials)
            assertEquals(TwitchCatalogSessionState.RECONNECT_REQUIRED, fixture.session().validate().summary.state)
            assertEquals(1, fixture.requests.refreshes.get())
        }
    }

    @Test fun refreshCrossingThirtySecondBudgetLeavesConsumedMarkerAndNeverRetriesOldPair() {
        val fixture = Fixture(); fixture.connectUnknown()
        fixture.requests.validate = { validation(seconds = 0) }
        val session = fixture.session(); val old = session.validate().lease!!
        fixture.requests.refresh = {
            fixture.clock.advance(TWITCH_ACCOUNT_POLICY.acceptanceMs)
            DeviceAuthResponse(200, token().fields - "expires_in")
        }
        val expired = session.onUnauthorized(old)
        assertEquals(TwitchCatalogSessionState.RECONNECT_REQUIRED, expired.summary.state)
        assertEquals(TwitchCatalogAuthFailure.EXPIRED, expired.summary.failure)
        assertEquals(1, fixture.requests.refreshes.get()); assertEquals(1, fixture.requests.validations.get())
        assertNull(fixture.store.read()!!.credentials)
        assertNull(session.validate().lease); assertNull(fixture.session().validate().lease)
        assertEquals(1, fixture.requests.refreshes.get())
    }

    @Test fun wallClockRollbackBeforeSavedAnchorIsRejectedWithoutHttpAndTemporaryFailuresStaySticky() {
        val rollback = Fixture(); rollback.connectUnknown(); rollback.clock.wall--
        val denied = rollback.session().validate()
        assertEquals(TwitchCatalogAuthFailure.EXPIRED, denied.summary.failure)
        assertEquals(0, rollback.requests.validations.get())
        val fixture = Fixture(); fixture.connectUnknown()
        fixture.requests.validate = { DeviceAuthResponse(500, emptyMap()) }
        val session = fixture.session()
        assertEquals(TwitchCatalogSessionState.TEMPORARY_FAILURE, session.validate().summary.state)
        fixture.clock.advance(8L * 24 * 60 * 60 * 1000)
        assertEquals(TwitchCatalogSessionState.TEMPORARY_FAILURE, session.readSummary().state)
        assertEquals(TwitchCatalogGrantState.READY, fixture.store.read()!!.state)
    }

    @Test fun initialAcceptanceAbsoluteBoundsSurviveWriteDelayAndExpiredWriteCannotPublishGrant() {
        listOf(500L, 1000L).forEach { delay ->
            val fixture = Fixture(); val session = fixture.session(); val attempt = session.beginConnection()
            val saved = fixture.clock.wall; val started = fixture.clock.mono
            val approved = TwitchCatalogAuthorizationResult.Approved(TwitchCatalogCredentials("connected-access", "connected-refresh", 1000),
                TwitchCatalogValidation("123", setOf(TWITCH_CATALOG_SCOPE), null), started + 1000, started)
            fixture.memory.onWrite = { fixture.memory.onWrite = {}; fixture.clock.advance(delay) }
            val accepted = session.accept(approved, attempt)
            if (delay == 500L) {
                assertEquals(TwitchCatalogSessionState.CONNECTED, accepted.summary.state)
                assertEquals(saved + 1000, fixture.store.read()!!.expiresAtMs)
                assertEquals(started + 1000, accepted.lease!!.deadlineMs)
            } else {
                assertEquals(TwitchCatalogAuthFailure.EXPIRED, accepted.summary.failure); assertNull(accepted.lease)
                // Saved, it is kept, and the next check refreshes it.
                assertEquals(TwitchCatalogGrantState.READY, fixture.store.read()!!.state)
                assertEquals("rotated-access", session.validate().lease!!.accessToken)
            }
        }
    }

    @Test fun versionOnePositiveGrantKeepsItsProviderBoundUnderZeroValidation() {
        val fixture = Fixture(); val generation = UUID.randomUUID().toString()
        fixture.legacy.bytes = ByteArrayOutputStream().also { buffer ->
            DataOutputStream(buffer).use { out ->
                out.writeInt(1)
                listOf(fixture.instance, SMART_TV_TWITCH_CLIENT_ID, TWITCH_CATALOG_SCOPE,
                    generation, "READY", "123").forEach(out::writeUTF)
                out.writeLong(fixture.clock.wall); out.writeLong(fixture.clock.wall + 7_200_000)
                out.writeUTF("initial-access"); out.writeUTF("initial-refresh")
            }
        }.toByteArray()
        val session = fixture.session()
        fixture.requests.validate = { validation() }
        assertNotNull(session.validate().lease)
        // Migrated once, generation kept; validation writes nothing.
        assertNull(fixture.legacy.bytes); assertEquals(1, fixture.memory.writes)
        assertEquals(generation, fixture.store.read()!!.generation)
        val bytes = fixture.memory.bytes!!.copyOf()
        assertEquals(fixture.clock.wall + 7_200_000, fixture.store.read()!!.expiresAtMs)
        fixture.requests.validate = { validation(seconds = 0) }
        val zero = session.validate(force = true)
        assertEquals(TwitchCatalogSessionState.CONNECTED, zero.summary.state)
        assertEquals(fixture.clock.wall + 7_200_000, zero.summary.expiresAtMs)
        assertEquals(0, fixture.requests.refreshes.get())
        assertEquals(1, fixture.memory.writes); assertArrayEquals(bytes, fixture.memory.bytes)
    }

    private fun assertPairedPositiveValidationTightening(providerMs: Long?) {
        val fixture = Fixture(); val original = fixture.connectUnknown(providerMs = providerMs)
        fixture.requests.validate = { validation(seconds = 120) }
        val first = fixture.session(); val second = fixture.session()
        val firstLease = first.validate(force = true).lease!!
        fixture.clock.advance(10)
        fixture.requests.validate = { validation(seconds = 119) }
        val secondLease = second.validate(force = true).lease!!
        val tightened = fixture.store.read()!!
        assertEquals(original.generation, tightened.generation)
        assertEquals(firstLease.grant.generation, secondLease.grant.generation)
        assertEquals(fixture.clock.wall + 119_000, tightened.providerExpiresAtMs)
        assertTrue(first.isCurrent(firstLease)); assertTrue(second.isCurrent(secondLease))
        fixture.requests.validate = { validation(seconds = 0) }
        val writes = fixture.memory.writes; val restarted = fixture.session()
        val restartLease = restarted.validate().lease!!
        assertEquals(tightened.providerExpiresAtMs, fixture.store.read()!!.providerExpiresAtMs)
        assertEquals(tightened.expiresAtMs, restartLease.grant.expiresAtMs)
        assertEquals(writes, fixture.memory.writes)
        fixture.clock.advance(118_999)
        assertTrue(first.isCurrent(firstLease)); assertTrue(second.isCurrent(secondLease))
        fixture.clock.advance(1)
        assertFalse(first.isCurrent(firstLease)); assertFalse(second.isCurrent(secondLease))
        assertFalse(restarted.isCurrent(restartLease))
        // The original pair can refresh after the provider bound. Rotation then
        // rejects old pairs.
        assertTrue(fixture.store.isStoredPairCurrent(firstLease.grant))
        val rotated = first.onUnauthorized(firstLease).lease!!
        assertNotEquals(tightened.generation, rotated.grant.generation)
        assertFalse(fixture.store.isStoredPairCurrent(secondLease.grant))
        assertNull(second.onUnauthorized(secondLease).lease)
        assertEquals(1, fixture.requests.refreshes.get()); assertTrue(first.isCurrent(rotated))
    }

    @Test fun twoPositiveConsumersOfInitiallyUnknownPairSurviveRoundingTighteningUntilDurableBound() =
        assertPairedPositiveValidationTightening(null)

    @Test fun twoPositiveConsumersOfKnownPairSurviveRoundingTighteningUntilDurableBound() =
        assertPairedPositiveValidationTightening(120_000)

    @Test fun ownTighteningWriteCrossingProviderDeadlineReportsExpiredAndPreservesExternalNewPair() {
        listOf(false, true).forEach { knownBound ->
            val fixture = Fixture(); fixture.connectUnknown(providerMs = if (knownBound) 120_000 else null)
            fixture.requests.validate = { validation(seconds = 1) }
            fixture.memory.onWrite = { fixture.memory.onWrite = {}; fixture.clock.advance(1000) }
            val expired = fixture.session().validate()
            assertEquals(TwitchCatalogSessionState.RECONNECT_REQUIRED, expired.summary.state)
            assertEquals(TwitchCatalogAuthFailure.EXPIRED, expired.summary.failure); assertNull(expired.lease)
            // The pair is kept, and its refresh token still works (#1618).
            assertEquals(TwitchCatalogGrantState.READY, fixture.store.read()!!.state)
            fixture.requests.validate = { validation() }
            assertEquals("rotated-access", fixture.session().validate().lease!!.accessToken)
        }
        // Replace the pair while the expired tightening operation is unwinding.
        val fixture = Fixture(); fixture.connectUnknown(); fixture.requests.validate = { validation(seconds = 1) }
        var replaced = false
        fixture.memory.onWrite = {
            if (!replaced) {
                replaced = true; fixture.memory.onWrite = {}
                fixture.clock.advance(1000)
                fixture.connectUnknown()
            }
        }
        val result = fixture.session().validate()
        assertNull(result.lease)
        assertEquals(TwitchCatalogGrantState.READY, fixture.store.read()!!.state)
        assertNull(fixture.store.read()!!.expiresAtMs)
        assertNotNull(fixture.store.read()!!.credentials)
    }

    @Test fun sessionCanForgetItsOwnRollbackReconnectMarkerButCannotForgetExternalReplacement() {
        listOf(false, true).forEach { externalReplacement ->
            val fixture = Fixture(); val original = fixture.connectUnknown()
            fixture.requests.validate = { validation(seconds = 0) }
            val session = fixture.session(); assertNotNull(session.validate().lease)
            fixture.clock.wall = original.savedAtMs!! - 1
            val expired = session.validate()
            assertEquals(TwitchCatalogSessionState.RECONNECT_REQUIRED, expired.summary.state)
            assertEquals(TwitchCatalogAuthFailure.EXPIRED, expired.summary.failure)
            val marker = fixture.store.read()!!
            assertEquals(TwitchCatalogGrantState.RECONNECT, marker.state)
            val newer = if (externalReplacement) fixture.connectUnknown() else null
            val bytes = fixture.memory.bytes!!.copyOf()
            session.invalidate()
            val forgotten = session.forget()
            if (newer == null) {
                assertEquals(TwitchCatalogSessionState.MISSING, forgotten.summary.state)
                assertEquals(TwitchCatalogGrantState.CLEARED, fixture.store.read()!!.state)
            } else {
                assertEquals(TwitchCatalogSessionState.SUPERSEDED, forgotten.summary.state)
                assertArrayEquals(bytes, fixture.memory.bytes)
                assertEquals(newer.generation, fixture.store.read()!!.generation)
                assertEquals(TwitchCatalogGrantState.READY, fixture.store.read()!!.state)
            }
        }
    }

    @Test fun ownedRollbackAndIdentityRejectionMarkersRemainForgettable() {
        listOf(false, true).forEach { rollback ->
            val fixture = Fixture(); fixture.connect(); val session = fixture.session()
            if (rollback) fixture.clock.wall--
            else fixture.requests.validate = { validation(user = "different-user") }
            assertEquals(TwitchCatalogSessionState.RECONNECT_REQUIRED, session.validate().summary.state)
            session.invalidate()
            assertEquals(TwitchCatalogSessionState.MISSING, session.forget().summary.state)
            assertEquals(TwitchCatalogGrantState.CLEARED, fixture.store.read()!!.state)
        }
    }

    @Test fun lateSavedRefreshIsKeptAndCanImmediatelyForgetOnlyItsOwnPairWithoutSummaryOrReopen() {
        for (externalReplacement in listOf(false, true)) {
            val fixture = Fixture(); val original = fixture.connectUnknown()
            fixture.requests.validate = { validation(seconds = 0) }
            val session = fixture.session(); val old = session.validate().lease!!
            fixture.requests.validate = { validation(seconds = 120) }
            fixture.memory.onWrite = {
                if (String(fixture.memory.bytes!!, Charsets.ISO_8859_1).contains("rotated-access")) {
                    fixture.memory.onWrite = {}; fixture.clock.mono += 30_000
                }
            }
            val late = session.onUnauthorized(old)
            assertEquals(TwitchCatalogSessionState.CONNECTED, late.summary.state)
            assertEquals("rotated-access", late.lease!!.accessToken)
            assertNotEquals(original.generation, fixture.store.read()!!.generation)
            val newer = if (externalReplacement) fixture.connectUnknown() else null
            val bytes = fixture.memory.bytes!!.copyOf()
            session.invalidate()
            val forgotten = session.forget()
            if (newer == null) {
                assertEquals(TwitchCatalogSessionState.MISSING, forgotten.summary.state)
                assertEquals(TwitchCatalogGrantState.CLEARED, fixture.store.read()!!.state)
            } else {
                assertEquals(TwitchCatalogSessionState.SUPERSEDED, forgotten.summary.state)
                assertEquals(newer.generation, fixture.store.read()!!.generation)
                assertArrayEquals(bytes, fixture.memory.bytes)
            }
            assertEquals(1, fixture.requests.refreshes.get())
        }
    }

    @Test fun postWriteOwnerRefusalStillStopsAndKeepsTheSavedPair() {
        val fixture = Fixture(); fixture.connectUnknown()
        fixture.requests.validate = { validation(seconds = 0) }
        val session = fixture.session(); val old = session.validate().lease!!
        fixture.requests.validate = { validation(seconds = 120) }
        fixture.memory.onWrite = {
            if (String(fixture.memory.bytes!!, Charsets.ISO_8859_1).contains("rotated-access")) {
                fixture.memory.onWrite = {}; fixture.ownerMatches = false
            }
        }
        val refused = session.onUnauthorized(old)
        assertNull(refused.lease); assertEquals(TwitchCatalogSessionState.SUPERSEDED, refused.summary.state)
        assertEquals(TwitchCatalogGrantState.READY, fixture.store.read()!!.state)
        assertEquals("rotated-access", fixture.store.read()!!.credentials!!.accessToken)
    }

    @Test fun postWriteRolledBackRefreshCanForgetItsOwnPairWithoutAdoptingExternalReplacement() {
        listOf(false, true).forEach { externalReplacement ->
            val fixture = Fixture(); val original = fixture.connectUnknown()
            fixture.requests.validate = { validation(seconds = 0) }
            val session = fixture.session(); val old = session.validate().lease!!
            var newer: TwitchCatalogStoredGrant? = null
            fixture.memory.onWrite = {
                if (String(fixture.memory.bytes!!, Charsets.ISO_8859_1).contains("rotated-access")) {
                    fixture.clock.wall = original.savedAtMs!! - 1
                    fixture.memory.onWrite = {}
                }
            }
            val expired = session.onUnauthorized(old)
            assertEquals(TwitchCatalogSessionState.SUPERSEDED, expired.summary.state)
            assertNull(expired.lease)
            // Another sign-in, once the refresh no longer writes.
            if (externalReplacement) { fixture.clock.wall = original.savedAtMs!!; newer = fixture.connectUnknown() }
            val current = fixture.store.read()!!
            assertNotEquals(original.generation, current.generation)
            val bytes = fixture.memory.bytes!!.copyOf()
            session.invalidate()
            val forgotten = session.forget()
            if (externalReplacement) {
                assertNotNull(newer)
                assertEquals(TwitchCatalogSessionState.SUPERSEDED, forgotten.summary.state)
                assertEquals(newer!!.generation, fixture.store.read()!!.generation)
                assertEquals(TwitchCatalogGrantState.READY, fixture.store.read()!!.state)
                assertArrayEquals(bytes, fixture.memory.bytes)
            } else {
                assertEquals(TwitchCatalogGrantState.READY, current.state)
                assertEquals(TwitchCatalogSessionState.MISSING, forgotten.summary.state)
                assertEquals(TwitchCatalogGrantState.CLEARED, fixture.store.read()!!.state)
            }
            assertEquals(1, fixture.requests.refreshes.get())
        }
    }

    @Test fun nonAuthorizationValidateStatusesAreTemporaryAndPreserveTheSavedGrant() {
        for (status in listOf(429, 403, 404, 302, 503)) {
            val fixture = Fixture(); fixture.connect()
            val saved = fixture.memory.bytes!!.copyOf(); val writes = fixture.memory.writes
            fixture.requests.validate = { DeviceAuthResponse(status, emptyMap()) }
            fixture.session().use { session ->
                for (result in listOf(session.validate(force = true), session.validateReadOnly())) {
                    assertEquals(TwitchCatalogSessionState.TEMPORARY_FAILURE, result.summary.state)
                    assertEquals(TwitchCatalogAuthFailure.NETWORK, result.summary.failure)
                    assertNull(result.lease); assertFalse(result.requiresAuthorization)
                }
                assertEquals(0, fixture.requests.refreshes.get())
                assertEquals(writes, fixture.memory.writes); assertArrayEquals(saved, fixture.memory.bytes)
                assertEquals(TwitchCatalogGrantState.READY, fixture.store.read()!!.state)
                fixture.requests.validate = { validation() }
                assertEquals(TwitchCatalogSessionState.CONNECTED, session.validate(force = true).summary.state)
            }
        }
    }

    // Decision Q4: the stored record keeps no access token after its revoke attempt.
    private fun Fixture.holds(token: String) = memory.bytes?.toString(Charsets.UTF_8)?.contains(token) == true

    // Q4 revokes on Reconnect and Forget only; a completed refresh drops the old token.
    @Test fun successfulRefreshKeepsNoCopyOfTheOldAccessTokenWithoutRevokingIt() {
        val fixture = Fixture(); fixture.connect(); val session = fixture.session()
        fixture.requests.validate = { value -> if (value == "initial-access") DeviceAuthResponse(401, emptyMap()) else validation() }
        fixture.requests.refresh = { value ->
            // The marker written before the request keeps the old access token only for revocation.
            assertTrue(fixture.holds("initial-access")); assertFalse(fixture.holds("initial-refresh")); token()
        }
        assertEquals(TwitchCatalogSessionState.CONNECTED, session.validate().summary.state)
        assertTrue(fixture.requests.revoked.isEmpty())
        assertFalse(fixture.holds("initial-access")); assertTrue(fixture.holds("rotated-access"))
    }

    @Test fun reconnectRevokesTheReplacedAccessTokenAndForgetRevokesEvenWhenTwitchRefuses() {
        val fixture = Fixture(); fixture.connect()
        fixture.session().use { session ->
            val attempt = session.beginConnection()
            assertTrue(fixture.requests.revoked.isEmpty())
            val accepted = session.accept(TwitchCatalogAuthorizationResult.Approved(
                TwitchCatalogCredentials("connected-access", "connected-refresh", 7200_000L),
                TwitchCatalogValidation("123", setOf(TWITCH_CATALOG_SCOPE), 7200_000L),
                fixture.clock.mono + 7200_000L, fixture.clock.mono), attempt)
            assertEquals(TwitchCatalogSessionState.CONNECTED, accepted.summary.state)
            assertEquals(listOf("initial-access"), fixture.requests.revoked.toList())
            assertFalse(fixture.holds("initial-access")); assertTrue(fixture.holds("connected-access"))
        }
        val other = Fixture(); other.connect()
        other.requests.revoke = { throw IOException("fixture revoke failure") }
        other.session().use { session ->
            session.invalidate()
            val forgotten = session.forget()
            assertEquals(TwitchCatalogSessionState.MISSING, forgotten.summary.state)
            // Shown as an unconfirmed revocation (user decision, 2026-12-05).
            assertFalse(forgotten.revocationConfirmed)
        }
        // Twitch refusing is not a confirmation either; answering 200 is.
        for ((status, confirmed) in listOf(400 to false, 200 to true)) {
            val refused = Fixture(); refused.connect()
            refused.requests.revoke = { DeviceAuthResponse(status, emptyMap()) }
            refused.session().use { session ->
                session.invalidate()
                assertEquals(confirmed, session.forget().revocationConfirmed)
            }
        }
        assertEquals(listOf("initial-access"), other.requests.revoked.toList())
        assertFalse(other.holds("initial-access")); assertEquals(TwitchCatalogGrantState.CLEARED, other.store.read()!!.state)
    }

    @Test fun lostRefreshKeepsTheOldAccessTokenOnlyUntilForgetRevokesIt() {
        val fixture = Fixture(); fixture.connect(); val session = fixture.session()
        fixture.requests.validate = { DeviceAuthResponse(401, emptyMap()) }
        fixture.requests.refresh = { throw IOException("fixture lost consumed response") }
        assertEquals(TwitchCatalogSessionState.RECONNECT_REQUIRED, session.validate().summary.state)
        assertTrue(fixture.requests.revoked.isEmpty()); assertTrue(fixture.holds("initial-access"))
        assertNull(fixture.session().validate().lease) // Kept only for revocation, never for requests.
        session.invalidate()
        assertEquals(TwitchCatalogSessionState.MISSING, session.forget().summary.state)
        assertEquals(listOf("initial-access"), fixture.requests.revoked.toList())
        assertFalse(fixture.holds("initial-access"))
    }

    @Test fun localClearingWithoutATransportStillDropsTheAccessToken() {
        val fixture = Fixture(); fixture.connect()
        TwitchCatalogSession(fixture.store, { error("Local clearing cannot open a transport") }).use { session ->
            val forgotten = session.forget()
            assertEquals(TwitchCatalogSessionState.MISSING, forgotten.summary.state)
            assertFalse(forgotten.revocationConfirmed)
        }
        assertFalse(fixture.holds("initial-access")); assertEquals(TwitchCatalogGrantState.CLEARED, fixture.store.read()!!.state)
    }
}
