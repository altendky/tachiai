// Pure ABEMA account rules for the desktop sign-in window (#882), ported from
// Android (provider/abema/account/AbemaAccountAuthorization.kt and
// AbemaApprovalBrowserPolicy.kt). Nothing here imports Electron, so the same
// rules are unit-tested directly. No value handled here is ever logged.

export type AbemaAccountFailure = 'REFUSED' | 'NOT_VERIFIED' | 'TEMPORARY' | 'TIME_LIMIT_REACHED' | 'EXPIRED' | 'CANCELLED' | 'STORAGE_FAILED';
export class AbemaAccountError extends Error {
  constructor(readonly category: AbemaAccountFailure) { super(category); }
}
const refused = (): never => { throw new AbemaAccountError('REFUSED'); };

export const accountId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(value);
export const accountToken = (value: unknown): value is string => typeof value === 'string' && value.length >= 1 && value.length <= 6144 &&
  /^[\x21-\x7e]+$/.test(value);

// The account a bearer belongs to and when it stops working. Main-process only.
export interface AbemaAccountGrant { userId: string; bearer: string; expiresAtMs: number }

// Provider JSON is fully checked before projection, including ignored fields.
// Duplicate keys, relaxed syntax, invalid Unicode and trailing input are
// refused. Objects are Maps; integers that fit a signed 64-bit value are
// bigints and other numbers finite doubles, as Kotlin's Long and Double.
export type AccountJson = null | boolean | string | number | bigint | AccountJson[] | Map<string, AccountJson>;
const LONG_MIN = -(2n ** 63n), LONG_MAX = 2n ** 63n - 1n;

// The account responses' bounds; My list uses Android's collection preflight's.
export interface AccountJsonBounds { depth: number; nodes: number; array: number }
const ACCOUNT_JSON_BOUNDS: AccountJsonBounds = { depth: 16, nodes: 4096, array: 1000 };
export function accountJsonObject(text: string, limit: number, bounds: AccountJsonBounds = ACCOUNT_JSON_BOUNDS): Map<string, AccountJson> {
  if (text.length > limit || Buffer.byteLength(text, 'utf8') > limit) refused();
  let at = 0, nodes = 0;
  const peek = () => text[at];
  const take = (c: string) => { if (text[at] === c) { at++; return true; } return false; };
  const space = () => { while (text[at] === ' ' || text[at] === '\t' || text[at] === '\r' || text[at] === '\n') at++; };
  const digit = (c: string | undefined) => c !== undefined && c >= '0' && c <= '9';
  const digits = () => { if (!digit(peek())) refused(); while (digit(peek())) at++; };
  const literal = (word: string, value: AccountJson) => { if (!text.startsWith(word, at)) refused(); at += word.length; return value; };
  const string = (): string => {
    if (!take('"')) refused();
    let out = '';
    while (at < text.length) {
      const c = text[at++];
      if (c === '"') {
        for (let i = 0; i < out.length;) {
          const current = out.charCodeAt(i++);
          if (current >= 0xd800 && current <= 0xdbff) {
            const next = i < out.length ? out.charCodeAt(i++) : -1;
            if (next < 0xdc00 || next > 0xdfff) refused();
          } else if (current >= 0xdc00 && current <= 0xdfff) refused();
        }
        return out;
      }
      if (c.charCodeAt(0) < 32) refused();
      if (c !== '\\') { out += c; continue; }
      const escape = text[at++];
      switch (escape) {
        case '"': case '\\': case '/': out += escape; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case 'n': out += '\n'; break;
        case 'r': out += '\r'; break;
        case 't': out += '\t'; break;
        case 'u': {
          const hex = text.slice(at, at + 4);
          if (!/^[0-9A-Fa-f]{4}$/.test(hex)) refused();
          out += String.fromCharCode(parseInt(hex, 16)); at += 4; break;
        }
        default: refused();
      }
    }
    return refused();
  };
  const value = (depth: number): AccountJson => {
    if (depth > bounds.depth || ++nodes > bounds.nodes) refused();
    space();
    const c = peek();
    if (c === '{') {
      at++; space();
      const result = new Map<string, AccountJson>();
      if (!take('}')) for (;;) {
        space(); const key = string(); if (result.has(key)) refused();
        space(); if (!take(':')) refused(); result.set(key, value(depth + 1)); space();
        if (take('}')) break; if (!take(',')) refused();
      }
      return result;
    }
    if (c === '[') {
      at++; space();
      const result: AccountJson[] = [];
      if (!take(']')) for (;;) {
        if (result.length >= bounds.array) refused(); result.push(value(depth + 1)); space();
        if (take(']')) break; if (!take(',')) refused();
      }
      return result;
    }
    if (c === '"') return string();
    if (c === 't') return literal('true', true);
    if (c === 'f') return literal('false', false);
    if (c === 'n') return literal('null', null);
    if (c === '-' || digit(c)) {
      const start = at; take('-');
      if (!take('0')) { if (!digit(peek()) || peek() === '0') refused(); while (digit(peek())) at++; }
      let integral = true;
      if (take('.')) { integral = false; digits(); }
      if (take('e') || take('E')) { integral = false; if (!take('+')) take('-'); digits(); }
      const token = text.slice(start, at);
      if (integral) { const whole = BigInt(token); if (whole >= LONG_MIN && whole <= LONG_MAX) return whole; }
      const number = Number(token);
      return Number.isFinite(number) ? number : refused();
    }
    return refused();
  };
  const result = value(0);
  space();
  if (at !== text.length || !(result instanceof Map)) refused();
  return result as Map<string, AccountJson>;
}

