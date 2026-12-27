import { expect, test, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { PairOffsetDeviationGuard, PairOffsetIdentity, PairOffsetRetryEstimate, PairOffsetRun, PairOffsetSession,
  pairOffsetView, type PairOffsetFeed, type PairOffsets } from '../src/pair-offset';
import type { PairOffsetCorrespondence } from '../src/pair-offset-record';
import { DesktopPairOffsets } from '../src/app-pair-offsets-desktop';
import { provideAppModel } from '../src/app-model-loader';
import type { Observation, TimingCore } from '../src/player';
import type { TimingSample } from '../../../build/core/web/tachiai_core_web.js';
import type { TachiaiModel } from '../src/app-model';

const core: TimingCore = createRequire(import.meta.url)('../../../build/core/node/tachiai_core_web.js');
const model: TachiaiModel = createRequire(import.meta.url)('../../../build/core/node/tachiai_model_web.js');
const identityOf = (a: PairOffsetFeed, b: PairOffsetFeed) => PairOffsetIdentity.forFeeds(model, a, b);
// The desktop bridge adapter checks records with the model.
provideAppModel(model);
const MAX_PAIR_OFFSET_MS = model.modelLimits().maxPairOffsetMs;

// Remembered pair offsets (#897). Keys are the shared model's (#991),
// cross-checked against Android's PairOffsetIdentity: the vectors below are
// its PairOffsetPreferenceTest selections, hashed by the same
// DataOutputStream/MessageDigest derivation on a JVM.
const first = '12345678-1234-1234-1234-123456789abc', second = '12345678-1234-1234-1234-123456789abd';
const twitch = (instance = first, resource = '12345', replay = false): PairOffsetFeed => ({ instanceId: instance, providerId: 'twitch',
  resourceKind: replay ? 'video' : 'broadcaster', identity: resource, intent: replay ? 'VIDEO' : 'CHANNEL' });
const DIRECT = '01f2dacdbbe157399369b7d6c93507fd5571fe7ca34ceeeace5e1166c543a20d';
// The two harness instances below, as the setup's UUIDs.
const OWNED_A = '00000000-0000-4000-8000-00000000000a', OWNED_B = '00000000-0000-4000-8000-00000000000b';
const ownedKey = () => identityOf({ instanceId: OWNED_A, providerId: 'twitch', resourceKind: 'video', identity: 'first-item', intent: 'VIDEO' },
  { instanceId: OWNED_B, providerId: 'twitch', resourceKind: 'video', identity: 'second-item', intent: 'VIDEO' }).key;

test('pair offset keys match Android vectors and are independent of A/B assignment', () => {
  const a = twitch(), b = twitch(second, '67890');
  const direct = identityOf(a, b), reverse = identityOf(b, a);
  expect(direct.key).toBe(DIRECT);
  expect(reverse.key).toBe(DIRECT);
  const key = (feed: PairOffsetFeed) => identityOf(feed, b).key;
  expect(key(twitch(second))).toBe('04439b6f77456c3c041226062b884ef7e31858ab97edf56fc457ef4af41c1e88');
  expect(key(twitch(first, '12346'))).toBe('9831524e62b9666d0682509b096379618c50e2105623d7011fd3422520b1dc35');
  expect(key(twitch(first, '12345', true))).toBe('740524d0bc655b1b989dd9887bf31eb20370efc05d887a54ce7084aed8a9e74a');
  expect(identityOf(a, a).key).toBe('a84c434100abeace65e90b50d640ec284c67d54af9f8acc3770ea6e2704257e8');
  const abema: PairOffsetFeed = { instanceId: '75bd57ba-c5fc-3463-bd77-095104506aa6', providerId: 'abema', resourceKind: 'episode',
    identity: '394-72_s10_p8529', intent: 'VIDEO' };
  const live: PairOffsetFeed = { instanceId: '2c20ce41-4509-3e0e-9fb0-70b587271f95', providerId: 'twitch', resourceKind: 'channel',
    identity: 'izgonnabemei', intent: 'CHANNEL' };
  expect(identityOf(abema, live).key).toBe('a8d45377549c756c9dd70ed94b620747cbcd2e30ad0428cc85f276d9722bc091');
  expect(identityOf(live, abema).key).toBe('a8d45377549c756c9dd70ed94b620747cbcd2e30ad0428cc85f276d9722bc091');
  // These pairs were keyed the same way by the web before, so there is no former key.
  expect([direct, reverse, identityOf(abema, live)].map(identity => identity.legacy)).toEqual([undefined, undefined, undefined]);
  // Android's resources refuse a non-ASCII identity, which the web used to key.
  expect(() => identityOf({ ...twitch(), resourceKind: 'channel', identity: '相撲' }, a)).toThrow();
  // A collection has no playback kind and is never keyed.
  expect(() => identityOf({ ...twitch(), resourceKind: 'series', intent: 'COLLECTION' }, a)).toThrow();
  expect(direct.key).not.toContain(first.replaceAll('-', ''));
});

// Drift 18: the web keyed an ABEMA broadcast slot as live; the shared key,
// as Android's, plays it as a replay. The former key comes along so the
// stores can move a record saved under it.
test('an ABEMA broadcast slot takes Android\'s key and carries the web\'s former key', () => {
  const slot: PairOffsetFeed = { instanceId: '75bd57ba-c5fc-3463-bd77-095104506aa6', providerId: 'abema', resourceKind: 'slot',
    identity: 'abema-sumo/CQ2AnExAX8s7LU', intent: 'BROADCAST' };
  const broadcaster = twitch(second, '67890');
  const direct = identityOf(slot, broadcaster), reverse = identityOf(broadcaster, slot);
  // The JVM vectors (conformance/model/pair-offset-key/).
  expect(direct.key).toBe('f55d174eebd5dfe1375d9950adc8c8fefbe76d2be84b50996672176df6b5de05');
  expect(reverse.key).toBe(direct.key);
  // The web's former key and orientation were 71554f… with A/B reversed, as the shared key's are.
  expect(direct.legacy).toEqual({ key: '71554f546516362ea5a78a30a97615703547761b81b1fad4c329077f2d0337b1', reversed: false });
  expect(reverse.legacy).toEqual(direct.legacy);
});

test('swapping the slots flips the offset and correspondence; identical sources keep A/B orientation', () => {
  const a = twitch(), b = twitch(second, '67890');
  const direct = identityOf(a, b), reverse = identityOf(b, a);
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
  const canonical = direct.toCanonicalPreference(core, displayed)!;
  expect(reverse.toCanonicalPreference(core, reversed)).toEqual(canonical);
  expect(direct.toDisplayPreference(core, canonical)).toEqual(displayed);
  expect(reverse.toDisplayPreference(core, canonical)).toEqual(reversed);
  const duplicate = identityOf(a, a);
  expect(duplicate.toCanonical(26_400)).toBe(26_400);
});

test('the session restores once, saves settled changes and keeps the saved value on failure, with Android text', () => {
  const token = {};
  const session = new PairOffsetSession(core, { offsetMs: 1500, enabled: true });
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
  const disabled = new PairOffsetSession(core, { offsetMs: 1500, enabled: false }); disabled.bind(token);
  expect(disabled.planStartup(token)).toBeUndefined();
  const empty = new PairOffsetSession(core, undefined); empty.bind(token);
  expect(empty.planStartup(token)).toBeUndefined();
  expect(empty.planToggle(token, true)).toBeUndefined();
  expect(empty.state.message).toBe('Adjust timing or mark an event before saving an offset.');
  const edge = new PairOffsetSession(core, undefined); edge.bind(token);
  const full = edge.planManual(token, MAX_PAIR_OFFSET_MS)!; edge.settle(full, 'completed'); edge.saveCompleted(edge.pendingSave!.id, true);
  expect(edge.planManual(token, 100)).toBeUndefined();
  expect(edge.state.message).toBe('Offset exceeds the supported range.');
  // An explicit Play or Pause before the restore supersedes it.
  const skipped = new PairOffsetSession(core, { offsetMs: 1500, enabled: true }); skipped.bind(token); skipped.skipStartup();
  expect(skipped.planStartup(token)).toBeUndefined();
});

test('after a feed retry the saved offset is reapplied once as an estimate, as Android\'s planRestart', () => {
  const session = new PairOffsetSession(core, { offsetMs: 1500, enabled: true }), first = {};
  session.bind(first);
  const startup = session.planStartup(first)!; session.settle(startup, 'completed');
  // A feed failed and was retried: the new pair's baseline is unknown.
  session.unbind();
  expect(session.state.message).toBe('Offset baseline changed; saved preference retained.');
  const second = {};
  session.bind(second); session.invalidate(second, { kind: 'restoreAfterRecovery' });
  expect(session.state).toMatchObject({ appliedOffsetMs: null, enabledApplied: false, available: false,
    message: 'Waiting to restore the previous offset after feed recovery.' });
  expect(session.planStartup(second)).toBeUndefined();
  // The last playing relationship is preferred; it is never saved.
  const restart = session.planRestart(second, 2400)!;
  expect(restart).toMatchObject({ origin: 'STARTUP', deltaMs: 2400, targetOffsetMs: null, fallbackOffsetMs: 1500 });
  expect(session.planRestart(second, 2400)).toBeUndefined();
  session.settle(restart, 'completed');
  expect(session.state).toMatchObject({ appliedOffsetMs: null, enabledApplied: true, busy: false, saved: true,
    message: 'Previous offset reapplied as an estimate; relative offset baseline remains unknown.' });
  expect(session.pendingSave).toBeUndefined();
  // Its reversal is unknown, so the control stays unavailable.
  expect(session.planToggle(second, false)).toBeUndefined();
  expect(session.state.message).toBe('Offset baseline is unknown; automatic reversal is unavailable.');
  // Without that observation the saved seconds offset is the fallback guess.
  const third = {};
  session.bind(third);
  expect(session.planRestart(third)).toMatchObject({ deltaMs: 1500, targetOffsetMs: null });
  // An explicit action, or a disabled offset, prevents it.
  const skipped = new PairOffsetSession(core, { offsetMs: 1500, enabled: true }); skipped.bind({}); skipped.unbind();
  const token = {}; skipped.bind(token); skipped.skipStartup();
  expect(skipped.planRestart(token, 100)).toBeUndefined();
  const disabled = new PairOffsetSession(core, { offsetMs: 1500, enabled: false }); disabled.bind({}); disabled.unbind();
  const other = {}; disabled.bind(other);
  expect(disabled.planRestart(other, 100)).toBeUndefined();
});

test('a moved feed\'s recovery restores the applied relationship without saving, as Android\'s planRecovery', () => {
  const token = {}, restored = 'Alignment restored after a feed moved on its own; it remains an estimate.';
  const session = new PairOffsetSession(core, { offsetMs: 1500, enabled: true });
  session.bind(token);
  // Only a settled, enabled, applied offset is recovered.
  expect(session.planRecovery(token, -5000)).toBeUndefined();
  const startup = session.planStartup(token)!;
  expect(session.planRecovery(token, -5000)).toBeUndefined();
  session.settle(startup, 'completed');
  expect(session.planRecovery(token, 0)).toBeUndefined();
  expect(session.planRecovery({}, -5000)).toBeUndefined();
  const recovery = session.planRecovery(token, -5000)!;
  expect(recovery).toMatchObject({ origin: 'RECOVERY', deltaMs: -5000, targetEnabled: true, targetOffsetMs: 1500, fallbackOffsetMs: 1500 });
  expect(session.state.busy).toBe(true);
  expect(session.planRecovery(token, -5000)).toBeUndefined();
  session.settle(recovery, 'completed');
  // The same relationship as before the feed moved: nothing is saved.
  expect(session.state).toMatchObject({ appliedOffsetMs: 1500, enabledApplied: true, busy: false, saved: true, message: restored,
    preference: { offsetMs: 1500, enabled: true } });
  expect(session.pendingSave).toBeUndefined();
  // A refused recovery keeps the offset; an unconfirmed one loses its baseline and stops recovery.
  session.settle(session.planRecovery(token, 4000)!, 'refused');
  expect(session.state).toMatchObject({ appliedOffsetMs: 1500, enabledApplied: true,
    message: 'Offset adjustment is unavailable in the current playback window.' });
  session.settle(session.planRecovery(token, 4000)!, 'uncertain');
  expect(session.state).toMatchObject({ appliedOffsetMs: null, enabledApplied: false,
    message: 'Offset change could not be confirmed; saved preference retained.' });
  expect(session.planRecovery(token, 4000)).toBeUndefined();
  // An offset turned off, or one still saving, is not recovered.
  const toggled = new PairOffsetSession(core, { offsetMs: 1500, enabled: true }); toggled.bind(token);
  toggled.settle(toggled.planStartup(token)!, 'completed');
  toggled.settle(toggled.planToggle(token, false)!, 'completed');
  expect(toggled.pendingSave).toBeDefined();
  expect(toggled.planRecovery(token, 4000)).toBeUndefined();
  toggled.saveCompleted(toggled.pendingSave!.id, true);
  expect(toggled.state.enabledApplied).toBe(false);
  expect(toggled.planRecovery(token, 4000)).toBeUndefined();
});

test('Play ends the held command, whose movement is unconfirmed, as Android\'s cancelPending (#1599)', () => {
  const token = {}, session = new PairOffsetSession(core, { offsetMs: 1500, enabled: true });
  session.bind(token);
  session.settle(session.planStartup(token)!, 'completed');
  // Nothing held: the applied offset stands.
  session.cancelPending(token);
  expect(session.state).toMatchObject({ appliedOffsetMs: 1500, enabledApplied: true, busy: false });
  const manual = session.planManual(token, 100)!;
  session.cancelPending(token);
  const canceled = { appliedOffsetMs: null, enabledApplied: false, busy: false, preference: { offsetMs: 1500, enabled: true },
    message: 'Offset adjustment canceled; saved preference retained.' };
  expect(session.state).toMatchObject(canceled);
  // The step's own end changes nothing more.
  session.settle(manual, 'uncertain');
  expect(session.state).toMatchObject(canceled);
  expect(session.pendingSave).toBeUndefined();
});

// The deviation guard over the core's rules, sampled every 200 ms as
// Android's PairOffsetDeviationGuardTest does; a recommended correction is
// dispatched, so it counts as an attempt.
const playing = (positionMs: number, live = false, durationMs = 3_600_000): TimingSample => ({ positionMs, durationMs, bufferedMs: null,
  liveOffsetMs: null, targetLiveOffsetMs: null, windowStartMs: 0, defaultPositionMs: live ? durationMs : null, live, dynamic: live,
  seekable: true, canSeekDefault: false, playingAd: false, ready: true, playRequested: true, playing: true, speed: 'normal' });
class GuardRun {
  now = 1000; intent = 0; settlement = 0;
  readonly corrections: Array<{ at: number; deltaMs: number }> = [];
  constructor(readonly guard = new PairOffsetDeviationGuard(core), readonly pair = {}) {}
  // Advances time in 200 ms viewer ticks, returning the first correction.
  tick(ms: number, a: () => TimingSample | null, b: () => TimingSample | null, active = true): number | undefined {
    let first: number | undefined;
    for (const end = this.now + ms; this.now < end;) {
      this.now += 200;
      const delta = this.guard.observe(this.pair, this.intent, this.settlement, active, a(), b(), this.now);
      if (delta === undefined) continue;
      this.guard.attempted(this.now); this.corrections.push({ at: this.now, deltaMs: delta });
      first ??= delta;
    }
    return first;
  }
}

test('a feed that jumps on its own is restored once it has held its new place for 2 s while both advance in step', () => {
  // Two replays playing; A jumps 5 s ahead with no user action.
  const run = new GuardRun();
  let shift = 0;
  const a = () => playing(10_000 + run.now + shift), b = () => playing(4_000 + run.now);
  expect(run.tick(10_000, a, b)).toBeUndefined();
  shift = 5_000;
  const jumped = run.now;
  // The jump itself is not steady, and the move must then hold for 2 s.
  expect(run.tick(2_000, a, b)).toBeUndefined();
  expect(run.tick(3_000, a, b)).toBe(-5_000);
  expect(run.corrections[0].at - jumped).toBeGreaterThanOrEqual(2_000);
  // A move below 3 s, or one that returns within the hold, is left alone.
  for (const [moved, held] of [[2_900, 20_000], [5_000, 1_600]]) {
    const brief = new GuardRun();
    let offset = 0;
    const briefA = () => playing(10_000 + brief.now + offset), briefB = () => playing(4_000 + brief.now);
    expect(brief.tick(3_000, briefA, briefB)).toBeUndefined();
    offset = moved;
    expect(brief.tick(held, briefA, briefB)).toBeUndefined();
    offset = 0;
    expect(brief.tick(20_000, briefA, briefB)).toBeUndefined();
  }
  // A frozen position (a feed that stalled while "playing") is never steady.
  const stalled = new GuardRun();
  const frozen = () => playing(10_000), moving = () => playing(4_000 + stalled.now);
  expect(stalled.tick(30_000, frozen, moving)).toBeUndefined();
});

test('the recovery reference is discarded by every timing settlement, playback intent, new pair or inactive sample', () => {
  const run = new GuardRun();
  let shift = 0;
  const a = () => playing(10_000 + run.now + shift), b = () => playing(4_000 + run.now);
  expect(run.tick(3_000, a, b)).toBeUndefined();
  // An Advance, Mark, toggle or skip settles a new relationship, which is intended.
  shift = 5_000; run.settlement++;
  expect(run.tick(10_000, a, b)).toBeUndefined();
  // Pause and Play.
  shift = 0; run.intent++;
  expect(run.tick(10_000, a, b)).toBeUndefined();
  // Inactive: the offset is not applied, Timing is busy, a feed failed or play is held.
  shift = 5_000;
  expect(run.tick(1_000, a, b, false)).toBeUndefined();
  expect(run.tick(10_000, a, b)).toBeUndefined();
  // A retried feed makes a new pair.
  const other = new GuardRun(run.guard, {});
  other.now = run.now; shift = 0;
  const oa = () => playing(10_000 + other.now + shift), ob = () => playing(4_000 + other.now);
  expect(other.tick(10_000, oa, ob)).toBeUndefined();
  // The new pair freezes its own relationship, and a later move is restored.
  shift = 5_000;
  expect(other.tick(5_000, oa, ob)).toBe(-5_000);
});

test('recovery attempts are at least 15 s apart and at most three per ten minutes, so they cannot loop', () => {
  const run = new GuardRun();
  let shift = 0;
  const a = () => playing(10_000 + run.now + shift), b = () => playing(4_000 + run.now);
  expect(run.tick(3_000, a, b)).toBeUndefined();
  shift = 5_000;
  // A correction that never takes effect is retried after the cooldown, at most three times.
  run.tick(120_000, a, b);
  expect(run.corrections.map(value => value.deltaMs)).toEqual([-5_000, -5_000, -5_000]);
  const at = run.corrections.map(value => value.at);
  expect(at[1] - at[0]).toBeGreaterThanOrEqual(15_000);
  expect(at[2] - at[1]).toBeGreaterThanOrEqual(15_000);
  expect(run.guard.exhausted).toBe(true);
  // The cap rolls: ten minutes after the first attempt another one is allowed.
  run.tick(at[0] + 600_000 - run.now - 200, a, b);
  expect(run.corrections).toHaveLength(3);
  run.tick(1_000, a, b);
  expect(run.corrections).toHaveLength(4);
  // A recommendation the session refused is not dispatched, so it is not counted.
  const refused = new GuardRun();
  let moved = 0, recommended = 0;
  const ra = () => playing(10_000 + refused.now + moved), rb = () => playing(4_000 + refused.now);
  for (let tick = 0; tick < 15; tick++) refused.guard.observe(refused.pair, 0, 0, true, ra(), rb(), refused.now += 200);
  moved = 5_000;
  for (let tick = 0; tick < 100; tick++) if (refused.guard.observe(refused.pair, 0, 0, true, ra(), rb(), refused.now += 200) !== undefined) recommended++;
  expect(recommended).toBeGreaterThan(3);
  expect(refused.guard.exhausted).toBe(false);
});

test('a browser live window, which reports only its distance from the window end, uses the 10 s threshold', () => {
  // Without a continuous live offset, the distance behind the window end
  // saws by a manifest refresh; playing keeps it while the window moves.
  const run = new GuardRun();
  let behind = 40_000;
  const window = () => 3_600_000 + run.now;
  const a = () => playing(window() - behind, true, window()), b = () => playing(window() - 12_000, true, window());
  expect(run.tick(3_000, a, b)).toBeUndefined();
  // 5 s toward live is within a refresh's sawtooth.
  behind -= 5_000;
  expect(run.tick(10_000, a, b)).toBeUndefined();
  // 13 s is a move.
  behind -= 8_000;
  expect(run.tick(6_000, a, b)).toBe(-13_000);
});

test('the retry estimate restores the last playing relationship from each feed\'s own clock', () => {
  // The core's rules: a replay's position; a live feed's distance behind its
  // window end on the sample clock; nothing unless plainly playing.
  const feed = (positionMs: number, live = false, durationMs = 60_000) => playing(positionMs, live, durationMs);
  const estimate = new PairOffsetRetryEstimate(core);
  expect(estimate.correctionMs(feed(1), feed(1), 1)).toBeUndefined();
  estimate.remember(feed(11_000), feed(10_000), 1000);
  // A was restored to its last position while B played on for 3 s.
  expect(estimate.correctionMs(feed(11_000), feed(13_000), 4000)).toBe(3000);
  // A paused feed has no clock.
  expect(estimate.correctionMs(feed(11_000), { ...feed(13_000), playing: false }, 4000)).toBeUndefined();
  // A live B that stayed 20 s behind its window end needs A to catch up the same 3 s.
  estimate.remember(feed(11_000), feed(40_000, true), 1000);
  expect(estimate.correctionMs(feed(11_000), feed(40_000, true), 4000)).toBe(3000);
  // A changed clock kind is not comparable.
  expect(estimate.correctionMs(feed(11_000), feed(13_000), 4000)).toBeUndefined();
  estimate.clear();
  expect(estimate.correctionMs(feed(11_000), feed(40_000, true), 4000)).toBeUndefined();
});

test('an automatic retry restores the saved offset only if it was applied when the feed failed, as Android', async () => {
  const identity = identityOf(twitch(), twitch(second));
  const offsets: PairOffsets = { identity: async () => identity,
    store: { read: async () => ({ offsetMs: 1500, enabled: true }), save: async () => {} } };
  const open = async (applied: boolean) => {
    const run = new PairOffsetRun(core, offsets, { A: 'a', B: 'b' }, () => {});
    await expect.poll(() => run.loading).toBe(false);
    const token = {}, session = run.session!;
    session.bind(token);
    if (applied) session.settle(session.planStartup(token)!, 'completed');
    return run;
  };
  // Applied when it failed: the automatic attempt restores it, even after
  // the failure itself lost the pair; the capture is taken once.
  const applied = await open(true);
  applied.feedFailed(); applied.session!.unbind(); applied.feedFailed();
  applied.retryRequested(true, false, 'automatic');
  expect(applied.startupSkipped).toBe(false);
  // Saved but not yet applied: it does not; the user's Retry does, and that
  // choice carries to the incident's next automatic attempt.
  const pending = await open(false);
  pending.feedFailed();
  pending.retryRequested(true, false, 'automatic');
  expect(pending.startupSkipped).toBe(true);
  pending.retryRequested(true, false, 'manual');
  expect(pending.startupSkipped).toBe(false);
  pending.retryRequested(true, false, 'automatic');
  expect(pending.startupSkipped).toBe(false);
  // A Pause or timing action cancels the retry bursts, which clears the
  // incident; a pair skip keeps it.
  const paused = await open(true);
  paused.feedFailed(); paused.skipStartup();
  paused.retryRequested(true, false, 'automatic');
  expect(paused.startupSkipped).toBe(false);
  paused.burstsCancelled(); paused.skipStartup();
  paused.retryRequested(true, false, 'automatic');
  expect(paused.startupSkipped).toBe(true);
});

test('the Timing readback uses Android labels and lines', () => {
  const none = { offsetActive: null, hasCorrespondence: false, timeline: null, message: null };
  const view = (value: Parameters<typeof pairOffsetView>[1]) => pairOffsetView(core, value);
  expect(view({ ...none, savedOffsetMs: null, enabled: false, appliedOffsetMs: 0, busy: false, available: true, offsetActive: false }))
    .toEqual({ toggle: 'Offset: Off', on: false, stateDescription: 'Offset off', text: 'No offset value to apply.\nNo offset applied.' });
  expect(view({ ...none, savedOffsetMs: 1500, enabled: true, appliedOffsetMs: 1500, busy: false, available: true, offsetActive: true,
    message: { kind: 'host' }, hostText: 'Pair offset saved.' })).toEqual({ toggle: 'Offset: On', on: true, stateDescription: 'Offset applied', action: false,
    text: 'Offset value: advance A by 1.5 s relative to B.\nApplied offset: advance A by 1.5 s relative to B.\nPair offset saved.' });
  expect(view({ ...none, savedOffsetMs: -250, enabled: false, appliedOffsetMs: 0, busy: false, available: true, offsetActive: false }))
    .toEqual({ toggle: 'Offset: Off', on: false, stateDescription: 'Offset off', action: true,
      text: 'Offset value: advance B by 0.25 s relative to A.\nNo offset applied.\nOffset value is retained.' });
  expect(view({ ...none, savedOffsetMs: 5000, enabled: true, appliedOffsetMs: 0, busy: false, available: true, offsetActive: false }).toggle)
    .toBe('Apply offset');
  expect(view({ ...none, savedOffsetMs: null, enabled: false, appliedOffsetMs: null, busy: true, available: false, message: { kind: 'loading' } }))
    .toEqual({ toggle: 'Offset: Off', on: false, stateDescription: 'Current offset unknown',
      text: 'No offset value to apply.\nCurrent offset is unknown.\nUpdating offset…\nLoading pair offset…' });
  expect(view({ ...none, savedOffsetMs: null, enabled: false, appliedOffsetMs: null, busy: false, available: false, message: { kind: 'readFailed' } }).text)
    .toBe('No offset value to apply.\nCurrent offset is unknown.\nOffset changes are unavailable right now.\nPair offset could not be read; saved data was not replaced.');
  // The browser has no timeline evidence, so marked timestamps read as unverified.
  expect(view({ ...none, savedOffsetMs: 1000, enabled: false, appliedOffsetMs: 0, busy: false, available: true, hasCorrespondence: true, timeline: 'unknown',
    message: { kind: 'host' }, hostText: '  ' }).text).toBe('Offset value: advance A by 1 s relative to B.\nNo offset applied.\nOffset value is retained.\n' +
      'Marked timestamps saved. Timeline continuity is unverified. The seconds offset remains a fallback estimate.');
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
  // The pair's former key goes with the read, as given; a malformed one is refused here.
  calls.length = 0;
  const legacy = { key: 'cd'.repeat(32), reversed: true };
  reply = { ok: true, value: null }; expect(await store.read(key, legacy)).toBeNull();
  expect(calls).toEqual([['read', key, legacy]]);
  calls.length = 0;
  await expect(store.read(key, { key: 'invalid', reversed: true })).rejects.toThrow();
  await expect(store.read(key, { ...legacy, title: 'x' } as typeof legacy)).rejects.toThrow();
  await expect(store.read('invalid')).rejects.toThrow();
  await expect(store.save(key, { offsetMs: 0.5, enabled: true })).rejects.toThrow();
  expect(calls).toEqual([]);
});

// The app viewer with owned fixture media and an in-memory store standing in
// for the desktop bridge, or the browser app's own store.
async function openViewer(page: Page, browserStore = false) {
  const origin = new URL(test.info().project.use.baseURL as string).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { createAppViewer } from '/harness/src/app-viewer.ts';
    import { BrowserPlayer } from '/harness/src/player.ts';
    import { PairOffsetIdentity } from '/harness/src/pair-offset.ts';
    import { BrowserPairOffsets } from '/harness/src/app-pair-offset-store.ts';
    // A player a test can fail, as a provider feed fails mid-play.
    class Failable extends BrowserPlayer {
      observe() { const value = super.observe(); return this.forced ? { ...value, state: 'failed' } : value; }
      fail() { this.forced = true; this.video.pause(); this.video.dispatchEvent(new Event('timeupdate')); }
    }
    const players = [];
    const sources = ['instance-a:first-item', 'instance-b:second-item'].map((id, i) =>
      ({ id, label: 'Owned stream '+(i ? 'B' : 'A'), kind: 'fixture', manifest: '/harness/media/'+(i ? 'b' : 'a')+'/manifest.mpd' }));
    const instances = { 'instance-a': '${OWNED_A}', 'instance-b': '${OWNED_B}' };
    const feed = id => ({ instanceId: instances[id.split(':')[0]], providerId: 'twitch', resourceKind: 'video', identity: id.split(':')[1], intent: 'VIDEO' });
    const records = new Map(), flags = { failRead: false, failSave: false }, saves = [], reads = [];
    const store = ${browserStore} ? new BrowserPairOffsets() : {
      async read(key) { reads.push(key); if (flags.failRead) throw Error('Synthetic'); return records.has(key) ? structuredClone(records.get(key)) : null; },
      async save(key, value) { if (flags.failSave) throw Error('Synthetic'); saves.push(key); records.set(key, structuredClone(value)); },
    };
    let stopped = Promise.resolve();
    const viewer = createAppViewer({ sources,
      qualityStore: { read: async () => ({}), save: async () => ({}), subscribe: () => () => {} },
      lifecycle: { canWatch: () => true, retire: async () => {} },
      factory: (source, core, changed) => { const player = new Failable(source, core, changed); players.push(player); return player; },
      pairOffsets: { store, identity: selected => PairOffsetIdentity.forPair(feed(selected.A), feed(selected.B)) },
      onEnter() { document.querySelector('.app-header').hidden = true; },
      onExit() { document.querySelector('.app-header').hidden = false; document.getElementById('picker').hidden = false; },
    });
    window.offsetsOwned = { viewer, records, flags, saves, reads, sources, players, BrowserPairOffsets,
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
  page.getByRole('button', { name: new RegExp(`^Advance ${side} · Owned stream [AB] by ${seconds} s relative to ${side === 'A' ? 'B' : 'A'} · Owned stream [AB]$`) }).click();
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
  const key = ownedKey();
  expect(await saved(page)).toEqual([[key, { offsetMs: 1000, enabled: true }]]);
  await stop(page);

  // Reopened: the saved offset is applied once both feeds are ready, and the pair plays on.
  await watch(page);
  await expect(readback(page)).toHaveText('Offset value: advance A by 1 s relative to B.\nApplied offset: advance A by 1 s relative to B.\n' +
    'Saved offset requested for this session; alignment remains an estimate.');
  await expect(page.locator('#adjustment')).toHaveText('Requested A relative to B: 1.0 s (not measured).');
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll('video')].every(video => !video.paused)), { timeout: 10000 }).toBe(true);
  // Off keeps the value and is saved as disabled; it is not restored then.
  await toggle.click();
  await expect(readback(page)).toHaveText('Offset value: advance A by 1 s relative to B.\nNo offset applied.\nOffset value is retained.\nPair offset saved.');
  await expect(toggle).toHaveText('Offset: Off'); await expect(toggle).toBeEnabled();
  expect(await saved(page)).toEqual([[key, { offsetMs: 1000, enabled: false }]]);
  await stop(page);
  await watch(page);
  await expect(readback(page)).toHaveText('Offset value: advance A by 1 s relative to B.\nNo offset applied.\nOffset value is retained.');
  await expect(page.locator('#adjustment')).toHaveText('Requested A relative to B: 0.0 s (not measured).');
  // On again: reapplied and saved as enabled.
  await toggle.click();
  await expect(readback(page)).toHaveText('Offset value: advance A by 1 s relative to B.\nApplied offset: advance A by 1 s relative to B.\nPair offset saved.');
  expect(await saved(page)).toEqual([[key, { offsetMs: 1000, enabled: true }]]);
  await stop(page);

  // Swapped slots: the same record, shown and applied from the other side.
  await watch(page, true);
  await expect(readback(page)).toHaveText('Offset value: advance B by 1 s relative to A.\nApplied offset: advance B by 1 s relative to A.\n' +
    'Saved offset requested for this session; alignment remains an estimate.');
  await expect(page.locator('#adjustment')).toHaveText('Requested A relative to B: -1.0 s (not measured).');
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
  await expect(page.locator('#adjustment')).toHaveText('Requested A relative to B: 1.0 s (not measured).');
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

