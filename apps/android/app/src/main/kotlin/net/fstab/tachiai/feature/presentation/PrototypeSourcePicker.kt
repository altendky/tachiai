package net.fstab.tachiai.feature.presentation

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.ScrollState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import net.fstab.tachiai.feature.presentation.RemoteButton as Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import net.fstab.tachiai.feature.presentation.RemoteDropdownMenuItem as DropdownMenuItem
import net.fstab.tachiai.feature.presentation.RemoteIconButton as IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.unit.dp
import net.fstab.tachiai.presentation.PrototypeService
import net.fstab.tachiai.presentation.PrototypeSlot
import net.fstab.tachiai.presentation.ProviderInstance
import net.fstab.tachiai.presentation.defaultProviderInstances
import net.fstab.tachiai.model.providerIsServiceDefault
import net.fstab.tachiai.presentation.model
import net.fstab.tachiai.presentation.ConfiguredFeedChoice
import net.fstab.tachiai.presentation.ConfiguredFeedAssignments
import net.fstab.tachiai.presentation.ConfiguredSource
import net.fstab.tachiai.presentation.ConfiguredPrototypeSelectionResult
import net.fstab.tachiai.presentation.ConfiguredPrototypeSelectionFailure
import net.fstab.tachiai.presentation.encodeConfiguredFeedChoice
import net.fstab.tachiai.presentation.ConfiguredEpisodeChoice
import net.fstab.tachiai.presentation.collectionEpisodesAvailable
import net.fstab.tachiai.presentation.collectionEpisodesSupported
import net.fstab.tachiai.presentation.decodeConfiguredFeedAssignments
import androidx.activity.compose.BackHandler
import net.fstab.tachiai.presentation.decodeConfiguredFeedChoice
import net.fstab.tachiai.presentation.resolveConfiguredPrototypeSelection
import net.fstab.tachiai.presentation.core
import net.fstab.tachiai.presentation.native
import net.fstab.tachiai.core.PickerLiveStatus
import net.fstab.tachiai.core.PickerStatus
import net.fstab.tachiai.core.pickerStatus
import net.fstab.tachiai.presentation.configuredSourceDisplayTitle
import net.fstab.tachiai.presentation.providerDisplayNames
import net.fstab.tachiai.presentation.ProviderTextSource
import net.fstab.tachiai.presentation.configuredSourceTextSource
import net.fstab.tachiai.presentation.providerTextSource
import net.fstab.tachiai.provider.catalog.CatalogAvailability
import net.fstab.tachiai.provider.catalog.CatalogIntent
import net.fstab.tachiai.provider.catalog.formatCatalogDuration
import net.fstab.tachiai.core.pickerSelectionFailureText
import net.fstab.tachiai.core.render
import net.fstab.tachiai.core.PickerLine
import net.fstab.tachiai.core.AndroidLine
import net.fstab.tachiai.core.StreamAvailability
import net.fstab.tachiai.core.SettingsLine
import net.fstab.tachiai.feature.connections.render
import net.fstab.tachiai.core.CollectionEpisodesFooter
import net.fstab.tachiai.core.collectionEpisodesFooter
import net.fstab.tachiai.core.collectionEpisodesFooterText
import net.fstab.tachiai.core.CatalogNotice
import net.fstab.tachiai.core.catalogNoticeText
import net.fstab.tachiai.core.pickerStatusLines as corePickerStatusLines

