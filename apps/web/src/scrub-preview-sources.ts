import type { ScrubPreviewSource } from './scrub-previews';

// The providers' scrub previews (#673), as Android's AbemaTimelineThumbnails
// and TwitchSeekPreviews: the addresses, the storyboard and which sheets may
// be read are the shared core's (#991). Every request is the page's own, so
// it reaches the feed's provider route as its other provider traffic does.
// The image hosts send no CORS grant: only the desktop app, whose main
// process relieves exactly these requests, can read them.
type Core = typeof import('../../../build/core/web/tachiai_core_web.js');
export type ScrubPreviewSourceCore = Pick<Core, 'nativeHostLimits' | 'abemaTimelineGeometry' | 'abemaTimelineLimits' |
  'abemaTimelineSheetUrl' | 'abemaTimelineSpriteAllowed' | 'twitchPlaybackResourceValid' | 'twitchGqlUrl' | 'twitchSeekPreviewLimits' |
  'twitchSeekPreviewsRequest' | 'revealTwitchGqlHeaders' | 'twitchSeekPreviewsUrl' | 'twitchStoryboard' | 'twitchStoryboardSpriteAllowed'>;

interface Answer { status: number; body: Uint8Array }

// One HTTPS request, as Android's bounded GET: no redirect, cookie, cache or
// referrer; the answer must begin within the connect and read timeouts
// together and each read within the read timeout; a longer body than
// `limit` is refused. Only a 200 answer's body is read unless `anyStatus`.
async function exchange(url: string, init: { method: 'GET' | 'POST'; headers: Record<string, string>; body?: string },
  limit: number, timeoutMs: number, signal: AbortSignal, anyStatus = false): Promise<Answer | undefined> {
  const timeout = new AbortController();
  let timer = setTimeout(() => timeout.abort(), 2 * timeoutMs);
  const combined = AbortSignal.any([signal, timeout.signal]);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await fetch(url, { ...init, mode: 'cors', credentials: 'omit', redirect: 'error', cache: 'no-store',
      referrerPolicy: 'no-referrer', signal: combined });
    if (response.status !== 200 && !anyStatus || response.redirected) { await response.body?.cancel().catch(() => {}); return undefined; }
    const declared = Number(response.headers.get('content-length') ?? NaN);
    if (Number.isFinite(declared) && declared > limit) throw Error('Response too large');
    reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) for (;;) {
      clearTimeout(timer); timer = setTimeout(() => timeout.abort(), timeoutMs);
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > limit) throw Error('Response too large');
      chunks.push(next.value);
    }
    const body = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) { body.set(chunk, at); at += chunk.length; }
    return { status: response.status, body };
  } finally { clearTimeout(timer); await reader?.cancel().catch(() => {}); }
}

const get = (core: ScrubPreviewSourceCore, url: string, limit: number, accept: string, signal: AbortSignal) =>
  exchange(url, { method: 'GET', headers: { Accept: accept } }, limit, core.nativeHostLimits().httpsGetTimeoutMs, signal)
    .then(answer => answer?.body);

// ABEMA's timeline sprites under the selected slot's or program's prefix.
export function abemaScrubPreviewSource(core: ScrubPreviewSourceCore, prefix: string): ScrubPreviewSource {
  const geometry = core.abemaTimelineGeometry();
  return { key: `abema:${prefix}`,
    resolve: async () => ({ geometry, sheetUrl: index => core.abemaTimelineSheetUrl(prefix, index) ?? undefined }),
    fetch: (url, signal) => {
      if (!core.abemaTimelineSpriteAllowed(prefix, url)) throw Error('Sheet not allowed');
      return get(core, url, core.abemaTimelineLimits().sheetBytes, 'image/*', signal);
    } };
}

// A Twitch video's seek-preview storyboard: an anonymous GraphQL request (no
// account token) names it, then its sheets in the storyboard's directory.
// Sub-only videos may have none. Undefined for an invalid video ID.
export function twitchScrubPreviewSource(core: ScrubPreviewSourceCore, videoId: string): ScrubPreviewSource | undefined {
  if (!core.twitchPlaybackResourceValid('replay', videoId)) return undefined;
  let info: string | undefined;
  return { key: `twitch:${videoId}`,
    async resolve(signal) {
      const limits = core.twitchSeekPreviewLimits(), body = core.twitchSeekPreviewsRequest(videoId);
      const headers = core.revealTwitchGqlHeaders('seekPreviews', null);
      if (!body || !headers) return undefined;
      const answer = await exchange(core.twitchGqlUrl(), { method: 'POST', body, headers: Object.fromEntries(headers.map(header => [header.name, header.value])) },
        limits.answerBytes, core.nativeHostLimits().accessProbeTimeoutMs, signal, true);
      const located = answer && core.twitchSeekPreviewsUrl(answer.status, new TextDecoder().decode(answer.body), videoId);
      if (!located) return undefined;
      const storyboard = await get(core, located, limits.storyboardBytes, 'application/json', signal);
      if (!storyboard) throw Error('Storyboard unavailable');
      const found = core.twitchStoryboard(located, new TextDecoder().decode(storyboard), videoId);
      if (!found) return undefined;
      info = located;
      return { geometry: found.geometry, sheetUrl: index => found.sheetUrls[index] };
    },
    fetch: (url, signal) => {
      if (info === undefined || !core.twitchStoryboardSpriteAllowed(info, videoId, url)) throw Error('Sheet not allowed');
      return get(core, url, core.twitchSeekPreviewLimits().sheetBytes, 'image/*', signal);
    } };
}

// Whether this page can read the preview hosts: only the desktop app, whose
// preload bridge is present, relieves their requests.
export const scrubPreviewsReadable = (): boolean => (globalThis as { tachiaiDesktop?: unknown }).tachiaiDesktop !== undefined;

let loading: Promise<Core> | undefined;
export function loadScrubPreviewCore(): Promise<Core> {
  const core = loading ??= (async () => {
    const value: Core = await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
    await value.default(); return value;
  })();
  core.catch(() => { if (loading === core) loading = undefined; });
  return core;
}
