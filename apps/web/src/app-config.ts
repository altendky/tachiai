// Public setup only. Accounts, cookies, grants and route secrets have no fields
// in this record. Missing records expose the native defaults without a write.
//
// The setup is the shared model's setup bundle document (#991): the provider
// registry, each instance's stream list (with its streams' quality
// preferences), the A/B selection and the text settings, in one IndexedDB
// record. Every change is one of the model's functions, as on Android; the
// page shows `AppConfig`, a view of the instances and streams it can show,
// and an entry it cannot show (an unsupported service, intent or codec)
// stays in the document.
import type { TachiaiModel } from './app-model';
import { wellFormed } from './app-model';
import { loadAppModel } from './app-model-loader';
import type { QualityKind, QualityPreferences, QualityRequest, QualityTrack } from './quality';
import type { QualityDefaults } from './quality-store';
import type { AudioCodec, ConfiguredStream, EpisodeChoice, FeedChoice, QualityPreference, Resource, RouteRef, SetupBundle, StreamList,
  VideoCodec } from '../../../build/core/node/tachiai_model_web.js';

export type AppService = 'abema' | 'twitch';
export type AppSide = 'A' | 'B';
// Validated public profile identities, never a profile's transport or secrets.
export type AppRouteRef = string;
export interface AppResource { kind: string; identity: string; intent: 'CHANNEL' | 'BROADCAST' | 'VIDEO' | 'COLLECTION' }
// Android's CatalogAvailability, as the catalog last reported it when the
// stream was added or refreshed (#970).
export type AppAvailability = 'UNKNOWN' | 'UPCOMING' | 'LIVE' | 'OFFLINE' | 'AVAILABLE' | 'EXPIRED' | 'UNAVAILABLE';
// A stream's known scheduled start and length are optional, display only, and
// named as in the shared model's configured stream (#970); so is a
// broadcast's saved real replay length (#713).
export interface AppStream { id: string; title: string; resource: AppResource; availability: AppAvailability; scheduledStartMs?: number; durationSeconds?: number;
  replayLengthSeconds?: number }
// The stream as its rows show it (Android's shownEntry): a saved real
// replay length in place of the listed length.
export const shownStream = <T extends Omit<AppStream, 'id'>>(stream: T): T =>
  stream.replayLengthSeconds === undefined ? stream : { ...stream, durationSeconds: stream.replayLengthSeconds };
export interface AppProvider { id: string; service: AppService; defaultName: string; customName: string | null; routes: AppRouteRef[]; streams: AppStream[] }
// An exact episode chosen from a saved collection for one feed (Android's
// ConfiguredEpisodeChoice, #550). It is bound to that collection's public
// identity and is not a configured item; the child may be an on-demand video
// or a broadcast the collection lists (#622).
export interface AppEpisodeChoice { collection: AppResource; episode: AppResource; title: string }
// A choice without an episode keeps its original two-field form.
export interface AppChoice { itemId: string; instanceId: string; episode?: AppEpisodeChoice }
export interface AppConfig { schema: 1; providers: AppProvider[]; assignments: Record<AppSide, AppChoice | null> }
export interface AppConfiguredSource extends AppStream { instanceId: string; service: AppService; providerName: string; routes: readonly AppRouteRef[] }

export const serviceTitle = (service: AppService) => service === 'abema' ? 'ABEMA' : 'Twitch';
export const providerName = (provider: AppProvider) => provider.customName ?? provider.defaultName;
// The model's display names (Android's providerDisplayNames): a blank name
// shows the service title, a name containing it shows alone, any other name
// shows with it. Before the model has loaded (a setup that could not be read
// shows the default instances), the name alone.
export function providerNames(provider: AppProvider): { primary: string; type?: string } {
  return displayNames(providerName(provider), provider.service);
}
// The same for a provider instance's name and service.
export function displayNames(name: string, service: AppService): { primary: string; type?: string } {
  if (!loaded || !wellFormed(name)) return { primary: name };
  const names = loaded.providerDisplayNames(name, { kind: service });
  return { primary: names.primary, ...(names.service === null ? {} : { type: names.service }) };
}
const copy = <T>(value: T): T => structuredClone(value);
const refused = () => Error('Public setup is unavailable.');
const defaultIds = { abema: '00000000-0000-0000-0000-000000000001', twitch: '00000000-0000-0000-0000-000000000002' };
export const isDefaultProvider = (provider: AppProvider) => provider.id === defaultIds[provider.service] && provider.customName === null;

