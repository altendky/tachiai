import type { AbemaProtectedBinding } from './abema-protected-dash-policy';
import type { AbemaAppLiveScope, AbemaAppReplayScope, AbemaAppScope } from './abema-app-scope';

const episode = '394-72_s10_p8529';
const keys = (value: unknown, names: string[]): value is Record<string, unknown> => {
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  const actual = Reflect.ownKeys(value);
  return actual.every((name) => typeof name === 'string') && actual.map(String).sort().join(',') === [...names].sort().join(',') &&
    Object.values(Object.getOwnPropertyDescriptors(value)).every((descriptor) => 'value' in descriptor);
};
const refused = (): never => { throw new Error('Protected source binding refused'); };

// The shared core's ABEMA media, CDN and license URL rules (#991,
// packages/core/src/provider/abema/media.rs), for the ABEMA provider frame:
// its page runs the provider's pinned runtime and its policy does not let it
// compile the core's WebAssembly. Everywhere else calls the core: the packet
// checks below take the core's rules from a caller that has it (#1373).
// tests/abema-protected-media-rules.spec.ts runs every one of the core's vectors
// (conformance/provider/abema) against these, so they cannot drift.
export type AbemaMediaUrlVerdict = 'allowed' | 'size' | 'authority' | 'userInfo' | 'fragment' | 'path' | 'query' | 'owner' | 'source';
export type AbemaMediaSource = { kind: 'episode'; episodeId: string } | { kind: 'channel'; channelId: string; modern: boolean } |
  { kind: 'slot'; channelId: string; slotId: string };
export type AbemaLicenseBinding = { kind: 'unbound' } | { kind: 'episode'; episodeId: string } |
  { kind: 'channel'; channelId: string; modern: boolean } | { kind: 'slot'; channelId: string; slotId: string; continuous: boolean };

const CDN_SUFFIX = '-abematv.akamaized.net';
const LICENSE_PREFIX = 'https://license.p-c3-e.abema-tv.com/abematv-dash';
const LICENSE_KEYS = ['t', 'ct', 'cid', 'tt', 'tk', 'dt'];
const PC_DEVICES = ['pc_chrome', 'pc_unknown'];
const encoder = new TextEncoder();
const bytes = (text: string) => encoder.encode(text).length;

// No parameter properties: plain Node strips types but does not transform.
class Refused { readonly verdict: AbemaMediaUrlVerdict; constructor(verdict: AbemaMediaUrlVerdict) { this.verdict = verdict; } }

export function abemaCdnHost(host: string): boolean {
  if (!host.endsWith(CDN_SUFFIX)) return false;
  const prefix = host.slice(0, -CDN_SUFFIX.length);
  return prefix.length >= 1 && prefix.length <= 55 && prefix[0] !== '-' && /^[a-z0-9-]+$/.test(prefix);
}

// Every character allowed, or a % with two hex digits.
const escapedQuery = (query: string) => /^(?:[A-Za-z0-9\-_.!~*();/?:@&=+$,[\]]|%[0-9A-Fa-f]{2})*$/.test(query);
const plainPath = (path: string) => path.startsWith('/') && /^[A-Za-z0-9_./~$-]+$/.test(path) && !path.includes('//') &&
  !path.split('/').some(segment => segment === '.' || segment === '..');

