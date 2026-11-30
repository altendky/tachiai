import { expect, test, type Page } from '@playwright/test';

async function openViewer(page: Page) {
  const origin = new URL(test.info().project.use.baseURL as string).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  let intercepted = false;
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => { intercepted = true; return route.fulfill({ contentType: 'application/javascript', body: `
    import { createAppViewer } from '/harness/src/app-viewer.ts';
    import { BrowserPlayer } from '/harness/src/player.ts';
    const record = { created: 0, closed: 0, entered: 0, exited: [], subscriptions: 0, completions: 0, failures: 0, retirements: 0 };
    const flags = { cleanupFailure: false, holdCleanup: false, cancelOnEnter: false };
    const releaseCleanup = [];
    const subscribers = new Set();
    const sources = ['arbitrary-instance:first-item', 'another-instance:second-item'].map((id, i) =>
      ({ id, label: 'Owned configured stream '+i, kind: 'fixture', manifest: '/harness/media/'+(i ? 'b' : 'a')+'/manifest.mpd' }));
    const viewer = createAppViewer({ sources,
      qualityStore: { read: async () => ({}), save: async () => ({}), subscribe(changed) {
        subscribers.add(changed); record.subscriptions++; return () => { subscribers.delete(changed); record.subscriptions--; };
      } },
      lifecycle: { canWatch: () => true, retire: async () => { record.retirements++; } },
      factory: (source, core, changed) => {
        record.created++; const player = new BrowserPlayer(source, core, changed), dispose = player.dispose.bind(player);
        player.dispose = async () => {
          if (flags.holdCleanup) await new Promise(resolve => { releaseCleanup.push(resolve); });
          await dispose(); record.closed++;
          if (flags.cleanupFailure) throw Error('Owned cleanup refused');
        };
        return player;
      },
      onEnter() { record.entered++; document.querySelector('.app-header').hidden = true; if (flags.cancelOnEnter) void viewer.stop(); },
      onExit(receipt) { record.exited.push(receipt); document.querySelector('.app-header').hidden = false; document.getElementById('picker').hidden = false; },
    });
    const start = () => {
      const work = viewer.watch({ A: sources[0].id, B: sources[1].id });
      work.then(() => record.completions++, () => record.failures++); return work;
    };
    document.getElementById('watch').disabled = false;
    document.getElementById('watch').onclick = () => { void start(); };
    window.appViewerOwned = { viewer, record, flags, start, release: () => { flags.holdCleanup = false; for (const resolve of releaseCleanup.splice(0)) resolve(); },
      notify: () => { for (const changed of subscribers) changed(); } };
  ` }); });
  await page.goto('app.html');
  expect(intercepted).toBe(true);
  await expect.poll(() => page.evaluate(() => !!(window as any).appViewerOwned)).toBe(true);
}
async function playing(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    const videos = [...document.querySelectorAll('video')];
    return videos.length === 2 && videos.every(video => !video.paused && video.currentTime > 0.2);
  }), { timeout: 15000 }).toBe(true);
}
test.afterEach(async ({ page }) => {
  if (!page.isClosed()) await page.evaluate(() => { const own = (window as any).appViewerOwned; own?.release(); return own?.viewer.stop().catch(() => {}); });
});

