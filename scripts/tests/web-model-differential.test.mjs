// Differential run of the model's conformance vectors (conformance/model/)
// against the existing web and desktop TypeScript code, while those
// implementations still exist (#991 phase 2, "Differential runs").
//
// Each adapter drives the real legacy module (no copied logic) and projects
// both the legacy outcome and the vector's expected result onto what the
// legacy code can express: usually accepted or refused plus the fields it
// keeps. Every case whose projections differ is a disagreement. The adopted
// rule is the design's; known disagreements are listed, with the design item
// that decided them, in web-model-differential.register.json. The test fails
// when the actual disagreements differ from the register in either direction,
// so a new difference or a removed one is noticed. Suites without a legacy
// TypeScript equivalent are listed in the register's `skipped`.
//
// Link parsing and route import/restore on web and desktop now call the model
// itself (through the Node build here), so those adapters check the
// TypeScript wrappers: their projections, refusals and error mapping.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire, register } from 'node:module';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

register('./web-model-differential.hooks.mjs', import.meta.url);

const root = fileURLToPath(new URL('../../', import.meta.url));
const vectors = join(root, 'conformance/model');
const registerFile = fileURLToPath(new URL('./web-model-differential.register.json', import.meta.url));
const web = name => import(new URL(`../../apps/web/src/${name}.ts`, import.meta.url).href);
const desktop = name => import(new URL(`../../apps/desktop/src/${name}.ts`, import.meta.url).href);

const [links, config, quality, routes, pairOffset, pairRecord, twitchStore, twitchAccount, abemaPolicy, abemaStore, routeStore,
  pairStore] = await Promise.all([web('app-public-links'), web('app-config'), web('quality'),
  web('app-route-profile'), web('pair-offset'), web('pair-offset-record'), web('twitch-app-account-store'), web('twitch-app-account'),
  desktop('abema-account-policy'), desktop('abema-account-store'), desktop('route-store'), desktop('pair-offset-store')]);
const [qualityStore, picker] = await Promise.all([web('app-quality-store'), web('app-picker')]);
// The web's Twitch account and picker take their rules from the shared core
// (#991); under Node they are given the core's Node module instead of
// fetching the browser one.
const core = createRequire(import.meta.url)('../../build/core/node/tachiai_core_web.js');
// The page loads the model's browser build; Node runs its Node build.
const model = createRequire(import.meta.url)(join(root, 'build/core/node/tachiai_model_web.js'));
(await web('app-model-loader')).provideAppModel(model);

// --- vector values -------------------------------------------------------

const bytes = value => {
  if (typeof value.utf8 === 'string') return new TextEncoder().encode(value.utf8);
  return Uint8Array.from(value.hex.match(/../g) ?? [], pair => parseInt(pair, 16));
};
const text = value => new TextDecoder('utf-8', { fatal: false }).decode(bytes(value));
const REFUSED = 'refused';
// A fallible function's expected result: the ok value, or REFUSED.
const ok = expected => ('error' in expected ? REFUSED : expected.ok);
const upper = intent => intent.kind === 'unsupported' ? intent.token : intent.kind.toUpperCase();
const lowerIntent = intent => intent.toLowerCase();
const resource = value => ({ kind: value.kind, identity: value.identity, intent: upper(value.intent) });
const plainResource = value => ({ kind: value.kind, identity: value.identity, intent: value.intent.kind === 'unsupported' ? value.intent.token : value.intent.kind });
const routeKindToken = kind => ({ httpConnect: 'http-connect' })[kind.kind] ?? (kind.kind === 'unsupported' ? kind.token : kind.kind);
// The web's kinds; an unsupported model kind has no web spelling.
const appRouteKind = kind => (routes.APP_ROUTE_KINDS.includes(routeKindToken(kind)) ? routeKindToken(kind) : undefined);
// The web's import failures as the model's categories: WireGuard's admit
// detail has its own message (Android's) under the model's Value.
const routeCategory = error => !(error instanceof routes.AppRouteError) ? 'thrown' : error.category === 'DNS' ? 'value' : error.category.toLowerCase();
const service = value => value.kind === 'unsupported' ? value.token : value.kind;
const attempt = async work => { try { return await work(); } catch (error) { return error instanceof TypeError ? 'TypeError' : REFUSED; } };

