import { expect, test, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import type { TimingCore } from '../src/player';
import { viewerOverlayPlan, viewerPaneInsets, viewerSheetCap, viewerSheetWidth, viewerSideSheet, type ViewerPanelSpace } from '../src/viewer-layout';

const core: TimingCore = createRequire(import.meta.url)('../../../build/core/node/tachiai_core_web.js');

test('Android overlay vectors: side and bottom sheets, the 640 threshold, Fit reserve and the floating range', () => {
  const plan = (w: number, h: number, landscape = true, controls = true, space: ViewerPanelSpace | null = 'reserve', fit = true) => {
    const panel = space ?? undefined, side = viewerSideSheet(core, w, landscape, panel !== undefined);
    return viewerOverlayPlan(core, w, h, landscape, controls, panel, fit, 64, 64, viewerSheetWidth(core, w, landscape, panel !== undefined, 16), 400, side);
  };
  expect(plan(850, 420)).toEqual({ stage: { left: 0, top: 0, width: 490, height: 420 }, topBar: { left: 0, top: 0, width: 850, height: 64 },
    bottomBar: { left: 0, top: 356, width: 850, height: 64 }, sheet: { left: 490, top: 64, width: 360, height: 292 },
    floatingTop: 64, floatingRight: 490, floatingBottom: 356 });
  // The six 48 px targets take precedence over 45% at the threshold.
  expect(plan(640, 420)).toMatchObject({ sheet: { left: 336, width: 304 }, stage: { width: 336, height: 420 } });
  expect(plan(641, 420)).toMatchObject({ sheet: { left: 337, width: 304 }, stage: { width: 337 } });
  // Narrower: a bottom sheet above the transport, reserving its height while Fit is on.
  expect(plan(639, 420)).toMatchObject({ sheet: { left: 0, top: 64, width: 639, height: 292 }, stage: { width: 639, height: 64 } });
  expect(plan(639, 420, true, true, 'reserve', false)).toMatchObject({ stage: { width: 639, height: 420 }, floatingTop: 64, floatingBottom: 64 });
  expect(plan(850, 420, true, true, 'reserve', false)).toMatchObject({ stage: { width: 850, height: 420 }, floatingRight: 490, floatingBottom: 356 });
  // Portrait always reserves a bottom panel.
  expect(plan(400, 800, false, true, 'reserve', false)).toMatchObject({ sheet: { top: 336, height: 400 }, stage: { width: 400, height: 336 } });
  // Audio and Status float over the video; the floating feed still avoids them.
  expect(plan(850, 420, true, true, 'overlay')).toMatchObject({ stage: { width: 850, height: 420 }, floatingRight: 490 });
  expect(plan(400, 800, false, true, 'overlay')).toMatchObject({ stage: { width: 400, height: 800 }, floatingBottom: 336 });
  // The bars alone float over the video; hidden controls free the whole range.
  expect(plan(850, 420, true, true, null)).toEqual({ stage: { left: 0, top: 0, width: 850, height: 420 },
    topBar: { left: 0, top: 0, width: 850, height: 64 }, bottomBar: { left: 0, top: 356, width: 850, height: 64 },
    floatingTop: 64, floatingRight: 850, floatingBottom: 356 });
  expect(plan(850, 420, true, false)).toMatchObject({ stage: { width: 850, height: 420 }, floatingTop: 0, floatingRight: 850, floatingBottom: 420 });
  expect(plan(850, 420, true, false).sheet).toBeUndefined();
  expect([viewerSheetCap(core, 420, 64, 64), viewerSheetCap(core, 800, 64, 64), viewerSheetCap(core, 100, 64, 64)]).toEqual([252, 480, 0]);
  expect(viewerPaneInsets(core, { left: 0, top: 0, width: 850, height: 420 }, 64, 490, 356)).toEqual({ top: 64, right: 360, bottom: 64 });
  expect(viewerPaneInsets(core, { left: 600, top: 300, width: 200, height: 100 }, 64, 850, 356)).toEqual({ top: 0, right: 0, bottom: 44 });
});

async function open(page: Page, width = 850, height = 500) {
  await page.setViewportSize({ width, height }); await page.goto('pair.html');
  await expect(page.getByRole('status')).toHaveText('Timing core ready');
  await page.locator('#source-A-quality-dash').check(); await page.locator('#source-B-quality-dash').check();
  await page.getByRole('button', { name: 'Watch', exact: true }).click();
  await expect.poll(() => page.evaluate(() => ['A', 'B'].every(s => {
    const feed = window.pair.observe().feeds[s as 'A' | 'B'];
    return feed?.state === 'ready' && !feed.paused && (feed.positionMs ?? 0) > 100;
  }))).toBe(true);
}
// There is no Hide button (#656): Back closes a panel, then hides the controls.
async function hide(page: Page) {
  for (let i = 0; i < 3 && await page.locator('#dock').isVisible(); i++) await page.keyboard.press('Escape');
  await expect(page.locator('#dock')).toBeHidden();
}
async function boxes(page: Page) {
  return page.evaluate(() => {
    const box = (id: string) => { const r = document.getElementById(id)!.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom }; };
    return { viewer: box('viewer'), stage: box('stage'), dock: box('panel-body'), a: box('pane-A'), b: box('pane-B'),
      top: box('top-bar'), bottom: box('bottom-bar'), side: document.getElementById('dock')!.dataset.position };
  });
}
test('wide Fit toggles and panel/hide/resize retain real players, transport, mix and quality without media commands', async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    const pair = window.pair, a = pair.slots.A.current!, b = pair.slots.B.current!;
    pair.setMix({ overall: 72, balance: 30, muteB: true });
    pair.setQualityOverride('A', 'video', a.observe().quality.video.options.find(o => o.height === 180)!);
    (window as any).fitOwned = { a, b, av: a.video, bv: b.video, calls: 0, position: a.observe().positionMs };
    for (const p of [a, b]) for (const method of ['pause', 'play', 'seekRelative'] as const) {
      const fn = p[method].bind(p); (p as any)[method] = (...args: any[]) => { (window as any).fitOwned.calls++; return (fn as any)(...args); };
    }
  });
  await page.getByRole('button', { name: 'Timing', exact: true }).click();
  await expect(page.locator('#fit-video')).toHaveText('Fit video: on');
  let b = await boxes(page); expect(b.side).toBe('side'); expect(b.stage.right).toBe(b.dock.x); expect(b.b.right).toBeLessThanOrEqual(b.dock.x + 1);
  const full = b.viewer.width;
  await page.locator('#fit-video').click(); b = await boxes(page);
  expect(b.stage.width).toBe(full); expect(b.b.right).toBeLessThanOrEqual(b.dock.x + 1);
  await hide(page);
  b = await boxes(page); expect(b.stage.width).toBe(full); expect(b.b.right).toBe(b.viewer.right);
  await page.locator('#pane-A').click({ position: { x: 20, y: 100 } });
  await page.getByRole('button', { name: 'Timing', exact: true }).click();
  await expect(page.locator('#fit-video')).toHaveText('Fit video: off');
  await page.locator('#fit-video').click();
  b = await boxes(page); expect(b.stage.right).toBe(b.dock.x);
  // Audio is a sheet over the video: no Fit toggle and no reserved width.
  await page.getByRole('button', { name: 'Audio', exact: true }).click();
  await expect(page.locator('#fit-video')).toBeHidden();
  b = await boxes(page); expect(b.stage.width).toBe(full); expect(b.b.right).toBeLessThanOrEqual(b.dock.x + 1);
  await page.getByRole('button', { name: 'Back to playback controls', exact: true }).click();
  await expect(page.locator('#panel-body')).toBeHidden();
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Quality', exact: true }).click();
  await expect(page.locator('#panel-title')).toHaveText('Quality controls');
  await page.setViewportSize({ width: 900, height: 520 });
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Playback status', exact: true }).click();
  await expect(page.locator('#panel-title')).toHaveText('Status controls');
  const kept = await page.evaluate(() => {
    const p = window.pair, own = (window as any).fitOwned;
    return { same: own.a === p.slots.A.current && own.b === p.slots.B.current && own.av === p.slots.A.current!.video && own.bv === p.slots.B.current!.video,
      calls: own.calls, state: p.observe(), quality: p.readQuality('A', 'video'), advanced: p.slots.A.current!.observe().positionMs! > own.position };
  });
  expect(kept.same).toBe(true); expect(kept.calls).toBe(0); expect(kept.advanced).toBe(true);
  expect(kept.state.desiredPlaying).toBe(true); expect(kept.state.mix).toEqual({ overall: 72, balance: 30, muteA: false, muteB: true });
  expect(kept.quality.feedOverride?.height).toBe(180);
});

