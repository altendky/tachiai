package net.fstab.tachiai.provider.abema.account

import java.util.Base64
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executor
import net.fstab.tachiai.platform.network.ProviderStartupCleanupAdmission
import net.fstab.tachiai.platform.network.ProviderTransportEvidence
import net.fstab.tachiai.platform.network.ProviderTransportFailure
import net.fstab.tachiai.platform.network.ProviderTransportPhase
import net.fstab.tachiai.presentation.PrototypeService
import net.fstab.tachiai.presentation.ProviderInstance
import net.fstab.tachiai.provider.abema.AbemaCatalogRouteOwner
import net.fstab.tachiai.provider.abema.account.AbemaRenewalDiagnostic.Reason
import org.junit.Assert.*
import org.junit.Test

internal const val FIXTURE_DEVICE = "fixture-device-id"
internal const val FIXTURE_COOKIE = "user_session=fixture-session-one"

// A bearer for the account and device, as ABEMA's TV sign-in issues (#1989).
internal fun fixtureDeviceToken(id: String = "intended-account", expiry: String = "2000", device: String = FIXTURE_DEVICE) =
    "e30." + Base64.getUrlEncoder().withoutPadding().encodeToString(
        "{\"sub\":\"$id\",\"exp\":$expiry,\"dev\":\"$device\"}".toByteArray()) + ".c2ln"

// A device session's renewal (#1989): one request, no browser and no inbox.
class AbemaDeviceRenewalOperationTest {
    private class Work : Executor {
        val queue = ArrayDeque<Runnable>()
        override fun execute(command: Runnable) { queue.add(command) }
        fun one() = queue.removeFirstOrNull()?.let { it.run(); true } ?: false
    }
    private class Fixture {
        val id = UUID.randomUUID().toString()
        val storage = MemoryAbemaAccountStorage()
        val store = AbemaAccountGrantStore(id, storage)
        var elapsed = 1000L
        var wall = 1_500_000L
        var scope = true
        var matches = true
        var status = 200
        var replyBody: String? = null
        var cookies = listOf<String>()
        var renewalFailure: AbemaAccountException? = null
        var renewalHook: () -> Unit = {}
        var profile: AbemaAccountProfileResult? = null
        var email = AbemaAccountEmailResult.REGISTERED
        var profileHook: () -> Unit = {}
        var profileFailure: AbemaAccountException? = null
        var startup = ProviderStartupCleanupAdmission.READY
        var closeFails = false
        val sent = mutableListOf<Pair<String, String?>>()
        var renewals = 0
        var profiles = 0
        var emails = 0
        var closes = 0
        var accepted = 0
        val owner = AbemaCatalogRouteOwner(ProviderInstance(id, PrototypeService.ABEMA, "Fixture"), null)
        val worker = Work(); val cancellation = Work(); val main = ArrayDeque<() -> Unit>()
        val later = mutableListOf<Pair<Long, () -> Unit>>()
        val outcomes = mutableListOf<AbemaRenewalOperationOutcome>()
        var completionHook: (AbemaRenewalOperationOutcome) -> Unit = {}
        val binding = object : AbemaAccountConnectionBinding {
            override val store = this@Fixture.store
            override val routeCurrent get() = true
            override fun owner() = owner
            override fun sameOwner(owner: AbemaCatalogRouteOwner) = matches && owner === this@Fixture.owner
            override fun accepted() { this@Fixture.accepted++ }
            override fun transport(owner: AbemaCatalogRouteOwner, gate: () -> Boolean) = object : AbemaAccountTransport {
                override fun accessToken(body: String, cookie: String?): AbemaDeviceTokenReply {
                    check(gate()); renewals++; sent += body to cookie; renewalHook()
                    renewalFailure?.let { throw it }
                    return AbemaDeviceTokenReply(status, replyBody, cookies)
                }
                override fun profile(id: String, bearer: String): AbemaAccountProfileResult {
                    check(gate()); profiles++; profileHook()
                    profileFailure?.let { throw it }
                    return profile ?: AbemaAccountProfileResult.Identity(id)
                }
                override fun emailRegistration(id: String, bearer: String): AbemaAccountEmailResult {
                    check(gate()); emails++; return email
                }
                override fun cancelActiveRequest() = Unit
                override fun close() { closes++; if (closeFails) throw AbemaAccountException(AbemaAccountFailure.CLEANUP_FAILED) }
            }
        }
        val renewedToken = fixtureDeviceToken(expiry = "3000")
        fun renewed(token: String = renewedToken) { status = 200; replyBody = "{\"access_token\":\"$token\"}" }
        val expected: AbemaAccountSnapshot
        val prior: ByteArray
        init {
            val grant = decodedAbemaGrant(fixtureDeviceToken(), "intended-account", 1_000_000)
            store.replaceDeviceSnapshot(grant, FIXTURE_DEVICE, FIXTURE_COOKIE, 1_000_000, store.revision()) { true }
            expected = store.readSnapshot(); prior = checkNotNull(storage.bytes).copyOf()
            renewed()
        }
        val deadline = elapsed + 90_000
        val operation = AbemaDeviceRenewalOperation(binding, owner, expected, deadline, worker, cancellation,
            { main.add(it) }, { wait, action -> later.add(elapsed + wait to action) },
            { elapsed }, { wall }, { scope }, { _, _, gate -> if (gate()) startup else ProviderStartupCleanupAdmission.CANCELLED },
            { outcomes.add(it); completionHook(it) }, completionUnavailable = { outcomes.add(it); completionHook(it) })
        fun pump() {
            repeat(200) {
                var worked = worker.one() || cancellation.one()
                main.removeFirstOrNull()?.let { it(); worked = true }
                val due = later.firstOrNull { it.first <= elapsed }
                due?.let { later.remove(it); it.second(); worked = true }
                if (!worked) return
            }
            error("Fixture did not settle")
        }
        fun start() { operation.start(); pump() }
        fun only() = outcomes.single()
        fun saved() = checkNotNull(store.readSnapshot().record)
    }

