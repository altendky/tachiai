import type { CatalogResourceKey, PickerAssignmentEvent, PickerAssignments, PickerCapabilities, PickerEpisode, PickerSelection,
  PickerSelectionFailure, PickerSlot, PickerStatus, PlaybackKind, PlaybackNotice, StreamAvailability } from '../../../build/core/web/tachiai_core_web.js';
import type { AppChoice, AppConfig, AppEpisodeChoice, AppResource, AppService, AppSide } from './app-config';
import { renderText } from './core-text';
import type { AbemaAccountTextCore } from './app-abema-account-desktop';

// The picker's rules come from the shared core (#991), as on Android
// (PickerCore.kt): how a choice changes a feed, what a removed stream leaves,
// which configured streams play and how a collection plays its chosen
// episode, why a selection cannot play and whether Watch is allowed. This
// maps the web's setup onto the core's values; the picker keeps its UI and
// saved setup, and shows the core's English (conformance/picker pins `text`).
type Core = typeof import('../../../build/core/web/tachiai_core_web.js');
// With the English the picker and Watch show: its status lines; the startup
// status, route Status line and pane notices of a starting viewer; and
// cleanup recovery's category, code and English; and Find streams, Episodes
// and playback notices (Android's StreamManagementScreen, CollectionEpisodes
// and PrototypeActivity).
export type PickerCore = Pick<Core, 'pickerAssignmentsApply' | 'pickerSelection' | 'pickerStatus' | 'pickerPlayback' | 'pickerPlaybackKind' | 'pickerCollectionEpisodes' |
  'pickerStatusLines' | 'pickerMessages' | 'pickerPlaybackBlock' | 'pickerRecoveryBody' | 'pickerStreamRow' | 'collectionEpisodesLines' | 'playbackLimits' | 'viewerSourceLabel' | 'configuredStreamRemoved' | 'routeStartupStatusText' | 'routeStatusLineText' | 'routeNoticeText' |
  'catalogDuration' | 'catalogDurationText' | 'cleanupRecovery' | 'cleanupRecoveryCode' | 'cleanupRecoveryText' | 'catalogFailureNotice' | 'catalogFailureText' |
  'catalogMetadataRefreshText' | 'catalogNoticeText' | 'playbackNoticeText' | 'playbackStoppedText' | 'viewerStopNotice' | 'watchBackground' | 'watchNavigation' |
  'pickerLiveApply' | 'pickerLiveLookup' | 'catalogLinkNotice' | 'pickerLiveStatusText' | 'twitchLiveBatches' | 'collectionEpisodesApply' | 'collectionEpisodesFooter' |
  'replayLengthNext' | 'replayLengthAccepted' | 'replayLengthFinish' | 'replayLengthLimits' |
  'licensesText' | 'appShellText' | 'desktopUpdateText' | 'licenseSource' | 'licenseFile' | 'licenseLabel' | 'licenseGroups' | 'correspondingSourceUrl' |
  'collectionEpisodesFooterText' | 'abemaChannelLookupId' | 'pickerText' | 'providerInlineName' | 'configuredStreamDisplayTitle' | 'settingsText' | 'routeSettingsText' | 'routeSetupUrl' | 'accountActionsPendingText' | 'catalogEntryDetailsText'> & AbemaAccountTextCore;
export type { PickerAssignmentEvent, PickerCapabilities, PickerSelection, PickerSelectionFailure, PickerStatus, PlaybackNotice };

let loading: Promise<PickerCore> | undefined;
export function loadPickerCore(): Promise<PickerCore> {
  return loading ??= (async () => {
    const core: Core = await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
    await core.default(); return core;
  })();
}

// The picker's status lines below its feeds, in order, in the core's English.
export const pickerStatusLines = (core: PickerCore, status: PickerStatus): string[] =>
  core.pickerStatusLines(status).map(line => renderText(line));

// A public resource's full identity: its provider is its instance's service.
export const pickerKey = (service: string, resource: AppResource): CatalogResourceKey =>
  ({ provider: service, kind: resource.kind, identity: resource.identity, intent: resource.intent });
const resource = (key: CatalogResourceKey): AppResource => ({ kind: key.kind, identity: key.identity, intent: key.intent as AppResource['intent'] });

