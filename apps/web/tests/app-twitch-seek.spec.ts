import { expect, test, type Locator, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import type { TimingCore } from '../src/player';
import { scrubSheet } from './scrub-sheet';

// Twitch video (VOD) seeking in the app viewer (user decision, 2026-12-03):
// the actual Twitch player, its media router and request filter, over owned
// fixture media served at Twitch's media host. A configured video seeks
// through the core's plans as owned media does. A live channel seeks over its
// provider window and its in-memory rewind buffer (#974), as on Android: the
// owned fixture's MPEG-TS segments, listed as a sliding live window.

const core: TimingCore = createRequire(import.meta.url)('../../../build/core/node/tachiai_core_web.js');
const VOD = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b:0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60';
const LIVE = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b:1c6a0e1f-8b4d-4e6f-9a7b-2c3d4e5f6a71';
const VIDEO = '2080217716';
const MEDIA = /^(?:master|media_[01])\.m3u8$|^(?:init-stream[01]\.m4s|chunk-stream[01]-[0-9]{5}\.m4s)$/;
const LIVE_MEDIA = /^live-media\.m3u8$|^segment-[0-9]{5}\.ts$/;
// The live window: this many 2 s segments, the newest added every 2 s.
const LIVE_WINDOW = 4, LIVE_SEGMENTS = 30;
interface LiveChannel { newest?: number; held?: number; frozen?: number }
const positionKey = core.replayPositionKey({ providerId: 'twitch', kind: 'video', identity: VIDEO, intent: 'VIDEO' });

// storage: where the video's master puts its media playlists, instead of beside it.
// refuse: the status to answer a file with instead of it, by its name and how often it was asked for.
// live: the live channel is a sliding live window of MPEG-TS segments, as
// Twitch's, from its first playlist request, instead of the video's media.
// channel: the live channel's newest listed segment, and while `held` is set,
// its segments after that one are not answered until it is cleared. While
// `frozen` is set, its playlist stays at that newest segment, as a stalled
// provider's.
// unrecorded: the live channel's rewind buffer has no room for any segment.
// previews: the video's scrub previews (#673), one storyboard sheet of 5 × 6
// tiles of 220 × 124, one per 2 s, named by an anonymous GQL answer; with
// none, GQL fails.
async function openViewer(page: Page, { storage, refuse = () => undefined, live = false, channel = {}, unrecorded = false, previews }:
  { storage?: string; refuse?: (name: string, asked: number) => number | undefined; live?: boolean; channel?: LiveChannel;
    unrecorded?: boolean; previews?: Buffer } = {}) {
  const origin = new URL(test.info().project.use.baseURL as string).origin, media = fileURLToPath(new URL('../build/public/media/a/', import.meta.url));
  const liveMedia = fileURLToPath(new URL('../build/public/media/live-ts/', import.meta.url));
  const requests = { media: [] as string[], refused: [] as string[], storage: [] as string[], asked: {} as Record<string, number>,
    previews: [] as string[] };
  let liveStarted = 0;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  // Only the fixture's playlists and segments, by name; anything else is refused and counted.
  await page.route('https://usher.ttvnw.net/**', async route => {
    const url = new URL(route.request().url());
    const liveMaster = url.pathname === '/api/v2/channel/hls/virtualjapan.m3u8';
    const name = url.pathname === `/vod/v2/${VIDEO}.m3u8` || liveMaster ? 'master.m3u8' : url.pathname.split('/').at(-1)!;
    if (live && (liveMaster || LIVE_MEDIA.test(name))) {
      requests.asked[name] = (requests.asked[name] ?? 0) + 1; requests.media.push(name);
      const headers = { 'access-control-allow-origin': origin };
      if (liveMaster) return route.fulfill({ status: 200, headers, contentType: 'application/x-mpegURL',
        body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=400000,RESOLUTION=640x360,CODECS="avc1.42c01e,mp4a.40.2"\nlive-media.m3u8\n' });
      if (name.endsWith('.ts')) {
        const sequence = Number(name.slice('segment-'.length, -'.ts'.length));
        while (channel.held !== undefined && sequence > channel.held && !page.isClosed()) await new Promise(resolve => setTimeout(resolve, 50));
        // The player may have given up on a held request.
        return route.fulfill({ status: 200, headers, contentType: 'video/mp2t', body: await readFile(resolve(liveMedia, name)) }).catch(() => {});
      }
      // The newest segment is the one whose end the channel has reached.
      liveStarted ||= Date.now();
      const newest = channel.newest = channel.frozen ?? Math.min(LIVE_SEGMENTS - 1, LIVE_WINDOW - 1 + Math.floor((Date.now() - liveStarted) / 2000));
      const first = newest - LIVE_WINDOW + 1;
      const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', `#EXT-X-MEDIA-SEQUENCE:${first}`];
      for (let sequence = first; sequence <= newest; sequence++) lines.push('#EXTINF:2.000,', `segment-${String(sequence).padStart(5, '0')}.ts`);
      return route.fulfill({ status: 200, headers, contentType: 'application/x-mpegURL', body: lines.join('\n') + '\n' });
    }
    if (!MEDIA.test(name)) { requests.refused.push(name.slice(0, 40)); return route.abort(); }
    const status = refuse(name, requests.asked[name] = (requests.asked[name] ?? 0) + 1);
    if (status !== undefined) return route.fulfill({ status, headers: { 'access-control-allow-origin': origin } });
    requests.media.push(name);
    const body = await readFile(resolve(media, name));
    await route.fulfill({ status: 200, headers: { 'access-control-allow-origin': origin },
      contentType: name.endsWith('.m3u8') ? 'application/x-mpegURL' : 'video/mp4',
      body: storage && name === 'master.m3u8' ? body.toString('utf8').replace(/media_[01]\.m3u8/g, name => storage + name) : body });
  });
  const grant = { 'access-control-allow-origin': origin, 'access-control-allow-headers': 'accept, content-type, client-id' };
  await page.route('https://gql.twitch.tv/gql', route => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: grant });
    requests.previews.push('gql');
    return previews ? route.fulfill({ status: 200, headers: grant, contentType: 'application/json', body: JSON.stringify({ data: { video: {
      seekPreviewsURL: `https://d1m7jfoe9zdc1j.cloudfront.net/owned_dir_1/storyboards/${VIDEO}-info.json` } } }) }) : route.fulfill({ status: 500, headers: grant });
  });
  // Replay storage, with the same fixture, and the video's storyboard.
  await page.route('https://*.cloudfront.net/**', async route => {
    const url = new URL(route.request().url()), name = url.pathname.split('/').at(-1)!;
    if (previews && url.pathname.startsWith('/owned_dir_1/storyboards/')) {
      requests.previews.push(name);
      const headers = { 'access-control-allow-origin': origin };
      return name === `${VIDEO}-info.json` ? route.fulfill({ status: 200, headers, contentType: 'application/json', body: JSON.stringify([
        { quality: 'high', count: 30, interval: 2, cols: 5, rows: 6, width: 220, height: 124, images: [`${VIDEO}-high-0.jpg`] }]) }) :
        route.fulfill({ status: 200, headers, contentType: 'image/jpeg', body: previews });
    }
    requests.storage.push(name);
    if (!MEDIA.test(name)) { requests.refused.push(name.slice(0, 40)); return route.abort(); }
    await route.fulfill({ status: 200, headers: { 'access-control-allow-origin': origin },
      contentType: name.endsWith('.m3u8') ? 'application/x-mpegURL' : 'video/mp4', body: await readFile(resolve(media, name)) });
  });
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { createAppViewer } from '/harness/src/app-viewer.ts';
    import { TwitchProviderPlayer } from '/harness/src/twitch-provider-player.ts';
    import { mountedViewerObservation } from '/harness/src/shared-viewer.ts';
    import { ScrubPreviewLoader } from '/harness/src/scrub-previews.ts';
    import { loadScrubPreviewCore, twitchScrubPreviewSource } from '/harness/src/scrub-preview-sources.ts';
    const VOD = ${JSON.stringify(VOD)}, LIVE = ${JSON.stringify(LIVE)}, VIDEO = ${JSON.stringify(VIDEO)};
    // The video's scrub previews, as the app gives a replay feed.
    const previewCore = await loadScrubPreviewCore();
    let selectedA;
    const scrubPreviews = new ScrubPreviewLoader(previewCore, side => side === 'A' && selectedA === VOD ? twitchScrubPreviewSource(previewCore, VIDEO) : undefined);
    const sources = [{ id: VOD, label: 'Twitch · Rocket League · Replay', kind: 'provider' }, { id: LIVE, label: 'Virtual Japan · Live', kind: 'provider', channel: true }];
    const positions = new Map(), calls = [], players = [];
    const store = {
      async read(items) { calls.push(['read', items]); return new Map(items.filter(item => positions.has(item)).map(item => [item, positions.get(item)])); },
      async record(values) { calls.push(['record', values]); for (const { item, positionMs } of values) positions.set(item, positionMs); },
      async forget(items) { calls.push(['forget', items]); for (const item of items) positions.delete(item); },
    };
    const page = new AbortController();
    const viewer = createAppViewer({ sources, scrubPreviews,
      qualityStore: { read: async () => ({}), save: async () => ({}), subscribe: () => () => {} },
      lifecycle: { canWatch: () => true, retire: async () => {} },
      factory: (source, core, changed) => {
        const live = source.id === LIVE;
        const player = new TwitchProviderPlayer(source, ${unrecorded} ? { ...core, liveCacheLimits: () => ({ ...core.liveCacheLimits(), maxBytes: 1 }) } : core, changed, {
          resource: live ? { kind: 'live', identity: 'virtualjapan' } : { kind: 'replay', identity: VIDEO },
          signal: page.signal, current: () => true, remainingMs: () => 30000,
          freshSource: async () => 'https://usher.ttvnw.net' + (live ? '/api/v2/channel/hls/virtualjapan.m3u8' : '/vod/v2/' + VIDEO + '.m3u8') +
            '?sig=ownedsignature&token=ownedopaquevalue' });
        players.push(player); return player;
      },
      replayPositions: { store, item: id => id === LIVE ? { playback: 'live', resource: { providerId: 'twitch', kind: 'broadcaster', identity: '123', intent: 'CHANNEL' } } :
        { playback: 'replay', resource: { providerId: 'twitch', kind: 'video', identity: VIDEO, intent: 'VIDEO' } } },
      onEnter() { document.querySelector('.app-header').hidden = true; },
      onExit() { document.querySelector('.app-header').hidden = false; document.getElementById('picker').hidden = false; },
    });
    let stopped = Promise.resolve();
    // Where the current player's media is as each of its seeks, its own included, begins.
    const seeks = [];
    window.twitchSeek = { positions, calls, observe: mountedViewerObservation, failure: () => players.at(-1)?.failure(),
      rewind: () => players.at(-1)?.liveRewind(), seeks,
      watchSeeks: () => { const player = players.at(-1); player.surface.addEventListener('seeking', () => {
        const { positionMs, durationMs } = player.observe(); seeks.push({ positionMs, durationMs }); }); },
      plan: delta => { const value = players.at(-1).relativePlan(BigInt(delta)); return { outcome: value.outcome }; },
      start: (A, B) => { selectedA = A; stopped = viewer.watch({ A, B }).catch(() => {}); },
      stop: async () => { await viewer.stop(); await stopped; } };
  ` }));
  await page.setViewportSize({ width: 900, height: 600 });
  await page.goto('app.html');
  await expect.poll(() => page.evaluate(() => !!(window as any).twitchSeek)).toBe(true);
  return requests;
}
const observe = (page: Page) => page.evaluate(() => (window as any).twitchSeek.observe());
async function watch(page: Page, A: string, transport: boolean) {
  await page.evaluate(A => (window as any).twitchSeek.start(A), A);
  await expect.poll(async () => {
    const state = await observe(page);
    return !!state && state.feeds.A?.state === 'ready' && !state.feeds.A.paused && (state.transport !== undefined) === transport && !state.skipping;
  }, { timeout: 15000 }).toBe(true);
}
async function shownControls(page: Page) {
  if (!await page.locator('#dock').isVisible()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
  await expect(page.locator('#dock')).toBeVisible();
}
// Presses a control on the overlay. While playing, the overlay hides 4 s after
// the last press (viewer_controls_auto_hide), which can come between showing
// it and the click: the click then never lands, so it is shown and pressed again.
async function press(page: Page, control: Locator) {
  await expect(async () => { await shownControls(page); await control.click({ timeout: 2000 }); }).toPass({ timeout: 15000 });
}
const settled = (page: Page) => expect.poll(async () => (await observe(page)).skipping, { timeout: 10000 }).toBe(false);
const stop = (page: Page) => page.evaluate(() => (window as any).twitchSeek.stop());
const more = async (page: Page, item: string) => {
  await shownControls(page);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: item, exact: true }).click();
};
const notice = (page: Page) => page.locator('#viewer-notice');

test.afterEach(async ({ page }) => { if (!page.isClosed()) await stop(page).catch(() => {}); });

test('a Twitch video is seekable: skips and scrub move it and Start over returns to its start, with only its media requests', async ({ page }) => {
  const requests = await openViewer(page);
  const logged: string[] = [];
  page.on('console', message => logged.push(message.text()));
  await watch(page, VOD, true); await shownControls(page);
  expect((await observe(page)).feeds.A).toMatchObject({ seekable: true, live: false, durationMs: expect.any(Number) });
  await expect(page.locator('#position-row')).toBeVisible();
  await expect(page.locator('#position-title')).toHaveText('Twitch · Rocket League · Replay');
  await expect(page.locator('#position-time')).toHaveText(/^0:0\d \/ 1:00$/);
  // Skips move it by their amount.
  let before = (await observe(page)).feeds.A.positionMs;
  await page.getByRole('button', { name: 'Forward 1 minute', exact: true }).click(); await settled(page);
  // A forward skip stops one second before the end rather than ending the feed.
  let after = (await observe(page)).feeds.A.positionMs;
  expect(after).toBeGreaterThan(55000); expect(after).toBeLessThan(60000);
  await page.locator('#transport').click();
  before = (await observe(page)).feeds.A.positionMs;
  await page.getByRole('button', { name: 'Back 10 seconds', exact: true }).click(); await settled(page);
  after = (await observe(page)).feeds.A.positionMs;
  expect(before - after).toBeGreaterThan(9000); expect(before - after).toBeLessThan(11000);
  await page.getByRole('button', { name: 'Back 10 seconds', exact: true }).click(); await settled(page);
  // The scrub bar's remote steps are 1% of the duration, at least 10 s.
  before = (await observe(page)).feeds.A.positionMs;
  await page.locator('#scrub').focus(); await page.keyboard.press('ArrowLeft'); await page.keyboard.press('ArrowLeft');
  await expect(page.locator('#position-time')).toHaveText(/^→ 0:\d\d \/ 1:00$/);
  await page.keyboard.press('Enter'); await settled(page);
  await expect.poll(async () => before - (await observe(page)).feeds.A.positionMs, { timeout: 10000 }).toBeGreaterThan(19000);
  await page.locator('#transport').click();
  await more(page, 'Start over');
  await expect(notice(page)).toHaveText('Started over · 0:00 / 1:00');
  await settled(page);
  expect((await observe(page)).feeds.A.positionMs).toBeLessThan(3000);
  await stop(page);
  // Seeking asked only for the fixture's own playlists and segments, and
  // nothing logged the signed source.
  expect(requests.refused).toEqual([]);
  expect(requests.media.filter(name => name.startsWith('chunk-')).length).toBeGreaterThan(0);
  expect(logged.join('\n')).not.toMatch(/ownedsignature|ownedopaquevalue|usher/);
});

// #673, #956: Android's scrub preview, which the desktop app's viewer shows.
test('scrubbing a Twitch video shows its storyboard tile above the scrub bar until the scrub ends', async ({ page }) => {
  const sheet = await scrubSheet(page, 5, 6, 220, 124);
  const requests = await openViewer(page, { previews: sheet });
  await watch(page, VOD, true); await shownControls(page);
  const preview = page.locator('#scrub-preview'), bar = page.locator('#scrub');
  await expect(preview).toBeHidden();
  // A drag holds its pending choice until it is released.
  const box = (await bar.boundingBox())!, y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width * 0.25, y); await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.5, y, { steps: 4 });
  await expect(preview).toBeVisible();
  expect(await preview.evaluate((canvas: HTMLCanvasElement) => [canvas.width, canvas.height])).toEqual([220, 124]);
  // 16:9 and 192 px wide inside its 2 px border, centred on the pending
  // point, above the position row and within the bottom band.
  const shown = (await preview.boundingBox())!, row = (await page.locator('#position-row').boundingBox())!;
  const band = (await page.locator('#bottom-bar').boundingBox())!;
  expect([shown.width, shown.height]).toEqual([196, 112]);
  expect(Math.abs(shown.y + shown.height - (row.y - 4))).toBeLessThanOrEqual(1);
  expect(shown.x).toBeGreaterThanOrEqual(band.x + 8); expect(shown.x + shown.width).toBeLessThanOrEqual(band.x + band.width - 8);
  expect(Math.abs(shown.x + shown.width / 2 - (box.x + box.width * 0.5))).toBeLessThan(12);
  await page.mouse.up(); await settled(page);
  await expect(preview).toBeHidden();
  // A remote step shows the loaded sheet's tile at once; Back abandons it.
  await shownControls(page); await bar.focus(); await page.keyboard.press('ArrowRight');
  await expect(preview).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(preview).toBeHidden();
  await stop(page);
  expect(requests.previews).toEqual(['gql', `${VIDEO}-info.json`, `${VIDEO}-high-0.jpg`]);
});

test('a Twitch video without previews scrubs as before', async ({ page }) => {
  const requests = await openViewer(page);
  await watch(page, VOD, true); await shownControls(page);
  const before = (await observe(page)).feeds.A.positionMs;
  await page.locator('#scrub').focus(); await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight');
  await expect(page.locator('#position-time')).toHaveText(/^→ 0:\d\d \/ 1:00$/);
  await expect(page.locator('#scrub-preview')).toBeHidden();
  await page.keyboard.press('Enter'); await settled(page);
  await expect.poll(async () => (await observe(page)).feeds.A.positionMs - before, { timeout: 10000 }).toBeGreaterThan(15000);
  await stop(page);
  expect(requests.previews).toEqual(['gql']);
});

// #1658: the page's own policy allows every CloudFront host, so the limit is
// the player's check of what the video's playlists named.
test('a Twitch video plays from any replay storage host its own playlists name', async ({ page }) => {
  const requests = await openViewer(page, { storage: 'https://d2vi6trrdongqn.cloudfront.net/owned/chunked/' });
  await watch(page, VOD, true);
  expect(requests.media).toEqual(['master.m3u8']); expect(requests.refused).toEqual([]);
  for (const kind of [/^media_[01]\.m3u8$/, /^init-/, /^chunk-/]) expect(requests.storage.some(name => kind.test(name))).toBe(true);
  await expect.poll(async () => (await observe(page)).feeds.A.positionMs, { timeout: 10000 }).toBeGreaterThan(500);
  await stop(page);
});

test('a CloudFront host not of the storage form is refused before any request', async ({ page }) => {
  const logged: string[] = [];
  page.on('console', message => logged.push(message.text()));
  const requests = await openViewer(page, { storage: 'https://other.cloudfront.net/owned/chunked/' });
  await page.evaluate(VOD => (window as any).twitchSeek.start(VOD), VOD);
  await expect.poll(() => page.evaluate(() => (window as any).twitchSeek.failure()?.media?.refusal), { timeout: 5000 }).toBe('policy');
  expect(requests).toEqual({ media: ['master.m3u8'], refused: [], storage: [], asked: { 'master.m3u8': 1 }, previews: [] });
  expect(logged.join('\n')).not.toContain('cloudfront');
});

test('a Twitch video resumes its remembered position; Start over forgets it', async ({ page }) => {
  await openViewer(page);
  await page.evaluate(key => (window as any).twitchSeek.positions.set(key, 30000), positionKey);
  await watch(page, VOD, true);
  await expect(notice(page)).toHaveText('Resumed at 0:30. Start over is in ⋯ More.');
  expect((await observe(page)).feeds.A.positionMs).toBeGreaterThanOrEqual(29900);
  // Pause writes a changed position at once. The player starts once the
  // core's start buffer is in (#1497), so the position moves first.
  await expect.poll(async () => (await observe(page)).feeds.A.positionMs).toBeGreaterThan(30000);
  await shownControls(page); await page.locator('#transport').click();
  await expect.poll(() => page.evaluate(() => (window as any).twitchSeek.calls.filter(([name]: [string]) => name === 'record')
    .flatMap(([, values]: [string, { item: string; positionMs: number }[]]) => values.filter(value => value.positionMs >= 29900).map(value => value.item))))
    .toContain(positionKey);
  await more(page, 'Start over');
  await expect(notice(page)).toHaveText('Started over · 0:00 / 1:00');
  await settled(page);
  expect((await observe(page)).feeds.A.positionMs).toBeLessThan(3000);
  expect(await page.evaluate(() => (window as any).twitchSeek.calls)).toContainEqual(['forget', [positionKey]]);
});

// #974: a live channel keeps an in-memory rewind buffer, as on Android (#618):
// what the provider's window dropped stays listed while its bodies are held,
// so the channel seeks, skips, holds and returns to live within it, and what
// it plays from there comes from memory, never asked of the provider again.
test('a live Twitch channel keeps a rewind buffer beyond its provider window: it seeks back into it, holds past the window and returns to live', async ({ page }) => {
  test.setTimeout(90000);
  const logged: string[] = [];
  page.on('console', message => logged.push(message.text()));
  const requests = await openViewer(page, { live: true });
  await watch(page, LIVE, true); await shownControls(page);
  expect((await observe(page)).feeds.A).toMatchObject({ seekable: true, live: true });
  await expect(page.locator('#position-title')).toHaveText('Virtual Japan · Live');
  await expect(page.locator('#live')).toBeVisible();
  // The window the player sees grows past the provider's 8 s as the channel
  // goes on: the segments it dropped are still listed, from memory.
  await expect.poll(async () => (await observe(page)).feeds.A.durationMs, { timeout: 30000 }).toBeGreaterThan(3 * LIVE_WINDOW * 2000);
  const kept = await page.evaluate(() => (window as any).twitchSeek.rewind());
  expect(kept.bytes).toBeGreaterThan(0); expect(kept.bodies).toBeGreaterThan(LIVE_WINDOW);
  expect(kept.evictedByHorizon + kept.evictedByBytes).toBe(0);
  // The provider's window plus 2 minutes, while it plays near live.
  expect(kept.spanMs).toBeGreaterThanOrEqual(120000); expect(kept.spanMs).toBeLessThan(140000);
  // Back 1 minute stops 5 s inside the oldest recorded point, which the
  // provider no longer lists, and it plays on from there.
  const before = { ...requests.asked };
  await page.getByRole('button', { name: 'Back 1 minute', exact: true }).click(); await settled(page);
  const oldest = (await observe(page)).feeds.A.positionMs;
  expect(oldest).toBeGreaterThan(4000); expect(oldest).toBeLessThan(7000);
  await expect.poll(async () => (await observe(page)).feeds.A.positionMs, { timeout: 10000 }).toBeGreaterThan(oldest + 2000);
  // Paused for longer than the provider's window, it stays where it was: the
  // window still reaches it, and Play goes on from there.
  await press(page, page.locator('#transport'));
  await expect.poll(async () => (await observe(page)).feeds.A.paused).toBe(true);
  const held = (await observe(page)).feeds.A;
  await page.waitForTimeout(3 * LIVE_WINDOW * 1000);
  const later = (await observe(page)).feeds.A;
  expect(later.durationMs).toBeGreaterThan(held.durationMs + 8000);
  // Its media position: the window's start, which the position is measured
  // from, moves on by up to a segment between playlist refreshes.
  expect(Math.abs(later.positionMs + later.windowStartMs - held.positionMs - held.windowStartMs)).toBeLessThan(1000);
  expect((await page.evaluate(() => (window as any).twitchSeek.rewind())).behindLiveMs).toBeGreaterThan(later.durationMs - later.positionMs - 3000);
  await shownControls(page); await page.locator('#transport').click();
  await expect.poll(async () => (await observe(page)).feeds.A.positionMs, { timeout: 10000 }).toBeGreaterThan(later.positionMs + 1500);
  await expect(notice(page)).not.toHaveText(/oldest recorded point/);
  expect(await page.evaluate(() => (window as any).twitchSeek.failure())).toBeUndefined();
  // What it played again came from memory: no segment it had before was
  // asked of the provider again.
  const segments = Object.keys(before).filter(name => name.endsWith('.ts'));
  expect(segments.length).toBeGreaterThan(2 * LIVE_WINDOW);
  for (const name of segments) expect(requests.asked[name], name).toBe(before[name]);
  // Live returns it to its live point.
  await press(page, page.locator('#live')); await settled(page);
  await expect(page.locator('#position-time')).toHaveText('LIVE');
  // Live channels are never remembered, and nothing logged the signed source.
  await stop(page);
  expect((await page.evaluate(() => (window as any).twitchSeek.calls)).filter(([name]: [string]) => name !== 'read')).toEqual([]);
  expect(requests.refused).toEqual([]);
  expect(logged.join('\n')).not.toMatch(/ownedsignature|ownedopaquevalue|usher|segment-/);
});

// #895: a playing live channel that its window passes, with nothing loaded
// inside the window, resumes where the core's stale_live_resume says, as on
// Android, not where Shaka would move it: 5 s inside its oldest listed point,
// at most half its window. Its rewind buffer holds nothing, as one at its
// limit, so the window moves on while the channel's newer segments are held
// back and the feed stalls.
test('a playing live Twitch channel that its window passes resumes where the core says', async ({ page }) => {
  test.setTimeout(90000);
  const logged: string[] = [];
  page.on('console', message => logged.push(message.text()));
  const channel: LiveChannel = {};
  const requests = await openViewer(page, { live: true, channel, unrecorded: true });
  await watch(page, LIVE, true);
  expect((await observe(page)).feeds.A).toMatchObject({ seekable: true, live: true });
  await page.evaluate(() => (window as any).twitchSeek.watchSeeks());
  channel.held = channel.newest;
  await expect.poll(() => page.evaluate(() => (window as any).twitchSeek.seeks.length), { timeout: 20000 }).toBeGreaterThan(0);
  channel.held = undefined;
  const [landing] = await page.evaluate(() => (window as any).twitchSeek.seeks);
  const resume = core.staleLiveResume(-1, -1, landing.durationMs, true, false, true);
  // It had played since its last seek. Shaka would have moved it further in.
  expect(resume?.kind).toBe('oldest');
  expect(Math.abs(landing.positionMs - (resume as { targetMs: number }).targetMs)).toBeLessThan(250);
  // It plays on from there, and nothing failed or logged the signed source.
  const media = async () => { const { positionMs, windowStartMs } = (await observe(page)).feeds.A; return positionMs + windowStartMs; };
  const resumed = await media();
  await expect.poll(media, { timeout: 10000 }).toBeGreaterThan(resumed + 1500);
  expect(await page.evaluate(() => (window as any).twitchSeek.failure())).toBeUndefined();
  expect((await page.evaluate(() => (window as any).twitchSeek.rewind())).bodies).toBe(0);
  await stop(page);
  expect(requests.refused).toEqual([]);
  expect(logged.join('\n')).not.toMatch(/ownedsignature|ownedopaquevalue|usher|segment-/);
});

// #1874: a playing live channel whose playlist stalls, then jumps ahead with
// no overlap, has lost the segments it would go on with: the recorder kept
// none of them. Its player falls behind the live window, as Media3's does on
// Android (1002), instead of stalling where Shaka would place the new
// segments, and Go live reopens it playing.
test('a live Twitch channel whose playlist jumps past where it plays falls behind live, and Go live resumes it', async ({ page }) => {
  test.setTimeout(90000);
  const logged: string[] = [];
  page.on('console', message => logged.push(message.text()));
  const channel: LiveChannel = {};
  const requests = await openViewer(page, { live: true, channel });
  await watch(page, LIVE, true);
  await page.waitForTimeout(4000);
  // The provider stalls for 12 s, longer than its 8 s window, then lists its
  // newest segments again.
  const frozen = channel.frozen = channel.newest!;
  await page.waitForTimeout(12000);
  channel.frozen = undefined;
  await expect.poll(() => page.evaluate(() => (window as any).twitchSeek.failure()), { timeout: 8000 })
    .toMatchObject({ stage: 'media', reason: 'player-failed', playerCategory: 'behindLiveWindow' });
  expect(channel.newest! - LIVE_WINDOW + 1).toBeGreaterThan(frozen + 1);
  await expect(page.locator('#message-A span')).toHaveText('Playback fell behind live.');
  // Go live reopens it at live, and it plays on.
  await page.getByRole('button', { name: 'A · Virtual Japan · Live · Go live', exact: true }).click();
  await expect.poll(async () => (await observe(page)).feeds.A?.state, { timeout: 15000 }).toBe('ready');
  const media = async () => { const { positionMs, windowStartMs } = (await observe(page)).feeds.A; return positionMs + windowStartMs; };
  const resumed = await media();
  await expect.poll(media, { timeout: 10000 }).toBeGreaterThan(resumed + 1500);
  expect(await page.evaluate(() => (window as any).twitchSeek.failure())).toBeUndefined();
  await stop(page);
  expect(requests.refused).toEqual([]);
  expect(logged.join('\n')).not.toMatch(/ownedsignature|ownedopaquevalue|usher|segment-/);
});

// The rewind buffer's host side, over the shared core's rules: the floor,
// growth and cap of its span, and the 256 MB limit as bytes (here a smaller
// one), with the recorder listing only what is held.
test('a live rewind buffer keeps its span by the core\'s floor, growth and cap, and lists only the history it holds', async ({ page }) => {
  await openViewer(page);
  const result = await page.evaluate(async () => {
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default();
    const { LiveSegmentCache } = await import('/harness/src/live-rewind.ts');
    const { HlsLiveRecorder } = await import('/harness/src/hls-live-recorder.ts');
    const limits = core.liveCacheLimits();
    // Room for three 1000-byte bodies.
    const cache = new LiveSegmentCache(core, { ...limits, maxBytes: 3000 }), recorder = new HlsLiveRecorder(core, cache);
    const fetched: string[] = [];
    cache.attach(async uri => { fetched.push(uri.split('/').at(-1)!); return new Uint8Array(1000); });
    const playlist = (first: number) => ['#EXTM3U', '#EXT-X-TARGETDURATION:2', `#EXT-X-MEDIA-SEQUENCE:${first}`,
      ...[0, 1, 2, 3].flatMap(index => ['#EXTINF:2.000,', `seg-${first + index}.ts`])].join('\n') + '\n';
    const settle = async () => { for (let tries = 0; tries < 50 && cache.diagnostics().inFlight; tries++) await new Promise(resolve => setTimeout(resolve, 10)); };
    const base = 'https://video-edge.example.ttvnw.net/v1/playlist/';
    recorder.rewrite(base + 'one.m3u8', playlist(0)); await settle();
    const spans = { floor: cache.retentionSpanMs() };
    cache.setBehindLiveMs(200000); spans.growth = cache.retentionSpanMs();
    cache.setBehindLiveMs(10 * 60000); spans.cap = cache.retentionSpanMs();
    cache.setBehindLiveMs(0);
    const names = (text: string) => text.split('\n').filter(line => line.startsWith('seg-') || line.includes('/seg-')).map(line => line.split('/').at(-1));
    // The provider drops seg-0 and seg-1; the held ones stay listed ahead of its own.
    const held = names(recorder.rewrite(base + 'one.m3u8', playlist(2))); await settle();
    // Recording its newer segments filled the 3000 bytes, so the oldest went;
    // what is no longer held is no longer listed.
    const text = recorder.rewrite(base + 'one.m3u8', playlist(3)); await settle();
    const listed = names(text), sequence = text.split('\n').find(line => line.startsWith('#EXT-X-MEDIA-SEQUENCE:'));
    const diagnostics = cache.diagnostics(), lease = cache.lease(base + 'seg-5.ts', true)?.byteLength;
    cache.close();
    return { spans, held, listed, sequence, fetched, diagnostics, lease, closed: cache.diagnostics().bytes, refresh: recorder.lastRefresh };
  });
  // The provider's 8 s window plus 2 minutes; the distance behind live plus
  // 30 s; at most the 6:00 delay plus that margin.
  expect(result.spans).toEqual({ floor: 128000, growth: 230000, cap: 390000 });
  // The cache recorded the window's oldest segments itself, before they
  // left it, and the provider's dropped ones stayed listed.
  expect(result.fetched.slice(0, 2)).toEqual(['seg-0.ts', 'seg-1.ts']);
  expect(result.held).toEqual(['seg-0.ts', 'seg-1.ts', 'seg-2.ts', 'seg-3.ts', 'seg-4.ts', 'seg-5.ts']);
  // Over 3000 bytes the oldest went first, and the list starts at the oldest held.
  expect(result.diagnostics.bytes).toBeLessThanOrEqual(3000);
  expect(result.diagnostics.evictedByBytes).toBeGreaterThan(0);
  expect(result.listed).toEqual(['seg-2.ts', 'seg-3.ts', 'seg-4.ts', 'seg-5.ts', 'seg-6.ts']);
  expect(result.sequence).toBe('#EXT-X-MEDIA-SEQUENCE:2');
  expect(result.lease).toBe(1000);
  // Closing drops every body.
  expect(result.closed).toBe(0);
});