interface MediaUrl { host: string; path: string; query?: string }
function mediaUrl(text: string, max: number): MediaUrl {
  if (bytes(text) > max) throw new Refused('size');
  if (!text.startsWith('https://')) throw new Refused('authority');
  let rest = text.slice('https://'.length);
  const end = rest.search(/[/?#]/), at = end < 0 ? rest.length : end;
  const authority = rest.slice(0, at); rest = rest.slice(at);
  const split = authority.lastIndexOf('@'), host = split < 0 ? authority : authority.slice(split + 1);
  if (!abemaCdnHost(host)) throw new Refused('authority');
  if (split >= 0) throw new Refused('userInfo');
  if (rest.includes('#')) throw new Refused('fragment');
  const mark = rest.indexOf('?'), path = mark < 0 ? rest : rest.slice(0, mark), query = mark < 0 ? undefined : rest.slice(mark + 1);
  if (!plainPath(path)) throw new Refused('path');
  if (query !== undefined && !escapedQuery(query)) throw new Refused('query');
  return { host, path, ...(query === undefined ? {} : { query }) };
}

// %XX decoded as bytes, then strict UTF-8; undefined when either fails.
function percentDecoded(part: string): string | undefined {
  const out: number[] = [];
  for (let at = 0; at < part.length;) {
    if (part[at] === '%') {
      const digits = part.slice(at + 1, at + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(digits)) return undefined;
      out.push(parseInt(digits, 16)); at += 3;
    } else {
      const point = part.codePointAt(at)!;
      out.push(...encoder.encode(String.fromCodePoint(point))); at += point > 0xffff ? 2 : 1;
    }
  }
  try { return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(out)); } catch { return undefined; }
}
const formDecoded = (value: string) => percentDecoded(value.replace(/\+/g, ' '));
// Java's URLEncoder.encode(value, "UTF-8").
function formEncoded(value: string): string {
  let out = '';
  for (const byte of encoder.encode(value)) {
    const character = String.fromCharCode(byte);
    out += /[A-Za-z0-9.\-*_]/.test(character) ? character : byte === 0x20 ? '+' : '%' + byte.toString(16).toUpperCase().padStart(2, '0');
  }
  return out;
}
const canonicalForm = (raw: string) => { const decoded = formDecoded(raw); return decoded !== undefined && formEncoded(decoded) === raw ? decoded : undefined; };

type Pairs = [string, string][];
function pairs(query: string): Pairs | undefined {
  const parts = query.split('&');
  if (parts.length > 64) return undefined;
  const result: Pairs = [];
  for (const part of parts) {
    const at = part.indexOf('=');
    if (at < 0) return undefined;
    const name = part.slice(0, at), value = part.slice(at + 1);
    if (!name || !value || formDecoded(value) === undefined || result.some(([seen]) => seen === name)) return undefined;
    result.push([name, value]);
  }
  return result;
}
const value = (list: Pairs, name: string) => list.find(([seen]) => seen === name)?.[1];
function tokenMatches(list: Pairs, token: string | undefined): boolean {
  const t = value(list, 't');
  return t !== undefined && (token === undefined || formDecoded(t) === token);
}
const identifier = (value: string, max: number) => value.length >= 1 && value.length <= max && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value);
const episodeSegment = (segment: string, episode: string) => segment === episode ||
  segment.startsWith(episode + '.') && /^[A-Za-z0-9_-]+$/.test(segment.slice(episode.length + 1));
const control = /\p{Cc}/u;
// Android's safeAbemaSeriesText: 1 to max UTF-16 units, not surrounded by
// Kotlin white space, without control or format characters.
const kotlinSpace = '[\\t-\\r\\x1c-\\x20\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const safeText = (value: string, max: number) => value.length >= 1 && value.length <= max &&
  !new RegExp('^' + kotlinSpace + '|' + kotlinSpace + '$').test(value) && !/[\p{Cc}\p{Cf}]/u.test(value);