    @Test fun aRenewedBearerAndItsSessionAreSavedAndVerifiedWithoutABrowser() {
        val f = Fixture(); f.start()
        assertEquals(AbemaAutomaticRenewalResult.SUCCESS, f.only().result); assertTrue(f.only().cleanupConfirmed)
        assertEquals(listOf("{\"device_id\":\"$FIXTURE_DEVICE\"}" to FIXTURE_COOKIE), f.sent)
        assertEquals(1, f.renewals); assertEquals(1, f.profiles); assertEquals(1, f.emails); assertEquals(3, f.closes)
        val saved = f.saved()
        assertEquals(f.expected.record!!.generation + 1, saved.generation)
        assertEquals(f.renewedToken, saved.grant.bearer); assertTrue(saved.deviceSession)
        assertEquals(FIXTURE_DEVICE, saved.revealDeviceId()); assertEquals(FIXTURE_COOKIE, saved.revealDeviceCookie())
        assertNotNull(f.store.successor(f.expected))
        assertEquals(AbemaRenewalDiagnostic.Progress.ADOPTED, f.only().diagnostic.progress)
        // A success leaves the schedule to the readiness owner's receipt.
        assertEquals(0, f.accepted)
    }

    @Test fun aRotatedCookieIsTheOneSaved() {
        val f = Fixture()
        f.cookies = listOf("other=1; Path=/", "user_session=fixture-session-two; Path=/; HttpOnly; Secure")
        f.start()
        assertEquals(AbemaAutomaticRenewalResult.SUCCESS, f.only().result)
        assertEquals("user_session=fixture-session-two", f.saved().revealDeviceCookie())
    }

    @Test fun theNewCookieIsSavedBeforeTheAccountChecks() {
        val f = Fixture()
        f.cookies = listOf("user_session=fixture-session-two; Path=/")
        var seen: String? = null
        f.profileHook = { seen = f.saved().revealDeviceCookie() }
        f.start()
        assertEquals("user_session=fixture-session-two", seen)
    }

    @Test fun aRefusedSessionNeedsANewSignInAndSavesNothing() {
        val f = Fixture(); f.status = 401; f.replyBody = "{\"code\":\"TOKEN_REVOKED\"}"; f.start()
        assertEquals(AbemaAutomaticRenewalResult.INTERACTION_REQUIRED, f.only().result); assertTrue(f.only().cleanupConfirmed)
        assertEquals(Reason.DEVICE_SIGNED_OUT, f.only().diagnostic.reason)
        assertEquals(AbemaRenewalDiagnostic.Phase.DEVICE_RENEWAL, f.only().diagnostic.phase)
        assertArrayEquals(f.prior, f.storage.bytes); assertEquals(0, f.profiles)
    }

