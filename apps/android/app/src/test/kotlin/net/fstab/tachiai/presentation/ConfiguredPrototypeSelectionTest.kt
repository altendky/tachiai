package net.fstab.tachiai.presentation

import java.util.UUID
import net.fstab.tachiai.platform.media.*
import net.fstab.tachiai.provider.abema.supportedConfiguredAbemaSlot
import net.fstab.tachiai.provider.abema.validAbemaSlotIdentity
import net.fstab.tachiai.provider.catalog.*
import org.junit.Assert.*
import org.junit.Test

class ConfiguredPrototypeSelectionTest {
    private val instances = defaultProviderInstances()
    private val twitch = instances.single { it.service == PrototypeService.TWITCH }
    private val second = ProviderInstance("12345678-1234-1234-1234-123456789abc", PrototypeService.TWITCH, "Twitch 2")
    // A saved former built-in replay; it now resolves as an ordinary configured video.
    private val source = legacyConfiguredSources(twitch, defaultSourceSetups(), emptyMap()).last()
    private fun resolve(first: ConfiguredSource = source, secondSource: ConfiguredSource = first,
        providers: List<ProviderInstance> = instances) = resolveConfiguredPrototypeSelection(
        ConfiguredFeedAssignments(first.choice, secondSource.choice), listOf(first, secondSource).distinct(), providers)
    private fun failed(reason: ConfiguredPrototypeSelectionFailure, result: ConfiguredPrototypeSelectionResult) =
        assertEquals(ConfiguredPrototypeSelectionResult.Failure(reason), result)

    @Test fun duplicateChoicesAndNewLocalIdForSameResourceKeepExactPlaybackIdentity() {
        val readded = source.copy(id = UUID.randomUUID().toString(), entry = source.entry.copy(title = "My saved channel"))
        val result = resolve(readded) as ConfiguredPrototypeSelectionResult.Ready
        assertEquals(listOf("TWITCH_CONFIGURED_VIDEO", "TWITCH_CONFIGURED_VIDEO"), result.selection.feeds.map { it.diagnosticName })
        assertEquals(listOf(readded.choice, readded.choice), result.selection.feeds.map { it.choice })
        assertEquals(listOf(readded, readded), result.sources)
        assertEquals(readded.choice, result.sources[0].choice)
    }

    @Test fun sameResourceInDifferentInstancesRetainsBothAccountBindings() {
        val other = source.copy(id = UUID.randomUUID().toString(), instanceId = second.id)
        val result = resolve(source, other, instances + second) as ConfiguredPrototypeSelectionResult.Ready
        assertEquals(listOf(twitch.id, second.id), result.selection.feeds.map { it.instanceId })
        assertEquals(listOf(twitch, second), result.selection.feeds.map { it.resolve(instances + second) })
        assertEquals(listOf(source, other), result.sources)
    }

    @Test fun nullUncheckedEmptyAndRemovedItemsNeverAcquireDefaults() {
        val single = resolveConfiguredPrototypeSelection(ConfiguredFeedAssignments(null, source.choice), listOf(source), instances)
            as ConfiguredPrototypeSelectionResult.Ready
        assertNull(single.selection.a)
        assertEquals(source.choice, checkNotNull(single.selection.b).choice)
        failed(ConfiguredPrototypeSelectionFailure.MISSING_CHOICE,
            resolveConfiguredPrototypeSelection(ConfiguredFeedAssignments(null, null), emptyList(), instances))
        failed(ConfiguredPrototypeSelectionFailure.STALE_ITEM,
            resolveConfiguredPrototypeSelection(ConfiguredFeedAssignments(source.choice, source.choice), emptyList(), instances))
        val wrongInstance = ConfiguredFeedChoice(source.id, second.id)
        failed(ConfiguredPrototypeSelectionFailure.STALE_ITEM,
            resolveConfiguredPrototypeSelection(ConfiguredFeedAssignments(wrongInstance, source.choice), listOf(source), instances + second))
    }

    @Test fun absentAmbiguousAndWrongProviderInstancesRejectBeforePlaybackBridge() {
        failed(ConfiguredPrototypeSelectionFailure.STALE_INSTANCE, resolve(providers = emptyList()))
        failed(ConfiguredPrototypeSelectionFailure.STALE_INSTANCE, resolve(providers = instances + twitch))
        val abemaResource = source.copy(entry = source.entry.copy(resource = prototypeCatalogResource(PrototypeSource.ABEMA_LIVE)))
        failed(ConfiguredPrototypeSelectionFailure.PROVIDER_MISMATCH, resolve(abemaResource))
        val ambiguous = listOf(source, source.copy(entry = source.entry.copy(title = "Duplicate ID")))
        failed(ConfiguredPrototypeSelectionFailure.STALE_ITEM,
            resolveConfiguredPrototypeSelection(ConfiguredFeedAssignments(source.choice, source.choice), ambiguous, instances))
    }

    @Test fun routeReviewIsRequiredWithoutRewritingSavedChoices() {
        val pending = twitch.copy(setup = ProviderSetup(null))
        failed(ConfiguredPrototypeSelectionFailure.ROUTE_REQUIRED, resolve(providers = instances.map { if (it.id == twitch.id) pending else it }))
        assertNotNull(twitch.setup.route)
        assertEquals(source, resolve().let { (it as ConfiguredPrototypeSelectionResult.Ready).sources.first() })
    }

