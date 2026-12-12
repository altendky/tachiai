import type { HlsPlaylistAdmission, MediaResponseAdmission, MediaResponseCheck } from '../../../build/core/web/tachiai_core_web.js';

// The shared core's retry rule for a failed media request (#1279), as
// Android's players apply it. A page with the core asks the core itself
// (mediaRules); the ABEMA provider frame, which has no core, receives the
// rule written out as a table (mediaRetryTable) from the app and asks
// mediaRetryDelay. Each request plugin asks after each failed attempt and
// waits, or gives up and fails the feed.
export type MediaRetryRequest = 'manifest' | 'media' | 'license';
export type MediaAttemptOutcome = { kind: 'noAnswer' } | { kind: 'answered'; httpStatus: number } | { kind: 'partialBody' } |
  { kind: 'stale' } | { kind: 'refused' } | { kind: 'cancelled' };
type OutcomeKind = MediaAttemptOutcome['kind'];

const REQUESTS: readonly MediaRetryRequest[] = ['manifest', 'media', 'license'];
const KINDS: readonly OutcomeKind[] = ['noAnswer', 'partialBody', 'stale', 'refused', 'cancelled'];

// For one kind of request: the outcomes (other than an HTTP answer) and the
// ranges of HTTP statuses that are retried, and the wait before each retry in
// turn. Ranges keep the provider frame's message small.
export type MediaRetryRule = Readonly<{ outcomes: readonly string[]; statuses: readonly (readonly [number, number])[]; delaysMs: readonly number[] }>;
export type MediaRetryTable = Readonly<Record<MediaRetryRequest, MediaRetryRule>>;

// The core's rules for one provider media request, for a page that has the
// core: the wait before trying a failed attempt again, or undefined to give
// up (#1279), whether a response is read (#1381), and whether an HLS
// playlist may be parsed (#1497), as on Android.
export interface MediaRules {
  retryDelayMs(request: MediaRetryRequest, outcome: MediaAttemptOutcome, failedAttempts: number): number | undefined;
  admission(check: MediaResponseCheck): MediaResponseAdmission;
  playlist(text: string): HlsPlaylistAdmission;
}
type RulesCore = {
  mediaRetryDelayMs(request: MediaRetryRequest, outcome: MediaAttemptOutcome, failedAttempts: number): number | null | undefined;
  mediaResponseAdmission(check: MediaResponseCheck): MediaResponseAdmission;
  hlsPlaylistAdmission(text: string): HlsPlaylistAdmission;
};
export function mediaRules(core: RulesCore): MediaRules {
  return { retryDelayMs: (request, outcome, failedAttempts) => core.mediaRetryDelayMs(request, outcome, failedAttempts) ?? undefined,
    admission: check => core.mediaResponseAdmission(check), playlist: text => core.hlsPlaylistAdmission(text) };
}

type CoreRule = { outcomes: readonly string[]; statuses: readonly { from: number; to: number }[]; delaysMs: readonly number[] };
type RetryCore = { mediaRetryTable(): Record<MediaRetryRequest, CoreRule> };

// The core's rule written out (media_retry_table): which outcomes and
// statuses it retries, and its wait after each failure in a row until it
// gives up.
export function mediaRetryTable(core: RetryCore): MediaRetryTable {
  const table = core.mediaRetryTable();
  return mediaRetry(Object.fromEntries(REQUESTS.map(request => {
    const { outcomes, statuses, delaysMs } = table[request];
    return [request, { outcomes, statuses: statuses.map(({ from, to }) => [from, to]), delaysMs }];
  })));
}

// A table received from elsewhere (the app's message to the provider frame),
// checked exactly.
export function mediaRetry(value: unknown): MediaRetryTable {
  const refused = () => { throw new Error('Media retry refused'); };
  const exact = (item: unknown, names: string[]) => !!item && typeof item === 'object' && !Array.isArray(item) &&
    Object.keys(item).sort().join() === [...names].sort().join();
  const integers = (item: unknown, minimum: number, maximum: number, length: number): item is number[] => Array.isArray(item) &&
    item.length <= length && item.every(entry => Number.isSafeInteger(entry) && entry >= minimum && entry <= maximum);
  const ranges = (item: unknown) => Array.isArray(item) && item.length <= 16 &&
    item.every(range => integers(range, 100, 599, 2) && range.length === 2 && range[0] <= range[1]);
  if (!exact(value, [...REQUESTS])) refused();
  const table = value as Record<string, Record<string, unknown>>;
  return Object.freeze(Object.fromEntries(REQUESTS.map(request => {
    const rule = table[request];
    if (!exact(rule, ['outcomes', 'statuses', 'delaysMs']) || !Array.isArray(rule.outcomes) ||
        !rule.outcomes.every(kind => KINDS.includes(kind as OutcomeKind)) || !ranges(rule.statuses) ||
        !integers(rule.delaysMs, 0, 60000, 32)) refused();
    return [request, Object.freeze({ outcomes: Object.freeze([...rule.outcomes as string[]]),
      statuses: Object.freeze((rule.statuses as [number, number][]).map(([from, to]) => Object.freeze([from, to] as const))), delaysMs: Object.freeze([...rule.delaysMs as number[]]) })];
  })) as Record<MediaRetryRequest, MediaRetryRule>);
}

// The wait before trying again after the failedAttempts-th failure in a row,
// or undefined to give up. No table: one attempt.
export function mediaRetryDelay(table: MediaRetryTable | undefined, request: MediaRetryRequest, outcome: MediaAttemptOutcome,
  failedAttempts: number): number | undefined {
  const rule = table?.[request];
  if (!rule || !Number.isSafeInteger(failedAttempts) || failedAttempts < 1 || failedAttempts > rule.delaysMs.length) return undefined;
  const retried = outcome.kind === 'answered' ? rule.statuses.some(([from, to]) => outcome.httpStatus >= from && outcome.httpStatus <= to) :
    rule.outcomes.includes(outcome.kind);
  return retried ? rule.delaysMs[failedAttempts - 1] : undefined;
}

// Waits for a retry, or until the signal ends it. Resolves whether to go on.
export function retryWait(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(false); return; }
    const done = (value: boolean) => { clearTimeout(timer); signal.removeEventListener('abort', aborted); resolve(value); };
    const aborted = () => done(false);
    const timer = setTimeout(() => done(true), ms);
    signal.addEventListener('abort', aborted, { once: true });
  });
}

type CoreWithInit = RetryCore & RulesCore & { default(): Promise<unknown> };

// For a page without the core already loaded.
export async function loadMediaRetry(): Promise<MediaRetryTable> {
  const core: CoreWithInit = await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
  await core.default(); return mediaRetryTable(core);
}
export async function loadMediaRules(): Promise<MediaRules> {
  const core: CoreWithInit = await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
  await core.default(); return mediaRules(core);
}
