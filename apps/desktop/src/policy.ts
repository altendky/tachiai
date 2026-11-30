// Pure desktop app policy. Nothing here imports Electron, so the same rules
// are unit-tested directly and the Electron wiring stays thin.
import { extname, isAbsolute, join, relative, sep } from 'node:path';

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
// localhost and hosted origins. Media segments and the license endpoint
// already answered foreign origins, so they are not listed.
const ABEMA_SERVICE_HOST = 'api.p-c3-e.abema-tv.com';
const ABEMA_PLAYBACK_HOST = 'streaming-api-cf.p-c2-x.abema-tv.com';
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
  { name: 'abema-channels', patterns: ['https://api.abema.io/v1/channels'], methods: ['GET'], headers: [],
    matches: url => host(url, 'api.abema.io') && path(url, /^\/v1\/channels$/) },
];

export const PROVIDER_CORS_RULES: readonly CorsRule[] = [TWITCH_MEDIA_RULE, ...ABEMA_API_RULES];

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
}

const headerValues = (headers: Record<string, string>, name: string) =>
  Object.entries(headers).filter(([key]) => key.toLowerCase() === name).map(([, value]) => value);

const providerUrl = (value: string) => {
  const url = parse(value);
  return url && url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash ? url : undefined;
};

// Admits only fetch/XHR requests from the app itself (exactly one Origin equal
// to the app origin) whose URL and method match one rule. A preflight is
// admitted only when its requested method and headers fit that rule.
export function admitCors(request: ProviderRequest, rules: readonly CorsRule[] = PROVIDER_CORS_RULES,
  origin = APP_ORIGIN): CorsAdmission | undefined {
  if (request.resourceType !== 'xhr') return undefined;
  const origins = headerValues(request.requestHeaders, 'origin');
  if (origins.length !== 1 || origins[0] !== origin) return undefined;
  const url = providerUrl(request.url);
  if (!url) return undefined;
  if (request.method === 'OPTIONS') {
    const methods = headerValues(request.requestHeaders, 'access-control-request-method');
    const asked = headerValues(request.requestHeaders, 'access-control-request-headers');
    if (methods.length !== 1 || asked.length > 1) return undefined;
    const headers = (asked[0] ?? '').split(',').map(name => name.trim().toLowerCase()).filter(name => name !== '');
    const rule = rules.find(candidate => candidate.methods.includes(methods[0]) && candidate.matches(url));
    if (!rule || headers.some(name => !rule.headers.includes(name))) return undefined;
    return { rule: rule.name, preflight: true, method: methods[0], headers };
  }
  const rule = rules.find(candidate => candidate.methods.includes(request.method) && candidate.matches(url));
  return rule ? { rule: rule.name, preflight: false, method: request.method, headers: [] } : undefined;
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

// Replaces every response CORS header with exact grants for this admission.
export function withAllowedOrigin(headers: Record<string, string[]>, origin = APP_ORIGIN,
  admission?: CorsAdmission): Record<string, string[]> {
  const kept = Object.entries(headers).filter(([key]) => !key.toLowerCase().startsWith('access-control-'));
  const granted: Record<string, string[]> = { 'Access-Control-Allow-Origin': [origin] };
  if (admission?.preflight) {
    granted['Access-Control-Allow-Methods'] = [admission.method];
    if (admission.headers.length) granted['Access-Control-Allow-Headers'] = [admission.headers.join(', ')];
  }
  return { ...Object.fromEntries(kept), ...granted };
}

// Links the app deliberately opens outside itself: provider activation and
// public provider pages. They open in the user's default browser.
const EXTERNAL_HOSTS = ['www.twitch.tv', 'twitch.tv', 'abema.tv'] as const;

export function externalOpenAllowed(value: string): boolean {
  const url = parse(value);
  return url !== undefined && url.protocol === 'https:' && !url.username && !url.password && !url.port &&
    (EXTERNAL_HOSTS as readonly string[]).includes(url.hostname);
}

const ALLOWED_PERMISSIONS = ['fullscreen', 'mediaKeySystem'] as const;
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