// The model's records as the web's AppConfig. Fields the web has no place for
// (previous routes, name snapshots, stream metadata and quality) are dropped.
const appProvider = (instance, streams = []) => ({ id: instance.id, service: service(instance.service), defaultName: instance.defaultName,
  customName: instance.customName, routes: instance.routes.map(route => route.kind === 'system' ? 'system' : route.route), streams });
const appStream = stream => ({ id: stream.id, title: stream.title, resource: resource(stream.resource), availability: 'UNKNOWN' });
const appEpisode = episode => episode && { collection: resource(episode.collection), episode: resource(episode.episode), title: episode.title };
const appChoice = choice => choice && { itemId: choice.stream, instanceId: choice.instance, ...(choice.episode ? { episode: appEpisode(choice.episode) } : {}) };
const webResource = value => ({ kind: value.kind, identity: value.identity, intent: lowerIntent(value.intent) });
const modelChoice = choice => choice ? { stream: choice.itemId, instance: choice.instanceId, episode: choice.episode ? {
  collection: webResource(choice.episode.collection), episode: webResource(choice.episode.episode), title: choice.episode.title } : null } : null;
const plainChoice = choice => choice ? { stream: choice.stream, instance: choice.instance, episode: choice.episode ? {
  collection: plainResource(choice.episode.collection), episode: plainResource(choice.episode.episode), title: choice.episode.title } : null } : null;
const accepted = work => { try { work(); return true; } catch { return false; } };
const validConfig = (providers, assignments = { A: null, B: null }) => accepted(() => config.validateAppConfig({ schema: 1, providers, assignments }));
const sideOf = slot => (slot === 'a' ? 'A' : 'B');

// The web's playback kind for a pair-offset feed (W/app-playback.ts:166):
// only VIDEO is a replay. Android's (and the model's) makes BROADCAST one too.
const webFeed = feed => ({ instanceId: feed.instance, providerId: feed.provider, resourceKind: feed.resource.kind, identity: feed.resource.identity,
  intent: upper(feed.resource.intent), kind: feed.resource.intent.kind === 'video' ? 'REPLAY' : 'LIVE' });

// Desktop main-process stores over a temporary directory and an identity
// "encryption", so their own decode paths read the vector's plaintext.
const plainEncryption = { available: async () => true, encrypt: async value => Buffer.from(value, 'utf8'), decrypt: async value => value.toString('utf8') };
function withDirectory(work) {
  const directory = mkdtempSync(join(tmpdir(), 'tachiai-model-differential-'));
  return Promise.resolve().then(() => work(directory)).finally(() => rmSync(directory, { recursive: true, force: true }));
}

// Just enough IndexedDB for a store that reads one record in one
// transaction; a BroadcastChannel would keep Node running, so the store's
// optional channel is refused while it is constructed.
async function withFakeIndexedDb(value, work) {
  const later = callback => setImmediate(callback);
  const database = {
    objectStoreNames: { length: 1, contains: () => true },
    close() {},
    transaction() {
      const transaction = {
        abort() { transaction.aborted = true; later(() => transaction.onabort?.()); },
        objectStore: () => ({
          get() {
            const request = {};
            later(() => { request.result = structuredClone(value); request.onsuccess?.(); if (!transaction.aborted) later(() => transaction.oncomplete?.()); });
            return request;
          },
          put() {},
        }),
      };
      return transaction;
    },
  };
  const saved = { indexedDB: globalThis.indexedDB, BroadcastChannel: globalThis.BroadcastChannel };
  globalThis.indexedDB = { open() { const request = { result: database }; later(() => request.onsuccess?.()); return request; } };
  globalThis.BroadcastChannel = class { constructor() { throw Error('not in tests'); } };
  try { return await work(); }
  finally { globalThis.indexedDB = saved.indexedDB; globalThis.BroadcastChannel = saved.BroadcastChannel; }
}

