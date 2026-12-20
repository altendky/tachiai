import type { AppProvider, AppResource } from './app-config';
import { AppCatalogError, AppEpisodesError, type AppAccounts, type AppAccountView, type AppCatalogAccess, type AppCatalogQuery } from './app-services';
import type { DesktopAbemaAccounts } from './app-abema-account-desktop';
import { admittedTwitchAppApi, TwitchAppAccount, type TwitchAppAccountObservation } from './twitch-app-account';
import { createClosedBrowserFetch } from './twitch-transport';
import { TwitchAppAccountStore, type TwitchAppAccountStorage } from './twitch-app-account-store';
import { TwitchAppCatalog, TwitchLiveUnavailable, type TwitchAppQuery } from './twitch-app-catalog';
import { TwitchAppContinueWatching } from './twitch-app-continue';
import { AbemaAppCatalog, AbemaAppChannelError, type AbemaAppChannelQuery } from './abema-app-catalog';
import { AbemaAppSeriesCatalog, abemaAppSeriesParent } from './abema-app-series';
import { AbemaAppScheduleCatalog, AbemaAppSearchCatalog, type AppChannelAiring } from './abema-app-discovery';
import { localPublicLink } from './app-public-links';
import { loadAbemaProviderCore } from './abema-media-core';
import type { AppRouteAdmission, AppRoutes } from './app-route-run';
import { BEFORE_CORE, renderText } from './core-text';
import { appForeground, onAppForeground } from './app-lifecycle';
import { catalogCapabilities, pageFailure } from './app-catalog-paging';
import type { CatalogLabels, CatalogPageFailure, ProviderStartupFailure, RouteStartupPhase, RouteStartupProgress, RouteStartupStatus, RouteTransportEvidence,
  StartupRead as FailedRead, Text } from '../../../build/core/web/tachiai_core_web.js';

// The Twitch account section as Android's controller shows it, from the
// shared core (#1244): the status line from the route and the saved
// account's state, then below the actions the sign-in's progress line and
// the last action's message, or else the account's failure when its state
// shows one.
function section(core: StartupCore, value: TwitchAppAccountObservation, route: boolean) {
  const text = (value: Text) => renderText(value), notice = value.notice;
  // A Connect's unconfirmed revocation of its unsaved token is not shown,
  // as on Android (#1245): the status is the account's.
  const status = text(core.twitchAccountStatusText(value.read ? core.twitchAccountStatus(route, value.accountState) : 'reading'));
  const message = notice?.kind === 'signIn' ? core.twitchSignInFailureText(notice.failure) :
    notice?.kind === 'forget' ? core.twitchForgetNoticeText(notice.notice) : notice?.kind === 'actionFailed' ? core.twitchAccountNoticeText('actionFailed') :
    value.accountFailure && core.twitchAccountShowsFailure(value.accountState) ? core.twitchAuthFailureText(value.accountFailure) : undefined;
  return { status, ...(value.progress ? { progress: text(core.twitchSignInProgressText(value.progress)) } : {}),
    ...(message ? { message: text(message) } : {}) };
}

// The activation QR code's encoding, the shared core's (#1491).
function activationQr(core: StartupCore): { margin: number; errorCorrection: 'L' | 'M' | 'Q' | 'H' } {
  const encoding = core.twitchActivationQr();
  return { margin: encoding.margin, errorCorrection: encoding.errorCorrection.toUpperCase() as 'L' | 'M' | 'Q' | 'H' };
}

// The shared core's startup status (route_startup_status), as Android's
// providerStartupStatus reads it, why a failed read rejected its route
// (provider_startup_rejection) and whether that rejection may try the next
// route (startup_rejection_retryable).
type StartupCore = Pick<typeof import('../../../build/core/web/tachiai_core_web.js'), 'routeStartupStatus' | 'routeStartupStatusText' | 'twitchContinueWatchingPolicy' |
  'providerStartupRejection' | 'startupRejectionRetryable' | 'abemaStartupReadFailure' | 'twitchStartupReadFailure' | 'abemaCatalogLabels' | 'twitchCatalogLabels' | 'twitchCatalogDeniedLabels' | 'twitchCatalogAccess' | 'twitchForgetNoticeText' | 'twitchSignInFailureText' | 'twitchAccountStatus' | 'twitchAccountStatusText' |
  'twitchAccountShowsFailure' | 'twitchAuthFailureText' | 'twitchSignInProgressText' | 'twitchAccountNoticeText' | 'settingsText' |
  'twitchAccountControls' | 'twitchSignInShowsActivation' | 'twitchActivationQr'>;
let loadingCore: Promise<StartupCore> | undefined;
function loadStartupCore(): Promise<StartupCore> {
  const loading = loadingCore ??= (async () => {
    const core: typeof import('../../../build/core/web/tachiai_core_web.js') =
      await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
    await core.default(); return core;
  })();
  loading.catch(() => { if (loadingCore === loading) loadingCore = undefined; });
  return loading;
}

// An instance's provider read over its route, as Android's startup attempt
// (AbemaChannelStartupObservation, twitchStartupRejection): its phase and,
// once it stopped, the closed reason.
type StartupRead = { phase: RouteStartupPhase; failure?: ProviderStartupFailure };
// A failed read's phase and reason, by the shared core's rule
// (provider_startup_rejection).
function rejected(core: StartupCore, read: FailedRead): StartupRead {
  const failure = core.providerStartupRejection(read).reason;
  return { phase: failure === 'cleanupUnconfirmed' ? 'cleanupUnconfirmed' : failure === 'cancelled' ? 'cancelled' : 'failed', failure };
}
// A request that failed with transport evidence, and nothing else known.
const transportRead = (evidence: RouteTransportEvidence): FailedRead =>
  ({ transport: evidence, failure: 'other', httpStatusSeen: false, cleanupConfirmed: true });
