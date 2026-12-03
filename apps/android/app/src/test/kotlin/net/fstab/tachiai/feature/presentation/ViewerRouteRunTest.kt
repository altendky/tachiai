package net.fstab.tachiai.feature.presentation

import net.fstab.tachiai.core.CleanupAdmission
import net.fstab.tachiai.core.FeedAutoRecoveryDecision
import net.fstab.tachiai.core.OwnerRead
import net.fstab.tachiai.core.RouteEffect
import net.fstab.tachiai.core.RouteEvent
import net.fstab.tachiai.core.RouteFeedFailureInput
import net.fstab.tachiai.core.RouteFeedSlot
import net.fstab.tachiai.core.RunScope
import net.fstab.tachiai.platform.media.NativeFailureStage
import net.fstab.tachiai.platform.media.NativePlaybackTransportFailure
import net.fstab.tachiai.platform.network.ConnectionProfile
import net.fstab.tachiai.platform.network.ProviderRouteStartup
import net.fstab.tachiai.platform.network.ProviderStartupAttempt
import net.fstab.tachiai.platform.network.ProviderStartupFailure
import net.fstab.tachiai.platform.network.ProviderStartupResult
import net.fstab.tachiai.platform.network.ProviderTransportEvidence
import net.fstab.tachiai.platform.network.ProviderTransportFailure
import net.fstab.tachiai.platform.network.RouteOwnershipEngine
import net.fstab.tachiai.platform.network.captureProviderRoutePool
import net.fstab.tachiai.platform.network.captureRouteSettings
import net.fstab.tachiai.platform.network.parseConnectionProfile
import net.fstab.tachiai.platform.network.toRouteService
import net.fstab.tachiai.presentation.*
import org.junit.Assert.*
import org.junit.Test

// The viewer's run in a process-wide route engine (#991 steps 4-6): startup
// scopes open from the engine's settings, feeds on one saved route move
// together (D3), and a settings change any worker reads reaches the playing
// run (R12) with the approved wording.
class ViewerRouteRunTest {
    private val tokyo1 = "00000000-0000-0000-0000-000000000001"
    private val tokyo2 = "00000000-0000-0000-0000-000000000002"
    private val abemaA = defaultProviderInstances().first { it.service == PrototypeService.ABEMA }
    private val abemaB = abemaA.copy(id = "10000000-0000-0000-0000-00000000000b")
    private val twitch = defaultProviderInstances().first { it.service == PrototypeService.TWITCH }
    private fun saved(id: String, name: String) = SourceRouteChoice(SourceRouteMode.SAVED_CONNECTION, id, name)
    private fun routed(instance: ProviderInstance, vararg routes: SourceRouteChoice) =
        instance.copy(setup = ProviderSetup(routes.first(), fallbackRoutes = routes.drop(1)))
    private fun profile(host: String): ConnectionProfile = parseConnectionProfile("http://user:secret@$host:3128".toByteArray())

    // The stores: instances in registry order and saved route profiles.
    private inner class Stores(var instances: List<ProviderInstance>) {
        var profiles = mapOf(tokyo1 to profile("tokyo1.example.test"), tokyo2 to profile("tokyo2.example.test"))
        fun read(): OwnerRead = OwnerRead.Snapshot(captureRouteSettings({ instances }, { ids -> profiles.filterKeys { it in ids } }))
        fun pool(id: String) = instances.single { it.id == id }.let { instance ->
            captureProviderRoutePool(id, instance.service, { instances }, { ids -> profiles.filterKeys { it in ids } })
        }
    }

    private class Harness(stores: () -> OwnerRead) {
        val engine = RouteOwnershipEngine()
        var now = 1_000L
        val read = stores
        val carried = mutableListOf<RouteEffect>()
        val run = ViewerRouteRun(engine, { now }, { it() }, { true }) { _, effects -> carried += effects }
        fun take(): List<RouteEffect> = carried.toList().also { carried.clear() }
    }

    private fun startup(h: Harness, stores: Stores, id: String): ProviderRouteStartup =
        ProviderRouteStartup(stores.pool(id), h.now + 45_000, { h.now }, { false },
            scheduleDeadline = { _, _ -> AutoCloseable {} }, engine = h.engine, settings = h.read)

    private fun admitted(startup: ProviderRouteStartup) =
        startup.runReadOnly { _, _ -> ProviderStartupAttempt.Admitted("ready") }