test('narrow landscape avoids bottom controls with fit off and drag uses the unobscured normalized range', async ({ page }) => {
  // Narrow landscape (under 640 wide) with room for the floating feed to travel
  // between the top bar and the bottom sheet (#656). At 560×420 that travel
  // was a few pixels, or none with the CI runner's fonts, where a zero range
  // places the feed at the top, as Android's FloatingPosition.fromPixels does.
  // The replay's position row (#655) and Timing's Mark line (#973) make the
  // bottom band taller.
  await open(page, 630, 628);
  await page.getByRole('button', { name: 'Timing', exact: true }).click(); await page.locator('#fit-video').click();
  let b = await boxes(page); expect(b.side).toBe('bottom'); expect(b.stage.height).toBe(b.viewer.height); expect(b.b.bottom).toBeLessThanOrEqual(b.dock.y + 1);
  expect(b.dock.y - b.top.bottom - b.b.height).toBeGreaterThan(16);
  const start = { x: b.b.x + b.b.width / 2, y: b.b.y + b.b.height / 2 };
  await page.mouse.move(start.x, start.y); await page.mouse.down(); await page.mouse.move(b.viewer.width - 5, b.viewer.bottom - 5, { steps: 4 }); await page.mouse.up();
  b = await boxes(page); expect(b.b.right).toBeLessThanOrEqual(b.viewer.right + 1); expect(b.b.bottom).toBeLessThanOrEqual(b.dock.y + 1);
  const position = await page.evaluate(() => window.pair.observe().floating);
  expect(position.y).toBe(1);
  await hide(page); b = await boxes(page);
  expect(b.b.bottom).toBe(b.viewer.bottom);
});

