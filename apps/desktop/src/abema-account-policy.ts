// Pure ABEMA account rules for the desktop sign-in window (#882), ported from
// Android (provider/abema/account/AbemaAccountAuthorization.kt and
// AbemaApprovalBrowserPolicy.kt). Nothing here imports Electron, so the same
// rules are unit-tested directly. No value handled here is ever logged. The
// shared core (#991) reads ABEMA's bearer claims and account answers, as on
// Android; the functions taking `core` pass bearers and bodies to it and keep
// the rest of the flow here.
import type { TachiaiCore } from './core.js';
import type {
  AbemaAccountCheck, AbemaAccountProfile, AbemaApprovalLine, Text,
} from '../../../build/core/node/tachiai_core_web.js';

export type AbemaAccountFailure = 'REFUSED' | 'NOT_VERIFIED' | 'TEMPORARY' | 'TIME_LIMIT_REACHED' | 'EXPIRED' | 'CANCELLED' | 'STORAGE_FAILED';
export class AbemaAccountError extends Error {
  constructor(readonly category: AbemaAccountFailure) { super(category); }
}
const refused = (): never => { throw new AbemaAccountError('REFUSED'); };

// The core's value checks (#1374): a user ID, and a saved account's bearer.
export type AbemaAccountValueCore = Pick<TachiaiCore, 'abemaAccountValueValid'>;
export const accountId = (core: AbemaAccountValueCore, value: unknown): value is string =>
  typeof value === 'string' && core.abemaAccountValueValid('userId', value);
export const accountToken = (core: AbemaAccountValueCore, value: unknown): value is string =>
  typeof value === 'string' && core.abemaAccountValueValid('bearer', value);

// The account a bearer belongs to and when it stops working. Main-process only.
export interface AbemaAccountGrant { userId: string; bearer: string; expiresAtMs: number }

// The core functions the account rules use.
export type AbemaAccountCore = Pick<TachiaiCore, 'abemaAccountContentType' | 'abemaBearerDeviceId' | 'abemaBearerExpiryMs' |
  'abemaEmailRegistration' | 'abemaProfileAnswer' | 'abemaProfileUserId' | 'abemaAccountValueValid' | 'abemaAccountBytes' |
  'abemaAccountProfileCheck' | 'abemaAccountEmailCheck' | 'abemaAccountCheckFailure' | 'abemaRequestUrl' | AbemaApprovalCoreFunction>;
// The core functions the sign-in window's rules use (#991).
export type AbemaApprovalCoreFunction = 'abemaApprovalPolicy' | 'abemaApprovalNavigationAllowed' | 'abemaApprovalResourceAllowed' |
  'abemaApprovalRequestAllowed' | 'abemaApprovalTrustedEmailPage' | 'abemaEmailRegistrationId' | 'revealAbemaEmailCandidateBearer' |
  'abemaEmailRequestOriginsAllowed' | 'abemaApprovalRegionRequestAllowed' | 'abemaApprovalRegionReply' | 'abemaApprovalText';
export type AbemaApprovalCore = Pick<TachiaiCore, AbemaApprovalCoreFunction>;

// The core's refusal as this flow's; nothing from the value is carried.
function accountCore<T>(read: () => T): T {
  try { return read(); } catch (error) {
    const kind = (error as { detail?: { kind?: unknown } } | undefined)?.detail?.kind;
    throw new AbemaAccountError(kind === 'expired' ? 'EXPIRED' : 'REFUSED');
  }
}

// Malformed or overlong UTF-8 is refused rather than replaced.
export function strictAccountUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

// TLS issuance and an authenticated profile agreement establish acceptance;
// decoding the JWT supplies only bounded consistency and expiry data, never a
// claim that this client verified a provider signature.
export function decodedAbemaGrant(core: AbemaAccountCore, token: string, expectedId: string, nowMs: number): AbemaAccountGrant {
  if (!Number.isSafeInteger(nowMs)) refused();
  const expiresAtMs = accountCore(() => core.abemaBearerExpiryMs(token, expectedId, nowMs));
  return { userId: expectedId, bearer: token, expiresAtMs };
}

// The playback device id ABEMA's web runtime takes from the JWT's dev claim.
// Account playback is not wired yet; this only checks the grant's shape.
export function abemaGrantDeviceId(core: AbemaAccountCore, grant: AbemaAccountGrant, nowMs: number): string {
  if (!Number.isSafeInteger(nowMs) || !Number.isSafeInteger(grant.expiresAtMs)) refused();
  return accountCore(() => core.abemaBearerDeviceId(grant.bearer, grant.userId, grant.expiresAtMs, nowMs));
}

export const ABEMA_SERVICE_ORIGIN = 'https://api.p-c3-e.abema-tv.com';
export const ABEMA_ACCOUNT_START = 'https://abema.tv/account';
// The account's profile and email registration, in the core's request grammar (#1374).
export const abemaProfileUrl = (core: AbemaAccountCore, userId: string) => core.abemaRequestUrl({ kind: 'profile', userId }) ?? refused();
export const abemaEmailUrl = (core: AbemaAccountCore, userId: string) => core.abemaRequestUrl({ kind: 'email', userId }) ?? refused();