// A Twitch account controller over an in-memory store and a fake fetch that
// answers each OAuth path from `responses`, at a fixed wall clock.
const TWITCH_INSTANCE = '3f9c2b7e-1d2a-4c5b-8e6f-0a1b2c3d4e5f';
const NOW = 1_800_000_000_000;
function twitchController(grant, responses) {
  let stored = { schema: 1, instanceId: TWITCH_INSTANCE, revision: '11111111-1111-4111-8111-111111111111', grant };
  let counter = 2;
  const written = [];
  const store = {
    read: async () => structuredClone(stored),
    replace: async (_instance, expected, next) => {
      if (expected !== stored.revision) return undefined;
      stored = { ...stored, revision: `${String(counter++).padStart(8, '0')}-1111-4111-8111-111111111111`, grant: structuredClone(next) };
      written.push(structuredClone(next)); return structuredClone(stored);
    },
    clear: async () => ({ unknown: false }),
    subscribe: () => () => {},
  };
  const fetch = async (url, init) => {
    const path = new URL(url).pathname.replace('/oauth2/', '');
    const answer = responses[path] ?? { status: 200, body: '' };
    return new Response(answer.body, { status: answer.status, headers: { 'Content-Type': 'application/json' } });
  };
  const account = new twitchAccount.TwitchAppAccount(TWITCH_INSTANCE, { store, fetch, now: () => 0, wallNow: () => NOW, core });
  return { account, written };
}
const twitchGrant = (fields = {}) => ({ clientId: 'ue6666qo983tsx6so1t0vnawi233wa', userId: '12345', login: null, scopes: ['user:read:follows'],
  accessToken: 'CANARY-access-0', refreshToken: 'CANARY-refresh-0', retiringAccessToken: null, savedAtMs: NOW - 10, validatedAtMs: NOW - 10,
  providerExpiresAtMs: null, ...fields });
const validResponse = { status: 200, body: JSON.stringify({ client_id: 'ue6666qo983tsx6so1t0vnawi233wa', login: 'sumo_fan', scopes: ['user:read:follows'],
  user_id: '12345', expires_in: 0 }) };

// --- adapters ----------------------------------------------------------------
// Each returns [legacy projection, expected projection] for one case.

