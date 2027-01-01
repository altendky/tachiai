package net.fstab.tachiai.feature.connections

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.google.zxing.common.BitMatrix
import net.fstab.tachiai.core.RouteSettingsLine
import net.fstab.tachiai.core.RouteTransferReceivePhase
import net.fstab.tachiai.core.SettingsLine
import net.fstab.tachiai.feature.presentation.tvFocusGroup
import net.fstab.tachiai.platform.network.CONNECTION_IMPORT_LIMIT
import net.fstab.tachiai.platform.network.ConnectionSummary
import net.fstab.tachiai.platform.network.RouteTransferReceiveView
import net.fstab.tachiai.platform.network.routeProtocols
import net.fstab.tachiai.feature.presentation.RemoteButton as Button
import net.fstab.tachiai.feature.presentation.RemoteTextButton as TextButton

// The QR code's modules: never saved, logged or sent anywhere.
private class RouteTransferQrCode(modules: BitMatrix) : DeviceActivationQrCode(modules) {
    override fun toString() = "RouteTransferQrCode(redacted)"
}

// Receive from another device (#2041): the QR code, the code, the
// instruction and Waiting for a route…, or why it stopped.
@Composable
internal fun RouteTransferReceiveScreen(view: RouteTransferReceiveView?, qrText: String?, message: String?, onCancel: () -> Unit) {
    val title = RouteSettingsLine.ReceiveFromAnotherDevice.render()
    val listening = view?.state?.phase == RouteTransferReceivePhase.LISTENING
    Column(Modifier.fillMaxSize().safeDrawingPadding().tvFocusGroup(true, view?.state?.phase)
        .verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        SettingsPageHeader(title, onCancel)
        message?.let { Text(it) }
        if (view?.state?.phase == RouteTransferReceivePhase.EXHAUSTED) Text(RouteSettingsLine.TooManyWrongCodes.render())
        val code = view?.code
        if (listening && code != null) {
            qrText?.let { text ->
                DeviceActivationQr(text, RouteSettingsLine.TransferQrCode.render(), unavailable = null, maxSize = 280.dp) {
                    RouteTransferQrCode(deviceActivationQrModules(it))
                }
            }
            if (view.state.codeMismatched) Text(RouteSettingsLine.ReceiveCodeMismatch.render())
            Text(code.uppercase(), Modifier.fillMaxWidth(), style = MaterialTheme.typography.displayMedium,
                fontFamily = FontFamily.Monospace, letterSpacing = 8.sp, textAlign = TextAlign.Center)
            Text(RouteSettingsLine.ReceiveInstruction.render())
            Text(RouteSettingsLine.WaitingForRoute.render())
        }
        Button(onClick = onCancel, modifier = Modifier.fillMaxWidth()) { Text(SettingsLine.Cancel.render()) }
    }
}

