import { AbemaAccountError, ABEMA_SERVICE_ORIGIN } from './abema-account-policy.js';
import type { TachiaiCore } from './core.js';

// The ABEMA account's My List (#882), as Android's read-only collection
// adapter sends it (AbemaCollectionTransport.kt). The page, its bounds and
// Retry-After are the shared core's rules (#991), as on Android.
// Main-process only: the bearer, provider continuation values and dataset
// bodies never reach the page; only each entry's public identity and title
// do. Nothing here is logged.

export type AbemaMyListCore = Pick<TachiaiCore, 'abemaCollectionContinuationValid' | 'abemaJsonContentType' | 'abemaMyList' |
  'abemaResponseLimits' | 'abemaRetryAtMs'>;

export type AbemaMyListIntent = 'VIDEO' | 'COLLECTION' | 'BROADCAST';
export interface AbemaMyListEntry {
  resource: { kind: string; identity: string; intent: AbemaMyListIntent };
  title: string;
  availability: 'UNKNOWN';
}
export interface AbemaMyListPage { entries: AbemaMyListEntry[]; next?: string }

const refused = (): never => { throw new AbemaAccountError('REFUSED'); };

// Java's URLEncoder.encode(value, "UTF-8"), which Android uses for `next`.
function formEncode(value: string): string {
  let out = '';
  for (const byte of new TextEncoder().encode(value)) {
    const char = String.fromCharCode(byte);
    out += /[A-Za-z0-9.*_-]/.test(char) ? char : byte === 0x20 ? '+' : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

// The one fixed read-only request: at most 20 entries, newest updated first,
// with typed dataset joins and live events.
export function abemaMyListUrl(core: AbemaMyListCore, next?: string): string {
  if (next !== undefined && !core.abemaCollectionContinuationValid(next)) refused();
  return `${ABEMA_SERVICE_ORIGIN}/v1/mylist?limit=20&order=updated_at_desc&withDataSet=true&include=liveEvent` +
    (next === undefined ? '' : `&next=${formEncode(next)}`);
}

const INTENTS = { video: 'VIDEO', collection: 'COLLECTION', broadcast: 'BROADCAST' } as const;
// Android's parseAbemaMyListResponse, through the core: references join
// their dataset rows by type and exact id, and a missing join fails the
// page. Only the public identity and title survive; availability stays
// unknown. A refusal carries nothing from the body.
export function parseAbemaMyList(core: AbemaMyListCore, body: string): AbemaMyListPage {
  let page: ReturnType<TachiaiCore['abemaMyList']>;
  try { page = core.abemaMyList(body); } catch { return refused(); }
  const entries = page.entries.map(({ kind, identity, intent, title }): AbemaMyListEntry =>
    ({ resource: { kind, identity, intent: INTENTS[intent] }, title, availability: 'UNKNOWN' }));
  return { entries, ...(page.next === null || page.next === undefined ? {} : { next: page.next }) };
}

// What the My List request accepts: the core's size limit and content type
// (JSON with at most a UTF-8 charset, as Android's myListJsonContentType).
// The account checks keep their own, narrower rule (accountJsonContentType).
export function abemaMyListResponse(core: AbemaMyListCore) {
  return { limit: core.abemaResponseLimits().responseBytes, contentType: (value: string | undefined) => core.abemaJsonContentType(value) };
}

// The core's Retry-After rule (seconds, at most a day, or an RFC 1123 date
// kept within the next day); without one, a minute (Android's boundedRetry).
export function abemaMyListRetryAt(core: AbemaMyListCore, header: string | undefined, nowMs: number): number {
  return core.abemaRetryAtMs(header, nowMs) ?? Math.max(0, nowMs) + 60_000;
}