// The model, once a setup read has loaded it; the setup screens open only
// after that read.
let loaded: TachiaiModel | undefined;
// The model's limits (instances, routes per instance, streams per list,
// provider name length). Only setup screens read them, after a setup read
// has loaded the model.
export const appLimits = () => {
  if (!loaded) throw refused();
  const limits = loaded.modelLimits();
  return { providers: limits.maxProviderInstances, routes: limits.maxProviderRoutes, streams: limits.maxStreamsPerProvider,
    providerName: limits.maxProviderName, linkInput: limits.maxLinkInput };
};
// What Add by link submits (the model's rule, Android's): the trimmed input,
// or null when it is refused.
export const linkInput = (value: string): string | null => !!loaded && wellFormed(value) ? loaded.linkInput(value) : null;
// A name typed for `provider` (Android's provider settings, the model's
// rule): trimmed as Android trims, null showing the default name, and valid
// when it passes the text rule and no other instance of the service has it.
export function providerNameDraft(providers: readonly AppProvider[], provider: AppProvider, draft: string): { customName: string | null; valid: boolean } {
  if (!loaded || !wellFormed(draft)) return { customName: draft.trim() || null, valid: false };
  const instance = (item: AppProvider) => ({ id: item.id, service: { kind: item.service }, defaultName: item.defaultName,
    customName: item.customName, routes: [], previousRoutes: [], extra: [] });
  return loaded.providerNameDraft({ instances: [...providers.filter(item => item.id !== provider.id), provider].map(instance),
    schemaMinor: 0, extra: [] }, provider.id, draft);
}
// Whether a collection's listed child can be chosen for a feed (Android's
// ConfiguredEpisodeChoice): a video or broadcast with a title under the
// model's text rule.
export const validEpisodeChoice = (choice: AppEpisodeChoice, service: AppService) => !!loaded && wellFormed(choice.title) &&
  loaded.episodeChoiceProblem({ provider: service, collection: modelResource(choice.collection), episode: modelResource(choice.episode),
    title: choice.title }) === null;

// The former built-in streams (Android's legacyConfiguredSources). New setups
// and new instances start with none, as on Android; these only keep the short
// display title of a saved stream that still has its built-in title
// (Android's configuredSourceDisplayTitle).
const legacy: Record<AppService, AppStream[]> = {
  abema: [
    { id: '75bd57ba-c5fc-3463-bd77-095104506aa6', title: 'ABEMA · News · Live', resource: { kind: 'channel', identity: 'abema-news', intent: 'CHANNEL' }, availability: 'UNKNOWN' },
    { id: 'a7a67d48-ec3a-3010-86ae-83488418b3f5', title: 'ABEMA · Sumo · Replay', resource: { kind: 'episode', identity: '394-72_s10_p8529', intent: 'VIDEO' }, availability: 'UNKNOWN' },
  ],
  twitch: [
    { id: '2c20ce41-4509-3e0e-9fb0-70b587271f95', title: 'Twitch · Izgonnabemei · Live', resource: { kind: 'channel', identity: 'izgonnabemei', intent: 'CHANNEL' }, availability: 'UNKNOWN' },
    { id: '34dea2b1-eefd-3337-a9d1-b9171cd0cdae', title: 'Twitch · Chillhop Radio · Live', resource: { kind: 'channel', identity: 'chillhopradio', intent: 'CHANNEL' }, availability: 'UNKNOWN' },
    { id: '4b8ebc48-a448-39fd-be0f-02aaee86a7da', title: 'Twitch · Virtual Japan · Live', resource: { kind: 'channel', identity: 'virtualjapan', intent: 'CHANNEL' }, availability: 'UNKNOWN' },
    { id: 'a26c30c2-1f45-34c1-a8f2-e5c6b1da6a09', title: 'Twitch · Rocket League · Replay', resource: { kind: 'video', identity: '2080217716', intent: 'VIDEO' }, availability: 'UNKNOWN' },
  ],
};
// Android's default instances: no configured streams and no A/B choice. A
// saved setup is never changed by this; it applies only while none is saved.
export function defaultAppConfig(): AppConfig {
  return { schema: 1, providers: (['abema', 'twitch'] as const).map(service => ({ id: defaultIds[service], service,
    defaultName: serviceTitle(service), customName: null, routes: ['system'], streams: [] })),
  assignments: { A: null, B: null } };
}
const resourceKey = (resource: AppResource) => [resource.kind, resource.identity, resource.intent].join('|');
export const sameResource = (a: AppResource, b: AppResource) => resourceKey(a) === resourceKey(b);
export const sameEpisode = (a: AppEpisodeChoice | undefined, b: AppEpisodeChoice | undefined) =>
  !!a && !!b && sameResource(a.collection, b.collection) && sameResource(a.episode, b.episode);
