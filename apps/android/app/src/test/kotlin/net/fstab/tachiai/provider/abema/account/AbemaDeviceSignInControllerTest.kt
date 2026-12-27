package net.fstab.tachiai.provider.abema.account

import java.util.UUID
import java.util.concurrent.Executor
import net.fstab.tachiai.core.AbemaAccountFailure as CoreFailure
import net.fstab.tachiai.core.AbemaDeviceSignInProgress
import net.fstab.tachiai.presentation.*
import net.fstab.tachiai.provider.abema.AbemaCatalogRouteOwner
import org.junit.Assert.*
import org.junit.Test

// The account section's TV sign-in by ABEMA's QR code (#1989).
class AbemaDeviceSignInControllerTest {
    private class Work : Executor {
        val queued = ArrayDeque<Runnable>()
        override fun execute(command: Runnable) { queued.add(command) }
        fun one() = queued.removeFirstOrNull()?.let { it.run(); true } ?: false
    }
    private class Fixture(val bootstrapAvailable: Boolean = true) {
        val storage = MemoryAbemaAccountStorage()
        val id = UUID.randomUUID().toString()
        val store = AbemaAccountGrantStore(id, storage)
        val owner = AbemaCatalogRouteOwner(ProviderInstance(id, PrototypeService.ABEMA, "Fixture"), null)
        var now = 1000L; var wall = 1_500_000L
        var link: AbemaPreparedDeviceLink? = fixturePreparedLink()
        val replies = ArrayDeque<() -> AbemaDeviceTokenReply>()
        var onPoll: (Int) -> Unit = {}
        var polls = 0; var prepares = 0; var transportCloses = 0; var bootstrapCloses = 0; var bootstrapCancels = 0
        var accepted = 0; var endedUnsaved = 0; var emailChecks = 0
        val worker = Work(); val cancel = Work(); val devices = Work(); val main = ArrayDeque<() -> Unit>()
        val binding = object : AbemaAccountConnectionBinding {
            override val store = this@Fixture.store
            override fun owner() = this@Fixture.owner
            override fun sameOwner(owner: AbemaCatalogRouteOwner) = owner === this@Fixture.owner
            override fun accepted() { accepted++ }
            override fun deviceLinkBootstrap(owner: AbemaCatalogRouteOwner, canRequest: () -> Boolean,
                canRemainActive: () -> Boolean): AbemaAccountBootstrap? = if (!bootstrapAvailable) null else object : AbemaAccountBootstrap {
                override fun prepareDeviceLink(): AbemaPreparedDeviceLink? {
                    prepares++; assertTrue(canRequest()); return link
                }
                override fun cancel() { bootstrapCancels++ }
                override fun close() { bootstrapCloses++ }
            }
            override fun transport(owner: AbemaCatalogRouteOwner, gate: () -> Boolean) = object : AbemaAccountTransport {
                override fun deviceToken(body: String, bearer: String): AbemaDeviceTokenReply {
                    if (!gate()) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
                    polls++; onPoll(polls); return replies.removeFirst()()
                }
                override fun profile(id: String, bearer: String): AbemaAccountProfileResult {
                    if (!gate()) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
                    return AbemaAccountProfileResult.Identity(id)
                }
                override fun emailRegistration(id: String, bearer: String): AbemaAccountEmailResult {
                    emailChecks++; return AbemaAccountEmailResult.REGISTERED
                }
                override fun cancelActiveRequest() = Unit
                override fun close() { transportCloses++ }
            }
        }
        val controller = AbemaAccountConnectionController(binding, worker, cancel, { main.add(it) },
            { _, _ -> }, { now }, { wall }, emailInbox = AbemaEmailGrantInbox({ now }, { wall }), endedUnsaved = { endedUnsaved++ },
            deviceRunner = { devices.execute(it) }, deviceWaitMs = { now += it })
        fun pending(times: Int = 1) = repeat(times) { replies.add { AbemaDeviceTokenReply(400, PENDING_BODY, emptyList()) } }
        fun approved(cookies: List<String> = listOf(FIXTURE_SESSION_HEADER)) =
            replies.add { AbemaDeviceTokenReply(200, fixtureApprovedBody(), cookies) }
        fun drainMain() { while (true) (main.removeFirstOrNull() ?: return)() }
        fun pump() {
            repeat(300) {
                var did = worker.one() || cancel.one() || devices.one()
                main.removeFirstOrNull()?.let { it(); did = true }
                if (!did) return
            }; error("Fixture did not settle")
        }
        val state get() = controller.state.value
        fun started() { controller.load(); pump(); assertTrue(controller.connectDevice()) }
    }

