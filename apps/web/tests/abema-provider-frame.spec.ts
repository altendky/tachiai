import { expect, test, type Frame, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { localTextFormats, renderText } from '../src/core-text';
import { feedFailureOf, type PlaybackFailure } from '../src/playback-failure';
import type { TimingCore } from '../src/player';

const origin = 'http://127.0.0.1:4201', frameOrigin = 'http://abema.localhost:4201';
async function create(page: Page, options: { lifetimeMs?: number; delayMs?: number; owned?: boolean; hostBudgetMs?: number; readinessMs?: number;
  app?: { episodeId: string; sourceId: string }; live?: { channelId: string; sourceId: string; slotId?: string }; packetEpisode?: string; expiryMs?: number;
  ownership?: boolean; navigate?: boolean; mutateAfterBinding?: boolean; watch?: boolean; routed?: boolean } = {}) {
  if (options.navigate !== false) await page.goto('./');
  await page.evaluate(async options => {
    const { AbemaProviderFrame } = await import('/harness/src/abema-provider-frame.ts');
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default();
    const host = document.createElement('div'); host.style.cssText = 'width:640px;height:360px'; document.body.append(host);
    (window as any).freshCalls = 0; (window as any).freshAborted = false; (window as any).providerChanges = 0;
    const owner = { signal: new AbortController(), current: true }; (window as any).frameOwner = owner;
    const fresh = async (signal?: AbortSignal) => {
      (window as any).freshCalls++; signal?.addEventListener('abort', () => { (window as any).freshAborted = true; });
      const started = performance.now(), start = BigInt(Math.floor(started * 1000000)), wall = Date.now(), budget = options.hostBudgetMs ?? 120000;
      if (options.delayMs) await new Promise(resolve => setTimeout(resolve, options.delayMs));
      // A live channel's selected clear MPD and its ct=channel license (#885),
      // or an ended broadcast slot's catch-up MPD and its ct=slot license.
      if (options.live?.slotId) {
        const slot = options.live.slotId, token = 'PUBLIC_SYNTHETIC_TOKEN';
        const live = { requestStartedNs: start.toString(), userId: 'PUBLIC_SYNTHETIC_USER',
          licenseUri: 'https://license.p-c3-e.abema-tv.com/abematv-dash?t=' + token + '&cid=' + slot + '&ct=slot',
          request: { contentType: 'slot', contentId: slot, nonce: crypto.randomUUID().replaceAll('-', ''),
            uri: 'https://vod-abematv.akamaized.net/slot/' + slot + '/playlist.mpd?t=' + token + '&enc=clear&dt=pc_chrome&ut=1&ccf=0',
            mediaToken: token, clockSampleNs: (start + BigInt(Math.floor((performance.now() - started) * 1000000))).toString(),
            deadlineNs: (start + BigInt(budget) * 1000000n).toString(), expiresAtMs: wall + (options.expiryMs ?? budget) } };
        (window as any).lastSyntheticFresh = live;
        return live;
      }
      if (options.live) {
        const channel = options.live.channelId, token = 'PUBLIC_SYNTHETIC_TOKEN';
        const live = { requestStartedNs: start.toString(), userId: 'PUBLIC_SYNTHETIC_USER',
          licenseUri: 'https://license.p-c3-e.abema-tv.com/abematv-dash?t=' + token + '&cid=' + channel + '&ct=channel',
          request: { contentType: 'channel', contentId: channel, nonce: crypto.randomUUID().replaceAll('-', ''),
            uri: 'https://ds-linear-abematv.akamaized.net/channel/' + channel + '/1080/playlist.mpd?t=' + token + '&enc=clear&dt=pc_chrome&ut=1',
            mediaToken: token, clockSampleNs: (start + BigInt(Math.floor((performance.now() - started) * 1000000))).toString(),
            deadlineNs: (start + BigInt(budget) * 1000000n).toString(), expiresAtMs: null } };
        (window as any).lastSyntheticFresh = live;
        return live;
      }
      const id = options.packetEpisode ?? options.app?.episodeId ?? '394-72_s10_p8529';
      const packet = { requestStartedNs: start.toString(), userId: 'PUBLIC_SYNTHETIC_USER',
        licenseUri: 'https://license.p-c3-e.abema-tv.com/abematv-dash?t=PUBLIC_SYNTHETIC_TOKEN&ct=program&cid=' + id,
        request: { episodeId: id, nonce: crypto.randomUUID().replaceAll('-', ''),
          uri: 'https://ds-vod-abematv.akamaized.net/program/' + id + '/manifest.mpd?t=PUBLIC_SYNTHETIC_TOKEN&enc=clear',
          advertisement: { uri: 'https://ds-vod-abematv.akamaized.net/program/' + id + '/manifest.mpd',
            systemId: '81376844-f976-481e-a84e-cc25d39b0b33', adMode: 4 },
          mediaToken: 'PUBLIC_SYNTHETIC_TOKEN', protection: 'CUSTOM', adMode: 'CSAI',
          clockSampleNs: (start + BigInt(Math.floor((performance.now() - started) * 1000000))).toString(),
          deadlineNs: (start + BigInt(budget) * 1000000n).toString(), expiresAtMs: wall + (options.expiryMs ?? budget) } };
      (window as any).lastSyntheticFresh = packet;
      if (options.mutateAfterBinding) setTimeout(() => {
        packet.request.uri = packet.request.uri.replace('/manifest.mpd', '/other.mpd');
        packet.request.advertisement.uri = packet.request.advertisement.uri.replace('/manifest.mpd', '/other.mpd');
        (window as any).freshMutated = true;
      }, 0);
      return packet;
    };
    const selected = options.live ?? options.app;
    // A shorter readiness deadline than the core's, to see it end (#1554).
    const readiness = options.readinessMs;
    const timing = readiness === undefined ? core : { ...core, abemaPreparationLimits: () => ({ ...core.abemaPreparationLimits(), readinessMs: readiness }) };
    const own = (window as any).providerFrame = new AbemaProviderFrame(selected ? { id: selected.sourceId, kind: 'provider' } : { id: 'abema-replay-394-72_s10_p8529', kind: 'provider-diagnostic' },
      timing, () => { (window as any).providerChanges++; }, fresh, { lifetimeMs: options.lifetimeMs ?? 15000,
        ...(options.owned === false ? {} : { ownedFixture: true }), ...(options.app ? { scope: { mode: 'app', ...options.app } } : {}),
        ...(options.live ? { scope: { mode: 'live', ...options.live } } : {}),
        ...(options.ownership ? { signal: owner.signal.signal, current: () => owner.current } : {}),
        ...(options.routed ? { routed: () => true } : {}) });
    if (options.watch) {
      // Every source ID the frame reports, and the app's own observation as
      // often as timers allow while the feed loads, as the viewer polls it.
      const ids: string[] = (window as any).reportedIds = [], states: string[] = (window as any).observedStates = [];
      const snapshot = own.snapshot;
      own.snapshot = (name: string, value: any) => {
        if (name === 'snapshot') ids.push(JSON.parse(value.observation).id);
        snapshot(name, value);
      };
      const poll = setInterval(() => { const state = own.observe().state; states.push(state); if (state !== 'loading') clearInterval(poll); }, 0);
    }
    host.append(own.surface); (window as any).providerLoading = own.load();
  }, options);
}
const ready = (page: Page) => page.evaluate(() => (window as any).providerLoading);
const observation = (page: Page) => page.evaluate(() => (window as any).providerFrame.observe());
// The provider frame runs at ABEMA's own origin, so tests reach it through
// Playwright's frame handle rather than the parent's (refused) object access.
async function child(page: Page, owner = 'providerFrame') {
  const handle = await page.evaluateHandle(name => (window as any)[name].surface, owner);
  try { return (await handle.asElement()!.contentFrame())!; } finally { await handle.dispose(); }
}
// Native counts each frame reports through a test binding, kept per frame here.
// A binding reaches the test even when the frame is removed right afterwards;
// a window message from a removed frame can be dropped.
type Counts = { sessions: number; closed: number; updates: number };
let native = new Map<Frame, Counts>(), retired: Frame | undefined;
const counted = (frame: Frame) => native.get(frame);
const retain = async (page: Page, owner = 'providerFrame') => { retired = await child(page, owner); };
const retained = async (_page: Page) => retired && counted(retired);

test.beforeEach(async ({ page }) => {
  native = new Map(); retired = undefined;
  await page.exposeBinding('ownedNativeReport', ({ frame }, counts: Counts) => { native.set(frame, counts); });
  await page.addInitScript(() => {
    const counts = { sessions: 0, closed: 0, updates: 0 }; (window as any).providerNative = counts;
    const create = MediaKeys.prototype.createSession, update = MediaKeySession.prototype.update, play = HTMLMediaElement.prototype.play;
    MediaKeys.prototype.createSession = function(type) { const session = create.call(this, type); counts.sessions++;
      void session.closed.then(() => { counts.closed++; }); return session; };
    MediaKeySession.prototype.update = function(data) { counts.updates++; return update.call(this, data); };
    HTMLMediaElement.prototype.play = function() {
      if (window !== parent) { (window as any).nativePlays = ((window as any).nativePlays ?? 0) + 1;
        if ((window as any).blocked) return Promise.reject(new DOMException('Owned blocked', 'NotAllowedError')); }
      return play.call(this);
    };
    if (window !== parent) {
      const report = () => { void (window as any).ownedNativeReport({ ...counts }); };
      for (const key of ['sessions', 'closed', 'updates'] as const) {
        let value = counts[key];
        Object.defineProperty(counts, key, { enumerable: true, get: () => value, set: next => { value = next; report(); } });
      }
    }
  });
  await page.route('**/*', route => [origin, frameOrigin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
});
test.afterEach(async ({ page }) => { if (!page.isClosed()) await page.evaluate(async () => {
  for (const own of [(window as any).providerFrame, (window as any).secondaryProviderFrame]) try { await own?.dispose(); } catch {}
}); });

test('a fresh provider-bound encrypted fixture retains blocked Play, exposes honest unsupported commands and closes the actual CDM', async ({ page }) => {
  await create(page); expect(await ready(page)).toBe('completed');
  const frame = await child(page); await frame.evaluate(() => { (window as any).blocked = true; }); await retain(page);
  await page.evaluate(() => {
    const own = (window as any).providerFrame;
    const button = document.createElement('button'); button.textContent = 'Play provider fixture'; button.onclick = () => {
      (window as any).providerPlay = own.play();
    }; document.body.prepend(button);
  });
  await page.getByRole('button', { name: 'Play provider fixture' }).click();
  expect(await page.evaluate(() => (window as any).providerPlay)).toBe('blocked');
  expect(await frame.evaluate(() => (window as any).nativePlays)).toBe(1);
  expect(await retained(page)).toEqual({ sessions: 1, closed: 0, updates: 1 });
  await frame.evaluate(() => { (window as any).blocked = false; });
  await page.getByRole('button', { name: 'Play provider fixture' }).click(); expect(await page.evaluate(() => (window as any).providerPlay)).toBe('completed');
  await expect.poll(async () => (await observation(page)).mediaAdvanceMs).toBeGreaterThan(200);
  // Commands cross to the frame asynchronously; its next snapshot reflects them.
  const commands = await page.evaluate(async () => {
    const own = (window as any).providerFrame; own.pause(); own.setGain(0.4, false);
    const plan = own.relativePlan(1000n), seek = await own.seekRelative(1000n);
    const manual = own.setQualityPreferences({ video: { kind: 'video', codec: 'AVC', width: 640, height: 360 }, audio: null });
    return { plan, seek, manual };
  });
  await expect.poll(async () => (await observation(page)).quality.video.outcome).toBe('UNAVAILABLE');
  // The frame itself applied the commands, not just the app's pending view.
  await expect.poll(() => frame.evaluate(() => { const video = document.querySelector('video')!;
    return { volume: video.volume, muted: video.muted, paused: video.paused }; })).toEqual({ volume: 0.4, muted: false, paused: true });
  await expect.poll(() => page.evaluate(() => Object.keys((window as any).providerFrame.pending).length)).toBe(0);
  const unsupported = await observation(page);
  const auto = await page.evaluate(() => (window as any).providerFrame.setQualityPreferences({ video: null, audio: null }));
  await expect.poll(async () => (await observation(page)).quality.video.outcome).toBe('AUTO');
  await expect.poll(() => page.evaluate(() => Object.keys((window as any).providerFrame.pending).length)).toBe(0);
  const result = { ...commands, unsupported, auto, before: unsupported, after: await observation(page),
    freshCalls: await page.evaluate(() => (window as any).freshCalls),
    frameOnly: await page.evaluate(() => document.querySelectorAll('video').length === 0) &&
      await frame.evaluate(() => document.querySelectorAll('video').length === 1),
    // The provider origin cannot reach the app document or its globals.
    isolated: await frame.evaluate(() => [() => parent.document, () => (parent as any).providerFrame].every(read => {
      try { read(); return false; } catch { return true; } })) };
  expect(result.plan.outcome).toBe('unsupported'); expect(result.seek).toBe('unsupported'); expect(result.manual).toBe('unsupported');
  expect(result.before.seekable).toBe(false); expect(result.before.qualities).toEqual([]); expect(result.auto).toBe('completed');
  expect(result.unsupported.quality.video.outcome).toBe('UNAVAILABLE'); expect(result.after.quality.video.selectionPolicy).toBe('sdk-default-only');
  expect(result.after.volume).toBe(0.4); expect(result.after.muted).toBe(false); expect(result.after.paused).toBe(true);
  expect(result.freshCalls).toBe(1); expect(result.frameOnly).toBe(true); expect(result.isolated).toBe(true);
  expect(JSON.stringify(result)).not.toContain('PUBLIC_SYNTHETIC'); expect(JSON.stringify(result)).not.toContain('https://');
  await page.evaluate(() => (window as any).providerFrame.dispose());
  expect(await page.evaluate(() => (window as any).providerFrame.diagnostic())).toMatchObject({ cleanup: 'confirmed', sessionCreated: true,
    updateAccepted: true, sessionClosed: true, mediaKeysDetached: true, violation: false });
  await expect.poll(() => retained(page)).toEqual({ sessions: 1, closed: 1, updates: 1 });
  await expect(page.locator('iframe')).toHaveCount(0);
});

test('a frame document that never announces itself is refused soon after it loads', async ({ page }) => {
  await page.route('**/harness/abema-provider-frame.html?*', route => route.fulfill({ status: 404, contentType: 'text/html', body: '' }));
  const started = Date.now(); await create(page, { lifetimeMs: 60000 }); expect(await ready(page)).toBe('failed');
  expect(Date.now() - started).toBeLessThan(15000);
  expect(await page.evaluate(() => (window as any).providerNative.sessions)).toBe(0);
});

test('fresh preparation consumes the original parent budget; late packets cannot initialize a retired child', async ({ page }) => {
  await create(page, { lifetimeMs: 120, delayMs: 400 }); expect(await ready(page)).toBe('failed');
  expect(await page.evaluate(() => (window as any).freshAborted)).toBe(true);
  await page.evaluate(() => (window as any).providerFrame.dispose());
  await page.waitForTimeout(450);
  expect(await page.evaluate(() => ({ count: (window as any).freshCalls, state: (window as any).providerFrame.observe().state,
    frames: document.querySelectorAll('iframe').length }))).toEqual({ count: 1, state: 'disposed', frames: 0 });
});

test('a source preparation past the readiness deadline fails with preparation-timeout within the lifetime, as on Android', async ({ page }) => {
  await create(page, { lifetimeMs: 15000, delayMs: 3000, readinessMs: 300 }); expect(await ready(page)).toBe('failed');
  expect(await page.evaluate(() => ({ failure: (window as any).providerFrame.failure(), aborted: (window as any).freshAborted })))
    .toEqual({ failure: { stage: 'timeout', phase: 'source', reason: 'preparation-timeout' }, aborted: true });
});

test('the readiness deadline ends when the protected media starts preparing', async ({ page }) => {
  await create(page, { lifetimeMs: 15000, readinessMs: 2000 }); expect(await ready(page)).toBe('completed');
  await page.waitForTimeout(2200);
  expect(await page.evaluate(() => ({ failure: (window as any).providerFrame.failure(), state: (window as any).providerFrame.observe().state })))
    .toEqual({ failure: undefined, state: 'ready' });
});

// One large fake-clock jump also fires Shaka's connection and stall timeouts
// inside the child, aborting a segment request that is simply in flight.
// Advance in small steps with real time between them so local requests finish.
async function advance(page: Page, ms: number) {
  for (let left = ms; left > 0; left -= 1000) {
    await page.clock.fastForward(Math.min(1000, left));
    await page.waitForTimeout(20);
  }
}

const configured = (episodeId: string, item = 1) => ({ episodeId,
  sourceId: '00000000-0000-0000-0000-000000000001:00000000-0000-0000-0000-00000000000' + item });

test('normal selected frame keeps its actual temporary CDM after the setup limit and closes at provider expiry', async ({ page }) => {
  await page.clock.install();
  const app = configured('394-72_s10_p8530');
  await create(page, { app, expiryMs: 600000, lifetimeMs: 15000 }); expect(await ready(page)).toBe('completed');
  await retain(page);
  await advance(page, 121000);
  const value = await observation(page);
  expect(value.id).toBe(app.sourceId); expect(value.state).toBe('ready');
  expect(await retained(page)).toEqual({ sessions: 1, closed: 0, updates: 1 });
  await page.clock.fastForward(480000);
  await expect.poll(async () => (await observation(page)).state).toBe('failed');
  await page.evaluate(() => (window as any).providerFrame.dispose());
  expect(await page.evaluate(() => (window as any).providerFrame.diagnostic())).toMatchObject({ cleanup: 'confirmed', sessionCreated: true,
    updateAccepted: true, sessionClosed: true, mediaKeysDetached: true });
  await expect.poll(() => retained(page)).toEqual({ sessions: 1, closed: 1, updates: 1 });
});

// #1227: the app checks every observation against its own source. The frame
// learns that source only from initialize, so it reports nothing before then
// and the app may observe a starting feed at any moment.
for (const mode of ['live', 'replay'] as const) test(`a ${mode} frame observed throughout its start reports only the app's source`, async ({ page }) => {
  const app = configured('394-72_s10_p8530', 3);
  await create(page, mode === 'live' ? { live: { channelId: 'abema-news', sourceId: app.sourceId }, watch: true } :
    { app, expiryMs: 600000, watch: true });
  expect(await ready(page)).toBe('completed');
  const value = await observation(page);
  expect(value.id).toBe(app.sourceId); expect(value.state).toBe('ready');
  const watched = await page.evaluate(() => {
    const ids: string[] = (window as any).reportedIds, states: string[] = (window as any).observedStates;
    return { ids: [...new Set(ids)], reports: ids.length > 0, polled: states.filter(state => state === 'loading').length > 1,
      failed: states.includes('failed') };
  });
  expect(watched).toEqual({ ids: [app.sourceId], reports: true, polled: true, failed: false });
  await page.evaluate(() => (window as any).providerFrame.dispose());
  expect(await page.evaluate(() => (window as any).providerFrame.diagnostic().cleanup)).toBe('confirmed');
});

// #1855: a configured replay seeks its whole presentation with the shared
// core's plans, as Android's replays do. The app plans on a fresh observation
// and the frame performs the seek; its single license exchange is unchanged.
test('a configured replay seeks with the core\'s plans and keeps its one license exchange', async ({ page }) => {
  await create(page, { app: configured('394-72_s10_p8530'), expiryMs: 600000 }); expect(await ready(page)).toBe('completed');
  await retain(page);
  expect(await page.evaluate(() => (window as any).providerFrame.play())).toBe('completed');
  await expect.poll(async () => (await observation(page)).mediaAdvanceMs).toBeGreaterThan(200);
  await page.evaluate(() => (window as any).providerFrame.pause());
  await expect.poll(async () => { const value = await observation(page); return value.paused && !value.seeking; }).toBe(true);
  const before = await observation(page);
  expect(before).toMatchObject({ seekable: true, live: false, windowStartMs: 0 });
  expect(before.durationMs).toBeGreaterThan(before.positionMs + 2000);
  const forward = await page.evaluate(async () => {
    const own = (window as any).providerFrame; let accepted = 0;
    const plan = own.relativePlan(2000n), result = await own.seekRelative(2000n, true, () => { accepted++; });
    return { plan: plan.outcome, result, accepted };
  });
  expect(forward).toEqual({ plan: 'requested', result: 'completed', accepted: 1 });
  await expect.poll(async () => (await observation(page)).positionMs).toBeGreaterThan(before.positionMs + 1500);
  expect((await observation(page)).positionMs).toBeLessThan(before.positionMs + 2500);
  // A step past the start is clamped there, unless the whole step is required.
  const back = await page.evaluate(async () => {
    const own = (window as any).providerFrame;
    return { whole: await own.seekRelative(-3600000n, true), clamped: own.relativePlan(-3600000n).outcome, result: await own.seekRelative(-3600000n) };
  });
  expect(back).toEqual({ whole: 'outside-window', clamped: 'clamped', result: 'completed' });
  await expect.poll(async () => (await observation(page)).positionMs).toBeLessThan(500);
  // The frame refuses a target outside its presentation, whatever the app asks.
  const frame = await child(page);
  expect(await frame.evaluate(async () => (window as any).abemaProviderFrame.seekTo(JSON.stringify({ seconds: 1e9, toleranceMs: 100 }))))
    .toEqual({ result: 'invalid', dispatched: false });
  expect(await retained(page)).toEqual({ sessions: 1, closed: 0, updates: 1 });
  await page.evaluate(() => (window as any).providerFrame.dispose());
  expect(await page.evaluate(() => (window as any).providerFrame.diagnostic())).toMatchObject({ cleanup: 'confirmed', sessionCreated: true,
    updateAccepted: true, sessionClosed: true, mediaKeysDetached: true, violation: false });
  await expect.poll(() => retained(page)).toEqual({ sessions: 1, closed: 1, updates: 1 });
});

// The frame's copy of the core's command seek rule answers as the core does.
test('the written-out command seek rule matches the core and refuses a malformed table', async ({ page }) => {
  await page.goto('./');
  const result = await page.evaluate(async () => {
    const { commandSeekCore, commandSeekTable } = await import('/harness/src/player-commands.ts');
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default();
    const table = commandSeekTable(core), copy = commandSeekCore(JSON.parse(JSON.stringify(table)));
    const reports = [false, true].flatMap(first => [false, true].flatMap(second => [{ kind: 'seeked', settled: first, landed: second },
      { kind: 'gapJumped', landed: first, seekingSeen: second }]));
    let mismatches = 0;
    for (let reissues = 0; reissues <= 100; reissues++) for (const report of reports)
      if (copy.commandSeekStep(reissues, report as never) !== core.commandSeekStep(reissues, report as never)) mismatches++;
    const refusals = [{ ...table, steps: table.steps + '/cfrwcfrw' }, { ...table, steps: 'cfwwcfwx' }, { ...table, settleMs: 0 },
      { ...table, extra: 1 }, { settleMs: table.settleMs, steps: [table.steps] }].map(value => {
      try { commandSeekCore(value); return false; } catch { return true; } });
    return { mismatches, settle: copy.playbackLimits().seekSettleMs === core.playbackLimits().seekSettleMs, refusals };
  });
  expect(result).toEqual({ mismatches: 0, settle: true, refusals: [true, true, true, true, true] });
});

test('a live channel frame stays unseekable until it has a window (#974)', async ({ page }) => {
  const app = configured('394-72_s10_p8530');
  await create(page, { live: { channelId: 'abema-news', sourceId: app.sourceId } }); expect(await ready(page)).toBe('completed');
  expect(await page.evaluate(() => (window as any).providerFrame.play())).toBe('completed');
  await expect.poll(async () => (await observation(page)).mediaAdvanceMs).toBeGreaterThan(200);
  const result = await page.evaluate(async () => {
    const own = (window as any).providerFrame;
    return { seekable: own.observe().seekable, plan: own.relativePlan(1000n).outcome, seek: await own.seekRelative(1000n) };
  });
  expect(result).toEqual({ seekable: false, plan: 'unsupported', seek: 'unsupported' });
  await page.evaluate(() => (window as any).providerFrame.dispose());
  expect(await page.evaluate(() => (window as any).providerFrame.diagnostic().cleanup)).toBe('confirmed');
});

// #1855: an ended broadcast slot plays its static catch-up, which seeks like
// a replay, as on Android.
test('an ended slot\'s static catch-up seeks like a replay (#1855)', async ({ page }) => {
  const app = configured('394-72_s10_p8530');
  await create(page, { live: { channelId: 'abema-news', sourceId: app.sourceId, slotId: 'PUBLIC_SYNTHETIC_SLOT' }, expiryMs: 600000 });
  expect(await ready(page)).toBe('completed');
  await retain(page);
  expect(await page.evaluate(() => (window as any).providerFrame.play())).toBe('completed');
  await expect.poll(async () => (await observation(page)).mediaAdvanceMs).toBeGreaterThan(200);
  expect(await observation(page)).toMatchObject({ state: 'ready', live: false, seekable: true, windowStartMs: 0 });
  const result = await page.evaluate(async () => {
    const own = (window as any).providerFrame;
    let accepted = 0;
    const plan = own.relativePlan(2000n).outcome, seek = await own.seekRelative(2000n, false, () => { accepted++; });
    return { plan, seek, accepted };
  });
  expect(result).toEqual({ plan: 'requested', seek: 'completed', accepted: 1 });
  expect(await retained(page)).toEqual({ sessions: 1, closed: 0, updates: 1 });
  await page.evaluate(() => (window as any).providerFrame.dispose());
  expect(await page.evaluate(() => (window as any).providerFrame.diagnostic())).toMatchObject({ cleanup: 'confirmed', violation: false });
  await expect.poll(() => retained(page)).toEqual({ sessions: 1, closed: 1, updates: 1 });
});

// #974: an owned ClearKey live window for a live channel's rewind buffer: the
// encrypted fixture's six 2 s segments served as a dynamic manifest that
// lists only the newest four available, from its first request on. A
// segment the manifest no longer lists is refused, as a provider's CDN may.
// With `split`, the segments from that one on are a second period (#1885), as
// a provider's next programme or advertisement break, each period in its own
// time from its first segment's start; a period none of whose segments are
// listed is left out, as the provider drops it.
const LIVE_KID = '00112233-4455-6677-8899-aabbccddeeff';
const audioStart = (segment: number) => segment === 1 ? 0 : 95232 + (segment - 2) * 96256;
const audioEnd = (segment: number) => (95232 + (segment - 1) * 96256) / 48000;
async function liveWindow(page: Page, listed = 4, aheadMs = 8100, split?: number) {
  const network = { requests: new Map<string, number>(), refused: [] as string[], manifests: 0, periods: [] as string[] };
  let astMs: number | undefined;
  const available = () => {
    const elapsed = (Date.now() - astMs!) / 1000;
    const segments = [1, 2, 3, 4, 5, 6].filter(segment => segment * 2 <= elapsed && audioEnd(segment) <= elapsed);
    return segments.slice(-listed);
  };
  await page.route('**/harness/media/encrypted/manifest.mpd', route => {
    astMs ??= Date.now() - aheadMs; network.manifests++;
    const segments = available();
    const groups = split === undefined ? [{ id: 'p0', from: 1, segments }] : [{ id: 'p0', from: 1, segments: segments.filter(segment => segment < split) },
      { id: 'p1', from: split, segments: segments.filter(segment => segment >= split) }].filter(group => group.segments.length);
    if (!groups.length) groups.push({ id: 'p0', from: 1, segments: [] });
    network.periods = groups.map(group => group.id);
    const protection = `<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" cenc:default_KID="${LIVE_KID}"/>`;
    const periods = groups.map(({ id, from, segments }) => {
      const first = segments[0] ?? from;
      const video = segments.length ? `<S t="${(first - 1) * 24576}" d="24576" r="${segments.length - 1}"/>` : '';
      const audio = segments.map(segment => `<S t="${audioStart(segment)}" d="${segment === 1 ? 95232 : 96256}"/>`).join('');
      const template = (timescale: number, timeline: string, offset: number) => `<SegmentTemplate timescale="${timescale}" initialization="init-stream$RepresentationID$.m4s" ` +
        `media="chunk-stream$RepresentationID$-$Number%05d$.m4s" startNumber="${first}"${offset ? ` presentationTimeOffset="${offset}"` : ''}>` +
        `<SegmentTimeline>${timeline}</SegmentTimeline></SegmentTemplate>`;
      return `<Period id="${id}" start="PT${(from - 1) * 2}S">` +
        `<AdaptationSet id="0" contentType="video" segmentAlignment="true" maxWidth="640" maxHeight="360">${protection}` +
        `<Representation id="0" mimeType="video/mp4" codecs="avc1.42c01e" bandwidth="358514" width="640" height="360">${template(12288, video, (from - 1) * 24576)}</Representation></AdaptationSet>` +
        `<AdaptationSet id="1" contentType="audio" segmentAlignment="true">${protection}` +
        `<Representation id="1" mimeType="audio/mp4" codecs="mp4a.40.2" bandwidth="20196" audioSamplingRate="48000">${template(48000, audio, audioStart(from))}</Representation></AdaptationSet>` +
        '</Period>';
    });
    const body = '<?xml version="1.0" encoding="utf-8"?>' +
      '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013" profiles="urn:mpeg:dash:profile:isoff-live:2011" type="dynamic" ' +
      `availabilityStartTime="${new Date(astMs).toISOString()}" publishTime="${new Date().toISOString()}" minimumUpdatePeriod="PT1S" ` +
      `timeShiftBufferDepth="PT${listed * 2}S" maxSegmentDuration="PT2.1S" minBufferTime="PT2S" suggestedPresentationDelay="PT3S">` +
      periods.join('') + '</MPD>';
    return route.fulfill({ status: 200, contentType: 'application/dash+xml', headers: { 'Cache-Control': 'no-store' }, body });
  });
  await page.route('**/harness/media/encrypted/chunk-stream*', route => {
    const name = new URL(route.request().url()).pathname.split('/').pop()!, segment = Number(name.slice(-9, -4));
    network.requests.set(name, (network.requests.get(name) ?? 0) + 1);
    if (astMs === undefined || !available().includes(segment)) { network.refused.push(name); return route.fulfill({ status: 404 }); }
    return route.continue();
  });
  return { network, elapsedMs: () => astMs === undefined ? 0 : Date.now() - astMs };
}

test('a live channel keeps its rewind buffer and seeks into media its window dropped (#974)', async ({ page }) => {
  const app = configured('394-72_s10_p8530'), live = await liveWindow(page);
  await create(page, { live: { channelId: 'abema-news', sourceId: app.sourceId }, lifetimeMs: 60000 });
  expect(await ready(page)).toBe('completed');
  await retain(page);
  expect(await page.evaluate(() => (window as any).providerFrame.play())).toBe('completed');
  await expect.poll(async () => (await observation(page)).mediaAdvanceMs).toBeGreaterThan(200);
  const start = await observation(page);
  expect(start).toMatchObject({ live: true, seekable: true });
  // The player started near live, after the first two segments; the buffer
  // recorded the first while the manifest listed it.
  expect(start.windowStartMs).toBeLessThan(100);
  expect(start.positionMs).toBeGreaterThan(4000);
  // Once the provider's window has passed it, the window still starts there.
  // The first segment leaves the manifest at 10 s; a refresh follows.
  await expect.poll(() => live.elapsedMs(), { timeout: 15000 }).toBeGreaterThan(11200);
  const passed = await observation(page);
  expect(passed).toMatchObject({ live: true, seekable: true, state: 'ready' });
  expect(passed.windowStartMs).toBeLessThan(100);
  expect(passed.durationMs).toBeGreaterThan(6000);
  const frame = await child(page);
  const held = await frame.evaluate(() => (window as any).abemaLiveRewind());
  expect(held.bodies).toBeGreaterThanOrEqual(8);
  expect(held.recorded).toBeGreaterThanOrEqual(1);
  // A step back past the window is clamped to its start, and plays from the
  // held media alone.
  const back = await page.evaluate(async () => {
    const own = (window as any).providerFrame; let accepted = 0;
    return { plan: own.relativePlan(-60000n).outcome, result: await own.seekRelative(-60000n, false, () => { accepted++; }), accepted };
  });
  expect(back).toEqual({ plan: 'clamped', result: 'completed', accepted: 1 });
  await expect.poll(async () => (await observation(page)).positionMs, { timeout: 10000 }).toBeGreaterThan(1000);
  const after = await observation(page);
  expect(after.state).toBe('ready');
  expect(after.positionMs).toBeLessThan(5000);
  // Segments crossed the network only while the manifest listed them; the
  // first, which the player only asked for once it had left the manifest,
  // only once, to be recorded.
  expect(live.network.refused).toEqual([]);
  expect(live.network.requests.get('chunk-stream0-00001.m4s')).toBe(1);
  // Back to live returns to the window's end.
  expect(await page.evaluate(() => (window as any).providerFrame.seekLiveDefault())).toBe('completed');
  await expect.poll(async () => { const value = await observation(page); return value.defaultPositionMs! - value.positionMs!; }).toBeLessThan(1500);
  expect(await retained(page)).toEqual({ sessions: 1, closed: 0, updates: 1 });
  await page.evaluate(() => (window as any).providerFrame.dispose());
  expect(await page.evaluate(() => (window as any).providerFrame.diagnostic())).toMatchObject({ cleanup: 'confirmed', sessionCreated: true,
    updateAccepted: true, sessionClosed: true, mediaKeysDetached: true, violation: false });
  await expect.poll(() => retained(page)).toEqual({ sessions: 1, closed: 1, updates: 1 });
});

// #1891: a refresh first lists a new encrypted period, as a provider's next
// programme after the one playing. It joins the playing one with the same
// ClearKey entry and plays on with the one licence exchange.
test('a live channel plays into an encrypted period a refresh first lists (#1891)', async ({ page }) => {
  const app = configured('394-72_s10_p8530'), live = await liveWindow(page, 4, 8100, 5);
  await create(page, { live: { channelId: 'abema-news', sourceId: app.sourceId }, lifetimeMs: 60000 });
  expect(await ready(page)).toBe('completed');
  await retain(page);
  expect(await page.evaluate(() => (window as any).providerFrame.play())).toBe('completed');
  await expect.poll(async () => (await observation(page)).mediaAdvanceMs).toBeGreaterThan(200);
  // The first manifest lists only the first period; the fifth segment, the
  // second's first, is listed from 10 s on.
  expect(live.network.periods).toEqual(['p0']);
  await expect.poll(() => live.network.periods, { timeout: 15000 }).toEqual(['p0', 'p1']);
  const listed = live.network.manifests;
  await expect.poll(() => live.network.manifests, { timeout: 10000 }).toBeGreaterThan(listed);
  // The player crosses into the new period and plays on in it.
  await expect.poll(async () => (await observation(page)).positionMs, { timeout: 15000 }).toBeGreaterThan(10500);
  expect((await observation(page)).state).toBe('ready');
  expect(live.network.refused).toEqual([]);
  for (const track of [0, 1]) expect(live.network.requests.get(`chunk-stream${track}-00005.m4s`)).toBe(1);
  expect(await retained(page)).toEqual({ sessions: 1, closed: 0, updates: 1 });
  await page.evaluate(() => (window as any).providerFrame.dispose());
  expect(await page.evaluate(() => (window as any).providerFrame.diagnostic())).toMatchObject({ cleanup: 'confirmed', sessionCreated: true,
    updateAccepted: true, sessionClosed: true, mediaKeysDetached: true, violation: false });
  await expect.poll(() => retained(page)).toEqual({ sessions: 1, closed: 1, updates: 1 });
});

// #1891: a replay's encrypted periods, all listed by its one manifest, as a
// programme with an advertisement break: the encrypted fixture's segments
// from `split` on are a second period, each in its own time.
test('a replay plays across its encrypted periods with its one license exchange (#1891)', async ({ page }) => {
  const split = 4;
  await page.route('**/harness/media/encrypted/manifest.mpd', route => {
    const protection = `<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc" cenc:default_KID="${LIVE_KID}"/>`;
    const periods = [[1, split - 1], [split, 6]].map(([from, to], index) => {
      const video = `<S t="${(from - 1) * 24576}" d="24576" r="${to - from}"/>`;
      const audio = Array.from({ length: to - from + 1 }, (_, offset) => from + offset)
        .map(segment => `<S t="${audioStart(segment)}" d="${segment === 1 ? 95232 : 96256}"/>`).join('');
      const template = (timescale: number, timeline: string, offset: number) => `<SegmentTemplate timescale="${timescale}" initialization="init-stream$RepresentationID$.m4s" ` +
        `media="chunk-stream$RepresentationID$-$Number%05d$.m4s" startNumber="${from}"${offset ? ` presentationTimeOffset="${offset}"` : ''}>` +
        `<SegmentTimeline>${timeline}</SegmentTimeline></SegmentTemplate>`;
      return `<Period id="p${index}" start="PT${(from - 1) * 2}S">` +
        `<AdaptationSet id="0" contentType="video" segmentAlignment="true" maxWidth="640" maxHeight="360">${protection}` +
        `<Representation id="0" mimeType="video/mp4" codecs="avc1.42c01e" bandwidth="358514" width="640" height="360">${template(12288, video, (from - 1) * 24576)}</Representation></AdaptationSet>` +
        `<AdaptationSet id="1" contentType="audio" segmentAlignment="true">${protection}` +
        `<Representation id="1" mimeType="audio/mp4" codecs="mp4a.40.2" bandwidth="20196" audioSamplingRate="48000">${template(48000, audio, audioStart(from))}</Representation></AdaptationSet>` +
        '</Period>';
    });
    const body = '<?xml version="1.0" encoding="utf-8"?>' +
      '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013" profiles="urn:mpeg:dash:profile:isoff-live:2011" type="static" ' +
      'mediaPresentationDuration="PT12S" maxSegmentDuration="PT2.1S" minBufferTime="PT2S">' + periods.join('') + '</MPD>';
    return route.fulfill({ status: 200, contentType: 'application/dash+xml', headers: { 'Cache-Control': 'no-store' }, body });
  });
  await create(page, { app: configured('394-72_s10_p8530'), expiryMs: 600000 }); expect(await ready(page)).toBe('completed');
  await retain(page);
  expect(await page.evaluate(() => (window as any).providerFrame.play())).toBe('completed');
  await expect.poll(async () => (await observation(page)).positionMs, { timeout: 15000 }).toBeGreaterThan((split - 1) * 2000 + 1000);
  expect(await observation(page)).toMatchObject({ state: 'ready', live: false, seekable: true });
  expect(await retained(page)).toEqual({ sessions: 1, closed: 0, updates: 1 });
  await page.evaluate(() => (window as any).providerFrame.dispose());
  expect(await page.evaluate(() => (window as any).providerFrame.diagnostic())).toMatchObject({ cleanup: 'confirmed', sessionCreated: true,
    updateAccepted: true, sessionClosed: true, mediaKeysDetached: true, violation: false });
  await expect.poll(() => retained(page)).toEqual({ sessions: 1, closed: 1, updates: 1 });
});

// #1885: the provider drops a period once the window has passed it, as ABEMA
// drops a passed advertisement break; the buffer keeps it while it holds all
// of its media, as Android does (#722), and the feed rewinds across it. Both
// periods are listed from the first manifest on.
test('a live channel keeps a period its manifest dropped and rewinds across it (#1885)', async ({ page }) => {
  const app = configured('394-72_s10_p8530'), live = await liveWindow(page, 3, 8100, 4);
  await create(page, { live: { channelId: 'abema-news', sourceId: app.sourceId }, lifetimeMs: 60000 });
  expect(await ready(page)).toBe('completed');
  await retain(page);
  expect(await page.evaluate(() => (window as any).providerFrame.play())).toBe('completed');
  await expect.poll(async () => (await observation(page)).mediaAdvanceMs).toBeGreaterThan(200);
  // The first manifest lists the second and third segments in the first
  // period and the fourth in the second; the player started in the third.
  expect(live.network.periods).toEqual(['p0', 'p1']);
  const start = await observation(page);
  expect(start).toMatchObject({ live: true, seekable: true });
  expect(start.windowStartMs).toBeGreaterThan(1900);
  expect(start.windowStartMs).toBeLessThan(2100);
  // The first period leaves the manifest at 12 s, when the sixth segment is
  // listed; a refresh follows. The window still starts with it.
  await expect.poll(() => live.network.periods, { timeout: 15000 }).toEqual(['p1']);
  const dropped = live.network.manifests;
  await expect.poll(() => live.network.manifests, { timeout: 10000 }).toBeGreaterThan(dropped);
  const passed = await observation(page);
  expect(passed).toMatchObject({ live: true, seekable: true, state: 'ready' });
  expect(passed.windowStartMs).toBeGreaterThan(1900);
  expect(passed.windowStartMs).toBeLessThan(2100);
  // A step back past the window is clamped to its start in the dropped
  // period, and plays from the held media into the next.
  const back = await page.evaluate(async () => {
    const own = (window as any).providerFrame; let accepted = 0;
    return { plan: own.relativePlan(-60000n).outcome, result: await own.seekRelative(-60000n, false, () => { accepted++; }), accepted };
  });
  expect(back).toEqual({ plan: 'clamped', result: 'completed', accepted: 1 });
  await expect.poll(async () => (await observation(page)).positionMs, { timeout: 10000 }).toBeGreaterThan(3000);
  expect((await observation(page)).positionMs).toBeLessThan(6000);
  await expect.poll(async () => (await observation(page)).positionMs, { timeout: 10000 }).toBeGreaterThan(7000);
  expect((await observation(page)).state).toBe('ready');
  // The dropped period's segments crossed the network only while the
  // manifest listed them, once each.
  expect(live.network.refused).toEqual([]);
  for (const track of [0, 1]) for (const segment of [2, 3]) expect(live.network.requests.get(`chunk-stream${track}-0000${segment}.m4s`)).toBe(1);
  expect(await retained(page)).toEqual({ sessions: 1, closed: 0, updates: 1 });
  await page.evaluate(() => (window as any).providerFrame.dispose());
  expect(await page.evaluate(() => (window as any).providerFrame.diagnostic())).toMatchObject({ cleanup: 'confirmed', sessionCreated: true,
    updateAccepted: true, sessionClosed: true, mediaKeysDetached: true, violation: false });
  await expect.poll(() => retained(page)).toEqual({ sessions: 1, closed: 1, updates: 1 });
});

// #722: Android retries a live feed's I/O failure soon after a DASH period
// boundary, from its player's evidence. The frame records when its live
// stream crossed one (here its playhead, from the first period into the
// second, before any refresh changes the periods) and reports its player's
// error as plain numbers; the app reads them with the core into the
// failure's category and the retry burst's evidence. A stream of one period
// never crosses one. A segment the player cannot use (the audio track's in
// place of the video's) is a media error: the player's, not the media
// source's.
for (const split of [4, undefined]) test(`a live channel's player failure reports ${split ? 'its period boundary' : 'no period boundary in one period'} and the core's reading of its error (#722)`, async ({ page }) => {
  const app = configured('394-72_s10_p8530'), live = await liveWindow(page, 6, 8100, split);
  await page.route('**/harness/media/encrypted/chunk-stream0-00006.m4s', async route => {
    live.network.requests.set('chunk-stream0-00006.m4s', (live.network.requests.get('chunk-stream0-00006.m4s') ?? 0) + 1);
    const audio = await route.fetch({ url: route.request().url().replace('chunk-stream0-', 'chunk-stream1-') });
    return route.fulfill({ status: 200, contentType: 'video/mp4', body: await audio.body() });
  });
  await create(page, { live: { channelId: 'abema-news', sourceId: app.sourceId }, lifetimeMs: 60000 });
  expect(await ready(page)).toBe('completed');
  expect(await page.evaluate(() => (window as any).providerFrame.failureEvidence())).toBeUndefined();
  expect(await page.evaluate(() => (window as any).providerFrame.play())).toBe('completed');
  await expect.poll(async () => (await observation(page)).state, { timeout: 20000 }).toBe('failed');
  expect(live.network.requests.get('chunk-stream0-00006.m4s')).toBeGreaterThanOrEqual(1);
  // The periods listed never changed: a boundary is the playhead's.
  expect(live.network.periods).toEqual(split ? ['p0', 'p1'] : ['p0']);
  const failed = await page.evaluate(() => { const own = (window as any).providerFrame; return { failure: own.failure(), evidence: own.failureEvidence() }; });
  expect(failed.failure).toEqual({ stage: 'media', phase: 'media', reason: 'player-failed', playerCategory: 'unspecified' });
  expect(failed.evidence.playerFailure).toEqual({ category: 'unspecified', sourceError: false, manifestStale: false });
  if (!split) expect(failed.evidence.periodBoundaryAgeMs).toBeNull();
  else {
    expect(failed.evidence.periodBoundaryAgeMs).toBeGreaterThanOrEqual(0);
    expect(failed.evidence.periodBoundaryAgeMs).toBeLessThan(10000);
  }
});

test('normal expected episode rejects a substituted or late fresh source before a child/CDM can exist', async ({ page }) => {
  await create(page, { app: configured('394-72_s10_p8530'), packetEpisode: '394-72_s10_p8529', expiryMs: 600000 });
  expect(await ready(page)).toBe('failed');
  expect(await page.evaluate(() => (window as any).providerNative.sessions)).toBe(0);
  await page.evaluate(() => (window as any).providerFrame.dispose());
  await create(page, { app: configured('394-72_s10_p8530'), lifetimeMs: 100, delayMs: 300, expiryMs: 600000 });
  expect(await ready(page)).toBe('failed'); await page.waitForTimeout(350);
  expect(await page.evaluate(() => (window as any).providerNative.sessions)).toBe(0);
});

test('a normal completed packet cannot be adopted again by a later source attempt', async ({ page }) => {
  const app = configured('394-72_s10_p8530');
  await create(page, { app, expiryMs: 600000 }); expect(await ready(page)).toBe('completed');
  const original = await child(page);
  const result = await page.evaluate(async app => {
    const { AbemaProviderFrame } = await import('/harness/src/abema-provider-frame.ts');
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default();
    const previous = (window as any).providerFrame, cached = (window as any).lastSyntheticFresh;
    await previous.dispose();
    const own = (window as any).providerFrame = new AbemaProviderFrame({ id: app.sourceId, kind: 'provider' }, core, () => {},
      async () => cached, { scope: { mode: 'app', ...app }, ownedFixture: true });
    document.body.append(own.surface); const loaded = await own.load(); await own.dispose();
    return { loaded, freshParentSessions: (window as any).providerNative.sessions };
  }, app);
  expect(result).toEqual({ loaded: 'failed', freshParentSessions: 0 });
  await expect.poll(() => counted(original)).toEqual({ sessions: 1, closed: 1, updates: 1 });
});

test('normal child receives the original validated source even if a retained caller object changes during document load', async ({ page }) => {
  await page.goto('./');
  await page.evaluate(() => {
    (window as any).freshMutated = false;
    const stringify = JSON.stringify;
    JSON.stringify = function(value: any, ...rest: any[]) {
      if (value?.source?.kind === 'provider' && value?.packet?.request?.mediaToken === 'PUBLIC_SYNTHETIC_TOKEN')
        (window as any).originalPacketSent = (window as any).freshMutated && value.packet.request.uri.includes('/manifest.mpd?') &&
          value.packet.request.advertisement.uri.endsWith('/manifest.mpd');
      return (stringify as any).call(this, value, ...rest);
    } as typeof JSON.stringify;
  });
  await page.route('**/harness/abema-app-player.html?*', async route => {
    await page.waitForFunction(() => (window as any).freshMutated === true); await route.continue();
  });
  await create(page, { app: configured('394-72_s10_p8530'), expiryMs: 600000, navigate: false, mutateAfterBinding: true });
  expect(await ready(page)).toBe('completed');
  expect(await page.evaluate(() => (window as any).originalPacketSent)).toBe(true);
});

for (const reason of ['abort', 'current']) test('normal ' + reason + ' retires only its own loaded feed and confirms actual CDM closure', async ({ page }) => {
  await create(page, { app: configured('394-72_s10_p8529'), expiryMs: 600000, ownership: true }); expect(await ready(page)).toBe('completed');
  await page.evaluate(() => { (window as any).secondaryProviderFrame = (window as any).providerFrame; });
  await create(page, { app: configured('394-72_s10_p8530', 2), expiryMs: 600000, ownership: true, navigate: false }); expect(await ready(page)).toBe('completed');
  await retain(page);
  await page.evaluate(kind => {
    if (kind === 'abort') (window as any).frameOwner.signal.abort(); else (window as any).frameOwner.current = false;
  }, reason);
  expect((await observation(page)).state).toBe('failed');
  expect(await page.evaluate(() => (window as any).secondaryProviderFrame.observe().state)).toBe('ready');
  await page.evaluate(() => (window as any).providerFrame.dispose());
  await expect.poll(() => retained(page)).toEqual({ sessions: 1, closed: 1, updates: 1 });
  expect(await page.evaluate(() => (window as any).providerFrame.diagnostic().cleanup)).toBe('confirmed');
});

test('host original source cap tightens parent budget and expires a blocked session without a second exchange', async ({ page }) => {
  await create(page, { lifetimeMs: 15000, hostBudgetMs: 2500, delayMs: 150 }); expect(await ready(page)).toBe('completed');
  await (await child(page)).evaluate(() => { (window as any).blocked = true; }); await retain(page);
  expect(await page.evaluate(() => (window as any).providerFrame.play())).toBe('blocked');
  await expect.poll(async () => (await observation(page)).state).toBe('failed');
  await page.evaluate(() => (window as any).providerFrame.dispose());
  await expect.poll(() => retained(page)).toEqual({ sessions: 1, closed: 1, updates: 1 });
  expect(await page.evaluate(() => (window as any).freshCalls)).toBe(1);
});

test('initial blank replacement adds no Back layer or private query fields', async ({ page }) => {
  await page.goto('./?prior=one'); await create(page); expect(await ready(page)).toBe('completed');
  const url = (await child(page)).url();
  const parsed = new URL(url); expect(parsed.origin).toBe(frameOrigin); expect([...parsed.searchParams.keys()].sort()).toEqual(['mediaOrigin', 'owned']);
  expect(parsed.searchParams.get('mediaOrigin')).toBe('https://ds-vod-abematv.akamaized.net'); expect(url).not.toContain('TOKEN');
  await page.goBack({ waitUntil: 'commit' }); await expect(page).toHaveURL(/prior=one$/);
});

for (const mode of ['close', 'detach'] as const) test(`uncertain native ${mode} remains a sticky iframe replacement barrier`, async ({ page }) => {
  if (mode === 'close') await page.addInitScript(() => {
    const close = MediaKeySession.prototype.close;
    MediaKeySession.prototype.close = function() { return close.call(this).then(() => { throw Error('Owned close refusal'); }); };
  });
  await create(page); expect(await ready(page)).toBe('completed');
  if (mode === 'detach') await (await child(page)).evaluate(() => {
    const video = document.querySelector('video') as any, set = video.setMediaKeys.bind(video);
    video.setMediaKeys = (keys: MediaKeys | null) => keys === null ? Promise.reject(Error('Owned detach refusal')) : set(keys);
  });
  const result = await page.evaluate(async () => {
    const own = (window as any).providerFrame, first = own.dispose(), second = own.dispose();
    return { same: first === second, outcomes: await Promise.all([first, second].map(value => value.then(() => 'confirmed', () => 'unconfirmed'))),
      retained: own.surface.isConnected, diagnostic: own.diagnostic() };
  });
  expect(result.same).toBe(true); expect(result.outcomes).toEqual(['unconfirmed', 'unconfirmed']); expect(result.retained).toBe(true);
  expect(result.diagnostic.cleanup).toBe('unconfirmed'); expect(result.diagnostic.sessionClosed).toBe(mode === 'detach');
  if (mode === 'detach') expect(result.diagnostic.mediaKeysDetached).toBe(false);
});

test('a nonce cannot be reused across independent provider frames and fixture guards stay distinct', async ({ page }) => {
  await create(page); expect(await ready(page)).toBe('completed');
  const result = await page.evaluate(async () => {
    const own = (window as any).providerFrame, packet = (window as any).lastSyntheticFresh;
    const { AbemaProviderFrame } = await import('/harness/src/abema-provider-frame.ts');
    const duplicate = new AbemaProviderFrame({ id: 'abema-replay-394-72_s10_p8529', kind: 'provider-diagnostic' }, {} as any,
      () => {}, async () => packet, { ownedFixture: true }); document.body.append(duplicate.surface);
    const result = await duplicate.load(); await duplicate.dispose();
    let fixtureRefused = false;
    try { new AbemaProviderFrame({ id: 'owned-encrypted-dash', kind: 'fixture' } as any, {} as any, () => {}, async () => packet); }
    catch { fixtureRefused = true; }
    return { result, fixtureRefused, original: own.observe().state };
  });
  expect(result).toEqual({ result: 'failed', fixtureRefused: true, original: 'ready' });
});

test('actual pinned loader verifies all five assets, skips entry/autocreate and exposes only the unchanged synthetic interface proof', async ({ page }) => {
  test.skip(!process.env.TACHIAI_ABEMA_PUBLIC_RUNTIME, 'Requires already verified public runtime assets; never downloads them.');
  await create(page, { owned: false }); expect(await ready(page)).toBe('failed'); const frame = await child(page);
  const result = { ...await frame.evaluate(() => {
    const child = window as any;
    return { interfaces: child.__ownedPinnedInspection, chunks: child.__LOADABLE_LOADED_CHUNKS__?.length,
      skipAutoCreate: child.dashjs?.skipAutoCreate, frames: child.providerNative };
  }), diagnostic: await page.evaluate(() => (window as any).providerFrame.diagnostic()) };
  expect(result.interfaces).toEqual({ helper: true, utilities: true, factory: true, serializer: true });
  expect(result.chunks).toBe(5); expect(result.skipAutoCreate).toBe(true); expect(result.frames.sessions).toBe(0);
  expect(result.diagnostic.violation).toBe(false);
});

test('independent fresh leases admit duplicate ABEMA selections in separate CDM realms', async ({ page }) => {
  await create(page); expect(await ready(page)).toBe('completed');
  const load = await page.evaluate(async () => {
    const { AbemaProviderFrame } = await import('/harness/src/abema-provider-frame.ts');
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default();
    const second = (window as any).secondaryProviderFrame = new AbemaProviderFrame({ id: 'abema-replay-394-72_s10_p8529', kind: 'provider-diagnostic' },
      core, () => {}, async () => {
        const value = structuredClone((window as any).lastSyntheticFresh), start = BigInt(Math.ceil(performance.now() * 1000000));
        value.requestStartedNs = start.toString(); value.request.clockSampleNs = (start + 1n).toString();
        value.request.deadlineNs = (start + 120000000000n).toString(); value.request.expiresAtMs = Date.now() + 120000;
        value.request.nonce = crypto.randomUUID().replaceAll('-', ''); return value;
      }, { lifetimeMs: 15000, ownedFixture: true });
    document.body.append(second.surface); return second.load();
  });
  const first = await child(page), second = await child(page, 'secondaryProviderFrame');
  const retainedState = await page.evaluate(async () => {
    await (window as any).providerFrame.dispose();
    const state = (window as any).secondaryProviderFrame.observe().state; await (window as any).secondaryProviderFrame.dispose(); return state;
  });
  expect({ load, retained: retainedState }).toEqual({ load: 'completed', retained: 'ready' });
  await expect.poll(() => [counted(first), counted(second)]).toEqual([{ sessions: 1, closed: 1, updates: 1 }, { sessions: 1, closed: 1, updates: 1 }]);
});

test('canceling a held license closes its actual session and ignores the late response', async ({ page }) => {
  let received!: () => void, release!: () => Promise<void>;
  const request = new Promise<void>(resolve => { received = resolve; });
  await page.route('**/owned-protected-license', async route => {
    release = async () => { try { await route.fulfill({ json: { keys: [{ kty: 'oct', kid: 'ABEiM0RVZneImaq7zN3u_w', k: 'AAECAwQFBgcICQoLDA0ODw' }], type: 'temporary' } }); } catch {} };
    received();
  });
  await create(page); await request; const frame = await child(page);
  const result = await page.evaluate(async () => {
    const own = (window as any).providerFrame;
    const closing = own.dispose(), retainedUntilClose = own.surface.isConnected;
    await closing;
    return { retainedUntilClose, removed: !own.surface.isConnected,
      changes: (window as any).providerChanges, diagnostic: own.diagnostic() };
  });
  await expect.poll(() => counted(frame)).toEqual({ sessions: 1, closed: 1, updates: 0 });
  await release(); expect(await ready(page)).toBe('cancelled');
  expect(result.retainedUntilClose).toBe(true); expect(result.removed).toBe(true);
  expect(result.diagnostic).toMatchObject({ cleanup: 'confirmed', sessionCreated: true, sessionClosed: true, updateAccepted: false, mediaKeysDetached: true });
  expect(await page.evaluate(() => (window as any).providerChanges)).toBe(result.changes);
});

test('parent wall-clock rollback retires admission without renewing its prepared child', async ({ page }) => {
  await create(page); expect(await ready(page)).toBe('completed');
  const result = await page.evaluate(async () => {
    const own = (window as any).providerFrame, before = Date.now;
    Date.now = () => before() - 100000;
    const state = own.observe().state; Date.now = before;
    await own.dispose(); return { state, diagnostic: own.diagnostic(), calls: (window as any).freshCalls };
  });
  expect(result.state).toBe('failed'); expect(result.calls).toBe(1);
  expect(result.diagnostic).toMatchObject({ cleanup: 'confirmed', sessionClosed: true, mediaKeysDetached: true });
});

test('lost child document is never adopted or upgraded to confirmed cleanup', async ({ page }) => {
  await create(page); expect(await ready(page)).toBe('completed');
  await page.evaluate(() => { (window as any).providerFrame.surface.contentWindow.location.replace('about:blank'); });
  await expect.poll(async () => (await observation(page)).state).toBe('failed');
  expect(await page.evaluate(() => (window as any).providerFrame.dispose().then(() => 'confirmed', () => 'unconfirmed'))).toBe('unconfirmed');
  expect(await page.evaluate(() => (window as any).providerFrame.diagnostic())).toMatchObject({ cleanup: 'unconfirmed', sessionCreated: true });
  await expect(page.locator('iframe')).toHaveCount(1);
});

test('a changed public runtime member is refused before any downloaded factory or CDM executes', async ({ page }) => {
  test.skip(!process.env.TACHIAI_ABEMA_PUBLIC_RUNTIME, 'Requires already verified public runtime assets; never downloads them.');
  const bundles = JSON.parse(readFileSync(new URL('../../../providers/abema/bundles.json', import.meta.url), 'utf8'));
  const dashSize: number = bundles.bundles.find((bundle: { name: string | null }) => bundle.name === 'dash.js').size;
  await page.route('**/runtime/dash.js', route => route.fulfill({ body: Buffer.alloc(dashSize), contentType: 'text/javascript' }));
  await create(page, { owned: false }); expect(await ready(page)).toBe('failed'); const frame = await child(page);
  const result = await frame.evaluate(() => {
    const child = window as any;
    return { chunks: child.__LOADABLE_LOADED_CHUNKS__?.length ?? 0, sessions: child.providerNative.sessions,
      transform: typeof child.__episodeOpaqueTransform };
  });
  expect(result).toEqual({ chunks: 0, sessions: 0, transform: 'undefined' });
});

// The frame's license request ends as Android's helper's license step does
// (#1258): the host takes how it ended from the frame's snapshot and asks the
// shared core, so the viewer shows Android's text and status.
const nodeCore: TimingCore = createRequire(import.meta.url)('../../../build/core/node/tachiai_core_web.js');
const viewerText = (failure: PlaybackFailure) => renderText(nodeCore.feedFailureText(nodeCore.feedFailureMessage(
  feedFailureOf(nodeCore, failure), true, null)), localTextFormats({ timeZone: 'UTC', locale: 'en-US' }));
for (const [name, answer, failure, text] of [
  ['an HTTP 403', 'forbidden', { stage: 'media', phase: 'license', reason: 'http-rejected', httpStatus: 403 },
    'The provider rejected a playback request. HTTP 403.'],
  ['an HTTP 404', 'missing', { stage: 'media', phase: 'license', reason: 'media-not-found', httpStatus: 404 },
    'The stream could not be found. A live channel may be offline. HTTP 404.'],
  ['no answer', 'none', { stage: 'media', phase: 'license', reason: 'network-failed' }, 'Playback connection interrupted.'],
  // Answered 200 but refused (Android: RESPONSE_VALIDATION_REFUSED in its LICENSE phase).
  ['a refused 200 answer', 'unreadable', { stage: 'media', phase: 'license', reason: 'license-failed', httpStatus: 200 }, 'The video license could not be prepared.'],
] as const) test(`a license request ending with ${name} fails the feed with Android's reason`, async ({ page }) => {
  let requests = 0;
  await page.route('**/harness/owned-protected-license', route => {
    requests++;
    return answer === 'none' ? route.abort('failed') :
      route.fulfill({ status: answer === 'forbidden' ? 403 : answer === 'missing' ? 404 : 200,
        contentType: answer === 'unreadable' ? 'text/plain' : 'application/json', body: '{"private":"PUBLIC_SYNTHETIC_BODY"}' });
  });
  await create(page, { app: configured('394-72_s10_p8530'), expiryMs: 600000 }); expect(await ready(page)).toBe('failed');
  const result = await page.evaluate(() => ({ failure: (window as any).providerFrame.failure(), observed: (window as any).providerFrame.observe().state,
    diagnostic: Object.keys((window as any).providerFrame.diagnostic()).sort() }));
  expect(result.failure).toEqual(failure); expect(result.observed).toBe('failed');
  // The host's own diagnostic keeps its shape; the outcome never leaves it.
  expect(result.diagnostic).toEqual(['cleanup', 'decodedFrames', 'mediaAdvanceMs', 'mediaKeysDetached', 'sessionClosed', 'sessionCreated', 'updateAccepted', 'violation']);
  expect(requests).toBe(1); expect(viewerText(result.failure)).toBe(text);
  expect(JSON.stringify(result)).not.toContain('PUBLIC_SYNTHETIC');
});

// #1553: a live channel or slot whose first manifest declares no protection at
// all, as between broadcasts, is refused as before. The frame has no core, so
// it hands the refused manifest to the app, which asks the shared core's
// abema_channel_not_airing, as Android does, and the feed fails as not airing.
// A replay's refused manifest is not a channel's, and is not asked about.
for (const mode of ['live', 'replay'] as const) test(`a ${mode} source whose first manifest declares no protection ${mode === 'live' ?
  'is a channel not airing' : 'is refused as before'}`, async ({ page }) => {
  const clear = readFileSync(new URL('../build/public/media/a/manifest.mpd', import.meta.url), 'utf8');
  await page.route(`${frameOrigin}/harness/media/encrypted/manifest.mpd`, route => route.fulfill({ status: 200, contentType: 'application/dash+xml', body: clear }));
  const app = configured('394-72_s10_p8530');
  await create(page, mode === 'live' ? { live: { channelId: 'abema-news', sourceId: app.sourceId } } : { app, expiryMs: 600000 });
  expect(await ready(page)).toBe('failed');
  const failure: PlaybackFailure = await page.evaluate(() => (window as any).providerFrame.failure());
  if (mode === 'live') {
    expect(failure).toEqual({ stage: 'stream', phase: 'media', reason: 'channel-not-airing' });
    expect(viewerText(failure)).toBe('This channel isn\'t showing a program Tachiai can play right now.\nIt may be between broadcasts. Try again when the program starts.');
  } else expect(feedFailureOf(nodeCore, failure).reason).not.toBe('channelNotAiring');
});

// #553: the frame reports its player's end, which the app's viewer turns into
// the core's ended reason for the feed's kind.
test('a configured replay played to its end reports its end', async ({ page }) => {
  await create(page, { app: configured('394-72_s10_p8530'), expiryMs: 600000 }); expect(await ready(page)).toBe('completed');
  expect(await page.evaluate(() => (window as any).providerFrame.play())).toBe('completed');
  await expect.poll(async () => (await observation(page)).mediaAdvanceMs).toBeGreaterThan(200);
  expect((await observation(page)).ended).toBe(false);
  // A forward step stops a second before its end; it then plays to its end.
  expect(await page.evaluate(() => (window as any).providerFrame.seekRelative(3600000n))).toBe('completed');
  await expect.poll(async () => (await observation(page)).ended, { timeout: 10000 }).toBe(true);
  expect(await observation(page)).toMatchObject({ state: 'ready', paused: true });
  await page.evaluate(() => (window as any).providerFrame.dispose());
  expect(await page.evaluate(() => (window as any).providerFrame.diagnostic().cleanup)).toBe('confirmed');
});

// The frame's license request has the shared core's limit for one request,
// which the app sends it, as Android's helper times its license request.
test('a license request that outlives the core limit fails the feed as Android\'s timeout', async ({ page }) => {
  test.setTimeout(90000);
  let sent = 0;
  await page.route('**/harness/owned-protected-license', () => { sent = Date.now(); });
  await create(page, { app: configured('394-72_s10_p8530'), lifetimeMs: 60000, expiryMs: 600000 }); expect(await ready(page)).toBe('failed');
  const waited = Date.now() - sent, failure = await page.evaluate(() => (window as any).providerFrame.failure());
  expect(nodeCore.abemaRequestLimits().requestMs).toBe(15000);
  expect(sent).toBeGreaterThan(0);
  expect(waited).toBeGreaterThanOrEqual(nodeCore.abemaRequestLimits().requestMs - 500);
  expect(waited).toBeLessThan(nodeCore.abemaRequestLimits().requestMs + 10000);
  expect(failure).toEqual({ stage: 'timeout', phase: 'license', reason: 'preparation-timeout' });
});

// A media request that runs out of the core's limits (#1263), here its
// manifest's headers, has no answer; the core's retry rule (#1279) tries it
// again at once, as Android's player does.
test('a media request without headers within the core limit is tried again', async ({ page }) => {
  test.setTimeout(90000);
  const sent: number[] = [];
  await page.route('**/harness/media/encrypted/manifest.mpd', route => {
    sent.push(Date.now()); if (sent.length > 1) return route.fallback();
  });
  await create(page, { app: configured('394-72_s10_p8530'), lifetimeMs: 60000, expiryMs: 600000 }); expect(await ready(page)).toBe('completed');
  const limits = nodeCore.mediaRequestLimits();
  expect(limits.headersMs).toBe(15000);
  expect(sent).toHaveLength(2);
  const waited = sent[1] - sent[0];
  expect(waited).toBeGreaterThanOrEqual(limits.headersMs - 500); expect(waited).toBeLessThan(limits.headersMs + 10000);
  expect(await page.evaluate(() => (window as any).providerFrame.failure())).toBeUndefined();
});

// A media request without an answer every time is given up after the core's
// retries (#1279) and fails the feed as Android's REQUEST_FAILED does.
test('a media request without an answer after every retry fails the feed as Android\'s network failure', async ({ page }) => {
  test.setTimeout(90000);
  const sent: number[] = [];
  await page.route('**/harness/media/encrypted/manifest.mpd', route => { sent.push(Date.now()); return route.abort('connectionreset'); });
  await create(page, { app: configured('394-72_s10_p8530'), lifetimeMs: 60000, expiryMs: 600000 }); expect(await ready(page)).toBe('failed');
  const failure = await page.evaluate(() => (window as any).providerFrame.failure());
  const retry = nodeCore.mediaRetryLimits();
  expect(sent).toHaveLength(1 + retry.retries);
  // The waits between attempts: none, then one more step each, up to the most.
  const waits = sent.slice(1).map((at, index) => at - sent[index]);
  waits.forEach((wait, index) => {
    const expected = Math.min(index * retry.stepMs, retry.maxDelayMs);
    expect(wait).toBeGreaterThanOrEqual(expected - 50); expect(wait).toBeLessThan(expected + 1500);
  });
  expect(failure).toEqual({ stage: 'media', phase: 'media', reason: 'network-failed' });
  expect(viewerText(failure)).toBe('Playback connection interrupted.');
});

// A segment too (#1346, user decision 2026-12-08): the core's reason for the
// request the rule gave up on, as on Android, not the player's failure.
test('a segment without an answer after every retry fails the feed as Android\'s network failure', async ({ page }) => {
  test.setTimeout(90000);
  let sent = 0;
  await page.route('**/harness/media/encrypted/chunk-stream0-00002.m4s', route => { sent++; return route.abort('connectionreset'); });
  await create(page, { app: configured('394-72_s10_p8530'), lifetimeMs: 60000, expiryMs: 600000 });
  // The segment may be requested after preparation completes, while the feed plays.
  expect(await ready(page)).toMatch(/^(failed|completed)$/);
  await expect.poll(() => page.evaluate(() => (window as any).providerFrame.observe().state), { timeout: 40000 }).toBe('failed');
  const failure = await page.evaluate(() => (window as any).providerFrame.failure());
  expect(sent).toBe(1 + nodeCore.mediaRetryLimits().retries);
  expect(failure).toEqual({ stage: 'media', phase: 'media', reason: 'network-failed' });
  expect(viewerText(failure)).toBe('Playback connection interrupted.');
});

// A provider's redirect fails its request as one without an answer (#1237),
// on Android as here, so the core's retry rule tries it again the same way
// and the feed fails with the same reason, never the redirect's status.
test('a redirected manifest is retried as no answer and fails as Android\'s network failure', async ({ page }) => {
  test.setTimeout(90000);
  let sent = 0;
  await page.route('**/harness/media/encrypted/manifest.mpd', route => {
    sent++; return route.fulfill({ status: 302, headers: { Location: '/harness/media/encrypted/elsewhere.mpd' }, body: '' });
  });
  await create(page, { app: configured('394-72_s10_p8530'), lifetimeMs: 60000, expiryMs: 600000 }); expect(await ready(page)).toBe('failed');
  expect(sent).toBe(1 + nodeCore.mediaRetryLimits().retries);
  const failure = await page.evaluate(() => (window as any).providerFrame.failure());
  expect(failure).toEqual({ stage: 'media', phase: 'media', reason: 'network-failed' });
});

// A media request (manifest or segment) refused with an HTTP status fails the
// feed as Android's HTTP_REJECTED with that status does (#1263): the frame's
// diagnostic carries the status and the host asks the shared core. A status
// the core's retry rule retries (#1279) fails it only after every retry.
for (const [name, path, status, failure, text] of [
  ['manifest HTTP 403', 'manifest.mpd', 403, { stage: 'media', phase: 'media', reason: 'http-rejected', httpStatus: 403 },
    'The provider rejected a playback request. HTTP 403.'],
  ['manifest HTTP 404', 'manifest.mpd', 404, { stage: 'media', phase: 'media', reason: 'media-not-found', httpStatus: 404 },
    'The stream could not be found. A live channel may be offline. HTTP 404.'],
  ['manifest HTTP 503', 'manifest.mpd', 503, { stage: 'media', phase: 'media', reason: 'http-rejected', httpStatus: 503 },
    'The provider rejected a playback request. HTTP 503.'],
  ['segment HTTP 403', 'chunk-stream0-00002.m4s', 403, { stage: 'media', phase: 'media', reason: 'http-rejected', httpStatus: 403 },
    'The provider rejected a playback request. HTTP 403.'],
] as const) test(`a ${name} fails the feed with Android's reason and status`, async ({ page }) => {
  test.setTimeout(90000);
  let refusals = 0;
  await page.route('**/harness/media/encrypted/' + path, route => {
    refusals++; return route.fulfill({ status, contentType: 'text/plain', body: 'PUBLIC_SYNTHETIC_REFUSAL' });
  });
  // Every retry's wait together outlasts the fixture's default setup lifetime.
  const retried = nodeCore.mediaRetryDelayMs('manifest', { kind: 'answered', httpStatus: status }, 1) != null;
  await create(page, { app: configured('394-72_s10_p8530'), expiryMs: 600000, ...(retried ? { lifetimeMs: 60000 } : {}) });
  // A refused manifest fails preparation. A refused segment may be requested
  // after preparation completes, while the feed plays; it fails the feed then,
  // as Android's player fails on the segment's HTTP_REJECTED whenever it comes.
  expect(await ready(page)).toMatch(path === 'manifest.mpd' ? /^failed$/ : /^(failed|completed)$/);
  await expect.poll(() => page.evaluate(() => (window as any).providerFrame.observe().state), { timeout: 40000 }).toBe('failed');
  const result = await page.evaluate(() => ({ failure: (window as any).providerFrame.failure(),
    diagnostic: Object.keys((window as any).providerFrame.diagnostic()).sort() }));
  expect(refusals).toBe(retried ? 1 + nodeCore.mediaRetryLimits().retries : 1);
  expect(result.failure).toEqual(failure);
  expect(nodeCore.providerMediaFailureReason('httpRejected', status)).toBe(status === 404 ? 'mediaNotFound' : 'httpRejected');
  // The host's own diagnostic keeps its shape; the outcome never leaves it.
  expect(result.diagnostic).toEqual(['cleanup', 'decodedFrames', 'mediaAdvanceMs', 'mediaKeysDetached', 'sessionClosed', 'sessionCreated', 'updateAccepted', 'violation']);
  expect(viewerText(result.failure)).toBe(text);
  expect(JSON.stringify(result)).not.toContain('PUBLIC_SYNTHETIC');
});

// An answer the core's retry rule retries (#1279), here a manifest's and a
// segment's 503 twice, is tried again and the feed plays.
for (const path of ['manifest.mpd', 'chunk-stream0-00002.m4s']) test(`a ${path} answered 503 twice is tried again and plays`, async ({ page }) => {
  let refusals = 0;
  await page.route('**/harness/media/encrypted/' + path, route => {
    if (++refusals > 2) return route.fallback();
    return route.fulfill({ status: 503, contentType: 'text/plain', body: 'PUBLIC_SYNTHETIC_REFUSAL' });
  });
  await create(page, { app: configured('394-72_s10_p8530'), expiryMs: 600000 });
  expect(await ready(page)).toBe('completed');
  await expect.poll(() => refusals, { timeout: 20000 }).toBe(3);
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => (window as any).providerFrame.failure())).toBeUndefined();
  expect(await page.evaluate(() => (window as any).providerFrame.observe().state)).not.toBe('failed');
});

// Through a configured route the frame receives the core's routed limits too
// (#1263) and plays as without one.
test('a feed through a route sends the frame the routed media limits and plays', async ({ page }) => {
  await create(page, { app: configured('394-72_s10_p8530'), expiryMs: 600000, routed: true });
  expect(await ready(page)).toBe('completed');
  expect(await page.evaluate(() => (window as any).providerFrame.failure())).toBeUndefined();
});

// Android's CDN review (#1553): a declared file on an origin outside the
// approved family is pending approval, and the feed fails as Android's
// MEDIA_APPROVAL_REQUIRED rather than the player's failure.
test('a declared file on an unreviewed origin fails the feed as pending approval', async ({ page }) => {
  await page.route('**/harness/media/encrypted/manifest.mpd', async route => {
    const response = await route.fetch(), body = await response.text();
    const rewritten = body.replace(/(<MPD\b[^>]*>)/, '$1<BaseURL>https://unreviewed.example/</BaseURL>');
    return route.fulfill({ response, body: rewritten });
  });
  await create(page, { app: configured('394-72_s10_p8530'), expiryMs: 600000 }); expect(await ready(page)).toBe('failed');
  const failure = await page.evaluate(() => (window as any).providerFrame.failure());
  expect(failure).toEqual({ stage: 'media', phase: 'media', reason: 'media-approval-required' });
  expect(viewerText(failure)).toBe(viewerText({ stage: 'media', reason: 'media-approval-required' }));
});

test('a frame failure outside its license and media requests stays the player\'s failure', async ({ page }) => {
  // An answered manifest the policy refuses (its type) is no request's failure.
  await page.route('**/harness/media/encrypted/manifest.mpd', route => route.fulfill({ status: 200, contentType: 'text/plain', body: '' }));
  await create(page, { app: configured('394-72_s10_p8530'), expiryMs: 600000 }); expect(await ready(page)).toBe('failed');
  const failure = await page.evaluate(() => (window as any).providerFrame.failure());
  expect(failure).toEqual({ stage: 'media', phase: 'media' });
  expect(viewerText(failure)).toBe(viewerText({ stage: 'media' }));
});
