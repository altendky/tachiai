import type { AbemaAccountReadiness } from '../../../build/core/web/tachiai_core_web.js';
import type { AbemaAppAccountLink, AbemaAppAccountReply, AbemaAppAccountSlot } from './abema-app-guest';

// The desktop app's ABEMA playback account bridge (apps/desktop/src/preload.cts,
// #1856). Main keeps the saved account and makes its requests; a feed gets
// an opaque lease and, in memory for its playback only, the account's user
// ID, the bearer's device ID and a media token. In a browser there is no
// bridge and ABEMA plays as a guest.
interface DesktopAbemaPlaybackBridge {
  readiness(instanceId: string, token: string): Promise<unknown>;
  cancel(token: string): Promise<unknown>;
  acquire(instanceId: string, language: string, timeZone: string): Promise<unknown>;
  program(lease: string, episodeId: string): Promise<unknown>;
  slot(lease: string, channelId: string, slotId: string): Promise<unknown>;
  release(lease: string): Promise<unknown>;
  listen(listener: (kind: string, value: string) => void): () => void;
}

const LEASE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const READINESS: readonly AbemaAccountReadiness[] = ['ready', 'handoff', 'temporaryFailure', 'interactionRequired', 'storageFailure', 'failure',
  'cleanupUnconfirmed'];
const FAILURES = ['refused', 'notVerified', 'temporary', 'timeLimitReached', 'expired', 'cancelled', 'cleanupFailed', 'storageFailed'] as const;
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const status = (value: unknown): number | undefined => typeof value === 'number' && Number.isSafeInteger(value) && value >= 100 && value <= 599 ? value : undefined;
const failure = (value: unknown) => (FAILURES as readonly unknown[]).includes(value) ? value as typeof FAILURES[number] : undefined;
const reply = (value: unknown): AbemaAppAccountReply => {
  const answer = record(value);
  if (answer?.ok === true && typeof answer.body === 'string') return { ok: true, body: answer.body };
  const code = status(answer?.status);
  return code === undefined ? { ok: false } : { ok: false, status: code };
};

export class DesktopAbemaPlayback {
  private readonly renewing = new Map<string, () => void>();
  private readonly ended = new Map<string, () => void>();
  constructor(private readonly bridge: DesktopAbemaPlaybackBridge) {
    bridge.listen((kind, value) => {
      if (kind === 'renewing') this.renewing.get(value)?.();
      else if (kind === 'ended') { const end = this.ended.get(value); this.ended.delete(value); end?.(); }
    });
  }

  // Android's account readiness before Watch, an Episodes page or a feed's
  // retry: `renewing` runs while a renewal runs or is joined. A stop ends
  // the wait; an unreadable answer is a failure.
  async readiness(instanceId: string, signal: AbortSignal, renewing: () => void): Promise<AbemaAccountReadiness> {
    const token = crypto.randomUUID();
    this.renewing.set(token, () => { if (!signal.aborted) renewing(); });
    // A stop ends the wait at once, as Android drops its pending check; main
    // is told to stop waiting too.
    let stop = () => {};
    const stopped = new Promise<undefined>(resolve => {
      stop = () => { void this.bridge.cancel(token).catch(() => {}); resolve(undefined); };
    });
    signal.addEventListener('abort', stop, { once: true });
    try {
      if (signal.aborted) return 'temporaryFailure';
      const answer = record(await Promise.race([this.bridge.readiness(instanceId, token), stopped]))?.readiness;
      if (signal.aborted) return 'temporaryFailure';
      return (READINESS as readonly unknown[]).includes(answer) ? answer as AbemaAccountReadiness : 'failure';
    } catch { return 'failure'; }
    finally { this.renewing.delete(token); signal.removeEventListener('abort', stop); }
  }

