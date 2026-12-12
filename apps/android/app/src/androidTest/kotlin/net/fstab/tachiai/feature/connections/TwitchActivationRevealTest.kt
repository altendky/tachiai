package net.fstab.tachiai.feature.connections

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.InputMode
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.platform.LocalInputModeManager
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createComposeRule
import java.net.URI
import net.fstab.tachiai.feature.presentation.TachiaiPrototypeTheme
import net.fstab.tachiai.feature.presentation.tvFocusGroup
import net.fstab.tachiai.core.TwitchSignInProgress
import net.fstab.tachiai.provider.twitch.*
import net.fstab.tachiai.provider.twitch.catalog.*
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

// Synthetic presentation only: in-memory state, public fixture codes and
// callbacks. No controller, stores, provider requests or browser.
class TwitchActivationRevealTest {
    @get:Rule val compose = createComposeRule()
    private val activation = DeviceActivation("FIXTURE123",
        URI("https://www.twitch.tv/activate?public=true&device-code=FIXTURE123"))
    private val state = mutableStateOf(TwitchCatalogConnectionState(ready = true, hasSavedGrant = true,
        canForget = true, status = "Twitch account connected."))
    private var connections = 0

    private fun connect() {
        connections++
        state.value = state.value.copy(operation = TwitchCatalogConnectionOperation.CONNECT,
            progress = TwitchSignInProgress.Requesting)
    }

    // Provider settings place the account section below the provider's other
    // settings in one lazy item, as its header, with configured streams after it.
    @Composable
    private fun ProviderSettings(onConnect: () -> Unit = ::connect) {
        LazyColumn(Modifier.fillMaxSize().tvFocusGroup().testTag("Provider settings")) {
            item {
                Column {
                    Text("Provider settings fixture")
                    Spacer(Modifier.fillParentMaxHeight(0.9f))
                    TwitchCatalogConnectionScreen(state.value, onConnect, {}, {}, {}, {})
                }
            }
            item { Text("Configured streams fixture") }
        }
    }

    @Composable
    private fun Television(content: @Composable () -> Unit) {
        val input = LocalInputModeManager.current
        SideEffect { input.requestInputMode(InputMode.Keyboard) }
        TachiaiPrototypeTheme(television = true, content = content)
    }

    private fun showActivation() = compose.runOnIdle {
        state.value = state.value.copy(progress = TwitchSignInProgress.Waiting, activation = activation)
    }

    private fun assertFullyInSettingsViewport(node: SemanticsNodeInteraction) {
        node.assertIsDisplayed()
        val bounds = node.fetchSemanticsNode().boundsInRoot
        val viewport = compose.onNodeWithTag("Provider settings").fetchSemanticsNode().boundsInRoot
        assertTrue("$bounds outside $viewport", bounds.top >= viewport.top - 1f && bounds.bottom <= viewport.bottom + 1f)
    }

    private fun assertActivationRevealed() {
        assertFullyInSettingsViewport(compose.onNodeWithContentDescription("Twitch activation QR code"))
        assertFullyInSettingsViewport(compose.onNodeWithText("Your activation code: FIXTURE123"))
    }

    @Test fun phoneConnectShowsActivationWithoutManualScrolling() {
        compose.setContent { TachiaiPrototypeTheme(television = false) { ProviderSettings() } }
        // Reconnect at the bottom edge: an activation added below it starts off screen.
        compose.onNodeWithText("Reconnect Twitch").performScrollTo().performClick()
        compose.runOnIdle { assertEquals(1, connections) }
        showActivation()
        assertActivationRevealed()
        assertFullyInSettingsViewport(compose.onNodeWithText("Open Twitch activation"))
    }

    @Test fun televisionConnectShowsActivationAndMovesRemoteFocusToCancel() {
        compose.setContent { Television { ProviderSettings() } }
        val reconnect = compose.onNodeWithText("Reconnect Twitch")
        reconnect.performSemanticsAction(SemanticsActions.RequestFocus)
        reconnect.assertIsFocused().performKeyInput { pressKey(Key.DirectionCenter) }
        compose.runOnIdle { assertEquals(1, connections) }
        showActivation()
        assertActivationRevealed()
        compose.onNodeWithText("Open Twitch activation").assertDoesNotExist()
        assertFullyInSettingsViewport(compose.onNodeWithText("Cancel").assertIsFocused())
    }

    @Test fun activationWithoutThisScreensConnectKeepsTheUsersScrollPosition() {
        state.value = state.value.copy(operation = TwitchCatalogConnectionOperation.CONNECT,
            progress = TwitchSignInProgress.Waiting, activation = activation)
        compose.setContent { TachiaiPrototypeTheme(television = false) { ProviderSettings() } }
        compose.onNodeWithText("Provider settings fixture").assertIsDisplayed()
        compose.onNodeWithContentDescription("Twitch activation QR code").assertIsNotDisplayed()
    }
}
