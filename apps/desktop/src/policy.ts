// Pure desktop app policy. Nothing here imports Electron, so the same rules
// are unit-tested directly and the Electron wiring stays thin.
import { extname, isAbsolute, join, relative, sep } from 'node:path';
import type { AppRouteKind } from '#shared/app-route-profile';

export const APP_SCHEME = 'tachiai';
export const APP_ORIGIN = 'tachiai://app';
export const APP_BASE = '/harness/';
export const APP_ENTRY = `${APP_ORIGIN}${APP_BASE}app.html`;
export const APP_PARTITION = 'persist:tachiai';

const schemeHost = (url: URL, host: string) => url.protocol === `${APP_SCHEME}:` && url.host === host &&
  !url.username && !url.password && !url.port;
const sameAppOrigin = (url: URL) => schemeHost(url, 'app');

// Provider-supplied code runs only in its provider's own origin, never the
// app's, so it cannot reach the app window or anything the app exposes. Each
// provider host of the app scheme serves only its frame pages and the files
// they load. The web app picks the same origins (provider-frame-channel.ts).
export interface ProviderFrameHost { pages: readonly string[]; directories: readonly string[] }
export const PROVIDER_FRAME_HOSTS: Readonly<Record<string, ProviderFrameHost>> = {
  abema: { pages: ['abema-app-worker-host.html', 'abema-app-player.html'], directories: ['assets', 'abema-app-runtime'] },
};
export const providerFrameOrigin = (provider: string) => `${APP_SCHEME}://${provider}`;
const providerFrameHost = (url: URL) => Object.keys(PROVIDER_FRAME_HOSTS).find(name => schemeHost(url, name));

function parse(value: string): URL | undefined {
  try { return new URL(value); } catch { return undefined; }
}

export function isAppUrl(value: string): boolean {
  const url = parse(value);
  return url !== undefined && sameAppOrigin(url);
}

// The provider whose frame origin this URL belongs to, if any.
export function providerFrameOf(value: string): string | undefined {
  const url = parse(value);
  return url ? providerFrameHost(url) : undefined;
}

// Maps an app-scheme URL to one file under the built web root. Every segment
// is decoded once and checked, so encoded separators or dot segments cannot
// escape the root; the query and fragment never select a file. A provider
// frame origin resolves only its allowlisted pages and directories.
export function resolveAppAsset(root: string, value: string): string | undefined {
  const url = parse(value);
  const provider = url && providerFrameHost(url);
  if (!url || !(sameAppOrigin(url) || provider) || !url.pathname.startsWith(APP_BASE)) return undefined;
  const raw = url.pathname.slice(APP_BASE.length);
  const segments = raw === '' ? ['index.html'] : raw.split('/');
  if (segments.at(-1) === '') segments[segments.length - 1] = 'index.html';
  const decoded: string[] = [];
  for (const segment of segments) {
    let part: string;
    try { part = decodeURIComponent(segment); } catch { return undefined; }
    if (part === '' || part === '.' || part === '..' || /[\\/\0]/.test(part) || /[\u0000-\u001f]/.test(part)) return undefined;
    decoded.push(part);
  }
  if (provider) {
    const allowed = PROVIDER_FRAME_HOSTS[provider];
    if (decoded.length === 1 ? !allowed.pages.includes(decoded[0]) : !allowed.directories.includes(decoded[0])) return undefined;
  }
  const file = join(root, ...decoded);
  const inside = relative(root, file);
  if (inside === '' || inside.startsWith(`..${sep}`) || inside === '..' || isAbsolute(inside)) return undefined;
  return file;
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.mpd': 'application/dash+xml',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.mp4': 'video/mp4',
  '.m4s': 'video/iso.segment',
  '.m4a': 'audio/mp4',
  '.m4v': 'video/mp4',
  '.ts': 'video/mp2t',
  '.vtt': 'text/vtt; charset=utf-8',
};

export const contentType = (file: string) => CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';

