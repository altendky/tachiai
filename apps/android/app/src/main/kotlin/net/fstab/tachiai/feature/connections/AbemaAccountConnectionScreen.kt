package net.fstab.tachiai.feature.connections

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.focusable
import androidx.compose.foundation.relocation.BringIntoViewRequester
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import net.fstab.tachiai.feature.presentation.RemoteButton as Button
import net.fstab.tachiai.feature.presentation.RemoteTextButton as TextButton
import net.fstab.tachiai.feature.presentation.RemoteIconButton as IconButton
import net.fstab.tachiai.feature.presentation.RemoteDropdownMenuItem as DropdownMenuItem
import net.fstab.tachiai.feature.presentation.tvFocusGroup
import net.fstab.tachiai.feature.presentation.LocalTelevision
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.input.InputMode
import androidx.compose.ui.platform.LocalInputModeManager
import androidx.compose.ui.platform.InterceptPlatformTextInput
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.PlatformTextInputInterceptor
import androidx.compose.ui.platform.PlatformTextInputMethodRequest
import androidx.compose.ui.platform.PlatformTextInputSession
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogProperties
import androidx.activity.compose.BackHandler
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import java.nio.charset.CharacterCodingException
import kotlinx.coroutines.delay
import net.fstab.tachiai.provider.abema.account.*
import net.fstab.tachiai.core.abemaAccountCompact
import net.fstab.tachiai.core.abemaAccountControls
import net.fstab.tachiai.core.abemaAccountCompactText
import net.fstab.tachiai.core.abemaAccountDetailText
import net.fstab.tachiai.core.abemaAccountHelpText
import net.fstab.tachiai.core.abemaAccountDeviceHelpText
import net.fstab.tachiai.core.abemaDeviceSignInProgressText
import net.fstab.tachiai.core.abemaOneTimeSignInFieldValid
import net.fstab.tachiai.core.abemaOneTimeSignInProgressText
import net.fstab.tachiai.core.abemaOneTimeSignInText
import net.fstab.tachiai.core.abemaSignInChoices
import net.fstab.tachiai.core.AbemaOneTimeSignInField
import net.fstab.tachiai.core.AbemaOneTimeSignInLine
import net.fstab.tachiai.core.AbemaSignInMethod
import net.fstab.tachiai.core.AbemaSignInFinishLine
import net.fstab.tachiai.core.abemaSignInFinishText
import net.fstab.tachiai.core.SettingsLine
import net.fstab.tachiai.core.render

