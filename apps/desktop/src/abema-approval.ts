import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BaseWindow, ipcMain, net, screen, session, WebContentsView, type Session, type WebContents } from 'electron';
import {
  ABEMA_EMAIL_FILTER, AbemaAccountError, accountResponseLimit,
  abemaApprovalNavigationAllowed, abemaApprovalPartition, abemaApprovalRequestAllowed, abemaApprovalResourceAllowed, abemaEmailRegistrationId,
  abemaEmailRequestFromPage, abemaTrustedEmailPage, accountJsonContentType, approvalText, APPROVAL_WINDOW, approvalBarHeight, approvalWindowBounds,
  parseAbemaEmailCandidate, signInTranslateLabel, strictAccountUtf8,
} from './abema-account-policy.js';
import type { AbemaAccountCore, AbemaAccountGrant, ApprovalText } from './abema-account-policy.js';
import type {
  AbemaApprovalAttempt, AbemaApprovalHost, AbemaApprovalReply, AbemaApprovalResponseRule, AbemaApprovalWindow, AbemaRenewalAttempt,
} from './abema-account.js';
import type { RouteManager } from './route-manager.js';
import type { SignInPageTranslation, SignInTranslations } from './sign-in-page-translation.js';

const here = dirname(fileURLToPath(import.meta.url));
// The bar's channels (abema-approval-bar.cts uses the same names).
export const APPROVAL_BAR_CHANNELS = {
  status: 'tachiai:abema-approval:status', return: 'tachiai:abema-approval:return', height: 'tachiai:abema-approval:height',
  // The Translate checkbox (#1936): main shows it checked or not, or hides
  // it (null), and the bar reports the user's choice.
  translate: 'tachiai:abema-approval:translate', translateSet: 'tachiai:abema-approval:translate-set',
} as const;
// The bar's own in-memory profile; it loads nothing from the network.
const BAR_PARTITION = 'abema-approval-bar';
// Until the bar reports its content's height.
const BAR_INITIAL_HEIGHT = 112;