// Cross-origin relief for exact provider requests. Several provider servers
// refuse or do not grant this app's origin, as earlier browser trials showed.
// The app is not a browser tab, so the main process removes the request
// Origin for the exact requests below (and their preflights) and grants the
// app origin on the response, as a native client would never be limited by
// CORS. Every other request keeps ordinary CORS.
export interface CorsRule {
  name: string;
  // Electron request filter patterns covering this rule's URLs.
  patterns: readonly string[];
  // Request methods admitted; a preflight must ask for one of these.
  methods: readonly string[];
  // Non-safelisted request headers a preflight may ask for (lowercase).
  headers: readonly string[];
  // The exact URL shape, checked after the generic https/userinfo/port checks.
  matches(url: URL): boolean;
  // Response headers the page must read beyond the CORS-safelisted ones.
  exposed?: readonly string[];
  // The origins whose requests this rule admits, and which its response then
  // grants. Without it, the rule admits only the app origin.
  origins?: readonly string[];
}

const host = (url: URL, name: string) => url.hostname === name;
const path = (url: URL, pattern: RegExp, query = false) => pattern.test(url.pathname) && (query || url.search === '');

// Twitch media: the same scoped rule the browser trials used through Headerly
// and the trial driver. OAuth, Helix and GraphQL are untouched.
const TWITCH_MEDIA_SUFFIXES = ['ttvnw.net', 'twitchcdn.net'] as const;
const TWITCH_MEDIA_HOSTS = ['dgeft87wbj63p.cloudfront.net'] as const;

export const TWITCH_MEDIA_RULE: CorsRule = {
  name: 'twitch-media',
  patterns: [...TWITCH_MEDIA_SUFFIXES.map(suffix => `https://*.${suffix}/*`), ...TWITCH_MEDIA_HOSTS.map(name => `https://${name}/*`)],
  methods: ['GET', 'HEAD'],
  headers: [],
  matches: url => TWITCH_MEDIA_SUFFIXES.some(suffix => url.hostname === suffix || url.hostname.endsWith(`.${suffix}`)) ||
    (TWITCH_MEDIA_HOSTS as readonly string[]).includes(url.hostname),
};