@Composable
internal fun AbemaAccountConnectionScreen(state: AbemaAccountConnectionState, onConnect: () -> Unit,
    onValidate: () -> Unit, onForget: () -> Unit, ready: Boolean = true,
    onSignInAgain: (() -> Unit)? = null, enabled: Boolean = true, onBack: (() -> Unit)? = null,
    onCancelConnection: (() -> Unit)? = null, onConnectDevice: (() -> Unit)? = null,
    onConnectOneTime: ((String, String) -> Unit)? = null) {
    val connectionPending = onCancelConnection != null
    // The shared core decides the controls (#1494): Cancel after half a
    // second pending, and which actions are enabled.
    var pendingElapsedMs by remember(connectionPending) { mutableLongStateOf(0L) }
    val controls = abemaAccountControls(state.status.core(), state.progress.core(), state.busy, ready, enabled,
        connectionPending, pendingElapsedMs)
    LaunchedEffect(connectionPending, controls.pendingRevealMs) {
        controls.pendingRevealMs?.let { delay(it); pendingElapsedMs += it }
    }
    val showPending = controls.showCancel
    val idleActions = controls.actionsEnabled
    val canForget = controls.forgetEnabled
    var menuOpen by remember { mutableStateOf(false) }
    var confirmingForget by remember { mutableStateOf(false) }
    // The ID and one-time password dialog (#2040). Not saveable: its fields
    // never outlive it.
    var signingInOneTime by remember { mutableStateOf(false) }
    LaunchedEffect(enabled, ready) { if (!enabled || !ready) { menuOpen = false; confirmingForget = false; signingInOneTime = false } }
    // A TV offers ABEMA's QR code first, then the ID and one-time password
    // (#2040), and its email page last (#1989, the shared core's choices);
    // phones and tablets the email page. Android always has a web view for
    // the email page.
    val television = LocalTelevision.current && onConnectDevice != null
    val oneTimePassword = television && onConnectOneTime != null
    val choices = abemaSignInChoices(controls.mainLine, television, true, oneTimePassword)
    // Starting a QR sign-in disables the control that had remote focus (the
    // menu, or the main button until Cancel shows), and the page rebuilds its
    // content when an account action starts. So, from the sign-in's own state
    // rather than this composition's memory: while a QR sign-in is pending the
    // status line holds remote focus, then Cancel takes it once shown, as on
    // Twitch's screen. Focus does not fall back to the top of the page.
    val inputMode = LocalInputModeManager.current
    val mainFocus = remember { FocusRequester() }
    val statusFocus = remember { FocusRequester() }
    val deviceActive = state.device != null && connectionPending
    fun start(method: AbemaSignInMethod?, email: () -> Unit) {
        when (method) {
            AbemaSignInMethod.DEVICE_QR -> onConnectDevice?.invoke()
            AbemaSignInMethod.ONE_TIME_PASSWORD -> signingInOneTime = true
            else -> email()
        }
    }
    LaunchedEffect(deviceActive, showPending) {
        if (!deviceActive || inputMode.inputMode != InputMode.Keyboard) return@LaunchedEffect
        withFrameNanos { }
        runCatching { if (showPending) mainFocus.requestFocus() else statusFocus.requestFocus() }
    }
    val help = (if (television) abemaAccountDeviceHelpText(state.status.core(), state.progress.core(), state.device?.progress,
            state.device?.oneTime, true, oneTimePassword)
        else abemaAccountHelpText(state.status.core(), state.progress.core())).render()
    val actions: @Composable RowScope.() -> Unit = {
        Box {
            IconButton(onClick = { menuOpen = true }, enabled = controls.menuEnabled,
                modifier = Modifier.semantics { contentDescription = SettingsLine.AbemaAccountActions.render() }) {
                Text("⋮", Modifier.clearAndSetSemantics {}, style = MaterialTheme.typography.titleLarge)
            }
            DropdownMenu(expanded = menuOpen && controls.menuEnabled, onDismissRequest = { menuOpen = false }) {
                onSignInAgain?.let { action -> choices.again.forEach { choice ->
                    DropdownMenuItem(text = { Text(choice.line.render()) }, enabled = idleActions,
                        onClick = { menuOpen = false; start(choice.method, action) })
                } }
                DropdownMenuItem(text = { Text(SettingsLine.CheckConnection.render()) }, enabled = idleActions,
                    onClick = { menuOpen = false; onValidate() })
                DropdownMenuItem(text = { Text(SettingsLine.ForgetAccountEllipsis.render()) }, enabled = canForget,
                    onClick = { menuOpen = false; confirmingForget = true })
            }
        }
    }
    Column(Modifier.fillMaxWidth().then(if (onBack != null) Modifier.tvFocusGroup(ready && enabled) else Modifier)
        .testTag("abema-account-section"), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        if (onBack == null) SettingsSection(SettingsLine.AbemaAccount.render(), help, actions = actions)
        else SettingsPageHeader(SettingsLine.AbemaAccount.render(), onBack, SettingsLine.BackToProviders.render(), help, actions,
            backEnabled = enabled && state.progress != AbemaAccountProgress.FORGETTING)
        val density = LocalDensity.current
        val statusHeight = with(density) { MaterialTheme.typography.bodyMedium.lineHeight.toDp() * 2 }
        // Keep status changes from moving the next section. The button itself
        // uses its natural label height; Material supplies its minimum touch target.
        Row(Modifier.fillMaxWidth().padding(bottom = 8.dp).heightIn(min = statusHeight + 8.dp),
            horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.weight(1f).height(statusHeight).focusRequester(statusFocus)
                .then(if (deviceActive && !showPending) Modifier.focusable() else Modifier), contentAlignment = Alignment.CenterStart) {
                Text(compactAccountStatus(state, ready), Modifier.padding(end = 24.dp), style = MaterialTheme.typography.bodyMedium,
                    maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (showPending && !state.canContinue) CircularProgressIndicator(
                    Modifier.align(Alignment.CenterEnd).size(16.dp).testTag("abema-connection-progress"), strokeWidth = 2.dp)
            }
            Box(Modifier.weight(1.6f), contentAlignment = Alignment.CenterEnd) {
                Button({ if (showPending) onCancelConnection?.invoke() else start(choices.mainMethod, onConnect) },
                    Modifier.focusRequester(mainFocus), enabled = controls.mainEnabled,
                    contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp)) {
                    Text(choices.mainLine.render(),
                        style = MaterialTheme.typography.labelLarge, maxLines = 2, overflow = TextOverflow.Ellipsis,
                        textAlign = TextAlign.Center)
                }
            }
        }
        if (choices.more.isNotEmpty()) Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
            choices.more.forEach { choice ->
                TextButton({ start(choice.method, onConnect) }, enabled = controls.mainEnabled) { Text(choice.line.render()) }
            }
        }
        state.device?.let { AbemaDeviceSignInPanel(it) }
    }
    if (confirmingForget && controls.menuEnabled) AlertDialog(onDismissRequest = { confirmingForget = false },
        title = { Text(SettingsLine.ForgetAbemaAccount.render()) },
        text = { Text(SettingsLine.ForgetAbemaAccountDetail.render()) },
        confirmButton = { TextButton(onClick = { confirmingForget = false; onForget() }, enabled = canForget) { Text(SettingsLine.ForgetAccount.render()) } },
        dismissButton = { TextButton(onClick = { confirmingForget = false }) { Text(SettingsLine.Cancel.render()) } })
    if (signingInOneTime && oneTimePassword) AbemaOneTimeSignInDialog(idleActions,
        onSignIn = { id, password -> signingInOneTime = false; onConnectOneTime(id, password) },
        onDismiss = { signingInOneTime = false })
}

