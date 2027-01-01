package net.fstab.tachiai.feature.connections

import android.view.KeyEvent
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.InputMode
import androidx.compose.ui.input.InputModeManager
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalInputModeManager
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.test.platform.app.InstrumentationRegistry
import net.fstab.tachiai.core.AbemaAccountFailure as CoreFailure
import net.fstab.tachiai.core.AbemaDeviceSignInProgress
import net.fstab.tachiai.core.AbemaOneTimeSignInFailure
import net.fstab.tachiai.core.AbemaOneTimeSignInProgress
import net.fstab.tachiai.feature.presentation.LocalTelevision
import net.fstab.tachiai.feature.presentation.TachiaiPrototypeTheme
import net.fstab.tachiai.provider.abema.account.*
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test

// Synthetic presentation only; no provider binding, storage, login or WebView.
class AbemaAccountConnectionScreenTest {
    @get:Rule val compose = createComposeRule()
    private fun menu() = compose.onNodeWithContentDescription("ABEMA account actions").performClick()
    private fun dismissMenuWithEscape() {
        compose.onNode(isPopup()).assertExists()
        // Android's popup window handles Escape outside the Compose owner.
        // Send through the focused window instead of bypassing it at the node.
        InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(KeyEvent.KEYCODE_ESCAPE)
        compose.waitForIdle()
        compose.onNode(isPopup()).assertDoesNotExist()
    }

    @Test fun compactPrimaryUsesProviderFlowWithoutLocalCredentialFieldsOrPermanentActionBank() {
        var connects = 0
        compose.setContent { TachiaiPrototypeTheme {
            AbemaAccountConnectionScreen(AbemaAccountConnectionState(progress = AbemaAccountProgress.IDLE),
                { connects++ }, {}, {}, onSignInAgain = {})
        } }
        compose.onAllNodes(hasSetTextAction()).assertCountEquals(0)
        compose.onAllNodes(isToggleable()).assertCountEquals(0)
        compose.onNodeWithText("Not connected").assertExists()
        compose.onNodeWithText("Connect by email").performClick()
        compose.runOnIdle { assertEquals(1, connects) }
        for (label in listOf("Sign in again", "Check connection", "Forget account…", "Finish connection", "Cancel"))
            compose.onNodeWithText(label).assertDoesNotExist()
        compose.onNodeWithText("Enter your email address and emailed code", substring = true).assertDoesNotExist()
        compose.onNodeWithContentDescription("Info about ABEMA account").performClick()
        compose.onNodeWithText("Enter your email address and emailed code", substring = true).assertExists()
        compose.onNodeWithText("Close").performClick()
    }

    // TVs sign in by ABEMA's QR code first and its email page second (#1989);
    // nothing offers to open the link on the TV.
    @Test fun televisionOffersQrFirstThenEmailAndShowsTheCodeWithoutAnOpenButton() {
        var devices = 0; var emails = 0; var cancels = 0
        val state = mutableStateOf(AbemaAccountConnectionState(progress = AbemaAccountProgress.IDLE))
        val pending = mutableStateOf(false)
        compose.setContent { TachiaiPrototypeTheme { CompositionLocalProvider(LocalTelevision provides true) {
            AbemaAccountConnectionScreen(state.value, { emails++ }, {}, {}, onSignInAgain = {},
                onCancelConnection = if (pending.value) { { cancels++ } } else null, onConnectDevice = { devices++ })
        } } }
        compose.onNodeWithText("Sign in with QR code").performClick()
        compose.onNodeWithText("Connect by email").performClick()
        compose.runOnIdle { assertEquals(1, devices); assertEquals(1, emails) }
        val uri = "https://abema.tv/device?user_code=ABCD1234"
        compose.runOnIdle {
            pending.value = true
            state.value = AbemaAccountConnectionState(progress = AbemaAccountProgress.WAITING_APPROVAL,
                device = AbemaDeviceSignInView(AbemaDeviceSignInProgress.Waiting, AbemaDeviceActivation(uri, "ABCD1234")))
        }
        compose.onNodeWithContentDescription("ABEMA sign-in QR code").assertExists()
        compose.onNodeWithText("Your activation code: ABCD1234").assertExists()
        compose.onNodeWithText("Waiting for approval in the ABEMA app.").assertExists()
        compose.onNodeWithText("Scan with your phone", substring = true).assertExists()
        compose.onNodeWithText("Open", substring = true).assertDoesNotExist()
        compose.onNodeWithText("Cancel").performClick()
        compose.runOnIdle { assertEquals(1, cancels) }
        // An unaccepted link shows no QR code, only the code.
        compose.runOnIdle { state.value = state.value.copy(device = AbemaDeviceSignInView(AbemaDeviceSignInProgress.Waiting,
            AbemaDeviceActivation("https://example.com/device", "ABCD1234"))) }
        compose.onNodeWithContentDescription("ABEMA sign-in QR code").assertDoesNotExist()
        compose.onNodeWithText("QR code unavailable", substring = true).assertExists()
        compose.onNodeWithText("Your activation code: ABCD1234").assertExists()
        compose.runOnIdle {
            pending.value = false
            state.value = AbemaAccountConnectionState(progress = AbemaAccountProgress.IDLE,
                device = AbemaDeviceSignInView(AbemaDeviceSignInProgress.Failed(CoreFailure.REFUSED), null))
        }
        compose.onNodeWithContentDescription("ABEMA sign-in QR code").assertDoesNotExist()
        compose.onNodeWithText("Your activation code", substring = true).assertDoesNotExist()
        compose.onNodeWithText("ABEMA did not approve a usable sign-in. No account was saved.").assertExists()
        menu()
        compose.onNodeWithText("Sign in again with QR code").assertExists()
        compose.onNodeWithText("Sign in again by email").assertExists()
    }