// ABEMA setup and metadata: the requests the app's ABEMA adapter makes from
// the page. ABEMA refused the guest login and media-token preflights from
// localhost and hosted origins. The media CDN also answered the provider
// frame origin, so media is not listed. The license endpoint answered
// localhost but refuses the provider frame origin (#1256): see ABEMA_LICENSE_RULE.
const ABEMA_SERVICE_HOST = 'api.p-c3-e.abema-tv.com';
const ABEMA_PLAYBACK_HOST = 'streaming-api-cf.p-c2-x.abema-tv.com';
// The two region resources the region page may name (abema-account-policy.ts ABEMA_REGION_HOSTS).
const ABEMA_REGION_CDN_HOSTS: readonly string[] = ['ds-glb-linear-abematv.akamaized.net', 'ds-linear-abematv.akamaized.net'];
export const ABEMA_API_RULES: readonly CorsRule[] = [
  { name: 'abema-guest', patterns: ['https://abema.tv/api/auth/login/guest'], methods: ['POST'], headers: ['content-type'],
    matches: url => host(url, 'abema.tv') && path(url, /^\/api\/auth\/login\/guest$/) },
  { name: 'abema-profile', patterns: [`https://${ABEMA_SERVICE_HOST}/v1/users/*`], methods: ['GET'], headers: ['authorization'],
    matches: url => host(url, ABEMA_SERVICE_HOST) && path(url, /^\/v1\/users\/[A-Za-z0-9_-]{1,256}$/) },
  { name: 'abema-media-token', patterns: [`https://${ABEMA_SERVICE_HOST}/v1/media/token*`], methods: ['GET'], headers: ['authorization'],
    matches: url => host(url, ABEMA_SERVICE_HOST) && path(url, /^\/v1\/media\/token$/, true) },
  { name: 'abema-program', patterns: [`https://${ABEMA_SERVICE_HOST}/v1/video/programs/*`], methods: ['GET'], headers: ['authorization'],
    matches: url => host(url, ABEMA_SERVICE_HOST) && path(url, /^\/v1\/video\/programs\/[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/) },
  { name: 'abema-playback-resources', patterns: [`https://${ABEMA_PLAYBACK_HOST}/v1/playbackResources/*`], methods: ['GET'], headers: [],
    matches: url => host(url, ABEMA_PLAYBACK_HOST) && path(url, /^\/v1\/playbackResources\/[A-Za-z0-9_:.~-]{1,256}$/) },
  // The catalog compares Content-Length with the body only for an unencoded
  // response, so it must see Content-Encoding (#1180): ABEMA sends gzip. A 429
  // carries Retry-After, which the core's rule reads, as on Android (#1185).
  { name: 'abema-channels', patterns: ['https://api.abema.io/v1/channels'], methods: ['GET'], headers: [], exposed: ['content-encoding', 'retry-after'],
    matches: url => host(url, 'api.abema.io') && path(url, /^\/v1\/channels$/) },
  // A broadcast slot (#885), as Android's guest slot preparation: the fixed
  // public region page, the region CDN check it names, then the slot itself.
  { name: 'abema-slot', patterns: [`https://${ABEMA_SERVICE_HOST}/v1/media/slots/*`], methods: ['GET'], headers: ['authorization'],
    matches: url => host(url, ABEMA_SERVICE_HOST) && path(url, /^\/v1\/media\/slots\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/, true) &&
      url.search === '?include=payperview' },
  // A saved series' episodes (#550): the content-list chain ABEMA's series
  // page uses (#622), with exactly the queries the app's series adapter builds.
  { name: 'abema-contentlist-series', patterns: [`https://${ABEMA_SERVICE_HOST}/v1/contentlist/series/*`], methods: ['GET'], headers: ['authorization'],
    matches: url => host(url, ABEMA_SERVICE_HOST) && path(url, /^\/v1\/contentlist\/series\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/, true) &&
      url.search === '?includes=liveEvent%2Cslot' },
  { name: 'abema-contentlist-sections', patterns: [`https://${ABEMA_SERVICE_HOST}/v1/contentlist/episodeGroups/*`], methods: ['GET'], headers: ['authorization'],
    matches: url => host(url, ABEMA_SERVICE_HOST) && path(url, /^\/v1\/contentlist\/episodeGroups\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}\/sections$/, true) &&
      /^\?seasonId=[A-Za-z0-9][A-Za-z0-9_-]{0,127}&premiumUser=false$/.test(url.search) },
  { name: 'abema-contentlist-contents', patterns: [`https://${ABEMA_SERVICE_HOST}/v1/contentlist/episodeGroups/*`], methods: ['GET'], headers: ['authorization'],
    matches: url => host(url, ABEMA_SERVICE_HOST) && path(url, /^\/v1\/contentlist\/episodeGroups\/[A-Za-z0-9][A-Za-z0-9_-]{0,127}\/contents$/, true) &&
      /^\?seasonId=[A-Za-z0-9][A-Za-z0-9_-]{0,127}&orderType=desc&limit=20&offset=(?:0|[1-9][0-9]{0,3})&includes=liveEvent%2Cslot&viewingTypes=[1-9][0-9]?(?:%2C[1-9][0-9]?){0,3}$/.test(url.search) },
  { name: 'abema-region-page', patterns: ['https://abema.tv/now-on-air/abema-news'], methods: ['GET'], headers: [],
    matches: url => host(url, 'abema.tv') && path(url, /^\/now-on-air\/abema-news$/) },
  { name: 'abema-region-cdn', patterns: ABEMA_REGION_CDN_HOSTS.map(name => `https://${name}/region`), methods: ['GET'], headers: [],
    matches: url => ABEMA_REGION_CDN_HOSTS.includes(url.hostname) && path(url, /^\/region$/) },
];

// ABEMA's ClearKey license exchange (#1256): the one JSON POST the player
// frame's key session sends, from the frame origin, never the app's. Live
// channels and slots name t, ct and cid; a replay program may add the
// template's tt, tk or dt. The body is neither read nor changed.
const ABEMA_LICENSE_HOST = 'license.p-c3-e.abema-tv.com';
const ABEMA_LICENSE_QUERY: readonly string[] = ['t', 'ct', 'cid', 'tt', 'tk', 'dt'];
const abemaLicenseQuery = (url: URL) => {
  const names = [...url.searchParams.keys()];
  return names.length === new Set(names).size && names.every(name => ABEMA_LICENSE_QUERY.includes(name)) &&
    (url.searchParams.get('t') ?? '') !== '' &&
    ['channel', 'slot', 'program'].includes(url.searchParams.get('ct') ?? '') &&
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/.test(url.searchParams.get('cid') ?? '');
};
export const ABEMA_LICENSE_RULE: CorsRule = {
  name: 'abema-license', origins: [providerFrameOrigin('abema')],
  patterns: [`https://${ABEMA_LICENSE_HOST}/abematv-dash*`], methods: ['POST'], headers: ['content-type'],
  matches: url => host(url, ABEMA_LICENSE_HOST) && path(url, /^\/abematv-dash$/, true) && abemaLicenseQuery(url),
};