// Malformed or overlong UTF-8 is refused rather than replaced.
export function strictAccountUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

const JWT_PART = /^[A-Za-z0-9_-]+$/;
// A Java URL decoder refuses one leftover character; Node would drop it.
function base64Url(part: string): Uint8Array {
  if (!JWT_PART.test(part) || part.length % 4 === 1) refused();
  return Buffer.from(part, 'base64url');
}
function claims(token: string): Map<string, AccountJson> {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(part => !JWT_PART.test(part))) refused();
  try { return accountJsonObject(strictAccountUtf8(base64Url(parts[1])), 8192); }
  catch { return refused(); }
}

// TLS issuance and an authenticated profile agreement establish acceptance;
// decoding the JWT supplies only bounded consistency and expiry data, never a
// claim that this client verified a provider signature.
const MAXIMUM_EXPIRY_SECONDS = BigInt(Math.floor(Number.MAX_SAFE_INTEGER / 1000));
export function decodedAbemaGrant(token: string, expectedId: string, nowMs: number): AbemaAccountGrant {
  if (!accountToken(token) || !accountId(expectedId) || !Number.isFinite(nowMs) || nowMs < 0) refused();
  const values = claims(token);
  if (values.get('sub') !== expectedId) refused();
  const expiry = values.get('exp');
  if (typeof expiry !== 'bigint') return refused();
  if (expiry <= 0n || expiry > MAXIMUM_EXPIRY_SECONDS || Number(expiry) * 1000 <= nowMs) throw new AbemaAccountError('EXPIRED');
  return { userId: expectedId, bearer: token, expiresAtMs: Number(expiry) * 1000 };
}

// The playback device id ABEMA's web runtime takes from the JWT's dev claim.
// Account playback is not wired yet; this only checks the grant's shape.
export function abemaGrantDeviceId(grant: AbemaAccountGrant, nowMs: number): string {
  if (decodedAbemaGrant(grant.bearer, grant.userId, nowMs).expiresAtMs !== grant.expiresAtMs) refused();
  const device = claims(grant.bearer).get('dev');
  if (typeof device !== 'string' || device.length < 1 || device.length > 256 || !/^[\x21-\x7e]+$/.test(device)) return refused();
  return device;
}

export const ABEMA_SERVICE_ORIGIN = 'https://api.p-c3-e.abema-tv.com';
export const ABEMA_ACCOUNT_START = 'https://abema.tv/account';
export const abemaProfileUrl = (id: string) => { if (!accountId(id)) refused(); return `${ABEMA_SERVICE_ORIGIN}/v1/users/${id}`; };
export const abemaEmailUrl = (id: string) => `${abemaProfileUrl(id)}/email`;

// Only the browser's own first-party GET header is eligible. No login bodies,
// passwords, passcodes, cookies or browser storage are inspected.
const EMAIL_REGISTRATION = /^https:\/\/api\.p-c3-e\.abema-tv\.com\/v1\/users\/([A-Za-z0-9_-]{1,256})\/email$/;
export const abemaEmailRegistrationId = (url: string): string | undefined => EMAIL_REGISTRATION.exec(url)?.[1];
// The Electron request filter for that one URL shape; the regex decides.
export const ABEMA_EMAIL_FILTER = `${ABEMA_SERVICE_ORIGIN}/v1/users/*`;