// An ABEMA instance's catalogs. Find streams' Schedule, search and episode
// listings (#946) have their own, as Android's decorators do.
interface AbemaEntry {
  catalog: AbemaAppCatalog; series: AbemaAppSeriesCatalog; routes: string;
  schedule: AbemaAppScheduleCatalog; search: AbemaAppSearchCatalog; children: AbemaAppSeriesCatalog;
  state: 'idle' | 'trying' | 'verified' | 'failed'; failure?: AbemaFailedRead; admission?: AppRouteAdmission;
}
const closeAbema = (entry: AbemaEntry) => {
  entry.catalog.close(); entry.series.close(); entry.schedule.close(); entry.search.close(); entry.children.close(); entry.admission?.close();
};
// The failure an ABEMA channel read shows, as Android's AbemaChannelCatalog
// reports it: a rate limit waits until its time, refused input and a missing
// channel say so, anything else is temporary. A cancelled read shows nothing.
const abemaChannelFailure = (error: unknown) => error instanceof AbemaAppChannelError && error.category !== 'CANCELLED' ?
  error.category === 'RATE_LIMITED' ? new AppCatalogError('RATE_LIMITED', error.retryAtEpochMs) :
  new AppCatalogError(error.category === 'INVALID_INPUT' || error.category === 'NOT_FOUND' ? error.category : 'TEMPORARY') : error;
// A failed ABEMA read: its failure as the channel catalog reports it, with
// whether the provider answered with a status. The shared core classifies
// it as Android's startup does (abema_startup_read_failure) once shown.
type AbemaFailedRead = Omit<FailedRead, 'failure'> & { catalog: CatalogPageFailure };
function abemaStartupRead(error: unknown, evidence: RouteTransportEvidence | undefined): AbemaFailedRead {
  const category = error instanceof AbemaAppChannelError ? error.category : undefined, shown = abemaChannelFailure(error);
  return { transport: evidence ?? null, catalog: shown instanceof AppCatalogError ? pageFailure(shown.failure) : 'temporary',
    httpStatusSeen: error instanceof AbemaAppChannelError && error.httpStatus !== undefined, cleanupConfirmed: category !== 'CLEANUP_FAILED' };
}
const abemaRejected = (core: StartupCore, { catalog, ...read }: AbemaFailedRead) =>
  rejected(core, { ...read, failure: core.abemaStartupReadFailure(catalog) });
// Android's read-only validation of a Twitch instance's saved grant: a
// validated grant is admitted; none saved, one past its stated expiry or
// refused, or an authorization in progress holds the route for sign-in (the
// walk runs again once an account action finishes); every other answer
// stops, classified by the shared core from the account's state and failure
// as Android's session states are (twitch_startup_read_failure). A
// cancelled, superseded or busy check is Android's superseded validation.
// `started`: the instance's first check has begun; `evidence`: the
// transport evidence of its latest request, if that failed.
function twitchStartupRead(core: StartupCore, value: TwitchAppAccountObservation, started: boolean,
  evidence: RouteTransportEvidence | undefined): StartupRead {
  const read = (failure: FailedRead['failure'], transport?: RouteTransportEvidence, cleanupConfirmed = true) =>
    rejected(core, { transport: transport ?? null, failure, httpStatusSeen: false, cleanupConfirmed });
  if (value.state === 'restoring' || value.state === 'checking') return { phase: 'trying' };
  if (value.connected) return { phase: 'selected' };
  if (value.reason === 'cleanup-unconfirmed') return read('other', undefined, false);
  if (value.reason === 'storage-failed') return read(core.twitchStartupReadFailure('storageFailure', null));
  if (!started) return { phase: 'idle' };
  if (!value.hasSavedGrant) return { phase: 'heldForMutation' };
  switch (value.reason) {
    case 'network': case 'invalid-response': case 'invalid-code': case 'validation-failed':
      return read(core.twitchStartupReadFailure(value.accountState, value.accountFailure ?? null), value.reason === 'network' ? evidence : undefined);
    case 'cancelled': case 'stale': case 'busy': return read(core.twitchStartupReadFailure('superseded', null));
    default: return { phase: 'heldForMutation' };
  }
}

