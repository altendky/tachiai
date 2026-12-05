import { abemaAppExact, abemaAppJson } from './abema-app-json';
import type { AbemaMediaCore } from './abema-media-core';
import type { AbemaLiveContent } from './abema-protected-binding';
import type { FeedFailureReason } from './feed-failure';

// Guest live channel and broadcast slot admission (#885), ported from
// Android's native-bootstrap.js prepareChannelSource, prepareSlotSource and
// requireSlotRegion for a genuine guest: the legacy channel path, Free
// catch-up only, no Premium or Chase authority.

// A refusal. A notice names Android's own feed reason for the same refusal;
// a slot that hasn't started carries its scheduled start (#587).
export type AbemaAppLiveNotice = Extract<FeedFailureReason, 'not-live-yet' | 'channel-not-open' | 'unsupported-media' | 'preparation-failed'>;
export class AbemaAppLiveRefusal extends Error {
  constructor(readonly notice?: AbemaAppLiveNotice, readonly startMs?: number) { super('ABEMA live preparation refused.'); this.name = 'AbemaAppLiveRefusal'; }
}
const refuse = (notice?: AbemaAppLiveNotice, startMs?: number): never => { throw new AbemaAppLiveRefusal(notice, startMs); };
const record = (value: unknown): value is Record<string, any> => !!value && typeof value === 'object' && !Array.isArray(value);
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value);

export interface AbemaAppLivePlaylists { dash: string; yospace?: { dash?: string } }
export const ABEMA_APP_CLEARKEY = 'https://license.p-c3-e.abema-tv.com/abematv-dash';
export const ABEMA_APP_CHANNELS = 'https://api.abema.io/v1/channels';
export const ABEMA_APP_REGION_PAGE = 'https://abema.tv/now-on-air/abema-news';
export const ABEMA_APP_REGION_CDNS: readonly string[] = ['https://ds-glb-linear-abematv.akamaized.net/region', 'https://ds-linear-abematv.akamaized.net/region'];
export const abemaAppSlotUri = (slotId: string) => {
  if (!id(slotId)) refuse();
  return 'https://api.p-c3-e.abema-tv.com/v1/media/slots/' + slotId + '?include=payperview';
};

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
// The advertised playlists the selector reads: DASH and an optional alternate.
function playlists(value: unknown, content: AbemaLiveContent, contentId: string): AbemaAppLivePlaylists {
  if (!record(value) || !usablePlaylist(value.dash, content, contentId)) refuse();
  const yospace = (value as Record<string, any>).yospace;
  if (yospace !== undefined && (!record(yospace) || yospace.dash !== undefined && (typeof yospace.dash !== 'string' ||
    yospace.dash.length > 2048 || /[\u0000- \\]/.test(yospace.dash)))) refuse();
  return { dash: (value as Record<string, any>).dash, ...(yospace === undefined ? {} :
    { yospace: yospace.dash === undefined ? {} : { dash: yospace.dash as string } }) };
}

// prepareChannelSource for a configured guest channel.
export function abemaAppLiveChannel(raw: unknown, channelId: string): AbemaAppLivePlaylists {
  if (!id(channelId) || !record(raw) || !Array.isArray(raw.channels) || raw.channels.length > 500 ||
    raw.channels.some((channel: unknown) => !record(channel) || !id(channel.id))) refuse();
  const channels = ((raw as Record<string, any>).channels as Array<Record<string, any>>).filter(channel => channel.id === channelId);
  if (channels.length !== 1) refuse();
  const channel = channels[0];
  // A channel ABEMA isn't opening for viewing (between broadcasts, #632).
  if (channel.viewingOpened !== true) refuse('channel-not-open');
  if (typeof channel.playback?.dash !== 'string') refuse();
  if (channel.status?.drm !== undefined && typeof channel.status.drm !== 'boolean') refuse();
  if (!record(channel.playback)) refuse();
  // Android refuses DRM channels (CHANNEL_DRM_REFUSED), which its viewer
  // shows as its generic preparation failure.
  if (channel.status != null && !record(channel.status) || channel.status?.drm === true) refuse('preparation-failed');
  return playlists(channel.playback, 'channel', channelId);
}

