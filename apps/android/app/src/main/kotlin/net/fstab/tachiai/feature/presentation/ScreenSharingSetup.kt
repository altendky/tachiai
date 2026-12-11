package net.fstab.tachiai.feature.presentation

import android.content.ActivityNotFoundException
import android.content.Intent
import android.provider.Settings
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import net.fstab.tachiai.core.AndroidLine
import net.fstab.tachiai.feature.connections.SettingsHelp
import net.fstab.tachiai.feature.connections.render

internal const val GOOGLE_HOME_PACKAGE = "com.google.android.apps.chromecast.app"

internal enum class ScreenSharingTarget { GOOGLE_HOME, CAST_SETTINGS }

// Launching either destination does not establish or own a mirroring session.
internal fun openScreenSharingTarget(target: ScreenSharingTarget, googleHomeIntent: () -> Intent?,
    launch: (Intent) -> Unit): Boolean = try {
    val intent = when (target) {
        ScreenSharingTarget.GOOGLE_HOME -> googleHomeIntent()
        ScreenSharingTarget.CAST_SETTINGS -> Intent(Settings.ACTION_CAST_SETTINGS)
    }
    if (intent == null) false else { launch(intent); true }
} catch (_: ActivityNotFoundException) { false }
catch (_: SecurityException) { false }

@Composable
internal fun ScreenSharingSetupDialog(onOpen: (ScreenSharingTarget) -> Boolean, onDismiss: () -> Unit) {
    var unavailable by rememberSaveable { mutableStateOf<ScreenSharingTarget?>(null) }
    fun open(target: ScreenSharingTarget) {
        if (onOpen(target)) onDismiss() else unavailable = target
    }
    AlertDialog(onDismissRequest = onDismiss,
        title = {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(AndroidLine.SCREEN_SHARING.render(), Modifier.weight(1f))
                SettingsHelp(AndroidLine.SCREEN_SHARING.render(), AndroidLine.SCREEN_SHARING_HELP.render())
            }
        },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState())) {
                Text(AndroidLine.SCREEN_SHARING_INSTRUCTIONS.render())
                unavailable?.let { target ->
                    Text(when (target) {
                        ScreenSharingTarget.GOOGLE_HOME -> AndroidLine.GOOGLE_HOME_UNAVAILABLE
                        ScreenSharingTarget.CAST_SETTINGS -> AndroidLine.CAST_SETTINGS_UNAVAILABLE
                    }.render(), color = MaterialTheme.colorScheme.error)
                }
            }
        },
        confirmButton = { TextButton(onClick = { open(ScreenSharingTarget.GOOGLE_HOME) }) { Text(AndroidLine.OPEN_GOOGLE_HOME.render()) } },
        dismissButton = {
            Column {
                TextButton(onClick = { open(ScreenSharingTarget.CAST_SETTINGS) }) { Text(AndroidLine.CAST_SETTINGS.render()) }
                TextButton(onClick = onDismiss) { Text(AndroidLine.CLOSE.render()) }
            }
        })
}
