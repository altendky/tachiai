package net.fstab.tachiai.feature.connections

import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import net.fstab.tachiai.core.RouteTransferReceivePhase
import net.fstab.tachiai.core.RouteTransferReceiveState
import net.fstab.tachiai.core.routeTransferCodeNormalize
import net.fstab.tachiai.feature.presentation.TachiaiPrototypeTheme
import net.fstab.tachiai.platform.network.ConnectionSummary
import net.fstab.tachiai.platform.network.HttpProxyRouteProtocol
import net.fstab.tachiai.platform.network.RouteTransferReceiveView
import net.fstab.tachiai.platform.network.WireGuardRouteProtocol
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test

// Sending a route to another device's panels (#2041) with the approved
// wording.
class RouteTransferScreenTest {
    @get:Rule val compose = createComposeRule()

    private fun listening(mismatched: Boolean = false, wrong: Int = 0) = RouteTransferReceiveView("AB3X",
        RouteTransferReceiveState(RouteTransferReceivePhase.LISTENING, false, mismatched, wrong))

    @Test fun receiveShowsTheCodeTheInstructionAndWaiting() {
        var cancelled = false
        compose.setContent { TachiaiPrototypeTheme {
            RouteTransferReceiveScreen(listening(), "tachiai-route:1?c=AB3X&a=192.168.1.20:40123", null) { cancelled = true }
        } }
        compose.onNodeWithText("AB3X").assertExists()
        compose.onNodeWithContentDescription("QR code").assertExists()
        compose.onNodeWithText("On the other device, open Routes → Send to another device, then scan this or type " +
            "the code. Both devices must be on the same network.").assertExists()
        compose.onNodeWithText("Waiting for a route…").assertExists()
        compose.onNodeWithText("The code didn't match. Use the new code below.").assertDoesNotExist()
        compose.onNodeWithText("Cancel").performScrollTo().performClick()
        compose.runOnIdle { assertTrue(cancelled) }
    }

    @Test fun aWrongCodeShowsTheNoteAboveTheNewCodeAndTheCapStops() {
        var view by mutableStateOf(listening(mismatched = true, wrong = 1))
        compose.setContent { TachiaiPrototypeTheme { RouteTransferReceiveScreen(view, null, null) {} } }
        compose.onNodeWithText("The code didn't match. Use the new code below.").assertExists()
        compose.onNodeWithText("AB3X").assertExists()
        view = RouteTransferReceiveView(null, RouteTransferReceiveState(RouteTransferReceivePhase.EXHAUSTED, false, false, 5))
        compose.onNodeWithText("Too many wrong codes. Select Receive from another device to try again.").assertExists()
        compose.onNodeWithText("Waiting for a route…").assertDoesNotExist()
        compose.onNodeWithText("AB3X").assertDoesNotExist()
    }

    private val wireGuard = ConnectionSummary("00000000-0000-4000-8000-000000000001", "Tokyo", WireGuardRouteProtocol.kind,
        "203.0.113.7:51820")
    private val proxy = ConnectionSummary("00000000-0000-4000-8000-000000000002", "Office proxy", HttpProxyRouteProtocol.kind,
        "proxy.example.test:3128")

    @Test fun sendChoosesASavedRouteAndWarnsBeforeAWireGuardOne() {
        var step by mutableStateOf(RouteTransferSendStep.CHOOSE)
        var warning by mutableStateOf<ConnectionSummary?>(null)
        var chosen: ConnectionSummary? = null
        var sentAnyway: ConnectionSummary? = null
        compose.setContent { TachiaiPrototypeTheme {
            RouteTransferSendScreen(step, listOf(wireGuard, proxy), false, null, false, warning, hasCamera = false,
                codeValid = { routeTransferCodeNormalize(it) != null }, onFile = {}, onPasted = {},
                onSaved = { chosen = it; if (it === wireGuard) warning = it },
                onSendAnyway = { sentAnyway = it; warning = null }, onDismissWarning = { warning = null },
                onSend = {}, onScan = {}, onCloseScanner = {}, scanner = { Text("scanner") }, onCancel = {})
        } }
        compose.onNodeWithText("Choose a file").assertExists()
        compose.onNodeWithText("Paste / enter manually").assertExists()
        compose.onNodeWithText("Send Office proxy").performScrollTo().performClick()
        compose.runOnIdle { assertEquals(proxy, chosen); assertNull(warning) }
        compose.onNodeWithText("Send Tokyo").performScrollTo().performClick()
        compose.onNodeWithText("This route's key will be on both devices, and using it on both at once disconnects " +
            "them. If you can, send a configuration made for the other device instead.").assertExists()
        compose.onNodeWithText("Send anyway").performClick()
        compose.runOnIdle { assertEquals(wireGuard, sentAnyway) }
    }

    @Test fun theCodeIsTypedInEitherCaseAndScanningNeedsACamera() {
        var typed: String? = null
        var sent by mutableStateOf(false)
        var message by mutableStateOf<String?>(null)
        compose.setContent { TachiaiPrototypeTheme {
            RouteTransferSendScreen(RouteTransferSendStep.CODE, emptyList(), false, message, sent, null, hasCamera = false,
                codeValid = { routeTransferCodeNormalize(it) != null }, onFile = {}, onPasted = {}, onSaved = {},
                onSendAnyway = {}, onDismissWarning = {}, onSend = { typed = it }, onScan = {}, onCloseScanner = {},
                scanner = {}, onCancel = {})
        } }
        compose.onNodeWithText("Type the code shown on the other device.").assertExists()
        compose.onNodeWithText("Scan QR code").assertDoesNotExist()
        compose.onNodeWithText("Send").assertIsNotEnabled()
        compose.onNodeWithText("Code").performTextInput("ab3")
        compose.onNodeWithText("Send").assertIsNotEnabled()
        compose.onNodeWithText("Code").performTextInput("x")
        compose.onNodeWithText("Send").assertIsEnabled().performClick()
        compose.runOnIdle { assertEquals("ab3x", typed) }
        message = "Sent. Preview and save it on the other device."
        sent = true
        compose.onNodeWithText("Sent. Preview and save it on the other device.").assertExists()
        compose.onNodeWithText("Done").assertExists()
    }
}