    // Phones and tablets keep ABEMA's email page only.
    @Test fun phoneOffersOnlyTheEmailPageEvenWithADeviceCallback() {
        compose.setContent { TachiaiPrototypeTheme { CompositionLocalProvider(LocalTelevision provides false) {
            AbemaAccountConnectionScreen(AbemaAccountConnectionState(progress = AbemaAccountProgress.IDLE), {}, {}, {},
                onSignInAgain = {}, onConnectDevice = { fail("No QR sign-in on a phone") },
                onConnectOneTime = { _, _ -> fail("No ID and one-time password sign-in on a phone") })
        } } }
        compose.onNodeWithText("Connect by email").assertExists()
        compose.onNodeWithText("Sign in with QR code").assertDoesNotExist()
        compose.onNodeWithText("Sign in with ID and one-time password").assertDoesNotExist()
        compose.onAllNodes(hasSetTextAction()).assertCountEquals(0)
        menu()
        compose.onNodeWithText("Sign in again with ID and one-time password").assertDoesNotExist()
    }

    // A TV also signs in by the ABEMA ID and a one-time password (#2040):
    // Sign in waits for both fields' shapes, hands them over once and closes
    // the dialog; Cancel drops them; the sign-in's line shows below the status.
    @Test fun televisionOffersTheIdAndOneTimePasswordSignIn() {
        val sent = mutableListOf<Pair<String, String>>()
        val state = mutableStateOf(AbemaAccountConnectionState(progress = AbemaAccountProgress.IDLE))
        compose.setContent { TachiaiPrototypeTheme { CompositionLocalProvider(LocalTelevision provides true) {
            AbemaAccountConnectionScreen(state.value, {}, {}, {}, onSignInAgain = {}, onConnectDevice = {},
                onConnectOneTime = { id, password -> sent += id to password })
        } } }
        compose.onNodeWithText("Sign in with QR code").assertExists()
        compose.onNodeWithText("Connect by email").assertExists()
        compose.onAllNodes(hasSetTextAction()).assertCountEquals(0)
        compose.onNodeWithText("Sign in with ID and one-time password").performClick()
        compose.onNodeWithText("Issue one-time password (ワンタイムパスワード発行)", substring = true).assertExists()
        compose.onNodeWithText("ABEMA ID").assertExists()
        compose.onNodeWithText("One-time password").assertExists()
        compose.onNodeWithText("Sign in").assertIsNotEnabled()
        compose.onNodeWithTag("abema-one-time-id").performTextInput("intended-account")
        compose.onNodeWithTag("abema-one-time-password").performTextInput("abc12")
        compose.onNodeWithText("Sign in").assertIsNotEnabled()
        compose.onNodeWithTag("abema-one-time-password").performTextInput("3")
        compose.onNodeWithText("Sign in").assertIsEnabled().performClick()
        compose.runOnIdle { assertEquals(listOf("intended-account" to "abc123"), sent) }
        compose.onNodeWithTag("abema-one-time-password").assertDoesNotExist()
        // Reopened, the fields start empty; Cancel closes without sending.
        compose.onNodeWithText("Sign in with ID and one-time password").performClick()
        compose.onNodeWithText("intended-account").assertDoesNotExist()
        compose.onNodeWithTag("abema-one-time-id").performTextInput("intended-account")
        compose.onNodeWithText("Cancel").performClick()
        compose.onNodeWithTag("abema-one-time-id").assertDoesNotExist()
        compose.runOnIdle { assertEquals(1, sent.size) }
        compose.runOnIdle {
            state.value = AbemaAccountConnectionState(progress = AbemaAccountProgress.IDLE, device = AbemaDeviceSignInView(null, null,
                AbemaOneTimeSignInProgress.Failed(AbemaOneTimeSignInFailure.PasswordUsed)))
        }
        compose.onNodeWithText("This one-time password was already used. Issue a new one.").assertExists()
        compose.runOnIdle {
            state.value = state.value.copy(device = AbemaDeviceSignInView(null, null,
                AbemaOneTimeSignInProgress.Failed(AbemaOneTimeSignInFailure.WrongCredentials)))
        }
        compose.onNodeWithText("The ID or one-time password is wrong.").assertExists()
        menu()
        compose.onNodeWithText("Sign in again with QR code").assertExists()
        compose.onNodeWithText("Sign in again by email").assertExists()
        compose.onNodeWithText("Sign in again with ID and one-time password").performClick()
        compose.onNodeWithTag("abema-one-time-password").assertExists()
    }

