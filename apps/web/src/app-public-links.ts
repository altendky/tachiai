import type { AppService, AppStream } from './app-config';

// Match native's local import contracts: public syntax only, with availability
// left unknown. Twitch login aliases require an authenticated metadata lookup.
export function localPublicLink(service: AppService, input: string): Omit<AppStream, 'id'> | undefined {
  if (input.length < 1 || input.length > 2048 || /[\p{Cc}\p{Cf}]/u.test(input)) return;
  const raw = input.trim();
  // Check before URL normalization can erase dot segments or empty delimiters.
  if (!/^https:\/\//i.test(raw) || /[%?#\\]/.test(raw)) return;
  let url: URL;
  try { url = new URL(raw); } catch { return; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return;
  let resource: AppStream['resource'], title: string;
  if (service === 'twitch') {
    if (!['twitch.tv', 'www.twitch.tv'].includes(url.hostname)) return;
    const video = /^\/videos\/([1-9][0-9]{0,31})\/?$/.exec(url.pathname);
    if (!video) return;
    resource = { kind: 'video', identity: video[1], intent: 'VIDEO' };
    title = `Public Twitch video ${video[1]} (metadata not checked)`;
  } else {
    if (url.hostname !== 'abema.tv') return;
    const parts = url.pathname.split('/');
    const id = (value: string | undefined, max: number) => !!value && value.length <= max && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value);
    if (parts.length === 3 && parts[1] === 'channels' && id(parts[2], 64)) {
      resource = { kind: 'channel', identity: parts[2], intent: 'CHANNEL' }; title = 'ABEMA channel';
    } else if (parts.length === 5 && parts[1] === 'channels' && parts[3] === 'slots' && id(parts[2], 64) && id(parts[4], 64)) {
      resource = { kind: 'slot', identity: `${parts[2]}/${parts[4]}`, intent: 'BROADCAST' }; title = 'ABEMA broadcast';
    } else if (parts.length === 4 && parts[1] === 'video' && parts[2] === 'episode' && id(parts[3], 128)) {
      resource = { kind: 'episode', identity: parts[3], intent: 'VIDEO' }; title = 'ABEMA episode';
    } else if (parts.length === 4 && parts[1] === 'video' && parts[2] === 'title' && id(parts[3], 128)) {
      resource = { kind: 'series', identity: parts[3], intent: 'COLLECTION' }; title = 'ABEMA series';
    } else return;
    title += ` · ${resource.identity}`;
  }
  // The URL parser must not normalize a different path into an accepted one.
  const path = raw.slice(raw.indexOf('/', raw.indexOf('://') + 3));
  if (path !== url.pathname) return;
  return { resource, title, availability: 'UNKNOWN' };
}

export const samePublicResource = (a: AppStream['resource'], b: AppStream['resource']) =>
  a.kind === b.kind && a.identity === b.identity && a.intent === b.intent;
