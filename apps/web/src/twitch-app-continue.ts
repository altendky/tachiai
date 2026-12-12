import type { AppStream } from './app-config';
import { AppCatalogError, type AppCatalogAccess } from './app-services';
import { twitchAppAccountFailureReason } from './twitch-app-account';
import { twitchAppText } from './twitch-app-catalog';

// Twitch's Continue watching shelf, as Android's TwitchContinueWatchingCatalog
// reads it (#1501): the shared core's policy, request, answer and limits. A
// valid account alone never proves the shelf's access. Within the policy's
// deadline Twitch must refuse a sentinel token and then answer the account's
// token; only then is the tab available, and that answer is its first page.
// Find streams' tabs wait for the proof, as Android's capabilities do.
// A refusal leaves the tab not verified and never affects the account's
// grant. Only each video's ID, title and length are kept, in memory.
type Core = typeof import('../../../build/core/web/tachiai_core_web.js');
export type TwitchContinueCore = Pick<Core, 'twitchContinueWatching' | 'twitchContinueWatchingLimits' | 'twitchContinueWatchingPolicy' |
  'twitchContinueWatchingFirst' | 'twitchContinueWatchingNext' | 'twitchContinueWatchingFailure' | 'twitchAnswerAccepted' |
  'twitchContinueWatchingRequest' | 'twitchGqlUrl'>;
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
// A capability read's outcome for one grant: its access once the proof has
// settled (none while it runs), whether the proof still holds and its
// answer, kept for the first page.
interface Shown { userId: string; access?: 'AVAILABLE' | 'NOT_VERIFIED'; proven: boolean; seed?: Entry[] }

export class TwitchAppContinueWatching {
  private shown?: Shown;
  constructor(private readonly account: TwitchContinueAccount, private readonly changed: () => void,
    private readonly load: () => Promise<TwitchContinueCore> = loadTwitchContinueCore) {}
  // The tab's access, as Android's capabilities read it: undefined while the
  // proof runs, so the tabs wait for it as Android's do, then available or
  // not verified. A grant's first read proves it.
  access(): AppCatalogAccess | undefined {
    const userId = this.account.userId();
    if (!userId) { this.shown = undefined; return 'NOT_VERIFIED'; }
    if (this.shown?.userId !== userId) this.read();
    return this.shown?.access;
  }
  // A capability read (Android's TwitchContinueWatchingCatalog.capabilities,
  // when Find streams loads): a proof that still holds is kept; otherwise,
  // after a failed proof or a failed read, the proof runs again.
  read() {
    const userId = this.account.userId();
    if (!userId) { this.shown = undefined; return; }
    const shown = this.shown;
    if (shown?.userId === userId && (shown.access === undefined || shown.proven)) return;
    const next: Shown = this.shown = { userId, proven: false };
    void this.fetch(userId, true).then(seed => { next.access = 'AVAILABLE'; next.proven = true; next.seed = seed; }, () => { next.access = 'NOT_VERIFIED'; })
      .finally(() => { if (this.shown === next) this.changed(); });
  }
  // Another list was read: the proof's answer is no longer the first page.
  dropSeed() { if (this.shown) this.shown.seed = undefined; }
  // The shelf's one page: the proof's answer once, then a new request; a
  // proof a failed read ended runs again first, as on Android. A failure
  // before Twitch answered is temporary; any other is not verified. Either
  // ends the proof until the next capability read or page.
  async browse(signal: AbortSignal): Promise<{ entries: Entry[] }> {
    const userId = this.account.userId(), shown = this.shown;
    if (!userId || shown?.userId !== userId || shown.access !== 'AVAILABLE') throw new AppCatalogError('NOT_VERIFIED');
    const seed = shown.seed; shown.seed = undefined;
    if (seed && shown.proven) return { entries: seed };
    try {
      const entries = await this.fetch(userId, !shown.proven, signal);
      shown.proven = true; return { entries };
    } catch (error) {
      shown.proven = false; shown.seed = undefined;
      // The shared core's failure rule (#1552), as on Android.
      const network = twitchAppAccountFailureReason(error) === 'network', core = await this.load().catch(() => undefined);
      throw new AppCatalogError(core?.twitchContinueWatchingFailure(network) === 'temporary' ? 'TEMPORARY' : 'NOT_VERIFIED');
    }
  }
  private async fetch(userId: string, prove: boolean, signal?: AbortSignal): Promise<Entry[]> {
    const core = await this.load(), policy = core.twitchContinueWatchingPolicy();
    const deadline = AbortSignal.timeout(Number(policy.deadlineMs)), aborted = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const request = (sentinel: boolean) => this.account.request(core.twitchGqlUrl(),
      { method: 'POST', body: core.twitchContinueWatchingRequest(), signal: aborted, continueWatching: sentinel ? 'sentinel' : 'token' });
    // The shared core orders the requests and decides each answer (#1552).
    let step = core.twitchContinueWatchingFirst(prove), response: Response;
    for (;;) {
      response = await request(step === 'sentinel');
      const next = core.twitchContinueWatchingNext(step, response.status);
      if (next.kind === 'read') break;
      await response.body?.cancel();
      if (next.kind === 'refused') throw Error('Continue watching unavailable.');
      step = next.step;
    }
    // Android's answer rule: JSON with at most a UTF-8 charset. A browser's
    // declared length counts the encoded body, and its transport already
    // refuses a body of another length, so none is passed.
    if (!core.twitchAnswerAccepted(response.headers.get('content-type'), null, null)) {
      await response.body?.cancel(); throw Error('Continue watching unavailable.');
    }
    const body = await twitchAppText(response, status => status === 200, core.twitchContinueWatchingLimits().responseBytes);
    if (aborted.aborted || this.account.userId() !== userId) throw Error('Continue watching unavailable.');
    return core.twitchContinueWatching(body, userId, Date.now()).map(video => ({
      resource: { kind: 'video', identity: video.id, intent: 'VIDEO' as const }, title: video.title, availability: 'UNKNOWN' as const,
      ...(video.durationSeconds !== null && video.durationSeconds !== undefined ? { durationSeconds: Number(video.durationSeconds) } : {}) }));
  }
}