    @Test fun connectedOpenAccountUsesSameCallbackAndEmbeddedSectionHasNoBackRow() {
        var opens = 0
        compose.setContent { TachiaiPrototypeTheme {
            CompositionLocalProvider(LocalDensity provides Density(LocalDensity.current.density, 1f)) {
                Column(Modifier.width(320.dp)) {
                    AbemaAccountConnectionScreen(AbemaAccountConnectionState(AbemaAccountStatus.CONNECTED, AbemaAccountProgress.IDLE),
                        { opens++ }, {}, {})
                }
            }
        } }
        compose.onNodeWithText("Connected").assertExists()
        val button = compose.onNode(hasClickAction() and hasText("Open account"))
        val bounds = button.fetchSemanticsNode().boundsInRoot
        val section = compose.onNodeWithTag("abema-account-section").fetchSemanticsNode().boundsInRoot
        assertEquals(with(compose.density) { 40.dp.toPx() }, bounds.height, 1f)
        button.assertTouchHeightIsEqualTo(48.dp)
        assertTrue("The button clears the following divider", section.bottom - bounds.bottom >= with(compose.density) { 8.dp.toPx() })
        assertEquals(section.right, bounds.right, 1f)
        assertTrue("The action fits its label instead of filling its column", bounds.width < section.width / 2)
        button.performClick()
        compose.onNodeWithText("Connect by email").assertDoesNotExist()
        compose.onNodeWithContentDescription("Back to providers").assertDoesNotExist()
        compose.runOnIdle { assertEquals(1, opens) }
    }

    @Test fun overflowActionsCloseTheMenuAndForgetRequiresExplicitConfirmation() {
        var resets = 0; var checks = 0; var forgets = 0
        compose.setContent { TachiaiPrototypeTheme {
            AbemaAccountConnectionScreen(AbemaAccountConnectionState(progress = AbemaAccountProgress.IDLE),
                {}, { checks++ }, { forgets++ }, onSignInAgain = { resets++ })
        } }
        menu(); compose.onNodeWithText("Sign in again").performClick()
        compose.onNodeWithText("Check connection").assertDoesNotExist()
        menu(); compose.onNodeWithText("Check connection").performClick()
        menu(); compose.onNodeWithText("Forget account…").performClick()
        compose.onNodeWithText("Forget ABEMA account?").assertExists()
        compose.runOnIdle { assertEquals(1, resets); assertEquals(1, checks); assertEquals(0, forgets) }
        compose.onNodeWithText("Cancel").performClick()
        compose.onNodeWithText("Forget ABEMA account?").assertDoesNotExist()
        menu(); compose.onNodeWithText("Forget account…").performClick()
        compose.onNodeWithText("Forget account").performClick()
        compose.runOnIdle { assertEquals(1, forgets) }
    }