const headerValues = (headers: Record<string, string>, name: string) =>
  Object.entries(headers).filter(([key]) => key.toLowerCase() === name).map(([, value]) => value);

export function parseAbemaEmailCandidate(url: string, method: string, headers: Record<string, string>, nowMs: number): AbemaAccountGrant | undefined {
  if (method !== 'GET') return undefined;
  const id = abemaEmailRegistrationId(url);
  if (id === undefined) return undefined;
  const authorization = headerValues(headers, 'authorization');
  if (authorization.length !== 1) return undefined;
  const value = authorization[0];
  if (typeof value !== 'string' || value.length < 8 || value.length > 6151 || value.slice(0, 7).toLowerCase() !== 'bearer ') return undefined;
  try { return decodedAbemaGrant(value.slice(7), id, nowMs); } catch { return undefined; }
}

// Android admits the request when at most one Origin is present and it is
// ABEMA's own page. Electron also reports the request's initiator, which must
// be the same page when present.
export const ABEMA_PAGE_ORIGIN = 'https://abema.tv';
export function abemaEmailRequestFromPage(headers: Record<string, string>, initiatorOrigin: string | undefined): boolean {
  const origins = headerValues(headers, 'origin');
  return origins.length <= 1 && origins.every(origin => origin === ABEMA_PAGE_ORIGIN) &&
    (initiatorOrigin === undefined || initiatorOrigin === ABEMA_PAGE_ORIGIN);
}

export type AbemaProfileResult = { kind: 'identity'; id: string } | { kind: 'rejected' } | { kind: 'inconclusive' };
export type AbemaEmailResult = 'REGISTERED' | 'UNREGISTERED' | 'REJECTED' | 'INCONCLUSIVE';

export function parseAbemaAccountProfile(body: string): string {
  const profile = accountJsonObject(body, 65536).get('profile');
  if (!(profile instanceof Map)) return refused();
  const id = profile.get('userId');
  return accountId(id) ? id : refused();
}

// Registration status only: the email itself is neither returned nor kept.
export function parseAbemaAccountEmailRegistration(body: string): AbemaEmailResult {
  try {
    const value = accountJsonObject(body, 65536);
    if (!value.has('email') || [...value.keys()].some(key => key !== 'email' && key !== 'hasPassword') ||
      value.has('hasPassword') && typeof value.get('hasPassword') !== 'boolean') return 'INCONCLUSIVE';
    const email = value.get('email');
    if (email === null || email === '') return 'UNREGISTERED';
    if (typeof email === 'string') return email.length <= 320 && !/[\s\p{Cc}\p{Cf}]/u.test(email) ? 'REGISTERED' : 'INCONCLUSIVE';
    return 'INCONCLUSIVE';
  } catch { return 'INCONCLUSIVE'; }
}

// Android's response mapping (AbemaAccountTransport.kt). A body is read only
// for 200; its JSON is parsed by the functions above.
export function abemaProfileResult(status: number, body: string | undefined): AbemaProfileResult {
  if (status === 200) return { kind: 'identity', id: parseAbemaAccountProfile(body ?? refused()) };
  return status === 401 || status === 403 ? { kind: 'rejected' } : { kind: 'inconclusive' };
}
export function abemaEmailResult(status: number, body: string | undefined): AbemaEmailResult {
  if (status === 200) return parseAbemaAccountEmailRegistration(body ?? refused());
  return status === 401 || status === 403 ? 'REJECTED' : status === 404 ? 'UNREGISTERED' : 'INCONCLUSIVE';
}
export const ACCOUNT_RESPONSE_LIMIT = 65536;
export const accountJsonContentType = (value: string | undefined) => value !== undefined &&
  /^application\/json(?:\s*;\s*charset\s*=\s*(?:UTF-8|utf-8|"UTF-8"|"utf-8"))?$/i.test(value);

