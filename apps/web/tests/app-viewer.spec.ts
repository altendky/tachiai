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
    const start = (selection = { A: sources[0].id, B: sources[1].id }) => {
      const work = viewer.watch(selection);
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
  await expect(page.locator('#advance-A button[data-step]')).toHaveCount(5);
  await expect(page.locator('#advance-A button').last()).toHaveText('Mark');
  await page.evaluate(() => (window as any).appViewerOwned.viewer.stop());
  expect(await page.evaluate(() => (window as any).appViewerOwned.record)).toMatchObject({ created: 4, closed: 4, completions: 2, subscriptions: 0 });
});

test('one selected feed plays alone full-stage without pair-only controls, as on Android', async ({ page }) => {
  await openViewer(page);
  await page.evaluate(() => { void (window as any).appViewerOwned.start({ B: 'another-instance:second-item' }); });
  await expect.poll(() => page.evaluate(() => {
    const videos = [...document.querySelectorAll('video')];
    return videos.length === 1 && !videos[0].paused && videos[0].currentTime > 0.2;
  }), { timeout: 15000 }).toBe(true);
  expect(await page.evaluate(() => (window as any).appViewerOwned.record.created)).toBe(1);
  await expect(page.locator('#pane-A')).toBeHidden(); await expect(page.locator('#pane-B video')).toHaveCount(1);
  await expect(page.locator('#mute-B')).toHaveAttribute('aria-label', 'Mute B · Owned configured stream 1');
  expect(await page.locator('#pane-B').boundingBox()).toEqual(await page.locator('#stage').boundingBox());
  if (await page.locator('#audio').isHidden()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
  await expect(page.locator('#timing')).toBeHidden();
  await page.locator('#audio').click();
  await expect(page.locator('#overall')).toBeVisible(); await expect(page.locator('#mute-B')).toBeVisible();
  for (const id of ['#balance', '#toward-A', '#centre', '#toward-B', '#mute-A']) await expect(page.locator(id)).toBeHidden();
  // The single feed takes overall volume directly.
  await page.locator('#overall').fill('80');
  await expect.poll(() => page.locator('#pane-B video').evaluate(video => (video as HTMLVideoElement).volume)).toBeCloseTo(0.8);
  await page.locator('#mute-B').click();
  await expect.poll(() => page.locator('#pane-B video').evaluate(video => (video as HTMLVideoElement).muted)).toBe(true);
  await page.locator('#more').click();
  await expect(page.locator('#swap')).toBeHidden(); await expect(page.locator('#status')).toBeVisible();
  await page.locator('#quality').click();
  await expect(page.locator('#quality-fields fieldset:visible')).toHaveCount(2);
  await expect(page.locator('#quality-B-video')).toBeVisible(); await expect(page.locator('#quality-A-video')).toBeHidden();
  // A tap on the lone feed shows or hides the controls; it never swaps.
  await page.locator('#panel-back').click();
  await page.locator('#pane-B').click({ position: { x: 20, y: 20 } });
  await expect(page.locator('#dock')).toBeHidden();
  await expect(page.locator('#pane-A')).toBeHidden();
  expect(await page.locator('#pane-B').boundingBox()).toEqual(await page.locator('#stage').boundingBox());
  await page.evaluate(() => (window as any).appViewerOwned.viewer.stop());
  expect(await page.evaluate(() => (window as any).appViewerOwned.record)).toMatchObject({ created: 1, closed: 1, completions: 1, subscriptions: 0 });
  // A later pair restores the pair controls.
  await page.locator('#watch').click(); await playing(page);
  if (await page.locator('#audio').isHidden()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
  await expect(page.locator('#timing')).toBeVisible(); await expect(page.locator('#pane-A')).toBeVisible();
  await page.locator('#audio').click();
  for (const id of ['#balance', '#centre', '#mute-A', '#mute-B']) await expect(page.locator(id)).toBeVisible();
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
  // The next Back asks "Stop playback?" (#617); its Stop retires playback.
  await page.goBack(); await expect(page.getByRole('dialog', { name: 'Stop playback?' })).toBeVisible();
  expect(await page.evaluate(() => (window as any).appViewerOwned.record.closed)).toBe(0);
  await page.locator('#confirm-stop').click();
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

test('a feed refused with a provider reason shows Android\'s pane for it; an unclassified one shows its preparation failure', async ({ page }) => {
  const origin = new URL(test.info().project.use.baseURL as string).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { createAppViewer } from '/harness/src/app-viewer.ts';
    import { ProviderDefaultQuality } from '/harness/src/provider-quality.ts';
    const notices = { 'owned:a': 'channel-not-open', 'owned:b': undefined };
    const sources = Object.keys(notices).map(id => ({ id, label: 'Owned ' + id, kind: 'provider' }));
    const viewer = createAppViewer({ sources, qualityStore: { read: async () => ({}), save: async () => ({}), subscribe: () => () => {} },
      lifecycle: { canWatch: () => true, retire: async () => {} },
      factory: (source, _core, changed) => {
        let state = 'loading';
        const observe = () => ({ id: source.id, state, paused: true, seeking: false, width: 0, height: 0, volume: 1, muted: true, seekable: false,
          qualities: [], quality: new ProviderDefaultQuality().snapshot(), playheadFormats: { basis: 'last-sdk-buffered-playhead' } });
        return { surface: document.createElement('div'), observe,
          load: async () => { state = 'failed'; changed(); return 'failed'; },
          failure: () => state === 'failed' ? { stage: 'stream', phase: 'channel', ...(notices[source.id] ? { reason: notices[source.id] } : {}) } : undefined,
          play: async () => 'unavailable', pause() {}, relativePlan: () => ({ outcome: 'unavailable' }), seekRelative: async () => 'unavailable',
          setGain() {}, setQuality: () => 'unavailable', setQualityPreferences: () => 'unavailable', dispose: async () => {} };
      },
      onEnter() { document.querySelector('.app-header').hidden = true; }, onExit() { document.querySelector('.app-header').hidden = false; } });
    window.appViewerNotice = { viewer };
    document.getElementById('watch').disabled = false;
    document.getElementById('watch').onclick = () => { void viewer.watch({ A: 'owned:a', B: 'owned:b' }).catch(() => {}); };
  ` }));
  await page.goto('app.html');
  await expect.poll(() => page.evaluate(() => !!(window as any).appViewerNotice)).toBe(true);
  await page.locator('#watch').click();
  // A channel the provider isn't opening waits for it (#632).
  await expect(page.locator('#message-A span')).toContainText('This channel isn\'t open for viewing right now. Waiting for it to open.\nLast checked ', { useInnerText: true });
  await expect(page.getByRole('button', { name: 'A · Owned owned:a · Check now', exact: true })).toBeEnabled();
  await expect(page.locator('#message-B span')).toHaveText('The provider could not prepare this feed.');
  await expect(page.locator('#retry-B')).toBeHidden();
  await page.evaluate(() => (window as any).appViewerNotice.viewer.stop().catch(() => {}));
});

// The desktop keeps the display awake while the viewer is open, as Android's
// viewer does (#975). A hidden page retires the viewer, which lets it go.
test('the desktop keep-awake bridge is held while the app viewer is open', async ({ page }) => {
  await page.addInitScript(() => {
    const calls: unknown[] = [];
    (window as any).keepAwakeCalls = calls;
    (window as any).tachiaiDesktop = { keepAwake: { set: async (wanted: unknown) => { calls.push(wanted); return { ok: true }; } } };
  });
  await openViewer(page);
  const calls = () => page.evaluate(() => (window as any).keepAwakeCalls);
  expect(await calls()).toEqual([]);
  await page.locator('#watch').click(); await playing(page);
  expect(await calls()).toEqual([true]);
  await page.evaluate(() => (window as any).appViewerOwned.viewer.stop());
  expect(await calls()).toEqual([true, false]);
  await page.locator('#watch').click(); await playing(page);
  expect(await calls()).toEqual([true, false, true]);
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(calls).toEqual([true, false, true, false]);
  expect(await page.evaluate(() => (window as any).appViewerOwned.record.exited.length)).toBe(2);
});

// Media keys go through the pair's transport, as on Android, rather than
// Chromium pausing each media element itself (#975).
test('media session Play and Pause act on the pair through its transport, seeking forward and back skips 10 s; Stop and seeking to a position do nothing', async ({ page }) => {
  await page.addInitScript(() => {
    const handlers: Record<string, unknown> = {};
    (window as any).mediaHandlers = handlers;
    const set = MediaSession.prototype.setActionHandler;
    MediaSession.prototype.setActionHandler = function (action, handler) { handlers[action] = handler; return set.call(this, action, handler); };
  });
  await openViewer(page);
  const session = () => page.evaluate(() => ({ state: navigator.mediaSession.playbackState,
    actions: Object.entries((window as any).mediaHandlers).filter(([, handler]) => handler).map(([action]) => action).sort() }));
  expect(await session()).toEqual({ state: 'none', actions: [] });
  await page.locator('#watch').click(); await playing(page);
  expect(await session()).toEqual({ state: 'playing', actions: ['pause', 'play', 'seekbackward', 'seekforward', 'seekto', 'stop'] });
  const press = (action: string) => page.evaluate(action => (window as any).mediaHandlers[action]({ action }), action);
  const paused = () => page.evaluate(() => [...document.querySelectorAll('video')].map(video => video.paused));
  await press('pause');
  await expect.poll(paused).toEqual([true, true]);
  await expect(page.locator('#transport')).toHaveText('Play');
  expect((await session()).state).toBe('paused');
  const times = () => page.evaluate(() => [...document.querySelectorAll('video')].map(video => video.currentTime));
  const before = await times();
  await press('stop');
  // Seek forward and backward skip both feeds 10 s with the viewer's skip (#956).
  await press('seekforward');
  await expect.poll(async () => (await times()).map((time, index) => Math.abs(Math.round(time - before[index])))).toEqual([10, 10]);
  await page.waitForTimeout(300);
  await press('seekbackward');
  await expect.poll(async () => (await times()).map((time, index) => Math.abs(Math.round(time - before[index])))).toEqual([0, 0]);
  const skipped = await times();
  await page.evaluate(() => { (window as any).mediaHandlers.seekto({ action: 'seekto', seekTime: 30 }); });
  await page.waitForTimeout(300);
  expect(await paused()).toEqual([true, true]);
  expect(await times()).toEqual(skipped);
  await expect(page.locator('#transport')).toHaveText('Play');
  await press('play'); await playing(page);
  await expect(page.locator('#transport')).toHaveText('Pause');
  expect((await session()).state).toBe('playing');
  // The viewer's own Pause publishes the state a Play/Pause key toggles from.
  if (await page.locator('#transport').isHidden()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
  await page.locator('#transport').click();
  await expect.poll(async () => (await session()).state).toBe('paused');
  await page.evaluate(() => (window as any).appViewerOwned.viewer.stop());
  expect(await session()).toEqual({ state: 'none', actions: [] });
});