export function configuredSources(config: AppConfig): AppConfiguredSource[] {
  return config.providers.flatMap(provider => provider.streams.map(stream => ({ ...copy(stream), instanceId: provider.id,
    service: provider.service, providerName: providerName(provider), routes: [...provider.routes] })));
}
export function streamTitle(source: AppStream, service: AppService): string {
  const seed = legacy[service].find(seed => resourceKey(seed.resource) === resourceKey(source.resource));
  return seed?.title === source.title ? source.title.replace(serviceTitle(service) + ' · ', '') : source.title;
}

// --- The model's values and the page's view ---------------------------------

const appResource = (value: Resource): AppResource | undefined => value.intent.kind === 'unsupported' ? undefined :
  { kind: value.kind, identity: value.identity, intent: value.intent.kind.toUpperCase() as AppResource['intent'] };
const modelResource = (value: AppResource): Resource =>
  ({ kind: value.kind, identity: value.identity, intent: { kind: value.intent.toLowerCase() } as Resource['intent'] });
const appCodec = (codec: VideoCodec | AudioCodec) => codec.kind === 'unsupported' ? undefined : codec.kind.toUpperCase() as QualityTrack['codec'];
// Undefined when a requested codec is one this version does not know
// (Android's QualityPreference.android()).
function appQuality(value: QualityPreference): QualityPreferences | undefined {
  const rate = (bitrate: number | null) => bitrate === null ? {} : { bitrateBps: bitrate };
  let video: QualityRequest = null, audio: QualityRequest = null;
  if (value.video) {
    const codec = appCodec(value.video.codec); if (!codec) return undefined;
    video = { kind: 'video', codec, ...rate(value.video.bitrateBps), width: value.video.width, height: value.video.height };
  }
  if (value.audio) {
    const codec = appCodec(value.audio.codec); if (!codec) return undefined;
    audio = { kind: 'audio', codec, ...rate(value.audio.bitrateBps), channelCount: value.audio.channelCount, sampleRateHz: value.audio.sampleRateHz };
  }
  return { video, audio };
}
function modelRequest(kind: QualityKind, request: QualityTrack): QualityPreference['video'] | QualityPreference['audio'] {
  const bitrateBps = request.bitrateBps ?? null;
  return kind === 'video' ? { codec: { kind: request.codec.toLowerCase() } as VideoCodec, bitrateBps, width: request.width!, height: request.height! } :
    { codec: { kind: request.codec.toLowerCase() } as AudioCodec, bitrateBps, channelCount: request.channelCount!, sampleRateHz: request.sampleRateHz! };
}
// A stream this version can show (Android's ConfiguredStream.android()).
function appStream(value: ConfiguredStream): AppStream | undefined {
  const resource = appResource(value.resource);
  if (!resource || !appQuality(value.quality)) return undefined;
  return { id: value.id, title: value.title, resource, availability: value.availability.toUpperCase() as AppAvailability,
    ...(value.scheduledStartMs === null ? {} : { scheduledStartMs: value.scheduledStartMs }),
    ...(value.durationSeconds === null ? {} : { durationSeconds: value.durationSeconds }),
    ...(value.replayLengthSeconds === null ? {} : { replayLengthSeconds: value.replayLengthSeconds }) };
}
// A new or refreshed stream with a broadcast's real length when known;
// refresh keeps the stored quality, and a stored replay length unless given
// one (the model's refresh).
const configuredStream = (id: string, entry: Omit<AppStream, 'id'>, replayLengthSeconds?: number): ConfiguredStream => ({ id,
  resource: modelResource(entry.resource), title: entry.title,
  availability: entry.availability.toLowerCase() as ConfiguredStream['availability'], scheduledStartMs: entry.scheduledStartMs ?? null,
  durationSeconds: entry.durationSeconds ?? null, replayLengthSeconds: replayLengthSeconds ?? null, quality: { video: null, audio: null }, extra: [] });