    @Test fun keyboardCanActivateAndDismissOverflowWithoutRunningAnAction() {
        var callbacks = 0
        lateinit var inputMode: InputModeManager
        compose.setContent { TachiaiPrototypeTheme {
            inputMode = LocalInputModeManager.current
            AbemaAccountConnectionScreen(AbemaAccountConnectionState(progress = AbemaAccountProgress.IDLE),
                { callbacks++ }, { callbacks++ }, { callbacks++ }, onSignInAgain = { callbacks++ })
        } }
        compose.runOnIdle { assertTrue(inputMode.requestInputMode(InputMode.Keyboard)) }
        val button = compose.onNodeWithContentDescription("ABEMA account actions")
        button.performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.RequestFocus) { it() }
        button.performKeyInput { pressKey(Key.Enter) }
        val item = compose.onNodeWithText("Check connection").assertExists()
        item.performSemanticsAction(androidx.compose.ui.semantics.SemanticsActions.RequestFocus) { it() }
        item.assertIsFocused()
        dismissMenuWithEscape()
        compose.onNodeWithText("Check connection").assertDoesNotExist()
        compose.runOnIdle { assertEquals(0, callbacks) }
    }

    @Test fun readingBusyReadinessAndPendingSaveGuardActionsWithoutAddingRows() {
        var state by mutableStateOf(AbemaAccountConnectionState(progress = AbemaAccountProgress.IDLE))
        var ready by mutableStateOf(true); var enabled by mutableStateOf(true)
        compose.setContent { TachiaiPrototypeTheme {
            AbemaAccountConnectionScreen(state, {}, {}, {}, ready = ready, enabled = enabled, onSignInAgain = {})
        } }
        val initial = compose.onNodeWithTag("abema-account-section").fetchSemanticsNode().boundsInRoot
        compose.runOnIdle { ready = false }
        compose.onNodeWithText("Connect by email").assertIsNotEnabled()
        compose.onNodeWithContentDescription("ABEMA account actions").assertIsNotEnabled()
        compose.onNodeWithText("Unavailable").assertExists()
        compose.runOnIdle { ready = true; state = state.copy(progress = AbemaAccountProgress.READING) }
        compose.onNodeWithText("Reading…").assertExists()
        compose.onNodeWithText("Connect by email").assertIsNotEnabled()
        menu(); compose.onNodeWithText("Check connection").assertIsNotEnabled()
        compose.onNodeWithText("Sign in again").assertIsNotEnabled()
        dismissMenuWithEscape()
        compose.runOnIdle { state = state.copy(progress = AbemaAccountProgress.IDLE, busy = true) }
        compose.onNodeWithText("Working…").assertExists()
        compose.onNodeWithText("Connect by email").assertIsNotEnabled()
        compose.runOnIdle { state = state.copy(busy = false); enabled = false }
        compose.onNodeWithText("Connect by email").assertIsNotEnabled()
        compose.onNodeWithContentDescription("ABEMA account actions").assertIsNotEnabled()
        assertEquals(initial, compose.onNodeWithTag("abema-account-section").fetchSemanticsNode().boundsInRoot)
    }

    @Test fun narrowLargeFontSectionKeepsHeightAndActionPositionAcrossAllStatusesAndProgress() {
        var state by mutableStateOf(AbemaAccountConnectionState(progress = AbemaAccountProgress.IDLE))
        compose.setContent { TachiaiPrototypeTheme {
            val density = LocalDensity.current
            CompositionLocalProvider(LocalDensity provides Density(density.density, 2f)) {
                Column(Modifier.width(320.dp)) { AbemaAccountConnectionScreen(state, {}, {}, {}, onSignInAgain = {}) }
            }
        } }
        val before = compose.onNodeWithTag("abema-account-section").fetchSemanticsNode().boundsInRoot
        val button = compose.onNode(hasClickAction() and hasText("Connect by email")).fetchSemanticsNode().boundsInRoot
        for (status in AbemaAccountStatus.entries) for (progress in listOf(AbemaAccountProgress.IDLE,
            AbemaAccountProgress.READING, AbemaAccountProgress.PREPARING, AbemaAccountProgress.CHECKING,
            AbemaAccountProgress.WAITING_APPROVAL, AbemaAccountProgress.FORGETTING)) {
            compose.runOnIdle { state = state.copy(status = status, progress = progress, busy = progress != AbemaAccountProgress.IDLE) }
            assertEquals(before, compose.onNodeWithTag("abema-account-section").fetchSemanticsNode().boundsInRoot)
            val label = if (status == AbemaAccountStatus.CONNECTED) "Open account" else "Connect by email"
            val bounds = compose.onNode(hasClickAction() and hasText(label)).assertIsDisplayed().fetchSemanticsNode().boundsInRoot
            assertEquals(before.right, bounds.right, 1f)
            assertEquals(button.center.y, bounds.center.y, 1f)
            assertTrue("The label stays inside its stable row", bounds.top >= before.top && bounds.bottom <= before.bottom - with(compose.density) { 8.dp.toPx() })
            compose.onNodeWithContentDescription("Info about ABEMA account").assertIsDisplayed()
        }
    }

    @Test fun flowFinishAndCancelRemainSeparateFromSettingsAndRespectActiveState() {
        var state by mutableStateOf(AbemaAccountConnectionState(progress = AbemaAccountProgress.WAITING_APPROVAL))
        var finishes = 0; var cancels = 0
        compose.setContent { TachiaiPrototypeTheme {
            AbemaAccountConnectionFlow(state, { finishes++ }, { cancels++ })
        } }
        compose.onNodeWithText("Finish connection").assertIsNotEnabled()
        compose.onNodeWithText("Cancel").assertIsEnabled()
        compose.runOnIdle { state = state.copy(canContinue = true) }
        compose.onNodeWithText("Finish connection").performClick()
        compose.runOnIdle { assertEquals(1, finishes); state = state.copy(canContinue = false, busy = true, progress = AbemaAccountProgress.CHECKING) }
        compose.onNodeWithText("Finish connection").assertIsNotEnabled()
        compose.onNodeWithText("Cancel").performClick()
        compose.runOnIdle { assertEquals(1, cancels) }
    }

    @Test fun openingStaysInlineAndOnlySlowConnectionsShowProgressAndCancelWithoutMovingSections() {
        var pending by mutableStateOf(false)
        var state by mutableStateOf(AbemaAccountConnectionState(progress = AbemaAccountProgress.IDLE))
        var cancels = 0; var connects = 0
        compose.setContent { TachiaiPrototypeTheme {
            AbemaAccountConnectionHost(state, pending, true, {}, { pending = false }) {
                AbemaAccountConnectionScreen(state, { connects++ }, {}, {},
                    onCancelConnection = if (pending) {{ cancels++; pending = false }} else null)
            }
        } }
        val before = compose.onNodeWithTag("abema-account-section").fetchSemanticsNode().boundsInRoot
        compose.mainClock.autoAdvance = false
        try {
            // Even the preceding IDLE snapshot must not produce a modal flash.
            compose.runOnIdle { pending = true }
            compose.mainClock.advanceTimeByFrame()
            compose.onNode(isDialog()).assertDoesNotExist()
            compose.onNodeWithText("Connect by email").assertIsNotEnabled()
            compose.runOnIdle { state = state.copy(progress = AbemaAccountProgress.PREPARING, busy = true) }
            compose.mainClock.advanceTimeBy(400)
            compose.onNodeWithTag("abema-connection-progress").assertDoesNotExist()
            compose.onNodeWithText("Cancel").assertDoesNotExist()
            compose.runOnIdle { pending = false }
            compose.mainClock.advanceTimeByFrame()
            compose.runOnIdle { pending = true }
            compose.mainClock.advanceTimeByFrame()
            compose.mainClock.advanceTimeBy(400)
            compose.onNodeWithTag("abema-connection-progress").assertDoesNotExist()
            compose.mainClock.advanceTimeBy(150)
            compose.onNodeWithTag("abema-connection-progress").assertIsDisplayed()
            assertEquals(before, compose.onNodeWithTag("abema-account-section").fetchSemanticsNode().boundsInRoot)
            compose.onNodeWithText("Cancel").assertIsEnabled().performClick()
            compose.mainClock.advanceTimeByFrame()
            compose.onNodeWithTag("abema-connection-progress").assertDoesNotExist()
            compose.onNodeWithText("Cancel").assertDoesNotExist()
            compose.runOnIdle { assertEquals(1, cancels); assertEquals(0, connects) }
        } finally { compose.mainClock.autoAdvance = true }
    }

    @Test fun hostDoesNotShowAModalUntilThereIsAnActionableManualFinish() {
        var state by mutableStateOf(AbemaAccountConnectionState(progress = AbemaAccountProgress.PREPARING, busy = true))
        compose.setContent { TachiaiPrototypeTheme {
            AbemaAccountConnectionHost(state, true, true, {}, {}) { Text("Account settings") }
        } }
        for (progress in listOf(AbemaAccountProgress.PREPARING, AbemaAccountProgress.WAITING_APPROVAL,
            AbemaAccountProgress.CHECKING, AbemaAccountProgress.IDLE)) {
            compose.runOnIdle { state = state.copy(progress = progress) }
            compose.onNode(isDialog()).assertDoesNotExist()
        }
        compose.runOnIdle { state = state.copy(progress = AbemaAccountProgress.WAITING_APPROVAL, busy = false, canContinue = true) }
        compose.onNodeWithText("Finish connection").assertIsEnabled()
    }

    @Test fun systemBackCancelsPendingOpeningWithoutMountedAccountContent() {
        var pending by mutableStateOf(true)
        var cancels = 0
        compose.setContent { TachiaiPrototypeTheme {
            AbemaAccountConnectionHost(
                AbemaAccountConnectionState(progress = AbemaAccountProgress.PREPARING, busy = true),
                pending, true, {}, { cancels++; pending = false }) {
                Text("Account section is off-screen")
            }
        } }
        compose.onNode(isDialog()).assertDoesNotExist()
        InstrumentationRegistry.getInstrumentation().sendKeyDownUpSync(KeyEvent.KEYCODE_BACK)
        compose.runOnIdle { assertEquals(1, cancels); assertFalse(pending) }
    }

    @Test fun mountedFlowSurvivesLazyAccountContentDisposalAndProviderPauseReturn() {
        var includeSection by mutableStateOf(true); var foreground by mutableStateOf(true); var flow by mutableStateOf(true)
        var cancels = 0
        val state = AbemaAccountConnectionState(progress = AbemaAccountProgress.WAITING_APPROVAL, canContinue = true)
        compose.setContent { TachiaiPrototypeTheme {
            AbemaAccountConnectionHost(state, flow, foreground, { flow = false }, { cancels++; flow = false }) {
                LazyColumn(Modifier.height(180.dp), state = rememberLazyListState()) {
                    if (includeSection) item { AbemaAccountConnectionScreen(state, {}, {}, {}) }
                    items(20) { Text("Configured stream $it", Modifier.height(64.dp)) }
                }
            }
        } }
        compose.onNodeWithText("Finish connection").assertIsDisplayed()
        compose.runOnIdle { includeSection = false; foreground = false }
        compose.onNodeWithText("Finish connection").assertDoesNotExist()
        compose.runOnIdle { foreground = true }
        compose.onNodeWithText("Finish connection").assertIsDisplayed().performClick()
        compose.onNodeWithText("Finish connection").assertDoesNotExist()
        compose.runOnIdle { assertEquals(0, cancels); flow = true }
        compose.onNodeWithText("Cancel").performClick()
        compose.runOnIdle { assertEquals(1, cancels) }
    }

    @Test fun standaloneHeadingUsesLeadingBackAndTrailingInfoWithoutTextBackRow() {
        var backs = 0
        compose.setContent { TachiaiPrototypeTheme {
            AbemaAccountConnectionScreen(AbemaAccountConnectionState(progress = AbemaAccountProgress.IDLE),
                {}, {}, {}, onBack = { backs++ })
        } }
        val back = compose.onNodeWithContentDescription("Back to providers").assertIsDisplayed()
        val title = compose.onNodeWithText("ABEMA account").fetchSemanticsNode().boundsInRoot
        val info = compose.onNodeWithContentDescription("Info about ABEMA account").assertIsDisplayed().fetchSemanticsNode().boundsInRoot
        assertTrue(back.fetchSemanticsNode().boundsInRoot.right <= title.left)
        assertTrue(info.left >= title.right)
        compose.onNodeWithText("Back to providers").assertDoesNotExist()
        back.performClick(); compose.runOnIdle { assertEquals(1, backs) }
    }
}