test('app viewer reuses common controls with arbitrary identities and holds Watch through confirmed Stop', async ({ page }) => {
  await openViewer(page); await page.locator('#watch').click(); await playing(page);
  expect(await page.evaluate(() => typeof (window as any).pair)).toBe('undefined');
  await expect(page.locator('.app-header')).toBeHidden(); await expect(page.locator('#picker')).toBeHidden();
  expect(await page.evaluate(() => (window as any).appViewerOwned.record.completions)).toBe(0);
  if (await page.locator('#audio').isHidden()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
  await page.locator('#audio').click(); await page.locator('#mute-B').click();
  expect(await page.evaluate(() => [...document.querySelectorAll('video')].map(video => video.muted))).toEqual([false, true]);
  await page.evaluate(() => (window as any).appViewerOwned.viewer.stop());
  await expect.poll(() => page.evaluate(() => (window as any).appViewerOwned.record)).toMatchObject({ created: 2, closed: 2,
    completions: 1, failures: 0, subscriptions: 0, exited: [{ cleanupConfirmed: true, failed: false }] });
  await expect(page.locator('video')).toHaveCount(0); await expect(page.locator('.app-header')).toBeVisible();
  expect(await page.evaluate(() => (window as any).appViewerOwned.viewer.blocked)).toBe(false);
  await page.locator('#watch').click(); await playing(page);
  await expect(page.locator('#quality-fields fieldset')).toHaveCount(4);
  await expect(page.locator('#advance-A button')).toHaveCount(5);
  await page.evaluate(() => (window as any).appViewerOwned.viewer.stop());
  expect(await page.evaluate(() => (window as any).appViewerOwned.record)).toMatchObject({ created: 4, closed: 4, completions: 2, subscriptions: 0 });
});

test('app Stop coalesces during actual cleanup and refuses replacement until it finishes', async ({ page }) => {
  await openViewer(page); await page.locator('#watch').click(); await playing(page);
  expect(await page.evaluate(() => {
    const own = (window as any).appViewerOwned; own.flags.holdCleanup = true;
    const first = own.viewer.stop(); return first === own.viewer.stop();
  })).toBe(true);
  await expect.poll(() => page.evaluate(() => (window as any).appViewerOwned.record.retirements)).toBe(1);
  expect(await page.evaluate(async () => { try { await (window as any).appViewerOwned.viewer.watch({ A: 'arbitrary-instance:first-item', B: 'another-instance:second-item' }); return false; } catch { return true; } })).toBe(true);
  // Each owner independently acknowledges close; release both queued calls.
  await page.evaluate(() => (window as any).appViewerOwned.release());
  await page.evaluate(() => (window as any).appViewerOwned.viewer.stop());
  expect(await page.evaluate(() => (window as any).appViewerOwned.record)).toMatchObject({ completions: 1, closed: 2 });
});

test('app cancellation from onEnter admits no media and releases its subscription', async ({ page }) => {
  await openViewer(page);
  await page.evaluate(() => { const own = (window as any).appViewerOwned; own.flags.cancelOnEnter = true; return own.start(); });
  expect(await page.evaluate(() => (window as any).appViewerOwned.record)).toMatchObject({ created: 0, closed: 0,
    completions: 1, subscriptions: 0, exited: [{ cleanupConfirmed: true, failed: false }] });
});

test('common Back retires app playback and Forward never restores a retired owner', async ({ page }) => {
  await openViewer(page); await page.locator('#watch').click(); await playing(page);
  if (await page.locator('#audio').isHidden()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
  await page.locator('#audio').click();
  await page.goBack(); await expect(page.locator('#audio-panel')).toBeHidden();
  expect(await page.evaluate(() => (window as any).appViewerOwned.record.closed)).toBe(0);
  await page.goBack(); await expect(page.locator('#dock')).toBeHidden();
  expect(await page.evaluate(() => (window as any).appViewerOwned.record.closed)).toBe(0);
  await page.goBack();
  await expect.poll(() => page.evaluate(() => (window as any).appViewerOwned.record.completions)).toBe(1);
  await page.goForward();
  await expect(page.locator('#viewer')).toBeHidden(); await expect(page.locator('video')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).appViewerOwned.record.created)).toBe(2);
});

test('app unknown cleanup stays blocked and retained after Stop and repeated calls', async ({ page }) => {
  await openViewer(page); await page.locator('#watch').click(); await playing(page);
  await page.evaluate(async () => { const own = (window as any).appViewerOwned; own.flags.cleanupFailure = true; await own.viewer.stop().catch(() => {}); });
  expect(await page.evaluate(() => (window as any).appViewerOwned.viewer.blocked)).toBe(true);
  expect(await page.evaluate(() => (window as any).appViewerOwned.record)).toMatchObject({ created: 2, closed: 2, failures: 1,
    subscriptions: 0, exited: [{ cleanupConfirmed: false, failed: true }] });
  expect(await page.evaluate(async () => { const own = (window as any).appViewerOwned; own.flags.cleanupFailure = false;
    await own.viewer.stop().catch(() => {}); try { await own.start(); return false; } catch { return true; } })).toBe(true);
  expect(await page.evaluate(() => (window as any).appViewerOwned.record.created)).toBe(2);
});
