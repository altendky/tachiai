import { abemaAppExact } from './abema-app-json';
import type { AbemaMediaCore, AbemaProviderCore } from './abema-media-core';
import type { AbemaLiveContent } from './abema-protected-binding';
import type { FeedFailureReason } from './feed-failure';

// Guest live channel and broadcast slot admission (#885): the shared core
// reads the answers as Android's native-bootstrap.js prepareChannelSource,
// prepareSlotSource and requireSlotRegion do (#1300), for a genuine guest on
// the legacy channel path.

// A refusal. A notice names Android's own feed reason for the same refusal;
// a slot that hasn't started carries its scheduled start (#587).
export type AbemaAppLiveNotice = Extract<FeedFailureReason, 'not-live-yet' | 'channel-not-open' | 'unsupported-media' | 'preparation-failed'>;
export class AbemaAppLiveRefusal extends Error {
  constructor(readonly notice?: AbemaAppLiveNotice, readonly startMs?: number) { super('ABEMA live preparation refused.'); this.name = 'AbemaAppLiveRefusal'; }
}
const refuse = (notice?: AbemaAppLiveNotice, startMs?: number): never => { throw new AbemaAppLiveRefusal(notice, startMs); };
// The core's refusal, as the notice Android's viewer shows for it: a channel
// ABEMA isn't opening (#632) is waited for; Android refuses DRM channels
// (CHANNEL_DRM_REFUSED), which its viewer shows as its generic preparation
// failure; a slot's SLOT_* refusals are its unsupported-media message.
const refusedBy = (error: unknown): never => {
  const kind = (error as { detail?: { kind?: unknown } } | null)?.detail?.kind;
  return refuse(kind === 'channelClosed' ? 'channel-not-open' : kind === 'channelDrm' ? 'preparation-failed' :
    kind === 'ineligible' ? 'unsupported-media' : undefined);
};

export interface AbemaAppLivePlaylists { dash: string; yospace?: { dash?: string } }
type CorePlaylists = ReturnType<AbemaProviderCore['abemaLiveChannel']>;
export const playlistsOf = (value: CorePlaylists): AbemaAppLivePlaylists => ({ dash: value.dash,
  ...(value.yospace ? { yospace: value.yospace.dash === null ? {} : { dash: value.yospace.dash } } : {}) });
export const ABEMA_APP_CLEARKEY = 'https://license.p-c3-e.abema-tv.com/abematv-dash';

// The selector's chosen playlist, as Android's usableChannelPlaylist and
// usableSlotPlaylist check it before the core's source rules.
function usablePlaylist(value: unknown, content: AbemaLiveContent, contentId: string): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 2048 || /[\u0000- \\#]/.test(value)) return false;
  const raw = value.split('?')[0];
  if (raw.includes('%') || raw.split('/').some(part => part === '.' || part === '..')) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash &&
      /^[a-z0-9][a-z0-9-]{0,54}-abematv\.akamaized\.net$/.test(url.hostname) && url.pathname.endsWith('.mpd') &&
      /^[A-Za-z0-9_./~$-]+$/.test(url.pathname) &&
      (content === 'channel' ? url.pathname.startsWith('/channel/' + contentId + '/') : url.pathname.split('/').includes(contentId));
  } catch { return false; }
}
// prepareChannelSource for a configured guest channel: the channel list's
// body, read by the core.
export function abemaAppLiveChannel(core: AbemaProviderCore, body: string, channelId: string): AbemaAppLivePlaylists {
  try { return playlistsOf(core.abemaLiveChannel(body, channelId)); } catch (error) { return refusedBy(error); }
}

// requireSlotRegion: fixed public HTML read as data, never executed. Positive
// returned Japan/NONE-division eligibility is required; a CDN check follows
// only when the provider's status flag asks for it.
export interface AbemaAppRegion { status: boolean; cdnURL: string }
export function abemaAppRegion(core: AbemaProviderCore, text: string): AbemaAppRegion {
  try { const region = core.abemaRegion(text); return { status: region.status, cdnURL: region.cdnUrl }; } catch { return refuse(); }
}

// prepareSlotSource with the viewer's capabilities: a future slot hasn't
// started, a slot airing now plays its live channel when broadcast playback
// is continuous, and an ended slot needs catch-up (Free without Premium).
// A guest has continuous playback, no Premium and no Chase authority.
export type AbemaAppSlotAccess = Parameters<AbemaProviderCore['abemaSlotPlan']>[3];
export const ABEMA_APP_GUEST_ACCESS: Readonly<AbemaAppSlotAccess> = Object.freeze({ continuous: true, premium: false });
export type AbemaAppSlotPlan = { mode: 'linear' } | { mode: 'catch-up'; playlists: AbemaAppLivePlaylists; expiresAtMs: number };
export function abemaAppSlotPlan(core: AbemaProviderCore, body: string, channelId: string, slotId: string, access: AbemaAppSlotAccess,
  now = Date.now()): AbemaAppSlotPlan {
  let plan: ReturnType<AbemaProviderCore['abemaSlotPlan']>;
  try { plan = core.abemaSlotPlan(body, channelId, slotId, access, null, now); } catch (error) { return refusedBy(error); }
  // Android's SLOT_NOT_STARTED: the viewer waits for the slot's start.
  if (plan.kind === 'notStarted') return refuse('not-live-yet', plan.startMs);
  if (plan.kind === 'linear') return { mode: 'linear' };
  if (plan.kind === 'catchUp') return { mode: 'catch-up', playlists: playlistsOf(plan.playlists), expiresAtMs: plan.expiresAtMs };
  // Chase play needs an account's Chase authority, which this never passes.
  return refuse();
}

// The worker's selection, bound to this request before any media or license
// request: the exact advertised channel or slot MPD and the unchanged legacy
// ClearKey endpoint for that content, by the shared core's rules.
export function validateAbemaAppLiveSelection(core: AbemaMediaCore, raw: unknown,
  expected: { nonce: string; contentType: AbemaLiveContent; channelId: string; contentId: string; mediaToken: string }):
  { uri: string; licenseUri: string } {
  if (!abemaAppExact(raw, ['nonce', 'contentType', 'contentId', 'uri', 'clearKey']) || raw.nonce !== expected.nonce ||
    raw.contentType !== expected.contentType || raw.contentId !== expected.contentId || raw.clearKey !== ABEMA_APP_CLEARKEY ||
    !usablePlaylist(raw.uri, expected.contentType, expected.contentId)) refuse();
  const value = raw as Record<string, string>, slot = expected.contentType === 'slot';
  if (core.abemaMediaSourceVerdict(value.uri, slot ? { kind: 'slot', channelId: expected.channelId, slotId: expected.contentId } :
    { kind: 'channel', channelId: expected.contentId, modern: false }, expected.mediaToken) !== 'allowed') refuse();
  const license = new URL(ABEMA_APP_CLEARKEY);
  license.searchParams.set('t', expected.mediaToken); license.searchParams.set('cid', expected.contentId);
  license.searchParams.set('ct', expected.contentType);
  if (!core.abemaLicenseAllowed(license.href, 'POST', slot ? { kind: 'slot', channelId: expected.channelId, slotId: expected.contentId,
    continuous: false } : { kind: 'channel', channelId: expected.contentId, modern: false }, expected.mediaToken)) refuse();
  return { uri: value.uri, licenseUri: license.href };
}
