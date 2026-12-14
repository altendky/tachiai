import { admittedTwitchApi, createClosedBrowserFetch } from './twitch-transport';
import type { TwitchMediaDiagnostic } from './twitch-media-diagnostic';
import { wellFormed } from './app-model';
import type { TwitchCodeField, TwitchFieldMatch, TwitchNumberField,
  TwitchOauthEndpoint } from '../../../build/core/web/tachiai_core_web.js';

// Opt-in, memory-only provider diagnostic. No browser/account persistence API.
export const TWITCH_CASES = {
  'live:virtualjapan': { kind: 'live', resource: 'virtualjapan' },
  'replay:2080217716': { kind: 'replay', resource: '2080217716' },
} as const;
export type TwitchCase = keyof typeof TWITCH_CASES;
export type TwitchManifestEndpoint = 'v2' | 'unversioned-live';
export function isTwitchCase(value: string): value is TwitchCase {
  return Object.hasOwn(TWITCH_CASES, value);
}
const refused = () => new Error('Twitch diagnostic refused');
const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw refused();
  return value as Record<string, unknown>;
};

type TwitchCore = typeof import('../../../build/core/web/tachiai_core_web.js');
// The shared core's media admission (#1372), as Android's: the ttvnw.net and
// twitchcdn.net families over https without user information, fragment or a
// port but 443. The binding would replace a lone surrogate, so such text is
// refused here.
export type TwitchMediaCore = Pick<TwitchCore, 'twitchMediaAdmitted' | 'twitchReplayMediaAdmitted' | 'twitchReplayPlaces' |
  'twitchApiRequestAdmitted'>;
export function allowedTwitchMedia(core: TwitchMediaCore, raw: string, replay: boolean): boolean {
  try { return wellFormed(raw) && core.twitchMediaAdmitted(replay ? 'replay' : 'live', raw); } catch { return false; }
}

// What one feed may request: a live feed the rule above; a replay also the
// storage directories its own playlists named (#1658), so each playlist's
// text must be read here before the player loads what it names. One for each
// feed and player, never shared.
export class TwitchMediaScope {
  private places: string[] = [];
  constructor(private readonly core: TwitchMediaCore, private readonly replay: boolean) {}
  admits(raw: string): boolean {
    if (!this.replay) return allowedTwitchMedia(this.core, raw, false);
    try { return wellFormed(raw) && this.core.twitchReplayMediaAdmitted(raw, this.places); } catch { return false; }
  }
  read(playlist: string, text: string): void {
    if (this.replay && wellFormed(playlist)) this.places = this.core.twitchReplayPlaces(this.places, playlist, text);
  }
}

// For a diagnostic page without the core already loaded.
async function loadTwitchCore(): Promise<TwitchCore> {
  const core: TwitchCore = await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
  await core.default(); return core;
}
export function loadTwitchMediaCore(): Promise<TwitchMediaCore> { return loadTwitchCore(); }

// The session's Twitch rules come from the shared core (#1372), as Android's
// and the web account's do: the client, scope, endpoints and form bodies, the
// device challenge, poll pacing and answers, what token and validation
// answers mean, and the playback access request, answer and usher URI.
// Tokens and device codes enter it only to be checked or written into a
// request by its reveal functions.
export type TwitchProofCore = TwitchMediaCore & Pick<TwitchCore, 'twitchAccountPolicy' | 'twitchDeviceForm' | 'twitchOauthUrl' |
  'twitchDeviceChallenge' | 'twitchActivationLink' | 'twitchDevicePoll' | 'twitchDeviceDeadlineMs' | 'twitchDeviceWait' |
  'twitchDeviceNextIntervalMs' | 'revealTwitchDeviceTokenForm' | 'twitchTokenResponse' | 'twitchValidationResponse' |
  'revealTwitchValidateAuthorization' | 'revealTwitchRevokeForm' | 'twitchAccessTokenValid' | 'twitchRefreshTokenValid' |
  'twitchDeviceCodeValid' | 'twitchUserCodeValid' | 'twitchPlaybackAccessRequest' | 'twitchPlaybackAccessAnswer' |
  'revealTwitchPlaybackUri' | 'twitchPublicLoginValid' | 'twitchGrantUserValid' | 'twitchLivePermissionCodes' |
  'revealTwitchGqlHeaders'>;