    // Starts a run whose slots play these instances, each admitted on its first route.
    private fun play(h: Harness, stores: Stores, vararg slots: ProviderInstance): List<RouteEffect> {
        val scopes = slots.map { it.id }.distinct().associateWith { id -> startup(h, stores, id).also {
            assertTrue(admitted(it) is ProviderStartupResult.Ready)
        } }
        return h.run.start(slots.mapIndexed { index, instance ->
            RouteFeedSlot(h.run.feed(index), instance.id, instance.service.toRouteService())
        }, scopes.map { (id, scope) -> RunScope(id, scope.scopeId) }, h.read)
    }

    private val unavailable = NativePlaybackTransportFailure(NativeFailureStage.MEDIA_REQUEST_OPEN, 0,
        ProviderTransportEvidence(ProviderTransportFailure.CONNECT))

    private fun exhausted(h: Harness, slot: Int) = h.run.send(RouteEvent.FeedFailed(h.run.run, h.run.feed(slot),
        RouteFeedFailureInput(PrototypeFeedFailure(PrototypeFailureReason.NETWORK_FAILED).toCore(),
            routeFeedTransport(unavailable), FeedAutoRecoveryDecision.EXHAUSTED, false, true)))

    private fun ready(h: Harness, vararg slots: Int) = h.run.send(slots.map { RouteEvent.FeedReady(h.run.run, h.run.feed(it)) })

    @Test fun `startup scopes open from the engine's settings and another pool revokes them`() {
        val stores = Stores(listOf(routed(abemaA, saved(tokyo1, "Tokyo 1"), saved(tokyo2, "Tokyo 2")), twitch))
        val h = Harness(stores::read)
        val scope = startup(h, stores, abemaA.id)
        assertTrue(admitted(scope) is ProviderStartupResult.Ready)
        // The scope lives in the shared engine, opened from its settings.
        assertTrue(h.engine.read { state -> state?.scopes?.any { it.scope == scope.scopeId } == true })
        // A pool captured before an edit no longer matches the settings read.
        val stale = stores.pool(abemaA.id)
        stores.instances = listOf(routed(abemaA, saved(tokyo2, "Tokyo 2")), twitch)
        val revoked = ProviderRouteStartup(stale, h.now + 45_000, { h.now }, { false },
            scheduleDeadline = { _, _ -> AutoCloseable {} }, engine = h.engine, settings = h.read)
        val result = admitted(revoked)
        assertEquals(ProviderStartupFailure.REVOKED, (result as ProviderStartupResult.Failed).failure.reason)
        scope.close(); revoked.close()
        assertTrue(h.engine.read { state -> state?.scopes.orEmpty().isEmpty() })
    }

    // PlaybackStarted revalidates each instance's selected route (R6): a
    // fallback winner on an unchanged pool plays; a pool edit or a profile
    // loss after its startup fails that feed and holds nothing for it.
    @Test fun `the plan keeps a fallback winner and fails a feed whose pool changed`() {
        for (change in listOf("none", "reorder", "profile loss", "profile edit")) {
            val stores = Stores(listOf(routed(twitch, saved(tokyo1, "Tokyo 1"), saved(tokyo2, "Tokyo 2"))))
            val h = Harness(stores::read)
            val scope = startup(h, stores, twitch.id)
            val winner = (scope.runReadOnly { owner, _ ->
                if (owner.choice.connectionId == tokyo1) ProviderStartupAttempt.Rejected(net.fstab.tachiai.platform.network.ProviderStartupRejection(
                    ProviderStartupFailure.TRANSPORT, ProviderTransportEvidence(ProviderTransportFailure.CONNECT)))
                else ProviderStartupAttempt.Admitted("second route")
            } as ProviderStartupResult.Ready).owner
            when (change) {
                "reorder" -> stores.instances = listOf(routed(twitch, saved(tokyo2, "Tokyo 2"), saved(tokyo1, "Tokyo 1")))
                "profile loss" -> stores.profiles = stores.profiles - tokyo2
                "profile edit" -> stores.profiles = stores.profiles + (tokyo1 to profile("edited.example.test"))
            }
            val started = h.run.start(listOf(RouteFeedSlot(h.run.feed(0), twitch.id, twitch.service.toRouteService())),
                listOf(RunScope(twitch.id, scope.scopeId)), h.read)
            if (change == "none") {
                assertTrue(change, started.none { it is RouteEffect.FailFeeds })
                assertEquals(winner.proof, h.run.owner(twitch.id)?.proof)
                assertEquals(1, started.filterIsInstance<RouteEffect.StartRoute>().size)
            } else {
                val failed = started.filterIsInstance<RouteEffect.FailFeeds>().single()
                assertEquals(change, listOf(h.run.feed(0)), failed.feeds)
                assertEquals(change, PrototypeFailureReason.ROUTE_FAILED, failed.failure.toPrototype().reason)
                assertNull(change, h.run.owner(twitch.id))
                assertTrue(change, started.none { it is RouteEffect.StartRoute })
            }
            scope.close()
        }
    }

