import { expect, test, type Page } from '@playwright/test';
import { PairOffsetIdentity, PairOffsetSession, pairOffsetAction, pairOffsetView, type PairOffsetFeed } from '../src/pair-offset';
import { MAX_PAIR_OFFSET_MS, type PairOffsetCorrespondence } from '../src/pair-offset-record';
import { DesktopPairOffsets } from '../src/app-pair-offsets-desktop';

// Remembered pair offsets (#897). Keys are cross-checked against Android's
// PairOffsetIdentity: the vectors below are its PairOffsetPreferenceTest
// selections, hashed by the same DataOutputStream/MessageDigest derivation on
// a JVM.
const first = '12345678-1234-1234-1234-123456789abc', second = '12345678-1234-1234-1234-123456789abd';
const twitch = (instance = first, resource = '12345', replay = false): PairOffsetFeed => ({ instanceId: instance, providerId: 'twitch',
  resourceKind: replay ? 'video' : 'broadcaster', identity: resource, intent: replay ? 'VIDEO' : 'CHANNEL', kind: replay ? 'REPLAY' : 'LIVE' });
const DIRECT = '01f2dacdbbe157399369b7d6c93507fd5571fe7ca34ceeeace5e1166c543a20d';

test('pair offset keys match Android vectors and are independent of A/B assignment', async () => {
  const a = twitch(), b = twitch(second, '67890');
  const direct = await PairOffsetIdentity.forPair(a, b), reverse = await PairOffsetIdentity.forPair(b, a);
  expect(direct.key).toBe(DIRECT);
  expect(reverse.key).toBe(DIRECT);
  const key = async (feed: PairOffsetFeed) => (await PairOffsetIdentity.forPair(feed, b)).key;
  expect(await key(twitch(second))).toBe('04439b6f77456c3c041226062b884ef7e31858ab97edf56fc457ef4af41c1e88');
  expect(await key(twitch(first, '12346'))).toBe('9831524e62b9666d0682509b096379618c50e2105623d7011fd3422520b1dc35');
  expect(await key(twitch(first, '12345', true))).toBe('740524d0bc655b1b989dd9887bf31eb20370efc05d887a54ce7084aed8a9e74a');
  expect((await PairOffsetIdentity.forPair(a, a)).key).toBe('a84c434100abeace65e90b50d640ec284c67d54af9f8acc3770ea6e2704257e8');
  const abema: PairOffsetFeed = { instanceId: '75bd57ba-c5fc-3463-bd77-095104506aa6', providerId: 'abema', resourceKind: 'episode',
    identity: '394-72_s10_p8529', intent: 'VIDEO', kind: 'REPLAY' };
  const live: PairOffsetFeed = { instanceId: '2c20ce41-4509-3e0e-9fb0-70b587271f95', providerId: 'twitch', resourceKind: 'channel',
    identity: 'izgonnabemei', intent: 'CHANNEL', kind: 'LIVE' };
  expect((await PairOffsetIdentity.forPair(abema, live)).key).toBe('a8d45377549c756c9dd70ed94b620747cbcd2e30ad0428cc85f276d9722bc091');
  expect((await PairOffsetIdentity.forPair(live, abema)).key).toBe('a8d45377549c756c9dd70ed94b620747cbcd2e30ad0428cc85f276d9722bc091');
  // Multibyte identities are length-prefixed by their UTF-8 bytes, as in Java.
  expect((await PairOffsetIdentity.forPair({ ...twitch(), resourceKind: 'channel', identity: '相撲' }, a)).key)
    .toBe('739579045123e9c5f8c7d03a9b87b260aad14e95ae50435ee35fe467dfc61941');
  expect(direct.key).not.toContain(first.replaceAll('-', ''));
});