function appChoice(value: FeedChoice | null): AppChoice | null {
  if (!value) return null;
  const collection = value.episode && appResource(value.episode.collection), episode = value.episode && appResource(value.episode.episode);
  return { itemId: value.stream, instanceId: value.instance,
    ...(value.episode && collection && episode ? { episode: { collection, episode, title: value.episode.title } } : {}) };
}
const supported = (service: { kind: string }): service is { kind: AppService } => service.kind === 'abema' || service.kind === 'twitch';
// The view of a setup: the instances and streams this version can show.
function view(bundle: SetupBundle): AppConfig {
  return { schema: 1, providers: bundle.registry.instances.flatMap(instance => supported(instance.service) ? [{
    id: instance.id, service: instance.service.kind, defaultName: instance.defaultName, customName: instance.customName,
    routes: instance.routes.map(route => route.kind === 'system' ? 'system' : route.route),
    streams: (bundle.streams.find(list => list.instance === instance.id)?.streams ?? []).flatMap(stream => appStream(stream) ?? []),
  }] : []), assignments: { A: appChoice(bundle.selection.a), B: appChoice(bundle.selection.b) } };
}
// Every shown stream's quality preferences other than Auto, keyed `instance:stream`.
function qualityView(bundle: SetupBundle): QualityDefaults {
  const result: QualityDefaults = {};
  for (const list of bundle.streams) for (const stream of list.streams) {
    const quality = appStream(stream) && appQuality(stream.quality);
    if (quality && (quality.video || quality.audio)) result[`${list.instance}:${stream.id}`] = quality;
  }
  return result;
}

// Changes to the setup, each one the model's function Android uses. A
// refused change throws, and nothing is written.
export interface AppSetupEdit {
  // The setup as changed so far.
  readonly current: AppConfig;
  createProvider(service: AppService): void;
  renameProvider(id: string, customName: string | null): void;
  // Names every instance this version shows; any it cannot show keep their places at the end.
  reorderProviders(order: readonly string[]): void;
  removeProvider(id: string): void;
  setRoutes(id: string, routes: readonly AppRouteRef[]): void;
  // A stream already in the list is not added again (Android's add); a
  // broadcast keeps its real length when known (#713).
  addStream(instanceId: string, entry: Omit<AppStream, 'id'>, replayLengthSeconds?: number): void;
  // Keeps the stream's identity, order, quality and choices, and its saved
  // real length unless given a newer one.
  refreshStream(instanceId: string, entry: AppStream, replayLengthSeconds?: number): void;
  // Saves real replay lengths read for configured broadcasts lacking one
  // (Android's recordReplayLengths): only missing lengths of broadcasts, 1
  // second to 7 days; nothing is written when none is new.
  recordReplayLengths(instanceId: string, lengths: readonly { resource: AppResource; seconds: number }[]): void;
  removeStream(instanceId: string, id: string): void;
  reorderStreams(instanceId: string, order: readonly string[]): void;
  setAssignments(assignments: AppConfig['assignments']): void;
  setQuality(instanceId: string, streamId: string, kind: QualityKind, request: QualityRequest): void;
  // A whole setup in the page's view, through the model's web conversion
  // (test fixtures): unknown fields, quality and text settings are not kept.
  replace(config: AppConfig): void;
}