// The sign-in window's own host allowlist, separate from playback and guest
// rules. Top-level pages stay on ABEMA's account origins; provider-owned
// *.abema-tv.com resources and the two reviewed region resources load too.
export const ABEMA_REGION_HOSTS: readonly string[] = ['ds-glb-linear-abematv.akamaized.net', 'ds-linear-abematv.akamaized.net'];
const REGION_URLS = ABEMA_REGION_HOSTS.map(host => `https://${host}/region`);
const NAVIGATION_HOSTS: readonly string[] = ['abema.tv', 'auth.abema.tv'];
const RESOURCE_HOSTS: readonly string[] = [...NAVIGATION_HOSTS, ...ABEMA_REGION_HOSTS];
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const PROVIDER_SUFFIX = '.abema-tv.com';

function providerResourceHost(host: string): boolean {
  return host.length <= 253 && host.endsWith(PROVIDER_SUFFIX) &&
    host.slice(0, -PROVIDER_SUFFIX.length).split('.').every(label => label !== '' && DNS_LABEL.test(label));
}

// Only https on the default port, no user info, and text already in its
// canonical form (lowercase host, no dot segments, nothing a parser would
// change). Decoded text may not hide controls, format characters, backslashes
// or invalid UTF-8.
function allowed(text: string, hosts: readonly string[], providerResources: boolean): URL | undefined {
  if (typeof text !== 'string' || text.length < 1 || text.length > 8192 || !/^[\x21-\x7e]+$/.test(text) || text.includes('\\')) return undefined;
  let decoded: string;
  try { decoded = decodeURIComponent(text.replace(/\+/g, '%2B')); } catch { return undefined; }
  if (/[\p{Cc}\p{Cf}\\�]/u.test(decoded)) return undefined;
  let url: URL;
  try { url = new URL(text); } catch { return undefined; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.href !== text) return undefined;
  if (!hosts.includes(url.hostname) && !(providerResources && providerResourceHost(url.hostname))) return undefined;
  try { if (url.pathname.split('/').some(segment => { const part = decodeURIComponent(segment); return part === '.' || part === '..'; })) return undefined; }
  catch { return undefined; }
  return url;
}

export const abemaApprovalNavigationAllowed = (text: string) => allowed(text, NAVIGATION_HOSTS, false) !== undefined;
export function abemaApprovalResourceAllowed(text: string, method = 'GET'): boolean {
  const url = allowed(text, RESOURCE_HOSTS, true);
  return url !== undefined && (!ABEMA_REGION_HOSTS.includes(url.hostname) || method === 'GET' && REGION_URLS.includes(text));
}
// A main-frame request follows the navigation rule; everything else the
// resource rule.
export const abemaApprovalRequestAllowed = (text: string, method: string, mainFrame: boolean) =>
  mainFrame ? abemaApprovalNavigationAllowed(text) : abemaApprovalResourceAllowed(text, method);

// Android trusts the email request only while the main frame shows an
// allowed abema.tv page (not auth.abema.tv).
export function abemaTrustedEmailPage(text: string): boolean {
  if (!abemaApprovalNavigationAllowed(text)) return false;
  return new URL(text).hostname === 'abema.tv';
}

// Provider instance ids are lowercase UUIDs, as the app's setup stores them.
export const validAbemaInstanceId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
export const ABEMA_APPROVAL_PARTITION_PREFIX = 'persist:abema-approval-';
export function abemaApprovalPartition(instanceId: string): string {
  if (!validAbemaInstanceId(instanceId)) throw new AbemaAccountError('REFUSED');
  return ABEMA_APPROVAL_PARTITION_PREFIX + instanceId;
}

// Android's approval Activity and runtime texts (AbemaApprovalBrowserActivity.kt,
// AbemaApprovalBrowserRuntime.kt), unchanged.
export const APPROVAL_TEXT = {
  title: 'ABEMA sign-in',
  return: 'Return to Tachiai',
  preparing: 'Preparing ABEMA’s browser through the selected connection…',
  clearing: 'Clearing ABEMA’s remembered browser login…',
  instructions: 'If already signed in, stay on Account management and return to Tachiai. Otherwise choose Switch account → Email address and sign in, then return.',
  destination: 'This destination is unavailable in ABEMA account approval.',
  downloads: 'Downloads are unavailable in account approval.',
  network: 'ABEMA’s page could not be loaded through this route. Return to Tachiai to retry.',
  http: 'ABEMA returned an error page. Return to Tachiai to retry.',
  region: 'ABEMA rejected this route’s region. Return to Tachiai.',
  returning: 'Returning the protected ABEMA account connection…',
} as const;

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