    @Test fun knownUnavailableStatesRejectWhileUnknownLiveAndAvailablePreserveExactIdentity() {
        listOf(CatalogAvailability.UPCOMING, CatalogAvailability.OFFLINE, CatalogAvailability.EXPIRED,
            CatalogAvailability.UNAVAILABLE).forEach { availability ->
            failed(ConfiguredPrototypeSelectionFailure.UNAVAILABLE, resolve(source.copy(entry = source.entry.copy(availability = availability))))
        }
        listOf(CatalogAvailability.UNKNOWN, CatalogAvailability.LIVE, CatalogAvailability.AVAILABLE).forEach { availability ->
            val result = resolve(source.copy(entry = source.entry.copy(availability = availability)))
            assertTrue(result is ConfiguredPrototypeSelectionResult.Ready)
        }
    }

    @Test fun collectionsAndUnknownExactResourcesNeverBecomeSamplePlayback() {
        val collection = source.copy(entry = source.entry.copy(resource = source.entry.resource.copy(intent = CatalogIntent.COLLECTION)))
        failed(ConfiguredPrototypeSelectionFailure.COLLECTION, resolve(collection))
        listOf(source.entry.resource.copy(identity = "anotherchannel"), source.entry.resource.copy(kind = "channel"),
            source.entry.resource.copy(intent = CatalogIntent.BROADCAST)).forEach { resource ->
            failed(ConfiguredPrototypeSelectionFailure.UNSUPPORTED, resolve(source.copy(entry = source.entry.copy(resource = resource))))
        }
    }

    @Test fun readySnapshotIsOrderedDetachedAndImmutable() {
        val replay = video("73190284")
        val mutableSources = mutableListOf(source, replay)
        val mutableInstances = instances.toMutableList()
        val result = resolveConfiguredPrototypeSelection(ConfiguredFeedAssignments(replay.choice, source.choice),
            mutableSources, mutableInstances) as ConfiguredPrototypeSelectionResult.Ready
        mutableSources.clear(); mutableInstances.clear()
        assertEquals(listOf(replay, source), result.sources)
        assertEquals(listOf(replay.entry.resource, source.entry.resource), result.selection.feeds.map { it.resource })
        assertThrows(UnsupportedOperationException::class.java) { (result.sources as MutableList<ConfiguredSource>).clear() }
        assertThrows(UnsupportedOperationException::class.java) { (result.selection.feeds as MutableList<ConfiguredPlaybackFeed>).clear() }
    }

    private fun video(identity: String, owner: ProviderInstance = twitch) = ConfiguredSource(
        UUID.randomUUID().toString(), owner.id,
        CatalogEntry(CatalogResource(ProviderId("twitch"), "video", identity, CatalogIntent.VIDEO), "Saved video $identity"))

    @Test fun differentExactVideosAndDuplicatesPreserveResourcesWithoutSampleMarkers() {
        val first = video("73190284")
        val other = video("94238175", second)
        val result = resolve(first, other, instances + second) as ConfiguredPrototypeSelectionResult.Ready
        assertEquals(listOf(first.choice, other.choice), result.selection.feeds.map { it.choice })
        assertEquals(listOf(first.entry.resource, other.entry.resource), result.selection.feeds.map { it.resource })
        assertEquals(listOf(twitch, second), result.selection.feeds.map { it.resolve(instances + second) })
        result.selection.feeds.forEach {
            assertEquals(PrototypePlaybackKind.REPLAY, it.kind)
            assertEquals("TWITCH_CONFIGURED_VIDEO", it.diagnosticName)
        }
        val duplicate = resolve(first) as ConfiguredPrototypeSelectionResult.Ready
        assertEquals(listOf(first.choice, first.choice), duplicate.selection.feeds.map { it.choice })
        assertEquals(listOf(first.entry.resource, first.entry.resource), duplicate.selection.feeds.map { it.resource })
    }

    @Test fun savedAbemaNewsResolvesAsAnOrdinaryConfiguredChannelBesideAnExactVideo() {
        val abema = instances.single { it.service == PrototypeService.ABEMA }
        val sample = legacyConfiguredSources(abema, defaultSourceSetups(), emptyMap()).first()
        assertEquals(prototypeCatalogResource(PrototypeSource.ABEMA_LIVE), sample.entry.resource)
        val exact = video("987654321")
        val result = resolve(sample, exact) as ConfiguredPrototypeSelectionResult.Ready
        assertEquals(sample.entry.resource, checkNotNull(result.selection.a).resource)
        assertEquals(PrototypePlaybackKind.LIVE, checkNotNull(result.selection.a).kind)
        assertEquals("ABEMA_CONFIGURED_CHANNEL", checkNotNull(result.selection.a).diagnosticName)
        assertEquals(exact.entry.resource, checkNotNull(result.selection.b).resource)
        assertEquals(listOf(abema, twitch), result.selection.feeds.map { it.resolve(instances) })
    }

    @Test fun canonicalNativeReplayIntersectionRejectsZeroLeadingZeroAndLongerIds() {
        listOf("1", "9".repeat(20)).forEach { id ->
            val exact = video(id)
            val result = resolve(exact) as ConfiguredPrototypeSelectionResult.Ready
            assertEquals(id, checkNotNull(result.selection.a).resource.identity)
        }
        listOf("0", "01", "0".repeat(20), "1".repeat(21), "savedchannel").forEach { id ->
            failed(ConfiguredPrototypeSelectionFailure.UNSUPPORTED, resolve(video(id)))
        }
        assertThrows(IllegalArgumentException::class.java) { video("１２３") }
    }