class SetupEdit implements AppSetupEdit {
  // Set when the edit changed nothing and nothing is to be written.
  unchanged = false;
  constructor(private readonly model: TachiaiModel, public bundle: SetupBundle) {}
  get current() { return view(this.bundle); }
  private instance(id: string) {
    const found = this.bundle.registry.instances.find(instance => instance.id === id);
    if (!found || !supported(found.service)) throw refused();
    return found;
  }
  private list(id: string): StreamList {
    return this.bundle.streams.find(list => list.instance === id) ?? this.model.streamListNew(id, this.instance(id).service);
  }
  // Lists follow registry order, one per instance.
  private setLists(lists: StreamList[]) {
    const order = this.bundle.registry.instances.map(instance => instance.id);
    this.bundle.streams = lists.sort((a, b) => order.indexOf(a.instance) - order.indexOf(b.instance));
  }
  private setList(next: StreamList) { this.setLists([...this.bundle.streams.filter(list => list.instance !== next.instance), next]); }
  createProvider(service: AppService) {
    this.bundle.registry = this.model.providerRegistryCreate(this.bundle.registry, { kind: service }, crypto.randomUUID());
  }
  renameProvider(id: string, customName: string | null) {
    if (customName !== null && !wellFormed(customName)) throw refused();
    this.instance(id); this.bundle.registry = this.model.providerRegistryRename(this.bundle.registry, id, customName);
  }
  reorderProviders(order: readonly string[]) {
    const shown = new Set(this.current.providers.map(provider => provider.id));
    if (order.length !== shown.size || order.some(id => !shown.has(id))) throw refused();
    this.bundle.registry = this.model.providerRegistryReorder(this.bundle.registry,
      [...order, ...this.bundle.registry.instances.map(instance => instance.id).filter(id => !shown.has(id))]);
    this.setLists([...this.bundle.streams]);
  }
  removeProvider(id: string) {
    this.instance(id);
    const removal = this.model.providerRegistryRemove(this.bundle.registry, id);
    this.bundle.registry = removal.registry;
    if (removal.records.includes('streamList')) this.bundle.streams = this.bundle.streams.filter(list => list.instance !== id);
    if (removal.records.includes('textSettings')) this.bundle.textSettings = this.model.textSettingsWithoutInstance(this.bundle.textSettings, id);
  }
  setRoutes(id: string, routes: readonly AppRouteRef[]) {
    const previous = this.instance(id).routes;
    // A saved route keeps the name snapshot it was stored with.
    const refs = routes.map((route): RouteRef => route === 'system' ? { kind: 'system' } :
      previous.find(ref => ref.kind === 'saved' && ref.route === route) ?? { kind: 'saved', route, nameSnapshot: null });
    this.bundle.registry = this.model.providerRegistrySetRoutes(this.bundle.registry, id, refs);
  }
  addStream(instanceId: string, entry: Omit<AppStream, 'id'>, replayLengthSeconds?: number) {
    if (!wellFormed(entry.title)) throw refused();
    this.setList(this.model.streamListAdd(this.list(instanceId), configuredStream(crypto.randomUUID(), entry, replayLengthSeconds)));
  }
  refreshStream(instanceId: string, entry: AppStream, replayLengthSeconds?: number) {
    if (!wellFormed(entry.title)) throw refused();
    this.setList(this.model.streamListRefresh(this.list(instanceId), configuredStream(entry.id, entry, replayLengthSeconds)));
  }
  recordReplayLengths(instanceId: string, lengths: readonly { resource: AppResource; seconds: number }[]) {
    const list = this.bundle.streams.find(item => item.instance === instanceId);
    let changed = false;
    const streams = (list?.streams ?? []).map(stream => {
      const resource = appResource(stream.resource), found = resource && lengths.find(length => resourceKey(length.resource) === resourceKey(resource));
      if (!found || stream.replayLengthSeconds !== null || resource.intent !== 'BROADCAST' || !Number.isSafeInteger(found.seconds) ||
        found.seconds < 1 || found.seconds > 7 * 24 * 60 * 60) return stream;
      changed = true; return { ...stream, replayLengthSeconds: found.seconds };
    });
    if (list && changed) this.setList({ ...list, streams }); else this.unchanged = true;
  }
  removeStream(instanceId: string, id: string) { this.setList(this.model.streamListRemove(this.list(instanceId), id)); }
  reorderStreams(instanceId: string, order: readonly string[]) {
    const list = this.list(instanceId), shown = new Set(this.current.providers.find(provider => provider.id === instanceId)?.streams.map(stream => stream.id));
    if (order.length !== shown.size || order.some(id => !shown.has(id))) throw refused();
    this.setList(this.model.streamListReorder(list, [...order, ...list.streams.map(stream => stream.id).filter(id => !shown.has(id))]));
  }
  setAssignments(assignments: AppConfig['assignments']) {
    const previous = this.bundle.selection;
    const choice = (slot: 'a' | 'b', value: AppChoice | null): FeedChoice | null => {
      if (!value) return null;
      const service = this.bundle.registry.instances.find(instance => instance.id === value.instanceId)?.service.kind ?? '';
      const episode: EpisodeChoice | null = value.episode ? { provider: service, collection: modelResource(value.episode.collection),
        episode: modelResource(value.episode.episode), title: value.episode.title } : null;
      if (episode && !wellFormed(episode.title)) throw refused();
      const next: FeedChoice = { stream: value.itemId, instance: value.instanceId, episode };
      // A slot keeps its own unknown fields while it holds the same choice.
      return JSON.stringify(previous[slot]) === JSON.stringify(next) ? previous[slot] : next;
    };
    const a = choice('a', assignments.A), b = choice('b', assignments.B);
    const slotOf = (path: string) => /^[ab](\.|$)/.test(path) ? path[0] : undefined;
    const kept = (path: string) => slotOf(path) === undefined || slotOf(path) === 'a' && a === previous.a || slotOf(path) === 'b' && b === previous.b;
    this.bundle.selection = { ...previous, a, b, extra: previous.extra.filter(extra => kept(extra.path)) };
  }
  setQuality(instanceId: string, streamId: string, kind: QualityKind, request: QualityRequest) {
    const list = this.list(instanceId), stream = list.streams.find(item => item.id === streamId);
    if (!stream || request && request.kind !== kind) throw refused();
    this.setList(this.model.streamListSetQuality(list, streamId, { ...stream.quality, [kind]: request && modelRequest(kind, request) }));
  }
  replace(config: AppConfig) {
    // The web conversion keeps no saved replay lengths.
    this.bundle = this.model.migrateFromWebAppConfig(JSON.stringify(config, (key, value) => key === 'replayLengthSeconds' ? undefined : value), null);
  }
}