// Only the browser's own first-party GET header is eligible. No login bodies,
// passwords, passcodes, cookies or browser storage are inspected. The core
// matches the URL and the header's shape.
export const abemaEmailRegistrationId = (core: AbemaApprovalCore, url: string): string | undefined =>
  core.abemaEmailRegistrationId(url) ?? undefined;
// The Electron request filter for that one URL shape; the regex decides.
export const ABEMA_EMAIL_FILTER = `${ABEMA_SERVICE_ORIGIN}/v1/users/*`;

const headerValues = (headers: Record<string, string>, name: string) =>
  Object.entries(headers).filter(([key]) => key.toLowerCase() === name).map(([, value]) => value);

export function parseAbemaEmailCandidate(core: AbemaAccountCore, url: string, method: string, headers: Record<string, string>,
  nowMs: number): AbemaAccountGrant | undefined {
  const id = abemaEmailRegistrationId(core, url);
  if (id === undefined) return undefined;
  const authorizations = headerValues(headers, 'authorization');
  if (authorizations.some(value => typeof value !== 'string')) return undefined;
  const bearer = core.revealAbemaEmailCandidateBearer(url, method, authorizations);
  if (bearer === undefined || bearer === null) return undefined;
  try { return decodedAbemaGrant(core, bearer, id, nowMs); } catch { return undefined; }
}

// Android admits the request when at most one Origin is present and it is
// ABEMA's own page. Electron also reports the request's initiator, which must
// be the same page when present.
export const ABEMA_PAGE_ORIGIN = 'https://abema.tv';
export function abemaEmailRequestFromPage(core: AbemaApprovalCore, headers: Record<string, string>, initiatorOrigin: string | undefined): boolean {
  return core.abemaEmailRequestOriginsAllowed(headerValues(headers, 'origin')) &&
    (initiatorOrigin === undefined || initiatorOrigin === core.abemaApprovalPolicy().pageOrigin);
}

export type AbemaProfileResult = AbemaAccountProfile;
export type AbemaEmailResult = 'REGISTERED' | 'UNREGISTERED' | 'REJECTED' | 'INCONCLUSIVE';

// The profile's user ID (Android's parseAbemaAccountProfile).
export function parseAbemaAccountProfile(core: AbemaAccountCore, body: string): string {
  return accountCore(() => core.abemaProfileUserId(body));
}

// Android's response mapping (AbemaAccountTransport.kt), through the core. A
// body is read only for 200. Registration status only: the email itself is
// neither returned nor kept.
export function abemaProfileResult(core: AbemaAccountCore, status: number, body: string | undefined): AbemaProfileResult {
  switch (core.abemaProfileAnswer(status)) {
    case 'read': return { kind: 'identity', userId: parseAbemaAccountProfile(core, body ?? refused()) };
    case 'rejected': return { kind: 'rejected' };
    default: return { kind: 'inconclusive' };
  }
}
const EMAIL_RESULTS = { registered: 'REGISTERED', unregistered: 'UNREGISTERED', rejected: 'REJECTED', inconclusive: 'INCONCLUSIVE' } as const;
export function abemaEmailResult(core: AbemaAccountCore, status: number, body?: string): AbemaEmailResult {
  return EMAIL_RESULTS[accountCore(() => core.abemaEmailRegistration(status, status === 200 ? body : undefined))];
}

// The core's account check (#1374): the profile must name the account (and
// not the guest), then the account must have an email registered.
const REGISTRATIONS = { REGISTERED: 'registered', UNREGISTERED: 'unregistered', REJECTED: 'rejected', INCONCLUSIVE: 'inconclusive' } as const;
export const abemaProfileCheck = (core: AbemaAccountCore, profile: AbemaProfileResult, userId: string, guestId?: string): AbemaAccountCheck =>
  core.abemaAccountProfileCheck(profile, userId, guestId);
export const abemaEmailCheck = (core: AbemaAccountCore, email: AbemaEmailResult): AbemaAccountCheck =>
  core.abemaAccountEmailCheck(REGISTRATIONS[email]);
// Throws the action's failure for a failed step: an inconclusive answer is
// temporary when inconclusiveTemporary (checking a saved account), otherwise
// refused, as every other failed step is.
export function requireVerified(core: AbemaAccountCore, check: AbemaAccountCheck, inconclusiveTemporary = true): void {
  const failure = core.abemaAccountCheckFailure(check, inconclusiveTemporary);
  if (failure === null || failure === undefined) return;
  // The core fails a check step only as temporary or refused.
  throw new AbemaAccountError(failure === 'temporary' ? 'TEMPORARY' : 'REFUSED');
}
// The longest account answer read (the core's, as Android's).
export const accountResponseLimit = (core: AbemaAccountCore) => core.abemaAccountBytes().responseBytes;
export const accountJsonContentType = (core: AbemaAccountCore, value: string | undefined) => core.abemaAccountContentType(value);