    @Test fun videoKindIntentAndOwnerCannotBeRelabeledIntoReplay() {
        val exact = video("123456789")
        listOf(exact.entry.resource.copy(kind = "channel"), exact.entry.resource.copy(kind = "broadcaster"),
            exact.entry.resource.copy(intent = CatalogIntent.CHANNEL),
            exact.entry.resource.copy(intent = CatalogIntent.BROADCAST)).forEach { resource ->
            failed(ConfiguredPrototypeSelectionFailure.UNSUPPORTED, resolve(exact.copy(entry = exact.entry.copy(resource = resource))))
        }
        failed(ConfiguredPrototypeSelectionFailure.COLLECTION,
            resolve(exact.copy(entry = exact.entry.copy(resource = exact.entry.resource.copy(intent = CatalogIntent.COLLECTION)))))
        failed(ConfiguredPrototypeSelectionFailure.PROVIDER_MISMATCH,
            resolve(exact.copy(entry = exact.entry.copy(resource = exact.entry.resource.copy(providerId = ProviderId("abema"))))))
        failed(ConfiguredPrototypeSelectionFailure.STALE_INSTANCE, resolve(exact, providers = instances.filterNot { it.id == twitch.id }))
        failed(ConfiguredPrototypeSelectionFailure.STALE_INSTANCE, resolve(exact, providers = instances + twitch))
        val wrongOwner = ConfiguredFeedChoice(exact.id, second.id)
        failed(ConfiguredPrototypeSelectionFailure.STALE_ITEM,
            resolveConfiguredPrototypeSelection(ConfiguredFeedAssignments(wrongOwner, exact.choice), listOf(exact), instances + second))
    }

    @Test fun descriptorConstructorRejectsFalseServiceKindClaims() {
        val exact = video("8675309")
        fun feed(service: PrototypeService = PrototypeService.TWITCH, kind: PrototypePlaybackKind = PrototypePlaybackKind.REPLAY) =
            ConfiguredPlaybackFeed(exact.choice, exact.entry.resource, service, kind)
        assertThrows(IllegalArgumentException::class.java) { feed(service = PrototypeService.ABEMA) }
        assertThrows(IllegalArgumentException::class.java) { feed(kind = PrototypePlaybackKind.LIVE) }
        val descriptor = feed()
        assertNull(descriptor.resolve(emptyList()))
        assertNull(descriptor.resolve(instances + twitch))
        assertNull(descriptor.resolve(listOf(second)))
        val wrongService = ProviderInstance(second.id, PrototypeService.ABEMA, "Wrong service")
        val otherOwner = descriptor.copy(choice = ConfiguredFeedChoice(exact.id, second.id))
        assertNull(otherOwner.resolve(listOf(wrongService)))
        assertNull(otherOwner.resolve(listOf(second, wrongService)))
        assertFalse(descriptor.diagnosticName.contains(exact.entry.resource.identity))
    }

    @Test fun exactVideoAvailabilityRequiresNoCatalogAccountAndSavedBuiltInReplayIsAnOrdinaryVideo() {
        val exact = video("1029384756")
        listOf(CatalogAvailability.UNKNOWN, CatalogAvailability.LIVE, CatalogAvailability.AVAILABLE).forEach { status ->
            val result = resolve(exact.copy(entry = exact.entry.copy(availability = status))) as ConfiguredPrototypeSelectionResult.Ready
            assertEquals(exact.entry.resource, checkNotNull(result.selection.a).resource)
        }
        listOf(CatalogAvailability.UPCOMING, CatalogAvailability.OFFLINE, CatalogAvailability.EXPIRED,
            CatalogAvailability.UNAVAILABLE).forEach { status ->
            failed(ConfiguredPrototypeSelectionFailure.UNAVAILABLE, resolve(exact.copy(entry = exact.entry.copy(availability = status))))
        }
        val result = resolve(source, exact) as ConfiguredPrototypeSelectionResult.Ready
        assertEquals(prototypeCatalogResource(PrototypeSource.TWITCH_REPLAY), checkNotNull(result.selection.a).resource)
        assertEquals(listOf("TWITCH_CONFIGURED_VIDEO", "TWITCH_CONFIGURED_VIDEO"), result.selection.feeds.map { it.diagnosticName })
    }

    @Test fun recoveryChoicesAndQualityChangesCannotSwitchFrozenExactResources() {
        val exact = video("192837465")
        val other = video("564738291", second)
        val restored = restoreConfiguredFeedAssignments(true, encodeConfiguredFeedChoice(exact.choice), encodeConfiguredFeedChoice(other.choice))
        val input = mutableListOf(exact, other)
        val result = resolveConfiguredPrototypeSelection(restored, input, instances + second) as ConfiguredPrototypeSelectionResult.Ready
        val initialResources = result.selection.feeds.map { it.resource }
        val quality = ViewerQualityState(result.selection.feeds.map { it.choice }, emptyMap())
        val request = NativeQualityRequest(NativeQualityTrack(NativeQualityKind.VIDEO, NativeQualityCodec.AVC, 2_000_000, 1280, 720))
        quality.replaceDefaults(mapOf(exact.choice to NativeQualityPreferences(video = request)))
        quality.setOverride(NativeMixedSide.B, NativeQualityKind.VIDEO, request)
        input[0] = exact.copy(entry = exact.entry.copy(resource = exact.entry.resource.copy(identity = "111111")))
        input.clear()
        assertEquals(listOf(exact.choice, other.choice), result.selection.feeds.map { it.choice })
        assertEquals(listOf(exact.entry.resource, other.entry.resource), initialResources)
        assertEquals(initialResources, result.selection.feeds.map { it.resource })
        assertEquals(request, quality.effective(NativeMixedSide.A).video)
        assertEquals(request, quality.effective(NativeMixedSide.B).video)
        assertEquals(listOf(exact, other), result.sources)
    }