    @Test fun aRenewalThatDeletesTheSessionCookieSavesNothingAndNeedsANewSignIn() {
        for (deletion in listOf("user_session=; Path=/", "user_session=gone; Path=/; Max-Age=0")) {
            val f = Fixture(); f.cookies = listOf(deletion); f.start()
            assertEquals(AbemaAutomaticRenewalResult.INTERACTION_REQUIRED, f.only().result)
            assertEquals(Reason.DEVICE_SESSION_DELETED, f.only().diagnostic.reason)
            assertArrayEquals(f.prior, f.storage.bytes); assertEquals(0, f.profiles)
        }
    }

    @Test fun aTemporaryAnswerFailsTemporarilyAndIsRetryableEvidence() {
        for (status in listOf(429, 503)) {
            val f = Fixture(); f.status = status; f.replyBody = null; f.start()
            assertEquals(AbemaAutomaticRenewalResult.TEMPORARY_FAILURE, f.only().result)
            assertEquals(Reason.DEVICE_TEMPORARY, f.only().diagnostic.reason)
            assertEquals(net.fstab.tachiai.core.AbemaDeviceRenewal.TEMPORARY, f.only().diagnostic.deviceRenewal)
            assertTrue(net.fstab.tachiai.core.abemaDeviceRenewalRetryable(f.only().diagnostic.deviceRenewal!!))
            // The foreground loop tries it again (the core's retry reason).
            assertEquals(AbemaRenewalRetryLoop.Reason.TEMPORARY_FAILURE, abemaRenewalRetryReason(f.only(), false))
            assertArrayEquals(f.prior, f.storage.bytes)
        }
    }

    @Test fun aRefusedAnswerFailsTemporarilyWithoutRetryableEvidence() {
        for (answer in 0..2) {
            val f = Fixture()
            when (answer) {
                0 -> { f.status = 400; f.replyBody = "{\"code\":\"BAD\"}" }
                // A bearer for another device, or one already expired.
                1 -> f.renewed(fixtureDeviceToken(expiry = "3000", device = "other-device"))
                2 -> f.renewed(fixtureDeviceToken(expiry = "1400"))
            }
            f.start()
            assertEquals(AbemaAutomaticRenewalResult.TEMPORARY_FAILURE, f.only().result)
            assertEquals(Reason.DEVICE_REFUSED, f.only().diagnostic.reason)
            assertFalse(net.fstab.tachiai.core.abemaDeviceRenewalRetryable(f.only().diagnostic.deviceRenewal!!))
            assertArrayEquals(f.prior, f.storage.bytes); assertEquals(0, f.profiles)
        }
    }

    @Test fun aBearerThatDoesNotExtendTheSavedOneIsNotSaved() {
        val f = Fixture(); f.renewed(fixtureDeviceToken(expiry = "2000")); f.start()
        assertEquals(AbemaAutomaticRenewalResult.TEMPORARY_FAILURE, f.only().result)
        assertEquals(Reason.CANDIDATE_NOT_EXTENDING, f.only().diagnostic.reason)
        assertArrayEquals(f.prior, f.storage.bytes)
    }

    @Test fun aFailedWriteIsAStorageFailureAndKeepsThePreviousRecord() {
        val f = Fixture(); f.storage.failWrite = true; f.start()
        assertEquals(AbemaAutomaticRenewalResult.STORAGE_FAILURE, f.only().result)
        assertEquals(0, f.profiles); assertEquals(0, f.accepted)
    }

    @Test fun aDefinitiveCheckRefusalUndoesTheSavedRenewal() {
        for (failure in 0..3) {
            val f = Fixture(); f.cookies = listOf("user_session=fixture-session-two; Path=/")
            when (failure) {
                0 -> f.profile = AbemaAccountProfileResult.Rejected
                1 -> f.profile = AbemaAccountProfileResult.Identity("another-account")
                2 -> f.email = AbemaAccountEmailResult.UNREGISTERED
                3 -> f.email = AbemaAccountEmailResult.REJECTED
            }
            f.start()
            assertEquals(AbemaAutomaticRenewalResult.TEMPORARY_FAILURE, f.only().result); assertTrue(f.only().cleanupConfirmed)
            assertEquals(listOf(Reason.PROFILE_REJECTED, Reason.IDENTITY_MISMATCH, Reason.EMAIL_UNREGISTERED,
                Reason.EMAIL_REJECTED)[failure], f.only().diagnostic.reason)
            val restored = f.saved()
            assertEquals(f.expected.record!!.grant.bearer, restored.grant.bearer)
            assertEquals(f.expected.record!!.generation, restored.generation)
            assertEquals(FIXTURE_COOKIE, restored.revealDeviceCookie())
            assertEquals(0, f.accepted)
        }
    }