// requireSlotRegion: fixed public HTML read as data, never executed. Positive
// returned Japan/NONE-division eligibility is required; a CDN check follows
// only when the provider's status flag asks for it.
export interface AbemaAppRegion { status: boolean; cdnURL: string }
export function abemaAppRegion(text: string): AbemaAppRegion {
  if (typeof text !== 'string' || text.includes('com-application-SorryPage')) refuse();
  const assignments = [...text.matchAll(/window\.__CLIENT_REGION__\s*=\s*/g)];
  if (assignments.length !== 1) refuse();
  const start = assignments[0].index! + assignments[0][0].length;
  if (text[start] !== '{') refuse();
  let quoted = false, escaped = false, depth = 0, end = -1;
  for (let at = start; at < Math.min(text.length, start + 8192); at++) {
    const char = text[at];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) { end = at + 1; break; }
  }
  if (end < 0 || !/^\s*;/.test(text.slice(end))) refuse();
  let region: unknown;
  try { region = abemaAppJson(text.slice(start, end), 8192); } catch { refuse(); }
  if (!record(region) || region.isAllowed !== true || typeof region.status !== 'boolean' || region.isoCountryCode !== 'JP' ||
    region.divisionCode !== 0 || !ABEMA_APP_REGION_CDNS.includes(region.cdnURL) ||
    region.timezone !== undefined && (typeof region.timezone !== 'string' || region.timezone.length > 64)) refuse();
  return { status: (region as Record<string, any>).status, cdnURL: (region as Record<string, any>).cdnURL };
}

// prepareSlotSource for a guest with continuous broadcast playback: a future
// slot hasn't started, a slot airing now plays its live channel, and an ended
// slot needs Free catch-up. Premium and Chase are account-only.
export type AbemaAppSlotPlan = { mode: 'linear' } | { mode: 'catch-up'; playlists: AbemaAppLivePlaylists; expiresAtMs: number };
const allowedRegion = (value: unknown) => [0, 1, 'BROADCAST_REGION_ALLOW_ALL', 'BROADCAST_REGION_ALLOW_ONLY_JAPAN'].includes(value as never);
export function abemaAppSlotPlan(raw: unknown, channelId: string, slotId: string, now = Date.now()): AbemaAppSlotPlan {
  if (!id(channelId) || !id(slotId) || !record(raw)) refuse();
  const slot = (raw as Record<string, any>).slot;
  if (!record(slot) || slot.id !== slotId || slot.channelId !== channelId) refuse();
  const seconds = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0 && (value as number) < 100000000000;
  const future = (value: unknown) => seconds(value) && value * 1000 > now;
  if (!seconds(slot.startAt) || !seconds(slot.endAt) || slot.startAt >= slot.endAt) refuse();
  // Android's SLOT_NOT_STARTED: the viewer waits for the slot's start.
  if (slot.startAt * 1000 > now) refuse('not-live-yet', slot.startAt * 1000);
  const paid = slot.payperview != null || (raw as Record<string, any>).payperview != null || (raw as Record<string, any>).payPerView != null;
  // Android's SLOT_* refusals are its unsupported-media message.
  if (slot.startAt * 1000 <= now && now < slot.endAt * 1000) {
    if (slot.flags !== undefined && (!record(slot.flags) || slot.flags.paused !== undefined && slot.flags.paused !== false) || paid ||
      !record(slot.broadcastRegionPolicies) || !allowedRegion(slot.broadcastRegionPolicies.linear)) refuse('unsupported-media');
    return { mode: 'linear' };
  }
  if (!record(slot.flags) || slot.flags.timeshift !== true || slot.flags.timeshiftFree !== true) refuse('unsupported-media');
  if (slot.flags.paused !== undefined && slot.flags.paused !== false ||
    slot.mark !== undefined && (!record(slot.mark) || slot.mark.drm !== undefined && slot.mark.drm !== false) || paid ||
    !record(slot.broadcastRegionPolicies) || !allowedRegion(slot.broadcastRegionPolicies.timeshift)) refuse('unsupported-media');
  const free = slot.timeshiftFreeEndAt !== undefined && slot.timeshiftFreeEndAt !== 0;
  if (!future(slot.timeshiftEndAt) || free && !future(slot.timeshiftFreeEndAt)) refuse('unsupported-media');
  const expiresAtMs = Math.min(slot.timeshiftEndAt, ...(free ? [slot.timeshiftFreeEndAt as number] : [])) * 1000;
  return { mode: 'catch-up', playlists: playlists(slot.playback, 'slot', slotId), expiresAtMs };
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