// ABEMA media: the manifests and segments ABEMA's player frame requests from
// its own origin, on the CDN family the frame accepts as its media origin
// (abema-provider-frame-entry.ts). The CDN grants foreign origins its
// successes; the grant here makes its error statuses readable too (#1279), so
// the frame reads a 403 or 503 as the status Android's player reads, and the
// shared core's retry rule and failure reason see the same answer.
export const ABEMA_MEDIA_RULE: CorsRule = {
  name: 'abema-media', origins: [providerFrameOrigin('abema')],
  patterns: ['https://*.akamaized.net/*'], methods: ['GET', 'HEAD'], headers: [],
  matches: url => /^[a-z0-9][a-z0-9-]{0,54}-abematv\.akamaized\.net$/.test(url.hostname),
};

export const PROVIDER_CORS_RULES: readonly CorsRule[] = [TWITCH_MEDIA_RULE, ...ABEMA_API_RULES, ABEMA_LICENSE_RULE, ABEMA_MEDIA_RULE];

export interface ProviderRequest {
  url: string;
  method: string;
  resourceType: string;
  requestHeaders: Record<string, string>;
}

export interface CorsAdmission {
  rule: string;
  preflight: boolean;
  // For a preflight: the method and headers it asked for, already admitted.
  method: string;
  headers: readonly string[];
  // For a request: its rule's exposed response headers, if any.
  exposed?: readonly string[];
  // The request's origin, when its rule names its own origins. The response
  // grants this origin instead of the app's.
  origin?: string;
}

const headerValues = (headers: Record<string, string>, name: string) =>
  Object.entries(headers).filter(([key]) => key.toLowerCase() === name).map(([, value]) => value);

const providerUrl = (value: string) => {
  const url = parse(value);
  return url && url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash ? url : undefined;
};

// Admits only fetch/XHR requests with exactly one Origin, whose URL and method
// match one rule admitting that origin: the app origin, unless the rule names
// its own origins. A preflight is admitted only when its requested method and
// headers fit that rule.
export function admitCors(request: ProviderRequest, rules: readonly CorsRule[] = PROVIDER_CORS_RULES,
  origin = APP_ORIGIN): CorsAdmission | undefined {
  if (request.resourceType !== 'xhr') return undefined;
  const origins = headerValues(request.requestHeaders, 'origin');
  if (origins.length !== 1) return undefined;
  const from = origins[0];
  const url = providerUrl(request.url);
  if (!url) return undefined;
  const candidates = rules.filter(rule => (rule.origins ?? [origin]).includes(from));
  const granted = (rule: CorsRule) => rule.origins ? { origin: from } : {};
  if (request.method === 'OPTIONS') {
    const methods = headerValues(request.requestHeaders, 'access-control-request-method');
    const asked = headerValues(request.requestHeaders, 'access-control-request-headers');
    if (methods.length !== 1 || asked.length > 1) return undefined;
    const headers = (asked[0] ?? '').split(',').map(name => name.trim().toLowerCase()).filter(name => name !== '');
    const rule = candidates.find(candidate => candidate.methods.includes(methods[0]) && candidate.matches(url));
    if (!rule || headers.some(name => !rule.headers.includes(name))) return undefined;
    return { rule: rule.name, preflight: true, method: methods[0], headers, ...granted(rule) };
  }
  const rule = candidates.find(candidate => candidate.methods.includes(request.method) && candidate.matches(url));
  return rule ? { rule: rule.name, preflight: false, method: request.method, headers: [],
    ...(rule.exposed?.length ? { exposed: rule.exposed } : {}), ...granted(rule) } : undefined;
}

export function admitTwitchMedia(request: ProviderRequest, origin = APP_ORIGIN): boolean {
  const admission = admitCors(request, [TWITCH_MEDIA_RULE], origin);
  return admission !== undefined && !admission.preflight;
}

