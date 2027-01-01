package net.fstab.tachiai.provider.abema.account

import java.util.UUID
import java.util.concurrent.Executor
import net.fstab.tachiai.core.AbemaAccountFailure as CoreFailure
import net.fstab.tachiai.core.AbemaOneTimeSignInFailure
import net.fstab.tachiai.core.AbemaOneTimeSignInProgress
import net.fstab.tachiai.presentation.*
import net.fstab.tachiai.provider.abema.AbemaCatalogRouteOwner
import org.junit.Assert.*
import org.junit.Test

// The account section's TV sign-in by the ABEMA ID and a one-time password (#2040).
class AbemaOneTimeSignInControllerTest {
    private class Work : Executor {
        val queued = ArrayDeque<Runnable>()
        override fun execute(command: Runnable) { queued.add(command) }
        fun one() = queued.removeFirstOrNull()?.let { it.run(); true } ?: false
    }
    private class Fixture {
        val storage = MemoryAbemaAccountStorage()
        val id = UUID.randomUUID().toString()
        val store = AbemaAccountGrantStore(id, storage)
        val owner = AbemaCatalogRouteOwner(ProviderInstance(id, PrototypeService.ABEMA, "Fixture"), null)
        var now = 1000L; var wall = 1_500_000L
        var reply: () -> AbemaDeviceTokenReply = { AbemaDeviceTokenReply(200, fixtureApprovedBody(), listOf(FIXTURE_SESSION_HEADER)) }
        var onSend: () -> Unit = {}
        var sends = 0; var prepares = 0; var challenges = 0; var transportCloses = 0; var bootstrapCloses = 0
        var accepted = 0; var endedUnsaved = 0
        val sent = mutableListOf<String>()
        val worker = Work(); val cancel = Work(); val devices = Work(); val main = ArrayDeque<() -> Unit>()
        val binding = object : AbemaAccountConnectionBinding {
            override val store = this@Fixture.store
            override fun owner() = this@Fixture.owner
            override fun sameOwner(owner: AbemaCatalogRouteOwner) = owner === this@Fixture.owner
            override fun accepted() { accepted++ }
            override fun deviceLinkBootstrap(owner: AbemaCatalogRouteOwner, canRequest: () -> Boolean,
                canRemainActive: () -> Boolean): AbemaAccountBootstrap = object : AbemaAccountBootstrap {
                override fun prepareValidation(): AbemaAccountValidationContext {
                    prepares++; assertTrue(canRequest())
                    return AbemaAccountValidationContext(FIXTURE_GUEST, FIXTURE_GUEST_BEARER, now + 40_000)
                }
                override fun prepareDeviceLink(): AbemaPreparedDeviceLink? { challenges++; return null }
                override fun cancel() = Unit
                override fun close() { bootstrapCloses++ }
            }
            override fun transport(owner: AbemaCatalogRouteOwner, gate: () -> Boolean) = object : AbemaAccountTransport {
                override fun oneTimePasswordLogin(body: String, bearer: String): AbemaDeviceTokenReply {
                    if (!gate()) throw AbemaAccountException(AbemaAccountFailure.CANCELLED)
                    sends++; sent += body; onSend(); return reply()
                }
                override fun profile(id: String, bearer: String) = AbemaAccountProfileResult.Identity(id)
                override fun emailRegistration(id: String, bearer: String) = AbemaAccountEmailResult.REGISTERED
                override fun cancelActiveRequest() = Unit
                override fun close() { transportCloses++ }
            }
        }
        val controller = AbemaAccountConnectionController(binding, worker, cancel, { main.add(it) },
            { _, _ -> }, { now }, { wall }, emailInbox = AbemaEmailGrantInbox({ now }, { wall }), endedUnsaved = { endedUnsaved++ },
            deviceRunner = { devices.execute(it) })
        fun pump() {
            repeat(300) {
                var did = worker.one() || cancel.one() || devices.one()
                main.removeFirstOrNull()?.let { it(); did = true }
                if (!did) return
            }; error("Fixture did not settle")
        }
        val state get() = controller.state.value
        fun started(id: String = "intended-account", password: String = "abc123") {
            controller.load(); pump(); assertTrue(controller.connectOneTime(id, password))
        }
    }

    @Test fun anAcceptedSignInSavesTheAccountWithItsDeviceSession() {
        val f = Fixture()
        f.started()
        assertEquals(AbemaAccountProgress.PREPARING, f.state.progress)
        var shown: AbemaDeviceSignInView? = null
        f.onSend = { while (f.main.isNotEmpty()) f.main.removeFirst()(); shown = f.state.device }
        f.pump()
        assertEquals(AbemaOneTimeSignInProgress.SigningIn, shown?.oneTime)
        assertNull(shown?.progress); assertNull(shown?.activation)
        assertEquals(1, f.sends); assertEquals(1, f.prepares); assertEquals(0, f.challenges)
        assertEquals(AbemaAccountStatus.CONNECTED, f.state.status)
        assertEquals(AbemaAccountProgress.IDLE, f.state.progress)
        assertEquals(AbemaDeviceSignInView(null, null, AbemaOneTimeSignInProgress.Succeeded), f.state.device)
        val saved = checkNotNull(f.store.read())
        assertEquals("intended-account", saved.grant.userId)
        assertTrue(saved.deviceSession)
        assertEquals(FIXTURE_DEVICE, saved.revealDeviceId())
        assertEquals(FIXTURE_COOKIE, saved.revealDeviceCookie())
        assertEquals(1, f.accepted); assertEquals(0, f.endedUnsaved)
        assertEquals(1, f.transportCloses); assertEquals(1, f.bootstrapCloses)
    }

    @Test fun abemasRefusalShowsItsLineAndSavesNothing() {
        val f = Fixture()
        f.reply = { AbemaDeviceTokenReply(412, null, emptyList()) }
        f.started()
        f.pump()
        assertNull(f.store.read())
        assertEquals(AbemaDeviceSignInView(null, null,
            AbemaOneTimeSignInProgress.Failed(AbemaOneTimeSignInFailure.PasswordUsed)), f.state.device)
        assertEquals(AbemaAccountStatus.NOT_VERIFIED, f.state.status)
        assertEquals(1, f.sends); assertEquals(0, f.accepted); assertEquals(1, f.endedUnsaved)
        // Nothing is sent again by itself; another sign-in may start.
        assertTrue(f.controller.connectOneTime("intended-account", "def456"))
    }

    @Test fun aLostAnswerEndsItAsTemporary() {
        val f = Fixture()
        f.reply = { throw AbemaAccountException(AbemaAccountFailure.TEMPORARY) }
        f.started()
        f.pump()
        assertEquals(1, f.sends)
        assertEquals(AbemaOneTimeSignInProgress.Failed(AbemaOneTimeSignInFailure.Account(CoreFailure.TEMPORARY)),
            f.state.device?.oneTime)
        assertNull(f.store.read())
    }

    @Test fun cancellingBeforeItSendsSendsNothing() {
        val f = Fixture()
        f.started()
        f.controller.cancelAction()
        f.pump()
        assertEquals(0, f.sends); assertNull(f.store.read()); assertNull(f.state.device)
        assertEquals(1, f.endedUnsaved)
        // Only one TV sign-in runs at a time.
        assertTrue(f.controller.connectOneTime("intended-account", "abc123"))
        assertFalse(f.controller.connectDevice())
    }
}
