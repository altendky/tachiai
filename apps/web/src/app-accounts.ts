import type { AppProvider, AppResource } from './app-config';
import { AppEpisodesError, type AppAccounts, type AppAccountView, type AppCatalogAccess, type AppCatalogQuery } from './app-services';
import type { DesktopAbemaAccounts } from './app-abema-account-desktop';
import { admittedTwitchAppApi, TwitchAppAccount, type TwitchAppAccountObservation } from './twitch-app-account';
import { createClosedBrowserFetch } from './twitch-transport';
import { TwitchAppAccountStore, type TwitchAppAccountStorage } from './twitch-app-account-store';
import { TwitchAppCatalog, type TwitchAppQuery } from './twitch-app-catalog';
import { AbemaAppCatalog, AbemaAppChannelError, type AbemaAppChannelQuery } from './abema-app-catalog';
import { AbemaAppSeriesCatalog, abemaAppSeriesParent } from './abema-app-series';
import { localPublicLink } from './app-public-links';

const messages = {
  disconnected: 'Not connected', restoring: 'Reading saved Twitch account…', requesting: 'Requesting Twitch activation…',
  challenge: 'Waiting for Twitch approval.', polling: 'Waiting for Twitch approval.', checking: 'Validating Twitch authorization…',
  connected: 'Twitch authorization validated.', forgetting: 'Forgetting Twitch account…', failed: 'Twitch connection could not be verified. Validate account or reconnect to retry.',
} as const;
function status(value: TwitchAppAccountObservation) {
  if (value.reason === 'cleanup-unconfirmed') return value.hasSavedGrant ? 'Twitch revocation could not be confirmed. Validate account or Forget account to retry.' :
    'Account cleared locally; Twitch revocation could not be confirmed.';
  if (value.reason === 'storage-failed') return 'Saved Twitch account could not be read or changed. Nothing was replaced.';
  if (value.reason === 'expired') return 'Saved authorization expired. Reconnect Twitch to continue.';
  if (value.reason === 'denied') return 'Twitch authorization declined.';
  if (value.reason === 'network') return 'Twitch could not be reached. Check the connection and retry.';
  return value.connected && value.displayName ? `Connected · ${value.displayName}` : messages[value.state];
}