    private fun episode(id: String, owner: ProviderInstance = instances.single { it.service == PrototypeService.ABEMA }) =
        ConfiguredSource(UUID.randomUUID().toString(), owner.id,
            CatalogEntry(CatalogResource(ProviderId("abema"), "episode", id, CatalogIntent.VIDEO), "Saved episode"))

    private fun abemaChannel(id: String, owner: ProviderInstance = instances.single { it.service == PrototypeService.ABEMA }) =
        ConfiguredSource(UUID.randomUUID().toString(), owner.id,
            CatalogEntry(CatalogResource(ProviderId("abema"), "channel", id, CatalogIntent.CHANNEL), "Saved channel"))

    private fun abemaSlot(channel: String, id: String,
        owner: ProviderInstance = instances.single { it.service == PrototypeService.ABEMA }) =
        ConfiguredSource(UUID.randomUUID().toString(), owner.id,
            CatalogEntry(CatalogResource(ProviderId("abema"), "slot", "$channel/$id", CatalogIntent.BROADCAST), "Saved broadcast"))

    @Test fun exactSlotsKeepBothCanonicalResourcesAndRemainDistinctFromEpisodesAndChannels() {
        val first = abemaSlot("fixture-channel-A", "fixture-slot-A")
        val other = abemaSlot("fixture-channel-B", "fixture-slot-B")
        val result = resolve(first, other) as ConfiguredPrototypeSelectionResult.Ready
        assertEquals(listOf(first.entry.resource, other.entry.resource), result.selection.feeds.map { it.resource })
        assertEquals(listOf(first.choice, other.choice), result.selection.feeds.map { it.choice })
        for (feed in result.selection.feeds) {
            assertEquals(PrototypeService.ABEMA, feed.service)
            assertEquals(PrototypePlaybackKind.REPLAY, feed.kind)
            assertEquals("ABEMA_CONFIGURED_SLOT", feed.diagnosticName)
            assertFalse(feed.diagnosticName.contains(feed.resource.identity))
        }
        val episode = episode("fixture-slot-A")
        val channel = abemaChannel("fixture-channel-A")
        val episodePair = resolve(first, episode) as ConfiguredPrototypeSelectionResult.Ready
        val channelPair = resolve(first, channel) as ConfiguredPrototypeSelectionResult.Ready
        assertEquals(first.entry.resource, checkNotNull(episodePair.selection.a).resource)
        assertEquals(episode.entry.resource, checkNotNull(episodePair.selection.b).resource)
        assertEquals("ABEMA_CONFIGURED_EPISODE", checkNotNull(episodePair.selection.b).diagnosticName)
        assertEquals(channel.entry.resource, checkNotNull(channelPair.selection.b).resource)
        assertEquals(PrototypePlaybackKind.LIVE, checkNotNull(channelPair.selection.b).kind)
        assertThrows(IllegalArgumentException::class.java) {
            ConfiguredPlaybackFeed(first.choice, first.entry.resource, PrototypeService.ABEMA, PrototypePlaybackKind.LIVE)
        }
    }

    @Test fun slotRecoveryDuplicateQualityAndDifferentInstanceRoutesPreserveLocalOwnership() {
        val abema = instances.single { it.service == PrototypeService.ABEMA }
        val otherOwner = ProviderInstance(second.id, PrototypeService.ABEMA, "ABEMA 2",
            setup = ProviderSetup(SourceRouteChoice(SourceRouteMode.SAVED_CONNECTION, UUID.randomUUID().toString(), "Fixture route")))
        val first = abemaSlot("fixture-channel", "fixture-slot")
        val other = first.copy(id = UUID.randomUUID().toString(), instanceId = otherOwner.id)
        val providers = instances + otherOwner
        val restored = restoreConfiguredFeedAssignments(true, encodeConfiguredFeedChoice(first.choice), encodeConfiguredFeedChoice(other.choice))
        val result = resolveConfiguredPrototypeSelection(restored, listOf(first, other), providers)
            as ConfiguredPrototypeSelectionResult.Ready
        assertEquals(listOf(first.choice, other.choice), result.selection.feeds.map { it.choice })
        assertEquals(listOf(abema, otherOwner), result.selection.feeds.map { it.resolve(providers) })
        assertEquals(otherOwner.setup.route, checkNotNull(result.selection.b).resolve(providers)?.setup?.route)
        assertEquals(listOf(first, other), result.sources)
        val duplicate = (resolve(first) as ConfiguredPrototypeSelectionResult.Ready).selection
        assertEquals(listOf(first.choice, first.choice), duplicate.feeds.map { it.choice })
        val quality = ViewerQualityState(duplicate.feeds.map { it.choice }, emptyMap())
        val baseline = quality.effective(NativeMixedSide.A)
        val request = NativeQualityRequest(NativeQualityTrack(NativeQualityKind.VIDEO, NativeQualityCodec.AVC, 2_000_000, 1280, 720))
        quality.setOverride(NativeMixedSide.B, NativeQualityKind.VIDEO, request)
        assertEquals(baseline, quality.effective(NativeMixedSide.A))
        assertEquals(request, quality.effective(NativeMixedSide.B).video)
        assertEquals(listOf(first.entry.resource, first.entry.resource), duplicate.feeds.map { it.resource })
        failed(ConfiguredPrototypeSelectionFailure.STALE_ITEM,
            resolveConfiguredPrototypeSelection(restored, listOf(first, other.copy(id = UUID.randomUUID().toString())), providers))
        failed(ConfiguredPrototypeSelectionFailure.STALE_INSTANCE, resolve(first, providers = instances.filterNot { it.id == abema.id }))
        failed(ConfiguredPrototypeSelectionFailure.ROUTE_REQUIRED,
            resolve(first, providers = instances.map { if (it.id == abema.id) it.copy(setup = ProviderSetup(null)) else it }))
    }