export function isTwitchMediaUrl(value: string): boolean {
  const url = providerUrl(value);
  return url !== undefined && TWITCH_MEDIA_RULE.matches(url);
}

export const corsUrlPatterns = (rules: readonly CorsRule[]) => [...new Set(rules.flatMap(rule => rule.patterns))];

export function withoutOrigin(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([key]) => key.toLowerCase() !== 'origin'));
}

// Replaces every response CORS header with exact grants for this admission:
// for its own origin when its rule names one, otherwise for `origin`.
export function withAllowedOrigin(headers: Record<string, string[]>, origin = APP_ORIGIN,
  admission?: CorsAdmission): Record<string, string[]> {
  const kept = Object.entries(headers).filter(([key]) => !key.toLowerCase().startsWith('access-control-'));
  const granted: Record<string, string[]> = { 'Access-Control-Allow-Origin': [admission?.origin ?? origin] };
  if (admission?.preflight) {
    granted['Access-Control-Allow-Methods'] = [admission.method];
    if (admission.headers.length) granted['Access-Control-Allow-Headers'] = [admission.headers.join(', ')];
  } else if (admission?.exposed?.length) granted['Access-Control-Expose-Headers'] = [admission.exposed.join(', ')];
  return { ...Object.fromEntries(kept), ...granted };
}

// Links the app deliberately opens outside itself: provider activation, public
// provider pages, and the VPN services' pages where a route is set up (#877).
// They open in the user's default browser.
const EXTERNAL_HOSTS = ['www.twitch.tv', 'twitch.tv', 'abema.tv', 'account.protonvpn.com', 'windscribe.com'] as const;

export function externalOpenAllowed(value: string): boolean {
  const url = parse(value);
  return url !== undefined && url.protocol === 'https:' && !url.username && !url.password && !url.port &&
    (EXTERNAL_HOSTS as readonly string[]).includes(url.hostname);
}

// The Status panel's Copy button writes plain text to the clipboard (#908).
// Only the app's own page has this origin: app-origin subframes never load.
const ALLOWED_PERMISSIONS = ['fullscreen', 'mediaKeySystem', 'clipboard-sanitized-write'] as const;
// Provider frames play protected media, so they may use media keys; nothing else.
const PROVIDER_FRAME_PERMISSIONS = ['mediaKeySystem'] as const;

export function permissionAllowed(permission: string, requestingUrl: string | undefined): boolean {
  if (requestingUrl === undefined) return false;
  if (isAppUrl(requestingUrl) || requestingUrl === APP_ORIGIN) return (ALLOWED_PERMISSIONS as readonly string[]).includes(permission);
  return providerFrameOf(requestingUrl) !== undefined && (PROVIDER_FRAME_PERMISSIONS as readonly string[]).includes(permission);
}

// Subframes may load only provider frame origins (and the blank document a new
// frame starts with), never an app page: an app-origin frame nested under a
// provider frame would share the app's storage. Top-level stays app-only.
export function frameNavigationAllowed(value: string): boolean {
  return value === 'about:blank' || providerFrameOf(value) !== undefined;
}

// Imported routes (#830). The app session's only proxy is the route
// dispatcher, which sends each provider with an imported route only to that
// route and everything else direct. Main also cancels a routed provider's
// requests while its route is not ready. The host tokens use the route
// engine's grammar (routebridge internal/hostmatch): exact hosts, "*.suffix"
// for the three listed CDN families, "*-abematv.akamaized.net" and
// "d*.cloudfront.net". Derived from Android's route purposes (RouteSession.kt):
// ABEMA is the union of its guest, metadata, catalog and playback hosts and
// its approval browser's (AbemaApprovalBrowserPolicy.kt: auth.abema.tv and
// every *.abema-tv.com host), which the desktop sign-in window uses (#882);
// Twitch is playback plus the catalog's Helix host.
export type RouteProvider = 'abema' | 'twitch';
export const ROUTE_PROVIDERS: readonly RouteProvider[] = ['abema', 'twitch'];
// Every kind a saved route can be; a sidecar build runs some of them.
export const ROUTE_KINDS: readonly AppRouteKind[] = ['http-connect', 'socks5', 'wireguard', 'openvpn', 'openconnect'];
export const ROUTE_PROVIDER_HOSTS: Readonly<Record<RouteProvider, readonly string[]>> = {
  abema: ['abema.tv', 'api.p-c3-e.abema-tv.com', 'api.abema.io', 'streaming-api-cf.p-c2-x.abema-tv.com',
    'license.p-c3-e.abema-tv.com', '*-abematv.akamaized.net', 'image.p-c2-x.abema-tv.com', 'auth.abema.tv', '*.abema-tv.com'],
  twitch: ['id.twitch.tv', 'api.twitch.tv', 'gql.twitch.tv', 'ttvnw.net', '*.ttvnw.net', 'twitchcdn.net', '*.twitchcdn.net',
    'dgeft87wbj63p.cloudfront.net', 'd*.cloudfront.net'],
};

