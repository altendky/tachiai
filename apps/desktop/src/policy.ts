// Pure desktop shell policy. Nothing here imports Electron, so the same rules
// are unit-tested directly and the Electron wiring stays thin.
import { extname, isAbsolute, join, relative, sep } from 'node:path';

export const APP_SCHEME = 'tachiai';
export const APP_ORIGIN = 'tachiai://app';
export const APP_BASE = '/harness/';
export const APP_ENTRY = `${APP_ORIGIN}${APP_BASE}app.html`;
export const APP_PARTITION = 'persist:tachiai';

const sameAppOrigin = (url: URL) => url.protocol === `${APP_SCHEME}:` && url.host === 'app' &&
  !url.username && !url.password && !url.port;

function parse(value: string): URL | undefined {
  try { return new URL(value); } catch { return undefined; }
}

export function isAppUrl(value: string): boolean {
  const url = parse(value);
  return url !== undefined && sameAppOrigin(url);
}

// Maps an app-scheme URL to one file under the built web root. Every segment
// is decoded once and checked, so encoded separators or dot segments cannot
// escape the root; the query and fragment never select a file.
export function resolveAppAsset(root: string, value: string): string | undefined {
  const url = parse(value);
  if (!url || !sameAppOrigin(url) || !url.pathname.startsWith(APP_BASE)) return undefined;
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

// Twitch media servers do not grant this app's origin. This mirrors the
// scoped rule used in the browser trials: only GET/HEAD fetches of Twitch
// media from the app itself lose their Origin and get an exact allow-origin
// on the response. OAuth, Helix, GraphQL and every other host are untouched.
const TWITCH_MEDIA_SUFFIXES = ['ttvnw.net', 'twitchcdn.net'] as const;
const TWITCH_MEDIA_HOSTS = ['dgeft87wbj63p.cloudfront.net'] as const;

export const TWITCH_MEDIA_URL_PATTERNS: readonly string[] = [
  ...TWITCH_MEDIA_SUFFIXES.map(suffix => `https://*.${suffix}/*`),
  ...TWITCH_MEDIA_HOSTS.map(host => `https://${host}/*`),
];

export function isTwitchMediaUrl(value: string): boolean {
  const url = parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return false;
  const host = url.hostname;
  return TWITCH_MEDIA_SUFFIXES.some(suffix => host === suffix || host.endsWith(`.${suffix}`)) ||
    (TWITCH_MEDIA_HOSTS as readonly string[]).includes(host);
}

export interface MediaRequest {
  url: string;
  method: string;
  resourceType: string;
  requestHeaders: Record<string, string>;
}

const headerValues = (headers: Record<string, string>, name: string) =>
  Object.entries(headers).filter(([key]) => key.toLowerCase() === name).map(([, value]) => value);

export function admitTwitchMedia(request: MediaRequest, origin = APP_ORIGIN): boolean {
  if (!['GET', 'HEAD'].includes(request.method) || request.resourceType !== 'xhr') return false;
  const origins = headerValues(request.requestHeaders, 'origin');
  return origins.length === 1 && origins[0] === origin && isTwitchMediaUrl(request.url);
}

export function withoutOrigin(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([key]) => key.toLowerCase() !== 'origin'));
}

export function withAllowedOrigin(headers: Record<string, string[]>, origin = APP_ORIGIN): Record<string, string[]> {
  const kept = Object.entries(headers).filter(([key]) => key.toLowerCase() !== 'access-control-allow-origin');
  return { ...Object.fromEntries(kept), 'Access-Control-Allow-Origin': [origin] };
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

export function permissionAllowed(permission: string, requestingUrl: string | undefined): boolean {
  return (ALLOWED_PERMISSIONS as readonly string[]).includes(permission) &&
    requestingUrl !== undefined && (isAppUrl(requestingUrl) || requestingUrl === APP_ORIGIN);
}
