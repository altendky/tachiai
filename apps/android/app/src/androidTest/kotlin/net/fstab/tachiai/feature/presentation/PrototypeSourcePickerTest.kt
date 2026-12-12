package net.fstab.tachiai.feature.presentation

import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import net.fstab.tachiai.presentation.ConfiguredFeedAssignments
import net.fstab.tachiai.presentation.ConfiguredSource
import net.fstab.tachiai.presentation.PrototypeService
import net.fstab.tachiai.presentation.PrototypeSource
import net.fstab.tachiai.presentation.ProviderSetup
import net.fstab.tachiai.presentation.SourceRouteChoice
import net.fstab.tachiai.presentation.SourceRouteMode
import net.fstab.tachiai.presentation.SourceSetup
import net.fstab.tachiai.presentation.configuredSourceDisplayTitle
import net.fstab.tachiai.presentation.defaultSourceSetups
import net.fstab.tachiai.presentation.defaultProviderInstances
import net.fstab.tachiai.presentation.legacyConfiguredSources
import net.fstab.tachiai.presentation.legacyTwitchLiveSource
import net.fstab.tachiai.presentation.optionTitle
import net.fstab.tachiai.provider.catalog.CatalogAvailability
import net.fstab.tachiai.provider.catalog.CatalogIntent
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

// Checkbox and phone-sharing fixtures use phone presentation explicitly, even
// when hosted on a TV. The singleton regression below also exercises TV mode.
class PrototypeSourcePickerTest {
    @get:Rule val compose = createComposeRule()
    private val providers = defaultProviderInstances()
    // Former built-ins as a saved list; the store drops built-in Twitch live entries.
    private val configured = providers.flatMap { legacyConfiguredSources(it, defaultSourceSetups(), emptyMap()) }
        .filterNot(::legacyTwitchLiveSource)
    private val listed = PrototypeSource.entries.filter { source -> configured.any { it.entry.resource ==
        net.fstab.tachiai.presentation.prototypeCatalogResource(source) } }
    private fun item(source: PrototypeSource): ConfiguredSource = configured.single { it.entry.resource ==
        net.fstab.tachiai.presentation.prototypeCatalogResource(source) }
    private fun expected(a: PrototypeSource, b: PrototypeSource) = ConfiguredFeedAssignments(item(a).choice, item(b).choice)
    private val pair = expected(PrototypeSource.ABEMA_LIVE, PrototypeSource.TWITCH_REPLAY)

    @Test fun eitherSingleFeedCanWatchOnPhoneAndTelevisionWhileNoSelectionStaysBlocked() {
        val initial = mutableStateOf(ConfiguredFeedAssignments(null, null))
        val generation = mutableStateOf(0L)
        val television = mutableStateOf(false)
        var opened: ConfiguredFeedAssignments? = null
        compose.setContent { TachiaiPrototypeTheme(television = television.value) {
            PrototypeSourcePicker(null, configuredSources = configured, initialAssignments = initial.value,
                assignmentRestoreGeneration = generation.value, onWatch = { opened = it })
        } }
        for (tv in listOf(false, true)) {
            compose.runOnIdle {
                television.value = tv; initial.value = ConfiguredFeedAssignments(null, null)
                generation.value++; opened = null
            }
            compose.onNodeWithText("Watch").assertIsNotEnabled()
            compose.onNodeWithText("Choose at least one configured stream before opening the viewer.").assertExists()
            for (assignments in listOf(ConfiguredFeedAssignments(item(PrototypeSource.ABEMA_LIVE).choice, null),
                ConfiguredFeedAssignments(null, item(PrototypeSource.TWITCH_REPLAY).choice))) {
                compose.runOnIdle { initial.value = assignments; generation.value++; opened = null }
                compose.onNodeWithText("Watch").assertIsEnabled().performClick()
                compose.runOnIdle { assertEquals(assignments, opened) }
            }
        }
    }