const adapters = {
  parse_abema_link: {
    legacy: async ({ input }) => {
      const entry = await attempt(async () => (await links.localPublicLink('abema', input)) ?? REFUSED);
      return typeof entry === 'string' ? entry : { resource: { ...entry.resource, intent: lowerIntent(entry.resource.intent) }, title: entry.title };
    },
    expected: expected => { const value = ok(expected); return value === REFUSED ? REFUSED : { resource: plainResource(value.resource), title: value.title }; },
  },
  parse_twitch_input: {
    legacy: async ({ input }) => {
      const value = await attempt(() => links.twitchPublicInput(model, input) ?? REFUSED);
      if (typeof value === 'string') return value;
      return { kind: { broadcaster: 'broadcasterId', login: 'login', video: 'videoId' }[value.kind], value: value.identity };
    },
    expected: expected => { const value = ok(expected); return value === REFUSED ? REFUSED : { kind: value.kind, value: value.id ?? value.login }; },
  },
  // The web's local import (no account) accepts video links only.
  'parse_twitch_input [local import]': {
    function: 'parse_twitch_input',
    legacy: async ({ input }) => {
      const entry = await attempt(async () => (await links.localPublicLink('twitch', input)) ?? REFUSED);
      return typeof entry === 'string' ? entry : { video: entry.resource.identity };
    },
    expected: expected => { const value = ok(expected); return value !== REFUSED && value.kind === 'videoId' ? { video: value.id } : REFUSED; },
  },
  text_problem: {
    legacy: async ({ value, max }) => config.validName(value, max),
    expected: expected => expected === null,
  },
  resource_problem: {
    legacy: async ({ resource: value }) => validConfig([{ id: '00000000-0000-0000-0000-000000000001', service: 'abema', defaultName: 'ABEMA',
      customName: null, routes: ['system'], streams: [{ id: '3f9c2b7e-1d2a-4c5b-8e6f-0a1b2c3d4e5f', title: 'Stream', resource: resource(value),
        availability: 'UNKNOWN' }] }]),
    expected: expected => expected === null,
  },
  quality_preference_problem: {
    legacy: async ({ quality: value }) => {
      const track = (kind, track) => track === null ? null : { kind, codec: track.codec.kind === 'unsupported' ? track.codec.token : track.codec.kind.toUpperCase(),
        ...(track.bitrateBps === null ? {} : { bitrateBps: track.bitrateBps }),
        ...(kind === 'video' ? { width: track.width, height: track.height } : { channelCount: track.channelCount, sampleRateHz: track.sampleRateHz }) };
      return quality.validRequest(track('video', value.video), 'video') && quality.validRequest(track('audio', value.audio), 'audio');
    },
    expected: expected => expected === null,
  },
  provider_registry_problem: {
    legacy: async ({ registry }) => validConfig(registry.instances.map(instance => appProvider(instance))),
    expected: expected => expected === null,
  },
  route_pool_problem: {
    legacy: async ({ routes: pool }) => validConfig([appProvider({ id: '00000000-0000-0000-0000-000000000001', service: { kind: 'abema' },
      defaultName: 'ABEMA', customName: null, routes: pool })]),
    expected: expected => expected === null,
  },
  // Assignments alone: validateAppConfig checks them without the providers.
  viewer_selection_problem: {
    legacy: async ({ selection }) => validConfig([], { A: appChoice(selection.a), B: appChoice(selection.b) }),
    expected: expected => expected === null,
  },
  stream_list_problem: {
    legacy: async ({ list }) => validConfig([{ id: list.instance, service: service(list.provider), defaultName: list.provider.kind === 'twitch' ? 'Twitch' : 'ABEMA',
      customName: null, routes: ['system'], streams: list.streams.map(appStream) }]),
    expected: expected => expected === null,
  },
  provider_registry_next_default_name: {
    legacy: async ({ registry, service: wanted }) => {
      const name = await attempt(() => config.createProvider({ schema: 1, providers: registry.instances.map(instance => appProvider(instance)),
        assignments: { A: null, B: null } }, service(wanted)).providers.at(-1).defaultName);
      // The web's service type is closed: another service fails (a TypeError).
      return name === REFUSED || name === 'TypeError' ? null : name;
    },
    expected: expected => expected,
  },
  viewer_selection_assign: {
    legacy: async ({ selection, slot, stream, instance, checked }) => {
      const value = { schema: 1, providers: [], assignments: { A: appChoice(selection.a), B: appChoice(selection.b) } };
      const next = picker.pickerApply(core, value, picker.pickerAssign(sideOf(slot), { itemId: stream, instanceId: instance }, checked)).config;
      return { a: modelChoice(next.assignments.A), b: modelChoice(next.assignments.B) };
    },
    expected: expected => ({ a: plainChoice(expected.a), b: plainChoice(expected.b) }),
  },
  viewer_selection_assign_episode: {
    legacy: async ({ selection, slot, stream, instance, episode, checked }) => {
      // The picker names an episode's provider by its instance's service, so
      // each instance the case names is present (without streams).
      const services = new Map([selection.a, selection.b].filter(choice => choice?.episode).map(choice => [choice.instance, choice.episode.provider]));
      services.set(instance, episode.provider);
      const providers = [...services].map(([id, kind]) => appProvider({ id, service: { kind }, defaultName: kind, customName: null, routes: [] }));
      const value = { schema: 1, providers, assignments: { A: appChoice(selection.a), B: appChoice(selection.b) } };
      const next = picker.pickerApply(core, value, picker.pickerAssignEpisode(episode.provider, sideOf(slot), { itemId: stream, instanceId: instance },
        appEpisode(episode), checked)).config;
      return { a: modelChoice(next.assignments.A), b: modelChoice(next.assignments.B) };
    },
    expected: expected => ({ a: plainChoice(expected.a), b: plainChoice(expected.b) }),
  },
  // The web's picker applies the core's SetupRead when the setup is read.
  viewer_selection_resolved_in: {
    legacy: async ({ selection, registry, lists }) => {
      const value = { schema: 1, providers: registry.instances.map(instance => appProvider(instance,
        (lists.find(list => list.instance === instance.id)?.streams ?? []).map(appStream))),
        assignments: { A: appChoice(selection.a), B: appChoice(selection.b) } };
      const next = picker.pickerApply(core, value, picker.pickerSetupRead(value)).config;
      return { a: modelChoice(next.assignments.A), b: modelChoice(next.assignments.B) };
    },
    expected: expected => ({ a: plainChoice(expected.a), b: plainChoice(expected.b) }),
  },
  // The public setup through validateAppConfig, and the quality record
  // through AppQualityStore.read over a one-record fake IndexedDB.
  migrate_from_web_app_config: {
    legacy: async ({ config: json, quality: record }) => {
      let parsed;
      try { parsed = config.validateAppConfig(JSON.parse(json)); } catch { return false; }
      if (record === null) return true;
      const ids = parsed.providers.flatMap(provider => provider.streams.map(stream => qualityStore.appSourceId({ instanceId: provider.id, id: stream.id })));
      try { return withFakeIndexedDb(JSON.parse(record), () => new qualityStore.AppQualityStore(ids).read()).then(() => true, () => false); }
      catch { return false; }
    },
    expected: expected => !('error' in expected),
  },
  pair_offset_feeds_identity: {
    legacy: async ({ a, b }) => attempt(async () => {
      const identity = await pairOffset.PairOffsetIdentity.forPair(webFeed(a), webFeed(b));
      return { digest: identity.key, reversed: identity.toCanonical(1) === -1 };
    }),
    expected: expected => ok(expected),
  },
  pair_offset_legacy_web_identity: {
    function: 'pair_offset_legacy_web_identity',
    legacy: async ({ a, b }) => attempt(async () => {
      const identity = await pairOffset.PairOffsetIdentity.forPair(webFeed(a), webFeed(b));
      return { digest: identity.key, reversed: identity.toCanonical(1) === -1 };
    }),
    expected: expected => ok(expected),
  },
  migrate_from_web_pair_offsets: {
    // The web keeps parse order in memory and sorts by key when it writes.
    legacy: async ({ json }) => attempt(() => [...pairRecord.parsePairOffsetRecords(JSON.parse(json))].sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([key, preference]) => ({ key, offsetMs: preference.offsetMs, enabled: preference.enabled, correspondence: preference.correspondence ?? null }))),
    expected: expected => { const value = ok(expected); return value === REFUSED ? REFUSED : value.records.map(record =>
      ({ key: record.key, offsetMs: record.offsetMs, enabled: record.enabled, correspondence: record.correspondence })); },
  },
  // Desktop's main process reads the same plaintext through its own store.
  'migrate_from_web_pair_offsets [desktop store]': {
    function: 'migrate_from_web_pair_offsets',
    legacy: async ({ json }, expected) => withDirectory(async directory => {
      writeFileSync(join(directory, 'pair-offsets.bin'), json);
      const store = new pairStore.PairOffsetStore(directory, plainEncryption);
      const keys = ok(expected) === REFUSED ? ['0'.repeat(64)] : ok(expected).records.map(record => record.key);
      const found = [];
      for (const key of keys) {
        const result = await store.read(key);
        if (!result.ok) return REFUSED;
        if (result.value) found.push({ key, offsetMs: result.value.offsetMs, enabled: result.value.enabled, correspondence: result.value.correspondence ?? null });
      }
      return ok(expected) === REFUSED ? (found.length ? found : []) : found;
    }),
    expected: expected => { const value = ok(expected); return value === REFUSED ? REFUSED : value.records.map(record =>
      ({ key: record.key, offsetMs: record.offsetMs, enabled: record.enabled, correspondence: record.correspondence })); },
  },
  admit_route_import: {
    legacy: async ({ bytes: input, offered }) => {
      try {
        const profile = routes.parseAppRoute(model, bytes(input), offered.map(appRouteKind).filter(Boolean));
        return { kind: profile.kind, endpoint: profile.endpoint, publicKey: profile.publicKey };
      } catch (error) { return { category: routeCategory(error) }; }
    },
    expected: expected => 'error' in expected ? { category: expected.error.category } :
      { kind: routeKindToken(expected.ok.kind), endpoint: expected.ok.endpoint, publicKey: expected.ok.publicKey },
  },
  // Web and desktop restore a stored profile (a string) by parse rules only.
  restore_route: {
    legacy: async ({ kind, configuration }) => {
      try {
        if (!appRouteKind(kind)) return REFUSED;
        const profile = routes.restoreAppRoute(model, appRouteKind(kind), text(configuration));
        return { endpoint: profile.endpoint, publicKey: profile.publicKey };
      } catch { return REFUSED; }
    },
    expected: expected => { const value = ok(expected); return value === REFUSED ? REFUSED : { endpoint: value.endpoint, publicKey: value.publicKey }; },
  },
  reveal_route_configuration: {
    legacy: async ({ route }) => attempt(() => routes.privateAppRouteConfiguration(routes.parseAppRoute(model, bytes(route.input.bytes),
      route.input.offered.map(appRouteKind).filter(Boolean)))),
    expected: expected => expected,
  },
  'migrate_from_web_route_inventory [desktop store]': {
    function: 'migrate_from_web_route_inventory',
    legacy: async ({ plain }) => withDirectory(async directory => {
      writeFileSync(join(directory, 'route-profiles.bin'), bytes(plain));
      const result = await new routeStore.RouteStore(directory, plainEncryption, () => {}).list();
      return result.ok ? result.value.map(summary => ({ ...summary })) : REFUSED;
    }),
    expected: expected => { const value = ok(expected); return value === REFUSED ? REFUSED :
      value.map(summary => ({ id: summary.id, name: summary.name, kind: routeKindToken(summary.kind), endpoint: summary.endpoint, publicKey: summary.publicKey })); },
  },
  migrate_from_web_twitch_grant: {
    legacy: async ({ record, instance }) => attempt(() => {
      const stored = twitchStore.validateTwitchAppStored(JSON.parse(text(record)), instance);
      if (!stored.grant) return { state: 'cleared' };
      if (stored.grant.refreshing) return { state: 'refreshing' };
      const grant = stored.grant;
      return { state: 'ready', userId: grant.userId, login: grant.login, savedAtMs: grant.savedAtMs, providerExpiresAtMs: grant.providerExpiresAtMs,
        retiringAccessToken: grant.retiringAccessToken !== null };
    }),
    expected: expected => {
      const value = ok(expected);
      if (value === REFUSED || value.clientMismatch) return REFUSED;
      if (value.state.kind !== 'ready') return { state: value.state.kind };
      return { state: 'ready', userId: value.userId, login: value.login, savedAtMs: value.savedAtMs, providerExpiresAtMs: value.providerExpiresAtMs,
        retiringAccessToken: value.retiringAccessToken };
    },
  },
  // Through TwitchAppAccount.check(): a stored grant is validated; the
  // committed record gives the login and the lifetime Twitch stated.
  parse_twitch_validate_response: {
    legacy: async ({ status, body, expectedUser }) => {
      // Without an expected user the stored pair names whichever user the
      // response does (the web always holds one), so only the response decides.
      let claimed; try { claimed = JSON.parse(text(body)).user_id; } catch {}
      const user = expectedUser ?? (twitchStore.validTwitchAppUser(claimed) ? claimed : '12345');
      const { account, written } = twitchController(twitchGrant({ userId: user }),
        { validate: { status, body: bytes(body) } });
      try {
        const result = await account.check();
        if (result !== 'connected') return REFUSED;
        const grant = written.at(-1);
        return { userId: grant.userId, login: grant.login, expiresInMs: grant.providerExpiresAtMs === null ? null : grant.providerExpiresAtMs - NOW };
      } finally { await account.dispose(); }
    },
    expected: expected => ok(expected),
  },
  // Through TwitchAppAccount.check() on a pair whose stated expiry passed: the
  // refresh exchange answers with the vector, then a validation that states
  // no lifetime, so the committed expiry is the token response's own.
  parse_twitch_token_response: {
    legacy: async ({ status, body }) => {
      const { account, written } = twitchController(twitchGrant({ providerExpiresAtMs: NOW - 1, savedAtMs: NOW - 10, validatedAtMs: NOW - 10 }),
        { token: { status, body: bytes(body) }, validate: validResponse });
      try {
        const result = await account.check();
        if (result !== 'connected') return REFUSED;
        const grant = written.at(-1);
        return { expiresInMs: grant.providerExpiresAtMs === null ? null : grant.providerExpiresAtMs - NOW };
      } finally { await account.dispose(); }
    },
    expected: expected => ok(expected),
  },
  decode_abema_bearer: {
    legacy: async ({ bearer, userId, nowMs }) => {
      try { return abemaPolicy.decodedAbemaGrant(core, bearer, userId, nowMs).expiresAtMs; }
      catch (error) { return error instanceof abemaPolicy.AbemaAccountError && error.category === 'EXPIRED' ? 'expired' : REFUSED; }
    },
    expected: expected => 'error' in expected ? (expected.error.kind === 'expired' ? 'expired' : REFUSED) : expected.ok,
  },
  migrate_from_desktop_abema_grant: {
    legacy: async ({ plain, instance }) => withDirectory(async directory => {
      mkdirSync(join(directory, 'abema-accounts'));
      writeFileSync(join(directory, 'abema-accounts', `${instance}.bin`), bytes(plain));
      try {
        const stored = await new abemaStore.AbemaAccountStore(directory, plainEncryption).read(instance);
        return stored ? { expiresAtMs: stored.expiresAtMs, acceptedAtMs: stored.acceptedAtMs, generation: stored.generation } : REFUSED;
      } catch { return REFUSED; }
    }),
    expected: expected => { const value = ok(expected); return value === REFUSED || !value.connected ? REFUSED :
      { expiresAtMs: value.expiresAtMs, acceptedAtMs: value.acceptedAtMs, generation: value.generation }; },
  },
};

