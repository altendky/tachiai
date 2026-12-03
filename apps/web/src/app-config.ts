// Public setup only. Accounts, cookies, grants and route secrets have no fields
// in this record. Missing records expose the native defaults without a write.
export type AppService = 'abema' | 'twitch';
export type AppSide = 'A' | 'B';
// Validated public profile identities, never a profile's transport or secrets.
export type AppRouteRef = string;
export interface AppResource { kind: string; identity: string; intent: 'CHANNEL' | 'BROADCAST' | 'VIDEO' | 'COLLECTION' }
// Android's CatalogAvailability, as the catalog last reported it when the
// stream was added or refreshed (#970).
export type AppAvailability = 'UNKNOWN' | 'UPCOMING' | 'LIVE' | 'OFFLINE' | 'AVAILABLE' | 'EXPIRED' | 'UNAVAILABLE';
export const APP_AVAILABILITIES: readonly AppAvailability[] = ['UNKNOWN', 'UPCOMING', 'LIVE', 'OFFLINE', 'AVAILABLE', 'EXPIRED', 'UNAVAILABLE'];
// Android's catalog entry bounds (the shared model's limits): a known
// scheduled start in epoch milliseconds and a listed length in whole seconds.
export const MAX_SCHEDULED_START_MS = 99_999_999_999_000, MAX_CATALOG_DURATION_SECONDS = 604_800;
// A stream's known scheduled start and length are optional, display only, and
// named as in the shared model's configured stream (#970).
export interface AppStream { id: string; title: string; resource: AppResource; availability: AppAvailability; scheduledStartMs?: number; durationSeconds?: number }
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
export function providerNames(provider: AppProvider): { primary: string; type?: string } {
  const primary = providerName(provider), type = serviceTitle(provider.service);
  return { primary, ...(primary.toLowerCase().includes(type.toLowerCase()) ? {} : { type }) };
}
export const validName = (value: string, maximum = 64) => value === value.trim() && value.length >= 1 && value.length <= maximum && !/[\p{Cc}\p{Cf}]/u.test(value);
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
const copy = <T>(value: T): T => structuredClone(value);
const refused = () => Error('Public setup is unavailable.');
const defaultIds = { abema: '00000000-0000-0000-0000-000000000001', twitch: '00000000-0000-0000-0000-000000000002' };
export const isDefaultProvider = (provider: AppProvider) => provider.id === defaultIds[provider.service] && provider.customName === null;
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
function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).every(key => typeof key === 'string') && Reflect.ownKeys(value).sort().join(',') === keys.sort().join(',') &&
    Object.values(Object.getOwnPropertyDescriptors(value)).every(property => 'value' in property);
}
function array(value: unknown, maximum: number): value is unknown[] {
  return Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype && value.length <= maximum &&
    Reflect.ownKeys(value).length === value.length + 1 && Reflect.ownKeys(value).every(key => key === 'length' ||
      typeof key === 'string' && /^(0|[1-9][0-9]*)$/.test(key) && Number(key) < value.length) &&
    Object.values(Object.getOwnPropertyDescriptors(value)).every(property => 'value' in property);
}
const resourceKey = (resource: AppResource) => [resource.kind, resource.identity, resource.intent].join('|');
const validResource = (value: unknown, intents: readonly string[]): value is AppResource => exact(value, ['kind', 'identity', 'intent']) &&
  typeof value.kind === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value.kind) &&
  typeof value.identity === 'string' && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/.test(value.identity) && intents.includes(value.intent as string);
const validEpisodeChoice = (value: unknown): value is AppEpisodeChoice => exact(value, ['collection', 'episode', 'title']) &&
  validResource(value.collection, ['COLLECTION']) && validResource(value.episode, ['VIDEO', 'BROADCAST']) &&
  typeof value.title === 'string' && validName(value.title, 160);
export const sameResource = (a: AppResource, b: AppResource) => resourceKey(a) === resourceKey(b);
export const sameEpisode = (a: AppEpisodeChoice | undefined, b: AppEpisodeChoice | undefined) =>
  !!a && !!b && sameResource(a.collection, b.collection) && sameResource(a.episode, b.episode);