// The model's canonical text of a valid bundle, checked to read back as itself.
function encode(model: TachiaiModel, bundle: SetupBundle): string {
  if (model.setupBundleProblem(bundle)) throw refused();
  const bytes = model.setupBundleToJson(bundle), text = new TextDecoder().decode(bytes);
  if (new TextDecoder().decode(model.setupBundleToJson(model.setupBundleFromJson(bytes))) !== text) throw refused();
  return text;
}

// The former quality record (`tachiai-app-quality` / `defaults` / `record`),
// read for the migration and deleted after it. Without that database there is
// none, and none is created.
function legacyQuality(remove = false): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('tachiai-app-quality', 1);
    let absent = false;
    open.onupgradeneeded = () => { absent = true; open.transaction?.abort(); };
    open.onerror = () => { if (absent) resolve(undefined); else reject(refused()); };
    open.onblocked = () => reject(refused());
    open.onsuccess = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains('defaults')) { db.close(); reject(refused()); return; }
      const tx = db.transaction('defaults', remove ? 'readwrite' : 'readonly'), store = tx.objectStore('defaults');
      let value: unknown;
      tx.oncomplete = () => { db.close(); resolve(value); };
      tx.onerror = tx.onabort = () => { db.close(); reject(refused()); };
      if (remove) store.delete('record');
      else { const read = store.get('record'); read.onsuccess = () => { value = read.result; }; }
    };
  });
}

