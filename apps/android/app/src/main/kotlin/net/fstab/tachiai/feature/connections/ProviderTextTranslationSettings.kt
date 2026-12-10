package net.fstab.tachiai.feature.connections

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.toggleable
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.flow.MutableStateFlow
import net.fstab.tachiai.R
import net.fstab.tachiai.core.TranslationAvailability
import net.fstab.tachiai.core.TranslationSettingsLine as Line
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.translationSettingsText
import net.fstab.tachiai.feature.presentation.ProviderTextTranslation
import net.fstab.tachiai.feature.presentation.RemoteDropdownMenuItem as DropdownMenuItem
import net.fstab.tachiai.feature.presentation.RemoteOutlinedButton as OutlinedButton
import net.fstab.tachiai.feature.presentation.RemoteRadioButton as RadioButton
import net.fstab.tachiai.feature.presentation.tvFocusIndicator
import net.fstab.tachiai.presentation.*

/** A provider instance's Translate provider text switch (#765), beside its Source language. Off by default. */
@Composable
internal fun ProviderTextSettings(instance: ProviderInstance, instances: List<ProviderInstance>, enabled: Boolean) {
    val context = LocalContext.current
    val settings by ProviderTextTranslation.settings.collectAsState()
    val saveFailed by ProviderTextTranslation.saveFailed.collectAsState()
    val on = settings.providerText(instance.id)
    val target = translationTargetLanguage(LocalConfiguration.current.locales[0])
    val language = settings.sourceLanguage(ProviderTextSource(instance.service, instance.id))
    // The shared translator (and ML Kit) is created only once this is on.
    val availabilityFlow = remember(on) {
        if (on) ProviderTextTranslation.translator(context).availability
        else MutableStateFlow<TranslationAvailability>(TranslationAvailability.Idle)
    }
    val availability by availabilityFlow.collectAsState()
    LaunchedEffect(on, target, language) {
        if (on && target != null && !language.auto) ProviderTextTranslation.translator(context).prepare(listOf(language.tag), target)
    }
    Column {
        SettingsSection(settingsText(Line.ProviderText), settingsText(Line.ProviderTextHelp))
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).tvFocusIndicator()
            .toggleable(on, enabled = enabled, role = Role.Checkbox) { value ->
                val ids = instances.map { it.id }.toSet()
                ProviderTextTranslation.update(context) { it.withProviderText(instance, value, ids) }
            }, verticalAlignment = Alignment.CenterVertically) {
            Checkbox(on, onCheckedChange = null, enabled = enabled)
            Text(settingsText(Line.TranslateProviderText), Modifier.padding(start = 8.dp))
        }
        Text(settingsText(Line.ProviderTextStatus(on, target != null, availability)), style = MaterialTheme.typography.bodySmall)
        if (saveFailed) Text(settingsText(Line.SaveFailed), color = MaterialTheme.colorScheme.error)
    }
}

/** A provider instance's Source language, in its provider details. */
@Composable
internal fun ProviderSourceLanguageSettings(instance: ProviderInstance, instances: List<ProviderInstance>, enabled: Boolean) {
    val context = LocalContext.current
    val settings by ProviderTextTranslation.settings.collectAsState()
    val current = settings.sourceLanguage(ProviderTextSource(instance.service, instance.id))
    val default = defaultProviderSourceLanguage(instance.service)
    var expanded by remember(instance.id) { mutableStateOf(false) }
    val choices = listOf(ProviderSourceLanguage.AUTO) + PROVIDER_SOURCE_LANGUAGES.map { ProviderSourceLanguage(it.first) }
    fun label(language: ProviderSourceLanguage) = settingsText(Line.SourceLanguageChoice(language.tag, language == default))
    SettingsSection(settingsText(Line.SourceLanguage), settingsText(Line.SourceLanguageHelp),
        status = if (settings.providerText(instance.id) || settings.frameText(instance.id)) null else settingsText(Line.TranslationOff))
    Box {
        OutlinedButton(onClick = { expanded = true }, enabled = enabled,
            modifier = Modifier.fillMaxWidth().semantics {
                contentDescription = settingsText(Line.SourceLanguageButton(current.tag, current == default))
            },
            shape = MaterialTheme.shapes.small) {
            Text(label(current), Modifier.weight(1f))
            Icon(painterResource(R.drawable.settings_expand), contentDescription = null)
        }
        DropdownMenu(expanded = expanded && enabled, onDismissRequest = { expanded = false }) {
            choices.forEach { language ->
                DropdownMenuItem(text = { Text(label(language)) }, leadingIcon = {
                    RadioButton(selected = language == current, onClick = null)
                }, onClick = {
                    expanded = false
                    val ids = instances.map { it.id }.toSet()
                    ProviderTextTranslation.update(context) { it.withSourceLanguage(instance, language, ids) }
                }, modifier = Modifier.semantics { selected = language == current })
            }
        }
    }
}

/** A provider instance's Translate text in video default (#664), beside its Source language. Off by default. */
@Composable
internal fun ProviderFrameTextSettings(instance: ProviderInstance, instances: List<ProviderInstance>, enabled: Boolean) {
    val context = LocalContext.current
    val settings by ProviderTextTranslation.settings.collectAsState()
    val on = settings.frameText(instance.id)
    val target = translationTargetLanguage(LocalConfiguration.current.locales[0])
    val language = settings.sourceLanguage(ProviderTextSource(instance.service, instance.id))
    // The shared translator (and ML Kit) is created only once this is on.
    val availabilityFlow = remember(on) {
        if (on) ProviderTextTranslation.translator(context).availability
        else MutableStateFlow<TranslationAvailability>(TranslationAvailability.Idle)
    }
    val availability by availabilityFlow.collectAsState()
    LaunchedEffect(on, target, language) {
        if (on && target != null && !language.auto) ProviderTextTranslation.translator(context).prepare(listOf(language.tag), target)
    }
    Column {
        SettingsSection(settingsText(Line.TextInVideo), settingsText(Line.TextInVideoHelp))
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).tvFocusIndicator()
            .toggleable(on, enabled = enabled, role = Role.Checkbox) { value ->
                val ids = instances.map { it.id }.toSet()
                ProviderTextTranslation.update(context) { it.withFrameText(instance, value, ids) }
            }, verticalAlignment = Alignment.CenterVertically) {
            Checkbox(on, onCheckedChange = null, enabled = enabled)
            Text(settingsText(Line.TranslateTextInVideo), Modifier.padding(start = 8.dp))
        }
        Text(settingsText(Line.TextInVideoStatus(on, target != null, availability)), style = MaterialTheme.typography.bodySmall)
    }
}

// A line of the translation settings, in the shared core's words (#1383).
private fun settingsText(line: Line) = translationSettingsText(line).render()
