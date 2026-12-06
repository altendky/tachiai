import { webFeedReason, type FeedFailureReason } from './feed-failure';
import type { TimingCore } from './player';

// The shared core's rule for an ABEMA guest request's failure (#991).
export type AbemaAppOutcomeCore = Pick<TimingCore, 'providerMediaFailureReason'>;

// Android's reason for a guest request that failed before any HTTP answer
// (FETCH_REJECTED_BEFORE_HTTP) or that ABEMA refused with an HTTP status
// (CachedPrototypeAbemaSession), by the core's rule: a 404 is a missing
// stream, any other refusal a rejected request. Undefined otherwise.
export function abemaAppRequestReason(core: AbemaAppOutcomeCore, networkFailed: boolean, status: number | undefined): FeedFailureReason | undefined {
  const event = networkFailed ? 'requestFailed' : status !== undefined && status >= 400 ? 'httpRejected' : undefined;
  return event && webFeedReason(core.providerMediaFailureReason(event, status ?? null));
}