test('swapping the slots flips the offset and correspondence; identical sources keep A/B orientation', async () => {
  const a = twitch(), b = twitch(second, '67890');
  const direct = await PairOffsetIdentity.forPair(a, b), reverse = await PairOffsetIdentity.forPair(b, a);
  for (const value of [-MAX_PAIR_OFFSET_MS, -26_400, 0, 26_400, MAX_PAIR_OFFSET_MS]) {
    expect(direct.toCanonical(value)).toBe(reverse.toCanonical(-value));
    expect(direct.toDisplay(direct.toCanonical(value)!)).toBe(value);
    expect(reverse.toDisplay(reverse.toCanonical(value)!)).toBe(value);
  }
  expect(Object.is(reverse.toCanonical(0), 0)).toBe(true);
  const correspondence: PairOffsetCorrespondence = { aMs: 1_700_000_000_123, bMs: 932_145, aLive: true, bLive: false,
    aTimeline: { kind: 'dash', availabilityStartTimeMs: 1_699_000_000_000, periodStartMs: 500 }, bTimeline: { kind: 'replay', durationMs: 2_000_000 }, residualMs: 3_400 };
  const displayed = { offsetMs: -26_400, enabled: false, correspondence };
  const reversed = { offsetMs: 26_400, enabled: false, correspondence: { aMs: correspondence.bMs, bMs: correspondence.aMs, aLive: false, bLive: true,
    aTimeline: correspondence.bTimeline, bTimeline: correspondence.aTimeline, residualMs: -3_400 } };
  const canonical = direct.toCanonicalPreference(displayed)!;
  expect(reverse.toCanonicalPreference(reversed)).toEqual(canonical);
  expect(direct.toDisplayPreference(canonical)).toEqual(displayed);
  expect(reverse.toDisplayPreference(canonical)).toEqual(reversed);
  const duplicate = await PairOffsetIdentity.forPair(a, a);
  expect(duplicate.toCanonical(26_400)).toBe(26_400);
});

test('the session restores once, saves settled changes and keeps the saved value on failure, with Android text', () => {
  const token = {};
  const session = new PairOffsetSession({ offsetMs: 1500, enabled: true });
  session.bind(token);
  const startup = session.planStartup(token)!;
  expect(startup).toMatchObject({ origin: 'STARTUP', deltaMs: 1500 });
  expect(session.planStartup(token)).toBeUndefined();
  session.settle(startup, 'completed');
  expect(session.state).toMatchObject({ appliedOffsetMs: 1500, enabledApplied: true, busy: false,
    message: 'Saved offset requested for this session; alignment remains an estimate.' });
  expect(session.pendingSave).toBeUndefined();
  const off = session.planToggle(token, false)!;
  expect(off.deltaMs).toBe(-1500);
  session.settle(off, 'completed');
  expect(session.pendingSave?.preference).toEqual({ offsetMs: 1500, enabled: false });
  expect(session.state.message).toBe('Saving pair offset…');
  expect(session.planManual(token, 100)).toBeUndefined();
  expect(session.state.message).toBe('Wait for the pair offset to finish saving.');
  session.saveCompleted(session.pendingSave!.id, false);
  expect(session.state).toMatchObject({ message: 'Offset kept for this session; it could not be saved.', saved: false });
  const manual = session.planManual(token, -250)!;
  session.settle(manual, 'completed');
  expect(session.pendingSave?.preference).toEqual({ offsetMs: -250, enabled: true });
  session.saveCompleted(session.pendingSave!.id, true);
  expect(session.state).toMatchObject({ message: 'Pair offset saved.', saved: true, appliedOffsetMs: -250 });
  // A refused movement keeps the offset; an unconfirmed one loses its baseline.
  const refused = session.planManual(token, 1000)!;
  session.settle(refused, 'refused');
  expect(session.state).toMatchObject({ appliedOffsetMs: -250, message: 'Offset adjustment is unavailable in the current playback window.' });
  const uncertain = session.planManual(token, 1000)!;
  session.settle(uncertain, 'uncertain');
  expect(session.state).toMatchObject({ appliedOffsetMs: null, message: 'Offset change could not be confirmed; saved preference retained.' });
  expect(session.planToggle(token, false)).toBeUndefined();
  expect(session.state.message).toBe('Offset baseline is unknown; automatic reversal is unavailable.');
  const unknown = session.planManual(token, 100)!;
  session.settle(unknown, 'completed');
  expect(session.pendingSave).toBeUndefined();
  expect(session.state.message).toBe('Timing changed, but its unknown baseline cannot be remembered as an offset.');
  // A replaced feed's pair has an unknown baseline and never restores again.
  session.bind({});
  expect(session.state).toMatchObject({ appliedOffsetMs: null, message: 'Offset baseline changed; saved preference retained.' });
  // Disabled or absent preferences never restore; a range overflow is refused.
  const disabled = new PairOffsetSession({ offsetMs: 1500, enabled: false }); disabled.bind(token);
  expect(disabled.planStartup(token)).toBeUndefined();
  const empty = new PairOffsetSession(undefined); empty.bind(token);
  expect(empty.planStartup(token)).toBeUndefined();
  expect(empty.planToggle(token, true)).toBeUndefined();
  expect(empty.state.message).toBe('Adjust timing or mark an event before saving an offset.');
  const edge = new PairOffsetSession(undefined); edge.bind(token);
  const full = edge.planManual(token, MAX_PAIR_OFFSET_MS)!; edge.settle(full, 'completed'); edge.saveCompleted(edge.pendingSave!.id, true);
  expect(edge.planManual(token, 100)).toBeUndefined();
  expect(edge.state.message).toBe('Offset exceeds the supported range.');
  // An explicit Play or Pause before the restore supersedes it.
  const skipped = new PairOffsetSession({ offsetMs: 1500, enabled: true }); skipped.bind(token); skipped.skipStartup();
  expect(skipped.planStartup(token)).toBeUndefined();
});

