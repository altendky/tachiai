// The saved Twitch grant record, shared by the browser's IndexedDB store
// (twitch-app-account-store.ts) and the desktop main process's encrypted store
// (apps/desktop/src/twitch-account-store.ts): the shared model's Twitch grant
// document (#991), as Android keeps it, with each store's own write revision
// beside it. It imports only app-model.ts, so the desktop main process can
// compile it without the browser code; the model module is passed in.

import { canonicalUuid, wellFormed, type TachiaiModel, type UuidModel } from './app-model.js';

// Ids are the model's canonical UUIDs; nothing is one without the model.
export const validTwitchAppInstance = (model: UuidModel | undefined, value: unknown): value is string =>
  canonicalUuid(model, value) && value !== '00000000-0000-0000-0000-000000000001';
export const validTwitchAppRevision = (model: UuidModel | undefined, value: unknown): value is string => canonicalUuid(model, value);
export const accountRecord = (value: unknown, keys: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value)) && Reflect.ownKeys(value).every(key => typeof key === 'string') &&
  Reflect.ownKeys(value).sort().join(',') === [...keys].sort().join(',') &&
  Object.values(Object.getOwnPropertyDescriptors(value)).every(property => 'value' in property);
const storageError = () => Error('Twitch account storage unavailable');
// A saved record, or a former one, that the model cannot read: kept on reads
// (#991 Q9), and replaced only by Connect or Forget.
export class TwitchAppRecordUnreadable extends Error { constructor() { super('Twitch account record unreadable'); } }

// The largest document, the model's (document_byte_limits).
type LimitModel = Pick<TachiaiModel, 'documentByteLimits'>;
export const twitchAppDocumentLimit = (model: LimitModel): number => model.documentByteLimits().twitchGrant;
// Private provider record: the model's document text and the store's write
// revision, which changes on every write (compare-and-set across tabs and
// windows). Never include it in app configuration, UI summaries,
// diagnostics or URLs.
export interface TwitchAppStoredDocument { revision: string; document: string }
export function validTwitchAppStoredDocument(model: (UuidModel & LimitModel) | undefined, value: unknown): value is TwitchAppStoredDocument {
  return accountRecord(value, ['revision', 'document']) && validTwitchAppRevision(model, value.revision) && typeof value.document === 'string' &&
    !!model && value.document.length <= twitchAppDocumentLimit(model) && wellFormed(value.document);
}
const text = (bytes: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
// The model's document text for a record handle, which it frees.
type TwitchGrantRecord = Parameters<TachiaiModel['twitchGrantToStorageBytes']>[0];
export function twitchAppDocumentText(record: TwitchGrantRecord, model: Pick<TachiaiModel, 'twitchGrantToStorageBytes'> & LimitModel): string {
  try {
    const value = text(model.twitchGrantToStorageBytes(record));
    if (new TextEncoder().encode(value).length > twitchAppDocumentLimit(model)) throw storageError();
    return value;
  } finally { record.free(); }
}
// A document the model reads for this instance, in its canonical form. A
// record of another client or a newer version is kept as it is (#991 Q9).
export function checkedTwitchAppDocument(model: TachiaiModel, document: unknown, instanceId: string): string {
  if (typeof document !== 'string' || document.length > twitchAppDocumentLimit(model) || !wellFormed(document) || !validTwitchAppInstance(model, instanceId))
    throw storageError();
  let canonical: string;
  try { canonical = twitchAppDocumentText(model.twitchGrantFromStorageBytes(new TextEncoder().encode(document), instanceId), model); }
  catch { throw storageError(); }
  if (canonical !== document) throw storageError();
  return document;
}
// A record the former web store wrote ({schema: 1, instanceId, revision,
// grant}), migrated by the model; a record it refuses throws and is kept.
export function migratedTwitchAppDocument(model: TachiaiModel, former: unknown, instanceId: string): string {
  if (!validTwitchAppInstance(model, instanceId)) throw storageError();
  let encoded: Uint8Array;
  try { encoded = new TextEncoder().encode(JSON.stringify(former)); } catch { throw storageError(); }
  try { return twitchAppDocumentText(model.migrateFromWebTwitchGrant(encoded, instanceId, crypto.randomUUID()), model); }
  catch { throw storageError(); }
}
// A former record with no grant: what Forget writes in a tab still running
// the former code.
export const formerTwitchAppForget = (model: UuidModel | undefined, value: unknown, instanceId: string): boolean =>
  accountRecord(value, ['schema', 'instanceId', 'revision', 'grant']) && value.schema === 1 && value.instanceId === instanceId &&
  validTwitchAppRevision(model, value.revision) && value.grant === null;
// The cleared record Forget writes, with a new generation.
export const clearedTwitchAppDocument = (model: TachiaiModel, instanceId: string): string =>
  twitchAppDocumentText(model.twitchGrantCleared(instanceId, crypto.randomUUID()), model);
// The record Forget writes over a readable one: cleared, but keeping the
// replaced pair's access token until its revocation was attempted (decision
// Q4), so an interrupted Forget leaves it for the next Connect or Forget, as
// on Android. Over a record the model refuses, a cleared one.
export function forgottenTwitchAppDocument(model: TachiaiModel, instanceId: string, document: string | undefined): string {
  if (document !== undefined) {
    let record: TwitchGrantRecord | undefined;
    try {
      record = model.twitchGrantFromStorageBytes(new TextEncoder().encode(document), instanceId);
      return twitchAppDocumentText(model.twitchGrantForget(record, crypto.randomUUID()), model);
    } catch { /* Nothing in it can be kept. */ }
    finally { record?.free(); }
  }
  return clearedTwitchAppDocument(model, instanceId);
}