test('real 639/640/641 side-sheet thresholds and wide underlay drag retain normalized placement', async ({ page }) => {
  await open(page, 639, 500);
  await page.getByRole('button', { name: 'Timing', exact: true }).click();
  let b = await boxes(page); expect(b.side).toBe('bottom'); expect(b.dock.width).toBe(639);
  for (const width of [640, 641]) {
    await page.setViewportSize({ width, height: 500 });
    await expect.poll(async () => (await boxes(page)).side).toBe('side');
    await expect.poll(async () => (await boxes(page)).stage.width).toBe(width - 304);
    b = await boxes(page); expect(b.dock.width).toBe(304); expect(b.stage.right).toBe(b.dock.x);
    // The bars keep 48 px targets across the viewer; the sheet's steps stay inside it.
    for (const button of await page.locator('#dock .overlay-bar button:visible').all()) {
      const target = (await button.boundingBox())!;
      expect(target.width).toBeGreaterThanOrEqual(48);
      expect(target.height).toBeGreaterThanOrEqual(48);
      expect(target.x + target.width).toBeLessThanOrEqual(b.viewer.right);
    }
    for (const button of await page.locator('#timing-panel button:visible').all()) {
      const target = (await button.boundingBox())!;
      expect(target.width).toBeGreaterThanOrEqual(48);
      expect(target.x).toBeGreaterThanOrEqual(b.dock.x);
      expect(target.x + target.width).toBeLessThanOrEqual(b.dock.right + 1);
    }
  }
  await page.setViewportSize({ width: 850, height: 500 }); await page.locator('#fit-video').click();
  b = await boxes(page);
  await page.mouse.move(b.b.x + b.b.width / 2, b.b.y + b.b.height / 2); await page.mouse.down();
  await page.mouse.move(b.viewer.right - 1, b.b.y + 35, { steps: 3 }); await page.mouse.up();
  b = await boxes(page); expect(b.stage.width).toBe(850); expect(b.b.right).toBeLessThanOrEqual(b.dock.x + 1);
  expect(await page.evaluate(() => window.pair.observe().floating.x)).toBe(1);
  const position = await page.evaluate(() => window.pair.observe().floating);
  await page.getByRole('button', { name: 'Audio', exact: true }).click();
  expect(await page.evaluate(() => window.pair.observe().floating)).toEqual(position);
});