    @Test fun `ABEMA feeds of two instances on one saved route switch together`() {
        val stores = Stores(listOf(routed(abemaA, saved(tokyo1, "Tokyo 1"), saved(tokyo2, "Tokyo 2")),
            routed(abemaB, saved(tokyo1, "Tokyo 1"), saved(tokyo2, "Tokyo 2")), twitch))
        val h = Harness(stores::read)
        val started = play(h, stores, abemaA, abemaB)
        // One shared route for both ABEMA instances (R5).
        assertEquals(1, started.filterIsInstance<RouteEffect.ApplySharedRoute>().size)
        h.run.send(RouteEvent.SharedRouteApplied(h.run.run, null, true))
        ready(h, 0, 1)
        h.take()
        exhausted(h, 1)
        val effects = h.take()
        // D3: the playing sibling on the same route stops for the switch, and
        // both feeds retire together.
        assertEquals(listOf(h.run.feed(0)), effects.filterIsInstance<RouteEffect.FailFeeds>().single().feeds)
        assertEquals(setOf(h.run.feed(0), h.run.feed(1)), effects.filterIsInstance<RouteEffect.RetireFeeds>().single().feeds.toSet())
        assertTrue(h.run.moving(0) && h.run.moving(1))
        assertEquals("Tokyo 1 isn't responding. Trying another configured route…", h.run.answer(0).paneText())
        assertEquals("switching…", h.run.answer(0).statusText())
    }

    @Test fun `feeds on different routes or providers keep playing`() {
        val stores = Stores(listOf(routed(abemaA, saved(tokyo1, "Tokyo 1"), saved(tokyo2, "Tokyo 2")),
            routed(twitch, saved(tokyo1, "Tokyo 1"), saved(tokyo2, "Tokyo 2"))))
        val h = Harness(stores::read)
        play(h, stores, abemaA, twitch)
        h.run.send(RouteEvent.SharedRouteApplied(h.run.run, null, true))
        ready(h, 0, 1)
        h.take()
        exhausted(h, 1)
        val effects = h.take()
        assertTrue(effects.none { it is RouteEffect.FailFeeds })
        assertEquals(listOf(h.run.feed(1)), effects.filterIsInstance<RouteEffect.RetireFeeds>().single().feeds)
        assertFalse(h.run.moving(0))
        assertEquals("Tokyo 1", h.run.answer(0).statusText())
    }

    // Drives a configuration-change switch to its first attempt: retire,
    // close the old route, read the settings, wait for the old scope.
    private fun toFirstAttempt(h: Harness, effects: List<RouteEffect>): RouteEffect.TryRoute {
        val retire = effects.filterIsInstance<RouteEffect.RetireFeeds>().single()
        h.run.send(RouteEvent.FeedsRetired(h.run.run, retire.switch, true))
        h.take().filterIsInstance<RouteEffect.StopRoute>().forEach { h.run.send(RouteEvent.RouteStopped(it.route, true)) }
        val reading = h.take().filterIsInstance<RouteEffect.ReadSettings>().single()
        h.run.sendRead(h.read) { listOf(RouteEvent.SettingsObserved(it)) }
        val cleanup = h.take().filterIsInstance<RouteEffect.AwaitScopeCleanup>().single()
        assertEquals(reading.switch, cleanup.switch)
        h.run.send(RouteEvent.ScopeCleanupReady(cleanup.switch, cleanup.instanceId, CleanupAdmission.READY))
        return h.take().filterIsInstance<RouteEffect.TryRoute>().single()
    }

    @Test fun `an edited route reconnects first and the pane says it changed`() {
        val stores = Stores(listOf(routed(twitch, saved(tokyo1, "Tokyo 1"), saved(tokyo2, "Tokyo 2"))))
        val h = Harness(stores::read)
        play(h, stores, twitch)
        ready(h, 0)
        h.take()
        // Another worker (here, a startup scope's settings read) observes the edit.
        stores.profiles = stores.profiles + (tokyo1 to profile("tokyo1-new.example.test"))
        val other = startup(h, Stores(stores.instances).also { it.profiles = stores.profiles }, twitch.id)
        val effects = h.take()
        assertTrue(effects.any { it is RouteEffect.RetireFeeds })
        val attempt = toFirstAttempt(h, effects)
        assertEquals(FailureRouteName("Tokyo 1"), attempt.candidate.name.title())
        assertEquals("The route Tokyo 1 changed. Reconnecting…", h.run.answer(0).paneText())
        other.close()
    }