    @Test fun slotCanonicalGrammarAndWrongKindIntentProviderNeverAcquireSampleFallback() {
        val exact = abemaSlot("fixture-channel", "fixture-slot")
        val longest = abemaSlot("a".repeat(64), "b".repeat(64))
        assertTrue(supportedConfiguredAbemaSlot(longest.entry.resource))
        assertEquals(longest.entry.resource, checkNotNull((resolve(longest) as ConfiguredPrototypeSelectionResult.Ready).selection.a).resource)
        for (identity in listOf("fixture-slot", "channel/", "/slot", "channel/slot/extra", "channel//slot",
            "channel/../slot", "channel/.slot", "channel/-slot", "channel/_slot", "a".repeat(65) + "/slot",
            "channel/" + "b".repeat(65), "channel/slot?token=value", "channel/%73lot", "channel/ｓlot")) {
            assertFalse(identity, validAbemaSlotIdentity(identity))
        }
        for (identity in listOf("fixture-slot", "channel/slot/extra", "channel//slot", "channel/../slot",
            "channel/.slot", "channel/-slot", "channel/_slot", "a".repeat(65) + "/slot", "channel/" + "b".repeat(65))) {
            failed(ConfiguredPrototypeSelectionFailure.UNSUPPORTED,
                resolve(exact.copy(entry = exact.entry.copy(resource = exact.entry.resource.copy(identity = identity)))))
        }
        for (resource in listOf(exact.entry.resource.copy(kind = "episode"), exact.entry.resource.copy(kind = "channel"),
            exact.entry.resource.copy(kind = "slot_group"), exact.entry.resource.copy(intent = CatalogIntent.VIDEO),
            exact.entry.resource.copy(intent = CatalogIntent.CHANNEL))) {
            assertFalse(supportedConfiguredAbemaSlot(resource))
            failed(ConfiguredPrototypeSelectionFailure.UNSUPPORTED, resolve(exact.copy(entry = exact.entry.copy(resource = resource))))
        }
        val wrongProvider = exact.entry.resource.copy(providerId = ProviderId("twitch"))
        assertFalse(supportedConfiguredAbemaSlot(wrongProvider))
        failed(ConfiguredPrototypeSelectionFailure.PROVIDER_MISMATCH, resolve(exact.copy(entry = exact.entry.copy(resource = wrongProvider))))
    }

    @Test fun slotComparisonFlagAndKnownAvailabilityRefuseWithoutMutatingConfiguredResources() {
        val exact = abemaSlot("fixture-channel", "fixture-slot")
        val assignments = ConfiguredFeedAssignments(exact.choice, exact.choice)
        failed(ConfiguredPrototypeSelectionFailure.UNSUPPORTED,
            resolveConfiguredPrototypeSelection(assignments, listOf(exact), instances, allowConfiguredAbemaSlots = false))
        assertTrue(resolveConfiguredPrototypeSelection(assignments, listOf(exact), instances,
            allowConfiguredAbemaEpisodes = false, allowConfiguredAbemaChannels = false) is ConfiguredPrototypeSelectionResult.Ready)
        for (availability in listOf(CatalogAvailability.UPCOMING, CatalogAvailability.OFFLINE,
            CatalogAvailability.EXPIRED, CatalogAvailability.UNAVAILABLE)) {
            failed(ConfiguredPrototypeSelectionFailure.UNAVAILABLE,
                resolve(exact.copy(entry = exact.entry.copy(availability = availability))))
        }
        for (availability in listOf(CatalogAvailability.UNKNOWN, CatalogAvailability.LIVE, CatalogAvailability.AVAILABLE)) {
            val candidate = exact.copy(entry = exact.entry.copy(availability = availability))
            val result = resolve(candidate) as ConfiguredPrototypeSelectionResult.Ready
            assertEquals(candidate.entry, result.sources.first().entry)
            assertEquals(PrototypePlaybackKind.REPLAY, checkNotNull(result.selection.a).kind)
        }
        failed(ConfiguredPrototypeSelectionFailure.COLLECTION,
            resolve(exact.copy(entry = exact.entry.copy(resource = exact.entry.resource.copy(intent = CatalogIntent.COLLECTION)))))
        val saved = legacyConfiguredSources(instances.single { it.service == PrototypeService.ABEMA }, defaultSourceSetups(), emptyMap())
        for (sample in saved) {
            val result = resolveConfiguredPrototypeSelection(ConfiguredFeedAssignments(sample.choice, sample.choice), listOf(sample),
                instances, allowConfiguredAbemaSlots = false) as ConfiguredPrototypeSelectionResult.Ready
            assertFalse(checkNotNull(result.selection.a).diagnosticName.endsWith("_SLOT"))
            assertEquals(sample.entry.resource, checkNotNull(result.selection.a).resource)
        }
        assertEquals("fixture-channel/fixture-slot", exact.entry.resource.identity)
    }