// A's position minus B's, in milliseconds.
const gap = (page: Page) => page.evaluate(() => {
  const time = (side: string) => (document.querySelector(`#mount-${side} video`) as HTMLVideoElement).currentTime;
  return Math.round((time('A') - time('B')) * 1000);
});

test('a saved offset is restored before the joining feed plays, without changing the play state', async ({ page }) => {
  await openViewer(page); await watch(page);
  await advance(page, 'A', 1);
  await expect(readback(page)).toContainText('Pair offset saved.');
  await stop(page);
  await page.evaluate(() => {
    const log = (window as any).playLog = { pauses: new Map<EventTarget, number>(), transport: [] as string[] };
    document.addEventListener('pause', event => { log.pauses.set(event.target!, (log.pauses.get(event.target!) ?? 0) + 1); }, true);
    new MutationObserver(() => { log.transport.push(document.getElementById('transport')!.textContent!); })
      .observe(document.getElementById('transport')!, { subtree: true, childList: true, characterData: true });
  });
  await watch(page);
  await expect(readback(page)).toHaveText('Offset value: advance A by 1 s relative to B.\nApplied offset: advance A by 1 s relative to B.\n' +
    'Saved offset requested for this session; alignment remains an estimate.');
  const log = await page.evaluate(() => {
    const log = (window as any).playLog;
    return { pauses: [...document.querySelectorAll('video')].map(video => log.pauses.get(video) ?? 0).sort(), transport: log.transport };
  });
  // Play stays requested throughout, so Pause stays shown and nothing reveals
  // the controls. The feed that completed the pair was held until the restore,
  // so it never paused; only a feed already playing alone is held for it, as
  // Android's alignRelative holds both.
  expect(log.transport.slice(log.transport.indexOf('Pause'))).not.toContain('Play');
  expect(log.pauses[0]).toBe(0);
  expect(log.pauses[1]).toBeLessThanOrEqual(1);
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll('video')].every(video => !video.paused)), { timeout: 10000 }).toBe(true);
});

