import type { AppStream } from './app-config';
import { AppCatalogError, type AppCatalogAccess } from './app-services';
import { twitchAppAccountFailureReason } from './twitch-app-account';
import { twitchAppText } from './twitch-app-catalog';

// Twitch's Continue watching shelf, as Android's TwitchContinueWatchingCatalog
// reads it (#1501): the shared core's policy, request, answer and limits. A
// valid account alone never proves the shelf's access. Within the policy's
// deadline Twitch must refuse a sentinel token and then answer the account's
// token; only then is the tab available, and that answer is its first page.
// A refusal leaves the tab not verified and never affects the account's
// grant. Only each video's ID, title and length are kept, in memory.
type Core = typeof import('../../../build/core/web/tachiai_core_web.js');
export type TwitchContinueCore = Pick<Core, 'twitchContinueWatching' | 'twitchContinueWatchingLimits' | 'twitchContinueWatchingPolicy' |
  'twitchContinueWatchingProof' | 'twitchContinueWatchingRequest' | 'twitchGqlUrl'>;
let loadingCore: Promise<TwitchContinueCore> | undefined;
export function loadTwitchContinueCore(): Promise<TwitchContinueCore> {
  const loading = loadingCore ??= (async () => {
    const core: Core = await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
    await core.default(); return core;
  })();
  loading.catch(() => { if (loadingCore === loading) loadingCore = undefined; });
  return loading;
}

// The account's requests: `continueWatching` sends the account's token, or
// the policy's sentinel in its place.
export interface TwitchContinueAccount {
  request(url: string, options: { method: 'POST'; body: string; signal: AbortSignal; continueWatching: 'sentinel' | 'token' }): Promise<Response>;
  userId(): string | undefined;
}
type Entry = Omit<AppStream, 'id'>;
interface Proof { userId: string; state: 'checking' | 'available' | 'failed'; seed?: Entry[] }

export class TwitchAppContinueWatching {
  private proof?: Proof;
  constructor(private readonly account: TwitchContinueAccount, private readonly changed: () => void,
    private readonly load: () => Promise<TwitchContinueCore> = loadTwitchContinueCore) {}
  // The tab's access while the account is usable: checking until the proof
  // ends, then available or not verified. A failed proof stands until the
  // account's grant changes.
  access(): AppCatalogAccess {
    const userId = this.account.userId();
    if (!userId) { this.proof = undefined; return 'NOT_VERIFIED'; }
    if (this.proof?.userId !== userId) {
      const proof: Proof = this.proof = { userId, state: 'checking' };
      void this.prove(proof).then(seed => { proof.state = 'available'; proof.seed = seed; }, () => { proof.state = 'failed'; })
        .finally(() => { if (this.proof === proof) this.changed(); });
    }
    return this.proof.state === 'available' ? 'AVAILABLE' : this.proof.state === 'failed' ? 'NOT_VERIFIED' : 'CHECKING';
  }
  // The shelf's one page: the proof's answer once, then a new request. A
  // failure before Twitch answered is temporary; any other is not verified.
  async browse(signal: AbortSignal): Promise<{ entries: Entry[] }> {
    const userId = this.account.userId(), proof = this.proof;
    if (!userId || proof?.userId !== userId || proof.state !== 'available') throw new AppCatalogError('NOT_VERIFIED');
    const seed = proof.seed; proof.seed = undefined;
    if (seed) return { entries: seed };
    try { return { entries: await this.read(userId, false, signal) }; }
    catch (error) {
      if (this.proof === proof) { this.proof = undefined; this.changed(); }
      throw new AppCatalogError(twitchAppAccountFailureReason(error) === 'network' ? 'TEMPORARY' : 'NOT_VERIFIED');
    }
  }
  private async prove(proof: Proof): Promise<Entry[]> {
    return this.read(proof.userId, true);
  }
  private async read(userId: string, prove: boolean, signal?: AbortSignal): Promise<Entry[]> {
    const core = await this.load(), policy = core.twitchContinueWatchingPolicy();
    const deadline = AbortSignal.timeout(Number(policy.deadlineMs)), aborted = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const request = (sentinel: boolean) => this.account.request(core.twitchGqlUrl(),
      { method: 'POST', body: core.twitchContinueWatchingRequest(), signal: aborted, continueWatching: sentinel ? 'sentinel' : 'token' });
    if (prove) {
      const denied = await request(true); await denied.body?.cancel();
      if (!core.twitchContinueWatchingProof('sentinel', denied.status)) throw Error('Continue watching unavailable.');
    }
    const response = await request(false);
    if (!core.twitchContinueWatchingProof('token', response.status)) { await response.body?.cancel(); throw Error('Continue watching unavailable.'); }
    const body = await twitchAppText(response, status => status === 200, core.twitchContinueWatchingLimits().responseBytes);
    if (aborted.aborted || this.account.userId() !== userId) throw Error('Continue watching unavailable.');
    return core.twitchContinueWatching(body, userId, Date.now()).map(video => ({
      resource: { kind: 'video', identity: video.id, intent: 'VIDEO' as const }, title: video.title, availability: 'UNKNOWN' as const,
      ...(video.durationSeconds !== null && video.durationSeconds !== undefined ? { durationSeconds: Number(video.durationSeconds) } : {}) }));
  }
}
