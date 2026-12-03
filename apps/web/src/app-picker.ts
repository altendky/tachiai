import type { CatalogResourceKey, PickerAssignmentEvent, PickerAssignments, PickerCapabilities, PickerEpisode, PickerSelection,
  PickerSelectionFailure, PickerSlot, PickerStatus, StreamAvailability } from '../../../build/core/web/tachiai_core_web.js';
import type { AppChoice, AppConfig, AppEpisodeChoice, AppProvider, AppResource, AppService, AppSide, AppStream } from './app-config';

// The picker's rules come from the shared core (#991), as on Android
// (PickerCore.kt): how a choice changes a feed, what a removed stream leaves,
// which configured streams play and how a collection plays its chosen
// episode, why a selection cannot play and whether Watch is allowed. This
// maps the web's setup onto the core's values; the picker keeps its UI,
// saved setup and English (conformance/picker pins `text`).
type Core = typeof import('../../../build/core/web/tachiai_core_web.js');
export type PickerCore = Pick<Core, 'pickerAssignmentsApply' | 'pickerSelection' | 'pickerStatus' | 'pickerPlayback' | 'pickerCollectionEpisodes' |
  'pickerLegacyTwitchLive'>;
export type { PickerAssignmentEvent, PickerCapabilities, PickerSelection, PickerSelectionFailure, PickerStatus };

let loading: Promise<PickerCore> | undefined;
export function loadPickerCore(): Promise<PickerCore> {
  return loading ??= (async () => {
    const core: Core = await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
    await core.default(); return core;
  })();
}

// Android's picker English (PrototypeSourcePicker.kt), one per core reason,
// until the shared text catalog replaces this table.
export const PICKER_SELECTION_TEXT: Readonly<Record<PickerSelectionFailure, string>> = {
  missingChoice: 'Choose at least one configured stream before opening the viewer.',
  staleItem: 'A selected item was removed. Choose another configured stream.',
  staleInstance: 'A selected provider instance was removed. Choose another instance.',
  providerMismatch: 'A selected item does not belong to its provider. Review it in Providers.',
  routeRequired: 'Choose the selected provider\'s route in Providers before playback.',
  unavailable: 'A selected item is not available now. It stays configured for later.',
  collection: 'A collection is selected. Choose a playable item in Providers.',
  episodeRequired: 'Choose an episode for the selected collection with Episodes ›.',
  unsupported: 'Playback for a selected item is not supported yet. It stays configured.',
};
export const PICKER_SETUP_UNREAD_TEXT = 'Provider setup must be read successfully before playback.';
// The picker's status lines below its feeds, in order (Android's pickerStatusLines).
export const pickerStatusLines = (status: PickerStatus): string[] =>
  [status.selection === null ? undefined : PICKER_SELECTION_TEXT[status.selection], status.setupUnread ? PICKER_SETUP_UNREAD_TEXT : undefined]
    .filter(line => line !== undefined);

// A public resource's full identity: its provider is its instance's service.
export const pickerKey = (service: string, resource: AppResource): CatalogResourceKey =>
  ({ provider: service, kind: resource.kind, identity: resource.identity, intent: resource.intent });
const resource = (key: CatalogResourceKey): AppResource => ({ kind: key.kind, identity: key.identity, intent: key.intent as AppResource['intent'] });

// In configuredSources' order.
const streams = (config: AppConfig) => config.providers.flatMap(provider => provider.streams.map(stream => ({ id: stream.id, instance: provider.id,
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
export const pickerSetupRead = (config: AppConfig): PickerAssignmentEvent => ({ kind: 'setupRead', streams: streams(config) });

// The setup with an event applied to its A/B choices, and whether they changed.
export function pickerApply(core: PickerCore, config: AppConfig, event: PickerAssignmentEvent): { config: AppConfig; changed: boolean } {
  const applied = core.pickerAssignmentsApply(assignments(config), [event]);
  if (applied.outcomes[0] !== 'changed') return { config, changed: false };
  return { config: { ...config, assignments: { A: choice(applied.state.a), B: choice(applied.state.b) } }, changed: true };
}

// Whether the feeds play, or why not. A ready feed names its stream by its
// index in configuredSources(config).
export const pickerSelection = (core: PickerCore, config: AppConfig, capabilities: PickerCapabilities): PickerSelection =>
  core.pickerSelection(assignments(config), streams(config), instances(config), capabilities);

// Whether a saved collection offers episode choice (an ABEMA series or exact season).
export const pickerCollectionEpisodes = (core: PickerCore, service: AppService, value: AppResource) =>
  core.pickerCollectionEpisodes(pickerKey(service, value));
// Whether a saved stream is a former built-in Twitch live entry, which names
// a login and cannot play: reading the setup drops it, as Android's
// configured stream store does (legacyTwitchLiveSource).
export const pickerLegacyTwitchLive = (core: PickerCore, provider: AppProvider, stream: AppStream) =>
  core.pickerLegacyTwitchLive(provider.id, stream.id, pickerKey(provider.service, stream.resource));
// Whether an identity selects a provider path this app plays.
export const pickerPlayable = (core: PickerCore, service: AppService, value: AppResource) => core.pickerPlayback(pickerKey(service, value)) !== null;