test('after a feed retry the saved offset is reapplied from the last playing relationship', async ({ page }) => {
  await openViewer(page); await watch(page);
  await advance(page, 'A', 1);
  await expect(readback(page)).toContainText('Pair offset saved.');
  // Both were playing, so they play on after the Advance (#973) with the
  // offset, and the relationship is sampled.
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll('video')].every(video => !video.paused)), { timeout: 10000 }).toBe(true);
  await page.waitForTimeout(1000);
  const before = await gap(page);
  await page.evaluate(() => {
    const owned = (window as any).offsetsOwned;
    owned.players.filter((player: any) => player.source.id === owned.sources[0].id).at(-1).fail();
  });
  await expect(page.locator('#retry-A')).toBeVisible();
  // B plays on while A is down.
  await page.waitForTimeout(1500);
  await page.evaluate(() => document.getElementById('retry-A')!.click());
  await expect(readback(page)).toHaveText('Offset value: advance A by 1 s relative to B.\nCurrent offset is unknown.\n' +
    'Offset changes are unavailable right now.\nPrevious offset reapplied as an estimate; relative offset baseline remains unknown.', { timeout: 15000 });
  const toggle = page.locator('#pair-offset');
  await expect(toggle).toHaveText('Offset: On'); await expect(toggle).toBeDisabled();
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll('video')].every(video => !video.paused)), { timeout: 10000 }).toBe(true);
  await expect(page.locator('#transport')).toHaveText('Pause');
  expect(Math.abs(await gap(page) - before)).toBeLessThan(750);
  // The estimate is never saved.
  const key = ownedKey();
  expect(await saved(page)).toEqual([[key, { offsetMs: 1000, enabled: true }]]);
});