// Android's heading: a back control labelled Return to Tachiai, the title, the
// Translate checkbox (#1936, shown only where the page can be translated) and
// the status line below, shown whole as Android's is (the bar's view is sized
// to it). Static: no script runs in the page itself (the CSP allows none); the
// bar's preload sets the status and the checkbox, reports the content's
// height, the button and the checkbox.
const barPage = (text: ApprovalText, translate: string) => `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>${text.title}</title><style>
:root { color-scheme: dark light; --background: #171a1c; --text: #e8ecee; --muted: #bac7c4; }
@media (prefers-color-scheme: light) { :root { --background: #faf8f3; --text: #202628; --muted: #54615d; } }
html, body { margin: 0; height: 100%; overflow: hidden; background: var(--background); color: var(--text); font: 16px system-ui, sans-serif; }
header { display: flex; align-items: center; height: 48px; }
button { width: 48px; height: 48px; border: 0; border-radius: 50%; background: transparent; color: inherit; font-size: 22px; cursor: pointer; }
button:focus-visible { outline: 2px solid currentColor; }
h1 { flex: 1; margin: 0; font-size: 20px; font-weight: 500; }
label { display: flex; align-items: center; gap: 4px; min-height: 44px; padding: 0 16px 0 8px; white-space: nowrap; cursor: pointer; }
label[hidden] { display: none; }
input { width: 18px; height: 18px; margin: 0; accent-color: currentColor; cursor: pointer; }
p { margin: 0; padding: 8px 16px; color: var(--muted); line-height: 1.35; }
</style></head><body><header><button id="return" type="button" aria-label="${text.return}">←</button><h1>${text.title}</h1>
<label id="translate-choice" hidden><input id="translate" type="checkbox">${translate}</label></header>
<p id="status" role="status">${text.preparing}</p></body></html>`)}`;

interface View {
  window: BaseWindow;
  bar: WebContents;
  page: WebContents;
  status: string;
  // The bar's content height as its page last reported it (CSS pixels), and
  // the window's layout.
  barContent?: number;
  layout: () => void;
  // Android's owner watch: the attempt is checked at the core's interval.
  watch?: NodeJS.Timeout;
  // The page's translation (#1936), where it can be translated, and the
  // Translate checkbox's state, unknown until read.
  translation?: SignInPageTranslation;
  translate?: boolean;
}
// An automatic renewal's hidden browser (Android's AbemaRenewalBrowserService).
interface Hidden {
  window: BaseWindow;
  page: WebContents;
  attempt: AbemaRenewalAttempt;
  captured?: AbemaAccountGrant;
  commit?: NodeJS.Timeout;
  started: boolean;
  committed: boolean;
  // Closes the browser and answers the renewal; only the first call counts.
  finish(grant?: AbemaAccountGrant): void;
}
interface Owned {
  session: Session;
  // Set while the session follows the app's route; a session that lost it
  // refuses every request.
  routed: boolean;
  attempt?: AbemaApprovalAttempt;
  view?: View;
  renewal?: Hidden;
  // Verification requests in flight from main, which the session admits.
  requests: number;
}

// ABEMA's sign-in window (#882), ported from Android's approval Activity and
// AbemaApprovalBrowserRuntime. One window per sign-in: a Tachiai-owned bar
// (Android's heading, Return to Tachiai and status line) above ABEMA's own
// account pages. ABEMA's view has a separate, persistent browser profile per
// provider instance, uses the same route as the app's ABEMA traffic, and gets
// no preload or bridge; no script is injected. The bar has its own profile,
// loads only its static page and never provider content. Main only observes
// ABEMA's own `GET /v1/users/{id}/email` from an abema.tv page and keeps its
// Authorization header in memory. URLs, headers, ids and tokens are never
// logged.
export class AbemaApprovalBrowsers implements AbemaApprovalHost {
  private readonly owned = new Map<string, Owned>();
  private readonly sessions = new WeakMap<Session, Owned>();
  private barSession?: Session;
  private readonly text: ApprovalText;
  private readonly barPage: string;
  // `icon` is the app window's own icon, where the platform takes one from
  // the window; `translations` translates the page (#1936).
  constructor(private readonly routes: RouteManager, private readonly core: AbemaAccountCore, private readonly development: boolean,
    private readonly icon?: string, private readonly translations?: SignInTranslations) {
    this.text = approvalText(core); this.barPage = barPage(this.text, signInTranslateLabel(core));
    // Android's owner watch: a sign-in whose route was replaced ends at once.
    routes.subscribe(() => {
      for (const owned of this.owned.values()) {
        if (owned.renewal && !owned.renewal.attempt.current()) owned.renewal.finish();
        if (owned.view && owned.attempt && !owned.attempt.current()) this.refuse(owned);
      }
    });
    // Return to Tachiai, only from a current bar's top frame.
    ipcMain.on(APPROVAL_BAR_CHANNELS.return, (event, ...args: unknown[]) => {
      if (args.length !== 0 || !event.senderFrame || event.senderFrame.parent !== null) return;
      for (const owned of this.owned.values())
        if (owned.view?.bar === event.sender) { owned.view.window.close(); return; }
    });
    // The bar's content height, only from a current bar's top frame: the bar
    // is as tall as its heading and whole status line, and ABEMA's page below it.
    ipcMain.on(APPROVAL_BAR_CHANNELS.height, (event, ...args: unknown[]) => {
      if (args.length !== 1 || typeof args[0] !== 'number' || !Number.isFinite(args[0]) || !event.senderFrame || event.senderFrame.parent !== null) return;
      for (const owned of this.owned.values()) {
        const view = owned.view;
        if (view?.bar !== event.sender) continue;
        if (view.barContent !== args[0]) { view.barContent = args[0]; view.layout(); }
        return;
      }
    });
    // The Translate checkbox, only from a current bar's top frame: the page
    // is translated while it is checked, and the device remembers it.
    ipcMain.on(APPROVAL_BAR_CHANNELS.translateSet, (event, ...args: unknown[]) => {
      if (args.length !== 1 || typeof args[0] !== 'boolean' || !event.senderFrame || event.senderFrame.parent !== null) return;
      for (const owned of this.owned.values()) {
        const view = owned.view;
        if (view?.bar !== event.sender || !view.translation) continue;
        view.translate = args[0];
        view.translation.set(args[0]);
        void this.translations?.setChecked(args[0]);
        return;
      }
    });
  }

  // Whether a session is one of the sign-in windows' profiles.
  owns(target: Session | undefined): boolean { return target !== undefined && this.sessions.has(target); }

  private status(owned: Owned, text: string) {
    const view = owned.view;
    if (!view || view.bar.isDestroyed()) return;
    view.status = text;
    view.bar.send(APPROVAL_BAR_CHANNELS.status, text);
  }
  // Android's refuse(): the sign-in ends without returning to Tachiai.
  private refuse(owned: Owned) {
    owned.renewal?.finish();
    const attempt = owned.attempt, view = owned.view;
    if (!attempt || !view) return;
    this.discard(owned, view);
    attempt.refused();
  }
  private discard(owned: Owned, view: View) {
    clearInterval(view.watch);
    view.translation?.close();
    if (owned.view === view) { owned.view = undefined; owned.attempt = undefined; }
    if (!view.window.isDestroyed()) view.window.destroy();
    for (const contents of [view.page, view.bar]) if (!contents.isDestroyed()) contents.close();
  }

  private bar(): Session {
    if (this.barSession) return this.barSession;
    const target = this.barSession = session.fromPartition(BAR_PARTITION);
    target.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    target.setPermissionCheckHandler(() => false);
    target.on('will-download', event => event.preventDefault());
    target.setSpellCheckerEnabled(false);
    // The bar loads only its own static data: page (Electron passes data:
    // navigations through webRequest too) and never makes a network request.
    target.webRequest.onBeforeRequest((details, callback) =>
      callback({ cancel: details.url !== this.barPage || details.resourceType !== 'mainFrame' }));
    return target;
  }

  // The instance's sign-in profile, following ABEMA's route.
  private async prepare(instanceId: string): Promise<Owned> {
    const owned = this.own(instanceId);
    if (!await this.attach(owned)) throw new AbemaAccountError('TEMPORARY');
    return owned;
  }
  // Whether the profile follows ABEMA's route; one that lost it may attach
  // again, and its listeners stay. Attaching waits for any route work already
  // queued, such as a route starting.
  private async attach(owned: Owned): Promise<boolean> {
    if (!owned.routed) owned.routed = await this.routes.attach(owned.session, () => { owned.routed = false; this.refuse(owned); });
    return owned.routed;
  }
  // The instance's sign-in profile and its request policy, which refuses
  // every request until the profile follows ABEMA's route.
  private own(instanceId: string): Owned {
    const known = this.owned.get(instanceId);
    if (known) return known;
    const target = session.fromPartition(abemaApprovalPartition(instanceId));
    const owned: Owned = { session: target, routed: false, requests: 0 };
    this.owned.set(instanceId, owned); this.sessions.set(target, owned);
    target.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    target.setPermissionCheckHandler(() => false);
    target.on('will-download', event => { event.preventDefault(); this.status(owned, this.text.downloads); });
    target.setSpellCheckerEnabled(false);
    // Electron allows one listener per event per session; these are this
    // session's only ones. Anything outside the sign-in policy, outside
    // ABEMA's routed hosts, or while ABEMA's route is not ready is refused,
    // as is everything while no sign-in or check is running.
    target.webRequest.onBeforeRequest((details, callback) => {
      // The window's own requests only while its sign-in is current, which
    // includes ABEMA's route being the one it began on (Android re-checks its
    // route owner on every request).
    const admitted = owned.routed && (owned.view !== undefined && owned.attempt?.current() === true || owned.renewal?.attempt.current() === true ||
        owned.requests > 0) &&
        abemaApprovalRequestAllowed(this.core, details.url, details.method, details.resourceType === 'mainFrame') &&
        this.routes.carries('abema', details.url) && !this.routes.blocks(details.url);
      callback({ cancel: !admitted });
    });
    // One listener for the email observation and Android's region check: the
    // region resource is sent with only Accept and a canonical ABEMA Origin;
    // one carrying credentials or several Origins ends the sign-in.
    // The two region resources, exactly (the core's policy).
    const regions = this.core.abemaApprovalPolicy().regionUrls;
    target.webRequest.onBeforeSendHeaders({ urls: [ABEMA_EMAIL_FILTER, ...regions] }, (details, callback) => {
      if (!regions.includes(details.url)) {
        try { this.observe(owned, details); } catch {}
        callback({});
        return;
      }
      const headers = Object.entries(details.requestHeaders);
      const origins = headers.filter(([name]) => name.toLowerCase() === 'origin').map(([, value]) => value);
      if (!this.core.abemaApprovalRegionRequestAllowed(details.url, headers.map(([name]) => name), origins)) {
        callback({ cancel: true }); this.refuse(owned); return;
      }
      const agent = headers.find(([name]) => name.toLowerCase() === 'user-agent')?.[1];
      callback({ requestHeaders: { Accept: '*/*', ...(agent ? { 'User-Agent': agent } : {}), ...(origins.length ? { Origin: origins[0] } : {}) } });
    });
    // A redirect or an unexpected CORS grant refuses the sign-in; a 403 is
    // ABEMA rejecting the route's region. No cookie is kept from it.
    target.webRequest.onHeadersReceived({ urls: regions }, (details, callback) => {
      const headers = Object.entries(details.responseHeaders ?? {});
      const grants = headers.filter(([name]) => name.toLowerCase() === 'access-control-allow-origin').flatMap(([, values]) => values);
      const reply = this.core.abemaApprovalRegionReply(details.statusCode, grants);
      if (reply === 'redirectRefused' || reply === 'invalid') {
        callback({ cancel: true }); this.refuse(owned); return;
      }
      if (reply === 'rejected' && owned.attempt?.current()) this.status(owned, this.text.region);
      // An automatic renewal ends at a region rejection.
      if (reply === 'rejected' && details.webContents && details.webContents === owned.renewal?.page) owned.renewal.finish();
      callback({ responseHeaders: Object.fromEntries(headers.filter(([name]) => name.toLowerCase() !== 'set-cookie')) });
    });
    target.webRequest.onErrorOccurred({ urls: regions }, details => {
      // A refused or abandoned request is not a failed check.
      if (details.error !== 'net::ERR_BLOCKED_BY_CLIENT' && details.error !== 'net::ERR_ABORTED' &&
        (owned.attempt?.current() || owned.renewal?.attempt.current())) this.refuse(owned);
    });
    return owned;
  }

  // Android's capture rule: the attempt is current, the request comes from
  // this attempt's ABEMA view while its main frame shows an allowed abema.tv
  // page, from that page's origin, and is ABEMA's own email request.
  private observe(owned: Owned, details: Electron.OnBeforeSendHeadersListenerDetails) {
    const hidden = owned.renewal;
    if (hidden && details.webContents === hidden.page) { this.observeRenewal(hidden, details); return; }
    const attempt = owned.attempt, view = owned.view;
    if (!attempt || !view || view.page.isDestroyed() || !attempt.current() || details.webContents !== view.page) return;
    if (!abemaTrustedEmailPage(this.core, view.page.getURL()) || abemaEmailRegistrationId(this.core, details.url) === undefined) return;
    if (!abemaEmailRequestFromPage(this.core, details.requestHeaders, details.initiatorOrigin)) return;
    const candidate = parseAbemaEmailCandidate(this.core, details.url, details.method, details.requestHeaders, Date.now());
    if (attempt.current() && owned.view === view) attempt.candidate(candidate);
  }

  // The same rule for an automatic renewal, which takes the first grant only
  // and then closes its browser at once (Android's automatic return).
  private observeRenewal(hidden: Hidden, details: Electron.OnBeforeSendHeadersListenerDetails) {
    if (hidden.captured || hidden.page.isDestroyed() || !hidden.attempt.current()) return;
    if (!abemaTrustedEmailPage(this.core, hidden.page.getURL()) || abemaEmailRegistrationId(this.core, details.url) === undefined) return;
    if (!abemaEmailRequestFromPage(this.core, details.requestHeaders, details.initiatorOrigin)) return;
    const candidate = parseAbemaEmailCandidate(this.core, details.url, details.method, details.requestHeaders, Date.now());
    if (!candidate || !hidden.attempt.current()) return;
    hidden.captured = candidate;
    setImmediate(() => hidden.finish(candidate));
  }

  // The ABEMA view's own policy, in place of the app's (main.ts applies one
  // or the other to every new WebContents by its session).
  harden(contents: WebContents): void {
    const owned = this.sessions.get(contents.session);
    const refused = () => { if (owned?.attempt?.current()) this.status(owned, this.text.destination); };
    contents.on('will-navigate', event => { if (!abemaApprovalNavigationAllowed(this.core, event.url)) { event.preventDefault(); refused(); } });
    // Subframes follow the resource rule; a new frame's blank document loads nothing.
    const frame = (url: string, mainFrame: boolean) => mainFrame ? abemaApprovalNavigationAllowed(this.core, url) :
      url === 'about:blank' || url === 'about:srcdoc' || abemaApprovalResourceAllowed(this.core, url);
    contents.on('will-redirect', event => { if (!frame(event.url, event.isMainFrame)) { event.preventDefault(); if (event.isMainFrame) refused(); } });
    contents.on('will-frame-navigate', event => { if (!frame(event.url, event.isMainFrame)) { event.preventDefault(); if (event.isMainFrame) refused(); } });
    contents.on('will-attach-webview', event => event.preventDefault());
    // A page's beforeunload never keeps the window open.
    contents.on('will-prevent-unload', event => event.preventDefault());
    contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    // No new windows, and nothing opens outside.
    contents.setWindowOpenHandler(() => { refused(); return { action: 'deny' }; });
    if (!owned) return;
    const mine = () => owned.view?.page === contents && owned.attempt?.current() === true;
    // An automatic renewal fails at a main-frame network or HTTP error, a TLS
    // error or a lost renderer (Android's fatal automatic resources).
    const renewal = () => owned.renewal?.page === contents ? owned.renewal : undefined;
    contents.on('did-fail-load', (_event, code, _description, _url, mainFrame) => { if (mainFrame && code !== -3) renewal()?.finish(); });
    contents.on('did-navigate', (_event, _url, code) => { if (code >= 400) renewal()?.finish(); });
    // Android's page status lines, and its refusals: a TLS error or a lost
    // renderer ends the sign-in.
    contents.on('did-fail-load', (_event, code, _description, _url, mainFrame) => {
      // -3 is an abandoned navigation, not a failure.
      if (mainFrame && code !== -3 && mine()) this.status(owned, this.text.network);
    });
    contents.on('did-navigate', (_event, _url, code) => { if (code >= 400 && mine()) this.status(owned, this.text.http); });
    contents.on('certificate-error', (event, _url, _error, _certificate, callback) => {
      event.preventDefault(); callback(false);
      renewal()?.finish();
      if (owned.view?.page === contents) this.refuse(owned);
    });
    contents.on('render-process-gone', () => { renewal()?.finish(); if (owned.view?.page === contents) this.refuse(owned); });
  }

  route(): string { return this.routes.identity('abema'); }
  routeAssigned(): boolean {
    const assignment = this.routes.identity('abema').split('#')[0];
    return assignment !== 'pending' && assignment !== 'conflict';
  }

  // A deleted provider instance: its window closes and its profile's cookies,
  // storage and cache are cleared. (Electron cannot drop a loaded partition's
  // directory while running; it stays, empty.)
  async clear(instanceId: string): Promise<void> {
    const known = this.owned.get(instanceId);
    known?.renewal?.finish();
    if (known?.view) this.discard(known, known.view);
    if (known) known.attempt = undefined;
    const target = known?.session ?? session.fromPartition(abemaApprovalPartition(instanceId));
    await target.clearStorageData();
    await target.clearCache();
    await target.clearAuthCache();
  }

  // Opens the window at once, as Android shows its Activity, with its
  // Preparing status: Sign in again first clears the profile's cookies,
  // storage and cache; then the profile follows ABEMA's route, which may
  // still be starting, and ABEMA's page loads once that route carries it.
  async open(attempt: AbemaApprovalAttempt, fresh: boolean): Promise<AbemaApprovalWindow | undefined> {
    const owned = this.own(attempt.instanceId);
    if (owned.view || !attempt.current()) return undefined;
    // A sign-in takes the browser from an automatic renewal.
    owned.renewal?.finish();
    const preferences = this.preferences();
    // Wide enough for ABEMA's desktop site, on the display of the app's window
    // (the focused one, else any that is not a sign-in window).
    const signIn = (candidate: BaseWindow) => [...this.owned.values()].some(other => other.view?.window === candidate);
    const anchor = [BaseWindow.getFocusedWindow(), ...BaseWindow.getAllWindows()]
      .find(candidate => candidate !== null && !candidate.isDestroyed() && !signIn(candidate));
    const display = anchor ? screen.getDisplayMatching(anchor.getBounds()) : screen.getPrimaryDisplay();
    const window = new BaseWindow({ ...approvalWindowBounds(display.workArea), minWidth: APPROVAL_WINDOW.minWidth, minHeight: APPROVAL_WINDOW.minHeight,
      title: this.text.title, backgroundColor: '#171a1c', ...(this.icon ? { icon: this.icon } : {}), show: false });
    // Like Android's approval screen, no menu bar (Linux and Windows show
    // Electron's default one otherwise).
    if (process.platform !== 'darwin') window.removeMenu();
    const bar = new WebContentsView({ webPreferences: { ...preferences, session: this.bar(), preload: join(here, 'abema-approval-bar.cjs') } });
    // The bar's own dark background, never a white strip, until its page shows.
    bar.setBackgroundColor('#171a1c');
    const page = new WebContentsView({ webPreferences: { ...preferences, session: owned.session } });
    window.contentView.addChildView(bar); window.contentView.addChildView(page);
    const layout = () => {
      if (window.isDestroyed() || bar.webContents.isDestroyed()) return;
      const { width, height } = window.getContentBounds();
      const top = view.barContent === undefined ? Math.min(BAR_INITIAL_HEIGHT, height) :
        approvalBarHeight(view.barContent, bar.webContents.getZoomFactor(), height);
      bar.setBounds({ x: 0, y: 0, width, height: top });
      page.setBounds({ x: 0, y: top, width, height: Math.max(0, height - top) });
      view.translation?.layout(page.getBounds());
    };
    const view: View = { window, bar: bar.webContents, page: page.webContents, status: this.text.preparing, layout };
    const translations = this.translations?.available ? this.translations : undefined;
    if (translations) view.translation = translations.attach(window, page, 'abema', attempt.instanceId);
    layout(); window.on('resize', layout);
    owned.view = view; owned.attempt = attempt;
    // Android's owner watch (#1553): besides a replaced route, a sign-in whose
    // attempt stopped being current (ended or past its deadline) ends at the
    // core's interval.
    view.watch = setInterval(() => { if (owned.view === view && !attempt.current()) this.refuse(owned); },
      this.core.abemaApprovalPolicy().ownerWatchMs);
    let closing = false;
    // The checkbox shows once its stored state is known, only where the
    // page can be translated.
    // (The bar is still loading during its did-finish-load, so its own
    // flag says when it can take the state.)
    let barLoaded = false;
    const checkbox = () => {
      if (barLoaded && !view.bar.isDestroyed()) view.bar.send(APPROVAL_BAR_CHANNELS.translate, view.translation ? view.translate ?? null : null);
    };
    bar.webContents.on('did-finish-load', () => {
      if (!view.bar.isDestroyed()) view.bar.send(APPROVAL_BAR_CHANNELS.status, view.status);
      barLoaded = true;
      checkbox();
    });
    if (translations) {
      void translations.checked().then(on => {
        // A choice made meanwhile is newer than what was read.
        if (owned.view !== view || view.translate !== undefined) return;
        view.translate = on;
        view.translation?.set(on);
        checkbox();
      });
    }
    // Closing the window is Return to Tachiai.
    window.once('closed', () => {
      const returning = !closing && owned.view === view;
      this.discard(owned, view);
      if (returning) attempt.closed();
    });
    // Without its bar the window has no Return to Tachiai or status: the sign-in ends.
    void bar.webContents.loadURL(this.barPage).catch(() => { if (owned.view === view) this.refuse(owned); });
    window.show();
    const handle = {
      close: () => { closing = true; this.discard(owned, view); },
    };
    void (async () => {
      if (fresh) {
        this.status(owned, this.text.clearing);
        // Android's session reset deadline (#1553): clearing that does not
        // finish within the core's limit ends the sign-in, as a failed one does.
        let resetTimer: NodeJS.Timeout | undefined;
        const resetDeadline = new Promise<never>((_resolve, reject) => {
          resetTimer = setTimeout(() => reject(new Error('reset deadline')), this.core.abemaApprovalPolicy().sessionResetMs);
        });
        const clearing = (async () => {
          await owned.session.clearStorageData(); await owned.session.clearCache(); await owned.session.clearAuthCache();
        })();
        clearing.catch(() => {}); // A late failure after the deadline has nothing left to end.
        try { await Promise.race([clearing, resetDeadline]); } catch { if (owned.view === view) this.refuse(owned); return; }
        finally { clearTimeout(resetTimer); }
        this.status(owned, this.text.preparing);
      }
      // ABEMA's route must carry the page from its first request. A profile
      // that cannot follow it ends the sign-in, as Android's route preparation does.
      const routed = await this.attach(owned);
      if (owned.view !== view) return;
      if (!routed) { this.refuse(owned); return; }
      const ready = await this.routes.settled('abema') && !this.routes.blocks(this.core.abemaApprovalPolicy().startUrl);
      if (owned.view !== view) return;
      if (!ready || !attempt.current()) { this.refuse(owned); return; }
      this.status(owned, this.text.instructions);
      void view.page.loadURL(this.core.abemaApprovalPolicy().startUrl).catch(() => {});
    })();
    return handle;
  }

  private preferences() {
    return {
      contextIsolation: true, sandbox: true, nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
      webSecurity: true, allowRunningInsecureContent: false, webviewTag: false, spellcheck: false, disableDialogs: true,
      navigateOnDragDrop: false, devTools: this.development,
    };
  }

  // An automatic renewal (#969), ported from Android's AbemaRenewalBrowserService:
  // ABEMA's account page in a window that is never shown, with the instance's
  // remembered profile and the same request policy, route and email
  // observation as a sign-in, but no bar, no reset and no input. The first
  // grant ABEMA's own email request carries closes it and is returned. It
  // fails at a main-frame network or HTTP error, a region rejection, a TLS
  // error, a lost renderer or route, a page that has not committed 30 seconds
  // after it started, or the renewal's own end.
  renew(attempt: AbemaRenewalAttempt, signal: AbortSignal): Promise<AbemaAccountGrant | undefined> {
    const owned = this.own(attempt.instanceId);
    if (owned.view || owned.renewal || !attempt.current() || signal.aborted) return Promise.resolve(undefined);
    return new Promise(resolve => {
      const window = new BaseWindow({ width: 520, height: 820, title: this.text.title, show: false });
      // Hidden pages are not throttled, so the page runs as Android's measured, unattached WebView does.
      const view = new WebContentsView({ webPreferences: { ...this.preferences(), session: owned.session, backgroundThrottling: false } });
      window.contentView.addChildView(view);
      view.setBounds({ x: 0, y: 0, width: 520, height: 820 });
      const page = view.webContents;
      page.setAudioMuted(true);
      let done = false;
      const hidden: Hidden = { window, page, attempt, started: false, committed: false, finish: grant => {
        if (done) return;
        done = true;
        signal.removeEventListener('abort', stop);
        clearTimeout(hidden.commit);
        if (owned.renewal === hidden) owned.renewal = undefined;
        if (!window.isDestroyed()) window.destroy();
        if (!page.isDestroyed()) page.close();
        resolve(grant && attempt.current() ? grant : undefined);
      } };
      const stop = () => hidden.finish();
      signal.addEventListener('abort', stop, { once: true });
      owned.renewal = hidden;
      window.once('closed', () => hidden.finish());
      page.on('did-start-navigation', details => {
        if (!details.isMainFrame || details.isSameDocument || hidden.started) return;
        hidden.started = true;
        hidden.commit = setTimeout(() => { if (!hidden.committed) hidden.finish(); }, this.core.abemaApprovalPolicy().automaticCommitLimitMs);
      });
      page.on('did-navigate', () => { hidden.committed = true; });
      void (async () => {
        const routed = await this.attach(owned);
        if (owned.renewal !== hidden) return;
        if (!routed) { hidden.finish(); return; }
        const ready = await this.routes.settled('abema') && !this.routes.blocks(this.core.abemaApprovalPolicy().startUrl);
        if (owned.renewal !== hidden) return;
        if (!ready || !attempt.current()) { hidden.finish(); return; }
        void page.loadURL(this.core.abemaApprovalPolicy().startUrl).catch(() => {});
      })();
    });
  }

  // One GET over the route, bound to the sign-in profile so the same route
  // and session policy apply, without cookies, following no redirect. Proxy
  // credentials are answered only for the dispatcher; a server's challenge
  // is refused.
  async request(instanceId: string, url: string, bearer: string, signal: AbortSignal,
    response: AbemaApprovalResponseRule = { limit: accountResponseLimit(this.core), contentType: value => accountJsonContentType(this.core, value) }): Promise<AbemaApprovalReply> {
    const { limit, contentType } = response;
    const owned = await this.prepare(instanceId);
    if (!await this.routes.settled('abema') || signal.aborted) throw new AbemaAccountError(signal.aborted ? 'CANCELLED' : 'TEMPORARY');
    if (!abemaApprovalResourceAllowed(this.core, url) || !this.routes.carries('abema', url) || this.routes.blocks(url)) throw new AbemaAccountError('TEMPORARY');
    owned.requests++;
    try {
      return await new Promise<AbemaApprovalReply>((resolve, reject) => {
        const request = net.request({ method: 'GET', url, session: owned.session, redirect: 'manual', useSessionCookies: false, cache: 'no-store' });
        let settled = false;
        const finish = (run: () => void) => { if (!settled) { settled = true; signal.removeEventListener('abort', stop); run(); } };
        const stop = () => { finish(() => reject(new AbemaAccountError('CANCELLED'))); try { request.abort(); } catch {} };
        if (signal.aborted) { stop(); return; }
        signal.addEventListener('abort', stop, { once: true });
        request.setHeader('Accept', 'application/json');
        request.setHeader('Authorization', `Bearer ${bearer}`);
        request.on('login', (authInfo, callback) => {
          const credentials = authInfo.isProxy ? this.routes.credentials(authInfo) : undefined;
          if (credentials) callback(credentials.username, credentials.password); else callback();
        });
        // A redirect fails as a request without an answer, as the page's
        // fetches and Android's requests do (#1237); its status is not read.
        request.on('redirect', () => { finish(() => reject(new AbemaAccountError('TEMPORARY'))); try { request.abort(); } catch {} });
        request.on('error', () => finish(() => reject(new AbemaAccountError('TEMPORARY'))));
        request.on('abort', () => finish(() => reject(new AbemaAccountError('CANCELLED'))));
        request.on('response', response => {
          const status = response.statusCode;
          const header = (name: string) => { const value = response.headers[name]; return Array.isArray(value) ? (value.length === 1 ? value[0] : undefined) : value; };
          if (status !== 200) {
            const retryAfter = status === 429 ? header('retry-after') : undefined;
            finish(() => resolve(retryAfter === undefined ? { status } : { status, retryAfter })); try { request.abort(); } catch {} return;
          }
          const type = header('content-type'), lengthText = header('content-length'), encoding = header('content-encoding');
          // Chromium decodes a compressed body; its Content-Length is then the encoded size.
          const encoded = encoding !== undefined && encoding.toLowerCase() !== 'identity';
          const length = lengthText === undefined ? -1 : /^\d{1,9}$/.test(lengthText) ? (encoded ? -1 : Number(lengthText)) : Infinity;
          if (!contentType(type) || length > limit) {
            finish(() => reject(new AbemaAccountError('REFUSED'))); try { request.abort(); } catch {} return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', chunk => {
            size += chunk.byteLength;
            if (size > limit) { finish(() => reject(new AbemaAccountError('REFUSED'))); try { request.abort(); } catch {} return; }
            chunks.push(chunk);
          });
          response.on('error', () => finish(() => reject(new AbemaAccountError('TEMPORARY'))));
          response.on('end', () => finish(() => {
            if (length >= 0 && length !== size) { reject(new AbemaAccountError('REFUSED')); return; }
            try { resolve({ status, body: strictAccountUtf8(Buffer.concat(chunks)) }); }
            catch { reject(new AbemaAccountError('REFUSED')); }
          }));
        });
        request.end();
      });
    } finally { owned.requests--; }
  }

  // Whether a login challenge from this contents may be answered: only proxy
  // challenges, from a sign-in window, to the dispatcher (checked by the
  // route manager's credentials()).
  answersLogin(contents: WebContents | null, isProxy: boolean): boolean {
    return contents !== null && isProxy && this.owns(contents.session);
  }

  close(): void {
    for (const owned of this.owned.values()) {
      owned.renewal?.finish();
      const view = owned.view; if (view) this.discard(owned, view); owned.attempt = undefined;
    }
  }
}