    @Test fun anApprovedTvSignInSavesTheAccountWithItsDeviceSession() {
        val f = Fixture()
        f.started()
        assertEquals(AbemaAccountProgress.PREPARING, f.state.progress)
        var shown: AbemaDeviceSignInView? = null
        f.onPoll = { if (it == 2) { f.drainMain(); shown = f.state.device } }
        f.pending(2); f.approved()
        f.pump()
        assertEquals(AbemaDeviceSignInProgress.Waiting, shown?.progress)
        assertEquals("ABCD1234", shown?.activation?.userCode)
        assertEquals("https://abema.tv/device?user_code=ABCD1234", shown?.activation?.verificationUri)
        assertEquals(AbemaAccountStatus.CONNECTED, f.state.status)
        assertEquals(AbemaAccountProgress.IDLE, f.state.progress)
        assertEquals(AbemaDeviceSignInView(AbemaDeviceSignInProgress.Succeeded, null), f.state.device)
        val saved = checkNotNull(f.store.read())
        assertEquals("intended-account", saved.grant.userId)
        assertTrue(saved.deviceSession)
        assertEquals(FIXTURE_DEVICE, saved.revealDeviceId())
        assertEquals(FIXTURE_COOKIE, saved.revealDeviceCookie())
        assertEquals(1, f.accepted); assertEquals(0, f.endedUnsaved); assertEquals(1, f.emailChecks)
        assertEquals(1, f.transportCloses); assertEquals(1, f.bootstrapCloses)
    }

    @Test fun anApprovalWithoutTheSessionCookieSavesNothing() {
        val f = Fixture()
        f.started()
        f.approved(cookies = emptyList())
        f.pump()
        assertNull(f.store.read())
        assertNotEquals(AbemaAccountStatus.CONNECTED, f.state.status)
        assertEquals(AbemaDeviceSignInProgress.Failed(CoreFailure.REFUSED), f.state.device?.progress)
        assertNull(f.state.device?.activation)
        assertEquals(0, f.accepted); assertEquals(1, f.endedUnsaved); assertEquals(0, f.emailChecks)
    }

    @Test fun cancellingWhileWaitingEndsItAndSavesNothing() {
        val f = Fixture()
        f.started()
        f.pending(10)
        f.onPoll = { if (it == 2) f.controller.cancelAction() }
        f.pump()
        assertEquals(2, f.polls)
        assertNull(f.store.read()); assertNull(f.state.device)
        assertEquals(1, f.bootstrapCancels); assertEquals(1, f.transportCloses); assertEquals(1, f.bootstrapCloses)
        assertEquals(1, f.endedUnsaved)
        // Another sign-in may start.
        assertTrue(f.controller.connectDevice())
    }

    @Test fun anotherSignInReplacesAWaitingOneAndOnlyOneRunsAtATime() {
        val f = Fixture()
        f.started()
        assertFalse(f.controller.connectDevice())
        f.pending(10)
        var emailOpened = false
        f.onPoll = { if (it == 1) f.controller.connectEmail { emailOpened = true; true } }
        f.pump()
        assertEquals(1, f.polls)
        assertTrue(emailOpened)
        assertNull(f.state.device)
        assertEquals(1, f.endedUnsaved)
    }

    @Test fun withoutAChallengeItEndsAsTemporary() {
        for (available in listOf(true, false)) {
            val f = Fixture(available)
            f.link = null
            f.started()
            f.pump()
            assertEquals(AbemaDeviceSignInProgress.Failed(CoreFailure.TEMPORARY), f.state.device?.progress)
            assertEquals(0, f.polls); assertNull(f.store.read()); assertEquals(1, f.endedUnsaved)
        }
    }

    @Test fun leavingTheForegroundKeepsTheSignInAndForgetEndsIt() {
        val f = Fixture()
        f.started()
        assertTrue(f.worker.one())
        f.controller.setForeground(false)
        assertNotNull(f.state.device)
        f.controller.setForeground(true)
        assertNotNull(f.state.device)
        f.controller.forget(); f.pump()
        assertNull(f.state.device); assertEquals(0, f.polls); assertEquals(1, f.endedUnsaved)
        assertEquals(1, f.transportCloses); assertEquals(1, f.bootstrapCloses)
    }
}