// The shared core's shape check of a typed field (#2040); a string it cannot
// receive (an unpaired surrogate) is invalid.
private fun oneTimeFieldValid(field: AbemaOneTimeSignInField, value: String) =
    try { abemaOneTimeSignInFieldValid(field, value) } catch (_: CharacterCodingException) { false }

// A TV's ID and one-time password sign-in (#2040): the shared core's lines,
// the two fields and Sign in / Cancel, reached with the remote. Sign in waits
// for both fields' shapes (the core's check). The fields are only in this
// dialog's memory, never saved: no saveable state, no autofill, no keyboard
// learning; the password is masked. Sign in hands them over once and Cancel
// drops them; either closes it.
@Composable
private fun AbemaOneTimeSignInDialog(enabled: Boolean, onSignIn: (String, String) -> Unit, onDismiss: () -> Unit) {
    var id by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    fun line(value: AbemaOneTimeSignInLine) = abemaOneTimeSignInText(value).render()
    val canSignIn = enabled && oneTimeFieldValid(AbemaOneTimeSignInField.ID, id) &&
        oneTimeFieldValid(AbemaOneTimeSignInField.PASSWORD, password)
    fun close() { password = ""; id = ""; onDismiss() }
    fun signIn() {
        if (!canSignIn) return
        val sentId = id; val sentPassword = password
        password = ""; id = ""
        onSignIn(sentId, sentPassword)
    }
    val idFocus = remember { FocusRequester() }
    val inputMode = LocalInputModeManager.current
    LaunchedEffect(Unit) {
        if (inputMode.inputMode != InputMode.Keyboard) return@LaunchedEffect
        withFrameNanos { }
        runCatching { idFocus.requestFocus() }
    }
    AlertDialog(onDismissRequest = ::close, title = { Text(line(AbemaOneTimeSignInLine.TITLE)) },
        text = { PrivateTextInput {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(line(AbemaOneTimeSignInLine.INSTRUCTIONS))
                OutlinedTextField(id, { id = it }, Modifier.fillMaxWidth().focusRequester(idFocus).testTag("abema-one-time-id"),
                    label = { Text(line(AbemaOneTimeSignInLine.ID)) }, singleLine = true,
                    keyboardOptions = KeyboardOptions(KeyboardCapitalization.None, autoCorrectEnabled = false,
                        keyboardType = KeyboardType.Ascii, imeAction = ImeAction.Next))
                OutlinedTextField(password, { password = it }, Modifier.fillMaxWidth().testTag("abema-one-time-password"),
                    label = { Text(line(AbemaOneTimeSignInLine.PASSWORD)) }, singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(KeyboardCapitalization.None, autoCorrectEnabled = false,
                        keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { if (canSignIn) signIn() else defaultKeyboardAction(ImeAction.Done) }))
            }
        } },
        confirmButton = { TextButton(::signIn, enabled = canSignIn) { Text(line(AbemaOneTimeSignInLine.SIGN_IN)) } },
        dismissButton = { TextButton(::close) { Text(line(AbemaOneTimeSignInLine.CANCEL)) } },
        properties = DialogProperties(dismissOnClickOutside = false))
}

// Text fields whose input is kept from autofill services (the dialog's view
// and its descendants are not important for autofill) and from the
// keyboard's personalized learning (IME_FLAG_NO_PERSONALIZED_LEARNING), as
// the one-time password's must be (#2040).
@Composable
private fun PrivateTextInput(content: @Composable () -> Unit) {
    val view = LocalView.current
    DisposableEffect(view) {
        val prior = view.importantForAutofill
        view.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
        onDispose { view.importantForAutofill = prior }
    }
    val interceptor = remember {
        object : PlatformTextInputInterceptor {
            override suspend fun interceptStartInputMethod(request: PlatformTextInputMethodRequest,
                nextHandler: PlatformTextInputSession): Nothing =
                nextHandler.startInputMethod(object : PlatformTextInputMethodRequest {
                    override fun createInputConnection(outAttributes: EditorInfo): InputConnection =
                        request.createInputConnection(outAttributes).also {
                            outAttributes.imeOptions = outAttributes.imeOptions or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
                        }
                })
        }
    }
    InterceptPlatformTextInput(interceptor, content)
}