function replayQuery(query: string, token: string | undefined): Pairs | undefined {
  const list = pairs(query);
  if (!list || list.some(([name, raw]) => formDecoded(name) !== name || /[\p{Cc} ]/u.test(formDecoded(raw) ?? '')) ||
    !tokenMatches(list, token) || value(list, 'enc') !== 'clear' || value(list, 'dtid') !== undefined) return undefined;
  return list;
}
function channelQuery(query: string, modern: boolean, token: string | undefined): boolean {
  const list = query.length >= 1 && query.length <= 3072 ? pairs(query) : undefined;
  if (!list) return false;
  const names = list.every(([name]) => /^[A-Za-z][A-Za-z0-9]{0,32}$/.test(name) &&
    (['t', 'enc', 'dt', 'ut', 'sw'].includes(name) || modern && name === 'dtid')) &&
    ['t', 'enc', 'dt', 'ut'].every(name => value(list, name) !== undefined);
  const dtid = value(list, 'dtid'), device = dtid === undefined || (() => {
    const decoded = canonicalForm(dtid);
    return decoded !== undefined && bytes(decoded) >= 1 && bytes(decoded) <= 256 && /^[\x21-\x7e]+$/.test(decoded);
  })();
  const sw = value(list, 'sw');
  return names && device && tokenMatches(list, token) && value(list, 'enc') === 'clear' && value(list, 'ut') === '1' &&
    PC_DEVICES.includes(value(list, 'dt') ?? '') && (sw === undefined || sw === '0');
}
function slotQuery(query: string, token: string | undefined): boolean {
  const list = pairs(query);
  if (!list) return false;
  const names = list.map(([name]) => name).sort().join(',');
  const sw = value(list, 'sw'), t = value(list, 't'), decoded = t === undefined ? undefined : canonicalForm(t);
  return (names === 'ccf,dt,enc,t,ut' || names === 'ccf,dt,enc,sw,t,ut') && !query.split('&').some(part => part.split('=').length !== 2) &&
    value(list, 'enc') === 'clear' && value(list, 'ut') === '1' && value(list, 'ccf') === '0' &&
    PC_DEVICES.includes(value(list, 'dt') ?? '') && (sw === undefined || sw === '0') &&
    decoded !== undefined && safeText(decoded, 2048) && tokenMatches(list, token);
}

function sourceVerdict(text: string, source: AbemaMediaSource, token: string | undefined): AbemaMediaUrlVerdict {
  const owner = source.kind === 'episode' ? identifier(source.episodeId, 128) : source.kind === 'channel' ? identifier(source.channelId, 64) :
    identifier(source.channelId, 64) && identifier(source.slotId, 64);
  if (!owner) return 'owner';
  const url = mediaUrl(text, 2048);
  if (!url.path.endsWith('.mpd')) return 'source';
  const query = url.query ?? '';
  let allowed: boolean;
  if (source.kind === 'episode') {
    if (!url.path.split('/').some(segment => episodeSegment(segment, source.episodeId))) return 'source';
    allowed = query.length <= 1024 && replayQuery(query, token) !== undefined;
  } else if (source.kind === 'channel') {
    if (!url.path.startsWith(`/channel/${source.channelId}/`)) return 'source';
    allowed = channelQuery(query, source.modern, token);
  } else {
    if (!url.path.split('/').includes(source.slotId)) return 'source';
    allowed = slotQuery(query, token);
  }
  return allowed ? 'allowed' : 'query';
}

const verdict = (read: () => AbemaMediaUrlVerdict): AbemaMediaUrlVerdict => {
  try { return read(); } catch (error) { if (error instanceof Refused) return error.verdict; throw error; }
};

export function abemaMediaSourceVerdict(url: string, source: AbemaMediaSource, mediaToken?: string | null): AbemaMediaUrlVerdict {
  return verdict(() => sourceVerdict(url, source, mediaToken ?? undefined));
}

// One pair the provider's manifest-query builder adds, not encoded.
export type AbemaQueryPair = { name: string; value: string };
export type AbemaReplayStream = { technology: string; systemId: string; rawKey: boolean; adMode: string };
export function abemaReplayStreamAllowed(stream: AbemaReplayStream): boolean {
  return stream.technology === 'dash' && stream.systemId === '81376844-f976-481e-a84e-cc25d39b0b33' && !stream.rawKey &&
    ['NONE', 'CSAI', 'ABEMA_DEFAULT'].includes(stream.adMode);
}
export function abemaReplaySourceBound(url: string, advertised: string, episodeId: string, mediaToken: string,
  manifestQuery: readonly AbemaQueryPair[]): boolean {
  const source: AbemaMediaSource = { kind: 'episode', episodeId };
  if (abemaMediaSourceVerdict(url, source, mediaToken) !== 'allowed') return false;
  let selected: MediaUrl, original: MediaUrl;
  try { selected = mediaUrl(url, 2048); original = mediaUrl(advertised, 2048); } catch { return false; }
  if (!original.path.endsWith('.mpd') || !original.path.split('/').some(segment => episodeSegment(segment, episodeId))) return false;
  const initial = original.query === undefined ? [] : pairs(original.query);
  if (!initial || initial.some(([name]) => ['t', 'enc', 'dtid'].includes(name) || formDecoded(name) !== name)) return false;
  const chosen = replayQuery(selected.query ?? '', mediaToken);
  const added = manifestQuery.every(({ name, value: item }, at) => !['t', 'enc', 'dtid'].includes(name) &&
    !initial.some(([seen]) => seen === name) && !manifestQuery.slice(0, at).some(seen => seen.name === name) &&
    !!chosen?.some(([seen, raw]) => seen === name && formDecoded(raw) === item));
  return !!chosen && selected.host === original.host && selected.path === original.path &&
    chosen.length === initial.length + manifestQuery.length + 2 &&
    initial.every(([name, item]) => chosen.some(([seen, raw]) => seen === name && raw === item)) && added;
}