    @Test fun exactAbemaChannelsPreserveBothResourcesInstanceRecoveryAndIndependentDuplicateQuality() {
        val abema = instances.single { it.service == PrototypeService.ABEMA }
        val otherOwner = ProviderInstance(second.id, PrototypeService.ABEMA, "ABEMA 2")
        val first = abemaChannel("fixture-one"); val other = abemaChannel("fixture-two", otherOwner)
        val result = resolve(first, other, instances + otherOwner) as ConfiguredPrototypeSelectionResult.Ready
        assertEquals(listOf(first.entry.resource, other.entry.resource), result.selection.feeds.map { it.resource })
        assertEquals(listOf(abema, otherOwner), result.selection.feeds.map { it.resolve(instances + otherOwner) })
        result.selection.feeds.forEach {
            assertEquals(PrototypePlaybackKind.LIVE, it.kind)
            assertEquals("ABEMA_CONFIGURED_CHANNEL", it.diagnosticName)
        }
        val choices = restoreConfiguredFeedAssignments(true, encodeConfiguredFeedChoice(first.choice), encodeConfiguredFeedChoice(other.choice))
        assertEquals(result.selection, (resolveConfiguredPrototypeSelection(choices, listOf(first, other), instances + otherOwner)
            as ConfiguredPrototypeSelectionResult.Ready).selection)
        val duplicate = (resolve(first) as ConfiguredPrototypeSelectionResult.Ready).selection
        assertEquals(listOf(first.choice, first.choice), duplicate.feeds.map { it.choice })
        val quality = ViewerQualityState(duplicate.feeds.map { it.choice }, emptyMap())
        val baseline = quality.effective(NativeMixedSide.A)
        val request = NativeQualityRequest(NativeQualityTrack(NativeQualityKind.VIDEO, NativeQualityCodec.AVC, 2_000_000, 1280, 720))
        quality.setOverride(NativeMixedSide.B, NativeQualityKind.VIDEO, request)
        assertEquals(baseline, quality.effective(NativeMixedSide.A)); assertEquals(request, quality.effective(NativeMixedSide.B).video)
        assertEquals(listOf(first.entry.resource, first.entry.resource), duplicate.feeds.map { it.resource })
    }

    @Test fun channelSyntaxUnavailableStateAndComparisonFlagNeverAcquireNewsFallback() {
        val exact = abemaChannel("fixture-one")
        for (entry in listOf(exact.entry.copy(resource = exact.entry.resource.copy(identity = "x".repeat(65))),
            exact.entry.copy(resource = exact.entry.resource.copy(identity = "other/channel")),
            exact.entry.copy(resource = exact.entry.resource.copy(intent = CatalogIntent.BROADCAST)),
            exact.entry.copy(resource = exact.entry.resource.copy(kind = "slot"))))
            failed(ConfiguredPrototypeSelectionFailure.UNSUPPORTED, resolve(exact.copy(entry = entry)))
        for (availability in listOf(CatalogAvailability.UPCOMING, CatalogAvailability.OFFLINE, CatalogAvailability.EXPIRED, CatalogAvailability.UNAVAILABLE))
            failed(ConfiguredPrototypeSelectionFailure.UNAVAILABLE, resolve(exact.copy(entry = exact.entry.copy(availability = availability))))
        failed(ConfiguredPrototypeSelectionFailure.UNSUPPORTED, resolveConfiguredPrototypeSelection(
            ConfiguredFeedAssignments(exact.choice, exact.choice), listOf(exact), instances, allowConfiguredAbemaChannels = false))
        val news = legacyConfiguredSources(instances.single { it.service == PrototypeService.ABEMA }, defaultSourceSetups(), emptyMap())
            .single { it.entry.resource == prototypeCatalogResource(PrototypeSource.ABEMA_LIVE) }
        // Saved News is an ordinary configured channel, so the flag refuses it too.
        failed(ConfiguredPrototypeSelectionFailure.UNSUPPORTED, resolveConfiguredPrototypeSelection(
            ConfiguredFeedAssignments(news.choice, news.choice), listOf(news), instances, allowConfiguredAbemaChannels = false))
    }