// The sign-in window's own host allowlist, separate from playback and guest
// rules, in the core as Android reads it (#991): top-level pages stay on
// ABEMA's account origins; provider-owned *.abema-tv.com resources and the
// two reviewed region resources load too. Only canonical https text is
// accepted (an explicit :443 included, as on Android); see the core's vectors.
export const abemaApprovalNavigationAllowed = (core: AbemaApprovalCore, text: string) =>
  typeof text === 'string' && core.abemaApprovalNavigationAllowed(text);
export const abemaApprovalResourceAllowed = (core: AbemaApprovalCore, text: string, method = 'GET') =>
  typeof text === 'string' && typeof method === 'string' && core.abemaApprovalResourceAllowed(text, method);
// A main-frame request follows the navigation rule; everything else the
// resource rule.
export const abemaApprovalRequestAllowed = (core: AbemaApprovalCore, text: string, method: string, mainFrame: boolean) =>
  typeof text === 'string' && typeof method === 'string' && core.abemaApprovalRequestAllowed(text, method, mainFrame);

// Android trusts the email request only while the main frame shows an
// allowed abema.tv page (not auth.abema.tv).
export const abemaTrustedEmailPage = (core: AbemaApprovalCore, text: string) =>
  typeof text === 'string' && core.abemaApprovalTrustedEmailPage(text);

// Provider instance ids are lowercase UUIDs, as the app's setup stores them.
export const validAbemaInstanceId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
export const ABEMA_APPROVAL_PARTITION_PREFIX = 'persist:abema-approval-';
export function abemaApprovalPartition(instanceId: string): string {
  if (!validAbemaInstanceId(instanceId)) throw new AbemaAccountError('REFUSED');
  return ABEMA_APPROVAL_PARTITION_PREFIX + instanceId;
}

// Android's approval Activity and runtime texts (AbemaApprovalBrowserActivity.kt,
// AbemaApprovalBrowserRuntime.kt), in the shared core's English (#991).
const APPROVAL_LINES = {
  title: 'title', return: 'return', preparing: 'preparing', clearing: 'clearing', instructions: 'instructions',
  destination: 'destination', downloads: 'downloads', network: 'network', http: 'http', region: 'region', returning: 'returning',
} as const satisfies Record<string, AbemaApprovalLine>;
export type ApprovalText = { readonly [key in keyof typeof APPROVAL_LINES]: string };
// The core's text for a line has no holes: it is English as written.
const literal = (text: Text) => text.parts.map(part => part.kind === 'literal' ? part.text : refused()).join('');
export function approvalText(core: Pick<TachiaiCore, 'abemaApprovalText'>): ApprovalText {
  return Object.freeze(Object.fromEntries(Object.entries(APPROVAL_LINES).map(([key, line]) => [key, literal(core.abemaApprovalText(line))]))) as ApprovalText;
}

// The sign-in window: wide enough for ABEMA's desktop site, at most 90% of
// the display's work area each way (never below its minimum), centred on it.
export const APPROVAL_WINDOW = { width: 1280, height: 900, minWidth: 360, minHeight: 480, workAreaShare: 0.9 } as const;
export interface ApprovalRectangle { x: number; y: number; width: number; height: number }
export function approvalWindowBounds(workArea: ApprovalRectangle): ApprovalRectangle {
  const side = (preferred: number, minimum: number, available: number) =>
    Math.max(minimum, Math.min(preferred, Math.floor(available * APPROVAL_WINDOW.workAreaShare)));
  const width = side(APPROVAL_WINDOW.width, APPROVAL_WINDOW.minWidth, workArea.width);
  const height = side(APPROVAL_WINDOW.height, APPROVAL_WINDOW.minHeight, workArea.height);
  // A work area smaller than the minimum keeps the window's top left (its bar) on it.
  const x = workArea.x + Math.max(0, Math.round((workArea.width - width) / 2));
  const y = workArea.y + Math.max(0, Math.round((workArea.height - height) / 2));
  return { x, y, width, height };
}

// The sign-in window's bar, sized to its content as Android's heading and
// unlimited status line are: the height its page reports (CSS pixels, times
// its zoom), at least its 48 DIP heading and at most half the window, so
// ABEMA's page keeps the rest. Anything but a finite number keeps the heading.
export const APPROVAL_BAR_MIN_HEIGHT = 48;
export function approvalBarHeight(reported: unknown, zoom: number, windowHeight: number): number {
  const maximum = Math.max(APPROVAL_BAR_MIN_HEIGHT, Math.floor(windowHeight / 2));
  if (typeof reported !== 'number' || !Number.isFinite(reported) || !Number.isFinite(zoom) || zoom <= 0) return APPROVAL_BAR_MIN_HEIGHT;
  return Math.min(maximum, Math.max(APPROVAL_BAR_MIN_HEIGHT, Math.ceil(reported * zoom)));
}
