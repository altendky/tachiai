import { AbemaAccountError, ABEMA_SERVICE_ORIGIN, accountJsonObject, type AccountJson } from './abema-account-policy.js';

// The ABEMA account's My List (#882), ported from Android's read-only
// collection adapter: AbemaCollectionTransport.kt (the request),
// AbemaMyListProjection.kt (the page) and AbemaMyListHttpTransport.kt (its
// bounds and Retry-After). Main-process only: the bearer, provider
// continuation values and dataset bodies never reach the page; only each
// entry's public identity and title do. Nothing here is logged.

export const ABEMA_MY_LIST_PAGE_LIMIT = 20;
export const ABEMA_MY_LIST_RESPONSE_LIMIT = 512 * 1024;
// Android's collection JSON preflight: 32 levels and 16,000 values.
const MY_LIST_JSON = { depth: 32, nodes: 16_000, array: Number.POSITIVE_INFINITY };

export type AbemaMyListIntent = 'VIDEO' | 'COLLECTION' | 'BROADCAST';
export interface AbemaMyListEntry {
  resource: { kind: string; identity: string; intent: AbemaMyListIntent };
  title: string;
  availability: 'UNKNOWN';
}
export interface AbemaMyListPage { entries: AbemaMyListEntry[]; next?: string }

const invalid = (): never => { throw new AbemaAccountError('REFUSED'); };
const limited = (): never => { throw new AbemaAccountError('REFUSED'); };

// Android's validAbemaCollectionContinuation: no control, format or surrogate characters.
export const validAbemaCollectionContinuation = (value: unknown): value is string => typeof value === 'string' &&
  value.length >= 1 && value.length <= 2048 && !/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/.test(value) && !/\p{Cf}/u.test(value);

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
export function abemaMyListUrl(next?: string): string {
  if (next !== undefined && !validAbemaCollectionContinuation(next)) invalid();
  return `${ABEMA_SERVICE_ORIGIN}/v1/mylist?limit=20&order=updated_at_desc&withDataSet=true&include=liveEvent` +
    (next === undefined ? '' : `&next=${formEncode(next)}`);
}

// Android's safeMyListTitle.
export function safeMyListTitle(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 160 && value.trim() !== '' &&
    !/[\p{Cc}\p{Cf}]/u.test(value) && !/(?:[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff])/.test(value);
}

interface MyListType { wire: string; array: string; kind: string; intent: AbemaMyListIntent; maxId: number }
const TYPES: readonly MyListType[] = [
  { wire: 'CONTENT_TYPE_PROGRAM', array: 'programs', kind: 'episode', intent: 'VIDEO', maxId: 128 },
  { wire: 'CONTENT_TYPE_SERIES', array: 'series', kind: 'series', intent: 'COLLECTION', maxId: 128 },
  { wire: 'CONTENT_TYPE_SLOT', array: 'slots', kind: 'slot', intent: 'BROADCAST', maxId: 64 },
  { wire: 'CONTENT_TYPE_SLOT_GROUP', array: 'slotGroups', kind: 'slot_group', intent: 'COLLECTION', maxId: 128 },
  { wire: 'CONTENT_TYPE_LIVE_EVENT', array: 'liveEvents', kind: 'live_event', intent: 'BROADCAST', maxId: 128 },
];
function myListId(value: AccountJson | undefined, maximum: number): string {
  return typeof value === 'string' && value.length >= 1 && value.length <= maximum && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value) ? value : invalid();
}
const object = (value: AccountJson | undefined) => value instanceof Map ? value : invalid();