    @Test fun `a removed route walks the current list and the pane names the next`() {
        val stores = Stores(listOf(routed(twitch, saved(tokyo1, "Tokyo 1"), saved(tokyo2, "Tokyo 2"))))
        val h = Harness(stores::read)
        play(h, stores, twitch)
        ready(h, 0)
        h.take()
        stores.instances = listOf(routed(twitch, saved(tokyo2, "Tokyo 2")))
        h.run.observeSettings(h.read)
        val attempt = toFirstAttempt(h, h.take())
        assertEquals(FailureRouteName("Tokyo 2"), attempt.candidate.name.title())
        assertEquals("The route Tokyo 1 was removed. Trying Tokyo 2…", h.run.answer(0).paneText())
    }

    @Test fun `an unchanged route keeps playing when another route is added`() {
        val stores = Stores(listOf(routed(twitch, saved(tokyo1, "Tokyo 1"))))
        val h = Harness(stores::read)
        play(h, stores, twitch)
        ready(h, 0)
        h.take()
        val before = checkNotNull(h.run.owner(twitch.id))
        stores.instances = listOf(routed(twitch, saved(tokyo1, "Tokyo 1"), saved(tokyo2, "Tokyo 2")))
        h.run.observeSettings(h.read)
        assertEquals(emptyList<RouteEffect>(), h.take())
        // Re-pinned to the new pool: the same route, a new proof.
        val after = checkNotNull(h.run.owner(twitch.id))
        assertEquals(before.configuration, after.configuration)
        assertNotEquals(before.proof, after.proof)
        assertFalse(h.run.moving(0))
    }

    // The playing feeds' owner-bound checks as the viewer builds them
    // (PrototypeActivity.routeOwnerCheck), one per slot.
    private fun ownerChecks(h: Harness, instance: ProviderInstance, vararg slots: Int) = slots.map { slot ->
        val owner = checkNotNull(h.run.owner(instance.id))
        h.run.ownerCheck(slot, instance.id, owner.choice, owner.configuration, h.read)
    }

    // A fail-closed binding (R4) pinned to the feed's route when it started,
    // as the Twitch playback connection was before it followed the run.
    private fun pinnedBinding(stores: Stores, instance: ProviderInstance): () -> Boolean {
        val admission = net.fstab.tachiai.platform.network.ProviderRouteAdmission(stores.pool(instance.id).resolve().proof)
        return { admission.check { expected -> stores.pool(instance.id).resolve(expected).routes } }
    }

    @Test fun `Twitch playback keeps its connection when an unused route is added`() {
        val stores = Stores(listOf(routed(twitch, saved(tokyo1, "Tokyo 1"))))
        val h = Harness(stores::read)
        play(h, stores, twitch, twitch)
        ready(h, 0, 1)
        h.take()
        val connections = ownerChecks(h, twitch, 0, 1).map { net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogRunOwner(it) }
        val failClosed = pinnedBinding(stores, twitch)
        assertTrue(connections.all { it.follows() == true }); assertTrue(failClosed())
        stores.instances = listOf(routed(twitch, saved(tokyo1, "Tokyo 1"), saved(tokyo2, "Tokyo 2")))
        // The device's failure: a connection that fails closed refuses here.
        assertFalse(failClosed())
        // Following the run, both feeds' connections keep playing (R12).
        repeat(3) { assertTrue(connections.all { it.follows() == true && it.canContinue() }) }
        assertEquals(emptyList<RouteEffect>(), h.take())
        assertFalse(h.run.moving(0) || h.run.moving(1))
        assertNull(h.run.answer(0).paneText()); assertEquals("Tokyo 1", h.run.answer(1).statusText())
    }

