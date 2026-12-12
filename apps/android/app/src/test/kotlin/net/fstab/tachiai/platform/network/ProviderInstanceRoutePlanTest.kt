package net.fstab.tachiai.platform.network

import net.fstab.tachiai.presentation.*
import net.fstab.tachiai.provider.catalog.*
import org.junit.Assert.*
import org.junit.Test

// A viewer's capture of each distinct instance's pool, resolved to the pool's
// first candidate, as a plan.
internal fun captureProviderInstanceRoutes(selection: ConfiguredPlaybackSelection,
    readInstances: () -> List<ProviderInstance>,
    readProfiles: (Set<String>) -> Map<String, ConnectionProfile>): ProviderInstanceRoutePlan =
    effectiveRoutePlan(selection, captureProviderInstanceRoutePools(selection, readInstances, readProfiles)
        .mapValues { (_, pool) -> pool.mapCatching { it.resolve() } })

class ProviderInstanceRoutePlanTest {
    private val secondId = "12345678-1234-1234-1234-123456789abc"
    private val routeId = "12345678-1234-1234-1234-123456789abd"
    private val duplicateRouteId = "12345678-1234-1234-1234-123456789abe"
    private fun choice(id: String) = SourceRouteChoice(SourceRouteMode.SAVED_CONNECTION, id, "Route")
    private fun profile(text: String) = parseConnectionProfile(text.toByteArray())
    private fun video(instanceId: String, id: String = "12345") = ConfiguredPlaybackFeed(
        ConfiguredFeedChoice(routeId, instanceId),
        CatalogResource(ProviderId("twitch"), "video", id, CatalogIntent.VIDEO),
        PrototypeService.TWITCH, PrototypePlaybackKind.REPLAY,
    )

    // The viewer's revalidation of these plans at Watch is the route engine's
    // PlaybackStarted (R6); ViewerRouteRunTest and conformance/routes/plan.json
    // cover it.
    @Test fun failedAbemaStartupRemainsFailedWhileTheTwitchWinnerKeepsItsExactProof() {
        val defaults = defaultProviderInstances()
        val abema = defaults.first().copy(setup = ProviderSetup(choice(secondId), fallbackRoutes = listOf(SourceRouteChoice.system)))
        val twitch = defaults.single { it.service == PrototypeService.TWITCH }.copy(setup = ProviderSetup(choice(routeId), fallbackRoutes = listOf(choice(duplicateRouteId))))
        val instances = listOf(abema, twitch)
        val first = ConfiguredPlaybackFeed(ConfiguredFeedChoice(routeId, abema.id),
            prototypeCatalogResource(PrototypeSource.ABEMA_LIVE), PrototypeService.ABEMA, PrototypePlaybackKind.LIVE)
        val selection = ConfiguredPlaybackSelection(first, video(twitch.id))
        val profiles = mapOf(routeId to profile("http://primary.example.test:8080"),
            duplicateRouteId to profile("http://winner.example.test:8080"))
        val pool = captureProviderRoutePool(twitch.id, twitch.service, { instances }) { profiles }
        val winner = pool.resolve(pool.candidates.last().proof)
        val failed = ProviderTransportException(ProviderTransportEvidence(ProviderTransportFailure.DNS))
        val captured = effectiveRoutePlan(selection, mapOf(
            abema.id to Result.failure(failed), twitch.id to Result.success(winner)))
        assertTrue(captured.abemaCompatible)
        assertSame(failed, captured.effective.getValue(abema.id).exceptionOrNull())
        assertSame(failed, captured.profiles.getValue(abema.id).exceptionOrNull())
        assertEquals(winner.proof, captured.effective.getValue(twitch.id).getOrThrow().proof)
        assertEquals(choice(duplicateRouteId), captured.effective.getValue(twitch.id).getOrThrow().choice)
        assertSame(profiles.getValue(duplicateRouteId), captured.profiles.getValue(twitch.id).getOrThrow())
        assertEquals(listOf(choice(routeId), choice(duplicateRouteId)), twitch.setup.routes)
    }