// Android's parseAbemaMyListResponse: references join their dataset rows by
// type and exact id. A missing join fails the page rather than guessing a
// title or reporting an apparently empty collection. Only the public
// identity and title survive; availability stays unknown.
export function parseAbemaMyList(body: string): AbemaMyListPage {
  if (body.length > ABEMA_MY_LIST_RESPONSE_LIMIT || Buffer.byteLength(body, 'utf8') > ABEMA_MY_LIST_RESPONSE_LIMIT) limited();
  const root = accountJsonObject(body, ABEMA_MY_LIST_RESPONSE_LIMIT, MY_LIST_JSON);
  const references = root.get('mylist');
  if (!Array.isArray(references)) return invalid();
  if (references.length > ABEMA_MY_LIST_PAGE_LIMIT) limited();
  const rawDataset = root.get('dataSet');
  const dataset = rawDataset === undefined || rawDataset === null ? (references.length === 0 ? new Map<string, AccountJson>() : invalid()) : object(rawDataset);
  const joins = new Map<string, Map<string, AbemaMyListEntry>>();
  let count = 0;
  for (const type of TYPES) {
    const array = dataset.has(type.array) ? dataset.get(type.array) : [];
    if (!Array.isArray(array)) return invalid();
    count += array.length;
    if (count > 500) limited();
    const items = new Map<string, AbemaMyListEntry>();
    for (const raw of array) {
      const item = object(raw);
      const id = myListId(item.get('id'), type.maxId);
      const title = item.get('title');
      if (!safeMyListTitle(title)) return invalid();
      const identity = type.kind === 'slot' ? `${myListId(item.get('channelId'), 64)}/${id}` : id;
      if (items.has(id)) invalid();
      items.set(id, { resource: { kind: type.kind, identity, intent: type.intent }, title: title.trim(), availability: 'UNKNOWN' });
    }
    joins.set(type.wire, items);
  }
  const entries = new Map<string, AbemaMyListEntry>();
  for (const raw of references) {
    const reference = object(raw);
    const wire = reference.get('contentType');
    const type = TYPES.find(candidate => candidate.wire === wire) ?? invalid();
    const id = myListId(reference.get('contentId'), type.maxId);
    if (reference.has('slotGroupId')) {
      const group = reference.get('slotGroupId');
      if (typeof group !== 'string') invalid();
      else if (group !== '') myListId(group, 128);
    }
    if (reference.has('slotIds')) {
      const ids = reference.get('slotIds');
      if (!Array.isArray(ids)) return invalid();
      if (ids.length > 500) limited();
      for (const slot of ids) myListId(slot, 64);
    }
    const entry = joins.get(type.wire)?.get(id) ?? invalid();
    const key = `${entry.resource.kind}\n${entry.resource.identity}\n${entry.resource.intent}`;
    if (!entries.has(key)) entries.set(key, entry);
  }
  let next: string | undefined;
  const paging = root.get('paging');
  if (paging !== undefined && paging !== null) {
    const value = object(paging);
    if (value.has('next')) {
      const raw = value.get('next');
      if (typeof raw !== 'string') invalid();
      else if (raw !== '') next = validAbemaCollectionContinuation(raw) ? raw : invalid();
    }
  }
  return { entries: [...entries.values()].map(entry => structuredClone(entry)), ...(next === undefined ? {} : { next }) };
}

// Android's myListJsonContentType (AbemaMyListHttpTransport.kt): JSON with
// at most a UTF-8 charset, which may also be written `utf8`, quoted or not.
// The account checks keep their own, narrower rule (accountJsonContentType).
export function myListJsonContentType(value: string | undefined): boolean {
  if (value === undefined || value.length > 128) return false;
  const parts = value.split(';');
  if (parts.length > 2 || parts[0].trim().toLowerCase() !== 'application/json') return false;
  if (parts.length === 1) return true;
  const charset = parts[1].split('=');
  return charset.length === 2 && charset[0].trim().toLowerCase() === 'charset' &&
    ['utf-8', 'utf8', '"utf-8"', '"utf8"'].includes(charset[1].trim().toLowerCase());
}
// What the My List request accepts: Android's size limit and content type.
export const ABEMA_MY_LIST_RESPONSE = { limit: ABEMA_MY_LIST_RESPONSE_LIMIT, contentType: myListJsonContentType } as const;

const DAY_MS = 86_400_000;
const RFC_1123 = /^(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), )?\d{1,2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}(?::\d{2})? (?:GMT|[+-]\d{4})$/;
// Android's retryDeadline then AbemaAccountCollectionsCatalog's boundedRetry:
// a Retry-After in seconds (at most a day) or an RFC 1123 date, kept within
// the next day; without one, a minute.
export function abemaMyListRetryAt(header: string | undefined, nowMs: number): number {
  const now = Math.max(0, nowMs), maximum = now + DAY_MS;
  const value = header !== undefined && header.length <= 128 ? header.trim() : '';
  let at: number | undefined;
  if (/^[0-9]{1,19}$/.test(value)) at = now + Number(BigInt(value) > 86_400n ? 86_400n : BigInt(value)) * 1000;
  else if (RFC_1123.test(value)) { const parsed = Date.parse(value); if (Number.isFinite(parsed)) at = parsed; }
  return Math.min(maximum, Math.max(now, at ?? now + 60_000));
}