export function abemaDeclaredMediaVerdict(url: string, manifest: string): AbemaMediaUrlVerdict {
  let source: MediaUrl;
  try { source = mediaUrl(manifest, 2048); } catch { return 'source'; }
  return verdict(() => {
    const file = mediaUrl(url, 2048);
    return file.host !== source.host ? 'authority' : file.query !== undefined ? 'query' : 'allowed';
  });
}

// The shared core's CDN review of a playback origin (#1553,
// packages/core/src/provider/abema/cdn_review.rs), as Android's
// AbemaCdnApprovalPolicy reviews it: an exactly refused origin is rejected,
// the approved family and exactly approved origins are approved, and any
// other origin is pending approval. Null for a URL whose origin cannot be
// reviewed: not https, user info, a port other than 443, or a host that is
// not at least two DNS labels. Only the lowercase origin is kept. The core's
// exact lists are empty; an approval is recorded in
// docs/src/project/media-origin-approvals.md and added to both.
export type AbemaCdnStage = 'selectedManifest' | 'declaredMedia';
export interface AbemaCdnReviewRecord {
  firstSeenMs: number; decision: 'approved' | 'pending' | 'rejected'; stage: AbemaCdnStage;
  rule: 'abematvAkamaiFamily' | 'approvedExact' | 'rejectedExact' | 'unknownOrigin'; pattern: string;
}
const CDN_APPROVED_EXACT: readonly string[] = [];
const CDN_REJECTED_EXACT: readonly string[] = [];
const dnsLabel = (label: string) => /^[a-z0-9-]{1,63}$/.test(label) && !label.startsWith('-') && !label.endsWith('-');
export function abemaCdnReview(url: string, stage: AbemaCdnStage, nowMs: number): AbemaCdnReviewRecord | null {
  if (!url.startsWith('https://')) return null;
  const rest = url.slice('https://'.length), end = rest.search(/[/?#]/);
  const authority = end < 0 ? rest : rest.slice(0, end);
  if (!/^[\x00-\x7f]*$/.test(authority) || authority.includes('@')) return null;
  const colon = authority.lastIndexOf(':');
  let host = authority;
  if (colon >= 0) {
    const port = authority.slice(colon + 1);
    if (port !== '' && !(/^[0-9]+$/.test(port) && Number(port) === 443)) return null;
    host = authority.slice(0, colon);
  }
  host = host.toLowerCase();
  const labels = host.split('.');
  if (host.length < 1 || host.length > 253 || labels.length < 2 || !labels.every(dnsLabel)) return null;
  const origin = `https://${host}`;
  const [decision, rule]: [AbemaCdnReviewRecord['decision'], AbemaCdnReviewRecord['rule']] =
    CDN_REJECTED_EXACT.includes(origin) ? ['rejected', 'rejectedExact'] :
      abemaCdnHost(host) ? ['approved', 'abematvAkamaiFamily'] :
        CDN_APPROVED_EXACT.includes(origin) ? ['approved', 'approvedExact'] : ['pending', 'unknownOrigin'];
  return { firstSeenMs: nowMs, decision, stage, rule, pattern: `${origin}/<redacted-path>` };
}

export function abemaLicenseAllowed(url: string, method: string, binding: AbemaLicenseBinding, mediaToken?: string | null): boolean {
  if (bytes(url) > 4096 || !['POST', 'OPTIONS'].includes(method) || !url.startsWith(LICENSE_PREFIX + '?')) return false;
  const query = url.slice(LICENSE_PREFIX.length + 1);
  if (query.length < 1 || query.length > 3072 || !escapedQuery(query)) return false;
  const list = pairs(query);
  if (!list) return false;
  const fields = list.every(([name, raw]) => LICENSE_KEYS.includes(name) && !control.test(formDecoded(raw) ?? '')) &&
    tokenMatches(list, mediaToken ?? undefined) && [undefined, 'web_android'].includes(value(list, 'dt'));
  const exact = (ct: string, cid: string) => list.length === 3 && value(list, 'ct') === ct && value(list, 'cid') === cid;
  const bound = binding.kind === 'unbound' ? true :
    binding.kind === 'episode' ? identifier(binding.episodeId, 128) && value(list, 'ct') === 'program' && value(list, 'cid') === binding.episodeId :
      binding.kind === 'channel' ? !binding.modern && identifier(binding.channelId, 64) && exact('channel', binding.channelId) :
        identifier(binding.channelId, 64) && identifier(binding.slotId, 64) &&
          (exact('slot', binding.slotId) || binding.continuous && exact('channel', binding.channelId));
  return fields && bound;
}

// The media rules a packet is checked with: the shared core's own, where the
// caller has it, or this frame's tested copy.
export interface AbemaMediaRules {
  abemaMediaSourceVerdict(url: string, source: AbemaMediaSource, mediaToken?: string | null): AbemaMediaUrlVerdict;
  abemaReplaySourceBound(url: string, advertised: string, episodeId: string, mediaToken: string,
    manifestQuery: AbemaQueryPair[]): boolean;
  abemaReplayStreamAllowed(stream: AbemaReplayStream): boolean;
  abemaLicenseAllowed(url: string, method: string, binding: AbemaLicenseBinding, mediaToken?: string | null): boolean;
}
const frameRules: AbemaMediaRules = { abemaMediaSourceVerdict, abemaReplaySourceBound, abemaReplayStreamAllowed, abemaLicenseAllowed };

// Same contract as abemaAppReplayScope. This module keeps no runtime imports:
// the playback protocol tests load it directly with plain Node, which cannot
// resolve the extensionless imports Vite allows.
const scopeId = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
function replayScope(value: unknown): Readonly<AbemaAppReplayScope> {
  if (!keys(value, ['mode', 'sourceId', 'episodeId'])) refused();
  const scope = value as Record<string, unknown>;
  if (scope.mode !== 'app' || typeof scope.sourceId !== 'string' || !new RegExp('^' + scopeId + ':' + scopeId + '$').test(scope.sourceId) ||
    typeof scope.episodeId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/.test(scope.episodeId)) refused();
  return Object.freeze({ mode: 'app', sourceId: scope.sourceId as string, episodeId: scope.episodeId as string });
}
// Same contract as abemaAppLiveScope.
const liveId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value);
function liveScope(value: unknown): Readonly<AbemaAppLiveScope> {
  const slot = keys(value, ['mode', 'sourceId', 'channelId', 'slotId']);
  if (!slot && !keys(value, ['mode', 'sourceId', 'channelId'])) refused();
  const scope = value as Record<string, unknown>;
  if (scope.mode !== 'live' || typeof scope.sourceId !== 'string' || !new RegExp('^' + scopeId + ':' + scopeId + '$').test(scope.sourceId) ||
    !liveId(scope.channelId) || slot && !liveId(scope.slotId)) refused();
  return Object.freeze({ mode: 'live', sourceId: scope.sourceId as string, channelId: scope.channelId as string,
    ...(slot ? { slotId: scope.slotId as string } : {}) });
}

// Independent renderer binding. The parent/Node owners also validate the
// original fresh source/session/configuration packet before launching this page.
export function protectedReplayBinding(value: unknown, now = performance.now(), wall = Date.now(), expectedScope?: AbemaAppReplayScope,
  rules: AbemaMediaRules = frameRules): AbemaProtectedBinding {
  const scope = expectedScope ? replayScope(expectedScope) : undefined, expectedEpisode = scope?.episodeId ?? episode;
  if (!keys(value, ['request', 'userId', 'licenseUri', 'deadlineMs'])) refused();
  const packet = value as Record<string, unknown>, request = packet.request;
  if (!keys(request, ['episodeId', 'nonce', 'uri', 'advertisement', 'mediaToken', 'protection', 'adMode', 'clockSampleNs', 'deadlineNs', 'expiresAtMs'])) refused();
  const input = request as Record<string, unknown>;
  if (input.episodeId !== expectedEpisode || typeof input.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(input.nonce) ||
    input.protection !== 'CUSTOM' || typeof input.adMode !== 'string' ||
    typeof input.mediaToken !== 'string' || !/^[\x21-\x7e]{1,8192}$/.test(input.mediaToken) ||
    typeof packet.userId !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(packet.userId) ||
    typeof packet.licenseUri !== 'string' || typeof packet.deadlineMs !== 'number' || !Number.isFinite(packet.deadlineMs) ||
    packet.deadlineMs <= now || !scope && packet.deadlineMs > now + 120000 ||
    !Number.isSafeInteger(input.expiresAtMs) || (input.expiresAtMs as number) <= wall || (input.expiresAtMs as number) >= 100000000000000 ||
    ![input.clockSampleNs, input.deadlineNs].every((time) => typeof time === 'string' && /^[1-9][0-9]{0,19}$/.test(time))) refused();
  const sample = BigInt(input.clockSampleNs as string), end = BigInt(input.deadlineNs as string);
  if (end <= sample || end > sample + 120000000000n ||
    !scope && (packet.deadlineMs as number) - now > Number(end - sample) / 1000000) refused();
  const advertised = input.advertisement;
  // manifestQuery: the provider's manifest-query pairs, none when absent.
  if (!keys(advertised, ['uri', 'systemId', 'adMode']) && !keys(advertised, ['uri', 'systemId', 'adMode', 'manifestQuery'])) refused();
  const advertisement = advertised as Record<string, unknown>;
  const modes = new Map<unknown, string>([[0, 'NONE'], [1, 'ABEMA_DEFAULT'], [4, 'CSAI'],
    ['AD_INSERTION_MODE_NONE', 'NONE'], ['AD_INSERTION_MODE_ABEMA_DEFAULT', 'ABEMA_DEFAULT'], ['AD_INSERTION_MODE_CSAI', 'CSAI']]);
  const query = advertisement.manifestQuery ?? [];
  // The app page checked the stream's technology and raw-key verdict with the
  // shared core; this frame sees the advertised system ID and ad mode.
  if (typeof advertisement.systemId !== 'string' || modes.get(advertisement.adMode) !== input.adMode ||
    !rules.abemaReplayStreamAllowed({ technology: 'dash', systemId: advertisement.systemId, rawKey: false, adMode: input.adMode as string }) ||
    !Array.isArray(query) || query.length > 64 ||
    !query.every(pair => keys(pair, ['name', 'value']) && typeof pair.name === 'string' && typeof pair.value === 'string')) refused();
  const token = input.mediaToken as string;
  const manifestQuery = (query as AbemaQueryPair[]).map(({ name, value }) => ({ name, value }));
  if (typeof input.uri !== 'string' || typeof advertisement.uri !== 'string' ||
    !rules.abemaReplaySourceBound(input.uri, advertisement.uri, expectedEpisode, token, manifestQuery) ||
    !rules.abemaLicenseAllowed(packet.licenseUri as string, 'POST', { kind: 'episode', episodeId: expectedEpisode }, token)) refused();
  return Object.freeze({ uri: input.uri as string, nonce: input.nonce as string, episodeId: expectedEpisode,
    mediaToken: input.mediaToken as string, licenseUri: packet.licenseUri as string, userId: packet.userId as string,
    deadlineMs: packet.deadlineMs as number, expiresAtMs: input.expiresAtMs as number, ...(scope ? { scope } : {}) });
}

export type AbemaLiveContent = 'channel' | 'slot';
// Android's legacy selector output (native-bootstrap.js usableChannelPlaylist,
// usableSlotPlaylist and their closed query checks): the exact channel or slot
// MPD on the reviewed CDN family, Clear Key encryption and the PC device types.
export function abemaLiveSource(value: unknown, content: AbemaLiveContent, channelId: string, id: string, token: string,
  rules: AbemaMediaRules = frameRules): void {
  if (typeof value !== 'string' || rules.abemaMediaSourceVerdict(value, content === 'channel' ? { kind: 'channel', channelId: id, modern: false } :
    { kind: 'slot', channelId, slotId: id }, token) !== 'allowed') refused();
}
// Android's prepareLegacyLicense: the unchanged ClearKey endpoint bound to the
// selected channel or slot by exactly t, cid and ct.
export function abemaLiveLicense(value: unknown, content: AbemaLiveContent, channelId: string, id: string, token: string,
  rules: AbemaMediaRules = frameRules): void {
  if (typeof value !== 'string' || !rules.abemaLicenseAllowed(value, 'POST', content === 'channel' ? { kind: 'channel', channelId: id, modern: false } :
    { kind: 'slot', channelId, slotId: id, continuous: false }, token)) refused();
}

// Live counterpart of protectedReplayBinding. A channel has no provider viewing
// window (expiresAtMs null, held as Infinity); a broadcast catch-up keeps its
// Free window. A slot airing now plays its channel.
export function protectedLiveBinding(value: unknown, now = performance.now(), wall = Date.now(), expectedScope?: AbemaAppLiveScope,
  rules: AbemaMediaRules = frameRules): AbemaProtectedBinding {
  if (!expectedScope) refused();
  const scope = liveScope(expectedScope);
  if (!keys(value, ['request', 'userId', 'licenseUri', 'deadlineMs'])) refused();
  const packet = value as Record<string, unknown>, request = packet.request;
  if (!keys(request, ['contentType', 'contentId', 'nonce', 'uri', 'mediaToken', 'clockSampleNs', 'deadlineNs', 'expiresAtMs'])) refused();
  const input = request as Record<string, unknown>, content = input.contentType;
  if (content !== 'channel' && content !== 'slot' || input.contentId !== (content === 'channel' ? scope.channelId : scope.slotId) ||
    typeof input.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(input.nonce) ||
    typeof input.mediaToken !== 'string' || !/^[\x21-\x7e]{1,8192}$/.test(input.mediaToken) ||
    typeof packet.userId !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(packet.userId) ||
    typeof packet.deadlineMs !== 'number' || Number.isNaN(packet.deadlineMs) || packet.deadlineMs <= now ||
    (content === 'channel' ? input.expiresAtMs !== null : !Number.isSafeInteger(input.expiresAtMs) ||
      (input.expiresAtMs as number) <= wall || (input.expiresAtMs as number) >= 100000000000000) ||
    ![input.clockSampleNs, input.deadlineNs].every((time) => typeof time === 'string' && /^[1-9][0-9]{0,19}$/.test(time))) refused();
  const sample = BigInt(input.clockSampleNs as string), end = BigInt(input.deadlineNs as string);
  if (end <= sample || end > sample + 120000000000n) refused();
  const id = input.contentId as string, token = input.mediaToken as string;
  abemaLiveSource(input.uri, content as AbemaLiveContent, scope.channelId, id, token, rules);
  abemaLiveLicense(packet.licenseUri, content as AbemaLiveContent, scope.channelId, id, token, rules);
  return Object.freeze({ uri: input.uri as string, nonce: input.nonce as string, episodeId: id, mediaToken: token,
    licenseUri: packet.licenseUri as string, userId: packet.userId as string, deadlineMs: packet.deadlineMs as number,
    expiresAtMs: input.expiresAtMs === null ? Infinity : input.expiresAtMs as number,
    live: Object.freeze({ type: content as AbemaLiveContent, id }), scope });
}

// The packet contract for the scope: a live channel/slot, or a replay.
export function protectedAppBinding(value: unknown, now = performance.now(), wall = Date.now(), expectedScope?: AbemaAppScope,
  rules: AbemaMediaRules = frameRules): AbemaProtectedBinding {
  return expectedScope?.mode === 'live' ? protectedLiveBinding(value, now, wall, expectedScope, rules) :
    protectedReplayBinding(value, now, wall, expectedScope, rules);
}