// In configuredSources' order.
export const pickerStreams = (config: AppConfig) => config.providers.flatMap(provider => provider.streams.map(stream => ({ id: stream.id, instance: provider.id,
  resource: pickerKey(provider.service, stream.resource), availability: stream.availability.toLowerCase() as StreamAvailability })));
const instances = (config: AppConfig) => config.providers.map(provider => ({ id: provider.id, provider: provider.service, routeChosen: provider.routes.length > 0 }));
// An episode's provider is the service of the instance its feed names; a
// feed whose instance is gone is emptied or refused before it is compared.
const service = (config: AppConfig, choice: AppChoice) => config.providers.find(provider => provider.id === choice.instanceId)?.service ?? '';
const episode = (provider: string, value: AppEpisodeChoice): PickerEpisode =>
  ({ collection: pickerKey(provider, value.collection), episode: pickerKey(provider, value.episode), title: value.title });
const slot = (config: AppConfig, choice: AppChoice | null): PickerSlot | null => choice &&
  { choice: { stream: choice.itemId, instance: choice.instanceId }, episode: choice.episode ? episode(service(config, choice), choice.episode) : null };
const assignments = (config: AppConfig): PickerAssignments => ({ a: slot(config, config.assignments.A), b: slot(config, config.assignments.B) });
// A choice without an episode keeps its two-field form.
const choice = (value: PickerSlot | null): AppChoice | null => value && { itemId: value.choice.stream, instanceId: value.choice.instance,
  ...(value.episode ? { episode: { collection: resource(value.episode.collection), episode: resource(value.episode.episode), title: value.episode.title } } : {}) };
const side = (value: AppSide) => value === 'A' ? 'a' as const : 'b' as const;

// Checking or unchecking a configured stream for one feed.
export const pickerAssign = (feed: AppSide, item: AppChoice, checked: boolean): PickerAssignmentEvent =>
  ({ kind: 'assign', side: side(feed), choice: { stream: item.itemId, instance: item.instanceId }, checked });
// Checking or unchecking one episode of a collection stream (of an
// instance of `provider`) for one feed.
export const pickerAssignEpisode = (provider: AppService, feed: AppSide, item: AppChoice, value: AppEpisodeChoice, checked: boolean): PickerAssignmentEvent =>
  ({ kind: 'assignEpisode', side: side(feed), choice: { stream: item.itemId, instance: item.instanceId }, episode: episode(provider, value), checked });
// The setup was read: a removed stream empties its feed, and an episode
// stays only while its stream still holds that collection.
export const pickerSetupRead = (config: AppConfig): PickerAssignmentEvent => ({ kind: 'setupRead', streams: pickerStreams(config) });

// The setup with an event applied to its A/B choices, and whether they changed.
export function pickerApply(core: PickerCore, config: AppConfig, event: PickerAssignmentEvent): { config: AppConfig; changed: boolean } {
  const applied = core.pickerAssignmentsApply(assignments(config), [event]);
  if (applied.outcomes[0] !== 'changed') return { config, changed: false };
  return { config: { ...config, assignments: { A: choice(applied.state.a), B: choice(applied.state.b) } }, changed: true };
}

// Whether the feeds play, or why not. A ready feed names its stream by its
// index in configuredSources(config).
export const pickerSelection = (core: PickerCore, config: AppConfig, capabilities: PickerCapabilities): PickerSelection =>
  core.pickerSelection(assignments(config), pickerStreams(config), instances(config), capabilities);

// Whether a saved collection offers episode choice (an ABEMA series or exact season).
export const pickerCollectionEpisodes = (core: PickerCore, service: AppService, value: AppResource) =>
  core.pickerCollectionEpisodes(pickerKey(service, value));
// Whether an identity selects a provider path this app plays.
export const pickerPlayable = (core: PickerCore, service: AppService, value: AppResource) => core.pickerPlayback(pickerKey(service, value)) !== null;
// Whether a playable stream plays live or a replay, as Android's
// PickerFeed.kind (#1497): an exact ABEMA broadcast (slot) is a replay.
// Undefined when no provider path plays it.
export const pickerPlaybackKind = (core: PickerCore, service: AppService, value: AppResource): PlaybackKind | undefined => {
  const playback = core.pickerPlayback(pickerKey(service, value));
  return playback === null ? undefined : core.pickerPlaybackKind(playback);
};