// #1661 (user decision, 2026-12-13): a live channel's 404 says that its stream
// was not found, as on Android and the iPhone. A replay's keeps the player's
// text. Neither is tried again, and both still offer Retry.
for (const [kind, id, text] of [
  ['live channel', LIVE, 'The stream could not be found. A live channel may be offline. HTTP 404.'],
  ['video', VOD, 'The video player could not continue.'],
] as const) for (const [request, missing] of [
  ['first playlist', 'master.m3u8'], ['media playlist', 'media_0.m3u8'], ['segment', 'chunk-stream0-00002.m4s'],
] as const) test(`a Twitch ${kind} whose ${request} is answered 404 names its cause`, async ({ page }) => {
  const requests = await openViewer(page, { refuse: name => name === missing ? 404 : undefined });
  await page.evaluate(id => (window as any).twitchSeek.start(id), id);
  await expect(page.locator('#message-A span')).toHaveText(text, { timeout: 15000 });
  await expect(page.locator('#retry-A')).toBeVisible();
  await expect(page.locator('#retry-A')).toBeEnabled();
  // Shaka may ask for a segment ahead of time, and once more when it needs it.
  expect(requests.asked[missing]).toBeLessThanOrEqual(request === 'segment' ? 2 : 1);
});

test('a live Twitch channel that another failure ends does not name an earlier 404', async ({ page }) => {
  // The segment Shaka asks for ahead of time is missing at first and there when it is needed.
  const early = 'chunk-stream0-00002.m4s', later = 'chunk-stream0-00004.m4s';
  const requests = await openViewer(page, { refuse: (name, asked) => name === early && asked === 1 ? 404 : name === later ? 403 : undefined });
  // Shaka needs it as soon as the first video segment is appended, and fails the
  // feed if it is still waiting for that 404 then. So the first audio segment is
  // held until the 404 has come: Shaka asks for no more video once it is a whole
  // segment ahead of audio. The longest segment counts, so the audio segments
  // 5 ms longer than video's are listed as just as long.
  const answered = page.waitForResponse(response => response.url().includes(early));
  await page.route(/\/media_1\.m3u8/, async route => {
    const playlist = await readFile(new URL('../build/public/media/a/media_1.m3u8', import.meta.url), 'utf8');
    await route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/x-mpegURL',
      body: playlist.replaceAll('#EXTINF:2.005333,', '#EXTINF:2.000000,') });
  });
  await page.route(/\/chunk-stream1-00001\.m4s/, async route => { await answered; await route.fallback(); });
  await page.evaluate(id => (window as any).twitchSeek.start(id), LIVE);
  await expect(page.locator('#message-A span')).toHaveText('The video player could not continue.', { timeout: 15000 });
  expect(requests.asked[early]).toBe(2); expect(requests.media).toContain(early); expect(requests.asked[later]).toBeGreaterThan(0);
});
