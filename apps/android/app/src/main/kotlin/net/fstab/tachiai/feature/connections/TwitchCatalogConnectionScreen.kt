package net.fstab.tachiai.feature.connections

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import net.fstab.tachiai.feature.presentation.RemoteButton as Button
import net.fstab.tachiai.feature.presentation.RemoteTextButton as TextButton
import net.fstab.tachiai.feature.presentation.tvFocusGroup
import net.fstab.tachiai.feature.presentation.LocalTelevision
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.input.InputMode
import androidx.compose.ui.platform.LocalInputModeManager
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.unit.dp
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.TwitchAccountOperation
import net.fstab.tachiai.core.twitchAccountControls
import net.fstab.tachiai.core.twitchActivationOffersOpen
import net.fstab.tachiai.core.twitchSignInProgressText
import net.fstab.tachiai.core.twitchSignInShowsActivation
import net.fstab.tachiai.provider.twitch.catalog.*
import net.fstab.tachiai.core.SettingsLine

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun TwitchCatalogConnectionScreen(state: TwitchCatalogConnectionState, onConnect: () -> Unit,
    onValidate: () -> Unit, onForget: () -> Unit, onCancel: () -> Unit, onBrowser: () -> Unit,
    onBack: (() -> Unit)? = null, onRetryOpen: (() -> Unit)? = null, enabled: Boolean = true) {
    val modifier = if (onBack == null) Modifier.fillMaxWidth() else Modifier.fillMaxSize().safeDrawingPadding().padding(16.dp)
    val screenHeight = LocalConfiguration.current.screenHeightDp.dp
    val inputMode = LocalInputModeManager.current
    val cancelFocus = remember { FocusRequester() }
    val panelInView = remember { BringIntoViewRequester() }
    val qrInView = remember { BringIntoViewRequester() }
    val codeInView = remember { BringIntoViewRequester() }
    // Only this screen's own Connect reveals the activation. Remounting a
    // scrolled-away settings item keeps the user's scroll position and focus.
    var revealPending by remember { mutableStateOf(false) }
    val activation = state.activation?.takeIf { state.operation == TwitchCatalogConnectionOperation.CONNECT &&
        twitchSignInShowsActivation(state.progress) }
    // The shared core's enabled actions (#1491).
    val controls = twitchAccountControls(state.ready, state.hasSavedGrant, state.canForget,
        state.operation?.let { TwitchAccountOperation.valueOf(it.name) })
    LaunchedEffect(activation) {
        if (activation == null || !revealPending) return@LaunchedEffect
        revealPending = false
        withFrameNanos { }
        // Remote and keyboard focus leaves the disabled Connect for Cancel, the
        // flow's remaining action. Touch has no focus to move.
        if (inputMode.inputMode == InputMode.Keyboard) cancelFocus.requestFocus()
        // Show the whole panel when it fits; otherwise prefer the code, then the
        // QR itself, so a tall panel still shows what the user needs.
        panelInView.bringIntoView(); codeInView.bringIntoView(); qrInView.bringIntoView()
    }
    BoxWithConstraints(modifier.then(if (onBack != null) Modifier.tvFocusGroup(enabled && state.ready) else Modifier)) {
        // A scrollable column has unbounded content height. Capture its actual
        // viewport first so a landscape QR can be scrolled fully into view.
        val maxQrSize = minOf(320.dp, maxWidth, if (constraints.hasBoundedHeight) maxHeight else screenHeight / 2)
        val columnModifier = if (onBack == null) Modifier else Modifier.fillMaxSize().verticalScroll(rememberScrollState())
        Column(columnModifier,
            verticalArrangement = Arrangement.spacedBy(4.dp)) {
            val help = SettingsLine.TwitchAccountHelp.render()
            if (onBack == null) SettingsSection(SettingsLine.TwitchAccount.render(), help)
            else SettingsPageHeader(SettingsLine.TwitchAccount.render(), onBack, SettingsLine.BackToProviders.render(), help,
                backEnabled = enabled && state.operation != TwitchCatalogConnectionOperation.FORGET)
            Text(state.status)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp),
                maxItemsInEachRow = 2) {
                Button({ revealPending = true; onConnect() }, enabled = enabled && controls.connect) {
                    Text((if (state.hasSavedGrant) SettingsLine.ReconnectTwitch else SettingsLine.ConnectTwitch).render())
                }
                TextButton(onValidate, enabled = enabled && controls.validate) { Text(SettingsLine.ValidateAccount.render()) }
                TextButton(onForget, enabled = enabled && controls.forget) {
                    Text(SettingsLine.ForgetAccount.render())
                }
                TextButton(onCancel, Modifier.focusRequester(cancelFocus), enabled = enabled && controls.cancel) { Text(SettingsLine.Cancel.render()) }
            }
            activation?.let {
                Column(Modifier.bringIntoViewRequester(panelInView), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    TwitchActivationQr(it, maxSize = maxQrSize, modifier = Modifier.bringIntoViewRequester(qrInView))
                    SelectionContainer { Text(SettingsLine.ActivationCode(it.userCode).render(), Modifier.bringIntoViewRequester(codeInView)) }
                    // The shared core's rule: a TV has no Open activation.
                    if (twitchActivationOffersOpen(LocalTelevision.current)) {
                        Button(onBrowser, enabled = enabled) { Text(SettingsLine.OpenTwitchActivation.render()) }
                    }
                }
            }
            // The progress line is the shared core's (#1240, #1244).
            state.progress?.let { Text(twitchSignInProgressText(it).render()) }
            state.message?.let { Text(it) }
            onRetryOpen?.let { retry -> TextButton(retry, enabled = enabled && !state.busy) { Text(SettingsLine.RetryOpeningTwitchConnection.render()) } }
        }
    }
}
