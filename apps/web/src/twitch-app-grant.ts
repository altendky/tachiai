// The saved Twitch grant record and its validation, shared by the browser's
// IndexedDB store (twitch-app-account-store.ts) and the desktop main process's
// encrypted store (apps/desktop/src/twitch-account-store.ts). No imports, so
// the desktop main process can compile it without the browser code.

// The shared core's client and scope (twitch_account_policy, #991), copied
// here for the record check; scripts/tests/web-model-differential.test.mjs
// keeps them equal.
export const TWITCH_PROOF_CLIENT = 'ue6666qo983tsx6so1t0vnawi233wa'; // gitleaks:allow public client identifier
export const TWITCH_PROOF_SCOPE = 'user:read:follows';

export const TWITCH_APP_LIFETIME_LIMIT_MS = 2147483647 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const validTwitchAppInstance = (value: unknown): value is string => typeof value === 'string' &&
  UUID.test(value) && value !== '00000000-0000-0000-0000-000000000001';
export const validTwitchAppRevision = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
export const validTwitchAppAccess = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9._~+/=-]{1,2048}$/.test(value);
export const validTwitchAppRefresh = (value: unknown): value is string => typeof value === 'string' && /^[\x21-\x7e]{1,2048}$/.test(value);
export const validTwitchAppUser = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
export const validTwitchAppLogin = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9_]{1,64}$/.test(value);
export const accountRecord = (value: unknown, keys: string[]): value is Record<string, unknown> => !!value && typeof value === 'object' &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value)) && Reflect.ownKeys(value).every(key => typeof key === 'string') &&
  Reflect.ownKeys(value).sort().join(',') === [...keys].sort().join(',') &&
  Object.values(Object.getOwnPropertyDescriptors(value)).every(property => 'value' in property);
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const storageError = () => Error('Twitch account storage unavailable');

// Private provider record. Never include it in app configuration, UI summaries,
// diagnostics or URLs.
export interface TwitchAppGrant {
  clientId: string;
  userId: string;
  login: string | null;
  scopes: string[];
  accessToken: string;
  refreshToken: string;
  retiringAccessToken: string | null;
  savedAtMs: number;
  validatedAtMs: number;
  // Only Twitch bounds a grant's lifetime; null when it states none (2026-12-02).
  providerExpiresAtMs: number | null;
  // Durable marker written before a single-use refresh request. A record left
  // with it (lost response, closed page, rejected refresh) needs reconnecting.
  refreshing?: true;
}
export interface TwitchAppStoredAccount { schema: 1; instanceId: string; revision: string; grant: TwitchAppGrant | null }
const grantKeys = ['clientId', 'userId', 'login', 'scopes', 'accessToken', 'refreshToken', 'retiringAccessToken', 'savedAtMs', 'validatedAtMs',
  'providerExpiresAtMs'];
// Records saved before 2026-12-02 also carry Tachiai's former seven-day local
// retention deadline. It no longer bounds access and is dropped when read.
const legacyGrantKeys = [...grantKeys, 'retentionUntilMs'];
const refreshingGrantKeys = [...grantKeys, 'refreshing'];
export function validateTwitchAppGrant(value: unknown): TwitchAppGrant {
  const legacy = accountRecord(value, legacyGrantKeys), refreshing = accountRecord(value, refreshingGrantKeys);
  if (!legacy && !refreshing && !accountRecord(value, grantKeys) || legacy && !integer(value.retentionUntilMs) || refreshing && value.refreshing !== true ||
    value.clientId !== TWITCH_PROOF_CLIENT || !validTwitchAppUser(value.userId) ||
    value.login !== null && !validTwitchAppLogin(value.login) || !validTwitchAppAccess(value.accessToken) || !validTwitchAppRefresh(value.refreshToken) ||
    value.retiringAccessToken !== null && (!validTwitchAppAccess(value.retiringAccessToken) || value.retiringAccessToken === value.accessToken) ||
    !Array.isArray(value.scopes) || Object.getPrototypeOf(value.scopes) !== Array.prototype || value.scopes.length !== 1 || value.scopes[0] !== TWITCH_PROOF_SCOPE || Reflect.ownKeys(value.scopes).length !== 2 ||
    Object.values(Object.getOwnPropertyDescriptors(value.scopes)).some(property => !('value' in property)) ||
    !integer(value.savedAtMs) || !integer(value.validatedAtMs) || value.validatedAtMs < value.savedAtMs ||
    value.providerExpiresAtMs !== null && (!integer(value.providerExpiresAtMs) || value.providerExpiresAtMs <= value.savedAtMs)) throw storageError();
  const grant = structuredClone(value) as Record<string, unknown>;
  delete grant.retentionUntilMs;
  return grant as unknown as TwitchAppGrant;
}
export function validateTwitchAppStored(value: unknown, instanceId: string): TwitchAppStoredAccount {
  if (!validTwitchAppInstance(instanceId) || !accountRecord(value, ['schema', 'instanceId', 'revision', 'grant']) || value.schema !== 1 ||
    value.instanceId !== instanceId || !validTwitchAppRevision(value.revision)) throw storageError();
  return { schema: 1, instanceId, revision: value.revision, grant: value.grant === null ? null : validateTwitchAppGrant(value.grant) };
}