    @Test fun poolCapturePreservesMissingPrimaryForOneSharedStartupAndPlansTheActualWinnerWithoutRewritingSettings() {
        val primary = choice(routeId); val alternative = choice(duplicateRouteId)
        val instance = defaultProviderInstances().single { it.service == PrototypeService.TWITCH }.copy(setup = ProviderSetup(primary, fallbackRoutes = listOf(alternative)))
        val feed = video(instance.id)
        val selection = ConfiguredPlaybackSelection(feed, feed)
        val saved = profile("http://second-exit.example.test:8080")
        var registryReads = 0; var profileReads = 0
        val captured = captureProviderInstanceRoutePools(selection, { registryReads++; listOf(instance) }, { ids ->
            profileReads++; assertEquals(setOf(routeId, duplicateRouteId), ids)
            mapOf(duplicateRouteId to saved)
        })
        assertEquals(2, registryReads); assertEquals(2, profileReads)
        assertEquals(setOf(instance.id), captured.keys)
        val pool = captured[instance.id]!!.getOrThrow()
        assertFalse(pool.candidates.first().available); assertTrue(pool.candidates.last().available)
        val startup = ProviderRouteStartup(pool, 1000, { 0 }, { true }, scheduleDeadline = { _, _ -> AutoCloseable {} })
        var requests = 0
        val admitted = startup.runReadOnly { owner, _ ->
            requests++; assertEquals(alternative, owner.choice)
            ProviderStartupAttempt.Admitted("validated startup response")
        } as ProviderStartupResult.Ready
        assertEquals(1, requests)
        val plan = effectiveRoutePlan(selection, mapOf(instance.id to Result.success(admitted.owner)))
        assertSame(saved, plan.profiles[instance.id]!!.getOrThrow())
        assertEquals(pool.candidates.last().proof, plan.effective[instance.id]!!.getOrThrow().proof)
        assertEquals(alternative, plan.effective[instance.id]!!.getOrThrow().choice)
        assertEquals(primary, instance.setup.route)
        assertEquals(listOf(primary, alternative), plan.effective[instance.id]!!.getOrThrow().configuredInstance.setup.routes)
    }

    @Test fun aFallbackWinnerSurvivesUnchangedHandoffButNeitherPoolEditsNorProfileLossCanRebindItToPrimary() {
        val primary = choice(routeId); val alternative = choice(duplicateRouteId)
        val instance = defaultProviderInstances().single { it.service == PrototypeService.TWITCH }.copy(setup = ProviderSetup(primary, fallbackRoutes = listOf(alternative)))
        val feed = video(instance.id); val selection = ConfiguredPlaybackSelection(feed, feed)
        val profiles = mapOf(routeId to profile("http://first-exit.example.test:8080"),
            duplicateRouteId to profile("http://second-exit.example.test:8080"))
        val pool = captureProviderInstanceRoutePools(selection, { listOf(instance) }, { profiles })[instance.id]!!.getOrThrow()
        val scope = ProviderRouteStartup(pool, 1000, { 0 }, { true }, scheduleDeadline = { _, _ -> AutoCloseable {} })
        val winner = (scope.runReadOnly { owner, _ ->
            if (owner.choice == primary) ProviderStartupAttempt.Rejected(ProviderStartupRejection(ProviderStartupFailure.TRANSPORT,
                ProviderTransportEvidence(ProviderTransportFailure.CONNECT)))
            else ProviderStartupAttempt.Admitted("actual second-route response")
        } as ProviderStartupResult.Ready).owner
        val original = effectiveRoutePlan(selection, mapOf(instance.id to Result.success(winner)))
        assertEquals(alternative, original.effective[instance.id]!!.getOrThrow().choice)
        assertSame(profiles[duplicateRouteId], original.profiles[instance.id]!!.getOrThrow())
        // A pool edit or profile loss before Watch fails the feed at
        // PlaybackStarted (ViewerRouteRunTest).
    }