// Suites that use another function's vectors through `$call` (routes) keep
// their own function name; the adapters above are keyed by suite function.
for (const [name, adapter] of Object.entries(adapters)) adapter.function ??= name;
adapters.parsed_route_info = { function: 'parsed_route_info', legacy: ({ route }) => adapters.admit_route_import.legacy(route.input),
  expected: expected => adapters.admit_route_import.expected({ ok: expected }) };

function suites() {
  const files = [];
  const walk = directory => {
    for (const name of readdirSync(directory).sort()) {
      const full = join(directory, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith('.json')) files.push(full);
    }
  };
  walk(vectors);
  return files.map(file => ({ file: relative(vectors, file), ...JSON.parse(readFileSync(file, 'utf8')) }));
}

async function disagreements() {
  const found = new Map();
  const covered = new Set();
  for (const suite of suites()) {
    for (const [name, adapter] of Object.entries(adapters)) {
      if (adapter.function !== suite.function) continue;
      covered.add(suite.file);
      for (const testCase of suite.cases) {
        // parsed_route_info and reveal take a route made by admit or restore.
        if (['parsed_route_info', 'reveal_route_configuration'].includes(suite.function) && testCase.input.route?.$call !== 'admit_route_import') continue;
        let legacy;
        try { legacy = await adapter.legacy(testCase.input, testCase.expected); } catch (error) { legacy = `threw ${error}`; }
        const expected = adapter.expected(testCase.expected);
        if (JSON.stringify(legacy) !== JSON.stringify(expected)) {
          found.set(`${suite.file}${name === adapter.function ? '' : ' ' + name.slice(name.indexOf('['))} :: ${testCase.name}`,
            { legacy, expected });
        }
      }
    }
  }
  return { found, covered };
}