async function boundedText(response: Response): Promise<string> {
  if (!response.body) throw refused();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.byteLength;
      if (length > 65536) throw refused();
      chunks.push(next.value);
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
const boundedJson = async (response: Response) => record(JSON.parse(await boundedText(response)));
// Response fields as the core reads them (as twitch-app-account.ts passes them).
function numberField(body: Record<string, unknown>, key: string): TwitchNumberField {
  if (!Object.hasOwn(body, key)) return { kind: 'omitted' };
  const value = body[key];
  return value === null ? { kind: 'null' } : typeof value === 'number' && Number.isSafeInteger(value) ? { kind: 'integer', value } : { kind: 'other' };
}
function codeField(body: Record<string, unknown>, key: string): TwitchCodeField {
  if (!Object.hasOwn(body, key)) return { kind: 'omitted' };
  const value = body[key];
  return typeof value === 'string' ? { kind: 'text', value } : { kind: 'other' };
}
const errorFields = (body: Record<string, unknown>) => body.error != null || body.message != null;
const scopeNames = (value: unknown): string[] | null => Array.isArray(value) && value.every(item => typeof item === 'string') ? value : null;

export type PollResult = 'waiting' | 'pending' | 'slow-down' | 'authorized' | 'denied' | 'expired';
export type TwitchDiagnosticStage = 'idle' | 'device-challenge' | 'token-poll' | 'token-validation' |
  'source-access' | 'player-attach' | 'player-load' | 'player-ready' | 'player-playback' | 'player-cleanup';
export type TwitchRefusalReason = 'cancelled' | 'deadline';
export type TwitchLiveReason = 'NONE' | 'UNAUTHORIZED' | 'UNAUTHORIZED_ENTITLEMENTS' |
  'GEOBLOCKED' | 'CHANNEL_RESTRICTED_BANNED_USER' | 'absent' | 'other';
export interface TwitchLivePermission { status: 'not-forbidden' | 'forbidden' | 'unavailable'; reason: TwitchLiveReason }
export interface TwitchDiagnostic { stage: TwitchDiagnosticStage; http?: number; reason?: TwitchRefusalReason;
  livePermission?: TwitchLivePermission; media?: TwitchMediaDiagnostic }
type Dependencies = { fetch?: typeof fetch; now?: () => number; core?: TwitchProofCore | Promise<TwitchProofCore> };

export class TwitchProofSession {
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly coreSource: () => TwitchProofCore | Promise<TwitchProofCore>;
  private core?: TwitchProofCore;
  private readonly lifetime = new AbortController();
  private readonly deadline: number;
  private state: 'new' | 'challenge' | 'authorized' | 'closed' = 'new';
  private deviceCode?: string;
  private challengeDeadline = 0;
  private challengeExpiresMs = 0;
  private intervalMs = 0;
  private nextPoll = 0;
  private grant?: string;
  private user?: string;
  private grantDeadline = 0;
  private busy = false;
  private cleanup?: Promise<'revoked' | 'unconfirmed' | 'no-grant-held'>;
  private phase: TwitchDiagnosticStage = 'idle';
  private http?: number;
  private refusalReason?: TwitchRefusalReason;
  private permission?: TwitchLivePermission;
  private manifestEndpoint: TwitchManifestEndpoint = 'v2';

  constructor(dependencies: Dependencies = {}) {
    this.fetcher = dependencies.fetch ?? createClosedBrowserFetch(async (url, method) => {
      try { return admittedTwitchApi(await loadTwitchMediaCore(), url, method); } catch { return false; }
    });
    this.now = dependencies.now ?? (() => performance.now());
    const core = dependencies.core;
    this.coreSource = core ? () => core : loadTwitchCore;
    this.deadline = this.now() + 15 * 60_000;
  }

  // The core's clock arguments are whole milliseconds.
  private clock(): number { return Math.floor(this.now()); }

  private active(): void {
    if (this.lifetime.signal.aborted || this.now() >= this.deadline) {
      if (this.phase === 'token-poll' || this.phase === 'token-validation') {
        this.refusalReason ??= this.lifetime.signal.aborted ? 'cancelled' : 'deadline';
      }
      throw refused();
    }
  }

  diagnostic(): TwitchDiagnostic {
    return { stage: this.phase, ...(this.http === undefined ? {} : { http: this.http }),
      ...(this.refusalReason === undefined ? {} : { reason: this.refusalReason }),
      ...(this.permission ? { livePermission: { ...this.permission } } : {}) };
  }

  // Non-secret lease observation for an owned host. Source revalidation may
  // tighten this cap; an in-flight source still belongs to its authorized state.
  authorizationRemainingMs(): number {
    if (this.state !== 'authorized' || !this.grant || this.lifetime.signal.aborted) return 0;
    return Math.max(0, Math.min(this.deadline, this.grantDeadline) - this.now());
  }

  private enter(stage: TwitchDiagnosticStage): void { this.phase = stage; this.http = undefined; this.refusalReason = undefined; }

  private observed(response: Response): void {
    this.http = Number.isSafeInteger(response.status) && response.status >= 100 && response.status <= 599
      ? response.status : undefined;
  }

  // `form`: the core's form body (POST); `authorization`: the core's header
  // value for a validation (GET), bounded by the grant's deadline.
  private async request(core: TwitchProofCore, endpoint: TwitchOauthEndpoint, form?: string, authorization?: string,
    cleanup = false): Promise<Response> {
    if (!cleanup) this.active();
    const response = await this.fetcher(core.twitchOauthUrl(endpoint), {
      credentials: 'omit', redirect: 'error', cache: 'no-store',
      signal: cleanup ? AbortSignal.timeout(10_000) :
        AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(Math.max(1,
          Math.floor(Math.min(10_000, this.deadline - this.now(), authorization ? this.grantDeadline - this.now() : Infinity))))]),
      method: form !== undefined ? 'POST' : 'GET',
      headers: form !== undefined ? { 'Content-Type': 'application/x-www-form-urlencoded' } :
        authorization ? { Authorization: authorization } : {},
      body: form,
    });
    return response;
  }

  async begin(manifestEndpoint: TwitchManifestEndpoint = 'v2'): Promise<{ userCode: string; link: string; expiresIn: number; interval: number }> {
    if (!['v2', 'unversioned-live'].includes(manifestEndpoint) || this.state !== 'new' || this.busy) throw refused();
    // One explicit diagnostic comparison, pinned before any provider request.
    // Repeated begin calls cannot replace an active session's endpoint.
    this.manifestEndpoint = manifestEndpoint;
    this.busy = true;
    try {
      this.enter('device-challenge');
      const core = this.core ??= await this.coreSource();
      const requested = this.clock();
      const response = await this.request(core, 'device', core.twitchDeviceForm());
      this.observed(response);
      const body = await boundedJson(response);
      // The core's challenge lifetime and interval, device and user codes,
      // and activation destination. Never navigate to a returned URI.
      const timing = core.twitchDeviceChallenge(numberField(body, 'expires_in'), numberField(body, 'interval'));
      if (response.status !== 200 || !timing || typeof body.device_code !== 'string' || !core.twitchDeviceCodeValid(body.device_code) ||
          typeof body.user_code !== 'string' || !core.twitchUserCodeValid(body.user_code) ||
          typeof body.verification_uri !== 'string') throw refused();
      // The core's activation link from Twitch's verification URI (#1552).
      const link = core.twitchActivationLink(body.verification_uri, body.user_code);
      if (!link) throw refused();
      this.active();
      const deadline = core.twitchDeviceDeadlineMs(requested, timing.expiresMs);
      const first = deadline == null ? undefined : core.twitchDeviceWait(deadline, this.clock(), timing.intervalMs);
      if (deadline == null || first?.kind !== 'wait') throw refused();
      this.deviceCode = body.device_code;
      this.intervalMs = timing.intervalMs;
      this.challengeExpiresMs = timing.expiresMs;
      this.challengeDeadline = deadline;
      this.nextPoll = this.now() + first.ms;
      this.state = 'challenge';
      return { userCode: body.user_code, link, expiresIn: timing.expiresMs / 1000, interval: timing.intervalMs / 1000 };
    } catch { this.cancel(); throw refused(); }
    finally { this.busy = false; }
  }

  async poll(): Promise<PollResult> {
    this.active();
    const core = this.core;
    if (this.state !== 'challenge' || this.busy || !this.deviceCode || !core) throw refused();
    const next = core.twitchDeviceWait(this.challengeDeadline, this.clock(), this.intervalMs);
    if (next.kind === 'expired') { this.deviceCode = undefined; return 'expired'; }
    if (this.now() < this.nextPoll) return 'waiting';
    this.busy = true;
    this.nextPoll = this.now() + next.ms;
    try {
      this.enter('token-poll');
      const startedAt = this.now();
      const form = core.revealTwitchDeviceTokenForm(this.deviceCode);
      if (form == null) throw refused();
      const response = await this.request(core, 'token', form);
      this.observed(response);
      const body = await boundedJson(response);
      // Capture only this newly returned access grant before any subsequent
      // validation can fail, so cleanup can revoke it. Never adopt refresh data.
      if (response.status === 200 && typeof body.access_token === 'string' && core.twitchAccessTokenValid(body.access_token)) {
        this.grant = body.access_token;
        this.grantDeadline = this.deadline;
      }
      this.active();
      const answer = core.twitchDevicePoll(response.status, codeField(body, 'error'), codeField(body, 'message'));
      if (answer === 'pending') return 'pending';
      if (answer === 'slowDown') {
        // Five seconds longer, at most the challenge's lifetime.
        this.intervalMs = core.twitchDeviceNextIntervalMs(this.intervalMs, this.challengeExpiresMs, 'slowDown');
        const wait = core.twitchDeviceWait(this.challengeDeadline, this.clock(), this.intervalMs);
        this.nextPoll = this.now() + (wait.kind === 'wait' ? wait.ms : 0);
        return 'slow-down';
      }
      if (answer === 'denied' || answer === 'expired') { this.deviceCode = undefined; return answer; }
      if (answer !== 'granted' || !this.grant) throw refused();
      // The core's token answer: the refresh token only as whether it is well formed.
      const token = core.twitchTokenResponse({ status: response.status, errorFields: errorFields(body),
        tokenType: typeof body.token_type === 'string' ? body.token_type : null, scope: scopeNames(body.scope),
        credentialsValid: typeof body.refresh_token === 'string' && core.twitchRefreshTokenValid(body.refresh_token),
        expiresIn: numberField(body, 'expires_in') });
      if (token.kind === 'failed') throw refused();
      if (token.lifetimeMs !== null) this.grantDeadline = Math.min(this.grantDeadline, startedAt + token.lifetimeMs);
      if (this.now() >= this.grantDeadline) { this.refusalReason = 'deadline'; throw refused(); }
      // No stated lifetime adds no provider deadline. Validation must establish
      // exact binding before authorization; the fixed local cap always remains.
      await this.validate(core);
      this.deviceCode = undefined;
      this.state = 'authorized';
      return 'authorized';
    } catch { this.cancel(); throw refused(); }
    finally { this.busy = false; }
  }

  private async validate(core: TwitchProofCore): Promise<void> {
    if (!this.grant) throw refused();
    this.enter('token-validation');
    const startedAt = this.now();
    if (startedAt >= this.grantDeadline) { this.refusalReason = 'deadline'; throw refused(); }
    const authorization = core.revealTwitchValidateAuthorization(this.grant);
    if (authorization == null) throw refused();
    const response = await this.request(core, 'validate', undefined, authorization);
    this.observed(response);
    const body = await boundedJson(response);
    // The core's validation answer: the client, and the user against the
    // first authorized one, only as whether they match.
    const client: TwitchFieldMatch = typeof body.client_id !== 'string' || !body.client_id.length || body.client_id.length > 64 ? 'invalid' :
      body.client_id === core.twitchAccountPolicy().clientId ? 'match' : 'mismatch';
    const user: TwitchFieldMatch = typeof body.user_id !== 'string' || !core.twitchGrantUserValid(body.user_id) ? 'invalid' :
      this.user !== undefined && this.user !== body.user_id ? 'mismatch' : 'match';
    const answer = core.twitchValidationResponse({ status: response.status, errorFields: errorFields(body), client, user,
      scopes: scopeNames(body.scopes), loginValid: body.login === undefined || body.login === null || typeof body.login === 'string' && core.twitchPublicLoginValid(body.login),
      expiresIn: numberField(body, 'expires_in') });
    if (answer.kind === 'failed') throw refused();
    // No stated lifetime supplies no provider TTL. It cannot erase an earlier
    // finite cap or extend this memory-only session's local deadline.
    this.active();
    this.grantDeadline = Math.min(this.grantDeadline, this.deadline,
      answer.lifetimeMs === null ? this.deadline : startedAt + answer.lifetimeMs);
    if (this.now() >= this.grantDeadline) { this.refusalReason = 'deadline'; throw refused(); }
    this.user ??= body.user_id as string;
  }

  // The signed URL never leaves the browser host. Request/response ownership is
  // bound to this session and exact selected case; opaque token internals aren't
  // treated as verified content or entitlement claims.
  async source(selected: TwitchCase, retainOnSourceFailure = false): Promise<string> {
    // A recognized replacement must not inherit old permission even when its
    // lifetime/state guard refuses immediately. A concurrent caller cannot
    // mutate the in-flight owner's evidence.
    if (isTwitchCase(selected) && !this.busy) this.permission = undefined;
    this.active();
    const core = this.core;
    if (typeof retainOnSourceFailure !== 'boolean' || !isTwitchCase(selected) || this.state !== 'authorized' || this.busy || !core ||
        this.now() >= this.grantDeadline || this.manifestEndpoint === 'unversioned-live' && selected !== 'live:virtualjapan') throw refused();
    this.busy = true;
    let validated = false;
    try {
      await this.validate(core);
      validated = true;
      // The core's request, answer and usher URI (#1372), as the app's source.
      const { kind, resource } = TWITCH_CASES[selected];
      const request = core.twitchPlaybackAccessRequest(kind, resource);
      // Deliberate parity with Android resolveTwitchPlayback's authenticated
      // blankTwitchClientHeader comparison: the core's playback access
      // headers (#1552). No client substitution/retry.
      const headers = this.grant ? core.revealTwitchGqlHeaders('playbackAccess', this.grant) : undefined;
      if (!request || !headers) throw refused();
      this.enter('source-access');
      const response = await this.fetcher(request.url, {
        credentials: 'omit', redirect: 'error', cache: 'no-store', method: 'POST',
        signal: AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(Math.max(1,
          Math.floor(Math.min(10_000, this.deadline - this.now(), this.grantDeadline - this.now()))))]),
        headers: Object.fromEntries(headers.map(header => [header.name, header.value])),
        body: request.body,
      });
      this.observed(response);
      const body = await boundedText(response);
      this.active();
      if (this.now() >= this.grantDeadline || response.status !== 200) throw refused();
      const answer = core.twitchPlaybackAccessAnswer(kind, body);
      // A forbidden live answer carries its permission; a usable one is
      // explicitly not forbidden, without its reason.
      // The permission as diagnostics name it (the core's, #1372).
      if (answer.permission) this.permission = core.twitchLivePermissionCodes(answer.permission) as TwitchLivePermission;
      else if (kind === 'live' && answer.outcome === 'usable') this.permission = { status: 'not-forbidden', reason: 'absent' };
      if (answer.outcome !== 'usable') throw refused();
      const uri = core.revealTwitchPlaybackUri(kind, resource, body);
      if (!uri) throw refused();
      if (this.manifestEndpoint !== 'unversioned-live') return uri;
      // The explicit live comparison changes only the core URI's path.
      const unversioned = new URL(uri);
      if (unversioned.pathname !== `/api/v2/channel/hls/${resource}.m3u8`) throw refused();
      unversioned.pathname = `/api/channel/hls/${resource}.m3u8`;
      return unversioned.href;
    } catch {
      // The finite mixed proof may retry a source-specific refusal under the
      // same independently validated account. Existing callers retain their
      // original fail-closed behavior; validation/identity/expiry never opt out.
      if (!retainOnSourceFailure || !validated || this.authorizationRemainingMs() <= 0) this.cancel();
      throw refused();
    }
    finally { this.busy = false; }
  }

  cancel(): void { this.state = 'closed'; this.deviceCode = undefined; this.lifetime.abort(); }

  close(): Promise<'revoked' | 'unconfirmed' | 'no-grant-held'> {
    if (!this.cleanup) {
      this.cancel();
      this.cleanup = (async () => {
        // Wait for any in-flight token response to finish adopting a fresh grant
        // after cancellation, so it cannot escape the revocation attempt.
        while (this.busy) await new Promise((resolve) => setTimeout(resolve, 10));
        const grant = this.grant, core = this.core;
        try {
          if (!grant) return 'no-grant-held';
          const form = core?.revealTwitchRevokeForm(grant);
          if (!core || form == null) return 'unconfirmed';
          const response = await this.request(core, 'revoke', form, undefined, true);
          await response.body?.cancel();
          return response.status === 200 ? 'revoked' : 'unconfirmed';
        } catch { return 'unconfirmed'; }
        finally { this.grant = undefined; this.user = undefined; this.grantDeadline = 0; }
      })();
    }
    return this.cleanup;
  }
}