export class AppConfigStore {
  private readonly database: Promise<IDBDatabase>;
  private pending: Promise<unknown> = Promise.resolve();
  private readonly channel?: BroadcastChannel;
  constructor() {
    this.database = new Promise((resolve, reject) => {
      const open = indexedDB.open('tachiai-app-public', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('setup');
      open.onerror = open.onblocked = () => reject(refused());
      open.onsuccess = () => {
        const db = open.result;
        if (db.objectStoreNames.length !== 1 || !db.objectStoreNames.contains('setup')) { db.close(); reject(refused()); return; }
        db.onversionchange = () => db.close(); resolve(db);
      };
    });
    void this.database.catch(() => {});
    try { this.channel = new BroadcastChannel('tachiai-app-public-v1'); } catch { /* Writes remain transactional. */ }
  }
  // Reads the stored bundle (key `bundle`), migrating the former web setup
  // (key `config`) and quality record once (core-data-model.md "Migration"):
  // the bundle is written and the former setup deleted in one transaction,
  // and the former quality record is deleted after it commits. A former
  // record the model cannot migrate stays untouched and the read fails.
  // Without either, the uncommitted default is shown and not written.
  private async transaction(update?: (edit: SetupEdit) => void): Promise<SetupBundle> {
    const model = loaded = await loadAppModel(), db = await this.database;
    const former = await new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction('setup', 'readonly'), store = tx.objectStore('setup');
      const bundle = store.getKey('bundle'), config = store.getKey('config');
      tx.onerror = tx.onabort = () => reject(refused()); tx.oncomplete = () => resolve(bundle.result === undefined && config.result !== undefined);
    });
    const quality = former ? await legacyQuality() : undefined;
    const bundle = await new Promise<SetupBundle>((resolve, reject) => {
      const tx = db.transaction('setup', update || former ? 'readwrite' : 'readonly'), store = tx.objectStore('setup');
      let result: SetupBundle;
      tx.onerror = tx.onabort = () => reject(refused());
      tx.oncomplete = () => resolve(result);
      const stored = store.get('bundle'), config = store.get('config');
      config.onsuccess = () => {
        try {
          let write = false;
          if (typeof stored.result === 'string') result = model.setupBundleFromJson(new TextEncoder().encode(stored.result));
          else if (stored.result !== undefined) throw refused();
          else if (config.result !== undefined) {
            result = model.migrateFromWebAppConfig(JSON.stringify(config.result), quality === undefined ? null : JSON.stringify(quality));
            write = true;
          } else result = model.setupBundleUncommittedDefault();
          if (update) {
            const edit = new SetupEdit(model, copy(result)); update(edit);
            // Every write leaves no stale A/B choice behind (Android's rule).
            if (!edit.unchanged) {
              result = { ...edit.bundle, selection: model.viewerSelectionResolvedIn(edit.bundle.selection, edit.bundle.registry, edit.bundle.streams) };
              write = true;
            }
          }
          if (write) { store.put(encode(model, result), 'bundle'); if (config.result !== undefined) store.delete('config'); }
        } catch { tx.abort(); }
      };
    });
    if (former) await legacyQuality(true).catch(() => {});
    return bundle;
  }
  async read(): Promise<AppConfig> { await this.pending; return view(await this.transaction()); }
  // Every shown stream's quality preferences other than Auto, keyed `instance:stream`.
  async quality(): Promise<QualityDefaults> { await this.pending; return qualityView(await this.transaction()); }
  change(update: (edit: AppSetupEdit) => void): Promise<AppConfig> {
    const work = this.pending.then(() => this.transaction(update));
    this.pending = work.then(() => {}, () => {});
    return work.then(bundle => { try { this.channel?.postMessage('committed'); } catch { /* Committed already. */ } return view(bundle); });
  }
  // A whole setup in the page's view, for test fixtures (see replace).
  changeConfig(update: (current: AppConfig) => AppConfig): Promise<AppConfig> {
    return this.change(edit => edit.replace(update(edit.current)));
  }
  subscribe(changed: () => void): () => void {
    const listener = (event: MessageEvent) => { if (event.data === 'committed') changed(); };
    this.channel?.addEventListener('message', listener); window.addEventListener('focus', changed);
    return () => { this.channel?.removeEventListener('message', listener); window.removeEventListener('focus', changed); };
  }
  close() { this.channel?.close(); void this.database.then(db => db.close(), () => {}); }
}