    @Test fun `removing Twitch's route in use switches its feeds before their connection refuses`() {
        val stores = Stores(listOf(routed(twitch, saved(tokyo1, "Tokyo 1"), saved(tokyo2, "Tokyo 2"))))
        val h = Harness(stores::read)
        play(h, stores, twitch, twitch)
        ready(h, 0, 1)
        h.take()
        val connections = ownerChecks(h, twitch, 0, 1).map { net.fstab.tachiai.provider.twitch.catalog.TwitchCatalogRunOwner(it) }
        stores.instances = listOf(routed(twitch, saved(tokyo2, "Tokyo 2")))
        // The next media request's check reads the settings first: the run
        // starts the R12 switch, then the old connection refuses for good.
        assertEquals(false, connections[0].follows())
        val effects = h.take()
        val switching = effects.filterIsInstance<RouteEffect.FailFeeds>().single()
        assertEquals(setOf(h.run.feed(0), h.run.feed(1)), switching.feeds.toSet())
        assertEquals(PrototypeFailureReason.ROUTE_SWITCHING, switching.failure.toPrototype().reason)
        assertTrue(h.run.moving(0) && h.run.moving(1))
        assertEquals(false, connections[1].follows())
        assertFalse(connections.any { it.canContinue() })
        val attempt = toFirstAttempt(h, effects)
        assertEquals(FailureRouteName("Tokyo 2"), attempt.candidate.name.title())
        assertEquals("The route Tokyo 1 was removed. Trying Tokyo 2…", h.run.answer(0).paneText())
        assertEquals("The route Tokyo 1 was removed. Trying Tokyo 2…", h.run.answer(1).paneText())
    }

    @Test fun `ABEMA media requests keep following the run when an unused route is added`() {
        val stores = Stores(listOf(routed(abemaA, saved(tokyo1, "Tokyo 1")), twitch))
        val h = Harness(stores::read)
        play(h, stores, abemaA)
        h.run.send(RouteEvent.SharedRouteApplied(h.run.run, null, true))
        ready(h, 0)
        h.take()
        val media = ownerChecks(h, abemaA, 0).single()
        stores.instances = listOf(routed(abemaA, saved(tokyo1, "Tokyo 1"), saved(tokyo2, "Tokyo 2")), twitch)
        repeat(3) { assertEquals(true, media()) }
        assertEquals(emptyList<RouteEffect>(), h.take())
        assertFalse(h.run.moving(0))
    }

    @Test fun `a removed provider or stream stops its feed without an action`() {
        val stores = Stores(listOf(routed(abemaA, saved(tokyo1, "Tokyo 1")), routed(twitch, saved(tokyo2, "Tokyo 2"))))
        val h = Harness(stores::read)
        play(h, stores, abemaA, twitch)
        h.run.send(RouteEvent.SharedRouteApplied(h.run.run, null, true))
        ready(h, 0, 1)
        h.take()
        h.run.send(RouteEvent.StreamRemoved(h.run.run, h.run.feed(0)))
        val stream = h.take().filterIsInstance<RouteEffect.FailFeeds>().single()
        assertEquals(listOf(h.run.feed(0)), stream.feeds)
        assertEquals("This stream was removed.", stream.failure.toPrototype().viewerMessage)
        assertNull(stream.failure.toPrototype().recoveryAction())
        stores.instances = listOf(routed(abemaA, saved(tokyo1, "Tokyo 1")))
        h.run.observeSettings(h.read)
        val provider = h.take().filterIsInstance<RouteEffect.FailFeeds>().single()
        assertEquals(listOf(h.run.feed(1)), provider.feeds)
        assertEquals("This provider was removed.", provider.failure.toPrototype().viewerMessage)
        assertNull(provider.failure.toPrototype().recoveryAction())
    }

    @Test fun `a paused viewer switches only once it resumes`() {
        val stores = Stores(listOf(routed(twitch, saved(tokyo1, "Tokyo 1"), saved(tokyo2, "Tokyo 2"))))
        val h = Harness(stores::read)
        play(h, stores, twitch)
        ready(h, 0)
        h.run.paused(true)
        h.take()
        stores.instances = listOf(routed(twitch, saved(tokyo2, "Tokyo 2")))
        h.run.observeSettings(h.read)
        assertTrue(h.take().none { it is RouteEffect.RetireFeeds })
        h.run.paused(false)
        assertTrue(h.take().any { it is RouteEffect.RetireFeeds })
    }

    @Test fun `a stopped run hands no more effects to the viewer`() {
        val stores = Stores(listOf(routed(twitch, saved(tokyo1, "Tokyo 1"))))
        val h = Harness(stores::read)
        play(h, stores, twitch)
        h.take()
        h.run.stop()
        stores.instances = emptyList()
        h.run.observeSettings(h.read)
        assertEquals(emptyList<RouteEffect>(), h.take())
        assertTrue(h.engine.read { state -> state?.runs.orEmpty().isEmpty() })
    }

    private data class FailureRouteName(val title: String)
    private fun net.fstab.tachiai.core.FailureRoute.title() = FailureRouteName(when (this) {
        net.fstab.tachiai.core.FailureRoute.SystemNetwork -> "System network"
        is net.fstab.tachiai.core.FailureRoute.Imported -> title
    })
}
