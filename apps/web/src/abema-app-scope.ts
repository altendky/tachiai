import { abemaAppExact } from './abema-app-json';

export interface AbemaAppReplayScope { readonly mode: 'app'; readonly sourceId: string; readonly episodeId: string }
export const abemaAppEpisode = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/.test(value);
export function abemaAppReplayScope(value: unknown): Readonly<AbemaAppReplayScope> {
  const id = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
  if (!abemaAppExact(value, ['mode', 'sourceId', 'episodeId']) || value.mode !== 'app' ||
    typeof value.sourceId !== 'string' || !new RegExp('^' + id + ':' + id + '$').test(value.sourceId) || !abemaAppEpisode(value.episodeId))
    throw Error('Replay selection unavailable.');
  return Object.freeze({ mode: 'app', sourceId: value.sourceId, episodeId: value.episodeId });
}

// Long provider windows must not overflow the browser's signed 32-bit timer.
// Each tick rechecks the original clocks and owner before rearming.
export function abemaAppTimer(delay: number, tick: () => void): ReturnType<typeof setTimeout> {
  if (!Number.isFinite(delay) || delay <= 0) return setTimeout(tick, 1);
  return setTimeout(tick, Math.max(1, Math.min(2147483647, Math.floor(delay))));
}
