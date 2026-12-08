import { mediaGaveUpReason, webFeedReason, type FeedFailureReason } from './feed-failure';
import type { TimingCore } from './player';
import type { AbemaMediaOutcome } from './abema-dash-policy';

// The shared core's rules for an ABEMA guest request's failure (#991).
export type AbemaAppOutcomeCore = Pick<TimingCore, 'abemaSetupRequestEvent' | 'providerMediaFailureReason'>;

// Android's reason for a guest request that failed before any HTTP answer
// (FETCH_REJECTED_BEFORE_HTTP) or that ABEMA answered with another status
// than 200 (HTTP_REFUSED, CachedPrototypeAbemaSession), by the core's rules: a
// 404 is a missing stream, any other refusal a rejected request. Undefined
// for a 200, or when no request ended.
export function abemaAppRequestReason(core: AbemaAppOutcomeCore, networkFailed: boolean, status: number | undefined): FeedFailureReason | undefined {
  const event = networkFailed ? core.abemaSetupRequestEvent({ kind: 'noAnswer' }) :
    status === undefined ? undefined : core.abemaSetupRequestEvent({ kind: 'answered', httpStatus: status });
  return event ? webFeedReason(core.providerMediaFailureReason(event, status ?? null)) : undefined;
}

export type AbemaMediaOutcomeCore = Pick<TimingCore, 'mediaRetryGaveUpReason' | 'providerMediaFailureReason' | 'providerMediaResponseEvent'>;

// Android's reason for the media request (manifest or segment) a feed failed
// on (#1263), by the core's rule as Android's providerMedia: one that failed
// or ran out of time without a usable answer is the core's reason for a
// request its retry rule gave up on (#1346), whether or not part of its body
// arrived (the core gives both the same reason); one refused with a status
// the rule retries is, by the same rule, HTTP_REJECTED with that last status
// (#1348); any other HTTP refusal is HTTP_REJECTED with its status (404 is a
// missing stream). Which status is a refusal is the core's too, as for
// Android's media responses (#1234). Undefined when the failure was not a
// media request's.
export function abemaMediaRequestReason(core: AbemaMediaOutcomeCore, outcome: AbemaMediaOutcome): FeedFailureReason | undefined {
  if (outcome.failure === 'NO_ANSWER') return mediaGaveUpReason(core, { kind: 'noAnswer' });
  if (outcome.failure !== 'REFUSED') return undefined;
  const gaveUp = outcome.http ? mediaGaveUpReason(core, { kind: 'answered', httpStatus: outcome.http }) : undefined;
  if (gaveUp) return gaveUp;
  const event = core.providerMediaResponseEvent(outcome.http || null);
  return event ? webFeedReason(core.providerMediaFailureReason(event, outcome.http)) : undefined;
}
