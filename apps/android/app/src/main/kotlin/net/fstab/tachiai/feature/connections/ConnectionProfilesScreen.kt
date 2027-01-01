package net.fstab.tachiai.feature.connections

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import net.fstab.tachiai.feature.presentation.RemoteButton as Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import net.fstab.tachiai.feature.presentation.RemoteTextButton as TextButton
import net.fstab.tachiai.feature.presentation.tvFocusGroup
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.Alignment
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import net.fstab.tachiai.platform.network.ConnectionProfile
import net.fstab.tachiai.platform.network.ConnectionSummary
import net.fstab.tachiai.platform.network.validConnectionName
import net.fstab.tachiai.platform.network.routeProtocols
import net.fstab.tachiai.platform.network.CONNECTION_IMPORT_LIMIT
import net.fstab.tachiai.core.RouteSettingsLine
import net.fstab.tachiai.core.SettingsLine

@Composable
internal fun ConnectionProfilesScreen(profiles: List<ConnectionSummary>, draft: ConnectionProfile?, busy: Boolean,
    message: String?, onProton: () -> Unit, onWindscribe: () -> Unit, onFile: () -> Unit, onParse: (String) -> Unit,
    onSave: (String) -> Unit, onDiscard: () -> Unit, onRemove: (String) -> Unit, onClose: () -> Unit,
    onReceive: () -> Unit = {}, onSend: () -> Unit = {}) {
    var editor by remember { mutableStateOf(false) }
    var input by remember { mutableStateOf("") } // Never save configuration in Bundle/saveable state.
    var name by remember(draft) { mutableStateOf("") }
    var removal by remember { mutableStateOf<ConnectionSummary?>(null) }
    Column(Modifier.fillMaxSize().safeDrawingPadding().tvFocusGroup(!busy, profiles.map { it.id })
        .verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        SettingsPageHeader(SettingsLine.Routes.render(), onClose, help = routeProtocols.help, backEnabled = !busy)
        message?.let { Text(it) }
        if (busy) Text(RouteSettingsLine.Processing.render())
        if (draft == null) {
            SettingsSection(SettingsLine.AddRoute.render())
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Button(onClick = onProton, enabled = !busy, modifier = Modifier.weight(1f)) { Text(RouteSettingsLine.SetUpProton.render()) }
            SettingsHelp(RouteSettingsLine.ProtonSetup.render(), RouteSettingsLine.ProtonSetupHelp.render())
            }
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Button(onClick = onWindscribe, enabled = !busy, modifier = Modifier.weight(1f)) { Text(RouteSettingsLine.SetUpWindscribe.render()) }
            SettingsHelp(RouteSettingsLine.WindscribeSetup.render(), RouteSettingsLine.WindscribeSetupHelp.render())
            }
            Button(onClick = onFile, enabled = !busy, modifier = Modifier.fillMaxWidth()) { Text(RouteSettingsLine.ImportFile.render()) }
            TextButton(onClick = { editor = !editor; input = "" }, enabled = !busy) { Text((if (editor) RouteSettingsLine.CloseManualEntry else RouteSettingsLine.EnterManually).render()) }
            // Sending a route to another device (#2041).
            TextButton(onClick = onReceive, enabled = !busy) { Text(RouteSettingsLine.ReceiveFromAnotherDevice.render()) }
            TextButton(onClick = onSend, enabled = !busy) { Text(RouteSettingsLine.SendToAnotherDevice.render()) }
            if (editor) {
                SettingsSection(RouteSettingsLine.ManualImport.render(), RouteSettingsLine.ManualImportHelp.render())
                OutlinedTextField(value = input, onValueChange = { if (it.toByteArray(Charsets.UTF_8).size <= CONNECTION_IMPORT_LIMIT) input = it },
                    label = { Text(routeProtocols.formatLabel) },
                    visualTransformation = PasswordVisualTransformation(), modifier = Modifier.fillMaxWidth())
                Button(onClick = { val value = input; input = ""; editor = false; onParse(value) }, enabled = !busy && input.isNotBlank()) { Text(RouteSettingsLine.PreviewImport.render()) }
            }
        } else {
            SettingsSection(RouteSettingsLine.ImportPreview.render(), actions = { SettingsHelp(RouteSettingsLine.SavingRoute.render(), RouteSettingsLine.SavingRouteHelp.render()) })
            Text("${draft.kind.title}\n${RouteSettingsLine.Endpoint(draft.endpoint).render()}" +
                (draft.publicKey?.let { "\n${RouteSettingsLine.PublicKey(it).render()}" } ?: "") +
                "\n${RouteSettingsLine.CredentialsHidden.render()}")
            OutlinedTextField(value = name, onValueChange = { name = it }, label = { Text(RouteSettingsLine.RouteName.render()) },
                singleLine = true, modifier = Modifier.fillMaxWidth())
            Text(RouteSettingsLine.NotConnected.render(), style = MaterialTheme.typography.bodySmall)
            Button(onClick = { onSave(name.trim()) }, enabled = !busy && validConnectionName(name.trim())) { Text(RouteSettingsLine.SaveRoute.render()) }
            TextButton(onClick = onDiscard, enabled = !busy) { Text(RouteSettingsLine.DiscardImport.render()) }
        }
        SettingsSection(RouteSettingsLine.SavedRoutes.render())
        if (profiles.isEmpty()) Text(RouteSettingsLine.NoSavedRoutes.render())
        profiles.forEach { profile ->
            Text("${profile.name} · ${profile.kind.title}\n${profile.endpoint}" +
                (profile.publicKey?.let { "\n${RouteSettingsLine.PublicKey(it).render()}" } ?: "") +
                "\n${RouteSettingsLine.SavedOnly.render()}")
            TextButton(onClick = { removal = profile }, enabled = !busy) { Text(RouteSettingsLine.DeleteRoute(profile.name).render()) }
        }
    }
    removal?.let { profile ->
        AlertDialog(onDismissRequest = { removal = null }, title = { Text(RouteSettingsLine.DeleteRouteQuestion.render()) },
            text = { Text(RouteSettingsLine.DeleteRouteDetail(profile.name).render()) },
            confirmButton = { TextButton(onClick = { removal = null; onRemove(profile.id) }) { Text(SettingsLine.Delete.render()) } },
            dismissButton = { TextButton(onClick = { removal = null }) { Text(SettingsLine.Cancel.render()) } })
    }
}
