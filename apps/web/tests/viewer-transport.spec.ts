import { expect, test, type Page } from '@playwright/test';

// Replay navigation on the web viewer (#655 part 1, #956): the position row,
// skips, the scrub bar, hidden-overlay keys and Start over, with the shared
// core's plans, on the controlled 1:00 fixtures.

async function open(page: Page, b: string | null = 'b-hls') {
  await page.setViewportSize({ width: 900, height: 600 }); await page.goto('pair.html');
  await expect(page.locator('#pair-result')).toHaveText('Timing core ready');
  await page.locator('#source-A-a-dash').check();
  if (b) await page.locator(`#source-B-${b}`).check();
  await page.getByRole('button', { name: 'Watch', exact: true }).click();
  await expect.poll(() => page.evaluate(sides => {
    const state = window.pair.observe();
    return sides.every(side => { const feed = state.feeds[side]; return feed?.state === 'ready' && !feed.paused && (feed.positionMs ?? 0) > 200; }) &&
      state.transport !== undefined;
  }, b ? ['A', 'B'] : ['A']), { timeout: 15000 }).toBe(true);
}
async function shownControls(page: Page) {
  if (!await page.locator('#dock').isVisible()) await page.locator('#stage').click({ position: { x: 300, y: 300 } });
  await expect(page.locator('#dock')).toBeVisible();
}
const positions = (page: Page) => page.evaluate(() => {
  const feeds = window.pair.observe().feeds;
  return { A: feeds.A?.positionMs, B: feeds.B?.positionMs, paused: [feeds.A?.paused, feeds.B?.paused] };
});
const settled = (page: Page) => expect.poll(() => page.evaluate(() => window.pair.observe().skipping), { timeout: 10000 }).toBe(false);
const notice = (page: Page) => page.locator('#viewer-notice');
// Hardware media keys, which the test keyboard cannot press.
const mediaKey = (page: Page, key: string) => page.evaluate(key => { window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); }, key);

test('a replay pair shows the position row and skips both feeds by one amount, keeping their offset and play state', async ({ page }) => {
  await open(page); await shownControls(page);
  await expect(page.locator('#position-title')).toHaveText('A · Fixture A · DASH');
  await expect(page.locator('#position-time')).toHaveText(/^0:0\d \/ 1:00$/);
  await expect(page.locator('#position-time')).toHaveAttribute('aria-label', /^0:0\d of 1:00$/);
  await expect(page.locator('#scrub')).toHaveAttribute('aria-label', 'Position in A · Fixture A · DASH');
  for (const [name, text] of [['Back 1 minute', '⏪ 1 min'], ['Back 10 seconds', '⏪ 10 s'], ['Forward 10 seconds', '10 s ⏩'],
    ['Forward 1 minute', '1 min ⏩']]) await expect(page.getByRole('button', { name, exact: true })).toHaveText(text);
  // A replay view has no Live.
  await expect(page.locator('#live')).toBeHidden();
  const before = await positions(page);
  await page.getByRole('button', { name: 'Forward 10 seconds', exact: true }).click();
  await settled(page);
  const after = await positions(page);
  expect(after.A! - before.A!).toBeGreaterThan(9000); expect(after.A! - before.A!).toBeLessThan(12000);
  // One amount for both: the relationship stays within the playing pair's drift.
  expect(Math.abs((after.A! - after.B!) - (before.A! - before.B!))).toBeLessThan(500);
  await expect.poll(async () => (await positions(page)).paused).toEqual([false, false]);
  expect(await page.evaluate(() => window.pair.observe().desiredPlaying)).toBe(true);
  // Back 1 minute stops at the earlier feed's start, and then nothing moves.
  await page.getByRole('button', { name: 'Back 1 minute', exact: true }).click();
  await settled(page);
  await page.evaluate(() => window.pair.pause());
  const start = await positions(page);
  expect(Math.min(start.A!, start.B!)).toBeLessThan(1500);
  // A browser seek lands a few milliseconds from its target, so the first
  // press may move those; then nothing moves and the notice names the feed.
  await page.getByRole('button', { name: 'Back 10 seconds', exact: true }).click(); await settled(page);
  await page.getByRole('button', { name: 'Back 10 seconds', exact: true }).click();
  await expect(notice(page)).toHaveText(/^[AB] is at its start; neither feed moved\.$/);
  // Forward 1 minute stops a second before the nearer end, and never ends a feed.
  await page.getByRole('button', { name: 'Forward 1 minute', exact: true }).click();
  await settled(page);
  const end = await positions(page);
  expect(Math.max(end.A!, end.B!)).toBeGreaterThan(57500); expect(Math.max(end.A!, end.B!)).toBeLessThanOrEqual(59100);
  await page.getByRole('button', { name: 'Forward 10 seconds', exact: true }).click(); await settled(page);
  await page.getByRole('button', { name: 'Forward 10 seconds', exact: true }).click();
  await expect(notice(page)).toHaveText(/^[AB] is at its end; neither feed moved\.$/);
  // Paused stays paused through a skip.
  await page.getByRole('button', { name: 'Back 10 seconds', exact: true }).click();
  await settled(page);
  expect((await positions(page)).paused).toEqual([true, true]);
});

