package net.fstab.tachiai.feature.licenses

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusProperties
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.input.key.KeyEventType
import androidx.compose.ui.input.key.key
import androidx.compose.ui.input.key.onPreviewKeyEvent
import androidx.compose.ui.input.key.type
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import net.fstab.tachiai.BuildConfig
import net.fstab.tachiai.core.LicensesLine
import net.fstab.tachiai.core.SettingsLine
import net.fstab.tachiai.core.settingsText
import net.fstab.tachiai.core.licensesText
import net.fstab.tachiai.core.render
import net.fstab.tachiai.feature.presentation.LocalTelevision
import net.fstab.tachiai.feature.presentation.PageHeading
import net.fstab.tachiai.feature.presentation.TachiaiPrototypeTheme
import net.fstab.tachiai.feature.presentation.tvFocusGroup
import net.fstab.tachiai.feature.presentation.tvFocusIndicator

// #879: the notices of everything this build ships, reached from the streams
// screen's More options menu. Its words come from the shared core (#1382).
private fun LicensesLine.text(): String = licensesText(this).render()

class OpenSourceLicensesActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent { TachiaiPrototypeTheme {
            OpenSourceLicensesScreen(correspondingSourceUrl(BuildConfig.RELEASE_NUMBER, BuildConfig.SOURCE_COMMIT),
                listAssets = { assets.list(it) },
                readAsset = { path -> assets.open(path).use { it.readBytes() } }, onBack = ::finish)
        } }
    }
}

@Composable
internal fun OpenSourceLicensesScreen(correspondingSource: String?, listAssets: (String) -> Array<String>?,
    readAsset: (String) -> ByteArray, onBack: () -> Unit) {
    var openLabel by rememberSaveable { mutableStateOf<String?>(null) }
    var openPath by rememberSaveable { mutableStateOf<String?>(null) }
    val list = rememberLazyListState()
    val label = openLabel
    val path = openPath
    if (label != null && path != null) {
        BackHandler { openLabel = null; openPath = null }
        LicenseText(label, path, readAsset) { openLabel = null; openPath = null }
    } else LicenseList(correspondingSource, listAssets, list, onBack) { openLabel = it.label; openPath = it.path }
}

@Composable
private fun LicenseList(correspondingSource: String?, listAssets: (String) -> Array<String>?, list: LazyListState,
    onBack: () -> Unit, onOpen: (LicenseEntry) -> Unit) {
    // Read off the main thread: the generated Rust tree has many directories.
    val groups by produceState<Result<List<LicenseGroup>>?>(null) {
        value = withContext(Dispatchers.IO) { runCatching { enumerateLicenses(listAssets) } }
    }
    LazyColumn(Modifier.fillMaxSize().safeDrawingPadding().tvFocusGroup(groups != null, groups?.isSuccess),
        state = list, contentPadding = PaddingValues(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        item(key = "heading") { PageHeading(LicensesLine.Title.text(), onBack, backDescription = settingsText(SettingsLine.BackToStreams).render()) }
        item(key = "tachiai") { Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            SectionHeading(LicensesLine.Tachiai.text())
            Text(LicensesLine.TachiaiLicensed.text())
        } }
        items(TACHIAI_LICENSES, key = { "tachiai:${it.path}" }) { LicenseEntryRow(it, onOpen) }
        item(key = "source") { Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Spacer(Modifier.height(8.dp))
            SectionHeading(LicensesLine.SourceCode.text())
            // Plain selectable text: the screen adds no outbound link handling.
            SelectionContainer(selectionModifier()) { Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(LicensesLine.SourceCodeAt(SOURCE_CODE_URL).text())
                correspondingSource?.let { Text(LicensesLine.CorrespondingSource(it).text()) }
            } }
            Spacer(Modifier.height(8.dp))
            SectionHeading(LicensesLine.ThirdPartyNotices.text())
        } }
        groups?.onFailure { item(key = "failure") { Text(LicensesLine.NoticesUnreadable.text()) } }
        groups?.getOrNull()?.forEach { group ->
            item(key = "group:${group.root}") {
                Text(group.root, Modifier.padding(top = 8.dp).semantics { heading() },
                    style = MaterialTheme.typography.titleSmall)
            }
            items(group.entries, key = { "entry:${it.path}" }) { LicenseEntryRow(it, onOpen) }
        }
    }
}

// Selection is by touch or pointer. On TV the container's own focus target would
// be an invisible remote stop, so remote focus skips it.
@Composable
private fun selectionModifier(): Modifier =
    if (LocalTelevision.current) Modifier.focusProperties { canFocus = false } else Modifier

@Composable
private fun SectionHeading(text: String) {
    Text(text, Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium)
}

@Composable
private fun LicenseEntryRow(entry: LicenseEntry, onOpen: (LicenseEntry) -> Unit) {
    Text(entry.label, Modifier.fillMaxWidth().tvFocusIndicator().clickable(role = Role.Button) { onOpen(entry) }
        .padding(horizontal = 12.dp, vertical = 12.dp), color = MaterialTheme.colorScheme.primary)
}

@Composable
private fun LicenseText(label: String, path: String, readAsset: (String) -> ByteArray, onBack: () -> Unit) {
    val lines by produceState<Result<List<String>>?>(null, path) {
        value = withContext(Dispatchers.IO) { runCatching { licenseLines(readAsset(path)) } }
    }
    val television = LocalTelevision.current
    val text = remember { FocusRequester() }
    val scroll = rememberLazyListState()
    val scope = rememberCoroutineScope()
    val loaded = lines?.getOrNull()
    // TV: once the text is read, focus moves from Back onto the text block.
    LaunchedEffect(television && loaded != null) {
        if (television && loaded != null) { withFrameNanos { }; runCatching { text.requestFocus() } }
    }
    Column(Modifier.fillMaxSize().safeDrawingPadding().tvFocusGroup(lines != null, path).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)) {
        PageHeading(label, onBack, backDescription = LicensesLine.BackToLicenses.text())
        lines?.onFailure { Text(LicensesLine.NoticeUnreadable.text()) }
        if (loaded != null) {
            // TV: the text block is one focus stop that D-pad up/down scrolls a
            // page at a time; up at the top moves focus on to the Back button.
            val remote = if (television) Modifier.onPreviewKeyEvent { event ->
                if (event.type != KeyEventType.KeyDown) return@onPreviewKeyEvent false
                val page = (scroll.layoutInfo.viewportSize.height * 0.8f).coerceAtLeast(1f)
                when (event.key) {
                    Key.DirectionDown -> { scope.launch { scroll.scrollBy(page) }; true }
                    Key.DirectionUp -> scroll.canScrollBackward.also { if (it) scope.launch { scroll.scrollBy(-page) } }
                    else -> false
                }
            }.tvFocusIndicator().focusRequester(text).focusable() else Modifier
            Box(Modifier.weight(1f).fillMaxWidth().testTag("License text").then(remote)) {
                SelectionContainer(selectionModifier()) {
                    LazyColumn(Modifier.fillMaxSize().padding(4.dp), state = scroll) {
                        items(loaded) { line ->
                            Text(line, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace)
                        }
                    }
                }
            }
        }
    }
}