// Send to another device (#2041): choose a file, pasted text or a saved
// route, then type the code or scan the other device's QR code.
@Composable
internal fun RouteTransferSendScreen(step: RouteTransferSendStep, profiles: List<ConnectionSummary>, busy: Boolean,
    message: String?, sent: Boolean, warning: ConnectionSummary?, hasCamera: Boolean, codeValid: (String) -> Boolean,
    onFile: () -> Unit, onPasted: (String) -> Unit, onSaved: (ConnectionSummary) -> Unit,
    onSendAnyway: (ConnectionSummary) -> Unit, onDismissWarning: () -> Unit, onSend: (String) -> Unit,
    onScan: () -> Unit, onCloseScanner: () -> Unit, scanner: @Composable () -> Unit, onCancel: () -> Unit) {
    val title = RouteSettingsLine.SendToAnotherDevice.render()
    var editor by remember { mutableStateOf(false) }
    var input by remember { mutableStateOf("") } // Never save configuration in Bundle/saveable state.
    var code by remember { mutableStateOf("") } // Nor the code.
    Column(Modifier.fillMaxSize().safeDrawingPadding().tvFocusGroup(!busy, step)
        .verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        SettingsPageHeader(title, onCancel, backEnabled = true)
        message?.let { Text(it) }
        when (step) {
            RouteTransferSendStep.CHOOSE -> {
                if (busy) Text(RouteSettingsLine.Processing.render())
                Button(onClick = onFile, enabled = !busy, modifier = Modifier.fillMaxWidth()) { Text(RouteSettingsLine.SendFile.render()) }
                TextButton(onClick = { editor = !editor; input = "" }, enabled = !busy) {
                    Text((if (editor) RouteSettingsLine.CloseManualEntry else RouteSettingsLine.EnterManually).render())
                }
                if (editor) {
                    SettingsSection(RouteSettingsLine.ManualImport.render(), RouteSettingsLine.ManualImportHelp.render())
                    OutlinedTextField(value = input, onValueChange = { if (it.toByteArray(Charsets.UTF_8).size <= CONNECTION_IMPORT_LIMIT) input = it },
                        label = { Text(routeProtocols.formatLabel) },
                        visualTransformation = PasswordVisualTransformation(), modifier = Modifier.fillMaxWidth())
                    Button(onClick = { val value = input; input = ""; editor = false; onPasted(value) },
                        enabled = !busy && input.isNotBlank()) { Text(RouteSettingsLine.SendNext.render()) }
                }
                SettingsSection(RouteSettingsLine.SavedRoutes.render())
                if (profiles.isEmpty()) Text(RouteSettingsLine.NoSavedRoutes.render())
                profiles.forEach { profile ->
                    Text("${profile.name} · ${profile.kind.title}\n${profile.endpoint}")
                    TextButton(onClick = { onSaved(profile) }, enabled = !busy) { Text(RouteSettingsLine.SendSavedRoute(profile.name).render()) }
                }
            }
            RouteTransferSendStep.CODE -> if (!sent) {
                if (busy) Text(RouteSettingsLine.Sending.render())
                Text(RouteSettingsLine.SendCodeHelp.render())
                OutlinedTextField(value = code, onValueChange = { if (it.length <= CODE_FIELD_MAX) code = it },
                    label = { Text(RouteSettingsLine.TransferCode.render()) }, singleLine = true, enabled = !busy,
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Characters, autoCorrectEnabled = false),
                    modifier = Modifier.fillMaxWidth())
                Button(onClick = { val typed = code; code = ""; onSend(typed) }, enabled = !busy && codeValid(code),
                    modifier = Modifier.fillMaxWidth()) { Text(RouteSettingsLine.Send.render()) }
                if (hasCamera) TextButton(onClick = onScan, enabled = !busy) { Text(RouteSettingsLine.ScanQrCode.render()) }
            }
            RouteTransferSendStep.SCAN -> {
                Text(RouteSettingsLine.ScanQrCodeHelp.render())
                scanner()
                TextButton(onClick = onCloseScanner) { Text(SettingsLine.Cancel.render()) }
            }
        }
        if (step != RouteTransferSendStep.SCAN) {
            if (sent) Button(onClick = onCancel, modifier = Modifier.fillMaxWidth()) { Text(SettingsLine.Done.render()) }
            else TextButton(onClick = onCancel) { Text(SettingsLine.Cancel.render()) }
        }
    }
    warning?.let { route ->
        AlertDialog(onDismissRequest = onDismissWarning,
            text = { Text(RouteSettingsLine.SendSavedWireGuardWarning.render()) },
            confirmButton = { TextButton(onClick = { onSendAnyway(route) }) { Text(RouteSettingsLine.SendAnyway.render()) } },
            dismissButton = { TextButton(onClick = onDismissWarning) { Text(SettingsLine.Cancel.render()) } })
    }
}

// Typed text the code field keeps: the code's four characters with room for
// spaces and hyphens; the core normalizes it.
private const val CODE_FIELD_MAX = 16
