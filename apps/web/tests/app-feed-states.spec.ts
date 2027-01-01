import { expect, test, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { withSavedStreams } from './app-saved-streams';
import { FEED_FAILURE_REASONS, coreFeedReason, feedFailure, mediaGaveUpReason, reportedObservation, webFeedReason,
  type FeedObservation } from '../src/feed-failure';
import { localTextFormats, renderText } from '../src/core-text';
import { feedPane } from '../src/feed-pane';
import { failureObservation, feedFailureOf, playbackFailureView, type PlaybackFailure } from '../src/playback-failure';
import { twitchAccessFeedReason, twitchAccountFeedReason, twitchCatalogFeedReason, twitchPlayerFailure,
  twitchRequestReason } from '../src/twitch-feed-failure';
import { AppCatalogError } from '../src/app-services';
import { abemaAppRequestReason, abemaMediaRequestReason } from '../src/abema-feed-failure';
import type { TimingCore } from '../src/player';
import { playbackFailureEntries } from '../src/diagnostics';
import { diagnosticFields, type DiagnosticField, type DiagnosticTag } from '../src/diagnostic-fields';
import { coreFailure } from '../src/app-route-run';
import { PER_INSTANCE, RouteEngineHost, RouteRuns, type RunEffect, type RunFeedView } from '../src/route-engine-host';

// Feed failure messages and waiting for live shows (#971, #587). The shared
// core decides them and writes their English (#991); the web maps its
// classification and renders the text.

// The core's Node module: the same wasm the viewer loads in the browser.
const core: TimingCore = createRequire(import.meta.url)('../../../build/core/node/tachiai_core_web.js');

test('the web\'s reasons name exactly the core\'s reasons', () => {
  for (const reason of FEED_FAILURE_REASONS) {
    expect(webFeedReason(coreFeedReason(reason))).toBe(reason);
    expect(core.feedFailureIsValid(feedFailure(coreFeedReason(reason)))).toBe(true);
  }
  expect(coreFeedReason('abema-account-unavailable')).toBe('abemaAccountUnavailable');
  expect(new Set(FEED_FAILURE_REASONS.map(coreFeedReason)).size).toBe(39);
});

// Play, Pause or a timing action ends every feed's automatic retry burst
// (#1315): the route engine host drops each pending attempt and starts the
// count again, as Android's cancelRetryPlaybackIntent.
test('ending the automatic retry bursts drops a pending attempt; the next failure starts a new burst', async () => {
  const effects: RunEffect[] = [], views = new Map<number, RunFeedView>();
  let runs: RouteRuns | undefined;
  const host = new RouteEngineHost(core, PER_INSTANCE, effect => { runs?.handle(effect); }, () => runs?.settled());
  runs = new RouteRuns(() => host, core);
  runs.start(1, [{ feed: 0, instanceId: '00000000-0000-4000-8000-00000000000a', service: 'twitch' }], [],
    { effects: value => { effects.push(...value); }, feeds: value => { for (const view of value) views.set(view.feed, view); } });
  // A live feed that played just before an HTTP 503 schedules its first attempt 1 s later.
  const fail = () => {
    runs!.event(1, { kind: 'feedObserved', feed: 0, blocked: false,
      sample: { activity: 'ready', playing: true, playWhenReady: true, error: false, clockMs: 1000, liveClock: true } });
    runs!.event(1, { kind: 'feedFailed', feed: 0, failure: feedFailure('httpRejected', { httpStatus: 503 }), waiting: false, retryable: true, live: true });
  };
  const automatic = () => effects.filter(effect => effect.kind === 'retryFeeds' && effect.retry === 'automatic').length;
  fail();
  expect(views.get(0)?.recovery).toEqual({ attempt: null, pending: true, exhausted: false });
  runs.event(1, { kind: 'burstsCancelled' });
  expect(views.get(0)?.recovery).toEqual({ attempt: null, pending: false, exhausted: false });
  await new Promise(resolve => setTimeout(resolve, 1500));
  expect(automatic()).toBe(0);
  // The next failure starts again from the first attempt.
  fail();
  expect(views.get(0)?.recovery).toEqual({ attempt: null, pending: true, exhausted: false });
  await expect.poll(automatic, { timeout: 2500 }).toBe(1);
  expect(views.get(0)?.recovery).toEqual({ attempt: 1, pending: false, exhausted: false });
  runs.stopAll(); host.close();
});

// #722: a live feed's unspecified I/O failure of its media source soon
// after a period boundary schedules an automatic attempt, as on Android: the
// page sends its player's evidence with the failure, and the core's rule
// decides. Without the evidence, long after the boundary, or for a replay,
// the failure is not retried.
test('a live feed\'s I/O failure near a period boundary is retried by the core\'s rule, with the player\'s evidence (#722)', () => {
  const failure = coreFailure(feedFailureOf(core, { stage: 'media', phase: 'media', reason: 'player-failed', playerCategory: 'ioUnspecified' }), true);
  expect(failure.player).toEqual({ category: 'ioUnspecified', code: null });
  const playerFailure = core.shakaPlayerFailureEvidence(1, 1001);
  expect(playerFailure).toEqual({ category: 'ioUnspecified', sourceError: true, manifestStale: false });
  const cases: [string, Partial<Extract<Parameters<RouteRuns['event']>[1], { kind: 'feedFailed' }>>, boolean][] = [
    ['soon after a boundary', { playerFailure, periodBoundaryAgeMs: 1500, live: true }, true],
    ['without the evidence', { live: true }, false],
    ['with no boundary', { playerFailure, periodBoundaryAgeMs: null, live: true }, false],
    ['long after a boundary', { playerFailure, periodBoundaryAgeMs: 61_000, live: true }, false],
    ['of a replay', { playerFailure, periodBoundaryAgeMs: 1500, live: false }, false],
  ];
  for (const [name, fields, pending] of cases) {
    const views = new Map<number, RunFeedView>();
    let runs: RouteRuns | undefined;
    const host = new RouteEngineHost(core, PER_INSTANCE, effect => { runs?.handle(effect); }, () => runs?.settled());
    runs = new RouteRuns(() => host, core);
    runs.start(1, [{ feed: 0, instanceId: '00000000-0000-4000-8000-00000000000a', service: 'abema' }], [],
      { effects: () => {}, feeds: value => { for (const view of value) views.set(view.feed, view); } });
    runs.event(1, { kind: 'feedObserved', feed: 0, blocked: false,
      sample: { activity: 'ready', playing: true, playWhenReady: true, error: false, clockMs: 1000, liveClock: true } });
    const event = { kind: 'feedFailed' as const, feed: 0, failure, waiting: false, retryable: true, live: true, ...fields };
    // The desktop's main process reads the page's event with the core.
    expect(core.pageRunEvent(JSON.stringify(event)), name).not.toBeNull();
    runs.event(1, event);
    expect(views.get(0)?.recovery, name).toEqual({ attempt: null, pending, exhausted: false });
    runs.stopAll(); host.close();
  }
});

// The burst judges sustained playback from the feed's observations, as on
// Android (#1381): a minute of advancing clock resets its count, ends the
// route recovery pass and drops a pending attempt; a clock that stands
// still does not.
test('a minute of advancing playback, judged by the core, resets the retry burst', () => {
  for (const advancing of [true, false]) {
    const views = new Map<number, RunFeedView>();
    let runs: RouteRuns | undefined, clock = 0;
    const host = new RouteEngineHost(core, PER_INSTANCE, effect => { runs?.handle(effect); }, () => runs?.settled(), () => clock);
    runs = new RouteRuns(() => host, core);
    runs.start(1, [{ feed: 0, instanceId: '00000000-0000-4000-8000-00000000000a', service: 'twitch' }], [],
      { effects: () => {}, feeds: value => { for (const view of value) views.set(view.feed, view); } });
    const observe = (clockMs: number) => runs!.event(1, { kind: 'feedObserved', feed: 0, blocked: false,
      sample: { activity: 'ready', playing: true, playWhenReady: true, error: false, clockMs, liveClock: true } });
    observe(0);
    runs.event(1, { kind: 'feedFailed', feed: 0, failure: feedFailure('httpRejected', { httpStatus: 503 }), waiting: false, retryable: true, live: true });
    expect(views.get(0)?.recovery).toEqual({ attempt: null, pending: true, exhausted: false });
    for (clock = 500; clock <= 61_500; clock += 500) observe(advancing ? clock : 0);
    expect(views.get(0)?.recovery).toEqual({ attempt: null, pending: !advancing, exhausted: false });
    runs.stopAll(); host.close();
  }
});

test('the web\'s closed failure classification falls back to Android\'s reason for its step', () => {
  const reason = (value: PlaybackFailure | undefined) => feedFailureOf(core, value);
  expect(reason(undefined)).toEqual(feedFailure('playerFailed'));
  expect(reason({ stage: 'timeout' })).toEqual(feedFailure('preparationTimeout'));
  expect(reason({ stage: 'cleanup', phase: 'setup' })).toEqual(feedFailure('cleanupFailed'));
  expect(reason({ stage: 'cancelled' })).toEqual(feedFailure('stopped'));
  expect(reason({ stage: 'media', phase: 'media' })).toEqual(feedFailure('playerFailed'));
  expect(reason({ stage: 'unknown', phase: 'setup' })).toEqual(feedFailure('preparationFailed'));
  expect(reason({ stage: 'stream', phase: 'gql', httpStatus: 200 })).toEqual(feedFailure('preparationFailed'));
  // Only a refusal that names its status shows it.
  expect(reason({ stage: 'media', reason: 'http-rejected', httpStatus: 502 })).toEqual(feedFailure('httpRejected', { httpStatus: 502 }));
  expect(reason({ stage: 'identity', reason: 'catalog-unavailable', httpStatus: 500 })).toEqual(feedFailure('catalogUnavailable'));
  expect(reason({ stage: 'identity', reason: 'media-not-found', httpStatus: 200 })).toEqual(feedFailure('mediaNotFound'));
  // The core's rule, as Android's (#1185): any refusal's status, 100 to 599 but 200.
  expect(reason({ stage: 'stream', phase: 'program', reason: 'http-rejected', httpStatus: 204 })).toEqual(feedFailure('httpRejected', { httpStatus: 204 }));
  expect(reason({ stage: 'media', reason: 'player-failed', httpStatus: 403 })).toEqual(feedFailure('playerFailed'));
  // A player failure carries only its neutral category, never an SDK number.
  expect(reason(playbackFailureView(core, { stage: 'media', reason: 'player-failed', playerCategory: 'behindLiveWindow' })))
    .toEqual(feedFailure('playerFailed', { player: { category: 'behindLiveWindow', code: null } }));
  expect(playbackFailureView(core, { stage: 'media', reason: 'player-failed', playerCategory: 'fell-behind' })).toEqual({ stage: 'media', reason: 'player-failed' });
  expect(playbackFailureView(core, { stage: 'media', reason: 'network-failed', playerCategory: 'other' })).toEqual({ stage: 'media', reason: 'network-failed' });
  // A scheduled start crosses the boundary only with not-live-yet, and only bounded.
  const start = Date.UTC(2026, 10, 21);
  expect(reason(playbackFailureView(core, { stage: 'stream', reason: 'not-live-yet', scheduledStartMs: start })))
    .toEqual(feedFailure('notLiveYet', { scheduledStartEpochMs: start }));
  expect(playbackFailureView(core, { stage: 'stream', reason: 'media-not-found', scheduledStartMs: start })).toEqual({ stage: 'stream', reason: 'media-not-found' });
  expect(playbackFailureView(core, { stage: 'stream', reason: 'not-live-yet', scheduledStartMs: 1e17 })).toEqual({ stage: 'stream', reason: 'not-live-yet' });
  expect(playbackFailureView(core, { stage: 'stream', reason: 'https://example.invalid/?token=x' })).toEqual({ stage: 'stream' });
  expect(playbackFailureView(core, { stage: 'stream', reason: 'stream-removed' })).toEqual({ stage: 'stream', reason: 'stream-removed' });
  // A single failure is recorded as Android's fail(value) records it.
  expect(failureObservation(core, { stage: 'cancelled', reason: 'stopped' }).kind).toBe('remember');
  expect(failureObservation(core, { stage: 'unknown', phase: 'setup' }).kind).toBe('fallback');
  expect(failureObservation(core, { stage: 'account', reason: 'login-expired' }).kind).toBe('terminal');
});

// A failed feed's diagnostic line names the step ABEMA's provider worker
// refused in (#1221); the closed view drops any other value.
test('an ABEMA failure line names the step its provider worker refused in', () => {
  const failure = playbackFailureView(core, { stage: 'stream', phase: 'selection', workerStage: 'SOURCE', httpStatus: 200 })!;
  expect(failure).toEqual({ stage: 'stream', phase: 'selection', workerStage: 'SOURCE', httpStatus: 200 });
  expect(feedFailureOf(core, failure)).toEqual(feedFailure('preparationFailed'));
  expect(playbackFailureView(core, { stage: 'stream', workerStage: 'https://abema.example.invalid/x.js' })).toEqual({ stage: 'stream' });
  const lines = core as unknown as { diagnosticLine(tag: DiagnosticTag, fields: DiagnosticField[]): string };
  expect(lines.diagnosticLine('abemaPlayback', diagnosticFields(playbackFailureEntries('live', failure))))
    .toBe('TachiaiCachedAbema kind=LIVE helper=FAILED stage=STREAM phase=SELECTION worker=SOURCE http=200 failure=UNKNOWN');
});

test('the core\'s latch decides which observed failure a feed reports', () => {
  const report = (observations: FeedObservation<PlaybackFailure>[]) => reportedObservation(core, observations, failure => feedFailureOf(core, failure));
  const network: PlaybackFailure = { stage: 'media', phase: 'media', reason: 'network-failed' };
  const missing: PlaybackFailure = { stage: 'media', phase: 'media', reason: 'media-not-found', httpStatus: 404 };
  const refused: PlaybackFailure = { stage: 'media', phase: 'media', reason: 'http-rejected', httpStatus: 403 };
  const player: PlaybackFailure = { stage: 'media', phase: 'media', reason: 'player-failed', playerCategory: 'ioUnspecified' };
  const behind: PlaybackFailure = { stage: 'media', phase: 'media', reason: 'player-failed', playerCategory: 'behindLiveWindow' };
  const expired: PlaybackFailure = { stage: 'account', reason: 'login-expired' };
  expect(report([])).toBeUndefined();
  expect(report([{ kind: 'terminal', failure: network }])).toBe(network);
  // A terminal failure supersedes an earlier retryable observation…
  expect(report([{ kind: 'remember', failure: network }, { kind: 'terminal', failure: expired }])).toBe(expired);
  expect(report([{ kind: 'remember', failure: network }, { kind: 'terminal', failure: player }])).toBe(player);
  expect(report([{ kind: 'remember', failure: missing }, { kind: 'terminal', failure: behind }])).toBe(behind);
  // …but never hides a refusal observed first.
  expect(report([{ kind: 'remember', failure: refused }, { kind: 'terminal', failure: player }])).toBe(refused);
  // A fallback fills only an empty latch; a stop after a cause changes nothing.
  expect(report([{ kind: 'terminal', failure: expired }, { kind: 'fallback', failure: { stage: 'unknown' } }])).toBe(expired);
  expect(report([{ kind: 'terminal', failure: network }, { kind: 'remember', failure: { stage: 'cancelled', reason: 'stopped' } }])).toBe(network);
});

// A manifest or segment the core's retry rule gave up on without a usable
// answer (#1346, user decision 2026-12-08): the feed reports the core's reason
// for that request, as Android does, not the player failure that follows. A
// decoder or format failure stays the player's.
test('a media request given up without an answer is reported over the player failure', () => {
  const report = (observations: FeedObservation<PlaybackFailure>[]) => reportedObservation(core, observations, failure => feedFailureOf(core, failure));
  const viewer = (failure: PlaybackFailure | undefined) => renderText(core.feedFailureText(core.feedFailureMessage(
    feedFailureOf(core, failure), true, null)), localTextFormats({ timeZone: 'UTC', locale: 'en-US' }));
  expect(['noAnswer', 'partialBody'].map(kind => mediaGaveUpReason(core, { kind } as never))).toEqual(['network-failed', 'network-failed']);
  expect([{ kind: 'answered', httpStatus: 403 }, { kind: 'answered', httpStatus: 404 }, { kind: 'stale' }, { kind: 'refused' }, { kind: 'cancelled' }, undefined]
    .map(outcome => mediaGaveUpReason(core, outcome as never))).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
  // ABEMA's frame: a media request without a usable answer is the same reason.
  expect(abemaMediaRequestReason(core, { failure: 'NO_ANSWER', http: 0 })).toBe('network-failed');
  // Twitch: the refused request, then the player's failure that it causes.
  const gaveUp: PlaybackFailure = { stage: 'media', phase: 'media', reason: 'network-failed' };
  for (const playerCategory of ['ioConnectionFailed', 'ioConnectionTimeout', 'ioUnspecified'] as const) {
    const player: PlaybackFailure = { stage: 'media', phase: 'media', reason: 'player-failed', playerCategory };
    const reported = report([{ kind: 'gaveUp', failure: gaveUp }, failureObservation(core, player)]);
    expect(reported).toBe(gaveUp); expect(viewer(reported)).toBe('Playback connection interrupted.');
    // Without the given-up request, the player's failure is reported as before.
    expect(report([{ kind: 'remember', failure: gaveUp }, failureObservation(core, player)])).toBe(player);
  }
  // A refusal observed first is still never hidden.
  const refused: PlaybackFailure = { stage: 'media', phase: 'media', reason: 'http-rejected', httpStatus: 403 };
  expect(report([{ kind: 'remember', failure: refused }, { kind: 'gaveUp', failure: gaveUp },
    failureObservation(core, { stage: 'media', phase: 'media', reason: 'player-failed', playerCategory: 'ioUnspecified' })])).toBe(refused);
  // A decoder or format failure (Shaka's media category) stays the player's.
  const shaka = twitchPlayerFailure(core, { checkpoint: 'sdk', refusal: 'sdk', sdkCategory: 3, sdkCode: 3016 }, false);
  const decoder: PlaybackFailure = { stage: 'media', phase: 'media', reason: shaka.reason, playerCategory: shaka.category };
  expect(report([{ kind: 'remember', failure: gaveUp }, failureObservation(core, decoder)])).toBe(decoder);
  expect(viewer(decoder)).toBe('The video player could not continue.');
});

// #1348 (user decision 2026-12-08): a media request the core's retry rule
// gave up on after HTTP answers it retries (408, 429 or 5xx) is reported as
// the provider's refusal with the last answer's status, over the player
// failure that follows, on every platform. ABEMA's frame already showed it.
test('a media request given up after retried HTTP answers is reported with its last status', () => {
  const report = (observations: FeedObservation<PlaybackFailure>[]) => reportedObservation(core, observations, failure => feedFailureOf(core, failure));
  const viewer = (failure: PlaybackFailure | undefined) => renderText(core.feedFailureText(core.feedFailureMessage(
    feedFailureOf(core, failure), true, null)), localTextFormats({ timeZone: 'UTC', locale: 'en-US' }));
  expect([408, 429, 500, 503, 599].map(httpStatus => mediaGaveUpReason(core, { kind: 'answered', httpStatus })))
    .toEqual(Array(5).fill('http-rejected'));
  // ABEMA's frame: the same reason and status as before.
  for (const http of [503, 429, 403]) expect(abemaMediaRequestReason(core, { failure: 'REFUSED', http })).toBe('http-rejected');
  expect(abemaMediaRequestReason(core, { failure: 'REFUSED', http: 404 })).toBe('media-not-found');
  // Twitch: the refused request, then the player's failure that it causes.
  for (const httpStatus of [503, 429]) {
    const gaveUp: PlaybackFailure = { stage: 'media', phase: 'media', reason: 'http-rejected', httpStatus };
    const player: PlaybackFailure = { stage: 'media', phase: 'media', reason: 'player-failed', playerCategory: 'ioUnspecified' };
    const reported = report([{ kind: 'gaveUp', failure: gaveUp }, failureObservation(core, player)]);
    expect(reported).toBe(gaveUp);
    expect(viewer(reported)).toBe(`The provider rejected a playback request. HTTP ${httpStatus}.`);
    // As an ordinary observation, the player's failure was reported instead.
    expect(report([{ kind: 'remember', failure: gaveUp }, failureObservation(core, player)])).toBe(player);
  }
});

// #1661 (user decision, 2026-12-13): a live Twitch feed that a 404 ended says
// that its stream was not found. Only the text differs from the player failure
// it was before; a feed behind its live window stays that.
test('a missing live Twitch stream is the player\'s failure with its cause', () => {
  const http = { kind: 'answered', httpStatus: 404 } as const;
  expect([core.liveStreamMissing(http, true), core.liveStreamMissing(http, false)]).toEqual([true, false]);
  const viewer = (failure: PlaybackFailure) => renderText(core.feedFailureText(core.feedFailureMessage(
    feedFailureOf(core, failure), true, null)), localTextFormats({ timeZone: 'UTC', locale: 'en-US' }));
  const refused: PlaybackFailure = { stage: 'media', phase: 'media', reason: 'media-not-found', httpStatus: 404 };
  // Loading fails without Shaka's error numbers; a playing feed has them.
  for (const sdk of [{}, { sdkCategory: 1, sdkCode: 1002 }]) {
    const failed = (behind: boolean, missing: boolean): PlaybackFailure => {
      const { reason, category } = twitchPlayerFailure(core, { checkpoint: 'response', refusal: 'http-status', ...sdk }, behind, missing);
      return { stage: 'media', phase: 'media', reason, ...(category ? { playerCategory: category } : {}), httpStatus: 404 };
    };
    const before = failed(false, false), missing = failed(false, true);
    expect(missing).toEqual({ ...before, playerCategory: 'liveStreamMissing' });
    expect(reportedObservation(core, [{ kind: 'remember', failure: refused }, failureObservation(core, missing)],
      failure => feedFailureOf(core, failure))).toBe(missing);
    expect([viewer(before), viewer(missing)]).toEqual(['The video player could not continue.',
      'The stream could not be found. A live channel may be offline. HTTP 404.']);
    // The route engine, waiting and the feed's action see no difference.
    const [was, is] = [before, missing].map(failure => feedFailureOf(core, failure));
    expect(coreFailure(is)).toEqual(coreFailure(was));
    expect([core.feedWaitingSignal(is, true), core.feedRecoveryAction(is)]).toEqual([core.feedWaitingSignal(was, true), core.feedRecoveryAction(was)]);
    expect(failed(true, true)).toEqual(failed(true, false));
  }
  // A license failure stays one.
  expect(twitchPlayerFailure(core, { checkpoint: 'sdk', refusal: 'sdk', sdkCategory: 6, sdkCode: 6007 }, false, true)).toEqual({ reason: 'license-failed' });
});

test('Twitch refusals map to Android\'s reasons', () => {
  expect(['missing', 'network', 'expired', 'stale', 'invalidated', 'storage-failed', 'validation-failed', 'denied', 'cancelled',
    'cleanup-unconfirmed', 'invalid-response', 'busy', undefined].map(reason => twitchAccountFeedReason(core, reason as never)))
    .toEqual(['login-missing', 'network-failed', 'login-expired', 'login-expired', 'login-expired', 'login-unavailable', 'login-rejected', 'login-rejected',
      // An unusable answer is Android's temporary failure: a network failure (#1491).
      'stopped', 'cleanup-failed', 'network-failed', 'preparation-failed', 'preparation-failed']);
  // A Helix request's catalog failure, as Android's catalogValue.
  expect([new AppCatalogError('ACCESS_REQUIRED'), new AppCatalogError('NOT_VERIFIED'), new AppCatalogError('RATE_LIMITED'),
    new AppCatalogError('TEMPORARY'), new AppCatalogError('NOT_FOUND'), new AppCatalogError('UNSUPPORTED'),
    new AppCatalogError('INVALID_INPUT'), Error('plain'), undefined].map(error => twitchCatalogFeedReason(core, error)))
    .toEqual(['catalog-connection-required', 'catalog-connection-required', 'catalog-rate-limited', 'catalog-unavailable',
      'media-not-found', 'unsupported-media', 'preparation-failed', 'catalog-unavailable', 'catalog-unavailable']);
  // Playback access (Android's ACCESS): a missing stream, an HTTP refusal, or
  // an answered but unusable token.
  expect([404, 403, 500, 200, undefined].map(status => twitchAccessFeedReason(core, status)))
    .toEqual(['media-not-found', 'http-rejected', 'http-rejected', 'preparation-failed', 'preparation-failed']);
  // A refused media request, before the player fails.
  expect(twitchRequestReason(core, 404, 'http-status')).toBe('media-not-found');
  expect(twitchRequestReason(core, 403, 'http-status')).toBe('http-rejected');
  // Any refused status is an HTTP refusal, as on Android (#1234): a redirect
  // without a Location, an unexpected success, or an unreadable status.
  expect([302, 304, 204, 100, undefined].map(status => twitchRequestReason(core, status, 'http-status')))
    .toEqual(['http-rejected', 'http-rejected', 'http-rejected', 'http-rejected', 'http-rejected']);
  expect(twitchRequestReason(core, undefined, 'policy')).toBe('media-blocked');
  expect(twitchRequestReason(core, undefined, 'fetch-rejected')).toBe('network-failed');
  expect(twitchRequestReason(core, undefined, 'fetch-timeout')).toBe('network-failed');
  expect(twitchRequestReason(core, undefined, 'body-read')).toBe('network-failed');
  expect(twitchRequestReason(core, undefined, 'body-limit')).toBe('playback-limit');
  // A playlist the core's admission refused, as Android's parser (#1497).
  expect(twitchRequestReason(core, undefined, 'playlist-unsupported')).toBe('unsupported-media');
  expect(twitchRequestReason(core, undefined, 'encryption-unsupported')).toBe('unsupported-media');
  expect(twitchRequestReason(core, undefined, 'fetch-aborted')).toBeUndefined();
  expect(twitchRequestReason(core, 200, undefined)).toBeUndefined();
  // The player's own failure: a license failure, or the player's with a neutral category.
  const shaka = (sdkCategory: number | undefined, sdkCode: number | undefined, behind: boolean) =>
    twitchPlayerFailure(core, { checkpoint: 'sdk', refusal: 'sdk', sdkCategory, sdkCode }, behind);
  expect(shaka(6, 6007, false)).toEqual({ reason: 'license-failed' });
  expect(shaka(6, 6007, true)).toEqual({ reason: 'license-failed' });
  expect(shaka(3, 3016, false)).toEqual({ reason: 'player-failed', category: 'unspecified' });
  expect(shaka(1, 1002, false)).toEqual({ reason: 'player-failed', category: 'ioConnectionFailed' });
  expect(shaka(1, 1003, false)).toEqual({ reason: 'player-failed', category: 'ioConnectionTimeout' });
  expect(shaka(1, 1001, false)).toEqual({ reason: 'player-failed', category: 'ioUnspecified' });
  expect(shaka(undefined, undefined, false)).toEqual({ reason: 'player-failed' });
  expect(shaka(1, 1001, true)).toEqual({ reason: 'player-failed', category: 'behindLiveWindow' });
});

// A guest request's failure, as Android's CachedPrototypeAbemaSession takes
// its helper's: the desktop app now sees ABEMA's error statuses (#1185), so a
// removed program's 404 is a missing stream, not an interrupted connection.
test('ABEMA guest request failures map to Android\'s reasons and text', () => {
  // The core's rule, as Android's helper takes it: any status but 200 is a refusal.
  expect([404, 403, 429, 500, 204].map(status => abemaAppRequestReason(core, false, status)))
    .toEqual(['media-not-found', 'http-rejected', 'http-rejected', 'http-rejected', 'http-rejected']);
  expect(abemaAppRequestReason(core, true, undefined)).toBe('network-failed');
  expect(abemaAppRequestReason(core, false, 200)).toBeUndefined();
  expect(abemaAppRequestReason(core, false, undefined)).toBeUndefined();
  const viewer = (status: number | undefined, networkFailed = false) => {
    const reason = abemaAppRequestReason(core, networkFailed, status);
    return renderText(core.feedFailureText(core.feedFailureMessage(feedFailureOf(core, { stage: 'stream', phase: 'program',
      ...(status === undefined ? {} : { httpStatus: status }), ...(reason ? { reason } : {}) }), true, null)), localTextFormats({ timeZone: 'UTC', locale: 'en-US' }));
  };
  expect(viewer(404)).toBe('The stream could not be found. A live channel may be offline. HTTP 404.');
  expect(viewer(403)).toBe('The provider rejected a playback request. HTTP 403.');
  expect(viewer(429)).toBe('The provider rejected a playback request. HTTP 429.');
  expect(viewer(204)).toBe('The provider rejected a playback request. HTTP 204.');
  expect(viewer(undefined, true)).toBe('Playback connection interrupted.');
});

// FeedWaitingMessageTest.kt: America/New_York, US English; 2026-11-20 21:00 local.
const zone = { timeZone: 'America/New_York', locale: 'en-US' };
const local = localTextFormats(zone);
const now = Date.parse('2026-11-21T02:00:00Z');
const clock = (epochMs: number) => local.time(epochMs);
const waiting = (kind: 'channel' | 'occurrence', start?: number, checked?: number, program?: { startEpochMs: number; endEpochMs: number; now: boolean }) =>
  renderText(core.feedWaitingText(core.feedWaitingMessage(kind, start ?? null, checked ?? null, now, program ?? null, false), '大相撲LIVE 13日目'), local);

test('local times name another local day, not another UTC day', () => {
  expect(clock(now).replaceAll(' ', ' ')).toBe('9:00 PM');
  // 21:00 in New York is already the next day in UTC.
  const start = now + 29 * 60_000 + 30_000;
  expect(waiting('channel', start)).toBe(`Not live yet. Starts at ${clock(start)} (in 30 min).`);
  const afterMidnight = now + (3 * 60 + 5) * 60_000;
  expect(waiting('channel', afterMidnight)).toBe(`Not live yet. Starts Sat ${clock(afterMidnight)} (in 3 h 5 min).`);
  expect(waiting('channel', undefined, now - 60_000)).toBe(`Waiting for this channel to go live.\nLast checked ${clock(now - 60_000)}`);
  const end = now + 4 * 3_600_000;
  expect(waiting('channel', undefined, undefined, { startEpochMs: now - 60_000, endEpochMs: end, now: true }))
    .toBe(`Waiting for this channel to go live.\nScheduled now: 大相撲LIVE 13日目 (until Sat ${clock(end)}).`);
  const tokyo = localTextFormats({ timeZone: 'Asia/Tokyo', locale: 'en-GB' });
  expect(renderText(core.feedWaitingText(core.feedWaitingMessage('channel', null, null, now,
    { startEpochMs: Date.parse('2026-11-21T02:30:00Z'), endEpochMs: Date.parse('2026-11-21T03:30:00Z'), now: false }, false), 'Sumo'), tokyo))
    .toBe('Waiting for this channel to go live.\nNext: Sumo at 11:30 (in 30 min).');
  const checked = Date.UTC(2026, 10, 21, 15, 10, 36);
  expect(renderText(core.feedFailureText(core.feedFailureMessage(feedFailure('channelNotOpen'), true, checked)), localTextFormats({ timeZone: 'UTC', locale: 'en-US' }))
    .replaceAll(' ', ' '))
    .toBe('This channel isn\'t open for viewing right now.\nIt may be between broadcasts. Try again when the program starts.\nLast checked at 3:10:36 PM.');
});

test('the pane shows waiting with Check now, retry progress, or the failure with its action', () => {
  const base = { ready: false, failed: true, retrying: false };
  const pane = (input: Parameters<typeof feedPane>[1]) => feedPane(core, input, now, local);
  expect(pane({ ...base, waiting: { kind: 'channel', notOpen: false, lastCheckedEpochMs: now } }))
    .toEqual({ hidden: false, text: `Waiting for this channel to go live.\nLast checked ${clock(now)}`, action: { label: 'Check now', enabled: true } });
  expect(pane({ ...base, retrying: true, waiting: { kind: 'occurrence', notOpen: false } }).action).toEqual({ label: 'Check now', enabled: false });
  expect(pane({ ...base, failed: false, retrying: true })).toEqual({ hidden: false, text: 'Retrying this feed…', action: { label: 'Retrying…', enabled: false } });
  expect(pane({ ...base, failure: feedFailure('httpRejected', { httpStatus: 503 }) }))
    .toEqual({ hidden: false, text: 'The provider rejected a playback request. HTTP 503.', action: { label: 'Retry', enabled: true } });
  // Another viewer action never holds a retry, as on Android.
  expect(pane({ ...base, failure: feedFailure('networkFailed') }))
    .toEqual({ hidden: false, text: 'Playback connection interrupted.', action: { label: 'Retry', enabled: true } });
  expect(pane({ ...base, failure: feedFailure('loginRejected') }))
    .toEqual({ hidden: false, text: 'Twitch rejected the saved login. Reconnect in Providers → Twitch.' });
  // A player behind the live window offers Go live (Android's player-code rule).
  expect(pane({ ...base, failure: feedFailure('playerFailed', { player: { category: 'behindLiveWindow', code: null } }) }))
    .toEqual({ hidden: false, text: 'Playback fell behind live.', action: { label: 'Go live', enabled: true } });
  expect(pane({ ...base, failure: feedFailure('streamRemoved') })).toEqual({ hidden: false, text: 'This stream was removed.' });
  expect(pane({ ...base, failure: feedFailure('channelNotOpen'), notAiringCheckedAt: now }).text)
    .toBe(`This channel isn't open for viewing right now.\nIt may be between broadcasts. Try again when the program starts.\nLast checked at ${local.timeWithSeconds(now)}.`);
  expect(pane({ ...base })).toMatchObject({ text: 'The video player could not continue.', action: { label: 'Retry' } });
  expect(pane({ ...base, failed: false })).toEqual({ hidden: false, text: 'Preparing this feed…' });
  expect(pane({ ...base, failed: false, ready: true }).hidden).toBe(true);
  // Android's automatic recovery lines, its route switch's button and a
  // resuming replay, from the core's pane (#991).
  const recovery = { attempt: null, pending: false, exhausted: false };
  const route = (value: Partial<typeof recovery>, moving = false) => ({ notice: null, moving, recovery: { ...recovery, ...value } });
  expect(pane({ ...base, failed: false, retrying: true, route: route({ attempt: 2 }) }).text).toBe('Retrying automatically (attempt 2 of 3)…');
  expect(pane({ ...base, failure: feedFailure('networkFailed'), route: route({ pending: true }) }).text)
    .toBe('Playback connection interrupted.\nRetrying automatically shortly…');
  expect(pane({ ...base, failure: feedFailure('networkFailed'), route: route({ exhausted: true }) }).text)
    .toBe('Playback connection interrupted.\nAutomatic recovery stopped after repeated failures. Retry when ready.');
  expect(pane({ ...base, failure: feedFailure('networkFailed'), route: { ...route({}, true),
    notice: { kind: 'trying', from: { kind: 'imported', title: 'Tokyo 1' }, trying: null } } }))
    .toEqual({ hidden: false, text: 'Tokyo 1 isn\'t responding. Trying another configured route…', action: { label: 'Retrying…', enabled: false } });
  expect(pane({ ...base, failed: false, ready: true, resumingMs: 3_723_000 })).toEqual({ hidden: false, text: 'Resuming at 1:02:03…' });
  const end = now + 4 * 3_600_000;
  expect(pane({ ...base, waiting: { kind: 'channel', notOpen: false, program: { startEpochMs: now - 60_000, endEpochMs: end, now: true, title: 'Sumo' } } }).text)
    .toBe(`Waiting for this channel to go live.\nScheduled now: Sumo (until Sat ${clock(end)}).`);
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
      lifecycle: { canWatch: () => true, retire: async () => {}, airing: id => own.airing?.(id),
        providerText: (id, text) => own.providerText ? own.providerText(id, text) : text },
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
          ...(step.observations ? { failureObservations: () => state === 'failed' ? step.observations : [] } : {}),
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

test('a player behind the live window offers Go live, and the core\'s latch picks the reported cause', async ({ page }) => {
  await openFeeds(page);
  const network = { stage: 'media', phase: 'media', reason: 'network-failed' }, expired = { stage: 'account', phase: 'identity', reason: 'login-expired' };
  await plan(page, { 'owned:a': [{ stage: 'media', phase: 'media', reason: 'player-failed', playerCategory: 'behindLiveWindow' }],
    'owned:b': [{ ...network, observations: [{ kind: 'remember', failure: network }, { kind: 'terminal', failure: expired }] }] });
  await watch(page, { A: 'owned:a', B: 'owned:b' });
  await expect(page.locator('#message-A span')).toHaveText('Playback fell behind live.');
  // A later login refusal wins over the earlier passing network failure, as on Android.
  await expect(page.locator('#message-B span')).toHaveText('The saved Twitch login expired. Reconnect in Providers → Twitch.');
  await expect(page.locator('#retry-B')).toBeHidden();
  expect(((await page.evaluate(async () => (await import('/harness/src/shared-viewer.ts')).mountedViewerObservation())) as any).failures.B).toEqual(expired);
  // Go live reopens the feed at the live edge.
  await page.getByRole('button', { name: 'A · Owned channel · Go live', exact: true }).click();
  await expect(page.locator('#message-A')).toBeHidden();
  expect(await loads(page)).toEqual({ 'owned:a': 2, 'owned:b': 1 });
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

// #560: a waiting channel's pane gains its scheduled program once the
// schedule answers, as Android's FeedAiringLookup; the lookup never delays
// the pane, and the core's policy decides when it looks again.
test('a waiting channel shows its next scheduled program once its schedule answers', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-11-21T02:00:00Z') });
  await openFeeds(page);
  await page.clock.pauseAt(new Date('2026-11-21T02:00:01Z'));
  const start = Date.parse('2026-11-21T02:30:01Z');
  await page.evaluate(([start]) => {
    const own = (window as any).feedStates; own.lookups = []; own.answers = [];
    own.airing = (id: string) => id === 'owned:a' ? (signal: AbortSignal) => new Promise(resolve => { own.lookups.push(id); own.answers.push(resolve); }) : undefined;
    own.answer = () => own.answers.shift()({ kind: 'found', current: null, next: { title: 'Makuuchi', startEpochMs: start, endEpochMs: start + 3_600_000 } });
  }, [start]);
  const notAiring = { stage: 'stream', phase: 'media', reason: 'channel-not-airing' };
  await plan(page, { 'owned:a': [notAiring, notAiring], 'owned:b': [notAiring] });
  await watch(page, { A: 'owned:a', B: 'owned:b' });
  // The pane shows at once; only the ABEMA channel's schedule is looked up.
  await expect(page.locator('#message-A span')).toContainText('Waiting for this channel to go live.');
  await expect(page.locator('#message-A span')).not.toContainText('Next:');
  expect(await page.evaluate(() => (window as any).feedStates.lookups)).toEqual(['owned:a']);
  await page.evaluate(() => (window as any).feedStates.answer());
  await expect(page.locator('#message-A span')).toContainText(`Next: Makuuchi `);
  await expect(page.locator('#message-A span')).toContainText('(in 30 min).');
  await expect(page.locator('#message-B span')).not.toContainText('Next:');
});

// #1906: the airing title shows as provider text, as Android's waiting pane:
// the original first, and a translation once one is ready.
test('a waiting channel shows its scheduled program\'s title as provider text once translated', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-11-21T02:00:00Z') });
  await openFeeds(page);
  await page.clock.pauseAt(new Date('2026-11-21T02:00:01Z'));
  const start = Date.parse('2026-11-21T01:30:01Z');
  await page.evaluate(([start]) => {
    const own = (window as any).feedStates; own.asked = []; own.translated = false;
    own.airing = (id: string) => id === 'owned:a' ? async () => ({ kind: 'found', current: { title: '大相撲', startEpochMs: start, endEpochMs: start + 3 * 3_600_000 }, next: null }) : undefined;
    own.providerText = (id: string, text: string) => { own.asked.push([id, text]); return own.translated ? 'Grand Sumo' : text; };
  }, [start]);
  const notAiring = { stage: 'stream', phase: 'media', reason: 'channel-not-airing' };
  await plan(page, { 'owned:a': [notAiring, notAiring] });
  await watch(page, { A: 'owned:a', B: undefined });
  await expect(page.locator('#message-A span')).toContainText('Scheduled now: 大相撲 ');
  expect(await page.evaluate(() => (window as any).feedStates.asked)).toContainEqual(['owned:a', '大相撲']);
  // The pane is read again with the waiting ticker, which shows the translation.
  await page.evaluate(() => { (window as any).feedStates.translated = true; });
  await page.clock.runFor(1_000);
  await expect(page.locator('#message-A span')).toContainText('Scheduled now: Grand Sumo ');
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

test('as on Android, only a deleted stream stops its feed; an edited link and an unreadable setup keep it', async ({ page, baseURL }) => {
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
    import { AppConfigStore, configuredSources } from '/harness/src/app-config.ts';
    const account = { current: () => true, onInvalidated: () => () => {},
      async request(raw) {
        const url = new URL(raw);
        if (url.pathname === '/gql') return Response.json({ data: { streamPlaybackAccessToken: {
          signature: 'ownedsignature', value: 'ownedopaquevalue', authorization: { isForbidden: false, forbiddenReasonCode: 'NONE' } } } });
        if (url.pathname === '/helix/streams') return Response.json({ data: [{ id: '9123', user_id: '123', user_login: 'virtualjapan', user_name: 'Live channel', type: 'live' }], pagination: {} });
        return Response.json({ data: [{ id: '123', login: 'virtualjapan', display_name: 'Virtual Japan' }] });
      } };
    const accounts = { get: () => account, subscribe: () => () => {} };
    const store = new AppConfigStore();
    await store.changeConfig(config => { ${withSavedStreams('config')} const provider = config.providers[1];
      config.assignments.A = { instanceId: provider.id, itemId: provider.streams[2].id }; config.assignments.B = null; return config; });
    const playback = new BrowserAppPlayback(accounts), config = await store.read(), providers = config.providers.map(provider => provider.id);
    const sources = configuredSources(config), playing = sources.find(source => source.title === 'Virtual Japan · Live');
    window.streamChanges = {
      edited: () => playback.configChanged(sources.map(source => source === playing
        ? { ...source, resource: { ...source.resource, identity: '456' } } : source), providers),
      unreadable: () => playback.configChanged(undefined),
      deleted: () => playback.configChanged(sources.filter(source => source !== playing), providers),
    };
    void bootApp(playback);
  ` }));
  await page.goto('app.html');
  await expect(page.locator('#watch')).toBeEnabled(); await page.locator('#watch').click();
  const advancing = () => page.evaluate(async () => {
    const video = document.querySelector('video'); if (!video || video.paused) return false;
    const start = video.currentTime; await new Promise(resolve => setTimeout(resolve, 400)); return video.currentTime > start;
  });
  await expect.poll(advancing, { timeout: 15000 }).toBe(true);
  // An edited link keeps playing what its feed already has.
  await page.evaluate(() => (window as any).streamChanges.edited());
  await expect.poll(advancing).toBe(true);
  await expect(page.locator('#message-A')).toBeHidden();
  // An unreadable setup is ignored.
  await page.evaluate(() => (window as any).streamChanges.unreadable());
  await expect.poll(advancing).toBe(true);
  await expect(page.locator('#message-A')).toBeHidden();
  // A deleted stream stops its feed.
  await page.evaluate(() => (window as any).streamChanges.deleted());
  await expect(page.locator('#message-A span')).toHaveText('This stream was removed.');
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
        if (url.pathname === '/helix/streams') return Response.json({ data: own.live ? [{ id: '9123', user_id: '123', user_login: 'virtualjapan', user_name: 'Live channel', type: 'live' }] : [], pagination: {} });
        // No published schedule.
        if (url.pathname === '/helix/schedule') return new Response(null, { status: 404 });
        return Response.json({ data: own.users ? [{ id: '123', login: 'virtualjapan', display_name: 'Virtual Japan' }] : [] });
      } };
    const accounts = { get: () => account, subscribe: () => () => {} };
    await new AppConfigStore().changeConfig(config => { ${withSavedStreams('config')} const provider = config.providers[1];
      config.assignments.A = { instanceId: provider.id, itemId: provider.streams[2].id }; config.assignments.B = null; return config; });
    void bootApp(new BrowserAppPlayback(accounts));
  ` }));
  await page.goto('app.html');
  await expect(page.locator('#watch')).toBeEnabled(); await page.locator('#watch').click();
  await expect(page.locator('#message-A span')).toContainText('Waiting for this channel to go live.\nLast checked ', { useInnerText: true });
  const check = page.getByRole('button', { name: 'A · Twitch · Virtual Japan · Live · Check now', exact: true });
  await expect(check).toBeEnabled();
  // The waiting period's first check also asked for a published schedule.
  expect(await page.evaluate(() => (window as any).twitchOffline.requests)).toEqual(['/helix/users', '/helix/streams', '/helix/schedule']);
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

// #587: as Android's twitchNotLiveFailure, a waiting period's first check of
// an offline channel reads its published schedule once, over the account's
// own requests, and the pane counts down to the earliest start. Later checks
// in the same period don't read it again, and a new period does.
test('an offline Twitch channel shows its scheduled start, read once per waiting period', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  // The fixed clock of the tests above, not the runner's: its start half an
  // hour later is on the same local day in every time zone (#2072).
  const now = Date.parse('2026-11-21T02:00:00Z');
  await page.clock.install({ time: now });
  const start = now + 30 * 60_000 + 30_000;
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { bootApp } from '/harness/src/app-main.ts';
    import { BrowserAppPlayback } from '/harness/src/app-playback.ts';
    import { AppConfigStore } from '/harness/src/app-config.ts';
    const own = window.twitchSchedule = { requests: [], schedules: [] };
    const iso = ms => new Date(ms).toISOString().replace(/\\.\\d{3}Z$/, 'Z');
    const account = { current: () => true, onInvalidated: () => () => {},
      async request(raw) {
        const url = new URL(raw); own.requests.push(url.pathname);
        if (url.pathname === '/helix/streams') return Response.json({ data: [], pagination: {} });
        if (url.pathname === '/helix/schedule') {
          own.schedules.push(url.searchParams.get('broadcaster_id'));
          // A cancelled earlier segment and one on vacation are passed over.
          return Response.json({ data: { broadcaster_id: '123', broadcaster_name: 'Virtual Japan', broadcaster_login: 'virtualjapan',
            segments: [
              { start_time: iso(${start} - 600000), end_time: iso(${start} - 300000), canceled_until: iso(${start} - 300000) },
              { start_time: iso(${start}), end_time: iso(${start} + 3600000), canceled_until: null },
            ], vacation: null }, pagination: {} });
        }
        return Response.json({ data: [{ id: '123', login: 'virtualjapan', display_name: 'Virtual Japan' }] });
      } };
    const accounts = { get: () => account, subscribe: () => () => {} };
    await new AppConfigStore().changeConfig(config => { ${withSavedStreams('config')} const provider = config.providers[1];
      config.assignments.A = { instanceId: provider.id, itemId: provider.streams[2].id }; config.assignments.B = null; return config; });
    void bootApp(new BrowserAppPlayback(accounts));
  ` }));
  await page.goto('app.html');
  await expect(page.locator('#watch')).toBeEnabled(); await page.locator('#watch').click();
  await expect(page.locator('#message-A span')).toContainText(`Not live yet. Starts at ${await pageClock(page, start)} (in 3`);
  await expect(page.locator('#message-A span')).toContainText(' min).\nLast checked ', { useInnerText: true });
  expect(await page.evaluate(() => (window as any).twitchSchedule)).toEqual({ requests: ['/helix/users', '/helix/streams', '/helix/schedule'], schedules: ['123'] });
  // Check now checks again without another schedule read; the start stays.
  const check = page.getByRole('button', { name: 'A · Twitch · Virtual Japan · Live · Check now', exact: true });
  await expect(check).toBeEnabled(); await check.click();
  await expect.poll(() => page.evaluate(() => (window as any).twitchSchedule.requests.length)).toBe(5);
  await expect(check).toBeEnabled();
  expect(await page.evaluate(() => (window as any).twitchSchedule.requests.slice(3))).toEqual(['/helix/users', '/helix/streams']);
  await expect(page.locator('#message-A span')).toContainText(`Not live yet. Starts at ${await pageClock(page, start)} (in 3`);
  // Watching again is a new waiting period, which reads the schedule again.
  if (!await page.locator('#stop').isVisible()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
  await page.locator('#stop').click(); await page.locator('#confirm-stop').click();
  await page.locator('#watch').click();
  await expect.poll(() => page.evaluate(() => (window as any).twitchSchedule.schedules)).toEqual(['123', '123']);
  await expect(page.locator('#message-A span')).toContainText(`Not live yet. Starts at ${await pageClock(page, start)}`);
});

// #553: a feed whose own player reaches the end of its media has ended, as
// Android's endedFeedFailure decides it with the shared core. A Twitch video
// is a replay: it shows "This replay has ended." with Play again, which
// starts it again from its beginning.
test('a Twitch video that plays to its end has ended, and Play again starts it from its beginning', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin, media = fileURLToPath(new URL('../build/public/media/a/', import.meta.url));
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route('https://usher.ttvnw.net/**', async route => {
    const url = new URL(route.request().url()), name = url.pathname === '/vod/v2/2080217716.m3u8' ? 'master.m3u8' : url.pathname.split('/').at(-1)!;
    if (!/^(?:master|media_[01])\.m3u8$|^(?:init-stream[01]\.m4s|chunk-stream[01]-[0-9]{5}\.m4s)$/.test(name)) return route.abort();
    await route.fulfill({ status: 200, headers: { 'access-control-allow-origin': origin },
      contentType: name.endsWith('.m3u8') ? 'application/x-mpegURL' : 'video/mp4', body: await readFile(resolve(media, name)) });
  });
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { bootApp } from '/harness/src/app-main.ts';
    import { BrowserAppPlayback } from '/harness/src/app-playback.ts';
    import { AppConfigStore } from '/harness/src/app-config.ts';
    const own = window.twitchEnded = { requests: [] };
    const account = { current: () => true, onInvalidated: () => () => {},
      async request(raw) {
        const url = new URL(raw); own.requests.push(url.pathname);
        if (url.pathname === '/gql') return Response.json({ data: { videoPlaybackAccessToken: { signature: 'ownedsignature', value: 'ownedopaquevalue' } } });
        return Response.json({ data: [] });
      } };
    const accounts = { get: () => account, subscribe: () => () => {} };
    await new AppConfigStore().changeConfig(config => { ${withSavedStreams('config')} const provider = config.providers[1];
      config.assignments.A = { instanceId: provider.id, itemId: provider.streams[3].id }; config.assignments.B = null; return config; });
    void bootApp(new BrowserAppPlayback(accounts));
  ` }));
  const logged: string[] = [];
  page.on('console', message => logged.push(message.text()));
  await page.goto('app.html');
  await expect(page.locator('#watch')).toBeEnabled(); await page.locator('#watch').click();
  const playing = () => page.evaluate(() => { const videos = [...document.querySelectorAll('video')];
    return videos.length === 1 && !videos[0].paused && videos[0].currentTime > .2 ? videos[0].currentTime : 0; });
  await expect.poll(playing, { timeout: 15000 }).toBeGreaterThan(0);
  await expect(page.locator('#message-A')).toBeHidden();
  // A forward skip stops a second before its end; it then plays to its end.
  if (!await page.locator('#dock').isVisible()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
  await page.getByRole('button', { name: 'Forward 1 minute', exact: true }).click();
  await expect(page.locator('#message-A span')).toHaveText('This replay has ended.', { timeout: 15000 });
  const again = page.getByRole('button', { name: /^A · .*Rocket League · Replay · Play again$/ });
  await expect(again).toBeEnabled();
  // Its player was closed, as Android closes an ended feed.
  await expect(page.locator('video')).toHaveCount(0);
  await again.click();
  await expect.poll(playing, { timeout: 15000 }).toBeGreaterThan(0);
  expect(await playing()).toBeLessThan(10);
  await expect(page.locator('#message-A')).toBeHidden();
  expect(await page.evaluate(() => (window as any).twitchEnded.requests)).toEqual(['/gql', '/gql']);
  expect(logged.join('\n')).not.toMatch(/ownedsignature|ownedopaquevalue|usher/);
});

// A live channel's broadcast that its provider closed has ended too; as on
// Android, the core keeps a channel waiting for its next show rather than
// showing "This broadcast has ended.".
test('a live Twitch channel whose broadcast ends waits for it to go live again', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin, media = fileURLToPath(new URL('../build/public/media/a/', import.meta.url));
  // The fixture's first two segments, then the end of the broadcast.
  const closed = (text: string) => { const lines = text.split('\n'), last = lines.findIndex(line => /-00002\.m4s$/.test(line));
    return [...lines.slice(0, last + 1), '#EXT-X-ENDLIST', ''].join('\n'); };
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route('https://usher.ttvnw.net/**', async route => {
    const url = new URL(route.request().url()), name = url.pathname.endsWith('/virtualjapan.m3u8') ? 'master.m3u8' : url.pathname.split('/').at(-1)!;
    if (!/^(?:master|media_[01])\.m3u8$|^(?:init-stream[01]\.m4s|chunk-stream[01]-[0-9]{5}\.m4s)$/.test(name)) return route.abort();
    const body = await readFile(resolve(media, name));
    await route.fulfill({ status: 200, headers: { 'access-control-allow-origin': origin },
      contentType: name.endsWith('.m3u8') ? 'application/x-mpegURL' : 'video/mp4', body: /^media_/.test(name) ? closed(body.toString('utf8')) : body });
  });
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { bootApp } from '/harness/src/app-main.ts';
    import { BrowserAppPlayback } from '/harness/src/app-playback.ts';
    import { AppConfigStore } from '/harness/src/app-config.ts';
    const own = window.twitchEnded = { requests: [] };
    const account = { current: () => true, onInvalidated: () => () => {},
      async request(raw) {
        const url = new URL(raw); own.requests.push(url.pathname);
        if (url.pathname === '/gql') return Response.json({ data: { streamPlaybackAccessToken: {
          signature: 'ownedsignature', value: 'ownedopaquevalue', authorization: { isForbidden: false, forbiddenReasonCode: 'NONE' } } } });
        if (url.pathname === '/helix/streams') return Response.json({ data: [{ id: '9123', user_id: '123', user_login: 'virtualjapan', user_name: 'Live channel', type: 'live' }], pagination: {} });
        return Response.json({ data: [{ id: '123', login: 'virtualjapan', display_name: 'Virtual Japan' }] });
      } };
    const accounts = { get: () => account, subscribe: () => () => {} };
    await new AppConfigStore().changeConfig(config => { ${withSavedStreams('config')} const provider = config.providers[1];
      config.assignments.A = { instanceId: provider.id, itemId: provider.streams[2].id }; config.assignments.B = null; return config; });
    void bootApp(new BrowserAppPlayback(accounts));
  ` }));
  await page.goto('app.html');
  await expect(page.locator('#watch')).toBeEnabled(); await page.locator('#watch').click();
  await expect.poll(() => page.evaluate(() => { const video = document.querySelector('video'); return !!video && video.currentTime > .2; }), { timeout: 15000 }).toBe(true);
  await expect(page.locator('#message-A span')).toContainText('Waiting for this channel to go live.\nLast checked ', { useInnerText: true, timeout: 15000 });
  await expect(page.getByRole('button', { name: 'A · Twitch · Virtual Japan · Live · Check now', exact: true })).toBeEnabled();
  await expect(page.locator('video')).toHaveCount(0);
});