// One controller per configured provider instance. No grants pass through the
// public settings model, DOM, history, source URLs or playback observations.
export class BrowserAppAccounts implements AppAccounts {
  private readonly store: TwitchAppAccountStorage;
  private readonly entries = new Map<string, { account: TwitchAppAccount; off: () => void; routes: string }>();
  private readonly providers = new Map<string, AppProvider>();
  // An ABEMA instance's public catalog, and whether its route has carried a
  // provider read yet: the route startup status Connection shows.
  private readonly abema = new Map<string, { catalog: AbemaAppCatalog; series: AbemaAppSeriesCatalog; routes: string; state: 'idle' | 'trying' | 'verified' | 'failed' }>();
  private readonly listeners = new Set<() => void>();
  private readonly retained = new Map<TwitchAppAccount, number>();
  private readonly detached = new Map<TwitchAppAccount, string>();
  private poll?: ReturnType<typeof setTimeout>;
  private admitted = false;
  // In the desktop app: its ABEMA accounts, whose My List main reads, its
  // routes, which carry a routed ABEMA instance's discovery and a routed
  // Twitch instance's account, discovery and playback as on Android, and its
  // Twitch grant store in main, in place of this origin's IndexedDB.
  // createAccount's `routed`, when given, wraps the account's transport so
  // that its requests use only the instance's saved route.
  constructor(private readonly dependencies: { createAccount?: (id: string, store: TwitchAppAccountStorage,
    routed?: (transport: typeof fetch) => typeof fetch) => TwitchAppAccount;
    abema?: DesktopAbemaAccounts; routes?: { usable(id: string): boolean; ready(service: 'abema' | 'twitch', routeId: string): Promise<boolean>;
      name?(id: string): string | undefined }; twitch?: TwitchAppAccountStorage } = {}) {
    this.store = dependencies.twitch ?? new TwitchAppAccountStore();
    document.addEventListener('visibilitychange', this.schedule);
    window.addEventListener('pageshow', this.schedule);
    window.addEventListener('pagehide', () => { clearTimeout(this.poll); for (const { account } of this.entries.values()) void account.cancel(); });
    window.addEventListener('focus', () => { for (const { account } of this.entries.values()) if (account.current()) void account.check(); });
  }
  private changed = () => { for (const listener of this.listeners) { try { listener(); } catch {} } this.schedule(); };
  private schedule = () => {
    clearTimeout(this.poll);
    if (document.visibilityState === 'hidden') return;
    const waiting = [...this.entries.values()].filter(({ account }) => account.observe().challenge);
    if (waiting.length) this.poll = setTimeout(() => {
      void Promise.all(waiting.map(async ({ account }) => {
        const provider = this.providers.get(account.instanceId);
        if (provider && this.twitchRoute(provider) !== undefined) await account.poll(); else await account.cancel();
      })).finally(this.schedule);
    }, 1000);
  };
  subscribe(changed: () => void) { this.listeners.add(changed); return () => { this.listeners.delete(changed); }; }
  suspend() {
    this.admitted = false; clearTimeout(this.poll); this.providers.clear();
    for (const entry of this.entries.values()) { entry.off(); void entry.account.dispose(); }
    this.entries.clear();
    for (const entry of this.abema.values()) { entry.catalog.close(); entry.series.close(); } this.abema.clear();
  }
  sync(providers: readonly AppProvider[]) {
    this.admitted = true;
    this.providers.clear(); for (const provider of providers) this.providers.set(provider.id, structuredClone(provider));
    for (const [id, entry] of this.abema) {
      const provider = this.providers.get(id);
      if (provider?.service !== 'abema' || entry.routes !== JSON.stringify(provider.routes)) { entry.catalog.close(); entry.series.close(); this.abema.delete(id); }
    }
    for (const provider of this.providers.values()) if (provider.service === 'abema' && (provider.routes[0] === 'system' || !!this.dependencies.routes && provider.routes.length > 0) && !this.abema.has(provider.id))
      this.abema.set(provider.id, { catalog: new AbemaAppCatalog(), series: new AbemaAppSeriesCatalog(), routes: JSON.stringify(provider.routes), state: 'idle' });
    const prior = new Map<string, Promise<void>>();
    for (const [id, entry] of this.entries) {
      if (!this.providers.has(id)) {
        entry.off(); this.entries.delete(id);
        // Deletion does not sign out or revoke a running presentation: its
        // captured account lives until that viewer releases it. The deleted
        // instance's saved account then goes through Forget, as on Android (#924).
        if (this.retained.get(entry.account)) this.detached.set(entry.account, entry.routes); else void this.removed(entry.account, entry.routes);
      }
      else if (entry.routes !== JSON.stringify(this.providers.get(id)!.routes)) {
        entry.off(); this.entries.delete(id); prior.set(id, entry.account.dispose());
      }
    }
    for (const provider of this.providers.values()) {
      if (provider.service !== 'twitch') continue;
      if (this.entries.has(provider.id)) continue;
      // In the desktop app every route, System network too, is awaited:
      // while playback holds another route, Twitch's newly chosen one waits.
      const route = this.twitchRoute(provider), routed = route !== undefined && this.dependencies.routes ? this.routed(route) : undefined;
      const account = this.dependencies.createAccount?.(provider.id, this.store, routed) ??
        new TwitchAppAccount(provider.id, { store: this.store, ...(routed ? { fetch: routed(createClosedBrowserFetch(admittedTwitchAppApi)) } : {}) });
      this.entries.set(provider.id, { account, off: account.subscribe(this.changed), routes: JSON.stringify(provider.routes) });
      const owned = () => this.entries.get(provider.id)?.account === account;
      void (prior.get(provider.id) ?? Promise.resolve()).then(async () => {
        if (!owned()) return;
        if (route === undefined) return account.readLocal();
        // A route starts before the account's first check, as ABEMA's
        // discovery waits for it; a route that never becomes ready refuses it.
        if (this.dependencies.routes) await this.dependencies.routes.ready('twitch', route);
        if (owned()) return account.restore();
      });
    }
  }
  // The route that carries a Twitch instance's account, discovery and
  // playback: its first route when that is System network, or in the desktop
  // app a saved route, as on Android (TwitchCatalogConnectionScreen,
  // AndroidTwitchProviderCatalog). A browser has no route transport, so there
  // only System network works.
  private twitchRoute(provider: AppProvider): string | undefined {
    const route = provider.routes[0];
    return route === 'system' || route !== undefined && this.dependencies.routes ? route : undefined;
  }
  // A desktop instance's account transport: each request waits until main
  // carries Twitch through this route, a saved route or System network, and
  // is refused, never sent over another route, while it is not ready or no
  // longer Twitch's. During playback another held route makes it wait.
  private routed(route: string): (transport: typeof fetch) => typeof fetch {
    const routes = this.dependencies.routes!;
    return transport => async (input, init) => {
      const signal = init?.signal ?? undefined;
      let abort = () => {};
      const ready = await new Promise<boolean>(resolve => {
        if (signal?.aborted) { resolve(false); return; }
        abort = () => resolve(false); signal?.addEventListener('abort', abort, { once: true });
        routes.ready('twitch', route).then(resolve, () => resolve(false));
      }).finally(() => signal?.removeEventListener('abort', abort));
      if (!ready || signal?.aborted) throw new TypeError('Route unavailable');
      return transport(input, init);
    };
  }
  // A deleted instance's Forget: it invalidates the account at once, so an
  // in-flight connect, poll or check cannot save, then clears the saved record.
  // As with Forget, revocation needs the instance's route; a saved route's
  // revocation is refused once that route no longer carries Twitch.
  private async removed(account: TwitchAppAccount, routes: string) {
    try { await account.forget({ localOnly: this.twitchRoute({ routes: JSON.parse(routes) } as AppProvider) === undefined }); } catch {}
    await account.dispose();
  }
  get(instanceId: string) {
    const provider = this.providers.get(instanceId);
    return this.admitted && provider && this.twitchRoute(provider) !== undefined ? this.entries.get(instanceId)?.account : undefined;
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
    if (!account) return { status: 'Reading saved Twitch account…', busy: true, connected: false, canForget: false };
    const value = account.observe(), route = this.twitchRoute(provider) !== undefined;
    // A browser runs no imported route; the desktop app runs them, so there
    // only an instance without a route has none, as Android asks for one.
    return { status: route || ['cleanup-unconfirmed', 'storage-failed'].includes(value.reason ?? '') ? status(value) :
      `${value.hasSavedGrant ? 'Saved Twitch account.' : 'Not connected.'} ${this.dependencies.routes ? 'Choose a route to use this provider.' :
        'The selected route is unavailable in this browser.'}`,
      busy: !route || ['restoring', 'requesting', 'polling', 'checking', 'forgetting'].includes(value.state), connected: route && value.connected,
      saved: value.hasSavedGrant, canForget: (value.hasSavedGrant || value.localRecordUncertain === true) && value.state !== 'forgetting',
      canCancel: route && (!!value.challenge || ['restoring', 'requesting', 'polling', 'checking'].includes(value.state)),
      ...(route && value.challenge ? { challenge: { code: value.challenge.userCode, url: value.challenge.verificationUri } } : {}) };
  }
  // Android's route startup status under Connection (providerStartupStatus).
  // Only the first route is tried here, so a failure with later routes reads
  // as Android's stopped startup, not as every route failing.
  connectionStatus(provider: AppProvider) {
    const count = provider.routes.length;
    if (!count) return 'Choose a route';
    if (!this.admitted) return 'Waiting for route';
    const route = this.routeName(provider.routes[0]), trying = `Trying 1 of ${count} · ${route}`, failed = count > 1 ? 'Connection stopped' : 'All configured routes failed';
    if (provider.service === 'abema') {
      const entry = this.abema.get(provider.id);
      if (!entry || !this.abemaRoute(provider)) return failed;
      return { idle: 'Waiting for route', trying, verified: `Using ${route}`, failed }[entry.state];
    }
    if (this.twitchRoute(provider) === undefined) return failed;
    const value = this.entries.get(provider.id)?.account.observe();
    if (!value || ['restoring', 'checking'].includes(value.state)) return trying;
    return value.reason === 'network' ? failed : `Using ${route}`;
  }
  private routeName(route: string) { return route === 'system' ? 'System network' : this.dependencies.routes?.name?.(route) ?? 'Saved route unavailable'; }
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
    await account.forget({ localOnly: this.twitchRoute(current) === undefined });
  }
  // System network, or in the desktop app a saved route it runs, which then
  // carries all of the instance's ABEMA traffic.
  private abemaRoute(provider: AppProvider) {
    const route = provider.routes[0];
    return route === 'system' || route !== undefined && this.dependencies.routes?.usable(route) === true;
  }
  private current(provider: AppProvider) {
    const current = this.providers.get(provider.id);
    return provider.service === 'abema' && current?.service === 'abema' && JSON.stringify(current.routes) === JSON.stringify(provider.routes);
  }
  private async publicAbema<T>(provider: AppProvider, run: (catalog: AbemaAppCatalog) => Promise<T>): Promise<T> {
    const entry = this.abema.get(provider.id), route = provider.routes[0];
    if (!entry || !this.current(provider) || !this.abemaRoute(provider)) throw Error('Provider connection unavailable.');
    // In the desktop app System network is awaited too, so discovery waits
    // while playback holds ABEMA's previous route.
    if (this.dependencies.routes && !await this.dependencies.routes.ready('abema', route)) throw Error('Provider connection unavailable.');
    if (this.abema.get(provider.id) !== entry) throw Error('Provider connection unavailable.');
    if (entry.state !== 'verified') { entry.state = 'trying'; this.changed(); }
    try {
      const result = await run(entry.catalog);
      if (this.abema.get(provider.id) !== entry) throw Error('Provider connection unavailable.');
      entry.state = 'verified'; this.changed(); return result;
    } catch (error) {
      // A refused input, a missing item or a requested wait is no route failure.
      const category = error instanceof AbemaAppChannelError ? error.category : undefined;
      if (!['INVALID_INPUT', 'NOT_FOUND', 'RATE_LIMITED', 'CANCELLED'].includes(category ?? '') && this.abema.get(provider.id) === entry) { entry.state = 'failed'; this.changed(); }
      else if (entry.state === 'trying') { entry.state = 'idle'; this.changed(); }
      throw error;
    }
  }
  async lookup(provider: AppProvider, input: string, signal: AbortSignal) {
    if (provider.service === 'abema') {
      const local = localPublicLink('abema', input);
      if (local && local.resource.intent !== 'CHANNEL') return local;
      return this.publicAbema(provider, catalog => catalog.lookup(input, signal));
    }
    return new TwitchAppCatalog(this.owned(provider)).lookup(input, signal);
  }
  refresh(provider: AppProvider, resource: AppResource, signal: AbortSignal) {
    return provider.service === 'abema' ? this.publicAbema(provider, catalog => catalog.refresh(resource, signal)) : new TwitchAppCatalog(this.owned(provider)).refresh(resource, signal);
  }
  // A pair past Twitch's stated expiry stays discoverable: its next request refreshes it.
  canDiscover(provider: AppProvider) {
    const account = this.get(provider.id);
    return provider.service === 'abema' ? this.abema.has(provider.id) && this.abemaRoute(provider) : account?.current() === true || account?.canRefresh() === true;
  }
  // The desktop app's ABEMA account adds Android's My List; a browser has no account to read it with.
  private myListAccess(provider: AppProvider): AppCatalogAccess {
    const view = this.dependencies.abema?.observe(provider.id);
    return view === undefined ? 'CHECKING' : view === 'failed' ? 'NOT_VERIFIED' : view.myList;
  }
  // Android's catalog capabilities. Twitch's History is never verified, as on
  // Android; its Continue watching needs requests this app does not make.
  catalog(provider: AppProvider) {
    return provider.service === 'abema' ? { browse: { id: 'channels', title: 'Channels' },
      collections: this.dependencies.abema ? [{ id: 'my_list', title: 'My List', access: this.myListAccess(provider) }] : [], initial: 'channels', search: true, lookup: true } :
      { browse: { id: 'live', title: 'Live channels' }, collections: [{ id: 'following', title: 'Following' }, { id: 'history', title: 'History', access: 'NOT_VERIFIED' as const }],
        initial: 'following', search: true, lookup: true, children: { kind: 'broadcaster', label: 'Browse videos', heading: 'Videos from' } };
  }
  // Android's account access for a Twitch instance without a usable grant.
  access(provider: AppProvider): AppCatalogAccess {
    if (this.canDiscover(provider)) return 'AVAILABLE';
    if (provider.service !== 'twitch' || this.twitchRoute(provider) === undefined) return 'NOT_VERIFIED';
    const value = this.entries.get(provider.id)?.account.observe();
    if (!value || ['restoring', 'checking'].includes(value.state)) return 'NOT_VERIFIED';
    return !value.hasSavedGrant ? 'AUTHORIZATION_REQUIRED' : value.reason === 'expired' || value.reason === 'denied' ? 'RECONNECT_REQUIRED' : 'NOT_VERIFIED';
  }
  browse(provider: AppProvider, query: AppCatalogQuery, cursor: string | undefined, signal: AbortSignal) {
    if (provider.service === 'abema') {
      const abema = this.dependencies.abema;
      if ('collection' in query && query.collection === 'my_list' && abema) {
        if (!this.current(provider)) throw Error('Provider connection unavailable.');
        return Promise.race([abema.myList(provider.id, cursor), new Promise<never>((_, reject) => {
          if (signal.aborted) reject(Error('Cancelled')); else signal.addEventListener('abort', () => reject(Error('Cancelled')), { once: true });
        })]);
      }
      if ('parent' in query || 'collection' in query && query.collection !== 'channels') throw Error('Catalogue unavailable.');
      return this.publicAbema(provider, catalog => catalog.browse(query as AbemaAppChannelQuery, cursor, signal));
    }
    if ('collection' in query && !['live', 'following'].includes(query.collection)) throw Error('Catalogue unavailable.');
    const account = this.owned(provider); return new TwitchAppCatalog(account).browse(query as TwitchAppQuery, account.userId(), cursor, signal);
  }
  // Whether this adapter lists a collection's episodes: an ABEMA series or
  // exact season. The picker offers them by the shared core's rule (#550, #991).
  collectionEpisodes(provider: AppProvider, resource: AppResource) { return provider.service === 'abema' && abemaAppSeriesParent(resource) !== undefined; }
  // Over the instance's route, as its other ABEMA discovery.
  async episodes(provider: AppProvider, parent: AppResource, group: string | undefined, cursor: string | undefined, signal: AbortSignal) {
    const entry = this.abema.get(provider.id), route = provider.routes[0];
    if (!this.collectionEpisodes(provider, parent)) throw new AppEpisodesError('UNSUPPORTED');
    if (!entry || !this.current(provider) || !this.abemaRoute(provider)) throw new AppEpisodesError('NOT_VERIFIED');
    if (route !== 'system' && !await this.dependencies.routes?.ready('abema', route)) throw new AppEpisodesError('NOT_VERIFIED');
    if (this.abema.get(provider.id) !== entry) throw new AppEpisodesError('ACCESS_REQUIRED');
    const page = await entry.series.browse(parent, group, cursor, signal);
    if (this.abema.get(provider.id) !== entry) throw new AppEpisodesError('ACCESS_REQUIRED');
    return page;
  }
}
