import { expect, test, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import type { TimingCore } from '../src/player';
import { localTextFormats, renderText } from '../src/core-text';
import { START_OVER_MS, mediaKey, moved, remoteKey } from '../src/viewer-transport';

// Live navigation (#660), replay-and-live views and remembered replay
// positions (#655 part 2) in the app viewer (#956), with owned fixture
// media: one source shown as a live window over the fixture, and in-memory
// stores standing in for the desktop bridges.

// The core's Node module: the same wasm the viewer loads in the browser.
const core: TimingCore = createRequire(import.meta.url)('../../../build/core/node/tachiai_core_web.js');

test('the marked estimate\'s seconds use the locale\'s decimal separator, as Android\'s "%.1f" does', () => {
  const eventMarkText = (offsetMs: number, locale: string) =>
    renderText(core.eventMarkNoticeText({ kind: 'estimate', offsetMs, alignment: null }), localTextFormats({ locale }));
  expect(eventMarkText(1250, 'de-DE')).toBe('Marked estimate: A is about 1,3 s ahead of B. Advance B to close the gap. Press a Marked button to clear both marks.');
  expect(eventMarkText(-1250, 'en-US')).toBe('Marked estimate: B is about 1.3 s ahead of A. Advance A to close the gap. Press a Marked button to clear both marks.');
  // Half up on whole milliseconds, and no digit grouping.
  expect(eventMarkText(1_234_549, 'de-DE')).toContain('about 1234,5 s ahead');
  expect(eventMarkText(1_234_550, 'en-US')).toContain('about 1234.6 s ahead');
  expect(eventMarkText(0, 'fr-FR')).toContain('About 0,0 s apart.');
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
    import { PairFixture } from '/harness/src/pair.ts';
    // The open viewer's pair, for commands the controls would send.
    const pairWatch = PairFixture.prototype.watch;
    PairFixture.prototype.watch = function (...args) { window.transportOwned.pair = this; return pairWatch.apply(this, args); };
    // flags.stall: a feed that seeks keeps reporting that it is seeking after
    // the seek finishes, so the moved feed still settles, until the flag clears.
    // flags.hold: a seek does not finish until the flag clears, so the move
    // holds the feeds. seeks: each seek's start and finish, by its delta.
    class StallingPlayer extends BrowserPlayer {
      stalled = false;
      async seekRelative(...args) {
        seeks.push(['start', Number(args[0])]);
        this.stalled = flags.stall;
        const result = await super.seekRelative(...args);
        while (flags.hold) await new Promise(resolve => setTimeout(resolve, 20));
        seeks.push(['end', Number(args[0])]);
        this.stalled = flags.stall; return result;
      }
      observe() { const value = super.observe(); return this.stalled && flags.stall ? { ...value, seeking: true } : value; }
      // flags.holdDispose: a player's cleanup does not finish until it clears.
      async dispose() { while (flags.holdDispose) await new Promise(resolve => setTimeout(resolve, 20)); return super.dispose(); }
    }
    // Its live default is its live point, which Back to live seeks to.
    // flags.outside: it reports a position past its window's end.
    class LivePlayer extends StallingPlayer {
      started = performance.now();
      observe() {
        const value = super.observe();
        if (value.state !== 'ready' || value.durationMs === undefined) return value;
        const durationMs = Math.min(value.durationMs - 1000, Math.round(20000 + performance.now() - this.started));
        return { ...value, live: true, windowStartMs: 0, durationMs, defaultPositionMs: durationMs,
          ...(flags.outside ? { positionMs: durationMs + 5000 } : {}) };
      }
      seekLiveDefault() {
        const value = this.observe();
        if (value.state !== 'ready' || value.positionMs === undefined) return Promise.resolve('unavailable');
        void this.seekRelative(BigInt(value.defaultPositionMs - value.positionMs), true).catch(() => {});
        return Promise.resolve('completed');
      }
    }
    // broken-a: a replay whose manifest a test may refuse.
    const sources = [['replay-a', 'a'], ['replay-b', 'b'], ['live-b', 'b'], ['broken-a', 'a']].map(([id, media]) =>
      ({ id, label: (id.startsWith('live') ? 'Live' : 'Replay') + ' ' + id.slice(-1).toUpperCase(), kind: 'fixture',
        manifest: '/harness/media/' + media + '/manifest.mpd' + (id.startsWith('broken') ? '?broken' : '') }));
    const positions = new Map(), calls = [], seeks = [], opened = [], flags = { failRead: false, stall: false, hold: false, holdDispose: false, outside: false };
    const store = {
      async read(items) { calls.push(['read', items]); if (flags.failRead) throw Error('Synthetic'); return new Map(items.filter(item => positions.has(item)).map(item => [item, positions.get(item)])); },
      async record(values) { calls.push(['record', values]); for (const { item, positionMs } of values) { positions.delete(item); positions.set(item, positionMs); } },
      async forget(items) { calls.push(['forget', items]); for (const item of items) positions.delete(item); },
    };
    const offsets = new Map();
    const feed = id => ({ instanceId: '00000000-0000-4000-8000-00000000000a', providerId: 'twitch', resourceKind: 'video', identity: id, intent: 'VIDEO' });
    let stopped = Promise.resolve();
    const viewer = createAppViewer({ sources,
      qualityStore: { read: async () => ({}), save: async () => ({}), subscribe: () => () => {} },
      // Counts the viewer's ends of its automatic retry bursts (#1315).
      lifecycle: { canWatch: () => true, retire: async () => {}, burstsCancelled: () => { window.transportOwned.cancels++; } },
      factory: (source, core, changed) => { opened.push(source.id);
        return source.id.startsWith('live') ? new LivePlayer(source, core, changed) : new StallingPlayer(source, core, changed); },
      pairOffsets: { store: { read: async key => offsets.get(key) ?? null, save: async (key, value) => { offsets.set(key, value); } },
        identity: selected => PairOffsetIdentity.forPair(feed(selected.A), feed(selected.B)) },
      replayPositions: { store, item: id => ({ playback: id.startsWith('live') ? 'live' : 'replay',
        resource: { providerId: 'twitch', kind: 'video', identity: id, intent: 'VIDEO' } }) },
      onEnter() { document.querySelector('.app-header').hidden = true; },
      onExit() { document.querySelector('.app-header').hidden = false; document.getElementById('picker').hidden = false; },
    });
    window.transportOwned = { viewer, positions, calls, seeks, opened, flags, offsets, cancels: 0, observe: mountedViewerObservation,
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

const stall = (page: Page, value: boolean, flag = 'stall') =>
  page.evaluate(([value, flag]) => { (window as any).transportOwned.flags[flag as string] = value; }, [value, flag] as const);
// The moved feed reports that it still seeks: this viewer's own move settles.
const stalled = (page: Page) => expect.poll(async () => {
  const state = await observe(page);
  return state.skipping && !state.holding && !state.busy;
}, { timeout: 10000 }).toBe(true);

test.afterEach(async ({ page }) => { if (!page.isClosed()) await stop(page).catch(() => {}); });

// Android's prepareViewerSlot (#1557): a live feed prepares once its position
// is inside its window, and fails past the core's live catch-up limit.
test('a live feed outside its window when it opens waits, then fails as LIVE_POSITION_FAILED without playing', async ({ page }) => {
  await openViewer(page); await stall(page, true, 'outside');
  await page.evaluate(() => (window as any).transportOwned.start('live-b'));
  await expect.poll(async () => (await observe(page))?.feeds.A?.state, { timeout: 15000 }).toBe('ready');
  const waiting = await observe(page);
  expect(waiting.feedFailures.A).toBeUndefined(); expect(waiting.feeds.A.paused).toBe(true);
  await expect.poll(async () => (await observe(page)).feedFailures.A?.reason, { timeout: 15000 }).toBe('livePositionFailed');
  expect((await observe(page)).feeds.A.paused).toBe(true);
});

test('a live feed whose position comes inside its window in time plays', async ({ page }) => {
  await openViewer(page); await stall(page, true, 'outside');
  await page.evaluate(() => (window as any).transportOwned.start('live-b'));
  await expect.poll(async () => (await observe(page))?.feeds.A?.state, { timeout: 15000 }).toBe('ready');
  await page.waitForTimeout(600);
  expect((await observe(page)).feeds.A.paused).toBe(true);
  await stall(page, false, 'outside');
  await expect.poll(async () => (await observe(page)).feeds.A.paused, { timeout: 5000 }).toBe(false);
  expect((await observe(page)).feedFailures.A).toBeUndefined();
});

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
  expect(restarted.pairOffset.message).toEqual({ kind: 'session', message: { kind: 'baselineUnavailable' } });
  // The saved offset is not changed.
  expect(await page.evaluate(key => (window as any).transportOwned.offsets.get(key), key)).toEqual({ offsetMs: 1000, enabled: true });
  // Each live feed's own Back to live names it; the replay has none.
  await shownControls(page);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Back to live B · Live B', exact: true })).toBeEnabled();
  await expect(page.getByRole('menuitem', { name: /^Back to live A/ })).toHaveCount(0);
});

// Android's cancelRetryPlaybackIntent (#1315): Play, Pause, a marked
// alignment, a Timing adjustment, the Offset toggle, Back to live, and Live
// or Start over once they dropped the pair's offset end every feed's
// automatic retry burst, as the core's feed_retry_burst_cancelled says. A
// skip keeps the pair's relationship and does not.
test('Play, Pause, Mark, Timing, the Offset toggle, Back to live and an offset-dropping Start over end the automatic retry bursts; a skip does not (#1315)', async ({ page }) => {
  await openViewer(page); await watch(page, 'replay-a', 'live-b'); await settled(page);
  const cancels = () => page.evaluate(() => (window as any).transportOwned.cancels as number);
  let expected = 0;
  expect(await cancels()).toBe(expected);
  await page.evaluate(() => (window as any).transportOwned.pair.skip(10000).plan);
  await settled(page);
  expect(await cancels()).toBe(expected);
  expect(await page.evaluate(() => (window as any).transportOwned.pair.pause())).toBe(true);
  expect(await cancels()).toBe(++expected);
  expect(await page.evaluate(() => (window as any).transportOwned.pair.play())).toBe('completed');
  expect(await cancels()).toBe(++expected);
  // The first mark aligns nothing; the second, 700 ms later, aligns the pair.
  expect(await page.evaluate(() => (window as any).transportOwned.pair.mark('A'))).toBe('completed');
  expect(await cancels()).toBe(expected);
  await page.waitForTimeout(700);
  expect(await page.evaluate(() => (window as any).transportOwned.pair.mark('B'))).toBe('completed');
  expect(await cancels()).toBe(++expected);
  expect(await page.evaluate(() => (window as any).transportOwned.pair.advance('A', 1000))).toBe('completed');
  expect(await cancels()).toBe(++expected);
  expect(await page.evaluate(() => (window as any).transportOwned.pair.setOffsetEnabled(false))).toBe('completed');
  expect(await cancels()).toBe(++expected);
  await settled(page);
  // Start over moves only the replay and drops the offset.
  const startOver = await page.evaluate(() => (window as any).transportOwned.pair.startOver().plan);
  expect(moved(startOver) && !startOver.keepsOffset).toBe(true);
  expect(await cancels()).toBe(++expected);
  await settled(page);
  // Live ends them only as the core says for its plan.
  const live = await page.evaluate(() => (window as any).transportOwned.pair.goLive().plan);
  if (core.feedRetryBurstCancelled({ kind: 'live', moved: moved(live), keepsOffset: live.keepsOffset })) expected++;
  expect(await cancels()).toBe(expected);
  await settled(page);
  await page.evaluate(() => (window as any).transportOwned.pair.backToLive('B'));
  expect(await cancels()).toBe(++expected);
  await settled(page);
});

// #1315: an automatic attempt still waiting for its old player's cleanup
// ends when Pause ends the bursts, as Android invalidates a requested
// automatic retry: no player opens, and the feed stays as it failed, with its
// failure, its pane and Retry.
test('Pause ends an automatic attempt still waiting for the old player\'s cleanup; the feed stays as it failed (#1315)', async ({ page }) => {
  await openViewer(page);
  const broken = (url: URL) => url.pathname.endsWith('/media/a/manifest.mpd') && url.search === '?broken';
  await page.route(broken, route => route.abort());
  await page.evaluate(() => (window as any).transportOwned.start('broken-a', 'replay-b'));
  await expect.poll(async () => { const state = await observe(page); return state?.feeds.A?.state === 'failed' && state.feeds.B?.state === 'ready'; },
    { timeout: 15000 }).toBe(true);
  await expect(page.locator('#retry-A')).toHaveText('Retry');
  const message = await page.locator('#message-A span').textContent();
  const before = await observe(page);
  const opened = () => page.evaluate(() => (window as any).transportOwned.opened.length as number);
  const count = await opened();
  // A reopen would now succeed; the old player's cleanup is held.
  await page.unroute(broken);
  await stall(page, true, 'holdDispose');
  await page.evaluate(() => (window as any).transportOwned.viewer.retry('A', 'automatic'));
  await expect.poll(async () => (await observe(page)).retrying.A).toBe(true);
  expect(await page.evaluate(() => (window as any).transportOwned.pair.pause())).toBe(true);
  await expect.poll(async () => (await observe(page)).retrying.A).toBe(false);
  await stall(page, false, 'holdDispose');
  await page.waitForTimeout(1000);
  expect(await opened()).toBe(count);
  const after = await observe(page);
  expect(after.feeds.A).toBeUndefined();
  expect(after.feedFailures.A).toEqual(before.feedFailures.A);
  expect(after.failures.A).toEqual(before.failures.A);
  expect(after.retryAvailable.A).toBe(true);
  await expect(page.locator('#message-A span')).toHaveText(message!);
  await expect(page.locator('#retry-A')).toHaveText('Retry'); await expect(page.locator('#retry-A')).toBeEnabled();
  // The user's Retry then opens a new player.
  await page.locator('#retry-A').dispatchEvent('click');
  await expect.poll(async () => (await observe(page)).feeds.A?.state, { timeout: 15000 }).toBe('ready');
  expect(await opened()).toBe(count + 1);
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

// The shared transport controller (core viewer_transport_next), converged
// to Android's NativePairViewer (#991 audit item 13).
test('skips pressed after a queued Live stay queued and run after it', async ({ page }) => {
  await openViewer(page); await watch(page, 'live-b'); await shownControls(page);
  // A single feed's skip holds nothing (Android's seekSingle, #1299): it
  // settles while the moved feed still seeks.
  await stall(page, true);
  await page.getByRole('button', { name: 'Forward 10 seconds', exact: true }).click(); await stalled(page);
  await page.locator('#live').click();
  await page.getByRole('button', { name: 'Back 10 seconds', exact: true }).click();
  await stall(page, false);
  // Live ran once the skip had settled, then the skip pressed after it, once
  // Live's feed had stopped seeking (its settlement may report later). Where
  // the feed lands is the player's, not the controller's (#1235): a slow seek
  // falls further behind the moving live point, and Shaka's gap jumping can
  // carry a seek made just after another.
  const seeks = () => page.evaluate(() => (window as any).transportOwned.seeks as [string, number][]);
  await expect.poll(async () => (await seeks()).length, { timeout: 10000 }).toBe(6);
  const live = (await seeks())[2][1];
  expect(live).toBeGreaterThan(0);
  expect((await seeks()).slice(0, 3)).toEqual([['start', 10000], ['end', 10000], ['start', live]]);
  expect((await seeks()).filter(([kind]) => kind === 'start').map(([, delta]) => delta)).toEqual([10000, live, -10000]);
  await settled(page);
});

test('Play/Pause drops presses queued while a skip settles', async ({ page }) => {
  await openViewer(page); await watch(page, 'replay-a'); await shownControls(page);
  await page.locator('#transport').click();
  const before = (await observe(page)).feeds.A.positionMs;
  await stall(page, true);
  const forward = page.getByRole('button', { name: 'Forward 10 seconds', exact: true });
  await forward.click(); await stalled(page);
  await forward.click(); await forward.click();
  await page.locator('#transport').click();
  await stall(page, false); await settled(page);
  await page.locator('#transport').click(); await settled(page);
  const moved = (await observe(page)).feeds.A.positionMs - before;
  expect(moved).toBeGreaterThan(9000); expect(moved).toBeLessThan(19000);
});

test('Start over waits only while the pair is held, not while a moved feed settles', async ({ page }) => {
  await openViewer(page); await watch(page, 'replay-a'); await shownControls(page);
  await page.locator('#transport').click();
  await stall(page, true);
  await page.getByRole('button', { name: 'Forward 10 seconds', exact: true }).click(); await stalled(page);
  await shownControls(page);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await expect(page.getByRole('menuitem', { name: 'Start over', exact: true })).toBeEnabled();
  await stall(page, false);
  await page.getByRole('menuitem', { name: 'Start over', exact: true }).click();
  await expect(notice(page)).toHaveText('Started over · 0:00 / 1:00');
});
