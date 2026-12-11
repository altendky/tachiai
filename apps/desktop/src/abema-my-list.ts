import { AbemaAccountError } from './abema-account-policy.js';
import type { TachiaiCore } from './core.js';

// The ABEMA account's My List (#882) and History (#946), as Android's
// read-only collection adapter sends them (AbemaCollectionTransport.kt). The
// requests, pages, their bounds and Retry-After are the shared core's rules
// (#991), as on Android.
// Main-process only: the bearer, provider continuation values and dataset
// bodies never reach the page; only each entry's public identity and title
// do. Nothing here is logged.

export type AbemaMyListCore = Pick<TachiaiCore, 'abemaCollectionUrl' | 'abemaJsonContentType' | 'abemaMyList' | 'abemaHistory' |
  'abemaResponseLimits' | 'abemaRetryAtMs' | 'catalogRetryAtMs'>;
// One of the account's read-only collections.
export type AbemaCollectionKind = 'myList' | 'history';

export type AbemaMyListIntent = 'VIDEO' | 'COLLECTION' | 'BROADCAST';
export interface AbemaMyListEntry {
  resource: { kind: string; identity: string; intent: AbemaMyListIntent };
  title: string;
  availability: 'UNKNOWN';
}
export interface AbemaMyListPage { entries: AbemaMyListEntry[]; next?: string }

const refused = (): never => { throw new AbemaAccountError('REFUSED'); };

// A collection's one fixed read-only request, the core's: at most 20
// entries with live events (My List newest updated first, with typed dataset
// joins), continuing from `next`.
export function abemaCollectionUrl(core: AbemaMyListCore, kind: AbemaCollectionKind, next?: string): string {
  return core.abemaCollectionUrl(kind, next ?? null) ?? refused();
}
export const abemaMyListUrl = (core: AbemaMyListCore, next?: string): string => abemaCollectionUrl(core, 'myList', next);

const INTENTS = { video: 'VIDEO', collection: 'COLLECTION', broadcast: 'BROADCAST' } as const;
// Android's parseAbemaMyListResponse and parseAbemaHistoryResponse, through
// the core: references join their dataset rows by type and exact id, and a
// missing join fails the page. Only the public identity and title survive;
// availability stays unknown. A refusal carries nothing from the body.
export function parseAbemaCollection(core: AbemaMyListCore, kind: AbemaCollectionKind, body: string): AbemaMyListPage {
  let page: ReturnType<TachiaiCore['abemaMyList']>;
  try { page = kind === 'history' ? core.abemaHistory(body) : core.abemaMyList(body); } catch { return refused(); }
  const entries = page.entries.map(({ kind, identity, intent, title }): AbemaMyListEntry =>
    ({ resource: { kind, identity, intent: INTENTS[intent] }, title, availability: 'UNKNOWN' }));
  return { entries, ...(page.next === null || page.next === undefined ? {} : { next: page.next }) };
}
export const parseAbemaMyList = (core: AbemaMyListCore, body: string): AbemaMyListPage => parseAbemaCollection(core, 'myList', body);

// What the My List request accepts: the core's size limit and content type
// (JSON with at most a UTF-8 charset, as Android's myListJsonContentType).
// The account checks keep their own, narrower rule (accountJsonContentType).
export function abemaMyListResponse(core: AbemaMyListCore) {
  return { limit: core.abemaResponseLimits().responseBytes, contentType: (value: string | undefined) => core.abemaJsonContentType(value) };
}

// The core's Retry-After rule (seconds, at most a day, or an RFC 1123 date
// kept within the next day); without one, a minute: the core's catalog
// retry bound (Android's boundedRetry).
export function abemaMyListRetryAt(core: AbemaMyListCore, header: string | undefined, nowMs: number): number {
  return core.catalogRetryAtMs(core.abemaRetryAtMs(header, nowMs) ?? null, nowMs);
}