    @Test fun exactAbemaEpisodesPreserveTwoIdsDuplicateSlotsAndIndependentInstanceOwnership() {
        val abema = instances.single { it.service == PrototypeService.ABEMA }
        val otherOwner = ProviderInstance(second.id, PrototypeService.ABEMA, "ABEMA 2")
        val first = episode("394-72_s10_p8510")
        val other = episode("fixture-series_p2", otherOwner)
        val result = resolve(first, other, instances + otherOwner) as ConfiguredPrototypeSelectionResult.Ready
        assertEquals(listOf(first.entry.resource, other.entry.resource), result.selection.feeds.map { it.resource })
        assertEquals(listOf(abema, otherOwner), result.selection.feeds.map { it.resolve(instances + otherOwner) })
        result.selection.feeds.forEach {
            assertEquals(PrototypePlaybackKind.REPLAY, it.kind)
            assertEquals("ABEMA_CONFIGURED_EPISODE", it.diagnosticName)
        }
        val duplicate = resolve(first) as ConfiguredPrototypeSelectionResult.Ready
        assertEquals(listOf(first.choice, first.choice), duplicate.selection.feeds.map { it.choice })
        val recovered = restoreConfiguredFeedAssignments(true, encodeConfiguredFeedChoice(first.choice), encodeConfiguredFeedChoice(other.choice))
        val restored = resolveConfiguredPrototypeSelection(recovered, listOf(first, other), instances + otherOwner)
            as ConfiguredPrototypeSelectionResult.Ready
        assertEquals(result.selection, restored.selection)
        val quality = ViewerQualityState(result.selection.feeds.map { it.choice }, emptyMap())
        val firstQuality = quality.effective(NativeMixedSide.A)
        val request = NativeQualityRequest(NativeQualityTrack(NativeQualityKind.VIDEO, NativeQualityCodec.AVC, 2_000_000, 1280, 720))
        quality.setOverride(NativeMixedSide.B, NativeQualityKind.VIDEO, request)
        assertEquals(firstQuality, quality.effective(NativeMixedSide.A))
        assertEquals(request, quality.effective(NativeMixedSide.B).video)
        assertEquals(listOf(first.entry.resource, other.entry.resource), result.selection.feeds.map { it.resource })
    }

    @Test fun comparisonFlagRefusesEveryConfiguredEpisodeIncludingSavedBuiltIns() {
        val exact = episode("394-72_s10_p8510")
        failed(ConfiguredPrototypeSelectionFailure.UNSUPPORTED, resolveConfiguredPrototypeSelection(
            ConfiguredFeedAssignments(exact.choice, exact.choice), listOf(exact), instances, allowConfiguredAbemaEpisodes = false))
        val saved = legacyConfiguredSources(instances.single { it.service == PrototypeService.ABEMA }, defaultSourceSetups(), emptyMap()).last()
        failed(ConfiguredPrototypeSelectionFailure.UNSUPPORTED, resolveConfiguredPrototypeSelection(
            ConfiguredFeedAssignments(saved.choice, saved.choice), listOf(saved), instances, allowConfiguredAbemaEpisodes = false))
        val restored = resolveConfiguredPrototypeSelection(ConfiguredFeedAssignments(saved.choice, saved.choice),
            listOf(saved), instances) as ConfiguredPrototypeSelectionResult.Ready
        assertEquals("ABEMA_CONFIGURED_EPISODE", checkNotNull(restored.selection.a).diagnosticName)
    }

    @Test fun malformedAbemaEpisodeAndWrongResourceNeverReachHistoricalFallback() {
        val exact = episode("394-72_s10_p8510")
        for (resource in listOf(exact.entry.resource.copy(kind = "slot"), exact.entry.resource.copy(kind = "annualseries"),
            exact.entry.resource.copy(intent = CatalogIntent.CHANNEL), exact.entry.resource.copy(identity = "x".repeat(129)),
            exact.entry.resource.copy(identity = "first/../episode"))) {
            failed(ConfiguredPrototypeSelectionFailure.UNSUPPORTED, resolve(exact.copy(entry = exact.entry.copy(resource = resource))))
        }
        for (availability in listOf(CatalogAvailability.UPCOMING, CatalogAvailability.OFFLINE, CatalogAvailability.EXPIRED, CatalogAvailability.UNAVAILABLE))
            failed(ConfiguredPrototypeSelectionFailure.UNAVAILABLE, resolve(exact.copy(entry = exact.entry.copy(availability = availability))))
        failed(ConfiguredPrototypeSelectionFailure.STALE_ITEM,
            resolveConfiguredPrototypeSelection(ConfiguredFeedAssignments(exact.choice, exact.choice), emptyList(), instances))
    }

    @Test fun everySupportedSavedAndConfiguredSourceCanOwnEitherSingleSlotWithoutDuplication() {
        // Saved built-in Twitch live entries are dropped by the store; every other one plays.
        val historical = instances.flatMap { legacyConfiguredSources(it, defaultSourceSetups(), emptyMap()) }
            .filterNot(::legacyTwitchLiveSource)
        val broadcaster = ConfiguredSource(UUID.randomUUID().toString(), twitch.id,
            CatalogEntry(CatalogResource(ProviderId("twitch"), "broadcaster", "789", CatalogIntent.CHANNEL),
                "Offline broadcaster", CatalogAvailability.OFFLINE))
        val candidates = historical + listOf(video("789"), broadcaster, episode("fixture-series_p2"),
            abemaChannel("fixture-channel"), abemaSlot("fixture-channel", "fixture-slot"))
        for (candidate in candidates) for (index in 0..1) {
            val choices = if (index == 0) ConfiguredFeedAssignments(candidate.choice, null)
                else ConfiguredFeedAssignments(null, candidate.choice)
            val result = resolveConfiguredPrototypeSelection(choices, listOf(candidate), instances)
                as ConfiguredPrototypeSelectionResult.Ready
            assertEquals(2, result.selection.slots.size)
            assertEquals(listOf(candidate.choice), result.selection.feeds.map { it.choice })
            assertEquals(candidate.entry.resource, checkNotNull(result.selection.slots[index]).resource)
            assertNull(result.selection.slots[1 - index])
            assertEquals(candidate, result.sourceSlots[index]); assertNull(result.sourceSlots[1 - index])
            assertEquals(listOf(candidate), result.sources)
            assertFalse(result.selection.isPair)
        }
    }