test('web and desktop TypeScript disagree with the model only where the register says', async () => {
  const listed = JSON.parse(readFileSync(registerFile, 'utf8'));
  const { found, covered } = await disagreements();
  // TACHIAI_DIFFERENTIAL_DUMP=file writes the current disagreements, for review.
  if (process.env.TACHIAI_DIFFERENTIAL_DUMP) writeFileSync(process.env.TACHIAI_DIFFERENTIAL_DUMP,
    JSON.stringify([...found].map(([key, value]) => ({ case: key, ...value })), null, 1));
  const registered = new Map(listed.disagreements.map(entry => [entry.case, entry.reason]));
  const unexpected = [...found.keys()].filter(key => !registered.has(key)).map(key => `${key}: legacy ${JSON.stringify(found.get(key).legacy)
    } expected ${JSON.stringify(found.get(key).expected)}`.slice(0, 600));
  const resolved = [...registered.keys()].filter(key => !found.has(key));
  assert.deepEqual({ unexpected, resolved }, { unexpected: [], resolved: [] });
  // Every suite is either run here or listed as having no TypeScript equivalent.
  const uncovered = suites().map(suite => suite.file).filter(file => !covered.has(file) && !listed.skipped.some(entry => file.startsWith(entry.suites)));
  assert.deepEqual(uncovered, []);
});

// The saved grant record checks its client and scope without importing the
// core (the desktop main process compiles it alone); they are the core's.
test('the saved Twitch grant names the core client and scope', async () => {
  const grant = await web('twitch-app-grant'), policy = core.twitchAccountPolicy();
  assert.equal(grant.TWITCH_PROOF_CLIENT, policy.clientId);
  assert.equal(grant.TWITCH_PROOF_SCOPE, policy.catalogScope);
});