// The route sidecar's own patterns; anything else in a host list is exact.
const ROUTE_SUFFIX_PATTERNS = ['*.ttvnw.net', '*.twitchcdn.net', '*.abema-tv.com'];
const ROUTE_HOST = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

// Mirrors routebridge hostmatch.Permits, which the dispatcher uses.
export function routeHostMatches(pattern: string, host: string): boolean {
  if (host.length > 253 || !ROUTE_HOST.test(host) || /^[0-9.]+$/.test(host)) return false;
  if (pattern === host) return true;
  if (pattern === '*-abematv.akamaized.net') {
    const prefix = host.endsWith('-abematv.akamaized.net') ? host.slice(0, -'-abematv.akamaized.net'.length) : '';
    return prefix !== '' && !prefix.includes('.');
  }
  if (pattern === 'd*.cloudfront.net') return /^d[a-z0-9]{8,32}\.cloudfront\.net$/.test(host);
  return ROUTE_SUFFIX_PATTERNS.includes(pattern) && host.endsWith(pattern.slice(1)) && host.length > pattern.length - 1;
}

// Mirrors routebridge hostmatch.Claims: whether host falls under pattern at
// all, even when the grammar refuses the name (such as "a_b.ttvnw.net"). Case
// and one trailing dot are ignored.
export function routeHostClaims(pattern: string, host: string): boolean {
  const name = host.toLowerCase().replace(/\.$/, '');
  if (name === '' || /^[0-9.]+$/.test(name) || name.includes(':')) return false;
  if (pattern === name) return true;
  if (pattern === '*-abematv.akamaized.net') return name.endsWith('-abematv.akamaized.net');
  if (pattern === 'd*.cloudfront.net') return name.endsWith('.cloudfront.net') && name.startsWith('d');
  return ROUTE_SUFFIX_PATTERNS.includes(pattern) && name.endsWith(pattern.slice(1));
}

// The provider whose hosts include this one, by claim: a name under a
// provider's pattern is that provider's even when the grammar refuses it, so
// it is refused rather than sent elsewhere.
export type RouteHosts = Readonly<Record<RouteProvider, readonly string[]>>;
export function routeProviderOf(host: string, hosts: RouteHosts = ROUTE_PROVIDER_HOSTS): RouteProvider | undefined {
  return ROUTE_PROVIDERS.find(provider => hosts[provider].some(pattern => routeHostClaims(pattern, host)));
}

export const routeAllowedHosts = (provider: RouteProvider, hosts: RouteHosts = ROUTE_PROVIDER_HOSTS) => hosts[provider].join(',');

// Unpackaged test runs only: provider host sets under .localhost, which
// resolves to loopback, so a routing fixture never names or reaches a real
// provider.
export const ROUTE_FIXTURE_HOSTS: RouteHosts = { abema: ['owned-abema.localhost'], twitch: ['owned-twitch.localhost'] };

// The route processes' local proxy credential grammar (route-sidecar and
// route-dispatcher).
export const ROUTE_CREDENTIAL = /^[A-Za-z0-9_-]{16,128}$/;

export type SidecarRecord = { phase: 'starting' } | { phase: 'ready'; port: number } | { phase: 'applied'; revision: number } |
  { phase: 'closed'; reason: string; cleanup: 'CONFIRMED' | 'UNCONFIRMED' };