test('portrait and large text keep fixed 48px toolbar targets, capped scroll body and no hidden reserve', async ({ page }) => {
  await open(page, 400, 800);
  // A tall window still opens in PiP (user decision, 2026-12-03); ⋯ chooses portrait.
  await page.getByRole('button', { name: 'More', exact: true }).click(); await page.getByRole('menuitem', { name: 'Portrait / stacked layout', exact: true }).click();
  // Keep the usable height fractional: clientHeight rounds it before the 60% cap.
  await page.addStyleTag({ content: 'html { font-size: 28.8px; } .diagnostic { min-height: 291.55px; } #dock .overlay-bar button { font-size: 21.6px; }' });
  await page.getByRole('button', { name: 'More', exact: true }).click(); await page.getByRole('menuitem', { name: 'Quality', exact: true }).click();
  const read = await page.evaluate(() => {
    const body = document.getElementById('panel-body')!, viewer = document.getElementById('viewer')!, dock = document.getElementById('dock')!;
    body.scrollTop = body.scrollHeight;
    return { cap: body.getBoundingClientRect().height, height: viewer.getBoundingClientRect().height, scrolling: body.scrollTop > 0,
      targets: [...dock.querySelectorAll<HTMLElement>('.overlay-bar button')].filter(e => e.getClientRects().length > 0).map(e => ({ w: e.getBoundingClientRect().width, h: e.getBoundingClientRect().height })) };
  });
  expect(Number.isInteger(read.height)).toBe(false);
  expect(read.cap).toBeLessThanOrEqual(Math.floor(read.height * .6)); expect(read.scrolling).toBe(true);
  for (const target of read.targets) { expect(target.w).toBeGreaterThanOrEqual(48); expect(target.h).toBeGreaterThanOrEqual(48); }
  let b = await boxes(page); expect(b.stage.bottom).toBeCloseTo(b.dock.y, 0); expect(b.a.y).toBeLessThan(b.b.y);
  await hide(page); b = await boxes(page);
  expect(b.viewer.height - b.stage.height).toBe(0);
});

test('Fit survives one-feed retry but new Watch restores on', async ({ page }) => {
  await open(page); await page.getByRole('button', { name: 'Timing', exact: true }).click(); await page.locator('#fit-video').click();
  const retained = await page.evaluate(async () => {
    const pair = window.pair, partner = pair.slots.B.current;
    (pair.slots.A.current as any).player.dispatchEvent({ type: 'error' });
    await pair.retry('A'); const retry = pair.observe().fitVideo, same = partner === pair.slots.B.current;
    await pair.stop(); await pair.watch(); return { retry, same, fresh: pair.observe().fitVideo };
  });
  expect(retained).toEqual({ retry: false, same: true, fresh: true });
});

test('panel header Back cancels a held mix adjustment before hiding its controls', async ({ page }) => {
  await open(page);
  await page.getByRole('button', { name: 'Audio', exact: true }).click();
  const button = page.locator('#toward-B');
  await button.scrollIntoViewIfNeeded();
  const box = (await button.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect.poll(() => page.evaluate(() => window.pair.observe().mix.balance)).toBeGreaterThan(50);
  await page.locator('#panel-back').evaluate((node: HTMLButtonElement) => node.click());
  await expect(page.locator('#panel-body')).toBeHidden();
  const held = await page.evaluate(() => window.pair.observe().mix.balance);
  await page.waitForTimeout(700);
  await page.mouse.up();
  expect(await page.evaluate(() => window.pair.observe().mix.balance)).toBe(held);
});