test('presses made while a skip settles add up and run as one skip next', async ({ page }) => {
  await open(page); await shownControls(page);
  await page.evaluate(() => window.pair.pause());
  const before = await positions(page);
  const forward = page.getByRole('button', { name: 'Forward 10 seconds', exact: true });
  await forward.click(); await forward.click(); await forward.click();
  await settled(page);
  await expect.poll(async () => (await positions(page)).A! - before.A!, { timeout: 10000 }).toBeGreaterThan(29000);
  await settled(page);
  const after = await positions(page);
  expect(after.A! - before.A!).toBeLessThan(31000); expect(after.B! - before.B!).toBeGreaterThan(29000);
});

test('with the overlay hidden, Left/Right and media fast-forward/rewind skip 10 s and flash the position', async ({ page }) => {
  await open(page); await shownControls(page);
  await page.evaluate(() => window.pair.pause());
  await page.locator('#stage').click({ position: { x: 300, y: 300 } }); await expect(page.locator('#dock')).toBeHidden();
  const before = await positions(page);
  await page.keyboard.press('ArrowRight');
  await expect(notice(page)).toHaveText(/^\+10 s · 0:1\d \/ 1:00$/);
  await expect(page.locator('#dock')).toBeHidden();
  await settled(page);
  expect((await positions(page)).A! - before.A!).toBeGreaterThan(9000);
  await page.keyboard.press('ArrowLeft');
  await expect(notice(page)).toHaveText(/^−10 s · 0:0\d \/ 1:00$/);
  await settled(page);
  await mediaKey(page, 'MediaFastForward');
  await expect(notice(page)).toHaveText(/^\+10 s · 0:1\d \/ 1:00$/);
  await settled(page);
  await mediaKey(page, 'MediaRewind');
  await expect(notice(page)).toHaveText(/^−10 s · 0:0\d \/ 1:00$/);
  await expect(page.locator('#dock')).toBeHidden();
  // Up/Down and Enter still reveal.
  await page.keyboard.press('ArrowUp'); await expect(page.locator('#dock')).toBeVisible();
});

test('the scrub bar shows its pending target, commits on Enter or after a second, and Escape abandons it', async ({ page }) => {
  await open(page); await shownControls(page);
  await page.evaluate(() => window.pair.pause());
  const before = await positions(page);
  await page.locator('#scrub').focus();
  // 1% of 1:00 is under the 10 s minimum step.
  await page.keyboard.press('ArrowRight'); await page.keyboard.press('ArrowRight');
  await expect(page.locator('#position-time')).toHaveText(/^→ 0:2\d \/ 1:00$/);
  expect((await positions(page)).A).toBe(before.A);
  await page.keyboard.press('Enter');
  await settled(page);
  expect((await positions(page)).A! - before.A!).toBeGreaterThan(18000);
  // Escape abandons without moving either feed, and keeps the viewer open.
  const kept = await positions(page);
  await page.locator('#scrub').focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('#position-time')).toHaveText(/^→ /);
  await page.keyboard.press('Escape');
  await expect(page.locator('#position-time')).not.toHaveText(/^→ /);
  await expect(page.getByRole('dialog', { name: 'Stop playback?' })).toBeHidden();
  await page.waitForTimeout(1200);
  expect((await positions(page)).A).toBe(kept.A);
  // An idle second commits.
  await page.locator('#scrub').focus();
  await page.keyboard.press('ArrowLeft');
  await expect.poll(async () => (await positions(page)).A!, { timeout: 5000 }).toBeLessThan(kept.A! - 9000);
  // Dragging commits on release.
  await settled(page);
  const box = (await page.locator('#scrub').boundingBox())!;
  await page.mouse.click(box.x + box.width * .8, box.y + box.height / 2);
  await expect.poll(async () => (await positions(page)).A!, { timeout: 5000 }).toBeGreaterThan(40000);
});

