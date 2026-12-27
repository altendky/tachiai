package net.fstab.tachiai.presentation

import java.util.Locale
import net.fstab.tachiai.core.CatalogResourceKey
import net.fstab.tachiai.core.FeedSide
import net.fstab.tachiai.core.PickerAssignmentEvent
import net.fstab.tachiai.core.PickerAssignmentOutcome
import net.fstab.tachiai.core.PickerAssignments
import net.fstab.tachiai.core.PickerCapabilities
import net.fstab.tachiai.core.PickerChoice
import net.fstab.tachiai.core.PickerEpisode
import net.fstab.tachiai.core.PickerFeed
import net.fstab.tachiai.core.PickerInstance
import net.fstab.tachiai.core.PickerPlayback
import net.fstab.tachiai.core.PickerSelection
import net.fstab.tachiai.core.PickerSelectionFailure
import net.fstab.tachiai.core.PickerSlot
import net.fstab.tachiai.core.PickerStream
import net.fstab.tachiai.core.PlaybackKind
import net.fstab.tachiai.core.StreamAvailability
import net.fstab.tachiai.core.pickerAssignmentsApply
import net.fstab.tachiai.core.pickerPlayback
import net.fstab.tachiai.core.pickerPlaybackKind
import net.fstab.tachiai.core.pickerPlaybackProvider
import net.fstab.tachiai.feature.connections.prototype
import net.fstab.tachiai.model.serviceFromToken
import net.fstab.tachiai.core.pickerSelection as corePickerSelection
import net.fstab.tachiai.provider.catalog.CatalogIntent
import net.fstab.tachiai.provider.catalog.CatalogResource

// The picker's decisions live in the shared core (#991): how a choice changes
// a feed, what a removed stream leaves, which configured streams play and how
// a collection resolves to its chosen episode, why a selection cannot play and
// whether Watch is allowed. This file maps Android's values onto the core's;
// the picker keeps its UI, saved state and English (conformance/picker).

internal fun CatalogResource.coreKey() = CatalogResourceKey(providerId.value, kind, identity, intent.name)
private fun CatalogResourceKey.resource() = CatalogResource(ProviderId(provider), kind, identity, CatalogIntent.valueOf(intent))

// The provider path a configured identity plays through; syntax only.
internal fun CatalogResource.playback(): PickerPlayback? = pickerPlayback(coreKey())

private fun PrototypeSlot.side() = if (this == PrototypeSlot.A) FeedSide.A else FeedSide.B
private fun ConfiguredFeedChoice.core() = PickerChoice(itemId, instanceId)
private fun ConfiguredEpisodeChoice.core() = PickerEpisode(collection.coreKey(), episode.coreKey(), title)
private fun PickerEpisode.native() = ConfiguredEpisodeChoice(collection.resource(), episode.resource(), title)

private fun ConfiguredFeedAssignments.core() = PickerAssignments(
    a?.let { PickerSlot(it.core(), aEpisode?.core()) }, b?.let { PickerSlot(it.core(), bEpisode?.core()) })
private fun PickerAssignments.native() = ConfiguredFeedAssignments(
    a?.choice?.let { ConfiguredFeedChoice(it.stream, it.instance) }, b?.choice?.let { ConfiguredFeedChoice(it.stream, it.instance) },
    a?.episode?.native(), b?.episode?.native())

private fun ConfiguredSource.core() = PickerStream(id, instanceId, entry.resource.coreKey(),
    StreamAvailability.valueOf(entry.availability.name))
private fun ProviderInstance.core() = PickerInstance(id, service.name.lowercase(Locale.ROOT), setup.route != null)

internal fun ConfiguredFeedAssignments.pickerApply(event: PickerAssignmentEvent): ConfiguredFeedAssignments =
    pickerAssignmentsApply(core(), listOf(event)).let {
        if (it.outcomes.single() == PickerAssignmentOutcome.UNCHANGED) this else it.state.native()
    }

internal fun pickerAssign(slot: PrototypeSlot, choice: ConfiguredFeedChoice, checked: Boolean) =
    PickerAssignmentEvent.Assign(slot.side(), choice.core(), checked)

internal fun pickerAssignEpisode(slot: PrototypeSlot, choice: ConfiguredFeedChoice, episode: ConfiguredEpisodeChoice,
    checked: Boolean) = PickerAssignmentEvent.AssignEpisode(slot.side(), choice.core(), episode.core(), checked)

internal fun pickerSetupRead(sources: List<ConfiguredSource>) = PickerAssignmentEvent.SetupRead(sources.map { it.core() })

// The configured streams as the core's picker sees them, in order.
internal fun pickerStreams(sources: List<ConfiguredSource>): List<PickerStream> = sources.map { it.core() }

internal fun pickerSelection(assignments: ConfiguredFeedAssignments, sources: List<ConfiguredSource>,
    instances: List<ProviderInstance>, capabilities: PickerCapabilities): PickerSelection =
    corePickerSelection(assignments.core(), sources.map { it.core() }, instances.map { it.core() }, capabilities)

internal fun PickerSelectionFailure.native() = ConfiguredPrototypeSelectionFailure.valueOf(name)
internal fun ConfiguredPrototypeSelectionFailure.core() = PickerSelectionFailure.valueOf(name)

// A playback path's service and kind, by the shared core (#991).
internal fun PickerPlayback.service(): PrototypeService =
    checkNotNull(serviceFromToken(pickerPlaybackProvider(this))?.prototype())
internal fun PickerPlayback.kind(): PrototypePlaybackKind = pickerPlaybackKind(this).native()
private fun PlaybackKind.native() = if (this == PlaybackKind.LIVE) PrototypePlaybackKind.LIVE else PrototypePlaybackKind.REPLAY

internal fun PickerFeed.native(sources: List<ConfiguredSource>) = ConfiguredPlaybackFeed(sources[stream.toInt()].choice,
    resource.resource(), playback.service(), kind.native(), collection?.resource(), episodeTitle)
