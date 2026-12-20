import { expect, test, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import type { Observation, TimingCore } from '../src/player';
import type { ViewerStatus } from '../../../build/core/web/tachiai_core_web.js';
import { ViewerStatusNotices, adjustmentText, markStatus, playStatus, pauseStatus, qualityDetails, statusText, timingStatus } from '../src/viewer-status';
import { renderText } from '../src/core-text';

const core: TimingCore = createRequire(import.meta.url)('../../../build/core/node/tachiai_core_web.js');

// The shared viewer's controls, notices, Stop confirmation and Status panel,
// ported from Android's NativePairViewer and PrototypeActivity (#972).

async function open(page: Page, b: string | null = 'b-hls', size = { width: 900, height: 520 }) {
  await page.setViewportSize(size); await page.goto('pair.html');
  await expect(page.locator('#pair-result')).toHaveText('Timing core ready');
  await page.locator('#source-A-a-dash').check();
  if (b) await page.locator(`#source-B-${b}`).check();
  await page.getByRole('button', { name: 'Watch', exact: true }).click();
}
async function playing(page: Page, sides: readonly ('A' | 'B')[] = ['A', 'B']) {
  await expect.poll(() => page.evaluate(sides => {
    const state = window.pair.observe();
    return sides.every(side => { const feed = state.feeds[side]; return feed?.state === 'ready' && !feed.paused && (feed.positionMs ?? 0) > 200; });
  }, sides)).toBe(true);
}
async function shownControls(page: Page) {
  if (!await page.locator('#dock').isVisible()) await page.locator('#stage').click({ position: { x: 300, y: 300 } });
  await expect(page.locator('#dock')).toBeVisible();
}
async function remember(page: Page) {
  await page.evaluate(() => { (window as any).owned = { A: window.pair.slots.A.current, B: window.pair.slots.B.current }; });
}
const retained = (page: Page) => page.evaluate(() => {
  const owned = (window as any).owned;
  return owned.A === window.pair.slots.A.current && owned.B === window.pair.slots.B.current && window.pair.observe().mode === 'viewer';
});
const dialog = (page: Page) => page.getByRole('dialog', { name: 'Stop playback?' });

test('the top bar holds ‹ Stop, Audio, Timing and ⋯ over the video, the skips and Play/Pause the bottom band, with no Hide, Sources or pane chips', async ({ page }) => {
  await open(page); await playing(page); await shownControls(page);
  const top = page.locator('#top-bar'), bottom = page.locator('#bottom-bar');
  expect(await top.getByRole('button').evaluateAll(buttons => buttons.map(b => [b.textContent!.trim(), b.getAttribute('aria-label') ?? ''])))
    .toEqual([['‹ Stop', 'Stop playback'], ['Audio', ''], ['Timing', ''], ['⋯', 'More']]);
  // A replay's transport (#655): ⏪ 1 min, ⏪ 10 s, Play/Pause, 10 s ⏩, 1 min ⏩.
  expect(await bottom.getByRole('button').allTextContents()).toEqual(['⏪ 1 min', '⏪ 10 s', 'Pause', '10 s ⏩', '1 min ⏩']);
  for (const name of ['Hide', 'Sources']) await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
  await expect(page.locator('#stage .chip')).toHaveCount(0);
  // Black at 60% behind both bars, which float over the full-size video.
  for (const bar of [top, bottom]) expect(await bar.evaluate(e => getComputedStyle(e).backgroundColor)).toBe('rgba(0, 0, 0, 0.6)');
  const box = (id: string) => page.locator(id).boundingBox();
  const [viewer, stage, topBox, bottomBox] = await Promise.all(['#viewer', '#stage', '#top-bar', '#bottom-bar'].map(box));
  expect(stage!.height).toBe(viewer!.height); expect(topBox!.y).toBe(viewer!.y);
  expect(bottomBox!.y + bottomBox!.height).toBeCloseTo(viewer!.y + viewer!.height, 0);
  // The floating feed keeps clear of the visible bars; hidden bars free the range.
  const b = (await box('#pane-B'))!;
  expect(b.y).toBeGreaterThanOrEqual(topBox!.y + topBox!.height - 1);
  await page.locator('#stage').click({ position: { x: 300, y: 300 } }); await expect(page.locator('#dock')).toBeHidden();
  expect((await box('#pane-B'))!.y).toBe(viewer!.y);
});

test('Play/Pause stays disabled until a feed is ready', async ({ page }) => {
  await page.goto('pair.html'); await expect(page.locator('#pair-result')).toHaveText('Timing core ready');
  await page.evaluate(() => {
    const pair = window.pair as any, slot = pair.slots.A, open = slot.open.bind(slot);
    (window as any).releaseOpen = undefined;
    slot.open = (source: unknown) => new Promise(resolve => { (window as any).releaseOpen = () => resolve(open(source)); });
  });
  await page.locator('#source-A-a-dash').check();
  await page.getByRole('button', { name: 'Watch', exact: true }).click();
  await expect(page.locator('#transport')).toBeDisabled();
  await page.evaluate(() => (window as any).releaseOpen());
  await expect(page.locator('#transport')).toBeEnabled({ timeout: 15000 });
});

test('‹ Stop, ⋯ Stop both, Escape and browser Back ask "Stop playback?" with Keep watching focused', async ({ page, baseURL }) => {
  await page.goto(new URL('./?viewer-prior=one', baseURL).href);
  await open(page); await playing(page); await remember(page); await shownControls(page);
  // ‹ Stop: Keep watching is focused and keeps both players and the controls.
  await page.getByRole('button', { name: 'Stop playback', exact: true }).click();
  await expect(dialog(page)).toBeVisible();
  await expect(dialog(page)).toContainText('Playback stops and you return to streams.');
  expect(await dialog(page).getByRole('button').allTextContents()).toEqual(['Keep watching', 'Stop']);
  await expect(page.getByRole('button', { name: 'Keep watching' })).toBeFocused();
  await page.getByRole('button', { name: 'Keep watching' }).click();
  await expect(dialog(page)).toBeHidden(); expect(await retained(page)).toBe(true); await playing(page);
  // ⋯ Stop both closes the menu and asks; Escape on the question keeps watching.
  await shownControls(page);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Stop both', exact: true }).click();
  await expect(page.locator('#more-menu')).toBeHidden(); await expect(dialog(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toBeHidden(); expect(await retained(page)).toBe(true);
  // Escape with the controls hidden asks rather than stopping; browser Back on
  // the question keeps watching, as Back on Android's dialog.
  await shownControls(page); await page.keyboard.press('Escape'); await expect(page.locator('#dock')).toBeHidden();
  await page.keyboard.press('Escape'); await expect(dialog(page)).toBeVisible(); expect(await retained(page)).toBe(true);
  await page.goBack(); await expect(dialog(page)).toBeHidden(); expect(await retained(page)).toBe(true);
  await expect(page.locator('#dock')).toBeHidden(); await playing(page);
  // Browser Back from the hidden layer asks too; Stop then returns to streams.
  await page.goBack(); await expect(dialog(page)).toBeVisible(); expect(await retained(page)).toBe(true);
  await dialog(page).getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(page.locator('#picker')).toBeVisible(); await expect(page.locator('video')).toHaveCount(0);
  await page.goBack(); await expect(page).toHaveURL(/viewer-prior=one$/);
});

test('a single feed\'s ⋯ says Stop playback; the pair\'s order is Start over, Status, Quality, layout, Swap, Stop both', async ({ page }) => {
  await open(page); await playing(page); await shownControls(page);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  expect(await page.locator('#more-menu').getByRole('menuitem').allTextContents())
    .toEqual(['Start over', 'Playback status', 'Quality', 'Portrait / stacked layout', 'Swap primary feed', 'Stop both']);
  await page.goto('about:blank');
  await open(page, null); await playing(page, ['A']); await shownControls(page);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  expect(await page.locator('#more-menu').getByRole('menuitem').allTextContents())
    .toEqual(['Start over', 'Playback status', 'Quality', 'Portrait layout', 'Stop playback']);
  await page.getByRole('menuitem', { name: 'Stop playback', exact: true }).click();
  await expect(dialog(page)).toBeVisible();
});

// The viewer opens in the landscape / PiP layout whatever the window's shape
// (user decision, 2026-12-03); ⋯ still switches it.
for (const size of [{ width: 900, height: 520 }, { width: 400, height: 800 }]) {
  test(`a ${size.width}×${size.height} viewer opens in PiP, and the layout choice in ⋯ stacks or floats the pair without replacing either player`, async ({ page }) => {
    await open(page, 'b-hls', size); await playing(page); await remember(page); await shownControls(page);
    const boxes = () => page.evaluate(() => ['A', 'B'].map(side => document.getElementById(`pane-${side}`)!.getBoundingClientRect().toJSON()));
    let [a, b] = await boxes(); expect(b.width).toBeLessThan(a.width / 2);
    expect(b.x).toBeGreaterThanOrEqual(a.x); expect(b.y).toBeGreaterThanOrEqual(a.y);
    expect(b.x + b.width).toBeLessThanOrEqual(a.x + a.width + 1); expect(b.y + b.height).toBeLessThanOrEqual(a.y + a.height + 1);
    await page.getByRole('button', { name: 'More', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Portrait / stacked layout', exact: true }).click();
    await expect(page.locator('#more-menu')).toBeHidden();
    [a, b] = await boxes(); expect(b.y).toBeGreaterThanOrEqual(a.y + a.height - 1); expect(b.width).toBe(a.width);
    await page.getByRole('button', { name: 'More', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Landscape / PiP layout', exact: true }).click();
    [a, b] = await boxes(); expect(b.width).toBeLessThan(a.width / 2);
    expect(await retained(page)).toBe(true); await playing(page);
  });
}

test('status changes, timing results and refusals show as brief notices that fade, but not over Status', async ({ page }) => {
  await open(page); await playing(page); await shownControls(page);
  const notice = page.locator('#viewer-notice');
  await expect(notice).toHaveAttribute('aria-live', 'polite');
  // The opening state is not announced.
  await expect(notice).toHaveText('');
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(notice).toHaveText('Paused.'); await expect(notice).toHaveAttribute('data-state', 'shown');
  await expect(notice).toHaveText('', { timeout: 4500 });
  await page.getByRole('button', { name: 'Timing', exact: true }).click();
  await page.getByRole('button', { name: 'Advance A · Fixture A · DASH by 0.5 s relative to B · Fixture B · HLS', exact: true }).click();
  await expect(notice).toHaveText('Selected held target observed within 100 ms; no frame/audio precision claim.', { timeout: 10000 });
  // A refusal: no full step in either direction. The core plans the step
  // from both feeds' samples, so A reports itself near its start and B near
  // its end.
  await page.evaluate(() => {
    const pair = window.pair as any, sample = pair.sample.bind(pair);
    pair.sample = (side: 'A' | 'B') => {
      const value = sample(side);
      return value && (side === 'A' ? { ...value, positionMs: 1_000 } : { ...value, durationMs: (value.positionMs ?? 0) + 1_000 });
    };
  });
  await page.getByRole('button', { name: 'Advance B · Fixture B · HLS by 5 s relative to A · Fixture A · DASH', exact: true }).click();
  await expect(notice).toHaveText('Relative shift: NO_FULL_STEP; no full step selected.');
  await page.evaluate(() => { delete (window.pair as any).sample; });
  // A feed that becomes unavailable is named by its letter.
  await page.evaluate(() => (window.pair.slots.B.current as any).player.dispatchEvent({ type: 'error' }));
  await expect(notice).toContainText('B unavailable');
  // Status already shows it: no notice while it is open.
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Playback status', exact: true }).click();
  await expect(notice).toHaveText('', { timeout: 4500 });
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await page.waitForTimeout(500); await expect(notice).toHaveText('');
});

// #618, #974: a Timing step that would hold a live feed more than 6:00
// behind its live point is refused with the core's words, and no feed moves.
test('a Timing step past the 6:00 live delay limit is refused and moves no feed', async ({ page }) => {
  await open(page); await playing(page); await shownControls(page);
  const notice = page.locator('#viewer-notice');
  // A plays 5:59 behind its live point; B plays at its own, so only A could
  // make room for B to advance, by moving back.
  await page.evaluate(() => {
    const pair = window.pair as any, sample = pair.sample.bind(pair), moves: string[] = (window as any).moves = [];
    pair.sample = (side: 'A' | 'B') => {
      const value = sample(side);
      if (!value) return value;
      const live = { ...value, live: true, dynamic: true, seekable: true, windowStartMs: 1_000_000, liveOffsetMs: null };
      return side === 'A' ? { ...live, positionMs: 41_000, durationMs: 400_000, defaultPositionMs: 400_000 }
        : { ...live, positionMs: 60_000, durationMs: 60_000, defaultPositionMs: 60_000 };
    };
    for (const side of ['A', 'B'] as const) {
      const player = pair.slots[side].current;
      player.seekRelative = async () => { moves.push(side); return 'completed'; };
    }
  });
  await page.getByRole('button', { name: 'Timing', exact: true }).click();
  await page.getByRole('button', { name: 'Advance B · Fixture B · HLS by 5 s relative to A · Fixture A · DASH', exact: true }).click();
  await expect(notice).toHaveText('Delay is limited to 6:00');
  expect(await page.evaluate(() => (window as any).moves)).toEqual([]);
});

// #618, #973: a Timing step that needs more history than a live feed has
// recorded builds the rest, as Android's: that feed is held on its frame
// while the other plays on, its pane counts down, a further step adds to the
// build, and the feed resumes once it is built. Pause cancels a build.
test('a Timing step builds the delay a live feed has not recorded, and Pause cancels a build (#618)', async ({ page }) => {
  await open(page); await playing(page); await shownControls(page);
  const status = () => page.evaluate(() => document.getElementById('observations')!.textContent!.split('\n')[0]);
  // Both feeds report live windows whose clocks the test moves: A has
  // recorded 0.3 s, so holding it 1 s further behind B is built.
  await page.evaluate(() => {
    const clock = (window as any).clock = { A: 300, B: 3_000 }, moves: string[] = (window as any).moves = [];
    for (const side of ['A', 'B'] as const) {
      const player = window.pair.slots[side].current!, observe = player.observe.bind(player);
      player.observe = () => {
        const value = observe(), position = clock[side];
        return { ...value, live: true, seekable: true, windowStartMs: 1_000_000, positionMs: position, durationMs: position + 100,
          defaultPositionMs: position + 100 };
      };
      player.relativePlan = delta => ({ outcome: 'requested', targetMs: BigInt(clock[side]) + delta });
      player.seekRelative = async (delta, _full, dispatched) => {
        moves.push(`${side}${delta}`); clock[side] += Number(delta); dispatched?.(); return 'completed';
      };
    }
    window.pair.refresh();
  });
  const paused = () => page.evaluate(() => ({ A: window.pair.slots.A.current!.observe().paused, B: window.pair.slots.B.current!.observe().paused }));
  const advanceB = page.getByRole('button', { name: 'Advance B · Fixture B · HLS by 1 s relative to A · Fixture A · DASH', exact: true });
  const building = page.locator('#building-A');
  await page.getByRole('button', { name: 'Timing', exact: true }).click();
  await advanceB.click();
  await expect.poll(status).toBe('Building delay for A; B keeps playing.');
  expect(await paused()).toEqual({ A: true, B: false });
  await expect(building).toHaveText('Building delay… 0:01');
  await expect(building).toHaveAttribute('aria-label', /Fixture A · DASH/);
  await expect(page.locator('#building-B')).toBeHidden();
  // A further step adds to the build rather than waiting.
  await shownControls(page);
  await advanceB.click();
  await expect.poll(status).toBe('Building delay for A: 0:02 to go.');
  await expect(building).toHaveText('Building delay… 0:02');
  // B plays on 2 s: the delay is built and A resumes where it was held.
  await page.evaluate(() => { (window as any).clock.B += 2_000; });
  await expect.poll(status).toBe('Delay built; A resumed.');
  await expect(building).toBeHidden();
  expect(await page.evaluate(() => (window as any).moves)).toEqual(['A1']);
  await expect.poll(paused).toEqual({ A: false, B: false });
  expect(await page.evaluate(() => window.pair.observe().requestedAdjustmentMs)).toBe(-2000);

  // Pause cancels a build: A returns to where it was and both stay paused.
  await shownControls(page);
  await advanceB.click();
  await expect.poll(status).toBe('Building delay for A; B keeps playing.');
  await shownControls(page);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect.poll(status).toBe('Building delay canceled; paused.');
  await expect(building).toBeHidden();
  expect(await paused()).toEqual({ A: true, B: true });
  expect(await page.evaluate(() => ({ busy: window.pair.observe().busy, adjustment: window.pair.observe().requestedAdjustmentMs })))
    .toEqual({ busy: false, adjustment: -2000 });
});

// #1328: a Timing step that resumes the pair leaves the core's resume
// status, as Android's; a refused resume names why; and Play on a live feed
// that fell past its oldest recorded point resumes it there with Android's
// notice.
test('Timing\'s resume and an oldest-point Play leave Android\'s statuses and notices (#1328)', async ({ page }) => {
  await open(page); await playing(page); await shownControls(page);
  const status = () => page.evaluate(() => document.getElementById('observations')!.textContent!.split('\n')[0]);
  const notice = page.locator('#viewer-notice');
  const advance = page.getByRole('button', { name: 'Advance A · Fixture A · DASH by 0.5 s relative to B · Fixture B · HLS', exact: true });
  await page.getByRole('button', { name: 'Timing', exact: true }).click();
  await advance.click();
  await expect.poll(status).toBe('Timing playback requested; no synchronization lock.');
  await expect(notice).toHaveText('Timing playback requested; no synchronization lock.');
  await playing(page);
  // B refuses to play as the pair resumes.
  await page.evaluate(() => { (window.pair.slots.B.current as any).play = async () => 'unavailable'; });
  await shownControls(page);
  await advance.click();
  await expect.poll(status).toBe('Timing playback request was refused; both paused.');
  await page.evaluate(() => { delete (window.pair.slots.B.current as any).play; });
  await shownControls(page);
  await page.getByRole('button', { name: 'Timing', exact: true }).click();

  // A reports a live window it fell behind while paused: Play moves it to
  // the core's oldest point before it plays.
  const seeks = await page.evaluate(() => {
    const a = window.pair.slots.A.current!, observe = a.observe.bind(a), calls: number[] = [];
    let behindMs = 7_000;
    a.observe = () => {
      const value = observe();
      return { ...value, live: true, windowStartMs: 1_000_000, durationMs: 60_000, seekable: true, positionMs: -behindMs };
    };
    a.relativePlan = delta => ({ outcome: 'requested', targetMs: BigInt(-behindMs) + delta });
    a.seekRelative = async (delta, _full, dispatched) => { calls.push(Number(delta)); behindMs -= Number(delta); dispatched?.(); return 'completed'; };
    (window as any).oldestSeeks = calls;
    // A real player reports its changed window; the stub's change is
    // published the same way, so the bar shows A's live transport.
    window.pair.refresh();
    return calls;
  });
  expect(seeks).toEqual([]);
  await shownControls(page);
  await expect(page.getByRole('button', { name: 'Live', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect.poll(status).toMatch(/^A passed the oldest recorded point while paused, so playback resumed there(; the offset was not kept)?\.$/);
  // Behind by 7 s, A moves forward 12 s to 5 s inside its window.
  expect(await page.evaluate(() => (window as any).oldestSeeks)).toEqual([12_000]);
  expect(await page.evaluate(() => window.pair.lastPlayStatus)).toMatchObject({ kind: 'oldestResumed', notice: { subject: { kind: 'side', side: 'a' } } });
  // A refused seek refuses Play and pauses both, as Android's.
  await shownControls(page);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await page.evaluate(() => {
    const a = window.pair.slots.A.current!, observe = a.observe;
    a.observe = () => ({ ...observe(), positionMs: -7_000 });
    a.seekRelative = async () => 'failed';
    window.pair.refresh();
  });
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect.poll(status).toBe('Resuming from the oldest recorded point was refused; pause requested for both.');
  expect(await page.evaluate(() => window.pair.observe().desiredPlaying)).toBe(false);
});

// UX-027 (user decision 2026-12-05, "match android"): while only one of a
// pair's feeds is ready, the viewer runs Android's single-feed controller over
// it, with its words and without Timing or Mark, and the pair's once both are
// ready again.
test('a pair with one feed ready words and offers the single-feed transport, and the pair\'s once the other rejoins', async ({ page }) => {
  await open(page); await playing(page); await shownControls(page);
  const status = () => page.evaluate(() => document.getElementById('observations')!.textContent!.split('\n').slice(0, 2));
  const notice = page.locator('#viewer-notice');
  const steps = page.locator('#advance-A button[data-step], #advance-B button[data-step]');
  const marks = page.locator('#mark-A, #mark-B');
  const disabled = (buttons: typeof steps) => buttons.evaluateAll(list => list.map(button => (button as HTMLButtonElement).disabled));
  await expect.poll(status).toEqual(['Play requested; no synchronization lock.', 'Requested A relative to B: 0.0 s (not measured).']);
  // B fails: A plays on alone under the feed's words, as on Android.
  await page.evaluate(() => (window.pair.slots.B.current as any).player.dispatchEvent({ type: 'error' }));
  await expect(notice).toHaveText('B unavailable\nOne feed playing; the other feed is unavailable.');
  await expect.poll(status).toEqual(['One feed playing; the other feed is unavailable.', 'Relative timing requires two playable feeds.']);
  expect(await page.evaluate(() => window.pair.observe().transportMode)).toEqual({ kind: 'feed', single: false });
  await playing(page, ['A']);
  // Timing stays in the bar, but its steps and Mark need both feeds.
  await page.getByRole('button', { name: 'Timing', exact: true }).click();
  expect(await disabled(steps)).not.toContain(false);
  expect(await disabled(marks)).toEqual([true, true]);
  await expect(page.locator('#adjustment')).toHaveText('Relative timing requires two playable feeds.');
  await page.getByRole('button', { name: 'Timing', exact: true }).click();
  // A skip does not move A alone, which would lose the pair's offset.
  const before = await page.evaluate(() => window.pair.observe().feeds.A!.positionMs!);
  await shownControls(page);
  await page.getByRole('button', { name: 'Forward 10 seconds', exact: true }).click();
  await expect(notice).toHaveText('Skipping waits for B; neither feed moved.');
  expect(await page.evaluate(() => window.pair.observe().feeds.A!.positionMs!)).toBeLessThan(before + 5000);
  // Pause and Play word the one feed.
  await shownControls(page);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect.poll(status).toEqual(['Paused.', 'Relative timing requires two playable feeds.']);
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect.poll(status).toEqual(['One feed playing; the other feed is unavailable.', 'Relative timing requires two playable feeds.']);
  // B's Retry rejoins A, which played on: the pair's transport returns, with
  // the earlier adjustment unknown as after Android's rejoin.
  await page.getByRole('button', { name: 'B · Fixture B · HLS · Retry', exact: true }).click();
  await playing(page);
  await expect.poll(status).toEqual(['Retried feed playback requested; existing feed left playing.',
    'Earlier adjustment total is unknown. Fresh marks can still align the feeds.']);
  expect(await page.evaluate(() => window.pair.observe().transportMode)).toEqual({ kind: 'pair' });
  await shownControls(page);
  await page.getByRole('button', { name: 'Timing', exact: true }).click();
  await expect.poll(() => disabled(steps)).not.toContain(true);
  await shownControls(page);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await expect.poll(status).toEqual(['Play requested; no synchronization lock.',
    'Earlier adjustment total is unknown. Fresh marks can still align the feeds.']);
});

// A single-feed viewer words its feed from the start, as Android's
// single-feed controller does once its feed is ready.
test('a single-feed viewer\'s status words its feed once it is ready', async ({ page }) => {
  await open(page, null); await playing(page, ['A']); await shownControls(page);
  const status = () => page.evaluate(() => document.getElementById('observations')!.textContent!.split('\n')[0]);
  await expect.poll(status).toBe('Feed playing.');
  expect(await page.evaluate(() => window.pair.observe().transportMode)).toEqual({ kind: 'feed', single: true });
});

test('Status is plain text with the play status, adjustment and per-feed quality, and Copy copies it with its note', async ({ page }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await open(page); await playing(page); await shownControls(page);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Playback status', exact: true }).click();
  const text = (await page.locator('#observations').textContent())!;
  expect(text.split('\n').slice(0, 2)).toEqual(['Play requested; no synchronization lock.', 'Requested A relative to B: 0.0 s (not measured).']);
  // Android's bandwidth form: the playing feed has measured its downloads.
  expect(text).toMatch(/\nA quality:\nVideo: .+; audio: .+\nBandwidth estimate: \d+ kb\/s \(samples observed\)\.\nLast sample: \d+ bytes in \d+ ms\.\nAvailable tracks: /);
  expect(text).toContain('\nB quality:\n');
  // The fixture page has no routes, so there are no route lines.
  expect(text).not.toContain('route:');
  expect(text).not.toMatch(/[{}"]/);
  await expect(page.locator('#status-note')).toHaveText('Requested offsets are not measured synchronization. Live movement is limited to the available window.');
  await page.evaluate(() => document.addEventListener('click', event => {
    if ((event.target as Element).id === 'status-copy') document.body.dataset.shownAtCopy = document.getElementById('observations')!.textContent ?? '';
  }, { capture: true }));
  await page.getByRole('button', { name: 'Copy playback status' }).click();
  const shown = await page.evaluate(() => document.body.dataset.shownAtCopy);
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(`${shown}\nRequested offsets are not measured synchronization. Live movement is limited to the available window.`);
});

test('a focused control keeps the overlay; a key reveals it, Select on Play/Pause and others on the last control', async ({ page }) => {
  await open(page); await playing(page); await shownControls(page);
  // Keyboard focus on Audio keeps the overlay past the idle delay.
  await page.locator('#audio').focus(); await page.keyboard.press('Tab'); await page.keyboard.press('Shift+Tab');
  await expect(page.locator('#audio')).toBeFocused();
  await page.waitForTimeout(4500); await expect(page.locator('#dock')).toBeVisible();
  // Escape hides it without stopping; an arrow reveals it on the last control without acting.
  await page.keyboard.press('Escape'); await expect(page.locator('#dock')).toBeHidden();
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('#dock')).toBeVisible(); await expect(page.locator('#audio')).toBeFocused();
  await expect(page.locator('#audio-panel')).toBeHidden();
  await page.keyboard.press('Escape'); await expect(page.locator('#dock')).toBeHidden();
  await page.keyboard.press('Enter');
  await expect(page.locator('#dock')).toBeVisible(); await expect(page.locator('#transport')).toBeFocused();
  expect(await page.evaluate(() => window.pair.observe().desiredPlaying)).toBe(true);
  // A mouse-revealed overlay still hides after four idle seconds.
  await page.locator('#stage').click({ position: { x: 300, y: 300 } }); await expect(page.locator('#dock')).toBeHidden();
  await page.locator('#stage').click({ position: { x: 300, y: 300 } }); await expect(page.locator('#dock')).toBeVisible();
  await expect(page.locator('#dock')).toBeHidden({ timeout: 6500 });
});

test('screen-reader text names the feeds and the Audio panel reads out its values', async ({ page }) => {
  await open(page); await playing(page); await shownControls(page);
  await page.getByRole('button', { name: 'Audio', exact: true }).click();
  const a = 'A · Fixture A · DASH', b = 'B · Fixture B · HLS';
  await expect(page.locator('#overall-label')).toHaveText('Overall · 50%');
  await expect(page.locator('#mix-label')).toHaveText('Mix A ↔ B · 50% toward B (50% = equal)');
  await expect(page.getByRole('slider', { name: 'Overall mix volume' })).toBeVisible();
  await expect(page.getByRole('slider', { name: `Mix: ${a} to ${b}; centre is equal` })).toBeVisible();
  await page.getByRole('button', { name: `Mix one percent toward ${b}; hold to repeat` }).click();
  await expect(page.locator('#mix-label')).toHaveText('Mix A ↔ B · 51% toward B (50% = equal)');
  await page.getByRole('button', { name: `Mix one percent toward ${a}; hold to repeat` }).click();
  await page.getByRole('button', { name: `Mute ${a}`, exact: true }).click();
  await expect(page.getByRole('button', { name: `Unmute ${a}`, exact: true })).toHaveText('Unmute A');
  await page.locator('#overall').fill('72');
  await expect(page.locator('#overall-label')).toHaveText('Overall · 72%');
  // A pane message is prefixed with its feed.
  await page.evaluate(() => (window.pair.slots.B.current as any).player.dispatchEvent({ type: 'error' }));
  await expect(page.locator('#message-B span')).toHaveAttribute('aria-label', /^B · Fixture B · HLS: .+/);
  await expect(page.getByRole('button', { name: `${b} · Retry`, exact: true })).toBeVisible();
});

test('status text and notices follow Android\'s words and rules', () => {
  expect(adjustmentText(core, false, true, 0)).toBe('Relative timing requires two playable feeds.');
  expect(adjustmentText(core, true, true, 0)).toBe('Requested A relative to B: 0.0 s (not measured).');
  expect(adjustmentText(core, true, true, -250)).toBe('Requested A relative to B: -0.25 s (not measured).');
  expect(adjustmentText(core, true, true, 5000)).toBe('Requested A relative to B: 5.0 s (not measured).');
  expect(adjustmentText(core, true, false, 100)).toBe('Earlier adjustment total is unknown. Fresh marks can still align the feeds.');
  const text = (status: ViewerStatus | undefined) => status && statusText(core, status);
  const pairMode = core.viewerTransportMode(true, true, true), single = core.viewerTransportMode(false, true, false);
  expect([playStatus(core, 'completed', pairMode), playStatus(core, 'cancelled', pairMode), pauseStatus(core, true, pairMode),
    pauseStatus(core, false, pairMode)].map(text))
    .toEqual(['Play requested; no synchronization lock.', undefined, 'Paused.', 'Pause refused; Stop required.']);
  // A single-feed viewer words its transport as Android's.
  expect([playStatus(core, 'completed', single), playStatus(core, 'unavailable', single), pauseStatus(core, false, single)].map(text))
    .toEqual(['Feed playing.', 'The available feed must be READY and outside an advertisement before Play.',
      'Pause refused; return to sources.']);
  // So does a pair with one feed ready (UX-027, "match android").
  const one = core.viewerTransportMode(true, false, true);
  expect([playStatus(core, 'completed', one), playStatus(core, 'failed', one), pauseStatus(core, false, one)].map(text))
    .toEqual(['One feed playing; the other feed is unavailable.', 'Play refused; available feed paused.',
      'Pause refused; return to sources.']);
  expect(text(timingStatus(core, 'completed', 100))).toBe('Selected held target observed within 50 ms; no frame/audio precision claim.');
  expect(text(timingStatus(core, 'completed', -100))).toBe('Selected held target observed within 50 ms; no frame/audio precision claim.');
  expect(text(timingStatus(core, 'ad-blocked', 100))).toBe('Relative shift: AD_BLOCKED; no full step selected.');
  // The status a held step left stands (#1328).
  const held = { deltaMs: 100, planned: 'requested', delayLimited: false, availableMs: null, held: true } as const;
  expect(text(timingStatus(core, 'failed', 100, { ...held, kind: 'nudge', status: { kind: 'seekCheckFailed' } })))
    .toBe('Seek check timed out or authorization lost; pause requested for both.');
  expect(text(markStatus(core, 'failed', { ...held, kind: 'align', status: { kind: 'markAuthorizationLost' } })))
    .toBe('Marked alignment authorization lost; both paused.');
  expect(timingStatus(core, 'cancelled', 100, { ...held, kind: 'nudge', status: { kind: 'paused' } })).toBeUndefined();
  expect(text(markStatus(core, 'unavailable', { kind: 'align', deltaMs: -90_000, planned: 'outsideWindow', delayLimited: false,
    availableMs: 42_500, held: false }))).toBe('Marked alignment unavailable: requested 90.0 s; combined current windows allow 42.5 s.');
  expect(renderText(core.viewerStatusDetailsText({ volumeFailed: false, status: { kind: 'paused' },
    adjustment: { kind: 'requested', requestedMs: 0 }, routes: [{ side: 'a', text: 'Tokyo 2' }], quality: [] })))
    .toBe('Paused.\nRequested A relative to B: 0.0 s (not measured).\nA route: Tokyo 2');
  const notices = new ViewerStatusNotices(core);
  // The opening state is not a change.
  expect(notices.observe('Play requested; no synchronization lock.', [['A', false], ['B', true]], 0)).toBeUndefined();
  expect(notices.observe('Paused.', [['A', true], ['B', true]], 10)).toBe('A ready\nPaused.');
  expect(notices.observe('Paused.', [['A', true], ['B', false]], 20)).toBe('B unavailable');
  expect(notices.observe('Paused.', [['A', true], ['B', false]], 30)).toBeUndefined();
  // A held announcement leads changes within its 3 s.
  notices.hold('Now using Tokyo 2', 100);
  expect(notices.observe('Paused.', [['A', true], ['B', true]], 2000)).toBe('Now using Tokyo 2\nB ready');
  expect(notices.observe('Play requested; no synchronization lock.', [['A', true], ['B', true]], 3200)).toBe('Play requested; no synchronization lock.');
});

test('the Status bandwidth line takes Android\'s form', () => {
  const control = { requested: null, outcome: 'AUTO' as const, options: [], omitted: 0 };
  const feed = (quality: Partial<Observation['quality']>) => ({ playheadFormats: { basis: 'last-sdk-buffered-playhead' },
    quality: { video: control, audio: control, ...quality } }) as unknown as Observation;
  const line = (quality: Partial<Observation['quality']>) => qualityDetails(core, feed(quality)).split('\n').filter(text => /^(Bandwidth|Last sample)/.test(text));
  expect(line({})).toEqual(['Bandwidth estimate: unavailable.']);
  expect(line({ bandwidthEstimateBps: 1_234_567 })).toEqual(['Bandwidth estimate: 1234 kb/s (initial/reset).']);
  expect(line({ bandwidthEstimateBps: 1_234_567, bandwidthSample: { elapsedMs: 250, bytes: 64_000 } }))
    .toEqual(['Bandwidth estimate: 1234 kb/s (samples observed).', 'Last sample: 64000 bytes in 250 ms.']);
});