test('a feed that moves on its own is restored to the applied offset, and Timing says so', async ({ page }) => {
  await openViewer(page); await watch(page);
  await advance(page, 'A', 1);
  await expect(readback(page)).toContainText('Pair offset saved.');
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll('video')].every(video => !video.paused)), { timeout: 10000 }).toBe(true);
  // Both play steadily with the applied offset, which freezes their relationship.
  await page.waitForTimeout(2500);
  const before = await gap(page);
  // A's player jumps 5 s ahead, with no user action or timing settlement.
  await page.evaluate(() => { (document.querySelector('#mount-A video') as HTMLVideoElement).currentTime += 5; });
  await expect.poll(() => gap(page)).toBeGreaterThan(before + 4000);
  await expect(readback(page)).toHaveText('Offset value: advance A by 1 s relative to B.\nApplied offset: advance A by 1 s relative to B.\n' +
    'Alignment restored after a feed moved on its own; it remains an estimate.', { timeout: 15000 });
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll('video')].every(video => !video.paused)), { timeout: 10000 }).toBe(true);
  // The recovery is a marked alignment, so Status words it as Android's
  // alignRelative and its resume (#1328).
  await expect.poll(() => page.evaluate(() => document.getElementById('observations')!.textContent!.split('\n')[0]))
    .toBe('Marked alignment playback requested; no synchronization lock.');
  expect(Math.abs(await gap(page) - before)).toBeLessThan(750);
  await expect(page.locator('#pair-offset')).toHaveText('Offset: On');
  // The preference is unchanged and nothing new is saved.
  expect(await page.evaluate(() => (window as any).offsetsOwned.saves.length)).toBe(1);
  expect((await saved(page)).map(([, value]: [string, unknown]) => value)).toEqual([{ offsetMs: 1000, enabled: true }]);
});