// Hosted alongside the mounted account owner, outside lazy settings content.
// Scrolling or a catalog reload cannot dispose a pending connection's controls.
@Composable
internal fun AbemaAccountConnectionHost(state: AbemaAccountConnectionState, flowActive: Boolean, foreground: Boolean,
    onContinue: () -> Unit, onCancel: () -> Unit, ready: Boolean = true, enabled: Boolean = true,
    content: @Composable () -> Unit) {
    content()
    // Opening and verification are status updates, not decisions. Only retain
    // the mounted dialog when a returned grant actually needs manual finishing.
    BackHandler(enabled = flowActive && foreground && !state.canContinue && ready && enabled &&
        state.progress != AbemaAccountProgress.FORGETTING, onBack = onCancel)
    if (flowActive && foreground && state.canContinue) AbemaAccountConnectionFlow(state, onContinue, onCancel, ready, enabled)
}

@Composable
internal fun AbemaAccountConnectionFlow(state: AbemaAccountConnectionState, onContinue: () -> Unit,
    onCancel: () -> Unit, ready: Boolean = true, enabled: Boolean = true) {
    val canCancel = enabled && ready && state.progress != AbemaAccountProgress.FORGETTING
    // Its text is the shared core's (#1249), which desktop shows too.
    fun line(value: AbemaSignInFinishLine) = abemaSignInFinishText(value).render()
    AlertDialog(onDismissRequest = { if (canCancel) onCancel() }, title = { Text(line(AbemaSignInFinishLine.TITLE)) },
        text = { Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(abemaAccountDetailText(state.status.core(), state.progress.core()).render())
            Text(line(AbemaSignInFinishLine.INSTRUCTIONS))
        } },
        confirmButton = { TextButton(onContinue, enabled = enabled && ready && state.canContinue) { Text(line(AbemaSignInFinishLine.FINISH)) } },
        dismissButton = { TextButton(onCancel, enabled = canCancel) { Text(line(AbemaSignInFinishLine.CANCEL)) } },
        properties = DialogProperties(dismissOnClickOutside = false))
}

// A TV sign-in's instruction, QR code and code, laid out as Twitch's
// activation (#1989), while the shared core shows them, and its progress line;
// an ID and one-time password sign-in's progress line (#2040).
// Nothing offers to open the link on this device: it is approved in ABEMA's
// phone app.
@Composable
private fun AbemaDeviceSignInPanel(device: AbemaDeviceSignInView) {
    val qrSize = minOf(320.dp, LocalConfiguration.current.screenHeightDp.dp / 2)
    val panelInView = remember { BringIntoViewRequester() }
    val qrInView = remember { BringIntoViewRequester() }
    val codeInView = remember { BringIntoViewRequester() }
    val activation = device.activation
    // Show the whole panel when it fits; otherwise prefer the code, then the
    // QR itself, as Twitch's activation does.
    LaunchedEffect(activation != null) {
        if (activation == null) return@LaunchedEffect
        withFrameNanos { }
        panelInView.bringIntoView(); codeInView.bringIntoView(); qrInView.bringIntoView()
    }
    Column(Modifier.fillMaxWidth().testTag("abema-device-sign-in"), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        activation?.let {
            Column(Modifier.bringIntoViewRequester(panelInView), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                AbemaActivationQr(it, maxSize = qrSize, modifier = Modifier.bringIntoViewRequester(qrInView))
                SelectionContainer { Text(SettingsLine.ActivationCode(it.userCode).render(), Modifier.bringIntoViewRequester(codeInView)) }
            }
        }
        device.progress?.let { Text(abemaDeviceSignInProgressText(it).render()) }
        device.oneTime?.let { Text(abemaOneTimeSignInProgressText(it).render()) }
    }
}

// The account's one-line status, help and sign-in line come from the shared
// core (#991), which writes their English once for every platform.
private fun compactAccountStatus(state: AbemaAccountConnectionState, ready: Boolean): String =
    abemaAccountCompactText(abemaAccountCompact(state.status.core(), state.progress.core(), state.busy, ready)).render()
private fun AbemaAccountProgress.core() = net.fstab.tachiai.core.AbemaAccountProgress.valueOf(name)