// One controller per configured provider instance. No grants pass through the
// public settings model, DOM, history, source URLs or playback observations.
export class BrowserAppAccounts implements AppAccounts {
  private readonly store: TwitchAppAccountStorage;
  // `started`: the account's first check over the instance's route has begun.
  // `read`: the transport evidence of its latest request, if that failed:
  // `last` for its startup line, `evidence` until the walk moves on with it.
  private readonly entries = new Map<string, { account: TwitchAppAccount; off: () => void; routes: string; admission?: AppRouteAdmission; started: boolean;
    read: { evidence?: RouteTransportEvidence; last?: RouteTransportEvidence } }>();
  // Instances whose read showed their route unavailable, while main walks on
  // from their next route (desktop): the route that failed, and main's walk
  // progress before it.
  private readonly moving = new Map<string, { route: string; ordinal: number; name: RouteStartupProgress['route']; after: number; routes: string }>();
  private readonly providers = new Map<string, AppProvider>();
  // An ABEMA instance's public catalog, whether its route has carried a
  // provider read yet (the route startup status Connection shows) or the
  // read stopped, and its binding to the instance's current route.
  private readonly abema = new Map<string, AbemaEntry>();
  private readonly listeners = new Set<() => void>();
  private readonly retained = new Map<TwitchAppAccount, number>();
  private readonly detached = new Map<TwitchAppAccount, string>();
  private poll?: ReturnType<typeof setTimeout>;
  private admitted = false;
  private core?: StartupCore;
  // In the desktop app: its ABEMA accounts, whose My List main reads, and its
  // Twitch grant store in main, in place of this origin's IndexedDB. `routes`
  // is the shared route engine (desktop main's, or this page's): an
  // instance's ABEMA discovery and Twitch account, discovery and playback are
  // bound to its current route (R4), as on Android. createAccount's `routed`,
  // when given, wraps the account's transport so that each request is
  // admitted over that route first.
  constructor(private readonly dependencies: { createAccount?: (id: string, store: TwitchAppAccountStorage,
    routed?: (transport: typeof fetch) => typeof fetch) => TwitchAppAccount;
    abema?: DesktopAbemaAccounts; routes?: AppRoutes & { name?(id: string): string | undefined; readonly runsSavedRoutes?: boolean };
    twitch?: TwitchAppAccountStorage } = {}) {
    this.store = dependencies.twitch ?? new TwitchAppAccountStore();
    this.loadCore();
    dependencies.routes?.subscribe(() => this.routesChanged());
    // A sign-in pauses in the background, as on Android (#1372): a hidden
    // tab or a page left for another, or desktop's hidden or minimized
    // window, not a covered one (app-lifecycle.ts). It goes on when the page
    // returns.
    onAppForeground(this.foreground);
    window.addEventListener('pageshow', () => this.foreground(appForeground()));
    window.addEventListener('pagehide', () => this.foreground(false));
    window.addEventListener('focus', () => { for (const { account } of this.entries.values()) if (account.current()) void account.check(); });
  }
  private loadCore() {
    if (!this.core) void loadStartupCore().then(core => { if (!this.core) { this.core = core; this.changed(); } }, () => {});
  }
  private changed = () => { for (const listener of this.listeners) { try { listener(); } catch {} } this.schedule(); };
  private foreground = (foreground: boolean) => {
    for (const { account } of this.entries.values()) account.setForeground(foreground);
    this.schedule();
  };
  // A waiting sign-in is ticked each second; the core decides when it polls
  // and pauses it while the app is away.
  private schedule = () => {
    clearTimeout(this.poll);
    const waiting = [...this.entries.values()].filter(({ account }) => account.observe().challenge);
    if (waiting.length) this.poll = setTimeout(() => {
      void Promise.all(waiting.map(async ({ account }) => {
        const provider = this.providers.get(account.instanceId);
        if (provider && this.configured(provider)) await account.poll(); else await account.cancel();
      })).finally(this.schedule);
    }, 1000);
  };
  subscribe(changed: () => void) { this.listeners.add(changed); return () => { this.listeners.delete(changed); }; }
  suspend() {
    this.admitted = false; clearTimeout(this.poll); this.providers.clear(); this.moving.clear();
    for (const entry of this.entries.values()) { entry.off(); entry.admission?.close(); void entry.account.dispose(); }
    this.entries.clear();
    for (const entry of this.abema.values()) { closeAbema(entry); } this.abema.clear();
  }
  sync(providers: readonly AppProvider[]) {
    this.admitted = true; this.loadCore();
    this.providers.clear(); for (const provider of providers) this.providers.set(provider.id, structuredClone(provider));
    // A changed route list ends a walk on from a failed read.
    for (const [id, moving] of this.moving) if (JSON.stringify(this.providers.get(id)?.routes) !== moving.routes) this.moving.delete(id);
    for (const [id, entry] of this.abema) {
      const provider = this.providers.get(id);
      if (provider?.service !== 'abema' || entry.routes !== JSON.stringify(provider.routes)) { closeAbema(entry); this.abema.delete(id); }
    }
    for (const provider of this.providers.values()) if (provider.service === 'abema' && this.configured(provider) && !this.abema.has(provider.id))
      this.abema.set(provider.id, { catalog: new AbemaAppCatalog(), series: new AbemaAppSeriesCatalog(), routes: JSON.stringify(provider.routes), state: 'idle',
        schedule: new AbemaAppScheduleCatalog(), search: new AbemaAppSearchCatalog(), children: new AbemaAppSeriesCatalog(),
        admission: this.dependencies.routes?.admission(provider.id, 'abema') });
    const prior = new Map<string, Promise<void>>();
    for (const [id, entry] of this.entries) {
      if (!this.providers.has(id)) {
        entry.off(); entry.admission?.close(); this.entries.delete(id);
        // Deletion does not sign out or revoke a running presentation: its
        // captured account lives until that viewer releases it. The deleted
        // instance's saved account then goes through Forget, as on Android (#924).
        if (this.retained.get(entry.account)) this.detached.set(entry.account, entry.routes); else void this.removed(entry.account, entry.routes);
      }
      else if (entry.routes !== JSON.stringify(this.providers.get(id)!.routes)) {
        entry.off(); entry.admission?.close(); this.entries.delete(id); prior.set(id, entry.account.dispose());
      }
    }
    for (const provider of this.providers.values()) {
      if (provider.service !== 'twitch') continue;
      if (this.entries.has(provider.id)) continue;
      // Each of the account's requests is admitted over the instance's
      // current route first; none is sent over another route.
      const usable = this.configured(provider), admission = usable ? this.dependencies.routes?.admission(provider.id, 'twitch') : undefined;
      const read: { evidence?: RouteTransportEvidence; last?: RouteTransportEvidence } = {};
      const routed = admission ? this.routed(admission, read) : undefined;
      const account = this.dependencies.createAccount?.(provider.id, this.store, routed) ??
        new TwitchAppAccount(provider.id, { store: this.store, ...(routed ? { fetch: routed(createClosedBrowserFetch(admittedTwitchAppApi)) } : {}) });
      account.setForeground(appForeground());
      const entry = { account, off: account.subscribe(() => { this.twitchSettled(provider.id); this.changed(); }), routes: JSON.stringify(provider.routes),
        admission, started: false, read };
      this.entries.set(provider.id, entry);
      const owned = () => this.entries.get(provider.id)?.account === account;
      void (prior.get(provider.id) ?? Promise.resolve()).then(async () => {
        if (!owned()) return;
        if (!usable) return account.readLocal();
        // A route starts before the account's first check, as ABEMA's
        // discovery waits for it; a route that never works refuses it.
        await this.dependencies.routes?.ready('twitch');
        if (owned()) { entry.started = true; return account.restore(); }
      });
    }
  }
  // Whether an instance has a route this app could carry its traffic over:
  // the desktop app runs saved routes, so any route its walk may select; a
  // browser only a configured System network (D4), as on Android
  // (TwitchCatalogConnectionScreen, AndroidTwitchProviderCatalog).
  private configured(provider: Pick<AppProvider, 'routes'>): boolean {
    return this.dependencies.routes ? this.dependencies.routes.configured(provider as AppProvider) : provider.routes.includes('system');
  }
  // An instance's account transport: each request is admitted over the
  // instance's current route first, and refused, never sent over another
  // route, while that route does not carry it or after its routes changed.
  // A request that fails keeps its network error as transport evidence
  // (desktop), before the account hears of the failure.
  private routed(admission: AppRouteAdmission, read: { evidence?: RouteTransportEvidence; last?: RouteTransportEvidence }): (transport: typeof fetch) => typeof fetch {
    return transport => async (input, init) => {
      const signal = init?.signal ?? undefined;
      let abort = () => {};
      const ready = await new Promise<boolean>(resolve => {
        if (signal?.aborted) { resolve(false); return; }
        abort = () => resolve(false); signal?.addEventListener('abort', abort, { once: true });
        admission.admit(signal).then(resolve, () => resolve(false));
      }).finally(() => signal?.removeEventListener('abort', abort));
      if (!ready || signal?.aborted) throw new TypeError('Route unavailable');
      read.evidence = read.last = undefined;
      const since = Date.now();
      try { return await transport(input, init); } catch (error) {
        if (!signal?.aborted) read.evidence = read.last = await this.dependencies.routes?.evidence?.('twitch', since);
        throw error;
      }
    };
  }
  // A Twitch account check that could not reach Twitch, with evidence that
  // its route was unavailable, moves on as Android's walk does.
  private twitchSettled(id: string) {
    const entry = this.entries.get(id), provider = this.providers.get(id), evidence = entry?.read.evidence;
    if (!entry || !provider || !evidence) return;
    const value = entry.account.observe();
    if (value.state !== 'failed' || value.reason !== 'network') return;
    entry.read.evidence = undefined;
    void this.moveOn(provider, evidence);
  }
  // A read over the provider's route failed with this evidence. When the
  // core says the route itself was unavailable (startup_rejection_retryable:
  // DNS, connect or pre-TLS timeout), main walks on from the instance's next
  // route, and the line follows that walk; after the last route it is
  // exhausted. Anything else stops at this route.
  private async moveOn(provider: AppProvider, evidence: RouteTransportEvidence) {
    const routes = this.dependencies.routes, current = routes?.current(provider.service);
    if (!routes?.advance || !routes.walk || !current || this.moving.has(provider.id)) return;
    let core: StartupCore;
    try { core = await loadStartupCore(); } catch { return; }
    if (!core.startupRejectionRetryable(core.providerStartupRejection(transportRead(evidence)))) return;
    const ordinal = provider.routes.indexOf(current.route) + 1, configured = this.providers.get(provider.id);
    if (!ordinal || !configured || JSON.stringify(configured.routes) !== JSON.stringify(provider.routes)) return;
    if (this.moving.has(provider.id) || routes.current(provider.service)?.route !== current.route) return;
    const moving = { route: current.route, ordinal, name: current.name, after: routes.walk(provider.service)?.progress ?? 0, routes: JSON.stringify(provider.routes) };
    this.moving.set(provider.id, moving); this.changed();
    if (!await routes.advance(provider.id, provider.service, ordinal) && this.moving.get(provider.id) === moving) { this.moving.delete(provider.id); this.changed(); }
  }
  // Once main's walk moves the provider to another route, the instance reads
  // again over it, as Android's walk reads the provider on each route. The
  // binding to the old route is dropped first, so the read binds anew.
  private routesChanged() {
    const before = this.moving.size;
    for (const [id, moving] of [...this.moving]) {
      const provider = this.providers.get(id), current = provider && this.dependencies.routes?.current(provider.service);
      if (!provider) { this.moving.delete(id); continue; }
      if (!current || current.route === moving.route) continue;
      this.moving.delete(id);
      if (provider.service === 'twitch') {
        const entry = this.entries.get(id);
        if (entry) void (entry.admission?.admit() ?? Promise.resolve(true)).then(() => { if (this.entries.get(id) === entry) return entry.account.check(); });
      } else {
        const entry = this.abema.get(id);
        if (entry) { entry.state = 'trying'; void (entry.admission?.admit() ?? Promise.resolve(true)).then(() =>
          this.publicAbema(provider, catalog => catalog.browse({ collection: 'channels' }, undefined, new AbortController().signal))).catch(() => {}); }
      }
    }
    if (this.moving.size !== before) this.changed();
  }
  // A deleted instance's Forget: it invalidates the account at once, so an
  // in-flight connect, poll or check cannot save, then clears the saved record.
  // As with Forget, revocation needs the instance's route; a saved route's
  // revocation is refused once that route no longer carries Twitch.
  private async removed(account: TwitchAppAccount, routes: string) {
    try { await account.forget({ localOnly: !this.configured({ routes: JSON.parse(routes) }) }); } catch {}
    await account.dispose();
  }
  get(instanceId: string) {
    const provider = this.providers.get(instanceId);
    return this.admitted && provider && this.configured(provider) ? this.entries.get(instanceId)?.account : undefined;
  }
  retain(instanceId: string): () => void {
    const account = this.get(instanceId); if (!account) throw Error('Provider connection unavailable.');
    this.retained.set(account, (this.retained.get(account) ?? 0) + 1); let released = false;
    return () => {
      if (released) return; released = true;
      const count = (this.retained.get(account) ?? 1) - 1;
      if (count) this.retained.set(account, count); else {
        this.retained.delete(account); const routes = this.detached.get(account);
        if (routes !== undefined) { this.detached.delete(account); void this.removed(account, routes); }
      }
    };
  }
  observe(provider: AppProvider): AppAccountView | undefined {
    if (provider.service !== 'twitch') return;
    const account = this.entries.get(provider.id)?.account;
    if (!account || !this.core) return { status: BEFORE_CORE.twitchAccountReading, busy: true, connected: false, canForget: false };
    // A browser runs no imported route; the desktop app runs them, so there
    // only an instance without a route has none, as Android asks for one.
    const value = account.observe(), route = this.configured(provider);
    // Android's section model (TwitchCatalogConnectionScreen): ready while
    // the route is usable and the saved account can be read and changed; the
    // operation in progress; an account saved, or a local record Forget must
    // clear. The core decides the enabled actions, and whether a Connect's
    // activation is still shown at its progress (#1491).
    const operation = value.state === 'forgetting' ? 'forget' : value.challenge || ['requesting', 'challenge', 'polling'].includes(value.state) ? 'connect' :
      ['restoring', 'checking'].includes(value.state) ? route ? 'validate' : 'read' : null;
    const canForget = value.hasSavedGrant || value.localRecordUncertain === true;
    const controls = this.core.twitchAccountControls(route && !value.localRecordUncertain && value.accountState !== 'storageFailure',
      value.hasSavedGrant, canForget, operation);
    const activation = route && operation === 'connect' && value.challenge && this.core.twitchSignInShowsActivation(value.progress ?? null) ? value.challenge : undefined;
    return { ...section(this.core, value, route),
      busy: !route || ['restoring', 'requesting', 'polling', 'checking', 'forgetting'].includes(value.state), connected: route && value.connected,
      saved: value.hasSavedGrant, canForget: controls.forget, canCancel: controls.cancel, controls,
      ...(activation ? { challenge: { code: activation.userCode, url: activation.verificationUri, qr: activationQr(this.core) } } : {}) };
  }
  // Android's route startup status under Connection (providerStartupStatus),
  // through the shared core (route_startup_status). Android's walk reads the
  // provider on each route: Twitch validates the saved grant, ABEMA reads its
  // first Channels page. A read that succeeds uses the route; a Twitch
  // instance without a usable grant holds it for sign-in; a rejection moves
  // on only when startup_rejection_retryable confirms the route itself was
  // unavailable (DNS, connect or pre-TLS timeout evidence), and every other
  // rejection stops the walk at that route, whatever its place. Here the
  // route engine chooses the route without reading the provider (main's walk
  // in the desktop app, a configured System network in a browser), and the
  // instance's account check or first ABEMA read is its attempt over that
  // route. A fetch exposes no transport evidence, so the core never retries
  // a failed read: it stops. Only the engine's own walk exhausts the routes.
  // Each Twitch account check is a new attempt, as Android's walk runs again
  // on resume and after an account action. Once an ABEMA read has used the
  // route, a later failure is the catalog's own and the line keeps the
  // route, as Android's does.
  connectionStatus(provider: AppProvider) {
    const count = provider.routes.length;
    if (!count) return this.core ? renderText(this.core.settingsText({ kind: 'chooseRoute' })) : BEFORE_CORE.chooseRoute;
    const core = this.core;
    if (!core) return BEFORE_CORE.waitingForRoute;
    const status = (value: RouteStartupStatus) => renderText(core.routeStartupStatusText(value)), waiting = status({ kind: 'waitingForRoute' });
    if (!this.admitted) return waiting;
    const line = (progress: Partial<RouteStartupProgress> & Pick<RouteStartupProgress, 'phase'>) =>
      status(core.routeStartupStatus({ ordinal: 0, count, route: null, failure: null, exhausted: false, ...progress }));
    // A browser runs no saved route, so its walk skips every route but a
    // configured System network (D4): without one, none could be tried.
    if (!this.configured(provider)) return line({ phase: 'failed', failure: 'configurationUnavailable', exhausted: true });
    const routes = this.dependencies.routes, current = routes?.current(provider.service), moving = this.moving.get(provider.id);
    if (moving) {
      // Main walks on from the instance's next route: its walk's line, once
      // that walk has begun; until then, the route whose read just failed.
      const walk = routes?.walk?.(provider.service);
      return walk && walk.instanceId === provider.id && walk.progress > moving.after ? status(walk.status)
        : line({ phase: 'trying', ordinal: moving.ordinal, route: moving.name });
    }
    let ordinal: number, name: RouteStartupProgress['route'];
    if (current) {
      // The provider's one route in the desktop app (UX-014), once it
      // carries the provider. A route this instance does not list carries
      // none of its requests.
      ordinal = provider.routes.indexOf(current.route) + 1; name = current.name;
      if (!ordinal) return waiting;
    } else if (routes?.runsSavedRoutes) {
      // No route carries the provider yet: the engine's walk for it, which
      // names its own instance's routes. Its end without a route holds for
      // every instance of the provider.
      const walk = routes.walk?.(provider.service);
      return walk && (walk.instanceId === provider.id || walk.status.kind === 'allFailed' || walk.status.kind === 'stopped')
        ? status(walk.status) : waiting;
    } else { ordinal = provider.routes.indexOf('system') + 1; name = { kind: 'systemNetwork' }; }
    let read: StartupRead;
    if (provider.service === 'abema') {
      const entry = this.abema.get(provider.id);
      if (!entry) return waiting;
      read = entry.state === 'failed' && entry.failure ? abemaRejected(core, entry.failure)
        : { phase: ({ idle: 'idle', trying: 'trying', verified: 'selected', failed: 'failed' } as const)[entry.state] };
    } else {
      const entry = this.entries.get(provider.id);
      if (!entry) return waiting;
      read = twitchStartupRead(core, entry.account.observe(), entry.started, entry.read.last);
    }
    return line({ ...read, ordinal, route: name });
  }
  private owned(provider: AppProvider) {
    const account = this.get(provider.id);
    const current = this.providers.get(provider.id);
    if (!this.admitted || provider.service !== 'twitch' || !account || current?.service !== provider.service || JSON.stringify(current.routes) !== JSON.stringify(provider.routes)) throw Error('Provider connection unavailable.');
    return account;
  }
  async connect(provider: AppProvider) { const account = this.owned(provider); if (account.observe().hasSavedGrant) await account.reconnect(); else await account.connect(); this.schedule(); }
  async validate(provider: AppProvider) { await this.owned(provider).check(); }
  cancel(provider: AppProvider) { void this.entries.get(provider.id)?.account.cancel(); }
  async forget(provider: AppProvider) {
    const current = this.providers.get(provider.id), account = this.entries.get(provider.id)?.account;
    if (!this.admitted || provider.service !== 'twitch' || !account || current?.service !== provider.service || JSON.stringify(current.routes) !== JSON.stringify(provider.routes)) throw Error('Provider connection unavailable.');
    await account.forget({ localOnly: !this.configured(current) });
  }
  // Whether this app could carry the instance's ABEMA traffic.
  private abemaRoute(provider: AppProvider) { return this.configured(provider); }
  private current(provider: AppProvider) {
    const current = this.providers.get(provider.id);
    return provider.service === 'abema' && current?.service === 'abema' && JSON.stringify(current.routes) === JSON.stringify(provider.routes);
  }
  private async publicAbema<T>(provider: AppProvider, run: (catalog: AbemaAppCatalog) => Promise<T>): Promise<T> {
    const entry = this.abema.get(provider.id);
    if (!entry || !this.current(provider) || !this.abemaRoute(provider)) throw new AppCatalogError('ACCESS_REQUIRED');
    // Bound to the instance's current route (R4).
    if (entry.admission && !await entry.admission.admit()) throw new AppCatalogError('ACCESS_REQUIRED');
    if (this.abema.get(provider.id) !== entry) throw new AppCatalogError('ACCESS_REQUIRED');
    if (entry.state !== 'verified') { entry.state = 'trying'; this.changed(); }
    const since = Date.now();
    try {
      const result = await run(entry.catalog);
      if (this.abema.get(provider.id) !== entry) throw new AppCatalogError('ACCESS_REQUIRED');
      entry.state = 'verified'; entry.failure = undefined; this.changed(); return result;
    } catch (error) {
      // A refused input, a missing item or a cancelled request answers
      // nothing about the route. Any other failure stops the first read, as
      // Android's startup does; once a read has used the route, a later
      // failure is the catalog's own and the route stays in use.
      // A request that could not reach ABEMA is classified by its network
      // error (desktop), which may move the read to the next route.
      const category = error instanceof AbemaAppChannelError ? error.category : undefined;
      if (entry.state === 'verified' || this.abema.get(provider.id) !== entry) throw error;
      if (['INVALID_INPUT', 'NOT_FOUND', 'CANCELLED'].includes(category ?? '')) {
        if (entry.state === 'trying') { entry.state = 'idle'; this.changed(); }
        throw error;
      }
      const evidence = category === 'NETWORK_FAILED' && (error as AbemaAppChannelError).httpStatus === undefined
        ? await this.dependencies.routes?.evidence?.('abema', since) : undefined;
      if (this.abema.get(provider.id) !== entry || (entry.state as string) === 'verified') throw error;
      entry.state = 'failed'; entry.failure = abemaStartupRead(error, evidence); this.changed();
      if (evidence) void this.moveOn(provider, evidence);
      throw error;
    }
  }
  async lookup(provider: AppProvider, input: string, signal: AbortSignal) {
    if (provider.service === 'abema') {
      const local = await localPublicLink('abema', input);
      // Where the lookup goes is the shared core's rule (Android's
      // AbemaLocalImportCatalog); the app's channel lookup is always offered.
      const route = (await loadAbemaProviderCore()).abemaLookupRoute(input, local ? local.resource.intent === 'CHANNEL' : null, true);
      if (route === 'local' && local) return local;
      if (route === 'invalid') throw new AppCatalogError('INVALID_INPUT');
      return this.publicAbema(provider, catalog => catalog.lookup(input, signal)).catch(error => { throw abemaChannelFailure(error); });
    }
    return new TwitchAppCatalog(this.owned(provider)).lookup(input, signal);
  }
  refresh(provider: AppProvider, resource: AppResource, signal: AbortSignal) {
    return provider.service === 'abema' ? this.publicAbema(provider, catalog => catalog.refresh(resource, signal)).catch(error => { throw abemaChannelFailure(error); }) :
      new TwitchAppCatalog(this.owned(provider)).refresh(resource, signal);
  }
  // The picker's live status (#1223), with the instance's Twitch account as
  // its other Helix reads; without one the check fails.
  async liveIds(provider: AppProvider, ids: string[], signal: AbortSignal) {
    if (provider.service !== 'twitch' || !this.canDiscover(provider)) throw Error('Catalogue unavailable.');
    return [...await new TwitchAppCatalog(this.owned(provider)).liveIds(ids, signal)];
  }
  async liveLogin(provider: AppProvider, login: string, signal: AbortSignal) {
    if (provider.service !== 'twitch' || !this.canDiscover(provider)) throw Error('Catalogue unavailable.');
    try { return (await new TwitchAppCatalog(this.owned(provider)).user('login', login, signal)).id; }
    catch (error) { if (error instanceof TwitchLiveUnavailable) return undefined; throw error; }
  }
  // A pair past Twitch's stated expiry stays discoverable: its next request refreshes it.
  canDiscover(provider: AppProvider) {
    const account = this.get(provider.id);
    return provider.service === 'abema' ? this.abema.has(provider.id) && this.abemaRoute(provider) : account?.current() === true || account?.canRefresh() === true;
  }
  // The desktop app's ABEMA account adds Android's My List and History; a
  // browser has no account to read them with.
  private collectionAccess(provider: AppProvider, kind: 'myList' | 'history'): AppCatalogAccess {
    const view = this.dependencies.abema?.observe(provider.id);
    return view === undefined ? 'CHECKING' : view === 'failed' ? 'NOT_VERIFIED' : view[kind];
  }
  // Android's catalog capabilities, with the shared core's tabs and labels
  // (#1382); undefined until it loads. Twitch's History is never verified, as
  // on Android. Its Continue watching is the account's proven shelf (#1501),
  // as on Android: the capabilities wait for its proof (undefined), and while
  // the account is not usable it has the instance's access. A Twitch
  // instance that is not this app's to read (removed, or no longer Twitch)
  // shows the core's denied tab, one titled "All", as Android's
  // TwitchLocalVideoImportCatalog does (#1492).
  catalog(provider: AppProvider) {
    const core = this.core; if (!core) return undefined;
    if (provider.service === 'twitch' && !(this.admitted && this.providers.get(provider.id)?.service === 'twitch'))
      return catalogCapabilities(core.twitchCatalogDeniedLabels(), 'live', () => undefined);
    if (provider.service === 'abema') return catalogCapabilities(core.abemaCatalogLabels(), 'channels', id =>
      id === 'my_list' || id === 'history' ? !!this.dependencies.abema && this.collectionAccess(provider, id === 'my_list' ? 'myList' : 'history') : undefined);
    const shelf = core.twitchContinueWatchingPolicy().collectionId, proven = this.canDiscover(provider) ? this.continueWatching(provider) : undefined;
    const shelfAccess = proven?.access();
    if (proven && shelfAccess === undefined) return undefined;
    return catalogCapabilities(core.twitchCatalogLabels(), 'live', id => id === 'history' ? 'NOT_VERIFIED' : id === shelf ? shelfAccess : undefined);
  }
  // A capability read, when Find streams loads an instance (Android's
  // StreamManagementController.load): Continue watching proves its access
  // again unless its proof still holds.
  readCatalog(provider: AppProvider) {
    if (provider.service === 'twitch' && this.canDiscover(provider)) this.continueWatching(provider)?.read();
  }
  private readonly shelves = new WeakMap<TwitchAppAccount, TwitchAppContinueWatching>();
  // An instance's Continue watching, while its account is this app's.
  private continueWatching(provider: AppProvider) {
    let account: TwitchAppAccount;
    try { account = this.owned(provider); } catch { return undefined; }
    let shelf = this.shelves.get(account);
    if (!shelf) this.shelves.set(account, shelf = new TwitchAppContinueWatching(account, this.changed));
    return shelf;
  }
  // Android's account access for a Twitch instance without a usable grant:
  // the shared core's rule from the account's state and failure
  // (twitch_catalog_access, #1382).
  access(provider: AppProvider): AppCatalogAccess {
    if (this.canDiscover(provider)) return 'AVAILABLE';
    if (provider.service !== 'twitch' || !this.configured(provider) || !this.core) return 'NOT_VERIFIED';
    const value = this.entries.get(provider.id)?.account.observe();
    if (!value || ['restoring', 'checking'].includes(value.state)) return 'NOT_VERIFIED';
    return this.core.twitchCatalogAccess(value.accountState, value.accountFailure ?? null).replace(/[A-Z]/g, letter => '_' + letter).toUpperCase() as AppCatalogAccess;
  }
  browse(provider: AppProvider, query: AppCatalogQuery, cursor: string | undefined, signal: AbortSignal) {
    if (provider.service === 'abema') {
      const abema = this.dependencies.abema;
      if ('collection' in query && (query.collection === 'my_list' || query.collection === 'history') && abema) {
        if (!this.current(provider)) throw new AppCatalogError('ACCESS_REQUIRED');
        const page = query.collection === 'history' ? abema.history(provider.id, cursor) : abema.myList(provider.id, cursor);
        return Promise.race([page, new Promise<never>((_, reject) => {
          if (signal.aborted) reject(Error('Cancelled')); else signal.addEventListener('abort', () => reject(Error('Cancelled')), { once: true });
        })]);
      }
      if ('search' in query) return this.routedAbema(provider, signal, entry => entry.search.browse(query.search, cursor, signal));
      if ('collection' in query && query.collection === 'schedule') return this.routedAbema(provider, signal, entry => entry.schedule.browse(undefined, cursor, signal));
      if ('parent' in query) {
        const { parent, group } = query;
        // A channel's programs, or a series or season's episodes in a group.
        if (parent.kind === 'channel' && parent.intent === 'CHANNEL' && group === undefined)
          return this.routedAbema(provider, signal, entry => entry.schedule.browse(parent.identity, cursor, signal));
        return abemaAppSeriesParent(parent).then(scope => {
          if (!scope) throw new AppCatalogError('INVALID_INPUT');
          return this.routedAbema(provider, signal, async entry => {
            try {
              const page = await entry.children.browse(parent, group, cursor, signal);
              return { entries: page.entries.map(item => ({ ...item, availability: 'UNKNOWN' as const })), ...(page.cursor ? { cursor: page.cursor } : {}),
                groups: page.groups, ...(page.group !== undefined ? { group: page.group } : {}) };
            } catch (error) { throw error instanceof AppEpisodesError ? new AppCatalogError(error.failure, error.retryAtMs) : error; }
          });
        });
      }
      if (query.collection !== 'channels') return Promise.reject(new AppCatalogError('INVALID_INPUT'));
      return this.publicAbema(provider, catalog => catalog.browse(query as AbemaAppChannelQuery, cursor, signal)).catch(error => { throw abemaChannelFailure(error); });
    }
    if ('collection' in query && this.core && query.collection === this.core.twitchContinueWatchingPolicy().collectionId) {
      const shelf = this.continueWatching(provider);
      if (!shelf) throw new AppCatalogError('NOT_VERIFIED');
      return shelf.browse(signal);
    }
    // History is not verified, by the shared core's rule (#1552), as on Android.
    if ('collection' in query && !['live', 'following', 'history'].includes(query.collection)) throw Error('Catalogue unavailable.');
    const account = this.owned(provider); this.shelves.get(account)?.dropSeed();
    return new TwitchAppCatalog(account).browse(query as TwitchAppQuery, account.userId(), cursor, signal);
  }
  // Find streams' other ABEMA listings, over the instance's route as its
  // other ABEMA discovery: an instance that is no longer current, or whose
  // route is not admitted, answers as Android's catalog does.
  private async routedAbema<T>(provider: AppProvider, signal: AbortSignal,
    run: (entry: AbemaEntry) => Promise<T>): Promise<T> {
    const entry = this.abema.get(provider.id);
    if (!entry || !this.current(provider) || !this.abemaRoute(provider)) throw new AppCatalogError('NOT_VERIFIED');
    if (entry.admission && !await entry.admission.admit(signal)) throw new AppCatalogError('NOT_VERIFIED');
    if (this.abema.get(provider.id) !== entry) throw new AppCatalogError('ACCESS_REQUIRED');
    const value = await run(entry);
    if (this.abema.get(provider.id) !== entry) throw new AppCatalogError('ACCESS_REQUIRED');
    return value;
  }
  // A waiting ABEMA channel's scheduled program now and next (#560), over the
  // instance's route as its other ABEMA discovery, as Android's airing lookup.
  airing(instanceId: string, resource: AppResource, signal: AbortSignal): Promise<AppChannelAiring> {
    const provider = this.providers.get(instanceId);
    if (!provider || provider.service !== 'abema' || resource.kind !== 'channel' || resource.intent !== 'CHANNEL')
      return Promise.reject(new AppCatalogError('UNSUPPORTED'));
    return this.routedAbema(provider, signal, entry => entry.schedule.airing(resource.identity, signal));
  }
  // Whether this adapter lists a collection's episodes: an ABEMA series or
  // exact season. The picker offers them by the shared core's rule (#550, #991).
  async collectionEpisodes(provider: AppProvider, resource: AppResource) {
    return provider.service === 'abema' && await abemaAppSeriesParent(resource) !== undefined;
  }
  // Over the instance's route, as its other ABEMA discovery.
  async episodes(provider: AppProvider, parent: AppResource, group: string | undefined, cursor: string | undefined, signal: AbortSignal) {
    const entry = this.abema.get(provider.id);
    if (!await this.collectionEpisodes(provider, parent)) throw new AppEpisodesError('UNSUPPORTED');
    if (!entry || !this.current(provider) || !this.abemaRoute(provider)) throw new AppEpisodesError('NOT_VERIFIED');
    if (entry.admission && !await entry.admission.admit(signal)) throw new AppEpisodesError('NOT_VERIFIED');
    if (this.abema.get(provider.id) !== entry) throw new AppEpisodesError('ACCESS_REQUIRED');
    const page = await entry.series.browse(parent, group, cursor, signal);
    if (this.abema.get(provider.id) !== entry) throw new AppEpisodesError('ACCESS_REQUIRED');
    return page;
  }
  // The listed broadcasts' real lengths (#672), over the same route and
  // catalog as the episodes they are listed in.
  async replayLengths(provider: AppProvider, resources: AppResource[], signal: AbortSignal) {
    const entry = this.abema.get(provider.id);
    if (provider.service !== 'abema') throw new AppEpisodesError('UNSUPPORTED');
    if (!entry || !this.current(provider) || !this.abemaRoute(provider)) throw new AppEpisodesError('NOT_VERIFIED');
    if (entry.admission && !await entry.admission.admit(signal)) throw new AppEpisodesError('NOT_VERIFIED');
    if (this.abema.get(provider.id) !== entry) throw new AppEpisodesError('ACCESS_REQUIRED');
    const lengths = await entry.series.replayLengths(resources, signal);
    if (this.abema.get(provider.id) !== entry) throw new AppEpisodesError('ACCESS_REQUIRED');
    return lengths;
  }
}