    @Test fun onlySelectedChoicesAreValidatedButAnInvalidSelectedPartnerCannotBeDropped() {
        val invalid = source.copy(id = UUID.randomUUID().toString(), instanceId = second.id,
            entry = source.entry.copy(resource = source.entry.resource.copy(intent = CatalogIntent.COLLECTION)))
        val owner = listOf(twitch)
        for (choices in listOf(ConfiguredFeedAssignments(source.choice, null), ConfiguredFeedAssignments(null, source.choice))) {
            val ready = resolveConfiguredPrototypeSelection(choices, listOf(source, invalid), owner)
                as ConfiguredPrototypeSelectionResult.Ready
            assertEquals(listOf(source), ready.sources)
        }
        for (swapped in listOf(false, true)) {
            fun choices(value: ConfiguredSource) = if (swapped) ConfiguredFeedAssignments(value.choice, source.choice)
                else ConfiguredFeedAssignments(source.choice, value.choice)
            failed(ConfiguredPrototypeSelectionFailure.STALE_ITEM,
                resolveConfiguredPrototypeSelection(choices(invalid), listOf(source), instances + second))
            failed(ConfiguredPrototypeSelectionFailure.STALE_INSTANCE,
                resolveConfiguredPrototypeSelection(choices(invalid), listOf(source, invalid), instances))
            failed(ConfiguredPrototypeSelectionFailure.COLLECTION,
                resolveConfiguredPrototypeSelection(choices(invalid), listOf(source, invalid), instances + second))
            val unsupported = invalid.copy(entry = source.entry.copy(resource = source.entry.resource.copy(identity = "unsupported")))
            failed(ConfiguredPrototypeSelectionFailure.UNSUPPORTED,
                resolveConfiguredPrototypeSelection(choices(unsupported), listOf(source, unsupported), instances + second))
            val missingRoute = second.copy(setup = ProviderSetup(null))
            val validPartner = invalid.copy(entry = source.entry)
            failed(ConfiguredPrototypeSelectionFailure.ROUTE_REQUIRED,
                resolveConfiguredPrototypeSelection(choices(validPartner), listOf(source, validPartner), instances + missingRoute))
        }
    }

    @Test fun unresolvedRestoredChoiceBecomesAnEmptySlotSoWatchIsNotBlocked() {
        val removed = video("55555555")
        val restored = restoreConfiguredFeedAssignments(true, encodeConfiguredFeedChoice(removed.choice), encodeConfiguredFeedChoice(source.choice))
        failed(ConfiguredPrototypeSelectionFailure.STALE_ITEM, resolveConfiguredPrototypeSelection(restored, listOf(source), instances))
        val emptied = restored.resolvedIn(listOf(source))
        assertEquals(ConfiguredFeedAssignments(null, source.choice), emptied)
        val ready = resolveConfiguredPrototypeSelection(emptied, listOf(source), instances) as ConfiguredPrototypeSelectionResult.Ready
        assertEquals(listOf(null, source), ready.sourceSlots)
    }

    @Test fun fixedSlotsSourcesAndCompactAggregatesAreImmutableAndEmptySelectionIsImpossible() {
        val result = resolveConfiguredPrototypeSelection(ConfiguredFeedAssignments(null, source.choice), listOf(source), instances)
            as ConfiguredPrototypeSelectionResult.Ready
        assertThrows(UnsupportedOperationException::class.java) {
            (result.selection.slots as MutableList<ConfiguredPlaybackFeed?>)[0] = result.selection.b
        }
        assertThrows(UnsupportedOperationException::class.java) {
            (result.sourceSlots as MutableList<ConfiguredSource?>).clear()
        }
        assertThrows(UnsupportedOperationException::class.java) {
            (result.selection.feeds as MutableList<ConfiguredPlaybackFeed>).clear()
        }
        assertEquals(listOf(null, source), result.sourceSlots)
        assertThrows(IllegalArgumentException::class.java) { ConfiguredPlaybackSelection(null, null) }
        val pair = resolve() as ConfiguredPrototypeSelectionResult.Ready
        assertTrue(pair.selection.isPair)
        assertEquals(listOf(source, source), pair.sourceSlots)
        assertEquals(pair.selection.slots, pair.selection.feeds)
    }

    @Test fun androidsReasonsAreTheCores() {
        assertEquals(net.fstab.tachiai.core.PickerSelectionFailure.entries.map { it.name },
            ConfiguredPrototypeSelectionFailure.entries.map { it.name })
        assertEquals("Choose at least one configured stream before opening the viewer.",
            net.fstab.tachiai.feature.presentation.configuredSelectionMessage(ConfiguredPrototypeSelectionFailure.MISSING_CHOICE))
    }
}