test('the Timing readback uses Android labels and lines', () => {
  const view = (value: Parameters<typeof pairOffsetView>[0]) => ({ ...pairOffsetView(value), action: pairOffsetAction(value) });
  expect(view({ savedOffsetMs: null, enabled: false, appliedOffsetMs: 0, busy: false, available: true, offsetActive: false, hasCorrespondence: false }))
    .toEqual({ toggle: 'Offset: Off', on: false, stateDescription: 'Offset off', action: undefined, text: 'No offset value to apply.\nNo offset applied.' });
  expect(view({ savedOffsetMs: 1500, enabled: true, appliedOffsetMs: 1500, busy: false, available: true, offsetActive: true, hasCorrespondence: false,
    message: 'Pair offset saved.' })).toEqual({ toggle: 'Offset: On', on: true, stateDescription: 'Offset applied', action: false,
    text: 'Offset value: advance A by 1.5 s relative to B.\nApplied offset: advance A by 1.5 s relative to B.\nPair offset saved.' });
  expect(view({ savedOffsetMs: -250, enabled: false, appliedOffsetMs: 0, busy: false, available: true, offsetActive: false, hasCorrespondence: false }))
    .toEqual({ toggle: 'Offset: Off', on: false, stateDescription: 'Offset off', action: true,
      text: 'Offset value: advance B by 0.25 s relative to A.\nNo offset applied.\nOffset value is retained.' });
  expect(view({ savedOffsetMs: 5000, enabled: true, appliedOffsetMs: 0, busy: false, available: true, offsetActive: false, hasCorrespondence: false }).toggle)
    .toBe('Apply offset');
  expect(view({ savedOffsetMs: null, enabled: false, appliedOffsetMs: null, busy: true, available: false, hasCorrespondence: false,
    message: 'Loading pair offset…' })).toMatchObject({ action: undefined, stateDescription: 'Current offset unknown',
    text: 'No offset value to apply.\nCurrent offset is unknown.\nUpdating offset…\nLoading pair offset…' });
  expect(view({ savedOffsetMs: null, enabled: false, appliedOffsetMs: null, busy: false, available: false, hasCorrespondence: false,
    message: 'Pair offset could not be read; saved data was not replaced.' }).text)
    .toBe('No offset value to apply.\nCurrent offset is unknown.\nOffset changes are unavailable right now.\nPair offset could not be read; saved data was not replaced.');
});

test('the desktop bridge adapter accepts only valid records and reports every failure as unsaved', async () => {
  const key = 'ab'.repeat(32), calls: unknown[][] = [];
  let reply: unknown = { ok: true, value: { offsetMs: 1000, enabled: false } };
  const store = new DesktopPairOffsets({ read: async (...args) => (calls.push(['read', ...args]), reply),
    save: async (...args) => (calls.push(['save', ...args]), reply) });
  expect(await store.read(key)).toEqual({ offsetMs: 1000, enabled: false });
  reply = { ok: true, value: null }; expect(await store.read(key)).toBeNull();
  for (const bad of [{ ok: false, category: 'STORAGE' }, { ok: true, value: { offsetMs: MAX_PAIR_OFFSET_MS + 1, enabled: true } },
    { ok: true, value: { offsetMs: 0, enabled: true, title: 'x' } }, { ok: true }, undefined]) {
    reply = bad; await expect(store.read(key)).rejects.toThrow();
  }
  reply = { ok: false, category: 'CAPACITY' }; await expect(store.save(key, { offsetMs: 0, enabled: true })).rejects.toThrow();
  reply = { ok: true }; await expect(store.save(key, { offsetMs: 0, enabled: true })).rejects.toThrow();
  // The main process's success reply (pair-offset-store.ts).
  reply = { ok: true, value: null }; await expect(store.save(key, { offsetMs: 0, enabled: true })).resolves.toBeUndefined();
  calls.length = 0;
  await expect(store.read('invalid')).rejects.toThrow();
  await expect(store.save(key, { offsetMs: 0.5, enabled: true })).rejects.toThrow();
  expect(calls).toEqual([]);
});