// One stdout line from a route process, accepted only in its exact shapes.
export function parseSidecarRecord(line: string): SidecarRecord | undefined {
  if (line.length > 256) return undefined;
  let value: unknown;
  try { value = JSON.parse(line); } catch { return undefined; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>, keys = Object.keys(record).sort().join(',');
  if (record.phase === 'starting' && keys === 'phase') return { phase: 'starting' };
  if (record.phase === 'ready' && keys === 'phase,port' && Number.isInteger(record.port) &&
    (record.port as number) >= 1 && (record.port as number) <= 65535) return { phase: 'ready', port: record.port as number };
  if (record.phase === 'applied' && keys === 'phase,revision' && Number.isSafeInteger(record.revision) && (record.revision as number) >= 1)
    return { phase: 'applied', revision: record.revision as number };
  if (record.phase === 'closed' && keys === 'cleanup,phase,reason' && typeof record.reason === 'string' &&
    /^[A-Z_]{1,32}$/.test(record.reason) && (record.cleanup === 'CONFIRMED' || record.cleanup === 'UNCONFIRMED'))
    return { phase: 'closed', reason: record.reason, cleanup: record.cleanup };
  return undefined;
}

// The app page itself, whatever its query or fragment.
export function isAppEntry(value: string): boolean {
  const url = parse(value);
  return url !== undefined && sameAppOrigin(url) && url.pathname === `${APP_BASE}app.html`;
}

// IPC from the app: only the main frame of an app window, showing the app page.
export interface IpcSenderFrame { url: string; origin: string; top: boolean }
export const appFrameSender = (frame: IpcSenderFrame | undefined, appWindow: boolean) =>
  appWindow && frame !== undefined && frame.top && frame.origin === APP_ORIGIN && isAppEntry(frame.url);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const ROUTE_TEXT_LIMIT = 8192;
export const validRouteId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
export const validRouteProvider = (value: unknown): value is RouteProvider =>
  typeof value === 'string' && (ROUTE_PROVIDERS as readonly string[]).includes(value);
// The web app's route name rule (app-route-profile.ts validAppRouteName).
export const validRouteName = (value: unknown): value is string => typeof value === 'string' && value === value.trim() &&
  value.length >= 1 && value.length <= 48 && !/[\p{Cc}\p{Cf}]/u.test(value);
// Imported text is parsed again in main; this only bounds what is accepted.
export const validRouteText = (value: unknown): value is string => typeof value === 'string' && value.length <= ROUTE_TEXT_LIMIT &&
  Buffer.byteLength(value, 'utf8') <= ROUTE_TEXT_LIMIT && !/\p{Cs}/u.test(value);

// OS-backed encryption for saved routes. On Linux, safeStorage may fall back
// to "basic_text", a fixed key that protects nothing; routes are then
// unavailable rather than stored weakly. Unpackaged test runs may accept it.
const LINUX_SECRET_BACKENDS = ['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'];
export function routeEncryptionUsable(platform: string, available: boolean, backend: string | undefined, allowBasicText = false): boolean {
  if (!available) return false;
  if (platform !== 'linux') return true;
  return backend !== undefined && (LINUX_SECRET_BACKENDS.includes(backend) || allowBasicText && backend === 'basic_text');
}

// Chromium's Linux ciphertext names its key: "v11" is the keyring's key and
// "v10" the fixed fallback key. Checked on every write and read as well, so
// a keyring that silently fell back is never trusted.
export function routeCiphertextUsable(platform: string, ciphertext: Uint8Array, allowBasicText = false): boolean {
  if (platform !== 'linux') return ciphertext.byteLength > 0;
  const prefix = Buffer.from(ciphertext.subarray(0, 3)).toString('latin1');
  return prefix === 'v11' || allowBasicText && prefix === 'v10';
}

// Plain JSON objects from the page, with exactly these keys.
const plain = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const count = (value: unknown, maximum: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= maximum;

// The page's provider instances (Android's limit of 16) with their ordered
// routes (at most 8 each): 'system' or a saved route's id, each once.
export const ROUTE_INSTANCE_LIMIT = 16;
export interface RouteInstanceValue { id: string; service: RouteProvider; routes: string[] }
export function validRouteInstances(value: unknown): value is RouteInstanceValue[] {
  return Array.isArray(value) && value.length <= ROUTE_INSTANCE_LIMIT && new Set(value.map(item => (item as { id?: unknown })?.id)).size === value.length &&
    value.every(item => plain(item, ['id', 'service', 'routes']) && validRouteId(item.id) && validRouteProvider(item.service) &&
      Array.isArray(item.routes) && item.routes.length <= 8 && new Set(item.routes).size === item.routes.length &&
      item.routes.every(route => route === 'system' || validRouteId(route)));
}

// Watch's selected instances, each once, at most two feeds' worth.
export function validStartupInstances(value: unknown): value is { instanceId: string; service: RouteProvider }[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= 2 && new Set(value.map(item => (item as { instanceId?: unknown })?.instanceId)).size === value.length &&
    value.every(item => plain(item, ['instanceId', 'service']) && validRouteId(item.instanceId) && validRouteProvider(item.service));
}

// A run's feeds: A is 0 and B is 1.
export function validRunFeeds(value: unknown): value is { feed: number; instanceId: string; service: RouteProvider }[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= 2 && new Set(value.map(item => (item as { feed?: unknown })?.feed)).size === value.length &&
    value.every(item => plain(item, ['feed', 'instanceId', 'service']) && (item.feed === 0 || item.feed === 1) && validRouteId(item.instanceId) &&
      validRouteProvider(item.service));
}

// The core's feed failure reasons (FeedFailureReason).
export const FEED_FAILURE_REASONS = ['loginMissing', 'loginExpired', 'loginUnavailable', 'loginRejected', 'abemaAccountUnavailable',
  'catalogConnectionRequired', 'catalogUnavailable', 'catalogRateLimited', 'mediaNotFound', 'httpRejected', 'networkFailed',
  'networkSecurityFailed', 'routeFailed', 'routeSwitching', 'routesExhausted', 'mediaBlocked', 'mediaApprovalRequired', 'unsupportedMedia',
  'licenseFailed', 'preparationTimeout', 'preparationFailed', 'channelNotAiring', 'channelNotOpen', 'notLiveYet', 'playerFailed', 'replayEnded',
  'broadcastEnded', 'playbackLimit', 'livePositionFailed', 'liveWindowExpired', 'originalPlayerNotPaused', 'cleanupFailed', 'stopped',
  'providerRemoved', 'streamRemoved'] as const;
// A feed's own failure as the page reports it: a closed reason and bounded
// numbers only. Route names and startup refusals are the engine's, never the page's.
export function validPageFeedFailure(value: unknown): boolean {
  if (!plain(value, ['reason', 'httpStatus', 'player', 'transientPreparation', 'scheduledStartEpochMs', 'routes', 'startup'])) return false;
  return (FEED_FAILURE_REASONS as readonly unknown[]).includes(value.reason) &&
    (value.httpStatus === null || count(value.httpStatus, 599) && (value.httpStatus as number) >= 100) && value.player === null &&
    typeof value.transientPreparation === 'boolean' && (value.scheduledStartEpochMs === null || count(value.scheduledStartEpochMs, 99_999_999_999_000)) &&
    Array.isArray(value.routes) && value.routes.length === 0 && value.startup === null;
}

// One playback event from the page (route-engine-host RunEvent).
export function validRunEvent(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>, feed = event.feed === 0 || event.feed === 1;
  switch (event.kind) {
    case 'feedReady': case 'userRetry': case 'manualRetry': case 'streamRemoved': return plain(event, ['kind', 'feed']) && feed;
    case 'feedHealthy': return plain(event, ['kind', 'feed', 'sustained']) && feed && typeof event.sustained === 'boolean';
    case 'paused': return plain(event, ['kind', 'paused']) && typeof event.paused === 'boolean';
    case 'feedsRetired': return plain(event, ['kind', 'switch', 'confirmed']) && count(event.switch, Number.MAX_SAFE_INTEGER) && typeof event.confirmed === 'boolean';
    case 'feedFailed': return plain(event, ['kind', 'feed', 'failure', 'waiting', 'retryable', 'live', 'playedAgoMs']) && feed &&
      validPageFeedFailure(event.failure) && typeof event.waiting === 'boolean' && typeof event.retryable === 'boolean' && typeof event.live === 'boolean' &&
      (event.playedAgoMs === null || count(event.playedAgoMs, Number.MAX_SAFE_INTEGER));
    default: return false;
  }
}

// Run, startup and binding numbers main hands out.
export const validRouteNumber = (value: unknown): value is number => count(value, Number.MAX_SAFE_INTEGER) && (value as number) > 0;
