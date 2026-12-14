import { expect, test, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import type { TimingCore } from '../src/player';

// Twitch video (VOD) seeking in the app viewer (user decision, 2026-12-03):
// the actual Twitch player, its media router and request filter, over owned
// fixture media served at Twitch's media host. A configured video seeks
// through the core's plans as owned media does; a live channel stays
// unseekable and shows no transport, even over media that could seek.

const core: TimingCore = createRequire(import.meta.url)('../../../build/core/node/tachiai_core_web.js');
const VOD = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b:0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60';
const LIVE = '6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b:1c6a0e1f-8b4d-4e6f-9a7b-2c3d4e5f6a71';
const VIDEO = '2080217716';
const MEDIA = /^(?:master|media_[01])\.m3u8$|^(?:init-stream[01]\.m4s|chunk-stream[01]-[0-9]{5}\.m4s)$/;
const positionKey = core.replayPositionKey({ providerId: 'twitch', kind: 'video', identity: VIDEO, intent: 'VIDEO' });

// storage: where the video's master puts its media playlists, instead of beside it.
// refuse: the status to answer a file with instead of it, by its name and how often it was asked for.
async function openViewer(page: Page, { storage, refuse = () => undefined }: { storage?: string; refuse?: (name: string, asked: number) => number | undefined } = {}) {
  const origin = new URL(test.info().project.use.baseURL as string).origin, media = fileURLToPath(new URL('../build/public/media/a/', import.meta.url));
  const requests = { media: [] as string[], refused: [] as string[], storage: [] as string[], asked: {} as Record<string, number> };
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  // Only the fixture's playlists and segments, by name; anything else is refused and counted.
  await page.route('https://usher.ttvnw.net/**', async route => {
    const url = new URL(route.request().url());
    const name = url.pathname === `/vod/v2/${VIDEO}.m3u8` || url.pathname === '/api/v2/channel/hls/virtualjapan.m3u8' ? 'master.m3u8' : url.pathname.split('/').at(-1)!;
    if (!MEDIA.test(name)) { requests.refused.push(name.slice(0, 40)); return route.abort(); }
    const status = refuse(name, requests.asked[name] = (requests.asked[name] ?? 0) + 1);
    if (status !== undefined) return route.fulfill({ status, headers: { 'access-control-allow-origin': origin } });
    requests.media.push(name);
    const body = await readFile(resolve(media, name));
    await route.fulfill({ status: 200, headers: { 'access-control-allow-origin': origin },
      contentType: name.endsWith('.m3u8') ? 'application/x-mpegURL' : 'video/mp4',
      body: storage && name === 'master.m3u8' ? body.toString('utf8').replace(/media_[01]\.m3u8/g, name => storage + name) : body });
  });
  // Replay storage, with the same fixture.
  await page.route('https://*.cloudfront.net/**', async route => {
    const url = new URL(route.request().url()), name = url.pathname.split('/').at(-1)!;
    requests.storage.push(name);
    if (!MEDIA.test(name)) { requests.refused.push(name.slice(0, 40)); return route.abort(); }
    await route.fulfill({ status: 200, headers: { 'access-control-allow-origin': origin },
      contentType: name.endsWith('.m3u8') ? 'application/x-mpegURL' : 'video/mp4', body: await readFile(resolve(media, name)) });
  });
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { createAppViewer } from '/harness/src/app-viewer.ts';
    import { TwitchProviderPlayer } from '/harness/src/twitch-provider-player.ts';
    import { mountedViewerObservation } from '/harness/src/shared-viewer.ts';
    const VOD = ${JSON.stringify(VOD)}, LIVE = ${JSON.stringify(LIVE)}, VIDEO = ${JSON.stringify(VIDEO)};
    const sources = [{ id: VOD, label: 'Twitch · Rocket League · Replay', kind: 'provider' }, { id: LIVE, label: 'Virtual Japan · Live', kind: 'provider', channel: true }];
    const positions = new Map(), calls = [], players = [];
    const store = {
      async read(items) { calls.push(['read', items]); return new Map(items.filter(item => positions.has(item)).map(item => [item, positions.get(item)])); },
      async record(values) { calls.push(['record', values]); for (const { item, positionMs } of values) positions.set(item, positionMs); },
      async forget(items) { calls.push(['forget', items]); for (const item of items) positions.delete(item); },
    };
    const page = new AbortController();
    const viewer = createAppViewer({ sources,
      qualityStore: { read: async () => ({}), save: async () => ({}), subscribe: () => () => {} },
      lifecycle: { canWatch: () => true, retire: async () => {} },
      factory: (source, core, changed) => {
        const live = source.id === LIVE;
        const player = new TwitchProviderPlayer(source, core, changed, {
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
    window.twitchSeek = { positions, calls, observe: mountedViewerObservation, failure: () => players.at(-1)?.failure(),
      plan: delta => { const value = players.at(-1).relativePlan(BigInt(delta)); return { outcome: value.outcome }; },
      start: (A, B) => { stopped = viewer.watch({ A, B }).catch(() => {}); },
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
  expect(requests).toEqual({ media: ['master.m3u8'], refused: [], storage: [], asked: { 'master.m3u8': 1 } });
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

test('a live Twitch channel stays unseekable and hides its transport, even over media that could seek', async ({ page }) => {
  await openViewer(page);
  await watch(page, LIVE, false); await shownControls(page);
  const state = await observe(page);
  expect(state.feeds.A.seekable).toBe(false); expect(state.transport).toBeUndefined(); expect(state.startOver).toBeUndefined();
  expect(await page.evaluate(() => (window as any).twitchSeek.plan(10000))).toEqual({ outcome: 'unsupported' });
  await expect(page.locator('#position-row')).toBeHidden();
  for (const name of ['Back 1 minute', 'Back 10 seconds', 'Forward 10 seconds', 'Forward 1 minute'])
    await expect(page.getByRole('button', { name, exact: true })).toBeHidden();
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Start over' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  // Live channels are never remembered.
  await stop(page);
  expect((await page.evaluate(() => (window as any).twitchSeek.calls)).filter(([name]: [string]) => name !== 'read')).toEqual([]);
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