export function validateAppConfig(raw: unknown): AppConfig {
  if (!exact(raw, ['schema', 'providers', 'assignments']) || raw.schema !== 1 || !array(raw.providers, 16) ||
    !exact(raw.assignments, ['A', 'B'])) throw refused();
  const ids = new Set<string>();
  for (const provider of raw.providers) {
    if (!exact(provider, ['id', 'service', 'defaultName', 'customName', 'routes', 'streams']) || !uuid(provider.id) || ids.has(provider.id) ||
      !['abema', 'twitch'].includes(provider.service as string) || typeof provider.defaultName !== 'string' || !validName(provider.defaultName) ||
      provider.customName !== null && (typeof provider.customName !== 'string' || !validName(provider.customName)) ||
      !array(provider.routes, 8) || provider.routes.some(route => route !== 'system' && !uuid(route)) || new Set(provider.routes).size !== provider.routes.length ||
      !array(provider.streams, 32)) throw refused();
    for (const service of ['abema', 'twitch'] as const) if (provider.id === defaultIds[service] && provider.service !== service) throw refused();
    ids.add(provider.id);
    const streamIds = new Set<string>(), resources = new Set<string>();
    for (const stream of provider.streams) {
      const optional = !!stream && typeof stream === 'object' ? ['scheduledStartMs', 'durationSeconds'].filter(key => Object.hasOwn(stream, key)) : [];
      if (!exact(stream, ['id', 'title', 'resource', 'availability', ...optional]) || !uuid(stream.id) || streamIds.has(stream.id) ||
        stream.scheduledStartMs !== undefined && !(Number.isSafeInteger(stream.scheduledStartMs) && (stream.scheduledStartMs as number) >= 0 &&
          (stream.scheduledStartMs as number) <= MAX_SCHEDULED_START_MS) ||
        stream.durationSeconds !== undefined && !(Number.isSafeInteger(stream.durationSeconds) && (stream.durationSeconds as number) >= 1 &&
          (stream.durationSeconds as number) <= MAX_CATALOG_DURATION_SECONDS) ||
        typeof stream.title !== 'string' || !validName(stream.title, 160) || !APP_AVAILABILITIES.includes(stream.availability as AppAvailability) ||
        !exact(stream.resource, ['kind', 'identity', 'intent']) || typeof stream.resource.kind !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(stream.resource.kind) ||
        typeof stream.resource.identity !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,255}$/.test(stream.resource.identity) ||
        !['CHANNEL', 'BROADCAST', 'VIDEO', 'COLLECTION'].includes(stream.resource.intent as string)) throw refused();
      const key = resourceKey(stream.resource as unknown as AppResource);
      if (resources.has(key)) throw refused();
      streamIds.add(stream.id); resources.add(key);
    }
  }
  const providers = raw.providers as unknown as AppProvider[];
  for (const service of ['abema', 'twitch']) {
    const names = providers.filter(provider => provider.service === service).map(provider => providerName(provider).toLowerCase());
    if (new Set(names).size !== names.length) throw refused();
  }
  // A stale selection keeps its exact identity here; resolvedIn empties it.
  for (const side of ['A', 'B']) {
    const choice = raw.assignments[side];
    if (choice !== null && (!exact(choice, ['itemId', 'instanceId']) && !(exact(choice, ['itemId', 'instanceId', 'episode']) &&
      validEpisodeChoice(choice.episode)) || !uuid(choice.itemId) || !uuid(choice.instanceId))) throw refused();
  }
  if (JSON.stringify(raw).length > 262144) throw refused();
  return copy(raw) as unknown as AppConfig;
}
export function configuredSources(config: AppConfig): AppConfiguredSource[] {
  return config.providers.flatMap(provider => provider.streams.map(stream => ({ ...copy(stream), instanceId: provider.id,
    service: provider.service, providerName: providerName(provider), routes: [...provider.routes] })));
}
export function resolveChoice(config: AppConfig, choice: AppChoice | null): AppConfiguredSource | undefined {
  return choice ? configuredSources(config).find(source => source.id === choice.itemId && source.instanceId === choice.instanceId) : undefined;
}
// The slot's chosen episode, kept only while its item still holds that
// collection, as Android drops it otherwise.
export function choiceEpisode(config: AppConfig, choice: AppChoice | null): AppEpisodeChoice | undefined {
  const source = resolveChoice(config, choice);
  return source && choice?.episode && sameResource(source.resource, choice.episode.collection) ? choice.episode : undefined;
}
// Android's ConfiguredFeedAssignments.resolvedIn: a removed item leaves its
// slot empty and is never substituted; an episode is kept only while its item
// still holds that collection.
export function resolvedIn(config: AppConfig): AppConfig {
  const next = copy(config);
  for (const side of ['A', 'B'] as const) {
    const choice = next.assignments[side], source = resolveChoice(next, choice);
    if (!choice) continue;
    if (!source) next.assignments[side] = null;
    else if (choice.episode && !sameResource(source.resource, choice.episode.collection)) next.assignments[side] = { itemId: choice.itemId, instanceId: choice.instanceId };
  }
  return next;
}
export const resolvedChanged = (config: AppConfig) => JSON.stringify(resolvedIn(config).assignments) !== JSON.stringify(config.assignments);
// Android's ConfiguredFeedAssignments.assign: changing a slot's item clears
// its episode; re-checking the same item keeps it; unchecking empties the slot.
export function assignChoice(config: AppConfig, side: AppSide, choice: AppChoice, checked: boolean): AppConfig {
  const previous = config.assignments[side], same = previous?.itemId === choice.itemId && previous.instanceId === choice.instanceId;
  if (checked) config.assignments[side] = { itemId: choice.itemId, instanceId: choice.instanceId, ...(same && previous.episode ? { episode: previous.episode } : {}) };
  else if (same) config.assignments[side] = null;
  return config;
}
// Android's assignEpisode: assigns one exact episode under the collection
// item; unchecking that episode empties the slot.
export function assignEpisode(config: AppConfig, side: AppSide, choice: AppChoice, episode: AppEpisodeChoice, checked: boolean): AppConfig {
  const previous = config.assignments[side];
  if (checked) config.assignments[side] = { itemId: choice.itemId, instanceId: choice.instanceId, episode: structuredClone(episode) };
  else if (previous?.itemId === choice.itemId && previous.instanceId === choice.instanceId && sameEpisode(previous.episode, episode)) config.assignments[side] = null;
  return config;
}
export function streamTitle(source: AppStream, service: AppService): string {
  const seed = legacy[service].find(seed => resourceKey(seed.resource) === resourceKey(source.resource));
  return seed?.title === source.title ? source.title.replace(serviceTitle(service) + ' · ', '') : source.title;
}
export function createProvider(config: AppConfig, service: AppService): AppConfig {
  const next = copy(config); let ordinal = 1;
  const name = () => serviceTitle(service) + (ordinal === 1 ? '' : ' ' + ordinal);
  while (next.providers.some(provider => provider.service === service &&
    (provider.defaultName === name() || providerName(provider).toLowerCase() === name().toLowerCase()))) ordinal++;
  next.providers.push({ id: crypto.randomUUID(), service, defaultName: name(), customName: null, routes: ['system'], streams: [] });
  return validateAppConfig(next);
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
  private async transaction(update?: (current: AppConfig) => AppConfig): Promise<AppConfig> {
    const db = await this.database;
    return new Promise((resolve, reject) => {
      const tx = db.transaction('setup', update ? 'readwrite' : 'readonly'), store = tx.objectStore('setup');
      let result: AppConfig;
      tx.onerror = tx.onabort = () => reject(refused());
      tx.oncomplete = () => resolve(result);
      const read = store.get('config');
      read.onsuccess = () => {
        try {
          result = read.result === undefined ? defaultAppConfig() : validateAppConfig(read.result);
          // Every write leaves no stale A/B choice behind (resolvedIn).
          if (update) { result = resolvedIn(validateAppConfig(update(result))); store.put(result, 'config'); }
        } catch { tx.abort(); }
      };
    });
  }
  async read(): Promise<AppConfig> { await this.pending; return this.transaction(); }
  change(update: (current: AppConfig) => AppConfig): Promise<AppConfig> {
    const work = this.pending.then(() => this.transaction(update));
    this.pending = work.then(() => {}, () => {});
    return work.then(value => { try { this.channel?.postMessage('committed'); } catch { /* Committed already. */ } return value; });
  }
  subscribe(changed: () => void): void {
    this.channel?.addEventListener('message', event => { if (event.data === 'committed') changed(); });
    window.addEventListener('focus', changed);
  }
}