    @Test fun abemaCompatibilityUsesActualChosenExitsForEveryConfiguredAndHistoricalFeedKind() {
        val thirdRouteId = "12345678-1234-1234-1234-123456789abf"
        val fourthRouteId = "12345678-1234-1234-1234-123456789ac0"
        val first = defaultProviderInstances().first().copy(setup = ProviderSetup(choice(routeId),
            fallbackRoutes = listOf(choice(duplicateRouteId))))
        val second = first.copy(id = secondId, setup = ProviderSetup(choice(thirdRouteId),
            fallbackRoutes = listOf(choice(fourthRouteId))))
        fun feeds(instance: ProviderInstance): List<ConfiguredPlaybackFeed> {
            val id = ConfiguredFeedChoice(routeId, instance.id)
            fun configured(kind: String, identity: String, intent: CatalogIntent, playback: PrototypePlaybackKind) =
                ConfiguredPlaybackFeed(id, CatalogResource(ProviderId("abema"), kind, identity, intent), PrototypeService.ABEMA, playback)
            return listOf(
                configured("channel", "abema-news", CatalogIntent.CHANNEL, PrototypePlaybackKind.LIVE),
                configured("episode", "394-72_s10_p8529", CatalogIntent.VIDEO, PrototypePlaybackKind.REPLAY),
                configured("slot", "abema-news/9MnvhBgJPfQmuu", CatalogIntent.BROADCAST, PrototypePlaybackKind.REPLAY),
            )
        }
        val firstPrimary = profile("http://first-primary.example.test:8080")
        val firstWinner = profile("http://winning-exit.example.test:8080")
        for (compatible in listOf(false, true)) {
            val profiles = mapOf(routeId to firstPrimary, duplicateRouteId to firstWinner,
                thirdRouteId to if (compatible) profile("http://different-primary.example.test:8080") else firstPrimary,
                fourthRouteId to if (compatible) firstWinner else profile("http://different-winner.example.test:8080"))
            fun owner(instance: ProviderInstance) = captureProviderRoutePool(instance.id, instance.service,
                { listOf(first, second) }, { ids -> profiles.filterKeys { it in ids } }).let { it.resolve(it.candidates.last().proof) }
            val selected = mapOf(first.id to Result.success(owner(first)), second.id to Result.success(owner(second)))
            for (a in feeds(first)) for (b in feeds(second)) {
                val plan = effectiveRoutePlan(ConfiguredPlaybackSelection(a, b), selected)
                assertEquals("${a.resource.kind}/${b.resource.kind}", compatible, plan.abemaCompatible)
            }
        }
    }

    @Test fun viewerCaptureSharesTheExactPoolCandidateAcrossDuplicateFeeds() {
        val first = defaultProviderInstances().single { it.service == PrototypeService.TWITCH }.copy(setup = ProviderSetup(choice(routeId),
            fallbackRoutes = listOf(SourceRouteChoice.system)))
        val instances = listOf(first)
        val feed = video(first.id)
        val selection = ConfiguredPlaybackSelection(feed, feed)
        var batches = 0
        val saved = profile("http://fixture.example.test:8080")
        val captured = captureProviderInstanceRoutes(selection, { instances }, { ids ->
            batches++; assertEquals(setOf(routeId), ids); mapOf(routeId to saved)
        })
        assertEquals(2, batches)
        assertEquals(setOf(first.id), captured.effective.keys)
        val owner = captured.effective[first.id]!!.getOrThrow()
        assertEquals(choice(routeId), owner.choice)
        assertEquals(first.setup.routes, owner.configuredInstance.setup.routes)
        assertSame(saved, captured.profiles[first.id]!!.getOrThrow())
    }

    @Test fun unavailableCaptureCannotBecomeAnImplicitFallbackDuringReadiness() {
        val first = defaultProviderInstances().single { it.service == PrototypeService.TWITCH }.copy(setup = ProviderSetup(choice(routeId),
            fallbackRoutes = listOf(SourceRouteChoice.system)))
        val feed = video(first.id)
        val selection = ConfiguredPlaybackSelection(feed, feed)
        val captured = captureProviderInstanceRoutes(selection, { listOf(first) }, { emptyMap() })
        assertTrue(captured.effective[first.id]!!.isFailure)
        assertTrue(captured.profiles[first.id]!!.isFailure)
    }

    @Test fun configuredAbemaChannelsShareTheSameProcessWideProxyConstraint() {
        val first = defaultProviderInstances().first().copy(setup = ProviderSetup(choice(routeId)))
        val second = first.copy(id = secondId, setup = ProviderSetup(choice(duplicateRouteId)))
        fun channel(instance: ProviderInstance) = ConfiguredPlaybackFeed(
            ConfiguredFeedChoice(routeId, instance.id),
            CatalogResource(ProviderId("abema"), "channel", "abema-news", CatalogIntent.CHANNEL),
            PrototypeService.ABEMA, PrototypePlaybackKind.LIVE)
        val selection = ConfiguredPlaybackSelection(channel(first), channel(second))
        val a = profile("http://fixture.example.test:8080")
        val b = profile("http://other.example.test:8080")
        assertFalse(captureProviderInstanceRoutes(selection, { listOf(first, second) }, { ids ->
            ids.associateWith { if (it == routeId) a else b }
        }).abemaCompatible)
        assertTrue(captureProviderInstanceRoutes(selection, { listOf(first, second) }, { ids ->
            ids.associateWith { a }
        }).abemaCompatible)
    }
}