@Composable
internal fun PrototypeSourcePicker(message: String?, onConnections: (() -> Unit)? = null,
    providerInstances: List<ProviderInstance> = defaultProviderInstances(),
    configuredSources: List<ConfiguredSource> = emptyList(), setupReady: Boolean = true,
    initialAssignments: ConfiguredFeedAssignments = ConfiguredFeedAssignments(null, null),
    onAssignmentsChanged: (ConfiguredFeedAssignments) -> Unit = {},
    onProviders: (() -> Unit)? = null,
    onDeveloperTools: (() -> Unit)? = null,
    onScreenSharing: ((ScreenSharingTarget) -> Boolean)? = null,
    onOpenSourceLicenses: () -> Unit = {},
    obsoleteSetup: Boolean = false, onResetStreamSettings: () -> Unit = {},
    playbackAvailable: Boolean = true, recoveryMessage: String? = null, onRecovery: (() -> Unit)? = null,
    assignmentRestoreGeneration: Long = 0,
    episodes: CollectionEpisodes? = null,
    // A Twitch channel's live status, checked when the picker opens (#1223);
    // null shows the stream's saved availability.
    liveStatus: (ConfiguredSource) -> PickerLiveStatus? = { null },
    // Watch is starting: Back goes to the Activity's "Stop playback?" (#772).
    startingPlayback: Boolean = false,
    // False until saved setup is first read: the streams list and its messages
    // would describe an empty setup that is only still loading (#784).
    setupLoaded: Boolean = true,
    // The viewer is in front of this kept composition (#790). Covering and
    // uncovering each start the picker's own state over, as a new picker did.
    // The count of covers keeps that reset even if no frame saw it covered.
    covered: Boolean = false, covers: Long = 0,
    onWatch: (ConfiguredFeedAssignments) -> Unit) {
    var a by rememberSaveable(assignmentRestoreGeneration, covered, covers) { mutableStateOf<String?>(encodeConfiguredFeedChoice(initialAssignments.a)) }
    var b by rememberSaveable(assignmentRestoreGeneration, covered, covers) { mutableStateOf<String?>(encodeConfiguredFeedChoice(initialAssignments.b)) }
    var aEpisode by rememberSaveable(assignmentRestoreGeneration, covered, covers) { mutableStateOf<String?>(initialAssignments.aEpisode?.encode()) }
    var bEpisode by rememberSaveable(assignmentRestoreGeneration, covered, covers) { mutableStateOf<String?>(initialAssignments.bEpisode?.encode()) }
    // The collection item whose Episodes page is open, as its encoded choice.
    // Covering closes the page, so its loads and Back stop behind the viewer.
    var browsing by rememberSaveable(covered, covers) { mutableStateOf<String?>(null) }
    var moreExpanded by rememberSaveable(covered, covers) { mutableStateOf(false) }
    var sharingSetupOpen by rememberSaveable(covered, covers) { mutableStateOf(false) }
    // Consecutive A/B callbacks can precede recomposition; read current saved
    // state rather than replacing the other slot from a rendered snapshot.
    fun current() = decodeConfiguredFeedAssignments(a, b, aEpisode, bEpisode)
    val assignments = current()
    val resolved = resolveConfiguredPrototypeSelection(assignments, configuredSources, providerInstances,
        allowCollectionEpisodes = collectionEpisodesAvailable && episodes != null)
    // Whether Watch is enabled and the status lines are the shared core's (#991).
    val status = pickerStatus((resolved as? ConfiguredPrototypeSelectionResult.Failure)?.reason?.core(),
        setupLoaded, setupReady, playbackAvailable)
    fun store(next: ConfiguredFeedAssignments) {
        a = encodeConfiguredFeedChoice(next.a); b = encodeConfiguredFeedChoice(next.b)
        aEpisode = next.aEpisode?.encode(); bEpisode = next.bEpisode?.encode()
        onAssignmentsChanged(next)
    }
    fun assign(slot: PrototypeSlot, choice: ConfiguredFeedChoice, checked: Boolean) = store(current().assign(slot, choice, checked))
    fun assignEpisode(slot: PrototypeSlot, choice: ConfiguredFeedChoice, episode: ConfiguredEpisodeChoice, checked: Boolean) =
        store(current().assignEpisode(slot, choice, episode, checked))
    val browsed = decodeConfiguredFeedChoice(browsing)?.resolve(configuredSources)
        ?.takeIf { episodes != null && collectionEpisodesSupported(it.entry.resource) }
    if (browsing != null && browsed == null) browsing = null
    // TV: Back returns focus to the collection's Episodes button.
    val episodesButtons = remember(covered, covers) { mutableMapOf<String, FocusRequester>() }
    var returnFocus by remember(covered, covers) { mutableStateOf<String?>(null) }
    fun closeEpisodes() { returnFocus = browsing; browsing = null }
    BackHandler(enabled = browsed != null && !startingPlayback && !covered) { closeEpisodes() }
    val televisionFocus = LocalTelevision.current
    LaunchedEffect(browsed == null, returnFocus) {
        val target = returnFocus
        if (browsed == null && target != null && televisionFocus) {
            returnFocus = null
            runCatching { episodesButtons[target.let { decodeConfiguredFeedChoice(it)?.itemId }]?.requestFocus() }
        }
    }
    // Recovery instructions must not consume the entire assignment viewport on
    // compact screens. Keep every blocked-picker control reachable by scrolling.
    val recoveryScroll = rememberSaveable(covered, covers, saver = ScrollState.Saver) { ScrollState(0) }
    val television = LocalTelevision.current
    val entry = remember { FocusRequester() }
    val firstAssignment = providerInstances.asSequence().flatMap { instance ->
        configuredSources.asSequence().filter { it.instanceId == instance.id }
    }.firstOrNull()
    val entryKind = when {
        onConnections != null -> "routes"
        onProviders != null && setupReady -> "providers"
        firstAssignment != null -> "assignment"
        else -> null
    }
    fun preferred(kind: String) = if (television && entryKind == kind) Modifier.focusRequester(entry) else Modifier
    // Uncovering adds a new TV focus group: no focus is restored from before the
    // viewer, and focus enters at the picker's entry as it does for a new picker.
    Column(Modifier.fillMaxSize().safeDrawingPadding().then(if (covered) Modifier
        else Modifier.tvFocusGroup(setupReady, configuredSources.map { it.id }, if (entryKind != null) entry else null))
        .then(if (onRecovery != null) Modifier.verticalScroll(recoveryScroll) else Modifier)
        .padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Text(PickerLine.Tachiai.render(), Modifier.weight(1f), style = MaterialTheme.typography.headlineSmall,
                color = MaterialTheme.colorScheme.primary, maxLines = 1)
            // Always shown: Open-source licenses is in every build (#879).
            Box {
                IconButton(onClick = { moreExpanded = true },
                    modifier = Modifier.semantics { contentDescription = PickerLine.MoreOptions.render() }) { Text("⋮") }
                DropdownMenu(expanded = moreExpanded, onDismissRequest = { moreExpanded = false }) {
                    onScreenSharing?.takeUnless { television }?.let {
                        DropdownMenuItem(text = { Text(AndroidLine.SCREEN_SHARING.render()) }, onClick = {
                            moreExpanded = false
                            sharingSetupOpen = true
                        })
                    }
                    onDeveloperTools?.let { action ->
                        DropdownMenuItem(text = { Text(PickerLine.DeveloperTools.render()) }, onClick = {
                            moreExpanded = false
                            action()
                        })
                    }
                    DropdownMenuItem(text = { Text(PickerLine.OpenSourceLicenses.render()) }, onClick = {
                        moreExpanded = false
                        onOpenSourceLicenses()
                    })
                }
            }
        }
        if (sharingSetupOpen && onScreenSharing != null) ScreenSharingSetupDialog(onScreenSharing) { sharingSetupOpen = false }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically) {
            onConnections?.let { action -> Button(onClick = action, modifier = preferred("routes"),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp)) { Text(SettingsLine.Routes.render()) } }
            onProviders?.let { action -> Button(onClick = action, enabled = setupReady, modifier = preferred("providers"),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp)) { Text(SettingsLine.Providers.render()) } }
            Box(Modifier.weight(1f), contentAlignment = Alignment.CenterEnd) {
                Button(onClick = { onWatch(current()) },
                    enabled = status.watch,
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 8.dp)) { Text(PickerLine.Watch.render()) }
            }
        }
        message?.let { Text(it) }
        if (onRecovery != null) Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically) {
            recoveryMessage?.let { Text(it, Modifier.weight(1f), style = MaterialTheme.typography.bodySmall) }
            Button(onClick = onRecovery) { Text(PickerLine.RecoveryOptions.render()) }
        } else recoveryMessage?.let { Text(it) }
        if (obsoleteSetup) Button(onClick = onResetStreamSettings) { Text(PickerLine.ResetStreamSettings.render()) }
        if (browsed != null && episodes != null) CollectionEpisodesPage(browsed, episodes, assignments, television,
            providerInstances.singleOrNull { it.id == browsed.instanceId }?.let { providerDisplayNames(it).inline },
            onBack = ::closeEpisodes, onAssign = ::assignEpisode,
            // The recovery layout already scrolls the whole picker.
            scroll = onRecovery == null, modifier = if (onRecovery != null) Modifier else Modifier.weight(1f))
        else if (setupLoaded) Column(if (onRecovery != null) Modifier else Modifier.weight(1f)
            .verticalScroll(rememberSaveable(covered, covers, saver = ScrollState.Saver) { ScrollState(0) }),
            verticalArrangement = Arrangement.spacedBy(12.dp)) {
            providerInstances.forEach { instance ->
                val providerName = providerDisplayNames(instance).inline
                val service = instance.service
                val items = configuredSources.filter { it.instanceId == instance.id }
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Row(Modifier.fillMaxWidth().padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(providerName, Modifier.weight(1f).semantics { heading() },
                            style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        if (setupReady) Text(instance.setup.title, Modifier.weight(1f),
                            style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        for (slot in PrototypeSlot.entries) {
                            val selectedChoice = if (slot == PrototypeSlot.A) assignments.a else assignments.b
                            val selected = selectedChoice?.instanceId == instance.id && selectedChoice.resolve(items) != null
                            Box(Modifier.width(if (television) 72.dp else 48.dp).height(48.dp).clearAndSetSemantics {
                                contentDescription = (if (selected) PickerLine.FeedSelected(providerName, slot.name)
                                    else PickerLine.FeedNotSelected(providerName, slot.name)).render()
                            }, contentAlignment = Alignment.Center) {
                                if (television) Text(PickerLine.FeedSlot(slot.name).render(), style = MaterialTheme.typography.labelLarge)
                                else if (selected) Box(Modifier.size(18.dp).border(1.dp, MaterialTheme.colorScheme.outline,
                                    RoundedCornerShape(4.dp)), contentAlignment = Alignment.Center) {
                                    Text(PickerLine.FeedSelectedMark.render(), color = MaterialTheme.colorScheme.outline, style = MaterialTheme.typography.labelSmall)
                                }
                            }
                        }
                    }
                    if (items.isEmpty()) Text(PickerLine.NoConfiguredStreams.render(),
                        Modifier.padding(start = 24.dp), style = MaterialTheme.typography.bodySmall)
                    items.forEach { source ->
                        val feedChoice = source.choice
                        val textSource = ProviderTextSource(service, instance.id)
                        val shownTitle = providerText(configuredSourceDisplayTitle(source), configuredSourceTextSource(source))
                        Row(Modifier.fillMaxWidth().padding(start = 24.dp)
                            .background(MaterialTheme.colorScheme.surfaceVariant, RoundedCornerShape(12.dp))
                            .padding(start = 12.dp, top = 4.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Text(shownTitle, style = MaterialTheme.typography.titleMedium)
                                val choosable = episodes != null && collectionEpisodesSupported(source.entry.resource)
                                if (choosable) PrototypeSlot.entries.mapNotNull { slot ->
                                    assignments.episode(slot)?.takeIf { assignments.choice(slot) == feedChoice }?.let { slot to it }
                                }.map { (slot, choice) -> PickerLine.ChosenEpisode(slot.name, catalogTitle(choice.episode, choice.title, textSource)).render() }.ifEmpty { listOf(PickerLine.ChooseEpisode.render()) }.forEach {
                                    Text(it, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                } else if (source.entry.resource.intent == CatalogIntent.COLLECTION)
                                    Text(PickerLine.ChooseStreamInProviders.render(), style = MaterialTheme.typography.bodySmall)
                                else {
                                    // A Twitch channel's live status, checked now (#1223);
                                    // otherwise known availability.
                                    val live = liveStatus(source)
                                    if (live != null) Text(pickerLiveStatusLabel(live), style = MaterialTheme.typography.bodySmall)
                                    else if (source.entry.availability != CatalogAvailability.UNKNOWN)
                                        Text(PickerLine.Availability(StreamAvailability.valueOf(source.entry.availability.name)).render(),
                                            style = MaterialTheme.typography.bodySmall)
                                }
                            }
                            if (episodes != null && collectionEpisodesSupported(source.entry.resource)) {
                                val requester = remember(source.id) { FocusRequester() }
                                episodesButtons[source.id] = requester
                                androidx.compose.material3.TextButton(onClick = { browsing = encodeConfiguredFeedChoice(feedChoice) },
                                    modifier = Modifier.focusRequester(requester).tvFocusIndicator()) { Text(PickerLine.Episodes.render()) }
                            }
                            for (slot in PrototypeSlot.entries) {
                                val checked = (if (slot == PrototypeSlot.A) assignments.a else assignments.b) == feedChoice
                                val assignmentModifier = Modifier.width(if (television) 72.dp else 48.dp).height(48.dp).semantics {
                                    contentDescription = if (providerIsServiceDefault(instance.id, service.model(), instance.customName))
                                        PickerLine.Assign(shownTitle, slot.name).render()
                                    else PickerLine.AssignUsing(shownTitle, providerName, slot.name).render()
                                    if (television) selected = checked
                                }
                                if (television) androidx.compose.material3.OutlinedButton(
                                    onClick = { assign(slot, feedChoice, !checked) },
                                    modifier = assignmentModifier.then(if (source == firstAssignment && slot == PrototypeSlot.A)
                                        preferred("assignment") else Modifier).tvFocusIndicator(),
                                    contentPadding = PaddingValues(4.dp),
                                    colors = androidx.compose.material3.ButtonDefaults.outlinedButtonColors(
                                        containerColor = if (checked) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.surfaceVariant,
                                        contentColor = if (checked) MaterialTheme.colorScheme.onPrimary else MaterialTheme.colorScheme.onSurface)) {
                                    Text(PickerLine.FeedButton(slot.name, checked).render())
                                } else Checkbox(checked = checked,
                                    onCheckedChange = { assign(slot, feedChoice, it) },
                                    modifier = assignmentModifier)
                            }
                        }
                    }
                }
            }
        }
        pickerStatusLines(status).forEach { Text(it) }
    }
}