test('a single feed seeks directly and keeps playing; Start over in ⋯ More returns to 0:00', async ({ page }) => {
  await open(page, null); await shownControls(page);
  await expect(page.locator('#position-title')).toHaveText('Fixture A · DASH');
  await page.getByRole('button', { name: 'Forward 1 minute', exact: true }).click();
  await settled(page);
  expect((await positions(page)).A).toBeGreaterThan(55000);
  await page.getByRole('button', { name: 'Back 10 seconds', exact: true }).click();
  await settled(page);
  await expect.poll(async () => (await positions(page)).paused[0]).toBe(false);
  await shownControls(page);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Start over', exact: true }).click();
  await expect(notice(page)).toHaveText('Started over · 0:00 / 1:00');
  await settled(page);
  expect((await positions(page)).A).toBeLessThan(3000);
});

test('a pair\'s Start over moves both by one amount until the earlier feed is at its start', async ({ page }) => {
  await open(page); await shownControls(page);
  await page.evaluate(() => window.pair.pause());
  await page.getByRole('button', { name: 'Forward 10 seconds', exact: true }).click(); await settled(page);
  const before = await positions(page);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Start over', exact: true }).click();
  await expect(notice(page)).toHaveText(/^Started over · 0:0\d \/ 1:00$/);
  await settled(page);
  const after = await positions(page);
  expect(Math.min(after.A!, after.B!)).toBeLessThan(200);
  expect(Math.abs((after.A! - after.B!) - (before.A! - before.B!))).toBeLessThan(200);
});

// A double tap and a mouse double click skip alike (user decision, 2026-12-03).
const tappers = {
  touch: (page: Page) => (x: number, y: number) => page.touchscreen.tap(x, y),
  mouse: (page: Page) => (x: number, y: number) => page.mouse.click(x, y),
};
for (const [input, tapper] of Object.entries(tappers)) {
  test.describe(input, () => {
    test.use({ hasTouch: input === 'touch' });
    test(`a double ${input === 'touch' ? 'tap' : 'click'} on either half skips 10 s and flashes the position; a single one toggles after the interval`, async ({ page }) => {
      await open(page, null);
      await page.evaluate(() => window.pair.pause());
      const tap = tapper(page);
      const box = (await page.locator('#pane-A').boundingBox())!;
      const right = { x: box.x + box.width * .75, y: box.y + box.height / 2 }, left = { x: box.x + box.width * .25, y: right.y };
      // Count the overlay's changes: a double tap or click never shows or hides it.
      await page.evaluate(() => {
        const changes: boolean[] = (window as any).dockChanges = [];
        const dock = document.getElementById('dock')!;
        new MutationObserver(() => { if (changes.at(-1) !== dock.hidden) changes.push(dock.hidden); })
          .observe(dock, { attributes: true, attributeFilter: ['hidden'] });
      });
      const changes = () => page.evaluate(() => [...(window as any).dockChanges]);
      // The controls are shown while paused; a single tap hides them, a moment later.
      await tap(right.x, right.y);
      await expect(page.locator('#dock')).toBeVisible();
      await expect(page.locator('#dock')).toBeHidden();
      expect(await changes()).toEqual([true]);
      const before = await positions(page);
      await tap(right.x, right.y); await tap(right.x, right.y);
      await expect(notice(page)).toHaveText(/^\+10 s · 0:1\d \/ 1:00$/);
      await expect(page.locator('#dock')).toBeHidden();
      await settled(page);
      expect((await positions(page)).A! - before.A!).toBeGreaterThan(9000);
      // A new gesture: further quick taps would continue the last one.
      await page.waitForTimeout(400);
      await tap(left.x, left.y); await tap(left.x, left.y);
      await expect(notice(page)).toHaveText(/^−10 s · 0:0\d \/ 1:00$/);
      await page.waitForTimeout(500);
      await expect(page.locator('#dock')).toBeHidden();
      expect(await changes()).toEqual([true]);
      expect(await page.evaluate(() => getSelection()?.toString() ?? '')).toBe('');
    });
  });
}