test('a pause discards the recovery reference: a feed moved meanwhile is not restored after Play', async ({ page }) => {
  await openViewer(page); await watch(page);
  await advance(page, 'A', 1);
  await expect(readback(page)).toContainText('Pair offset saved.');
  await expect(page.locator('#transport')).toHaveText('Pause');
  await page.locator('#transport').click();
  await expect(page.locator('#transport')).toHaveText('Play');
  const before = await gap(page);
  await page.evaluate(() => { (document.querySelector('#mount-A video') as HTMLVideoElement).currentTime += 5; });
  await page.waitForTimeout(4000);
  await expect(readback(page)).toHaveText('Offset value: advance A by 1 s relative to B.\nApplied offset: advance A by 1 s relative to B.\nPair offset saved.');
  // Play is a new playback intent, whose relationship is the intended one.
  await page.locator('#transport').click();
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll('video')].every(video => !video.paused)), { timeout: 10000 }).toBe(true);
  await page.waitForTimeout(6000);
  expect(await gap(page) - before).toBeGreaterThan(4000);
  await expect(readback(page)).toHaveText('Offset value: advance A by 1 s relative to B.\nApplied offset: advance A by 1 s relative to B.\nPair offset saved.');
});

test('an explicit Pause before a retry rejoins keeps the saved offset from being reapplied', async ({ page }) => {
  await openViewer(page); await watch(page);
  await advance(page, 'A', 1);
  await expect(readback(page)).toContainText('Pair offset saved.');
  // Both were playing, so they play on after the Advance (#973).
  await expect(page.locator('#transport')).toHaveText('Pause');
  await page.evaluate(() => {
    const owned = (window as any).offsetsOwned;
    owned.players.filter((player: any) => player.source.id === owned.sources[0].id).at(-1).fail();
  });
  await expect(page.locator('#retry-A')).toBeVisible();
  await page.evaluate(() => { document.getElementById('retry-A')!.click(); document.getElementById('transport')!.click(); });
  await expect(page.locator('#transport')).toHaveText('Play');
  await page.evaluate(() => document.getElementById('transport')!.click());
  await expect.poll(() => page.evaluate(() => [...document.querySelectorAll('video')].every(video => !video.paused)), { timeout: 10000 }).toBe(true);
  await page.waitForTimeout(1000);
  await expect(readback(page)).toHaveText('Offset value: advance A by 1 s relative to B.\nCurrent offset is unknown.\n' +
    'Offset value is retained.\nOffset changes are unavailable right now.\nWaiting to restore the previous offset after feed recovery.');
});

