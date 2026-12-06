import { webFeedReason, type FeedFailureReason } from './feed-failure';
import type { TimingCore } from './player';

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

// Android's reason for a media request (manifest or segment) that failed or
// ran out of time without a usable answer (REQUEST_FAILED, #1263), by the
// core's rule.
export function abemaMediaRequestReason(core: AbemaAppOutcomeCore): FeedFailureReason {
  return webFeedReason(core.providerMediaFailureReason('requestFailed', null));
}
