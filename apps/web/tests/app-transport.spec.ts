import { expect, test, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import type { TimingCore } from '../src/player';
import { eventMarkText, liveNoticeText, playbackClockText, replayResumeText, skipAmountText, skipRefusalText, startOverText,
  transportPositionText } from '../src/timing-text';
import { START_OVER_MS, mediaKey, remoteKey } from '../src/viewer-transport';
import { loadSuites } from '../../../packages/core-web/tests/conformance.mjs';
import { TEXT_FUNCTIONS, textCases } from '../../../packages/core-web/tests/text-vectors.mjs';

// Live navigation (#660), replay-and-live views and remembered replay
// positions (#655 part 2) in the app viewer (#956), with owned fixture
// media: one source shown as a live window over the fixture, and in-memory
// stores standing in for the desktop bridges.

// The core's Node module: the same wasm the viewer loads in the browser.
const core: TimingCore = createRequire(import.meta.url)('../../../build/core/node/tachiai_core_web.js');

// The web's English for the timing messages it shows, against the vectors.
const RENDERED: Record<string, (value: any) => string | null> = {
  playback_clock: value => playbackClockText(value),
  transport_position: value => transportPositionText(core, value),
  behind_live_position: value => transportPositionText(core, value),
  skip_amount: value => skipAmountText(value),
  skip_refusal: value => value === null ? null : skipRefusalText(value),
  live_notice: value => value === null ? null : liveNoticeText(value),
  replay_resume_notice: value => value === null ? null : replayResumeText(core, value),
  start_over_notice: value => value === null ? null : startOverText(core, value),
  // The vectors' English uses a full stop; the viewer follows the browser's locale.
  event_mark_notice: value => eventMarkText(value, 'en-US'),
};
test('the web renders every timing text vector it shows exactly', async () => {
  const cases = textCases(await loadSuites(fileURLToPath(new URL('../../../conformance/timing', import.meta.url)))) as
    { file: string; function: string; name: string; expected: any; text: string | null }[];
  const checked = new Set<string>();
  for (const testCase of cases) {
    const render = RENDERED[testCase.function];
    if (!render) continue;
    checked.add(testCase.function);
    expect(render(testCase.expected), `${testCase.file}: ${testCase.name}`).toBe(testCase.text);
  }
  expect([...checked].sort()).toEqual(Object.keys(RENDERED).sort());
  // The rest belong to building delay and the live rewind buffer (#973) and
  // the pair offset session, which the web does not take from the core yet.
  expect(TEXT_FUNCTIONS.filter(name => !(name in RENDERED) && !name.startsWith('feed_') && name !== 'waiting_remaining').sort())
    .toEqual(['delay_build_countdown', 'oldest_resume_notice', 'pair_offset_session_view']);
});

test('the marked estimate\'s seconds use the locale\'s decimal separator, as Android\'s "%.1f" does', () => {
  const notice = (offsetMs: number) => ({ kind: 'estimate', offsetMs, alignment: null }) as Parameters<typeof eventMarkText>[0];
  expect(eventMarkText(notice(1250), 'de-DE')).toBe('Marked estimate: A is about 1,3 s ahead of B. Advance B to close the gap. Press a Marked button to clear both marks.');
  expect(eventMarkText(notice(-1250), 'en-US')).toBe('Marked estimate: B is about 1.3 s ahead of A. Advance A to close the gap. Press a Marked button to clear both marks.');
  // Half up on whole milliseconds, and no digit grouping.
  expect(eventMarkText(notice(1_234_549), 'de-DE')).toContain('about 1234,5 s ahead');
  expect(eventMarkText(notice(1_234_550), 'en-US')).toContain('about 1234.6 s ahead');
  expect(eventMarkText(notice(0), 'fr-FR')).toContain('About 0,0 s apart.');
});

test('desktop keys map to the core\'s remote and media keys, and Start over passes the most negative safe delta', () => {
  expect(['ArrowLeft', 'ArrowRight', 'Enter', 'ArrowUp', 'Escape'].map(key => remoteKey({ key }))).toEqual(['left', 'right', 'select', 'other', 'other']);
  expect(['ArrowLeft', 'ArrowRight', 'Enter'].map(key => core.viewerHiddenKey(remoteKey({ key }), true))).toEqual(['skipBack', 'skipForward', 'revealOnPlay']);
  expect(core.viewerHiddenKey(remoteKey({ key: 'ArrowLeft' }), false)).toBe('reveal');
  expect(['MediaFastForward', 'MediaRewind', 'MediaPlayPause'].map(key => core.viewerMediaSkipMs(mediaKey({ key })))).toEqual([10_000, -10_000, null]);
  expect(START_OVER_MS).toBe(-(2 ** 53 - 1));
  const replay = (position: number) => ({ positionMs: position, durationMs: 60_000, bufferedMs: null, liveOffsetMs: null, targetLiveOffsetMs: null,
    windowStartMs: 0, defaultPositionMs: null, live: false, dynamic: false, seekable: true, canSeekDefault: false, playingAd: false, ready: true,
    playRequested: false, playing: false, speed: 'normal' as const });
  const plan = core.pairSkipPlan([{ side: 'a', sample: replay(20_000) }, { side: 'b', sample: replay(5_000) }], START_OVER_MS);
  expect([plan.outcome, plan.movementMs, plan.targets.map(target => target.targetMs)]).toEqual(['clamped', -5_000, [15_000, 0]]);
});

// The app viewer with owned fixtures. A source whose id contains "live"
// reports a live window over its fixture: it starts at 0:00 and its live
// point grows from 0:20 with the clock, so it starts 20 s behind live.
async function openViewer(page: Page) {
  const origin = new URL(test.info().project.use.baseURL as string).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { createAppViewer } from '/harness/src/app-viewer.ts';
    import { BrowserPlayer } from '/harness/src/player.ts';
    import { PairOffsetIdentity } from '/harness/src/pair-offset.ts';
    import { mountedViewerObservation } from '/harness/src/shared-viewer.ts';
    class LivePlayer extends BrowserPlayer {
      started = performance.now();
      observe() {
        const value = super.observe();
        if (value.state !== 'ready' || value.durationMs === undefined) return value;
        return { ...value, live: true, windowStartMs: 0, durationMs: Math.min(value.durationMs - 1000, Math.round(20000 + performance.now() - this.started)) };
      }
    }
    const sources = [['replay-a', 'a'], ['replay-b', 'b'], ['live-b', 'b']].map(([id, media]) =>
      ({ id, label: (id.startsWith('live') ? 'Live' : 'Replay') + ' ' + id.slice(-1).toUpperCase(), kind: 'fixture', manifest: '/harness/media/' + media + '/manifest.mpd' }));
    const positions = new Map(), calls = [], flags = { failRead: false };
    const store = {
      async read(items) { calls.push(['read', items]); if (flags.failRead) throw Error('Synthetic'); return new Map(items.filter(item => positions.has(item)).map(item => [item, positions.get(item)])); },
      async record(values) { calls.push(['record', values]); for (const { item, positionMs } of values) { positions.delete(item); positions.set(item, positionMs); } },
      async forget(items) { calls.push(['forget', items]); for (const item of items) positions.delete(item); },
    };
    const offsets = new Map();
    const feed = id => ({ instanceId: 'instance', providerId: 'twitch', resourceKind: 'video', identity: id, intent: 'VIDEO', kind: id.startsWith('live') ? 'LIVE' : 'REPLAY' });
    let stopped = Promise.resolve();
    const viewer = createAppViewer({ sources,
      qualityStore: { read: async () => ({}), save: async () => ({}), subscribe: () => () => {} },
      lifecycle: { canWatch: () => true, retire: async () => {} },
      factory: (source, core, changed) => source.id.startsWith('live') ? new LivePlayer(source, core, changed) : new BrowserPlayer(source, core, changed),
      pairOffsets: { store: { read: async key => offsets.get(key) ?? null, save: async (key, value) => { offsets.set(key, value); } },
        identity: selected => PairOffsetIdentity.forPair(feed(selected.A), feed(selected.B)) },
      replayPositions: { store, item: id => ({ playback: id.startsWith('live') ? 'live' : 'replay',
        resource: { providerId: 'twitch', kind: 'video', identity: id, intent: 'VIDEO' } }) },
      onEnter() { document.querySelector('.app-header').hidden = true; },
      onExit() { document.querySelector('.app-header').hidden = false; document.getElementById('picker').hidden = false; },
    });
    window.transportOwned = { viewer, positions, calls, flags, offsets, observe: mountedViewerObservation,
      offsetKey: async (a, b) => (await PairOffsetIdentity.forPair(feed(a), feed(b))).key,
      start: (A, B) => { stopped = viewer.watch({ A, B }).catch(() => {}); },
      stop: async () => { await viewer.stop(); await stopped; } };
  ` }));
  await page.setViewportSize({ width: 900, height: 600 });
  await page.goto('app.html');
  await expect.poll(() => page.evaluate(() => !!(window as any).transportOwned)).toBe(true);
}
const observe = (page: Page) => page.evaluate(() => (window as any).transportOwned.observe());
async function watch(page: Page, A: string, B?: string) {
  await page.evaluate(([A, B]) => (window as any).transportOwned.start(A, B), [A, B]);
  await expect.poll(async () => {
    const state = await observe(page);
    return !!state && (B ? ['A', 'B'] : ['A']).every(side => state.feeds[side]?.state === 'ready' && !state.feeds[side].paused) &&
      state.transport !== undefined && !state.skipping;
  }, { timeout: 15000 }).toBe(true);
}
async function shownControls(page: Page) {
  if (!await page.locator('#dock').isVisible()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
  await expect(page.locator('#dock')).toBeVisible();
}
const settled = (page: Page) => expect.poll(async () => (await observe(page)).skipping, { timeout: 10000 }).toBe(false);
const stop = (page: Page) => page.evaluate(() => (window as any).transportOwned.stop());
const more = async (page: Page, item: string) => {
  await shownControls(page);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: item, exact: true }).click();
};
const notice = (page: Page) => page.locator('#viewer-notice');
const positionKey = (identity: string) => core.replayPositionKey({ providerId: 'twitch', kind: 'video', identity, intent: 'VIDEO' });

test.afterEach(async ({ page }) => { if (!page.isClosed()) await stop(page).catch(() => {}); });

test('a live feed shows how far behind live it plays; skips stay in its window, and Live and Back to live return it', async ({ page }) => {
  await openViewer(page); await watch(page, 'live-b'); await shownControls(page);
  await expect(page.locator('#position-title')).toHaveText('Live B');
  await expect(page.locator('#position-time')).toHaveText(/^−0:(19|20)$/);
  await expect(page.locator('#position-time')).toHaveAttribute('aria-label', /^0:(19|20) behind live$/);
  await expect(page.locator('#live')).toBeVisible();
  await expect(page.locator('#live')).not.toHaveAttribute('aria-description', 'At live');
  // Live moves it to its live point, where Live dims and says so.
  await page.locator('#live').click(); await settled(page);
  await expect(page.locator('#position-time')).toHaveText('LIVE');
  await expect(page.locator('#live')).toHaveAttribute('aria-description', 'At live');
  await page.locator('#live').click();
  await expect(notice(page)).toHaveText('Already live.');
  await page.getByRole('button', { name: 'Forward 10 seconds', exact: true }).click();
  await expect(notice(page)).toHaveText('Already live.');
  // Back 1 minute stops 5 s inside the window's oldest point: nothing older was kept.
  await page.getByRole('button', { name: 'Back 1 minute', exact: true }).click(); await settled(page);
  const oldest = (await observe(page)).feeds.A.positionMs;
  expect(oldest).toBeGreaterThan(4500); expect(oldest).toBeLessThan(6000);
  // Paused, so the next press is not a few milliseconds of new footage.
  await page.locator('#transport').click();
  await page.getByRole('button', { name: 'Back 10 seconds', exact: true }).click(); await settled(page);
  await page.getByRole('button', { name: 'Back 10 seconds', exact: true }).click();
  await expect(notice(page)).toHaveText('At the start.');
  await page.locator('#transport').click();
  // The scrub bar spans the window to the live point.
  await page.locator('#live').click(); await settled(page);
  await page.getByRole('button', { name: 'Back 10 seconds', exact: true }).click(); await settled(page);
  await expect(page.locator('#position-time')).toHaveText(/^−0:(09|1\d)$/);
  await page.locator('#scrub').focus(); await page.keyboard.press('ArrowRight');
  await expect(page.locator('#position-time')).toHaveText(/^→ (LIVE|−0:0\d)$/);
  await page.keyboard.press('Escape');
  // A live view has no Start over; Back to live · title is in ⋯ More.
  await shownControls(page);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Start over' })).toHaveCount(0);
  await page.getByRole('menuitem', { name: 'Back to live · Live B', exact: true }).click(); await settled(page);
  await expect(page.locator('#position-time')).toHaveText('LIVE');
  // Live feeds are never remembered.
  await stop(page);
  expect((await page.evaluate(() => (window as any).transportOwned.calls)).filter(([name]: [string]) => name !== 'read')).toEqual([]);
});

test('a replay paired with a live feed skips both by one amount; Start over moves only the replay and drops the applied offset', async ({ page }) => {
  await openViewer(page);
  // A saved offset is waiting; the pair never resumed, so it restores as usual.
  const key = await page.evaluate(() => (window as any).transportOwned.offsetKey('replay-a', 'live-b'));
  await page.evaluate(key => (window as any).transportOwned.offsets.set(key, { offsetMs: 1000, enabled: true }), key);
  await watch(page, 'replay-a', 'live-b');
  // Saved by the pair's canonical orientation; shown for this assignment.
  await expect.poll(async () => Math.abs((await observe(page)).pairOffset?.appliedOffsetMs ?? 0), { timeout: 10000 }).toBe(1000);
  const applied = (await observe(page)).pairOffset.appliedOffsetMs;
  await settled(page); await shownControls(page);
  // The primary replay's position row, and Live for the live feed.
  await expect(page.locator('#position-title')).toHaveText('A · Replay A');
  await expect(page.locator('#position-time')).toHaveText(/^0:0\d \/ 1:00$/);
  await expect(page.locator('#live')).toBeVisible();
  const before = await observe(page);
  await page.getByRole('button', { name: 'Forward 10 seconds', exact: true }).click(); await settled(page);
  const after = await observe(page);
  expect(after.feeds.A.positionMs - before.feeds.A.positionMs).toBeGreaterThan(9000);
  expect(after.feeds.B.positionMs - before.feeds.B.positionMs).toBeGreaterThan(9000);
  expect(after.adjustmentValid).toBe(true);
  expect(after.pairOffset.appliedOffsetMs).toBe(applied);
  const live = after.feeds.B.positionMs;
  await more(page, 'Start over');
  await expect(notice(page)).toHaveText('Started over · 0:00 / 1:00');
  await settled(page);
  const restarted = await observe(page);
  expect(restarted.feeds.A.positionMs).toBeLessThan(2000);
  // The live feed is held briefly and plays on, not moved back.
  expect(restarted.feeds.B.positionMs).toBeGreaterThanOrEqual(live);
  expect(restarted.desiredPlaying).toBe(true);
  expect(restarted.adjustmentValid).toBe(false);
  expect(restarted.pairOffset.appliedOffsetMs).toBeNull();
  expect(restarted.pairOffset.message).toBe('Offset baseline is unavailable; saved preference retained.');
  // The saved offset is not changed.
  expect(await page.evaluate(key => (window as any).transportOwned.offsets.get(key), key)).toEqual({ offsetMs: 1000, enabled: true });
  // Each live feed's own Back to live names it; the replay has none.
  await shownControls(page);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Back to live B · Live B', exact: true })).toBeEnabled();
  await expect(page.getByRole('menuitem', { name: /^Back to live A/ })).toHaveCount(0);
});

test('a replay resumes its remembered position with a notice; Start over forgets it', async ({ page }) => {
  await openViewer(page); await watch(page, 'replay-a'); await shownControls(page);
  await page.getByRole('button', { name: 'Forward 10 seconds', exact: true }).click(); await settled(page);
  await page.getByRole('button', { name: 'Forward 10 seconds', exact: true }).click(); await settled(page);
  // Pause writes the position at once.
  await page.locator('#transport').click();
  const key = positionKey('replay-a');
  await expect.poll(() => page.evaluate(key => (window as any).transportOwned.positions.get(key), key)).toBeGreaterThan(19000);
  const saved = await page.evaluate(key => (window as any).transportOwned.positions.get(key), key);
  await stop(page);
  await watch(page, 'replay-a');
  const text = `Resumed at ${core.playbackClock(saved, saved).minutes}:${String(core.playbackClock(saved, saved).seconds).padStart(2, '0')}. Start over is in ⋯ More.`;
  await expect(notice(page)).toHaveText(text);
  expect((await observe(page)).feeds.A.positionMs).toBeGreaterThanOrEqual(saved - 100);
  await more(page, 'Start over');
  await expect(notice(page)).toHaveText('Started over · 0:00 / 1:00');
  await settled(page);
  expect((await observe(page)).feeds.A.positionMs).toBeLessThan(3000);
  const calls = await page.evaluate(() => (window as any).transportOwned.calls);
  expect(calls).toContainEqual(['forget', [key]]);
  // The next one is written anew as playback continues, about every 10 s.
  await stop(page);
  await expect.poll(() => page.evaluate(key => (window as any).transportOwned.positions.get(key), key)).toBeLessThan(15000);
});

test('a pair resumes each replay\'s own position and starts its applied offset at their difference', async ({ page }) => {
  await openViewer(page);
  await page.evaluate(([a, b]) => { const owned = (window as any).transportOwned; owned.positions.set(a, 30000); owned.positions.set(b, 20000); },
    [positionKey('replay-a'), positionKey('replay-b')]);
  const key = await page.evaluate(() => (window as any).transportOwned.offsetKey('replay-a', 'replay-b'));
  await page.evaluate(key => (window as any).transportOwned.offsets.set(key, { offsetMs: 10500, enabled: true }), key);
  await watch(page, 'replay-a', 'replay-b');
  await expect(notice(page)).toContainText('Resumed A at 0:30, B at 0:20. Start over is in ⋯ More.');
  // Only the remaining half second of the saved offset is restored.
  await expect.poll(async () => (await observe(page)).pairOffset?.appliedOffsetMs, { timeout: 10000 }).toBe(10500);
  const state = await observe(page);
  expect(state.feeds.A.positionMs - state.feeds.B.positionMs).toBeGreaterThan(10000);
  expect(state.feeds.A.positionMs - state.feeds.B.positionMs).toBeLessThan(11200);
});

test('a replay beside a live feed keeps its resumed position; the saved offset waits for Apply offset', async ({ page }) => {
  await openViewer(page);
  await page.evaluate(a => (window as any).transportOwned.positions.set(a, 30000), positionKey('replay-a'));
  const key = await page.evaluate(() => (window as any).transportOwned.offsetKey('replay-a', 'live-b'));
  await page.evaluate(key => (window as any).transportOwned.offsets.set(key, { offsetMs: 1000, enabled: true }), key);
  await watch(page, 'replay-a', 'live-b');
  await expect(notice(page)).toContainText('Resumed A at 0:30. Start over is in ⋯ More.');
  await expect.poll(async () => (await observe(page)).pairOffset?.appliedOffsetMs, { timeout: 10000 }).toBe(30000);
  await page.waitForTimeout(1000);
  const state = await observe(page);
  expect(state.pairOffset.appliedOffsetMs).toBe(30000);
  expect(state.feeds.A.positionMs).toBeGreaterThan(29000);
  await shownControls(page); await page.locator('#timing').click();
  await expect(page.locator('#pair-offset')).toHaveText('Apply offset');
  // Live feeds are never remembered; the replay is.
  await page.locator('#transport').click();
  await expect.poll(() => page.evaluate(() => (window as any).transportOwned.calls.filter(([name]: [string]) => name === 'record').flatMap(([, values]: [string, { item: string }[]]) => values.map(value => value.item))))
    .toEqual([positionKey('replay-a')]);
});

test('unreadable positions never block playback', async ({ page }) => {
  await openViewer(page);
  await page.evaluate(() => { (window as any).transportOwned.flags.failRead = true; });
  await watch(page, 'replay-a');
  expect((await observe(page)).feeds.A.positionMs).toBeLessThan(5000);
});
