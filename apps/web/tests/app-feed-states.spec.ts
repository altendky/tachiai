import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { withSavedStreams } from './app-saved-streams';
import { FEED_FAILURE_TEXT, channelNotAiringMessage, feedFailureMessage, feedRecoveryAction, feedViewerMessage,
  type FeedFailureReason } from '../src/feed-failure';
import { FeedWaitingState, feedWaitingMessage, feedWaitingSignal, waitingRemaining } from '../src/feed-waiting';
import { feedPane } from '../src/feed-pane';
import { feedFailureOf, playbackFailureView } from '../src/playback-failure';
import { twitchAccountFeedReason, twitchCatalogFeedReason, twitchMediaReason } from '../src/twitch-feed-failure';

// Feed failure messages and waiting for live shows (#971, #587), as Android.

const kotlin = (path: string) => readFile(fileURLToPath(new URL(`../../android/app/src/main/kotlin/net/fstab/tachiai/presentation/${path}`, import.meta.url)), 'utf8');
const kebab = (name: string) => name.toLowerCase().replaceAll('_', '-');
const literals = (text: string) => [...text.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(match => JSON.parse(`"${match[1]}"`) as string).join('');

test('every feed failure reason and its text match Android\'s PrototypeFailureReason in order', async () => {
  const source = await kotlin('PrototypeFeedFailure.kt');
  const body = source.slice(source.indexOf('enum class PrototypeFailureReason'), source.indexOf('\n}\n'))
    .split('\n').filter(line => !line.trim().startsWith('//')).join('\n');
  const android = [...body.matchAll(/\n\s+([A-Z_]+)\(((?:\s*"(?:[^"\\]|\\.)*"\s*\+?)+)\),?/g)].map(match => [kebab(match[1]), literals(match[2])]);
  expect(android.length).toBeGreaterThan(30);
  expect(Object.entries(FEED_FAILURE_TEXT)).toEqual(android);
  const labels = [...(await kotlin('FeedRecovery.kt')).matchAll(/[A-Z_]+\("([^"]+)"\)/g)].map(match => match[1]);
  expect(labels).toEqual(['Go live', 'Retry', 'Check connection', 'Play again', 'Check now']);
});

test('each reason offers Android\'s recovery action, or none', () => {
  const action = (reason: FeedFailureReason, httpStatus?: number, playerCode?: number) =>
    feedRecoveryAction({ reason, ...(httpStatus === undefined ? {} : { httpStatus }), ...(playerCode === undefined ? {} : { playerCode }) });
  const retry: FeedFailureReason[] = ['network-failed', 'network-security-failed', 'preparation-timeout', 'live-position-failed',
    'media-not-found', 'catalog-rate-limited', 'channel-not-airing', 'channel-not-open', 'route-switching', 'routes-exhausted', 'broadcast-ended'];
  const special: Partial<Record<FeedFailureReason, string>> = { 'abema-account-unavailable': 'Check connection', 'replay-ended': 'Play again',
    'not-live-yet': 'Check now', 'live-window-expired': 'Go live', 'player-failed': 'Retry' };
  for (const reason of Object.keys(FEED_FAILURE_TEXT) as FeedFailureReason[])
    expect(action(reason), reason).toBe(special[reason] ?? (retry.includes(reason) ? 'Retry' : undefined));
  expect(action('http-rejected', 503)).toBe('Retry'); expect(action('http-rejected', 429)).toBe('Retry'); expect(action('http-rejected', 408)).toBe('Retry');
  expect(action('http-rejected', 410)).toBeUndefined(); expect(action('http-rejected')).toBeUndefined();
  // A sign-in refusal never offers a repeat.
  expect(action('media-not-found', 403)).toBeUndefined(); expect(action('network-failed', 401)).toBeUndefined();
  expect(action('player-failed', undefined, 1002)).toBe('Go live'); expect(action('player-failed', undefined, 2001)).toBe('Retry');
  expect(action('player-failed', undefined, 4001)).toBeUndefined();
});

test('pane text adds a status and uses Android\'s viewer wording', () => {
  expect(feedFailureMessage({ reason: 'http-rejected', httpStatus: 503 })).toBe('The provider rejected a playback request. HTTP 503.');
  expect(feedViewerMessage({ reason: 'network-failed' })).toBe('Playback connection interrupted.');
  expect(feedViewerMessage({ reason: 'player-failed', playerCode: 1002 })).toBe('Playback fell behind live.');
  expect(feedViewerMessage({ reason: 'login-expired' })).toBe('The saved Twitch login expired. Reconnect in Providers → Twitch.');
  const checked = Date.UTC(2026, 10, 21, 15, 10, 36);
  expect(channelNotAiringMessage({ reason: 'channel-not-open' }, checked, { timeZone: 'UTC', locale: 'en-US' }).replaceAll(' ', ' '))
    .toBe('This channel isn\'t open for viewing right now.\nIt may be between broadcasts. Try again when the program starts.\nLast checked at 3:10:36 PM.');
});

test('the web\'s closed failure classification falls back to Android\'s reason for its step', () => {
  expect(feedFailureOf(undefined)).toEqual({ reason: 'player-failed' });
  expect(feedFailureOf({ stage: 'timeout' })).toEqual({ reason: 'preparation-timeout' });
  expect(feedFailureOf({ stage: 'cleanup', phase: 'setup' })).toEqual({ reason: 'cleanup-failed' });
  expect(feedFailureOf({ stage: 'cancelled' })).toEqual({ reason: 'stopped' });
  expect(feedFailureOf({ stage: 'media', phase: 'media' })).toEqual({ reason: 'player-failed' });
  expect(feedFailureOf({ stage: 'unknown', phase: 'setup' })).toEqual({ reason: 'preparation-failed' });
  expect(feedFailureOf({ stage: 'stream', phase: 'gql', httpStatus: 200 })).toEqual({ reason: 'preparation-failed' });
  // Only a refusal that names its status shows it.
  expect(feedFailureOf({ stage: 'media', reason: 'http-rejected', httpStatus: 502 })).toEqual({ reason: 'http-rejected', httpStatus: 502 });
  expect(feedFailureOf({ stage: 'identity', reason: 'catalog-unavailable', httpStatus: 500 })).toEqual({ reason: 'catalog-unavailable' });
  expect(feedFailureOf({ stage: 'identity', reason: 'media-not-found', httpStatus: 200 })).toEqual({ reason: 'media-not-found' });
  // A scheduled start crosses the boundary only with not-live-yet, and only bounded.
  const start = Date.UTC(2026, 10, 21);
  expect(feedFailureOf(playbackFailureView({ stage: 'stream', reason: 'not-live-yet', scheduledStartMs: start })))
    .toEqual({ reason: 'not-live-yet', scheduledStartMs: start });
  expect(playbackFailureView({ stage: 'stream', reason: 'media-not-found', scheduledStartMs: start })).toEqual({ stage: 'stream', reason: 'media-not-found' });
  expect(playbackFailureView({ stage: 'stream', reason: 'not-live-yet', scheduledStartMs: 1e17 })).toEqual({ stage: 'stream', reason: 'not-live-yet' });
  expect(playbackFailureView({ stage: 'stream', reason: 'https://example.invalid/?token=x' })).toEqual({ stage: 'stream' });
});

test('Twitch refusals map to Android\'s reasons', () => {
  expect(['network', 'expired', 'stale', 'invalidated', 'storage-failed', 'validation-failed', 'denied', 'cancelled',
    'cleanup-unconfirmed', 'invalid-response', 'busy', undefined].map(reason => twitchAccountFeedReason(reason as never)))
    .toEqual(['network-failed', 'login-expired', 'login-expired', 'login-expired', 'login-unavailable', 'login-rejected', 'login-rejected',
      'stopped', 'cleanup-failed', 'preparation-failed', 'preparation-failed', 'preparation-failed']);
  expect([401, 403, 429, 500, 404, undefined].map(twitchCatalogFeedReason)).toEqual(['catalog-connection-required',
    'catalog-connection-required', 'catalog-rate-limited', 'catalog-unavailable', 'catalog-unavailable', 'catalog-unavailable']);
  const media = (http: number | undefined, value: object) => twitchMediaReason(http, { checkpoint: 'response', ...value });
  expect(media(404, { refusal: 'http-status' })).toBe('media-not-found');
  expect(media(403, { refusal: 'http-status' })).toBe('http-rejected');
  expect(media(undefined, { refusal: 'policy' })).toBe('media-blocked');
  expect(media(undefined, { refusal: 'fetch-rejected' })).toBe('network-failed');
  expect(media(undefined, { refusal: 'fetch-timeout' })).toBe('network-failed');
  expect(media(undefined, { refusal: 'body-limit' })).toBe('playback-limit');
  expect(media(undefined, { refusal: 'load-timeout' })).toBe('preparation-timeout');
  expect(media(undefined, { refusal: 'sdk', sdkCategory: 6, sdkCode: 6007 })).toBe('license-failed');
  expect(media(undefined, { refusal: 'sdk', sdkCategory: 1, sdkCode: 1002 })).toBe('network-failed');
  expect(media(undefined, { refusal: 'sdk', sdkCategory: 3, sdkCode: 3016 })).toBe('player-failed');
});

// FeedWaitingStateTest.kt, with the same timings.
const epoch = 1_800_000_000_000;
const waitingState = (jitter = 0) => new FeedWaitingState(bound => Math.min(jitter, bound));
function dueAt(state: FeedWaitingState, now: number): number {
  let at = now;
  while (!state.takeDue(at)) { at += 1000; if (at - now >= 10_000_000) throw Error('never due'); }
  return at;
}
const channel = { kind: 'channel' } as const;

test('only not-live, not-airing, not-open and a live show that ended wait', () => {
  expect(feedWaitingSignal({ reason: 'not-live-yet', scheduledStartMs: epoch }, true)).toEqual({ kind: 'channel', startEpochMs: epoch });
  expect(feedWaitingSignal({ reason: 'not-live-yet', scheduledStartMs: epoch }, false)).toEqual({ kind: 'occurrence', startEpochMs: epoch });
  expect(feedWaitingSignal({ reason: 'channel-not-airing' }, true)).toEqual({ kind: 'channel' });
  expect(feedWaitingSignal({ reason: 'channel-not-open' }, false)).toEqual({ kind: 'channel', notOpen: true });
  expect(feedWaitingSignal({ reason: 'broadcast-ended' }, true)).toEqual({ kind: 'channel' });
  expect(feedWaitingSignal({ reason: 'broadcast-ended' }, false)).toBeUndefined();
  for (const reason of Object.keys(FEED_FAILURE_TEXT) as FeedFailureReason[])
    if (!['not-live-yet', 'channel-not-airing', 'channel-not-open', 'broadcast-ended'].includes(reason))
      expect(feedWaitingSignal({ reason }, true), reason).toBeUndefined();
});

test('waiting checks every minute, every 15 s near a known start, and never before an occurrence starts', () => {
  const s = waitingState();
  s.waiting(channel, true, 0, epoch);
  expect(s.takeDue(59_999)).toBeUndefined();
  const check = s.takeDue(60_000)!;
  expect(s.current(check)).toBe(true);
  expect(s.takeDue(120_000)).toBeUndefined();
  s.waiting(channel, false, 61_000, epoch + 61_000);
  expect(s.current(check)).toBe(false);
  expect(dueAt(s, 61_000)).toBe(121_000);
  const start = epoch + 10 * 60_000, known = { kind: 'channel', startEpochMs: start } as const;
  s.waiting(known, true, 0, epoch); expect(dueAt(s, 0)).toBe(60_000);
  s.waiting(known, true, 0, start - 150_000); expect(dueAt(s, 0)).toBe(30_000);
  s.waiting(known, true, 0, start - 120_000); expect(dueAt(s, 0)).toBe(15_000);
  s.waiting(known, true, 0, start + 120_000); expect(dueAt(s, 0)).toBe(15_000);
  s.waiting(known, true, 0, start + 121_000); expect(dueAt(s, 0)).toBe(60_000);
  const occurrence = waitingState(5_000), later = epoch + 30 * 60_000;
  occurrence.waiting({ kind: 'occurrence', startEpochMs: later }, true, 0, epoch);
  expect(dueAt(occurrence, 0)).toBeGreaterThanOrEqual(30 * 60_000);
  occurrence.waiting({ kind: 'occurrence', startEpochMs: later }, true, 0, later + 600_000);
  const fast = dueAt(occurrence, 0);
  expect(fast).toBeGreaterThanOrEqual(15_000); expect(fast).toBeLessThanOrEqual(17_000);
  const far = waitingState();
  far.waiting({ kind: 'occurrence', startEpochMs: epoch + 5 * 3_600_000 }, true, 0, epoch);
  expect(far.takeDue(5 * 3_600_000 - 1)).toBeUndefined(); expect(far.takeDue(5 * 3_600_000)).toBeDefined();
  // Jitter adds at most a tenth of the interval.
  const jittered = new FeedWaitingState(bound => bound * 5);
  jittered.waiting(channel, true, 0, epoch); expect(dueAt(jittered, 0)).toBe(66_000);
});

test('passing failures back off and give up after five; rate limits double; Check now restarts the cadence', () => {
  const s = waitingState();
  s.waiting(channel, true, 0, epoch);
  let now = dueAt(s, 0);
  const waits: number[] = [];
  for (let i = 0; i < 4; i++) {
    expect(s.transientFailure(false, now, epoch + now)).toBe('waiting');
    const next = dueAt(s, now); waits.push(next - now); now = next;
  }
  expect(waits).toEqual([60_000, 60_000, 120_000, 240_000]);
  expect(s.transientFailure(false, now, epoch + now)).toBe('gave-up');
  expect(s.active).toBe(false);
  expect(s.transientFailure(false, now, epoch + now)).toBe('not-waiting');
  const limited = waitingState();
  limited.waiting(channel, true, 0, epoch);
  limited.takeDue(60_000); limited.transientFailure(true, 60_000, epoch + 60_000);
  expect(dueAt(limited, 60_000) - 60_000).toBe(60_000);
  limited.transientFailure(true, 120_000, epoch + 120_000);
  expect(dueAt(limited, 120_000) - 120_000).toBe(120_000);
  limited.waiting(channel, true, 240_000, epoch + 240_000);
  expect(dueAt(limited, 240_000) - 240_000).toBe(60_000);
  const manual = waitingState();
  manual.waiting(channel, true, 0, epoch);
  expect(manual.checkNow(10_000)).toBe(true);
  const check = manual.takeDue(10_000)!;
  expect(manual.checkNow(10_500)).toBe(false);
  manual.deferred(check, 11_000);
  expect(manual.takeDue(25_999)).toBeUndefined(); expect(manual.takeDue(26_000)).toBeDefined();
});

test('a failure while waiting stays, rechecks the account once, rides out passing problems or leaves', () => {
  const s = waitingState();
  expect(s.failed({ reason: 'network-failed' }, true, true, 0, epoch)).toBe(false);
  expect(s.failed({ reason: 'not-live-yet' }, true, true, 0, epoch)).toBe(true);
  expect(s.kind).toBe('channel'); expect(s.lastCheckedEpochMs).toBe(epoch);
  expect(s.failed({ reason: 'abema-account-unavailable' }, true, true, 60_000, epoch + 60_000)).toBe(true);
  expect(s.accountRecheck).toBe(true); expect(s.takeDue(60_000)).toBeDefined();
  expect(s.failed({ reason: 'abema-account-unavailable' }, true, true, 61_000, epoch + 61_000)).toBe(false);
  expect(s.active).toBe(false);
  s.failed({ reason: 'not-live-yet' }, true, true, 0, epoch);
  expect(s.failed({ reason: 'http-rejected', httpStatus: 503 }, true, true, 60_000, epoch + 60_000)).toBe(true);
  expect(s.failed({ reason: 'catalog-rate-limited' }, true, true, 120_000, epoch + 120_000)).toBe(true);
  expect(s.failed({ reason: 'media-not-found', httpStatus: 403 }, true, true, 180_000, epoch + 180_000)).toBe(false);
  s.failed({ reason: 'not-live-yet', scheduledStartMs: epoch + 3_600_000 }, false, true, 0, epoch);
  expect([s.kind, s.startEpochMs]).toEqual(['occurrence', epoch + 3_600_000]);
  expect(s.failed({ reason: 'login-expired' }, false, true, 1, epoch)).toBe(false);
  s.failed({ reason: 'channel-not-open' }, true, true, 0, epoch);
  expect([s.kind, s.notOpen]).toEqual(['channel', true]);
  s.started(); expect([s.active, s.notOpen, s.lastCheckedEpochMs]).toEqual([false, false, undefined]);
});

// FeedWaitingMessageTest.kt: America/New_York, US English; 2026-11-20 21:00 local.
const zone = { timeZone: 'America/New_York', locale: 'en-US' };
const now = Date.parse('2026-11-21T02:00:00Z');
const clock = (epochMs: number, timeZone = zone.timeZone, locale = zone.locale) =>
  new Intl.DateTimeFormat(locale, { timeStyle: 'short', timeZone }).format(epochMs);
const message = (kind: 'channel' | 'occurrence', start?: number, checked?: number, extra = {}) =>
  feedWaitingMessage(kind, start, checked, now, { ...zone, ...extra });

test('the waiting pane counts down to a known start, names another day and its last check', () => {
  expect(clock(now).replaceAll(' ', ' ')).toBe('9:00 PM');
  const start = now + 29 * 60_000 + 30_000;
  expect(message('channel', start)).toBe(`Not live yet. Starts at ${clock(start)} (in 30 min).`);
  expect(message('occurrence', now + 45_000)).toBe(`Not live yet. Starts at ${clock(now + 45_000)} (in 45 s).`);
  const later = now + (2 * 60 + 5) * 60_000;
  expect(message('channel', later)).toBe(`Not live yet. Starts at ${clock(later)} (in 2 h 5 min).`);
  const afterMidnight = now + (3 * 60 + 5) * 60_000;
  expect(message('channel', afterMidnight)).toBe(`Not live yet. Starts Sat ${clock(afterMidnight)} (in 3 h 5 min).`);
  const tomorrow = now + 26 * 3_600_000;
  expect(message('channel', tomorrow)).toBe(`Not live yet. Starts Sat ${clock(tomorrow)} (in 26 h).`);
  const passed = now - 5 * 60_000;
  expect(message('occurrence', passed)).toBe(`Not live yet. Should have started at ${clock(passed)}.`);
  expect(message('channel')).toBe('Waiting for this channel to go live.');
  expect(message('occurrence')).toBe('Waiting for this broadcast to start.');
  expect(message('channel', undefined, undefined, { notOpen: true })).toBe('This channel isn\'t open for viewing right now. Waiting for it to open.');
  expect(message('occurrence', undefined, undefined, { notOpen: true })).toBe('Waiting for this broadcast to start.');
  expect(message('channel', undefined, now - 60_000)).toBe(`Waiting for this channel to go live.\nLast checked ${clock(now - 60_000)}`);
  // A waiting channel's scheduled program sits between them (#560).
  const next = now + 29 * 60_000, program = { title: '大相撲LIVE 13日目', startEpochMs: next, endEpochMs: next + 3_600_000, now: false };
  expect(message('channel', undefined, now - 60_000, { program }))
    .toBe(`Waiting for this channel to go live.\nNext: 大相撲LIVE 13日目 at ${clock(next)} (in 29 min).\nLast checked ${clock(now - 60_000)}`);
  const end = now + 4 * 3_600_000;
  expect(message('channel', undefined, undefined, { program: { ...program, startEpochMs: now - 60_000, endEpochMs: end, now: true } }))
    .toBe(`Waiting for this channel to go live.\nScheduled now: 大相撲LIVE 13日目 (until Sat ${clock(end)}).`);
  expect(message('occurrence', undefined, undefined, { program })).toBe('Waiting for this broadcast to start.');
  expect(feedWaitingMessage('channel', undefined, undefined, now, { timeZone: 'Asia/Tokyo', locale: 'en-GB',
    program: { ...program, startEpochMs: Date.parse('2026-11-21T02:30:00Z') } })).toBe('Waiting for this channel to go live.\nNext: 大相撲LIVE 13日目 at 11:30 (in 30 min).');
  expect(['1 s', '59 s', '1 min', '2 min', '59 min', '1 h', '1 h 1 min', '24 h']).toEqual(
    [1, 59_000, 60_000, 61_000, 59 * 60_000, 3_600_000, 3_600_001, 24 * 3_600_000].map(waitingRemaining));
});

test('the pane shows waiting with Check now, retry progress, or the failure with its action', () => {
  const base = { ready: false, failed: true, retrying: false, busy: false };
  expect(feedPane({ ...base, waiting: { kind: 'channel', notOpen: false, lastCheckedEpochMs: now } }, now, zone))
    .toEqual({ hidden: false, text: `Waiting for this channel to go live.\nLast checked ${clock(now)}`, action: { label: 'Check now', enabled: true } });
  expect(feedPane({ ...base, retrying: true, waiting: { kind: 'occurrence', notOpen: false } }, now, zone).action).toEqual({ label: 'Check now', enabled: false });
  expect(feedPane({ ...base, failed: false, retrying: true }, now)).toEqual({ hidden: false, text: 'Retrying this feed…', action: { label: 'Retrying…', enabled: false } });
  expect(feedPane({ ...base, failure: { reason: 'http-rejected', httpStatus: 503 } }, now))
    .toEqual({ hidden: false, text: 'The provider rejected a playback request. HTTP 503.', action: { label: 'Retry', enabled: true } });
  expect(feedPane({ ...base, busy: true, failure: { reason: 'network-failed' } }, now))
    .toEqual({ hidden: false, text: 'Playback connection interrupted.', action: { label: 'Retry', enabled: false } });
  expect(feedPane({ ...base, failure: { reason: 'login-rejected' } }, now))
    .toEqual({ hidden: false, text: 'Twitch rejected the saved login. Reconnect in Providers → Twitch.' });
  expect(feedPane({ ...base, failure: { reason: 'channel-not-open' }, notAiringCheckedAt: now }, now, zone).text)
    .toBe(channelNotAiringMessage({ reason: 'channel-not-open' }, now, zone));
  expect(feedPane({ ...base }, now)).toMatchObject({ text: 'The video player could not continue.', action: { label: 'Retry' } });
  expect(feedPane({ ...base, failed: false }, now)).toEqual({ hidden: false, text: 'Preparing this feed…' });
  expect(feedPane({ ...base, failed: false, ready: true }, now).hidden).toBe(true);
});

// A scripted provider: each source's loads take the next planned step.
async function openFeeds(page: Page) {
  const origin = new URL(test.info().project.use.baseURL as string).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { createAppViewer } from '/harness/src/app-viewer.ts';
    import { ProviderDefaultQuality } from '/harness/src/provider-quality.ts';
    const own = window.feedStates = { plans: {}, loads: {}, hold: false, release: [] };
    const sources = [{ id: 'owned:a', label: 'Owned channel', kind: 'provider', channel: true },
      { id: 'owned:b', label: 'Owned broadcast', kind: 'provider', channel: false }];
    own.viewer = createAppViewer({ sources, qualityStore: { read: async () => ({}), save: async () => ({}), subscribe: () => () => {} },
      lifecycle: { canWatch: () => true, retire: async () => {} },
      factory: (source, _core, changed) => {
        own.loads[source.id] = (own.loads[source.id] ?? 0) + 1;
        const step = (own.plans[source.id] ?? []).shift() ?? 'ready';
        let state = 'loading', paused = true;
        const observe = () => ({ id: source.id, state, paused, seeking: false, width: 0, height: 0, volume: 1, muted: true, seekable: false,
          qualities: [], quality: new ProviderDefaultQuality().snapshot(), playheadFormats: { basis: 'last-sdk-buffered-playhead' } });
        return { surface: document.createElement('div'), observe,
          load: async () => {
            if (own.hold) await new Promise(resolve => own.release.push(resolve));
            state = step === 'ready' ? 'ready' : 'failed'; changed(); return step === 'ready' ? 'completed' : 'failed';
          },
          failure: () => state === 'failed' ? step : undefined,
          play: async () => { if (state !== 'ready') return 'unavailable'; paused = false; changed(); return 'completed'; },
          pause() { paused = true; changed(); }, relativePlan: () => ({ outcome: 'unavailable' }), seekRelative: async () => 'unavailable',
          setGain() {}, setQuality: () => 'unavailable', setQualityPreferences: () => 'unavailable', dispose: async () => {} };
      },
      onEnter() { document.querySelector('.app-header').hidden = true; }, onExit() { document.querySelector('.app-header').hidden = false; } });
    own.watch = selection => { void own.viewer.watch(selection).catch(() => {}); };
  ` }));
  await page.goto('app.html');
  await expect.poll(() => page.evaluate(() => !!(window as any).feedStates)).toBe(true);
}
const plan = (page: Page, plans: Record<string, unknown[]>) => page.evaluate(value => { Object.assign((window as any).feedStates.plans, value); }, plans);
const watch = (page: Page, selection: Record<string, string | undefined>) => page.evaluate(value => (window as any).feedStates.watch(value), selection);
const loads = (page: Page) => page.evaluate(() => ({ ...(window as any).feedStates.loads }));
const pageClock = (page: Page, epochMs: number, style: 'short' | 'medium' = 'short') =>
  page.evaluate(([value, timeStyle]) => new Intl.DateTimeFormat(undefined, { timeStyle: timeStyle as 'short' }).format(value as number), [epochMs, style] as const);
test.afterEach(async ({ page }) => {
  if (!page.isClosed()) await page.evaluate(() => (window as any).feedStates?.viewer.stop().catch(() => {}));
});

test('each failed feed shows its reason\'s text and action, named for its feed', async ({ page }) => {
  await openFeeds(page);
  await plan(page, { 'owned:a': [{ stage: 'media', phase: 'media', reason: 'http-rejected', httpStatus: 503 }],
    'owned:b': [{ stage: 'account', phase: 'identity', reason: 'login-expired', accountReason: 'expired' }] });
  await page.evaluate(() => { (window as any).feedStates.hold = true; });
  await watch(page, { A: 'owned:a', B: 'owned:b' });
  await expect(page.locator('#message-A span')).toHaveText('Preparing this feed…');
  await page.evaluate(() => { const own = (window as any).feedStates; own.hold = false; for (const resolve of own.release.splice(0)) resolve(); });
  await expect(page.locator('#message-A span')).toHaveText('The provider rejected a playback request. HTTP 503.');
  await expect(page.getByRole('button', { name: 'A · Owned channel · Retry', exact: true })).toBeVisible();
  await expect(page.locator('#message-B span')).toHaveText('The saved Twitch login expired. Reconnect in Providers → Twitch.');
  await expect(page.locator('#retry-B')).toBeHidden();
  // Retry shows its progress, disabled, until the fresh attempt settles.
  await page.evaluate(() => { (window as any).feedStates.hold = true; });
  await page.getByRole('button', { name: 'A · Owned channel · Retry', exact: true }).click();
  await expect(page.getByRole('button', { name: 'A · Owned channel · Retrying…', exact: true })).toBeDisabled();
  await expect(page.locator('#message-A span')).toHaveText('Retrying this feed…');
  await page.evaluate(() => { const own = (window as any).feedStates; own.hold = false; for (const resolve of own.release.splice(0)) resolve(); });
  await expect(page.locator('#message-A')).toBeHidden(); await expect(page.locator('#retry-A')).toBeHidden();
  expect(await loads(page)).toEqual({ 'owned:a': 2, 'owned:b': 1 });
  // A failure with no classification still names a reason: its preparation, without an action.
  await page.evaluate(() => (window as any).feedStates.viewer.stop());
  await plan(page, { 'owned:a': [{ stage: 'unknown', phase: 'setup' }] });
  await watch(page, { A: 'owned:a', B: undefined });
  await expect(page.locator('#message-A span')).toHaveText('The provider could not prepare this feed.');
  await expect(page.locator('#retry-A')).toBeHidden();
});

test('a channel that isn\'t live waits, checks every minute, starts by itself and plays after a user pause', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-11-21T02:00:00Z') });
  await openFeeds(page);
  const offline = { stage: 'stream', phase: 'stream', reason: 'not-live-yet', httpStatus: 200 };
  await plan(page, { 'owned:a': [offline, offline, offline] });
  await watch(page, { A: 'owned:a', B: 'owned:b' });
  await expect(page.locator('#pane-B')).toBeVisible(); await expect(page.locator('#message-B')).toBeHidden();
  const first = await page.evaluate(() => Date.now());
  await expect(page.locator('#message-A span')).toHaveText(`Waiting for this channel to go live.\nLast checked ${await pageClock(page, first)}`, { useInnerText: true });
  const check = page.getByRole('button', { name: 'A · Owned channel · Check now', exact: true });
  await expect(check).toBeEnabled();
  // The user pauses the playing partner; the waiting feed's show then starts.
  if (!await page.locator('#transport').isVisible()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
  await expect(page.locator('#transport')).toHaveText('Pause'); await page.locator('#transport').click();
  await page.clock.pauseAt(first + 500);
  await page.clock.runFor(57_000);
  expect(await loads(page)).toEqual({ 'owned:a': 1, 'owned:b': 1 });
  // A minute plus at most 10% jitter: one check, the partner untouched.
  await page.clock.runFor(9_000);
  await expect.poll(() => loads(page)).toEqual({ 'owned:a': 2, 'owned:b': 1 });
  await expect(page.locator('#message-A span')).toContainText('Waiting for this channel to go live.');
  // Check now checks at once and restarts the cadence.
  await check.click();
  await expect.poll(() => loads(page)).toEqual({ 'owned:a': 3, 'owned:b': 1 });
  await check.click();
  await expect.poll(() => loads(page)).toEqual({ 'owned:a': 4, 'owned:b': 1 });
  await expect(page.locator('#message-A')).toBeHidden(); await expect(page.locator('#retry-A')).toBeHidden();
  await expect(page.locator('#transport')).toHaveText('Pause');
  expect(await page.evaluate(async () => (await import('/harness/src/shared-viewer.ts')).mountedViewerObservation()))
    .toMatchObject({ desiredPlaying: true, waiting: {}, feeds: { A: { state: 'ready', paused: false }, B: { state: 'ready', paused: false } } });
  // Nothing checks after it went live.
  await page.clock.runFor(10 * 60_000);
  expect(await loads(page)).toEqual({ 'owned:a': 4, 'owned:b': 1 });
});

test('a broadcast that hasn\'t started counts down and isn\'t checked before its start', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-11-21T02:00:00Z') });
  await openFeeds(page);
  await page.clock.pauseAt(new Date('2026-11-21T02:00:01Z'));
  const start = Date.parse('2026-11-21T02:30:01Z');
  await plan(page, { 'owned:b': [{ stage: 'stream', phase: 'slot', reason: 'not-live-yet', scheduledStartMs: start, httpStatus: 200 }] });
  await watch(page, { A: undefined, B: 'owned:b' });
  const checked = await page.evaluate(() => Date.now());
  await expect(page.locator('#message-B span')).toHaveText(
    `Not live yet. Starts at ${await pageClock(page, start)} (in 30 min).\nLast checked ${await pageClock(page, checked)}`, { useInnerText: true });
  await expect(page.getByRole('button', { name: 'B · Owned broadcast · Check now', exact: true })).toBeEnabled();
  await page.clock.runFor(29 * 60_000);
  await expect(page.locator('#message-B span')).toContainText('(in 1 min).');
  expect(await loads(page)).toEqual({ 'owned:b': 1 });
  // The first check comes at its start, delayed by at most 10% jitter.
  await page.clock.runFor(4 * 60_000);
  await expect.poll(() => loads(page)).toEqual({ 'owned:b': 2 });
  await expect(page.locator('#message-B')).toBeHidden();
});

test('passing failures while waiting give up after five checks and show the failure with Retry', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-11-21T02:00:00Z') });
  await openFeeds(page);
  await page.clock.pauseAt(new Date('2026-11-21T02:00:01Z'));
  const network = { stage: 'stream', phase: 'stream', reason: 'network-failed' };
  await plan(page, { 'owned:a': [{ stage: 'stream', phase: 'channel', reason: 'channel-not-open' }, network, network, network, network, network] });
  await watch(page, { A: 'owned:a', B: undefined });
  await expect(page.locator('#message-A span')).toContainText('This channel isn\'t open for viewing right now. Waiting for it to open.');
  for (let i = 0; i < 20 && (await loads(page))['owned:a'] < 6; i++) await page.clock.runFor(60_000);
  await expect.poll(() => loads(page)).toEqual({ 'owned:a': 6 });
  await expect(page.locator('#message-A span')).toHaveText('Playback connection interrupted.');
  await expect(page.getByRole('button', { name: 'A · Owned channel · Retry', exact: true })).toBeEnabled();
  await page.clock.runFor(30 * 60_000);
  expect(await loads(page)).toEqual({ 'owned:a': 6 });
});

test('a Twitch channel that is offline waits, then plays once it is live', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin, media = fileURLToPath(new URL('../build/public/media/a/', import.meta.url));
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route('https://usher.ttvnw.net/**', async route => {
    const url = new URL(route.request().url()), name = url.pathname.endsWith('/virtualjapan.m3u8') ? 'master.m3u8' : url.pathname.split('/').at(-1)!;
    if (!/^(?:master|media_[01])\.m3u8$|^(?:init-stream[01]\.m4s|chunk-stream[01]-[0-9]{5}\.m4s)$/.test(name)) return route.abort();
    await route.fulfill({ status: 200, headers: { 'access-control-allow-origin': origin },
      contentType: name.endsWith('.m3u8') ? 'application/x-mpegURL' : 'video/mp4', body: await readFile(resolve(media, name)) });
  });
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { bootApp } from '/harness/src/app-main.ts';
    import { BrowserAppPlayback } from '/harness/src/app-playback.ts';
    import { AppConfigStore } from '/harness/src/app-config.ts';
    const own = window.twitchOffline = { live: false, users: true, requests: [] };
    const account = { current: () => true, onInvalidated: () => () => {},
      async request(raw) {
        const url = new URL(raw); own.requests.push(url.pathname);
        if (url.pathname === '/gql') return Response.json({ data: { streamPlaybackAccessToken: {
          signature: 'ownedsignature', value: 'ownedopaquevalue', authorization: { isForbidden: false, forbiddenReasonCode: 'NONE' } } } });
        if (url.pathname === '/helix/streams') return Response.json({ data: own.live ? [{ user_id: '123', user_login: 'virtualjapan', type: 'live' }] : [], pagination: {} });
        return Response.json({ data: own.users ? [{ id: '123', login: 'virtualjapan', display_name: 'Virtual Japan' }] : [] });
      } };
    const accounts = { get: () => account, subscribe: () => () => {} };
    await new AppConfigStore().change(config => { ${withSavedStreams('config')} const provider = config.providers[1];
      config.assignments.A = { instanceId: provider.id, itemId: provider.streams[2].id }; config.assignments.B = null; return config; });
    void bootApp(new BrowserAppPlayback(accounts));
  ` }));
  await page.goto('app.html');
  await expect(page.locator('#watch')).toBeEnabled(); await page.locator('#watch').click();
  await expect(page.locator('#message-A span')).toContainText('Waiting for this channel to go live.\nLast checked ', { useInnerText: true });
  const check = page.getByRole('button', { name: 'A · Twitch · Virtual Japan · Live · Check now', exact: true });
  await expect(check).toBeEnabled();
  expect(await page.evaluate(() => (window as any).twitchOffline.requests)).toEqual(['/helix/users', '/helix/streams']);
  await page.evaluate(() => { (window as any).twitchOffline.live = true; });
  await check.click();
  await expect.poll(() => page.evaluate(() => { const videos = [...document.querySelectorAll('video')]; return videos.length === 1 && videos[0].currentTime > .2 && !videos[0].paused; }), { timeout: 15000 }).toBe(true);
  await expect(page.locator('#message-A')).toBeHidden();
  // A broadcaster that doesn't exist is Android's missing stream, not a wait.
  if (!await page.locator('#stop').isVisible()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
  await page.locator('#stop').click(); await page.locator('#confirm-stop').click(); await expect(page.locator('video')).toHaveCount(0);
  await page.evaluate(() => { (window as any).twitchOffline.users = false; });
  await page.locator('#watch').click();
  await expect(page.locator('#message-A span')).toHaveText('The stream could not be found. A live channel may be offline.');
  await expect(page.getByRole('button', { name: 'A · Twitch · Virtual Japan · Live · Retry', exact: true })).toBeEnabled();
});