// The app viewer with owned fixture media and an in-memory store standing in
// for the desktop bridge.
async function openViewer(page: Page) {
  const origin = new URL(test.info().project.use.baseURL as string).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { createAppViewer } from '/harness/src/app-viewer.ts';
    import { BrowserPlayer } from '/harness/src/player.ts';
    import { PairOffsetIdentity } from '/harness/src/pair-offset.ts';
    const sources = ['instance-a:first-item', 'instance-b:second-item'].map((id, i) =>
      ({ id, label: 'Owned stream '+(i ? 'B' : 'A'), kind: 'fixture', manifest: '/harness/media/'+(i ? 'b' : 'a')+'/manifest.mpd' }));
    const feed = id => ({ instanceId: id.split(':')[0], providerId: 'twitch', resourceKind: 'video', identity: id.split(':')[1], intent: 'VIDEO', kind: 'REPLAY' });
    const records = new Map(), flags = { failRead: false, failSave: false }, saves = [], reads = [];
    const store = {
      async read(key) { reads.push(key); if (flags.failRead) throw Error('Synthetic'); return records.has(key) ? structuredClone(records.get(key)) : null; },
      async save(key, value) { if (flags.failSave) throw Error('Synthetic'); saves.push(key); records.set(key, structuredClone(value)); },
    };
    let stopped = Promise.resolve();
    const viewer = createAppViewer({ sources,
      qualityStore: { read: async () => ({}), save: async () => ({}), subscribe: () => () => {} },
      lifecycle: { canWatch: () => true, retire: async () => {} },
      factory: (source, core, changed) => new BrowserPlayer(source, core, changed),
      pairOffsets: { store, identity: selected => PairOffsetIdentity.forPair(feed(selected.A), feed(selected.B)) },
      onEnter() { document.querySelector('.app-header').hidden = true; },
      onExit() { document.querySelector('.app-header').hidden = false; document.getElementById('picker').hidden = false; },
    });
    window.offsetsOwned = { viewer, records, flags, saves, reads, sources,
      start: (swap = false) => { stopped = viewer.watch(swap ? { A: sources[1].id, B: sources[0].id } : { A: sources[0].id, B: sources[1].id }).catch(() => {}); },
      single: () => { stopped = viewer.watch({ A: sources[0].id, B: undefined }).catch(() => {}); },
      stop: async () => { await viewer.stop(); await stopped; } };
  ` }));
  await page.goto('app.html');
  await expect.poll(() => page.evaluate(() => !!(window as any).offsetsOwned)).toBe(true);
}
async function watch(page: Page, swap = false) {
  await page.evaluate(swap => (window as any).offsetsOwned.start(swap), swap);
  await expect.poll(() => page.evaluate(() => {
    const videos = [...document.querySelectorAll('video')];
    return videos.length === 2 && videos.every(video => !video.paused && video.currentTime > 0.2);
  }), { timeout: 15000 }).toBe(true);
  if (await page.locator('#timing').isHidden()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
  await page.locator('#timing').click();
}
const readback = (page: Page) => page.locator('#pair-offset-readback');
const advance = (page: Page, side: 'A' | 'B', seconds: number) =>
  page.getByRole('button', { name: `Advance ${side} by ${seconds} seconds relative to ${side === 'A' ? 'B' : 'A'}`, exact: true }).click();
const stop = (page: Page) => page.evaluate(() => (window as any).offsetsOwned.stop());
const saved = (page: Page) => page.evaluate(() => [...(window as any).offsetsOwned.records.entries()]);

test.afterEach(async ({ page }) => { if (!page.isClosed()) await stop(page).catch(() => {}); });

test('a settled Advance is saved for the pair and restored when it is opened again, in either assignment', async ({ page }) => {
  await openViewer(page); await watch(page);
  const toggle = page.locator('#pair-offset');
  await expect(toggle).toHaveText('Offset: Off'); await expect(toggle).toBeDisabled();
  await expect(readback(page)).toHaveText('No offset value to apply.\nNo offset applied.');
  await advance(page, 'A', 1);
  await expect(readback(page)).toHaveText('Offset value: advance A by 1 s relative to B.\nApplied offset: advance A by 1 s relative to B.\nPair offset saved.');
  await expect(toggle).toHaveText('Offset: On'); await expect(toggle).toBeEnabled();
  await expect(toggle).toHaveAttribute('aria-label', 'Pair offset for Owned stream A and Owned stream B: Offset: On');
  const key = (await PairOffsetIdentity.forPair(
    { instanceId: 'instance-a', providerId: 'twitch', resourceKind: 'video', identity: 'first-item', intent: 'VIDEO', kind: 'REPLAY' },
    { instanceId: 'instance-b', providerId: 'twitch', resourceKind: 'video', identity: 'second-item', intent: 'VIDEO', kind: 'REPLAY' })).key;
  expect(await saved(page)).toEqual([[key, { offsetMs: 1000, enabled: true }]]);
  await stop(page);

  // Reopened: the saved offset is applied once both feeds are ready, and the pair plays on.
  await watch(page);
  await expect(readback(page)).toHaveText('Offset value: advance A by 1 s relative to B.\nApplied offset: advance A by 1 s relative to B.\n' +
    'Saved offset requested for this session; alignment remains an estimate.');
  await expect(page.locator('#adjustment')).toHaveText('Requested adjustment: 1000 ms · not measured synchronization.');
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll('video')].every(video => !video.paused)), { timeout: 10000 }).toBe(true);
  // Off keeps the value and is saved as disabled; it is not restored then.
  await toggle.click();
  await expect(readback(page)).toHaveText('Offset value: advance A by 1 s relative to B.\nNo offset applied.\nOffset value is retained.\nPair offset saved.');
  await expect(toggle).toHaveText('Offset: Off'); await expect(toggle).toBeEnabled();
  expect(await saved(page)).toEqual([[key, { offsetMs: 1000, enabled: false }]]);
  await stop(page);
  await watch(page);
  await expect(readback(page)).toHaveText('Offset value: advance A by 1 s relative to B.\nNo offset applied.\nOffset value is retained.');
  await expect(page.locator('#adjustment')).toHaveText('Requested adjustment: 0 ms · not measured synchronization.');
  // On again: reapplied and saved as enabled.
  await toggle.click();
  await expect(readback(page)).toHaveText('Offset value: advance A by 1 s relative to B.\nApplied offset: advance A by 1 s relative to B.\nPair offset saved.');
  expect(await saved(page)).toEqual([[key, { offsetMs: 1000, enabled: true }]]);
  await stop(page);

  // Swapped slots: the same record, shown and applied from the other side.
  await watch(page, true);
  await expect(readback(page)).toHaveText('Offset value: advance B by 1 s relative to A.\nApplied offset: advance B by 1 s relative to A.\n' +
    'Saved offset requested for this session; alignment remains an estimate.');
  await expect(page.locator('#adjustment')).toHaveText('Requested adjustment: -1000 ms · not measured synchronization.');
  await advance(page, 'A', 0.5);
  await expect(readback(page)).toHaveText('Offset value: advance B by 0.5 s relative to A.\nApplied offset: advance B by 0.5 s relative to A.\nPair offset saved.');
  expect(await saved(page)).toEqual([[key, { offsetMs: 500, enabled: true }]]);
});

test('a single feed has no remembered offset and never reads or saves one', async ({ page }) => {
  await openViewer(page);
  await page.evaluate(() => (window as any).offsetsOwned.single());
  await expect.poll(() => page.evaluate(() => {
    const videos = [...document.querySelectorAll('video')];
    return videos.length === 1 && !videos[0].paused && videos[0].currentTime > 0.2;
  }), { timeout: 15000 }).toBe(true);
  await expect(page.locator('#timing')).toBeHidden();
  await expect(page.locator('#pair-offset')).toBeHidden();
  expect(await page.evaluate(() => { const owned = (window as any).offsetsOwned; return { reads: owned.reads.length, saves: owned.saves.length }; }))
    .toEqual({ reads: 0, saves: 0 });
});

test('storage failures keep the offset for the session and never replace saved data', async ({ page }) => {
  await openViewer(page);
  await page.evaluate(() => { (window as any).offsetsOwned.flags.failRead = true; });
  await watch(page);
  await expect(readback(page)).toHaveText('No offset value to apply.\nCurrent offset is unknown.\nOffset changes are unavailable right now.\n' +
    'Pair offset could not be read; saved data was not replaced.');
  await expect(page.locator('#pair-offset')).toBeDisabled();
  // Timing still works; nothing is saved.
  await advance(page, 'A', 1);
  await expect(page.locator('#adjustment')).toHaveText('Requested adjustment: 1000 ms · not measured synchronization.');
  expect(await page.evaluate(() => (window as any).offsetsOwned.saves.length)).toBe(0);
  await stop(page);
  await page.evaluate(() => { const flags = (window as any).offsetsOwned.flags; flags.failRead = false; flags.failSave = true; });
  await watch(page);
  await advance(page, 'B', 1);
  await expect(readback(page)).toHaveText('Offset value: advance B by 1 s relative to A.\nApplied offset: advance B by 1 s relative to A.\n' +
    'Offset kept for this session; it could not be saved.');
  await expect(page.locator('#pair-offset')).toHaveText('Offset: On');
  expect(await saved(page)).toEqual([]);
});