    @Test fun aValidFeedDoesNotSilentlyDropAnExplicitlySelectedUnavailableFeed() {
        val unavailable = item(PrototypeSource.ABEMA_LIVE)
        val good = item(PrototypeSource.TWITCH_REPLAY).choice
        val initial = mutableStateOf(ConfiguredFeedAssignments(good, unavailable.choice))
        val generation = mutableStateOf(0L)
        var watched: ConfiguredFeedAssignments? = null
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker(null, configuredSources = configured.map {
                if (it.id == unavailable.id) it.copy(entry = it.entry.copy(availability = CatalogAvailability.UNAVAILABLE)) else it
            }, initialAssignments = initial.value, assignmentRestoreGeneration = generation.value,
                onWatch = { watched = it })
        } }
        for (assignments in listOf(ConfiguredFeedAssignments(good, unavailable.choice),
            ConfiguredFeedAssignments(unavailable.choice, good), ConfiguredFeedAssignments(null, unavailable.choice))) {
            compose.runOnIdle { initial.value = assignments; generation.value++ }
            compose.onNodeWithText("Watch").assertIsNotEnabled()
            compose.onNodeWithText("A selected item is not available now. It stays configured for later.").assertExists()
            compose.runOnIdle { assertNull(watched) }
        }
        compose.runOnIdle { initial.value = ConfiguredFeedAssignments(null, good); generation.value++ }
        compose.onNodeWithText("Watch").assertIsEnabled().performClick()
        compose.runOnIdle { assertEquals(ConfiguredFeedAssignments(null, good), watched) }
    }

    @Test fun developerToolsIsAvailableOnlyThroughOverflowAndDoesNotOpenPlayback() {
        var developerTools = 0
        var watched = false
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker(null, onDeveloperTools = { developerTools++ }, onWatch = { watched = true })
        } }
        compose.onNodeWithText("Developer tools").assertDoesNotExist()
        compose.onNodeWithContentDescription("More options").performClick()
        compose.onNodeWithText("Developer tools").performClick()
        compose.onNodeWithText("Developer tools").assertDoesNotExist()
        compose.runOnIdle { assertEquals(1, developerTools); assertFalse(watched) }
    }

    @Test fun openSourceLicensesIsAlwaysTheLastOverflowItemAndDoesNotOpenPlayback() {
        var licenses = 0
        var watched = false
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker(null, onScreenSharing = { true }, onDeveloperTools = {},
                onOpenSourceLicenses = { licenses++ }, onWatch = { watched = true })
        } }
        compose.onNodeWithContentDescription("More options").performClick()
        val tops = listOf("Screen sharing", "Developer tools", "Open-source licenses")
            .map { compose.onNodeWithText(it).fetchSemanticsNode().boundsInRoot.top }
        assertEquals(tops.sorted(), tops)
        compose.onNodeWithText("Open-source licenses").performClick()
        compose.onNodeWithText("Open-source licenses").assertDoesNotExist()
        compose.runOnIdle { assertEquals(1, licenses); assertFalse(watched) }
    }

    @Test fun overflowIsShownWithoutDeveloperToolsOrScreenSharing() {
        var licenses = 0
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker(null, onOpenSourceLicenses = { licenses++ }, onWatch = {})
        } }
        compose.onNodeWithContentDescription("More options").performClick()
        compose.onNodeWithText("Developer tools").assertDoesNotExist()
        compose.onNodeWithText("Screen sharing").assertDoesNotExist()
        compose.onNodeWithText("Open-source licenses").performClick()
        compose.runOnIdle { assertEquals(1, licenses) }
    }

    @Test fun screenSharingWithoutDeveloperToolsPreservesChoicesAndDoesNotStartPlayback() {
        val launches = mutableListOf<ScreenSharingTarget>()
        var opened: ConfiguredFeedAssignments? = null
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker(null, configuredSources = configured, initialAssignments = pair,
                onScreenSharing = { launches += it; true }, onWatch = { opened = it })
        } }
        assignment(PrototypeSource.ABEMA_REPLAY, "B").performScrollTo().performClick()
        compose.onNodeWithContentDescription("More options").performClick()
        compose.onNodeWithText("Developer tools").assertDoesNotExist()
        compose.onNodeWithText("Screen sharing").performClick()
        compose.onNodeWithText("Open Google Home").performClick()
        compose.onNodeWithText("Open Google Home").assertDoesNotExist()
        compose.runOnIdle { assertNull(opened); assertEquals(listOf(ScreenSharingTarget.GOOGLE_HOME), launches) }
        compose.onNodeWithText("Watch").performClick()
        compose.runOnIdle { assertEquals(expected(PrototypeSource.ABEMA_LIVE, PrototypeSource.ABEMA_REPLAY), opened) }
    }

    @Test fun unavailableHomeKeepsCastSettingsAndHelpAvailableWithoutConnectedClaim() {
        val launches = mutableListOf<ScreenSharingTarget>()
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker(null, onScreenSharing = { launches += it; it == ScreenSharingTarget.CAST_SETTINGS }, onWatch = {})
        } }
        compose.onNodeWithContentDescription("More options").performClick()
        compose.onNodeWithText("Screen sharing").performClick()
        compose.onNodeWithText("Open Google Home").performClick()
        compose.onNodeWithText("Google Home could not open. Try Cast settings, or install/open Google Home yourself.").assertExists()
        compose.onNodeWithText("Connected").assertDoesNotExist()
        compose.onNodeWithContentDescription("Info about Screen sharing").assertExists()
        compose.onNodeWithText("Cast settings").performClick()
        compose.onNodeWithText("Open Google Home").assertDoesNotExist()
        compose.runOnIdle { assertEquals(listOf(ScreenSharingTarget.GOOGLE_HOME, ScreenSharingTarget.CAST_SETTINGS), launches) }
    }

    @Test fun unavailableSettingsAndClosingGuidanceLeaveAssignmentsIntact() {
        var opened: ConfiguredFeedAssignments? = null
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker(null, configuredSources = configured, initialAssignments = pair,
                onScreenSharing = { false }, onWatch = { opened = it })
        } }
        compose.onNodeWithContentDescription("More options").performClick()
        compose.onNodeWithText("Screen sharing").performClick()
        compose.onNodeWithText("Cast settings").performClick()
        compose.onNodeWithText("Cast settings could not open. Try Google Home or your phone's screen-sharing controls.").assertExists()
        compose.onNodeWithText("Close").performClick()
        compose.onNodeWithText("Watch").performClick()
        compose.runOnIdle { assertEquals(pair, opened) }
    }

    @Test fun savedOfflineBroadcasterCanRequestFreshAssessmentWithoutChangingItsIdentity() {
        val twitch = providers.single { it.service == PrototypeService.TWITCH }
        val channel = ConfiguredSource("12345678-1234-1234-1234-123456789abc", twitch.id,
            net.fstab.tachiai.provider.catalog.CatalogEntry(net.fstab.tachiai.provider.catalog.CatalogResource(
                net.fstab.tachiai.presentation.ProviderId("twitch"), "broadcaster", "789", CatalogIntent.CHANNEL),
                "Saved channel", availability = CatalogAvailability.OFFLINE))
        var opened: ConfiguredFeedAssignments? = null
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker(null, providerInstances = listOf(twitch), configuredSources = listOf(channel),
                initialAssignments = ConfiguredFeedAssignments(channel.choice, channel.choice), onWatch = { opened = it })
        } }
        compose.onNodeWithText("Saved channel").assertExists()
        compose.onNodeWithText("Watch").assertIsEnabled().performClick()
        compose.runOnIdle { assertEquals(ConfiguredFeedAssignments(channel.choice, channel.choice), opened) }
    }

    @Test fun configuredExactVideosEnableWatchAndKeepItemAndOwnerForBothSlots() {
        val twitch = providers.single { it.service == PrototypeService.TWITCH }
        val first = ConfiguredSource("12345678-1234-1234-1234-123456789abc", twitch.id,
            net.fstab.tachiai.provider.catalog.CatalogEntry(net.fstab.tachiai.provider.catalog.CatalogResource(
                net.fstab.tachiai.presentation.ProviderId("twitch"), "video", "789", CatalogIntent.VIDEO), "Saved replay"))
        val second = first.copy(id = "12345678-1234-1234-1234-123456789abd", entry = first.entry.copy(
            resource = first.entry.resource.copy(identity = "98765432101234567890"), title = "Other replay"))
        var opened: ConfiguredFeedAssignments? = null
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker(null, providerInstances = listOf(twitch), configuredSources = listOf(first, second),
                initialAssignments = ConfiguredFeedAssignments(first.choice, second.choice), onWatch = { opened = it })
        } }
        compose.onNodeWithText("Watch").assertIsEnabled().performClick()
        compose.runOnIdle { assertEquals(ConfiguredFeedAssignments(first.choice, second.choice), opened) }
        compose.onNodeWithContentDescription("Assign Saved replay to feed B").performScrollTo().performClick()
        compose.onNodeWithText("Watch").assertIsEnabled().performClick()
        compose.runOnIdle { assertEquals(ConfiguredFeedAssignments(first.choice, first.choice), opened) }
    }

    @Test fun configuredVideoBeyondNativeBoundStaysVisibleAndWatchExplainsUnsupported() {
        val twitch = providers.single { it.service == PrototypeService.TWITCH }
        val long = ConfiguredSource("12345678-1234-1234-1234-123456789abc", twitch.id,
            net.fstab.tachiai.provider.catalog.CatalogEntry(net.fstab.tachiai.provider.catalog.CatalogResource(
                net.fstab.tachiai.presentation.ProviderId("twitch"), "video", "1".repeat(21), CatalogIntent.VIDEO), "Long video"))
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker(null, providerInstances = listOf(twitch), configuredSources = listOf(long),
                initialAssignments = ConfiguredFeedAssignments(long.choice, long.choice), onWatch = { error("Unsupported choice opened") })
        } }
        compose.onNodeWithText("Long video").assertExists()
        compose.onNodeWithText("Watch").assertIsNotEnabled()
        compose.onNodeWithText("Playback for a selected item is not supported yet. It stays configured.").assertExists()
    }

    @Test fun cleanupBlockKeepsSetupAndRecoveryAvailable() {
        var routes = false
        var providers = false
        var recovery = false
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker(null, onConnections = { routes = true },
                onProviders = { providers = true }, playbackAvailable = false,
                recoveryMessage = "Playback cleanup could not be confirmed.", onRecovery = { recovery = true }, onWatch = {})
        } }
        compose.onNodeWithText("Watch").assertIsNotEnabled()
        compose.onNodeWithText("Playback cleanup could not be confirmed.").assertExists()
        compose.onNodeWithText("Recovery options").performClick()
        compose.onNodeWithText("Routes").assertIsEnabled().performClick()
        compose.onNodeWithText("Providers").assertIsEnabled().performClick()
        compose.runOnIdle { assertTrue(routes); assertTrue(providers); assertTrue(recovery) }
    }

    @Test fun compactRecoveryKeepsAssignmentsBlockedViewerAndRecoveryReachable() {
        var recovery = false
        var assignments: ConfiguredFeedAssignments? = null
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            Box(Modifier.height(240.dp)) {
                PrototypeSourcePicker(null, configuredSources = configured, playbackAvailable = false,
                    recoveryMessage = "Playback blocked. Recovery category: PLAYBACK_CLEANUP_UNCONFIRMED.",
                    onAssignmentsChanged = { assignments = it }, onRecovery = { recovery = true }, onWatch = {})
            }
        } }
        assignment(PrototypeSource.ABEMA_REPLAY, "A").performScrollTo().performClick()
        compose.runOnIdle { assertEquals(item(PrototypeSource.ABEMA_REPLAY).choice, assignments?.a) }
        compose.onNodeWithText("Watch").performScrollTo().assertIsNotEnabled()
        compose.onNodeWithText("Recovery options").performScrollTo().performClick()
        compose.runOnIdle { assertTrue(recovery) }
    }

    @Test fun duplicateChoiceReachesOpenViewerWithoutFiltering() {
        var opened: ConfiguredFeedAssignments? = null
        compose.setContent { TachiaiPrototypeTheme(television = false) { PrototypeSourcePicker(null, configuredSources = configured,
            initialAssignments = pair) { opened = it } } }
        compose.waitForIdle()
        listed.forEach { compose.onAllNodesWithText(it.optionTitle).assertCountEquals(1) }
        assignment(PrototypeSource.ABEMA_LIVE, "B").performScrollTo().performClick()
        assignment(PrototypeSource.TWITCH_REPLAY, "B").assertIsOff()
        compose.onNodeWithText("Watch").performClick()
        compose.runOnIdle {
            assertEquals(expected(PrototypeSource.ABEMA_LIVE, PrototypeSource.ABEMA_LIVE), opened)
        }
    }

    @Test fun reassignmentAndClearingPreserveTheOtherSlot() {
        var opened: ConfiguredFeedAssignments? = null
        compose.setContent { TachiaiPrototypeTheme(television = false) { PrototypeSourcePicker(null, configuredSources = configured,
            initialAssignments = pair) { opened = it } } }
        compose.waitForIdle()
        assignment(PrototypeSource.ABEMA_REPLAY, "A").performScrollTo().performClick()
        assignment(PrototypeSource.ABEMA_LIVE, "A").assertIsOff()
        assignment(PrototypeSource.TWITCH_REPLAY, "B").assertIsOn()
        assignment(PrototypeSource.ABEMA_REPLAY, "A").performClick()
        compose.onNodeWithText("Watch").assertIsEnabled().performClick()
        compose.runOnIdle { assertEquals(ConfiguredFeedAssignments(null, item(PrototypeSource.TWITCH_REPLAY).choice), opened) }
        assignment(PrototypeSource.TWITCH_REPLAY, "A").performScrollTo().performClick()
        compose.onNodeWithText("Watch").assertIsEnabled().performClick()
        compose.runOnIdle {
            assertEquals(expected(PrototypeSource.TWITCH_REPLAY, PrototypeSource.TWITCH_REPLAY), opened)
        }
    }

    // Saved former built-ins show their display title, as a naturally selected channel does.
    private fun assignment(source: PrototypeSource, slot: String) = assignment(configuredSourceDisplayTitle(item(source)), slot)
    private fun assignment(title: String, slot: String) =
        compose.onNodeWithContentDescription("Assign $title to feed $slot")

    @Test fun providerTreeKeepsOptionsBelowTheirHeadings() {
        compose.setContent { TachiaiPrototypeTheme(television = false) { PrototypeSourcePicker(null, configuredSources = configured) {} } }
        compose.waitForIdle()
        for (service in PrototypeService.entries) {
            val heading = compose.onNodeWithText(service.title).fetchSemanticsNode()
            listed.filter { it.service == service }.forEach { source ->
                assertTrue(heading.positionInRoot.y < compose.onNodeWithText(source.optionTitle).fetchSemanticsNode().positionInRoot.y)
            }
        }
        assertTrue(compose.onNodeWithText(PrototypeSource.ABEMA_REPLAY.optionTitle).fetchSemanticsNode().positionInRoot.y <
            compose.onNodeWithText(PrototypeService.TWITCH.title).fetchSemanticsNode().positionInRoot.y)
    }

    @Test fun providerIndicatorsFollowEachColumnWithoutOfferingAssignmentActions() {
        compose.setContent { TachiaiPrototypeTheme(television = false) { PrototypeSourcePicker(null, configuredSources = configured, initialAssignments = pair) {} } }
        compose.waitForIdle()
        fun indicator(service: PrototypeService, slot: String, selected: Boolean) {
            val description = if (selected) "${service.title}: a stream is selected for feed $slot"
                else "${service.title}: no stream selected for feed $slot"
            val node = compose.onNodeWithContentDescription(description).fetchSemanticsNode()
            assertFalse(node.config.contains(SemanticsActions.OnClick))
        }
        indicator(PrototypeService.ABEMA, "A", true)
        indicator(PrototypeService.TWITCH, "A", false)
        indicator(PrototypeService.ABEMA, "B", false)
        indicator(PrototypeService.TWITCH, "B", true)
        compose.onAllNodesWithText("−").assertCountEquals(0)
        assignment(PrototypeSource.TWITCH_REPLAY, "A").performScrollTo().performClick()
        indicator(PrototypeService.ABEMA, "A", false)
        indicator(PrototypeService.TWITCH, "A", true)
        indicator(PrototypeService.TWITCH, "B", true)
        assignment(PrototypeSource.TWITCH_REPLAY, "B").performScrollTo().performClick()
        indicator(PrototypeService.TWITCH, "B", false)
        indicator(PrototypeService.TWITCH, "A", true)
        compose.onNodeWithText("Watch").assertIsEnabled()
    }

    @Test fun additionalLiveChannelsReachTheirAssignedViewerSlots() {
        val twitch = providers.single { it.service == PrototypeService.TWITCH }
        val first = ConfiguredSource("12345678-1234-1234-1234-123456789abc", twitch.id,
            net.fstab.tachiai.provider.catalog.CatalogEntry(net.fstab.tachiai.provider.catalog.CatalogResource(
                net.fstab.tachiai.presentation.ProviderId("twitch"), "broadcaster", "789", CatalogIntent.CHANNEL), "First channel"))
        val second = first.copy(id = "12345678-1234-1234-1234-123456789abd", entry = first.entry.copy(
            resource = first.entry.resource.copy(identity = "790"), title = "Second channel"))
        var opened: ConfiguredFeedAssignments? = null
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker(null, configuredSources = configured + first + second, initialAssignments = pair) { opened = it }
        } }
        compose.waitForIdle()
        compose.onNodeWithContentDescription("Assign First channel to feed A").performScrollTo().performClick()
        compose.onNodeWithContentDescription("Assign Second channel to feed B").performScrollTo().performClick()
        compose.onNodeWithText("Watch").performClick()
        compose.runOnIdle { assertEquals(ConfiguredFeedAssignments(first.choice, second.choice), opened) }
    }

    @Test fun rapidSlotChangesBeforeRecompositionDoNotOverwriteEachOther() {
        var opened: ConfiguredFeedAssignments? = null
        compose.setContent { TachiaiPrototypeTheme(television = false) { PrototypeSourcePicker(null, configuredSources = configured,
            initialAssignments = pair) { opened = it } } }
        compose.waitForIdle()
        val source = PrototypeSource.ABEMA_REPLAY
        val assignA = assignment(source, "A").fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
        val assignB = assignment(source, "B").fetchSemanticsNode().config[SemanticsActions.OnClick].action!!
        compose.runOnIdle { assignA(); assignB() }
        compose.onNodeWithText("Watch").performClick()
        compose.runOnIdle { assertEquals(expected(source, source), opened) }
    }

    @Test fun routesAndProvidersHaveSeparateEntrypointsWithoutPerStreamSetupButtons() {
        var routes = false
        var providers = false
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker(null, onConnections = { routes = true }, configuredSources = configured,
                onProviders = { providers = true }, onWatch = {})
        } }
        compose.waitForIdle()
        listed.forEach { compose.onAllNodesWithText(it.optionTitle).assertCountEquals(1) }
        compose.onNodeWithText("Stream").assertDoesNotExist()
        compose.onNodeWithText("Routes").performClick()
        compose.onNodeWithText("Providers").performClick()
        compose.onNodeWithText("Source setup").assertDoesNotExist()
        compose.onNodeWithText("Reset stream settings").assertDoesNotExist()
        compose.runOnIdle { assertTrue(routes); assertTrue(providers) }
    }

    @Test fun groupedCustomNamesRemainExactWhileAssignmentsUseCanonicalIdentities() {
        var opened: ConfiguredFeedAssignments? = null
        val source = PrototypeSource.ABEMA_REPLAY
        val customName = "ABEMA · My replay"
        val setups = defaultSourceSetups() + (source to SourceSetup(customName))
        val renamed = providers.flatMap { legacyConfiguredSources(it, setups, emptyMap()) }.filterNot(::legacyTwitchLiveSource)
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker(null, configuredSources = renamed, initialAssignments = pair, onWatch = { opened = it })
        } }
        compose.waitForIdle()
        compose.onNodeWithText(customName).assertExists()
        compose.onNodeWithText("My replay").assertDoesNotExist()
        compose.onNodeWithText(source.optionTitle).assertDoesNotExist()
        val heading = compose.onNodeWithText(PrototypeService.ABEMA.title).fetchSemanticsNode()
        assertTrue(heading.positionInRoot.y < compose.onNodeWithText(customName).fetchSemanticsNode().positionInRoot.y)
        compose.onNodeWithContentDescription("Assign $customName to feed A").performScrollTo().performClick()
        compose.onNodeWithText("Watch").performClick()
        compose.runOnIdle { assertEquals(expected(source, PrototypeSource.TWITCH_REPLAY), opened) }
    }

    @Test fun unreadSetupKeepsRoutesAvailableButDisablesProvidersAndPlayback() {
        var routes = false
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker("Setup could not be read.",
                onConnections = { routes = true }, setupReady = false, onProviders = {}, onWatch = {})
        } }
        compose.waitForIdle()
        compose.onNodeWithText("Routes").assertIsEnabled().performClick()
        compose.onNodeWithText("Providers").assertIsNotEnabled()
        compose.onNodeWithText("Watch").assertIsNotEnabled()
        compose.onNodeWithText("Setup could not be read.").assertExists()
        compose.onNodeWithText("Provider setup must be read successfully before playback.").assertExists()
        compose.onAllNodesWithText("System network").assertCountEquals(0)
        compose.onNodeWithText("Reset stream settings").assertDoesNotExist()
        compose.runOnIdle { assertTrue(routes) }
    }

    @Test fun providerSummariesDistinguishSavedRoutesFromRequiredReview() {
        val saved = SourceRouteChoice(SourceRouteMode.SAVED_CONNECTION,
            "00000000-0000-0000-0000-000000000001", "Japan route")
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker(null,
                providerInstances = defaultProviderInstances(providers.associate { it.service to it.setup } +
                    mapOf(PrototypeService.ABEMA to ProviderSetup(saved), PrototypeService.TWITCH to ProviderSetup(null))),
                configuredSources = configured, initialAssignments = pair, onProviders = {}, onWatch = {})
        } }
        compose.waitForIdle()
        compose.onNodeWithText("Japan route").assertExists()
        compose.onNodeWithText("Route choice required").assertExists()
        // Configured selection validates route review before offering playback.
        compose.onNodeWithText("Watch").assertIsNotEnabled()
    }

    @Test fun obsoleteSettingsOfferOnlyAnExplicitResetWithoutOpeningPlayback() {
        var resets = 0
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker("Stream settings are obsolete.", setupReady = false,
                onProviders = {}, obsoleteSetup = true, onResetStreamSettings = { resets++ }, onWatch = {})
        } }
        compose.waitForIdle()
        compose.onNodeWithText("Providers").assertIsNotEnabled()
        compose.onNodeWithText("Watch").assertIsNotEnabled()
        compose.runOnIdle { assertEquals(0, resets) }
        compose.onNodeWithText("Reset stream settings").assertIsEnabled().performClick()
        compose.runOnIdle { assertEquals(1, resets) }
    }

    @Test fun explicitEmptyConfiguredListDoesNotResurrectPrototypeChoices() {
        var providersOpened = false
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker(null, configuredSources = emptyList(),
                onProviders = { providersOpened = true }, onWatch = {})
        } }
        PrototypeSource.entries.forEach { compose.onAllNodesWithText(it.optionTitle).assertCountEquals(0) }
        compose.onNodeWithText("Watch").assertIsNotEnabled()
        compose.onNodeWithText("Providers").assertIsEnabled().performClick()
        compose.runOnIdle { assertTrue(providersOpened) }
    }

    @Test fun removedSavedItemKeepsTheOtherFeedAndRequiresExplicitReassignment() {
        val removed = item(PrototypeSource.ABEMA_LIVE)
        var opened: ConfiguredFeedAssignments? = null
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker(null, configuredSources = configured.filterNot { it.id == removed.id },
                initialAssignments = pair,
                onWatch = { opened = it })
        } }
        compose.onNodeWithText(PrototypeSource.ABEMA_LIVE.optionTitle).assertDoesNotExist()
        assignment(PrototypeSource.TWITCH_REPLAY, "B").assertIsOn()
        assignment(PrototypeSource.ABEMA_REPLAY, "A").assertIsOff()
        compose.onNodeWithText("Watch").assertIsNotEnabled()
        assignment(PrototypeSource.ABEMA_REPLAY, "A").performScrollTo().performClick()
        compose.onNodeWithText("Watch").assertIsEnabled().performClick()
        compose.runOnIdle { assertEquals(expected(PrototypeSource.ABEMA_REPLAY, PrototypeSource.TWITCH_REPLAY), opened) }
    }

    @Test fun configuredCollectionIsVisibleAndSelectedWithoutBecomingPlayableChild() {
        val original = item(PrototypeSource.ABEMA_REPLAY)
        val collection = original.copy(entry = original.entry.copy(title = "Saved sumo series",
            resource = original.entry.resource.copy(kind = "series", identity = "394-72", intent = CatalogIntent.COLLECTION)))
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker(null, configuredSources = configured.map { if (it.id == original.id) collection else it },
                initialAssignments = ConfiguredFeedAssignments(collection.choice, item(PrototypeSource.TWITCH_REPLAY).choice), onWatch = {})
        } }
        compose.onNodeWithText("Saved sumo series").assertExists()
        compose.onNodeWithContentDescription("Assign Saved sumo series to feed A").assertIsOn()
        assignment(PrototypeSource.TWITCH_REPLAY, "B").assertIsOn()
        compose.onNodeWithText("Watch").assertIsNotEnabled()
    }

    @Test fun availabilityUpdatesRetainSelectionAndBlockOnlyKnownUnavailableStates() {
        val original = item(PrototypeSource.ABEMA_LIVE)
        val availability = mutableStateOf(CatalogAvailability.UNKNOWN)
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker(null, configuredSources = configured.map {
                if (it.id == original.id) it.copy(entry = it.entry.copy(availability = availability.value)) else it
            }, initialAssignments = pair, onWatch = {})
        } }
        compose.onNodeWithText("Watch").assertIsEnabled()
        for (state in listOf(CatalogAvailability.UPCOMING, CatalogAvailability.OFFLINE,
                CatalogAvailability.EXPIRED, CatalogAvailability.UNAVAILABLE)) {
            compose.runOnIdle { availability.value = state }
            assignment(PrototypeSource.ABEMA_LIVE, "A").assertIsOn()
            assignment(PrototypeSource.TWITCH_REPLAY, "B").assertIsOn()
            compose.onNodeWithText("Watch").assertIsNotEnabled()
        }
        for (state in listOf(CatalogAvailability.LIVE, CatalogAvailability.AVAILABLE, CatalogAvailability.UNKNOWN)) {
            compose.runOnIdle { availability.value = state }
            compose.onNodeWithText("Watch").assertIsEnabled()
            assignment(PrototypeSource.ABEMA_LIVE, "A").assertIsOn()
        }
    }

    @Test fun unsupportedConfiguredResourceCannotOpenTheSampleViewer() {
        val original = item(PrototypeSource.ABEMA_LIVE)
        val unsupported = original.copy(entry = original.entry.copy(title = "Another saved channel",
            resource = original.entry.resource.copy(kind = "unsupported", identity = "another-channel")))
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker(null, configuredSources = configured.map { if (it.id == original.id) unsupported else it },
                initialAssignments = pair, onWatch = {})
        } }
        compose.onNodeWithText("Another saved channel").assertExists()
        compose.onNodeWithContentDescription("Assign Another saved channel to feed A").assertIsOn()
        compose.onNodeWithText("Watch").assertIsNotEnabled()
    }

    @Test fun unsupportedResourceWithLegacyLookingTitleKeepsItsExactTitle() {
        val original = item(PrototypeSource.ABEMA_LIVE)
        val unsupported = original.copy(entry = original.entry.copy(resource = original.entry.resource.copy(kind = "unsupported", identity = "another-channel")))
        compose.setContent { TachiaiPrototypeTheme(television = false) {
            PrototypeSourcePicker(null, configuredSources = configured.map { if (it.id == original.id) unsupported else it },
                initialAssignments = pair, onWatch = {})
        } }
        compose.onNodeWithText(original.entry.title).assertExists()
        compose.onNodeWithText(PrototypeSource.ABEMA_LIVE.optionTitle).assertDoesNotExist()
        assignment(unsupported.entry.title, "A").assertIsOn()
        compose.onNodeWithText("Watch").assertIsNotEnabled()
    }
}