test('the browser app keeps offsets in its own encrypted store and restores them', async ({ page }) => {
  await openViewer(page, true); await watch(page);
  await advance(page, 'A', 1);
  await expect(readback(page)).toHaveText('Offset value: advance A by 1 s relative to B.\nApplied offset: advance A by 1 s relative to B.\nPair offset saved.');
  await stop(page);
  await watch(page);
  await expect(readback(page)).toHaveText('Offset value: advance A by 1 s relative to B.\nApplied offset: advance A by 1 s relative to B.\n' +
    'Saved offset requested for this session; alignment remains an estimate.');
  await expect(page.locator('#adjustment')).toHaveText('Requested A relative to B: 1.0 s (not measured).');
  // Only ciphertext is stored, under a nonextractable key.
  const stored = await page.evaluate(() => new Promise<{ fields: string[]; extractable: boolean; text: string }>((resolve, reject) => {
    const open = indexedDB.open('tachiai-pair-offsets');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction(['records', 'keys']);
      const record = tx.objectStore('records').get('model-pairs'), key = tx.objectStore('keys').get('origin-key');
      tx.oncomplete = () => {
        open.result.close();
        resolve({ fields: Object.keys(record.result).sort(), extractable: key.result.key.extractable,
          text: new TextDecoder().decode(record.result.ciphertext) });
      };
    };
  }));
  expect(stored.fields).toEqual(['ciphertext', 'iv', 'revision', 'schema']);
  expect(stored.extractable).toBe(false);
  expect(stored.text).not.toContain('offsetMs');
});