// Why a selection cannot play, in the core's English.
internal fun configuredSelectionMessage(reason: ConfiguredPrototypeSelectionFailure): String =
    pickerSelectionFailureText(reason.core()).render()

// The picker's status lines below its feeds, in order.
internal fun pickerStatusLines(status: PickerStatus): List<String> = corePickerStatusLines(status).map { it.render() }

// Episodes of one saved collection, newest first, with the same A/B controls as
// configured items. Choosing assigns that exact episode under the collection
// item; nothing is added to the configured list (#550). A collection with
// provider episode groups shows them as tabs in the provider's order, and
// broadcasts listed with its videos are chosen the same way (#622).
@Composable
private fun CollectionEpisodesPage(source: ConfiguredSource, episodes: CollectionEpisodes,
    assignments: ConfiguredFeedAssignments, television: Boolean, providerName: String?,
    onBack: () -> Unit, onAssign: (PrototypeSlot, ConfiguredFeedChoice, ConfiguredEpisodeChoice, Boolean) -> Unit,
    scroll: Boolean, modifier: Modifier) {
    val state = episodes.state(source)
    val textSource = providerTextSource(source.entry.resource.providerId, source.instanceId)
    val back = remember { FocusRequester() }
    val footerFocus = remember { FocusRequester() }
    val lastRow = remember { FocusRequester() }
    var footerFocused by remember { mutableStateOf(false) }
    LaunchedEffect(source.id, source.instanceId) {
        if (!state.loaded && !state.loading) episodes.load(source, more = false)
        if (television) runCatching { back.requestFocus() }
    }
    // Replay lengths load in the background only while this page is shown (#672).
    DisposableEffect(source.id, source.instanceId) {
        episodes.shown(source, true)
        onDispose { episodes.shown(source, false) }
    }
    // The footer button, by the shared core's rule (#991). TV: it stays while
    // loading so focus is kept; if it goes away after the last page, focus
    // moves to the last episode row.
    val footer = collectionEpisodesFooter(state.loading, state.failure != null, state.more, state.entries.isNotEmpty())
    val footerShown = footer != null
    LaunchedEffect(footerShown, state.entries.size) {
        if (television && footerFocused && !footerShown) runCatching { lastRow.requestFocus() }
    }
    Column(if (scroll) modifier.verticalScroll(rememberScrollState()) else modifier, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Button(onClick = onBack, modifier = Modifier.focusRequester(back)) { Text(PickerLine.Back.render()) }
            Column(Modifier.weight(1f)) {
                Text(providerText(configuredSourceDisplayTitle(source), configuredSourceTextSource(source)), Modifier.semantics { heading() },
                    style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(PickerLine.EpisodeSubtitle(providerName).render(),
                    style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        if (state.groups.isNotEmpty()) {
            val selected = state.groups.indexOfFirst { it.id == state.group }
            RemoteTabRow(selected) {
                state.groups.forEach { group ->
                    RemoteTab(selected = group.id == state.group, onClick = { episodes.selectGroup(source, group.id) },
                        text = { Text(providerText(group.title, textSource), maxLines = 1) })
                }
            }
        }
        state.entries.forEachIndexed { index, entry ->
            val episode = ConfiguredEpisodeChoice.of(source.entry.resource, entry)
            val shownTitle = catalogTitle(entry.resource, entry.title, textSource)
            Row(Modifier.fillMaxWidth().padding(start = 12.dp)
                .background(MaterialTheme.colorScheme.surfaceVariant, RoundedCornerShape(12.dp))
                .padding(start = 12.dp, top = 4.dp, bottom = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(shownTitle, style = MaterialTheme.typography.titleMedium)
                    entry.durationSeconds?.let { Text(formatCatalogDuration(it), style = MaterialTheme.typography.bodySmall) }
                }
                // A child Tachiai cannot play is listed without A/B controls.
                if (episode != null) for (slot in PrototypeSlot.entries) {
                    // Identity only: a provider retitle keeps the row checked.
                    val checked = assignments.choice(slot) == source.choice && assignments.episode(slot)?.sameEpisode(episode) == true
                    val assignmentModifier = Modifier.width(if (television) 72.dp else 48.dp).height(48.dp)
                        .then(if (index == state.entries.lastIndex && slot == PrototypeSlot.A) Modifier.focusRequester(lastRow) else Modifier)
                        .semantics {
                        contentDescription = PickerLine.Assign(shownTitle, slot.name).render()
                        if (television) selected = checked
                    }
                    if (television) androidx.compose.material3.OutlinedButton(
                        onClick = { onAssign(slot, source.choice, episode, !checked) },
                        modifier = assignmentModifier.tvFocusIndicator(), contentPadding = PaddingValues(4.dp),
                        colors = androidx.compose.material3.ButtonDefaults.outlinedButtonColors(
                            containerColor = if (checked) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.surfaceVariant,
                            contentColor = if (checked) MaterialTheme.colorScheme.onPrimary else MaterialTheme.colorScheme.onSurface)) {
                        Text(PickerLine.FeedButton(slot.name, checked).render())
                    } else Checkbox(checked = checked, onCheckedChange = { onAssign(slot, source.choice, episode, it) },
                        modifier = assignmentModifier)
                }
            }
        }
        state.status?.takeIf { state.loading }?.let { Text(it) }
        state.failure?.takeUnless { state.loading }?.let { Text(it) }
        if (state.loaded && !state.loading && state.failure == null && state.entries.isEmpty()) Text(catalogNoticeText(CatalogNotice.NO_EPISODES).render())
        if (footer != null) {
            // One button whose action follows the state; clicks while loading are ignored.
            Button(onClick = {
                when (footer) {
                    CollectionEpisodesFooter.RETRY -> episodes.load(source, more = false)
                    CollectionEpisodesFooter.MORE -> episodes.load(source, more = true)
                    CollectionEpisodesFooter.LOADING, CollectionEpisodesFooter.LOADING_MORE -> Unit
                }
            }, modifier = Modifier.focusRequester(footerFocus).onFocusChanged { footerFocused = it.isFocused }) {
                Text(collectionEpisodesFooterText(footer).render())
            }
        }
    }
}