    @Test fun anInconclusiveCheckOrFailedRequestKeepsTheSavedRenewal() {
        for (failure in 0..2) {
            val f = Fixture(); f.cookies = listOf("user_session=fixture-session-two; Path=/")
            when (failure) {
                0 -> f.profile = AbemaAccountProfileResult.Inconclusive
                1 -> f.email = AbemaAccountEmailResult.INCONCLUSIVE
                2 -> f.profileFailure = AbemaAccountException(AbemaAccountFailure.TEMPORARY,
                    ProviderTransportEvidence(ProviderTransportFailure.CONNECT, ProviderTransportPhase.CONNECT))
            }
            f.start()
            assertEquals(AbemaAutomaticRenewalResult.TEMPORARY_FAILURE, f.only().result)
            val saved = f.saved()
            assertEquals(f.renewedToken, saved.grant.bearer)
            assertEquals("user_session=fixture-session-two", saved.revealDeviceCookie())
            // The schedule follows the kept grant.
            assertEquals(1, f.accepted)
        }
    }

    @Test fun cancellationDuringTheRenewalRequestSavesNothing() {
        for (change in 0..2) {
            val f = Fixture()
            f.renewalHook = when (change) {
                0 -> { { f.operation.cancel() } }
                1 -> { { f.matches = false } }
                else -> { { f.scope = false } }
            }
            f.start()
            assertEquals(AbemaAutomaticRenewalResult.CANCELLED, f.only().result); assertTrue(f.only().cleanupConfirmed)
            assertArrayEquals(f.prior, f.storage.bytes); assertEquals(0, f.profiles)
        }
    }

    @Test fun cancellationDuringTheChecksKeepsTheSavedRenewal() {
        for (change in 0..1) {
            val f = Fixture(); f.cookies = listOf("user_session=fixture-session-two; Path=/")
            f.profileHook = if (change == 0) { { f.operation.cancel() } } else { { f.matches = false } }
            f.start()
            assertEquals(AbemaAutomaticRenewalResult.CANCELLED, f.only().result); assertTrue(f.only().cleanupConfirmed)
            assertEquals("user_session=fixture-session-two", f.saved().revealDeviceCookie())
            assertEquals(1, f.accepted)
        }
    }

    // Forget during the checks ends the renewal and nothing restores a record.
    @Test fun forgetDuringTheChecksWins() {
        val f = Fixture(); f.profile = AbemaAccountProfileResult.Rejected
        f.profileHook = { f.store.forget() }
        f.start()
        assertEquals(AbemaAutomaticRenewalResult.CANCELLED, f.only().result)
        assertNull(f.store.readSnapshot().record)
    }

    // An unconfirmed close after the write keeps the saved renewal, and its
    // schedule follows it, though the result is a temporary failure.
    @Test fun anUnconfirmedCloseAfterTheWriteKeepsTheSavedRenewal() {
        val f = Fixture(); f.cookies = listOf("user_session=fixture-session-two; Path=/")
        f.profileHook = { f.closeFails = true }
        f.start()
        assertEquals(AbemaAutomaticRenewalResult.TEMPORARY_FAILURE, f.only().result); assertFalse(f.only().cleanupConfirmed)
        assertEquals("user_session=fixture-session-two", f.saved().revealDeviceCookie())
        assertEquals(1, f.accepted)
    }

    @Test fun startupRequiresTheExactRecordOwnerAndStartupCleanup() {
        for (change in 0..3) {
            val f = Fixture()
            when (change) {
                0 -> f.matches = false
                1 -> f.store.invalidateForget()
                2 -> f.startup = ProviderStartupCleanupAdmission.CANCELLED
                // A grant before its renewal lead is not renewed.
                3 -> f.wall = 2_000_000 - ABEMA_RENEWAL_LEAD_MS - 1
            }
            f.start()
            assertNotEquals(AbemaAutomaticRenewalResult.SUCCESS, f.only().result)
            assertEquals(0, f.renewals); assertArrayEquals(f.prior, f.storage.bytes)
        }
    }