test('the browser store refuses a 65th pair, out-of-range offsets and unreadable data without replacing anything', async ({ page }) => {
  await openViewer(page);
  const result = await page.evaluate(async () => {
    const { BrowserPairOffsets } = (window as any).offsetsOwned;
    const store = new BrowserPairOffsets(), key = (index: number) => index.toString(16).padStart(64, '0');
    const outcome = (promise: Promise<unknown>) => promise.then(() => 'saved', () => 'refused');
    const database = () => new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('tachiai-pair-offsets'); open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
    });
    const raw = async (replacement?: unknown) => {
      const db = await database();
      try {
        return await new Promise<any>((resolve, reject) => {
          const tx = db.transaction('records', replacement === undefined ? 'readonly' : 'readwrite'), records = tx.objectStore('records');
          if (replacement !== undefined) records.put(replacement, 'model-pairs');
          const read = records.get('model-pairs');
          tx.oncomplete = () => resolve(read.result); tx.onerror = () => reject(tx.error);
        });
      } finally { db.close(); }
    };
    for (let index = 0; index < 64; index++) await store.save(key(index), { offsetMs: index, enabled: true });
    const full = await raw();
    const extra = await outcome(store.save(key(64), { offsetMs: 1, enabled: true }));
    const unchangedByExtra = (await raw()).revision === full.revision;
    const existing = await outcome(store.save(key(3), { offsetMs: -86_400_000, enabled: false }));
    const updated = await store.read(key(3));
    const beyond = await outcome(store.save(key(3), { offsetMs: 86_400_001, enabled: true }));
    const fractional = await outcome(store.save(key(3), { offsetMs: 0.5, enabled: true }));
    const invalidKey = await outcome(store.save('not-a-key', { offsetMs: 0, enabled: true }));
    const absent = await store.read(key(64));
    // Altered ciphertext: reads and saves are refused, and the record is kept.
    const before = await raw(), corrupt = new Uint8Array(before.ciphertext.slice(0)); corrupt[0] ^= 1;
    await raw({ ...before, ciphertext: corrupt.buffer });
    const corruptRead = await outcome(store.read(key(3)));
    const corruptSave = await outcome(store.save(key(3), { offsetMs: 0, enabled: true }));
    const after = await raw();
    const kept = after.revision === before.revision && new Uint8Array(after.ciphertext).every((value, index) => value === corrupt[index]);
    return { extra, unchangedByExtra, existing, updated, beyond, fractional, invalidKey, absent, corruptRead, corruptSave, kept,
      count: 64 };
  });
  expect(result).toEqual({ extra: 'refused', unchangedByExtra: true, existing: 'saved', updated: { offsetMs: -86_400_000, enabled: false },
    beyond: 'refused', fractional: 'refused', invalidKey: 'refused', absent: null, corruptRead: 'refused', corruptSave: 'refused', kept: true, count: 64 });
});

