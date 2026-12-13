import { abemaAppExact } from './abema-app-json';

export interface AbemaAppReplayScope { readonly mode: 'app'; readonly sourceId: string; readonly episodeId: string }
// A configured live channel, or a broadcast slot on its channel (#885).
export interface AbemaAppLiveScope { readonly mode: 'live'; readonly sourceId: string; readonly channelId: string; readonly slotId?: string }
export type AbemaAppScope = AbemaAppReplayScope | AbemaAppLiveScope;
// The shared core's configured episode, channel and slot identity grammar
// (abemaIdentityValid, as Android's): an episode of at most 128 characters,
// a channel or slot of at most 64 (#1554). Kept here because the provider
// frame, which cannot run the core, validates its scope with it too.
export const abemaAppEpisode = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);
export const abemaAppLiveId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value);
const sourceId = (value: unknown): value is string => {
  const id = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
  return typeof value === 'string' && new RegExp('^' + id + ':' + id + '$').test(value);
};
export function abemaAppReplayScope(value: unknown): Readonly<AbemaAppReplayScope> {
  if (!abemaAppExact(value, ['mode', 'sourceId', 'episodeId']) || value.mode !== 'app' ||
    !sourceId(value.sourceId) || !abemaAppEpisode(value.episodeId))
    throw Error('Replay selection unavailable.');
  return Object.freeze({ mode: 'app', sourceId: value.sourceId, episodeId: value.episodeId });
}
export function abemaAppLiveScope(value: unknown): Readonly<AbemaAppLiveScope> {
  const slot = abemaAppExact(value, ['mode', 'sourceId', 'channelId', 'slotId']);
  if (!slot && !abemaAppExact(value, ['mode', 'sourceId', 'channelId']) || value.mode !== 'live' ||
    !sourceId(value.sourceId) || !abemaAppLiveId(value.channelId) || slot && !abemaAppLiveId(value.slotId))
    throw Error('Live selection unavailable.');
  return Object.freeze({ mode: 'live', sourceId: value.sourceId, channelId: value.channelId, ...(slot ? { slotId: value.slotId as string } : {}) });
}
export function abemaAppScope(value: unknown): Readonly<AbemaAppScope> {
  return (value as { mode?: unknown } | null)?.mode === 'live' ? abemaAppLiveScope(value) : abemaAppReplayScope(value);
}
// The configured resource's scope: an episode replay, a live channel or a
// broadcast slot ("channelId/slotId"). Anything else has none.
export function abemaAppResourceScope(sourceIdentity: string, resource: { kind: string; identity: string; intent: string }): Readonly<AbemaAppScope> {
  if (resource.kind === 'episode' && resource.intent === 'VIDEO') return abemaAppReplayScope({ mode: 'app', sourceId: sourceIdentity, episodeId: resource.identity });
  if (resource.kind === 'channel' && resource.intent === 'CHANNEL') return abemaAppLiveScope({ mode: 'live', sourceId: sourceIdentity, channelId: resource.identity });
  const parts = resource.identity.split('/');
  if (resource.kind === 'slot' && resource.intent === 'BROADCAST' && parts.length === 2)
    return abemaAppLiveScope({ mode: 'live', sourceId: sourceIdentity, channelId: parts[0], slotId: parts[1] });
  throw Error('Selection unavailable.');
}

// A live channel has no provider window. Remaining-time values sent between
// owners stay finite so every clock comparison is safe integer arithmetic.
export const ABEMA_UNBOUNDED_MS = 2 ** 48;

// Long provider windows must not overflow the browser's signed 32-bit timer.
// Each tick rechecks the original clocks and owner before rearming. A live
// channel has no provider window (Infinity) and is rechecked at the maximum.
export function abemaAppTimer(delay: number, tick: () => void): ReturnType<typeof setTimeout> {
  if (delay === Infinity) return setTimeout(tick, 2147483647);
  if (!Number.isFinite(delay) || delay <= 0) return setTimeout(tick, 1);
  return setTimeout(tick, Math.max(1, Math.min(2147483647, Math.floor(delay))));
}