  // One feed attempt's account (the guest's AbemaAppAccountLink): `ended`
  // runs when main ends its lease (Forget, another sign-in, expiry or a
  // lapsed Premium). The lease ends with `signal`.
  link(instanceId: string, signal: AbortSignal, ended: () => void): AbemaAppAccountLink {
    let lease: string | undefined;
    const release = () => {
      if (lease === undefined) return;
      this.ended.delete(lease); void this.bridge.release(lease).catch(() => {}); lease = undefined;
    };
    signal.addEventListener('abort', release, { once: true });
    const held = () => { if (lease === undefined || signal.aborted) throw Error('ABEMA account unavailable.'); return lease; };
    return {
      acquire: async (language, timeZone) => {
        if (signal.aborted || lease !== undefined) throw Error('ABEMA account unavailable.');
        const answer = record(await this.bridge.acquire(instanceId, language, timeZone));
        if (answer?.kind === 'guest') return { kind: 'guest' };
        const failed = failure(answer?.failure);
        if (answer?.kind === 'failed' && failed) return { kind: 'failed', failure: failed };
        if (answer?.kind !== 'account' || typeof answer.lease !== 'string' || !LEASE.test(answer.lease) || typeof answer.userId !== 'string' ||
          typeof answer.deviceId !== 'string' || typeof answer.mediaToken !== 'string') throw Error('ABEMA account unavailable.');
        lease = answer.lease;
        this.ended.set(lease, ended);
        if (signal.aborted) { release(); throw Error('ABEMA account unavailable.'); }
        return { kind: 'account', userId: answer.userId, deviceId: answer.deviceId, mediaToken: answer.mediaToken };
      },
      program: async episodeId => reply(await this.bridge.program(held(), episodeId)),
      slot: async (channelId, slotId): Promise<AbemaAppAccountSlot> => {
        const answer = record(await this.bridge.slot(held(), channelId, slotId));
        if (answer?.ok === true) {
          const plan = record(answer.plan);
          if (plan?.kind === 'linear') return { ok: true, plan: { mode: 'linear' } };
          // The core's playlists, as the guest's slot plan reads them.
          const playlists = record(plan?.playlists), dash = playlists?.dash, yospace = playlists?.yospace === null ? null : record(playlists?.yospace);
          const yospaceDash = yospace?.dash;
          if (plan?.kind === 'catchUp' && typeof dash === 'string' && (yospace === null || yospace && (yospaceDash === null || typeof yospaceDash === 'string')) &&
            typeof plan.expiresAtMs === 'number' && Number.isSafeInteger(plan.expiresAtMs))
            return { ok: true, plan: { mode: 'catch-up', expiresAtMs: plan.expiresAtMs,
              playlists: { dash, ...(yospace ? { yospace: typeof yospaceDash === 'string' ? { dash: yospaceDash } : {} } : {}) } } };
          return { ok: false };
        }
        const failed = failure(answer?.failure);
        if (failed) return { ok: false, failure: failed };
        const refusal = record(answer?.refusal);
        if (typeof refusal?.kind === 'string') return { ok: false, refusal: { kind: refusal.kind,
          ...(typeof refusal.startMs === 'number' && Number.isSafeInteger(refusal.startMs) ? { startMs: refusal.startMs } : {}) } };
        const code = status(answer?.status);
        return code === undefined ? { ok: false } : { ok: false, status: code };
      },
    };
  }
}

let playback: DesktopAbemaPlayback | undefined;
export function desktopAbemaPlayback(): DesktopAbemaPlayback | undefined {
  if (playback) return playback;
  const bridge = (globalThis as { tachiaiDesktop?: { abemaPlayback?: DesktopAbemaPlaybackBridge } }).tachiaiDesktop?.abemaPlayback;
  if (!bridge || (['readiness', 'cancel', 'acquire', 'program', 'slot', 'release', 'listen'] as const).some(name => typeof bridge[name] !== 'function'))
    return undefined;
  return playback = new DesktopAbemaPlayback(bridge);
}