test('the browser store moves a record saved under a pair\'s former key to its shared key once, re-oriented', async ({ page }) => {
  await openViewer(page);
  const result = await page.evaluate(async () => {
    const { BrowserPairOffsets } = (window as any).offsetsOwned;
    const store = new BrowserPairOffsets(), key = (digit: string) => digit.repeat(64);
    const revision = () => new Promise<string>((resolve, reject) => {
      const open = indexedDB.open('tachiai-pair-offsets');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction('records'), read = tx.objectStore('records').get('model-pairs');
        tx.oncomplete = () => { open.result.close(); resolve(read.result.revision); };
      };
    });
    const legacy = { key: key('1'), reversed: true };
    await store.save(legacy.key, { offsetMs: 1500, enabled: true });
    const moved = await store.read(key('2'), legacy);
    const formerAfter = await store.read(legacy.key), sharedAfter = await store.read(key('2'));
    const settled = await revision(), again = await store.read(key('2'), legacy), unchanged = await revision() === settled;
    // A record already under the shared key wins; the former one is left as it is.
    await store.save(legacy.key, { offsetMs: 99, enabled: false });
    const kept = await store.read(key('2'), legacy), formerKept = await store.read(legacy.key);
    // Nothing under either key: nothing is written.
    const before = await revision(), none = await store.read(key('3'), { key: key('4'), reversed: false }), quiet = await revision() === before;
    return { moved, formerAfter, sharedAfter, again, unchanged, kept, formerKept, none, quiet };
  });
  expect(result).toEqual({ moved: { offsetMs: -1500, enabled: true }, formerAfter: null, sharedAfter: { offsetMs: -1500, enabled: true },
    again: { offsetMs: -1500, enabled: true }, unchanged: true, kept: { offsetMs: -1500, enabled: true }, formerKept: { offsetMs: 99, enabled: false },
    none: null, quiet: true });
});

test('the browser store refuses a viewer read of unreadable data and never replaces it', async ({ page }) => {
  await openViewer(page, true);
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    // A record without its key cannot be read.
    const open = indexedDB.open('tachiai-pair-offsets', 1);
    open.onupgradeneeded = () => { open.result.createObjectStore('records'); open.result.createObjectStore('keys'); };
    open.onsuccess = () => {
      const tx = open.result.transaction('records', 'readwrite');
      tx.objectStore('records').put({ schema: 1, revision: crypto.randomUUID(), iv: new ArrayBuffer(12), ciphertext: new ArrayBuffer(32) }, 'pairs');
      tx.oncomplete = () => { open.result.close(); resolve(); }; tx.onerror = () => reject(tx.error);
    };
  }));
  await watch(page);
  await expect(readback(page)).toHaveText('No offset value to apply.\nCurrent offset is unknown.\nOffset changes are unavailable right now.\n' +
    'Pair offset could not be read; saved data was not replaced.');
  await advance(page, 'A', 1);
  await expect(page.locator('#adjustment')).toHaveText('Requested A relative to B: 1.0 s (not measured).');
  const keys = await page.evaluate(() => new Promise<number>(resolve => {
    const open = indexedDB.open('tachiai-pair-offsets');
    open.onsuccess = () => { const request = open.result.transaction('keys').objectStore('keys').count();
      request.onsuccess = () => { open.result.close(); resolve(request.result); }; };
  }));
  expect(keys).toBe(0);
});

// The former schema-1 record migrates once into the shared model's document
// (#991, core-data-model.md "Migration"), with no way back (Q5).
// app-former-pair-offsets.json is the plaintext the stores of 5d32f8d wrote
// (their shared serializer) for three pairs; it is encrypted here as the
// former browser store did.
const FORMER_PAIRS: { schema: 1; records: Array<{ key: string; offsetMs: number; enabled: boolean; correspondence?: unknown }> } =
  JSON.parse(readFileSync(new URL('./app-former-pair-offsets.json', import.meta.url), 'utf8'));
async function openStore(page: Page) {
  const origin = new URL(test.info().project.use.baseURL as string).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  // Only the store runs in the page, not the app.
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts',
    route => route.fulfill({ contentType: 'application/javascript', body: 'export {};' }));
  await page.goto('app.html');
}
const seedFormerPairs = (page: Page, plaintext: string) => page.evaluate(async plaintext => {
  const key = { schema: 1, id: crypto.randomUUID(), key: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) };
  const revision = crypto.randomUUID(), iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 128,
    additionalData: new TextEncoder().encode('tachiai-pair-offsets-v1:' + location.origin + ':' + revision) }, key.key, new TextEncoder().encode(plaintext));
  await new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('tachiai-pair-offsets', 1);
    open.onupgradeneeded = () => { open.result.createObjectStore('records'); open.result.createObjectStore('keys'); };
    open.onsuccess = () => {
      const db = open.result, tx = db.transaction(['records', 'keys'], 'readwrite');
      tx.objectStore('keys').put(key, 'origin-key'); tx.objectStore('records').put({ schema: 1, revision, iv: iv.buffer, ciphertext }, 'pairs');
      tx.oncomplete = () => { db.close(); resolve(); }; tx.onerror = () => reject(Error('Owned write failed'));
    };
  });
}, plaintext);
const pairRecordKeys = (page: Page) => page.evaluate(() => new Promise<string[]>(resolve => {
  const open = indexedDB.open('tachiai-pair-offsets', 1); open.onsuccess = () => {
    const request = open.result.transaction('records').objectStore('records').getAllKeys();
    request.onsuccess = () => { open.result.close(); resolve((request.result as string[]).sort()); };
  };
}));

test('a former pair-offset record migrates once into the model\'s document, keeping every pair', async ({ page }) => {
  await openStore(page);
  await seedFormerPairs(page, JSON.stringify(FORMER_PAIRS));
  const keys = FORMER_PAIRS.records.map(record => record.key);
  const read = await page.evaluate(async keys => {
    const { BrowserPairOffsets } = await import('/harness/src/app-pair-offset-store.ts');
    const store = new BrowserPairOffsets(), found = [];
    for (const key of keys) found.push(await store.read(key));
    return { found, again: await new BrowserPairOffsets().read(keys[1]) };
  }, keys);
  expect(read).toEqual({ found: FORMER_PAIRS.records.map(({ key, ...preference }) => preference), again: { offsetMs: 26400, enabled: true } });
  expect(await pairRecordKeys(page)).toEqual(['model-pairs']);
});

test('a former pair-offset record the model refuses is kept as it was, and reads and saves are refused', async ({ page }) => {
  await openStore(page);
  await seedFormerPairs(page, JSON.stringify({ ...FORMER_PAIRS, records: [FORMER_PAIRS.records[0], FORMER_PAIRS.records[0]] }));
  const key = FORMER_PAIRS.records[0].key;
  expect(await page.evaluate(async key => {
    const { BrowserPairOffsets } = await import('/harness/src/app-pair-offset-store.ts');
    const store = new BrowserPairOffsets(), outcome = (promise: Promise<unknown>) => promise.then(() => 'done', () => 'refused');
    return [await outcome(store.read(key)), await outcome(store.save(key, { offsetMs: 0, enabled: true }))];
  }, key)).toEqual(['refused', 'refused']);
  expect(await pairRecordKeys(page)).toEqual(['pairs']);
});
