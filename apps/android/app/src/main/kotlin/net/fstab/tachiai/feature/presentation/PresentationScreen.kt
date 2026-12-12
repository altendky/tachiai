package net.fstab.tachiai.feature.presentation

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import net.fstab.tachiai.platform.web.BrowserPane
import net.fstab.tachiai.platform.web.BrowserPaneController
import net.fstab.tachiai.platform.web.rememberBrowserPaneController
import net.fstab.tachiai.presentation.PaneSpec
import net.fstab.tachiai.presentation.Presentation
import net.fstab.tachiai.provider.BrowserCommand
import net.fstab.tachiai.provider.BrowserIdentity
import net.fstab.tachiai.provider.ProviderRegistry

// The debug ABEMA diagnostic: one provider page with generic controls.
@Composable
fun PresentationScreen(
    presentation: Presentation,
    modifier: Modifier = Modifier,
    diagnosticBrowserIdentity: BrowserIdentity? = null,
) {
    Box(modifier = modifier.fillMaxSize()) {
        ProviderBrowserOnlyPane(
            pane = presentation.panes.single(),
            modifier = Modifier.fillMaxSize(),
            browserIdentityOverride = diagnosticBrowserIdentity,
        )
    }
}

@Composable
private fun ProviderBrowserOnlyPane(
    pane: PaneSpec,
    modifier: Modifier,
    browserIdentityOverride: BrowserIdentity?,
) {
    val adapter = ProviderRegistry.require(pane.providerId)
    val request = adapter.browserRequest(pane.resource)
    val controller = rememberBrowserPaneController(adapter)
    Column(modifier) {
        ProviderControls(controller)
        Text(
            text = controller.status,
            style = MaterialTheme.typography.labelSmall,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
        )
        BrowserPane(
            adapter = adapter,
            request = request,
            controller = controller,
            initiallyMuted = pane.initiallyMuted,
            browserIdentityOverride = browserIdentityOverride,
            modifier = Modifier.weight(1f),
        )
    }
}

@Composable
private fun ProviderControls(
    controller: BrowserPaneController,
) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        PaneButton("Play") { controller.execute(BrowserCommand.PLAY) }
        PaneButton("Pause") { controller.execute(BrowserCommand.PAUSE) }
        PaneButton("Mute") { controller.execute(BrowserCommand.MUTE) }
        PaneButton("Sound") { controller.execute(BrowserCommand.UNMUTE) }
        PaneButton("Vol −") { controller.execute(BrowserCommand.VOLUME_DOWN) }
        PaneButton("Vol +") { controller.execute(BrowserCommand.VOLUME_UP) }
        PaneButton("Recover") { controller.recover() }
    }
}

@Composable
private fun PaneButton(
    label: String,
    onClick: () -> Unit,
) {
    Button(onClick = onClick) {
        Text(label)
    }
}