    @Test fun aRecordWithoutADeviceSessionIsRefusedWithoutARequest() {
        val f = Fixture()
        f.store.forget()
        val email = decodedAbemaGrant(fixtureAccountToken(), "intended-account", 1_000_000)
        f.store.replace(email, 1_000_000, f.store.revision()) { true }
        val operation = AbemaDeviceRenewalOperation(f.binding, f.owner, f.store.readSnapshot(), f.deadline, f.worker,
            f.cancellation, { f.main.add(it) }, { wait, action -> f.later.add(f.elapsed + wait to action) },
            { f.elapsed }, { f.wall }, { true }, { _, _, _ -> ProviderStartupCleanupAdmission.READY }, { f.outcomes.add(it) })
        operation.start(); f.pump()
        assertEquals(AbemaAutomaticRenewalResult.TEMPORARY_FAILURE, f.only().result); assertEquals(0, f.renewals)
    }

    @Test fun anUnconfirmedTransportCloseIsATemporaryFailureWithoutConfirmedCleanup() {
        val f = Fixture(); f.closeFails = true; f.start()
        assertEquals(AbemaAutomaticRenewalResult.TEMPORARY_FAILURE, f.only().result); assertFalse(f.only().cleanupConfirmed)
        assertArrayEquals(f.prior, f.storage.bytes)
    }

    @Test fun theDeadlineEndsAPendingRenewal() {
        val f = Fixture(); f.operation.start()
        f.elapsed = f.deadline; f.pump()
        assertEquals(AbemaAutomaticRenewalResult.TEMPORARY_FAILURE, f.only().result)
        assertEquals(0, f.renewals); assertArrayEquals(f.prior, f.storage.bytes)
    }

    @Test fun aTransportFailureCarriesItsEvidenceForTheJob() {
        val f = Fixture()
        f.renewalFailure = AbemaAccountException(AbemaAccountFailure.TEMPORARY,
            ProviderTransportEvidence(ProviderTransportFailure.DNS, ProviderTransportPhase.DNS))
        f.start()
        assertEquals(AbemaAutomaticRenewalResult.TEMPORARY_FAILURE, f.only().result)
        assertEquals(ProviderTransportFailure.DNS, f.only().diagnostic.transport)
        assertNull(f.only().diagnostic.deviceRenewal)
    }

    @Test fun ownedAdmissionRunsItAndPublishesReady() {
        val f = Fixture()
        val coordinator = AbemaRenewalReadinessCoordinator<Unit>({ f.elapsed }, { "a".repeat(32) })
        val operations = ConcurrentHashMap<String, AbemaRenewalOwnedOperation>()
        val admission = AbemaRenewalOwnedAdmission(coordinator, operations,
            validate = { ticket, _ -> coordinator.current(ticket) }, dispatch = { f.main.add(it); true },
            elapsed = { f.elapsed }, schedulePending = { deadline, action -> f.later.add(deadline to action); true })
        val reservation = admission.reserve(f.id, "same-account", Unit, f.deadline, { true },
            construct = { _, _, done -> f.completionHook = done; f.operation }) as AbemaRenewalReservation.Owned
        reservation.lease.activate(); f.pump()
        assertEquals(AbemaAutomaticRenewalResult.SUCCESS, reservation.lease.outcome()!!.result)
        assertTrue(operations.isEmpty())
        assertEquals(AbemaRenewalReadinessCoordinator.Completion.READY, coordinator.evidence(f.id) { true }.completion)
    }

    @Test fun noSecretReachesTheOperationOrItsOutcome() {
        val f = Fixture(); f.cookies = listOf("user_session=fixture-session-two; Path=/"); f.start()
        val texts = listOf(f.operation.toString(), f.only().toString(), f.only().diagnostic.toString(),
            f.only().diagnostic.fields().toString(), f.saved().toString(), f.store.readSnapshot().toString())
        for (text in texts) for (secret in listOf("fixture-session", FIXTURE_DEVICE, f.renewedToken, "intended-account", "user_session"))
            assertFalse(text, text.contains(secret))
    }
}
