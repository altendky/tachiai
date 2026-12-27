import { abemaAppExact } from './abema-app-json';
import type { AbemaMediaCore, AbemaProviderCore } from './abema-media-core';
import type { AbemaLiveContent } from './abema-protected-binding';
import { webFeedReason, type FeedFailureReason } from './feed-failure';
import type { AbemaPreparationRefusal } from '../../../build/core/web/tachiai_core_web.js';

// Guest live channel and broadcast slot admission (#885): the shared core
// reads the answers as Android's native-bootstrap.js prepareChannelSource,
// prepareSlotSource and requireSlotRegion do (#1300), for a genuine guest on
// the legacy channel path.

// A refusal: the provider's refusal for the core's ABEMA failure table, and
// the notice that table names for it alone, Android's own feed reason for
// the same refusal (abema_bootstrap_feed_failure, #1498); a slot that hasn't
// started carries its scheduled start (#587).
export type AbemaAppRefusalCore = Pick<AbemaProviderCore, 'abemaBootstrapFeedFailure'>;
export class AbemaAppLiveRefusal extends Error {
  readonly notice?: FeedFailureReason;
  constructor(readonly refusal?: AbemaPreparationRefusal, readonly startMs?: number, core?: AbemaAppRefusalCore) {
    super('ABEMA live preparation refused.'); this.name = 'AbemaAppLiveRefusal';
    const failure = refusal && core?.abemaBootstrapFeedFailure({ timedOut: false, cancelled: false, request: null, refusal,
      scheduledStartEpochMs: startMs ?? null });
    if (failure) this.notice = webFeedReason(failure.reason);
  }
}
const refuse = (core?: AbemaAppRefusalCore, refusal?: AbemaPreparationRefusal, startMs?: number): never => {
  throw new AbemaAppLiveRefusal(refusal, startMs, core);
};
// The core's refusal of an answer, as the provider's refusal: a channel ABEMA
// isn't opening (#632), a DRM channel (Android's CHANNEL_DRM_REFUSED), content
// not free to this viewer, past its window or otherwise restricted (Android's
// REPLAY_* and SLOT_* refusals, #1753).
export const abemaAppRefusedBy = (core: AbemaAppRefusalCore, error: unknown): never => {
  const kind = (error as { detail?: { kind?: unknown } } | null)?.detail?.kind;
  return refuse(core, kind === 'channelClosed' || kind === 'channelDrm' || kind === 'ineligible' || kind === 'notFree' ||
    kind === 'windowClosed' ? { kind } : undefined);
};

export interface AbemaAppLivePlaylists { dash: string; yospace?: { dash?: string } }
type CorePlaylists = ReturnType<AbemaProviderCore['abemaLiveChannel']>;
const playlistsOf = (value: CorePlaylists): AbemaAppLivePlaylists => ({ dash: value.dash,
  ...(value.yospace ? { yospace: value.yospace.dash === null ? {} : { dash: value.yospace.dash } } : {}) });
export const ABEMA_APP_CLEARKEY = 'https://license.p-c3-e.abema-tv.com/abematv-dash';

// prepareChannelSource for a configured guest channel: the channel list's
// body, read by the core.
export function abemaAppLiveChannel(core: AbemaProviderCore, body: string, channelId: string): AbemaAppLivePlaylists {
  try { return playlistsOf(core.abemaLiveChannel(body, channelId)); } catch (error) { return abemaAppRefusedBy(core, error); }
}

// requireSlotRegion: fixed public HTML read as data, never executed. Positive
// returned Japan/NONE-division eligibility is required; a CDN check follows
// only when the provider's status flag asks for it. A refused page is
// Android's SLOT_REGION_PAGE refusal (#1753).
export interface AbemaAppRegion { status: boolean; cdnURL: string }
export function abemaAppRegion(core: AbemaProviderCore, text: string): AbemaAppRegion {
  try { const region = core.abemaRegion(text); return { status: region.status, cdnURL: region.cdnUrl }; } catch {
    return refuse(core, { kind: 'regionRefused' });
  }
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
  try { plan = core.abemaSlotPlan(body, channelId, slotId, access, null, now); } catch (error) { return abemaAppRefusedBy(core, error); }
  // Android's SLOT_NOT_STARTED: the viewer waits for the slot's start.
  if (plan.kind === 'notStarted') return refuse(core, { kind: 'notStarted' }, plan.startMs);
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
    // The selector's chosen playlist, checked by the shared core as Android's
    // usableChannelPlaylist and usableSlotPlaylist check it (#1374), before
    // its source rules.
    typeof raw.uri !== 'string' || !core.abemaLivePlaylistUsable(raw.uri, expected.contentType === 'slot', expected.contentId)) refuse();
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
