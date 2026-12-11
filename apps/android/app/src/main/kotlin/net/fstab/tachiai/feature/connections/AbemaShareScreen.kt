package net.fstab.tachiai.feature.connections

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import net.fstab.tachiai.core.SettingsLine
import net.fstab.tachiai.presentation.*
import net.fstab.tachiai.provider.catalog.CatalogEntry

internal data class AbemaShareState(
    val entry: CatalogEntry? = null,
    val instances: List<ProviderInstance>? = null,
    val loading: Boolean = false,
    val message: String? = null,
    val canRetry: Boolean = false,
)

@Composable
internal fun AbemaShareScreen(state: AbemaShareState, onChoose: (String) -> Unit,
    onRetry: () -> Unit, onCancel: () -> Unit) {
    LazyColumn(Modifier.fillMaxSize().safeDrawingPadding().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        item {
            SettingsPageHeader(SettingsLine.AddPublicAbemaItem.render(), onCancel, SettingsLine.CancelAddingAbemaItem.render())
            state.message?.let { Text(it) }
            state.entry?.let { entry ->
                Text(entry.title, style = MaterialTheme.typography.titleMedium)
                Text(SettingsLine.SharedItemAvailabilityUnknown.render())
            }
            if (state.loading) Text(SettingsLine.ReadingAbemaProviders.render())
        }
        if (state.entry != null) {
            val choices = state.instances.orEmpty().filter { it.service == PrototypeService.ABEMA }
            choices.forEach { instance -> item(key = instance.id) {
                Button(onClick = { onChoose(instance.id) }, enabled = !state.loading,
                    modifier = Modifier.semantics { contentDescription = SettingsLine.ChooseProviderDescription(providerDisplayNames(instance).inline).render() }) {
                    Text(SettingsLine.ChooseProvider(providerDisplayNames(instance).inline).render())
                }
            } }
            if (state.instances != null && choices.isEmpty()) item {
                Text(SettingsLine.NoAbemaProviders.render())
            }
            if (state.canRetry) item {
                Button(onClick = onRetry, enabled = !state.loading) { Text(SettingsLine.Retry.render()) }
            }
        }
    }
}
