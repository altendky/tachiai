import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, Menu, net, powerSaveBlocker, protocol, safeStorage, session, shell, systemPreferences, type Session, type WebContents } from 'electron';
import { AbemaAccounts } from './abema-account.js';
import { ABEMA_ACCOUNT_CHANNELS, installAbemaAccountIpc } from './abema-account-ipc.js';
import { AbemaPlaybackAccounts } from './abema-playback-account.js';
import { installAbemaPlaybackIpc } from './abema-playback-ipc.js';
import { AbemaAccountStore } from './abema-account-store.js';
import { AbemaApprovalBrowsers } from './abema-approval.js';
import { AbemaRenewalLedgerStore } from './abema-renewal-ledger.js';
import {
  abemaRuntimeLimits, abemaRuntimePins, AbemaRuntimeStore, electronRuntimeFetch, RUNTIME_CACHE, RUNTIME_DIRECTORY, serveAbemaRuntime,
} from './abema-runtime.js';
import { applicationMenuTemplate, devToolsShortcut } from './app-menu.js';
import { APP_SCHEME_PRIVILEGES, installAppProtocol } from './app-protocol.js';
import type { DesktopStartupFailure, Text } from '../../../build/core/node/tachiai_core_web.js';
import { coreDirectory, loadCore, loadModel, useModelDirectory, type TachiaiCore, type TachiaiModel } from './core.js';
import { DIAGNOSTIC_LOG_DIRECTORY, DiagnosticLog, installDiagnosticIpc } from './diagnostic-log.js';
import { inspectionPort } from './inspection.js';
import { electronJsaNamesFetch, JsaNamesStorage, JsaNamesUpdates } from './jsa-names.js';
import { installKeepAwakeIpc, KeepAwake } from './keep-awake-ipc.js';
import { installPairOffsetIpc } from './pair-offset-ipc.js';
import { PairOffsetStore } from './pair-offset-store.js';
import { installReplayPositionIpc } from './replay-position-ipc.js';
import { ReplayPositionStore } from './replay-position-store.js';
import { packagedLicenseRoots, serveDesktopLicenses } from './desktop-licenses.js';
import { installProviderCors } from './provider-cors.js';
import { installRouteIpc, ROUTE_CHANNELS } from './route-ipc.js';
import { SignInSettingsStore } from './sign-in-settings-store.js';
import { SignInTranslations } from './sign-in-page-translation.js';
import { TextEngine } from './text-engine.js';
import { TextRecognition } from './text-recognition.js';
import { electronModelFetch, installTranslationIpc, TRANSLATION_GLOSSARY_CHANGED } from './translation-ipc.js';
import { TranslationModels } from './translation-models.js';
import { RouteManager } from './route-manager.js';
import { RouteStore } from './route-store.js';
import { installRecoveryIpc } from './recovery-ipc.js';
import { installWindowIpc, WindowShown, WINDOW_CHANNELS, type AppHidden } from './window-lifecycle.js';
import { installTwitchAccountIpc } from './twitch-account-ipc.js';
import { TwitchAccountStore } from './twitch-account-store.js';
import { installUpdateIpc } from './update-ipc.js';
import { Updates } from './updates.js';
import {
  APP_ENTRY, APP_ORIGIN, APP_PARTITION, admitCors, corsUrlPatterns, externalOpenAllowed, providerCorsRules,
  ROUTE_FIXTURE_HOSTS, frameNavigationAllowed, isAppUrl, permissionAllowed, routeCiphertextUsable, routeEncryptionUsable, routeProviderHosts,
} from './policy.js';

const here = dirname(fileURLToPath(import.meta.url));

// Development overrides exist only in unpackaged runs, for tests and local
// work; a packaged app always uses its bundled web build and normal profile.
const development = !app.isPackaged;
const webRoot = resolve(development && process.env.TACHIAI_DESKTOP_WEB_ROOT
  ? process.env.TACHIAI_DESKTOP_WEB_ROOT
  : app.isPackaged ? join(process.resourcesPath, 'web') : join(here, '..', '..', 'web', 'build', 'dist'));
if (development && process.env.TACHIAI_DESKTOP_USER_DATA) app.setPath('userData', resolve(process.env.TACHIAI_DESKTOP_USER_DATA));
// The route engine's processes: bundled with a packaged app; for unpackaged
// runs, an override or the binaries `npm run build:sidecar` writes.
const routeBinary = (base: string, override: string | undefined, built = join(here, '..', 'build')) => () => {
  const name = process.platform === 'win32' ? `${base}.exe` : base;
  return app.isPackaged ? join(process.resourcesPath, name) : override ? resolve(override) : join(built, name);
};
// scripts/build-desktop-natives.sh writes the native sidecar and its libraries
// here; only targets it supports have one.
const NATIVE_TARGETS: Record<string, string> = { 'linux-x64': 'linux-x86_64', 'darwin-arm64': 'darwin-arm64', 'win32-x64': 'windows-x86_64' };
const nativeTarget = NATIVE_TARGETS[`${process.platform}-${process.arch}`];
const routePaths = {
  sidecar: routeBinary('route-sidecar', process.env.TACHIAI_DESKTOP_ROUTE_SIDECAR),
  nativeSidecar: routeBinary('route-sidecar-native', process.env.TACHIAI_DESKTOP_ROUTE_SIDECAR_NATIVE,
    join(here, '..', 'build', 'native', nativeTarget ?? 'none')),
  dispatcher: routeBinary('route-dispatcher', process.env.TACHIAI_DESKTOP_ROUTE_DISPATCHER),
};
// The text engine process (#950), which scripts/build-desktop-text-engine.sh
// writes for the build's target; bundled with a packaged app.
const textEngineName = process.platform === 'win32' ? 'tachiai-text-engine.exe' : 'tachiai-text-engine';
const textEnginePath = () => app.isPackaged ? join(process.resourcesPath, textEngineName)
  : development && process.env.TACHIAI_DESKTOP_TEXT_ENGINE ? resolve(process.env.TACHIAI_DESKTOP_TEXT_ENGINE)
    : nativeTarget ? join(here, '..', 'build', 'text-engine', nativeTarget, textEngineName) : undefined;
// The translator's models are a cache, outside roaming profiles and backups
// and apart from the profile: Linux's XDG cache, macOS's Caches (which Time
// Machine skips) and Windows's local, unroamed AppData. Unpackaged runs keep
// them in their profile, or where a test names.
const modelCache = () => !app.isPackaged
  ? development && process.env.TACHIAI_DESKTOP_MODEL_CACHE ? resolve(process.env.TACHIAI_DESKTOP_MODEL_CACHE) : join(app.getPath('userData'), 'model-cache')
  : join(process.platform === 'win32' ? process.env.LOCALAPPDATA ?? join(app.getPath('home'), 'AppData', 'Local')
    : process.platform === 'darwin' ? join(app.getPath('home'), 'Library', 'Caches')
      : process.env.XDG_CACHE_HOME?.startsWith('/') ? process.env.XDG_CACHE_HOME : join(app.getPath('home'), '.cache'), app.getName());
// Models are fetched from Mozilla (and the text recognizer's from
// ModelScope) only by packaged builds, or by an unpackaged run that asks, so
// tests never reach them.
const modelFetch = app.isPackaged || process.env.TACHIAI_DESKTOP_MODEL_FETCH === '1';
// The JSA names list is checked only by packaged builds, or by an unpackaged
// run that asks, so tests never reach the JSA (#1906).
const jsaNamesFetch = app.isPackaged || process.env.TACHIAI_DESKTOP_JSA_NAMES_FETCH === '1';
// Routing tests only: provider hosts under .test, and loopback through the
// dispatcher, so a fixture can observe direct connections.
const routeFixture = development && process.env.TACHIAI_DESKTOP_TEST_ROUTE_FIXTURE === '1';
// Tests run without an OS keyring; only unpackaged runs may accept Linux's
// fixed-key "basic_text" backend, and only when asked to.
const allowBasicText = development && process.env.TACHIAI_DESKTOP_TEST_ROUTE_STORAGE === 'basic_text';
// ABEMA's pinned runtime files are fetched only by packaged builds, or by an
// unpackaged run that asks, so tests never reach ABEMA (#886).
const abemaRuntimeFetch = !routeFixture && (app.isPackaged || process.env.TACHIAI_DESKTOP_ABEMA_RUNTIME_FETCH === '1');

// The local inspection build (#1207): remote debugging on 127.0.0.1, only in
// an unpackaged run that asks for it. Appended before the app is ready.
const inspectPort = inspectionPort(app.isPackaged, process.env);
if (inspectPort !== undefined) app.commandLine.appendSwitch('remote-debugging-port', String(inspectPort));

// Provider pages must run in Chromium's sandbox, so an installed build, or an
// inspection run on the user's profile, never runs without it.
// electron-builder's AppImage launcher adds --no-sandbox when it cannot create
// user namespaces. Read before enableSandbox() changes the command line.
// (Tests launch other unpackaged runs without the sandbox.)
const sandboxRefused = (app.isPackaged || inspectPort !== undefined) && (app.commandLine.hasSwitch('no-sandbox') ||
  process.argv.includes('--no-sandbox') || process.env.ELECTRON_DISABLE_SANDBOX !== undefined);
protocol.registerSchemesAsPrivileged([APP_SCHEME_PRIVILEGES]);
app.enableSandbox();
// Routed requests must use their route's TCP proxy: QUIC would bypass it.
app.commandLine.appendSwitch('disable-quic');

function hardenSession(target: Session, core: TachiaiCore): void {
  target.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(permissionAllowed(core, permission, details.requestingUrl ?? contents?.getURL())));
  target.setPermissionCheckHandler((_contents, permission, requestingOrigin) => permissionAllowed(core, permission, requestingOrigin));
  target.on('will-download', event => event.preventDefault());
}

function hardenContents(contents: WebContents): void {
  // The app never navigates its own windows away from itself.
  const stay = (event: { preventDefault(): void }, url: string) => { if (!isAppUrl(url)) event.preventDefault(); };
  contents.on('will-navigate', stay);
  contents.on('will-redirect', stay);
  // Subframes stay on the app or a provider frame origin.
  contents.on('will-frame-navigate', event => { if (!event.isMainFrame && !frameNavigationAllowed(event.url)) event.preventDefault(); });
  contents.on('will-attach-webview', event => event.preventDefault());
  // WebRTC may not send UDP outside the proxy.
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  contents.setWindowOpenHandler(({ url }) => {
    if (externalOpenAllowed(loadCore(coreDirectory(app.isPackaged)), url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
}

const appWindows = new Set<WebContents>();
// Each app window's shown state, which its page's foreground follows (#1249).
const windowsShown = new WeakMap<WebContents, WindowShown>();
// ABEMA's sign-in windows, once main is ready; their contents get their own
// policy instead of the app's.
let approvals: AbemaApprovalBrowsers | undefined;
let accounts: AbemaAccounts | undefined;
let playbackAccounts: AbemaPlaybackAccounts | undefined;
// The JSA names list's checks while the app window is shown (#1906).
let jsaNames: JsaNamesUpdates | undefined;
// Ends every ABEMA sign-in and closes its window, so it never outlives the app.
const closeAccounts = () => { playbackAccounts?.close(); accounts?.close(); approvals?.close(); };

// Linux takes the window icon from the desktop entry when there is one; an
// AppImage run without one would otherwise show Electron's (#878). The ABEMA
// sign-in window uses the same.
const windowIcon = () => process.platform === 'linux'
  ? app.isPackaged ? join(process.resourcesPath, 'icon.png') : join(here, '..', 'packaging', 'icon.png') : undefined;

// macOS's app hidden, as Command-H does (#1249), and AppKit's notices once
// the app is hidden or unhidden (#1292).
const macAppHidden: AppHidden = {
  isHidden: () => app.isHidden(),
  subscribe: changed => {
    const ids = ['NSApplicationDidHideNotification', 'NSApplicationDidUnhideNotification']
      .map(name => systemPreferences.subscribeLocalNotification(name, () => changed()));
    return () => { for (const id of ids) systemPreferences.unsubscribeLocalNotification(id); };
  },
};

function createWindow(target: Session, title: string): BrowserWindow {
  const icon = windowIcon();
  const window = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 360,
    minHeight: 480,
    backgroundColor: '#151719',
    title,
    ...(icon ? { icon } : {}),
    show: false,
    webPreferences: {
      session: target,
      // The routes bridge, exposed only to the app's own top frame.
      preload: join(here, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      spellcheck: false,
      devTools: development,
      // A covered window is not in the background (#1249): only a hidden or
      // minimized one is, which main reports (window-lifecycle.ts) and the
      // app stops playback for, as Android does. Without this Chromium hides
      // the page of a fully covered window (macOS occlusion, Windows native
      // occlusion), which throttles it and pauses its media.
      backgroundThrottling: false,
    },
  });
  window.once('ready-to-show', () => window.show());
  const contents = window.webContents;
  appWindows.add(contents);
  const shown = new WindowShown(window, value => {
    // As Android checks the JSA names list while resumed and the iPhone while not in the background.
    if (value) jsaNames?.resume(); else jsaNames?.pause();
    if (!contents.isDestroyed()) contents.send(WINDOW_CHANNELS.changed, value);
  }, process.platform === 'darwin' ? macAppHidden : undefined);
  windowsShown.set(contents, shown);
  if (shown.shown()) jsaNames?.resume();
  // The default menu's DevTools shortcut, kept for unpackaged runs (app-menu.ts).
  if (development) contents.on('before-input-event', (event, input) => {
    if (devToolsShortcut(input, process.platform)) { event.preventDefault(); contents.toggleDevTools(); }
  });
  contents.once('destroyed', () => { shown.close(); appWindows.delete(contents); if (appWindows.size === 0) { closeAccounts(); jsaNames?.pause(); } });
  void window.loadURL(APP_ENTRY);
  return window;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('web-contents-created', (_event, contents) => {
    if (approvals?.owns(contents.session)) approvals.harden(contents); else hardenContents(contents);
  });
  app.on('second-instance', () => {
    const [window] = BrowserWindow.getAllWindows();
    if (window) { if (window.isMinimized()) window.restore(); window.focus(); }
  });
  app.on('window-all-closed', () => app.quit());
  void app.whenReady().then(async () => {
    // The route engine, ABEMA renewal's rules, the provider request rules and
    // the startup dialogs' text run on the shared core's Node build.
    const core = loadCore(coreDirectory(app.isPackaged));
    // Ids are checked with the packaged model (canonicalId).
    useModelDirectory(coreDirectory(app.isPackaged));
    const literal = (text: Text) => text.parts.map(part => part.kind === 'literal' ? part.text : '').join('');
    // The window's and dialogs' title, the picker's (#1496).
    const appName = literal(core.pickerText({ kind: 'tachiai' }));
    const startupFailure = (failure: DesktopStartupFailure) => {
      const text = literal(core.desktopStartupFailureText(failure));
      dialog.showErrorBox(appName, text);
      app.quit();
    };
    if (sandboxRefused) {
      startupFailure({ kind: app.isPackaged ? 'sandboxUnavailable' : 'inspectionSandboxUnavailable' });
      return;
    }
    if (!existsSync(join(webRoot, 'app.html'))) {
      startupFailure({ kind: 'interfaceBuildMissing', path: webRoot });
      return;
    }
    // No menu bar on Linux and Windows; macOS keeps its standard app menu (app-menu.ts).
    const menu = applicationMenuTemplate(process.platform);
    Menu.setApplicationMenu(menu ? Menu.buildFromTemplate(menu) : null);
    hardenSession(session.defaultSession, core);
    const appSession = session.fromPartition(APP_PARTITION);
    hardenSession(appSession, core);
    let abemaRuntime: AbemaRuntimeStore | undefined;
    // The desktop's own notices for the Open-source licenses screen (#879).
    // Unpackaged runs have none unless a test supplies a fixture.
    const licenseRoots = app.isPackaged ? packagedLicenseRoots(process.resourcesPath, app.getVersion())
      : development && process.env.TACHIAI_DESKTOP_LICENSES ? { native: resolve(process.env.TACHIAI_DESKTOP_LICENSES) } : undefined;
    installAppProtocol(appSession, webRoot, async request =>
      await serveDesktopLicenses(licenseRoots, request) ?? serveAbemaRuntime(abemaRuntime, request));
    // A provider request's network error is its route's transport evidence
    // (D6), once the routes exist. The session has one error listener.
    let requestFailed: ((url: string, error: string) => void) | undefined;
    const corsRules = providerCorsRules(core);
    installProviderCors(appSession, APP_ORIGIN, corsUrlPatterns(corsRules), request => admitCors(request, corsRules),
      details => requestFailed?.(details.url, details.error));
    const checked = (data: Buffer) => { if (!routeCiphertextUsable(process.platform, data, allowBasicText)) throw Error('Weak encryption'); return data; };
    // Saved routes, ABEMA and Twitch accounts and pair offsets share one OS-backed encryption and its checks.
    const encryption = {
      available: async () => routeEncryptionUsable(process.platform, await safeStorage.isAsyncEncryptionAvailable(),
        process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : undefined, allowBasicText),
      encrypt: async (text: string) => checked(await safeStorage.encryptStringAsync(text)),
      decrypt: async (data: Buffer) => (await safeStorage.decryptStringAsync(checked(data))).result,
    };
    const routesChanged = () => { for (const contents of appWindows) if (isAppUrl(contents.getURL())) contents.send(ROUTE_CHANNELS.changed); };
    // The shared data model's Node module, from the app archive when packaged;
    // loaded when saved routes are first read.
    let model: TachiaiModel | undefined;
    const store = new RouteStore(app.getPath('userData'), encryption, () => {
      void routes.refresh();
      routesChanged();
    }, kind => routes.kinds.includes(kind), () => model ??= loadModel(coreDirectory(app.isPackaged)));
    // Redacted diagnostic lines in the profile's logs directory (#1206), from
    // main and from the app page.
    const diagnostics = new DiagnosticLog(join(app.getPath('userData'), DIAGNOSTIC_LOG_DIRECTORY), core);
    installDiagnosticIpc(ipcMain, appWindows, diagnostics, core.diagnosticPageTags(), core.diagnosticLimits());
    const routes = new RouteManager(appSession, routePaths, () => store.inventory(), core,
      routeFixture ? ROUTE_FIXTURE_HOSTS : routeProviderHosts(core), routeFixture ? '<-loopback>' : '', (tag, fields) => diagnostics.record(tag, fields));
    // Pages show each provider's current route, or its walk's status line,
    // keep Watch back while a released route stops, and block playback once
    // a stop is unconfirmed; they hear when any of these changes.
    let current = '';
    routes.subscribe(() => {
      const now = JSON.stringify([routes.current(), routes.walkStatuses(), routes.routesStopping(), routes.routeCleanupUnconfirmed()]);
      if (now !== current) { current = now; routesChanged(); }
    });
    installRouteIpc(ipcMain, appWindows, store, routes, core, () => model ??= loadModel(coreDirectory(app.isPackaged)));
    // Translation of provider text (#950): made on the page's first request,
    // which comes only once a Translate switch is on, or on a sign-in page's
    // Translate checkbox (#1936), which also reads text in the page.
    let models: TranslationModels | undefined;
    let recognition: TextRecognition | undefined;
    const textEngine = new TextEngine(textEnginePath, () => { models?.engineEnded(); recognition?.engineEnded(); });
    const modelSession = session.fromPartition('tachiai-translation-models', { cache: false });
    hardenSession(modelSession, core);
    const fetchModel = modelFetch ? electronModelFetch(options => net.request(options), modelSession, core.translationModelLimits().userAgent) : () => Promise.reject(Error('unavailable'));
    const translationModels = () => !textEngine.available ? undefined : models ??= new TranslationModels(core, modelCache(), fetchModel, textEngine);
    const signInTranslations = new SignInTranslations({
      core, model: () => model ??= loadModel(coreDirectory(app.isPackaged)),
      store: new SignInSettingsStore(app.getPath('userData'), () => model ??= loadModel(coreDirectory(app.isPackaged))),
      models: translationModels,
      recognize: frame => (recognition ??= new TextRecognition(core, modelCache(), fetchModel, textEngine)).recognize(frame, true),
      unload: () => { void recognition?.unload().catch(() => {}); },
      locale: () => app.getLocale(),
      log: development ? line => { process.stderr.write(`${line}\n`); } : undefined,
    });
    approvals = new AbemaApprovalBrowsers(routes, core, development, windowIcon(), signInTranslations);
    // Each store loads the packaged model, as routes and Twitch do (#1918).
    const packagedModel = () => model ??= loadModel(coreDirectory(app.isPackaged));
    const accountStore = new AbemaAccountStore(app.getPath('userData'), encryption, packagedModel, () => core);
    // ABEMA renewal's plans are kept with the same encryption.
    accounts = new AbemaAccounts(accountStore, approvals, () => {
      for (const contents of appWindows) if (isAppUrl(contents.getURL())) contents.send(ABEMA_ACCOUNT_CHANNELS.changed);
    }, { core, ledger: new AbemaRenewalLedgerStore(app.getPath('userData'), encryption, core),
      diagnostic: (tag, fields) => diagnostics.record(tag, fields) });
    installAbemaAccountIpc(ipcMain, appWindows, accounts);
    // Playback with the saved account (#1856): its requests go over ABEMA's
    // route as the account's checks do; the bearer stays here.
    const owned = accounts, browsers = approvals;
    playbackAccounts = new AbemaPlaybackAccounts({
      read: instanceId => owned.saved(instanceId),
      follows: (instanceId, held, saved) => owned.follows(instanceId, held, saved),
      readiness: (instanceId, deadline, current, renewing) => owned.readiness(instanceId, deadline, current, renewing),
      request: (instanceId, url, bearer, signal, response) => browsers.request(instanceId, url, bearer, signal, response),
    }, core, (tag, fields) => diagnostics.record(tag, fields));
    installAbemaPlaybackIpc(ipcMain, appWindows, playbackAccounts);
    installTwitchAccountIpc(ipcMain, appWindows, new TwitchAccountStore(app.getPath('userData'), encryption,
      () => model ??= loadModel(coreDirectory(app.isPackaged))));
    // Every saved ABEMA account's renewal is scheduled while the app runs (#969).
    const started = accounts;
    void accountStore.list().then(ids => started.start(ids)).catch(() => {});
    installPairOffsetIpc(ipcMain, appWindows, new PairOffsetStore(app.getPath('userData'), encryption, packagedModel));
    installReplayPositionIpc(ipcMain, appWindows, new ReplayPositionStore(app.getPath('userData'), encryption, packagedModel));
    // Through the app session, so ABEMA's route and request guard apply.
    const runtimePins = abemaRuntimePins(core);
    abemaRuntime = new AbemaRuntimeStore({ cache: join(app.getPath('userData'), RUNTIME_CACHE), bundled: join(webRoot, RUNTIME_DIRECTORY),
      fetch: abemaRuntimeFetch ? electronRuntimeFetch(options => net.request(options), auth => routes.credentials(auth), runtimePins,
        appSession) : undefined,
      admitted: url => !routes.blocks(url), core, pins: runtimePins, limits: abemaRuntimeLimits(core),
      routeWaitMs: core.routeStartupLimits().startupDeadlineMs });
    installUpdateIpc(ipcMain, appWindows, new Updates());
    // Quitting stops the routes first (will-quit); the new instance starts
    // once this one has exited.
    installWindowIpc(ipcMain, appWindows, contents => windowsShown.get(contents)?.shown() ?? true);
    installRecoveryIpc(ipcMain, appWindows, { restart: () => { app.relaunch(); app.quit(); return { ok: true }; } });
    installKeepAwakeIpc(ipcMain, appWindows, new KeepAwake(powerSaveBlocker));
    // The sumo glossary's JSA names lists (#1906), checked over a session of
    // their own like the models; the page reads them when told they changed.
    if (jsaNamesFetch) {
      const jsaNamesSession = session.fromPartition('tachiai-jsa-names', { cache: false });
      hardenSession(jsaNamesSession, core);
      jsaNames = new JsaNamesUpdates(core, new JsaNamesStorage(core, join(modelCache(), 'jsa-names')),
        electronJsaNamesFetch(options => net.request(options), jsaNamesSession, core.jsaNamesUpdateLimits()), () => {
          for (const contents of appWindows) if (isAppUrl(contents.getURL())) contents.send(TRANSLATION_GLOSSARY_CHANGED);
        }, development ? line => { process.stderr.write(`${line}\n`); } : undefined);
    }
    installTranslationIpc(ipcMain, appWindows, translationModels, () => jsaNames?.lists ?? [], settings => signInTranslations.textSettings(settings));
    appSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: routes.blocks(details.url) }));
    requestFailed = (url, error) => routes.observeError(url, error);
    // Only the dispatcher's own proxy challenge is answered (credentials()),
    // for the app session and, for proxy challenges only, ABEMA's sign-in windows.
    app.on('login', (event, contents, _details, authInfo, callback) => {
      const credentials = !contents || contents.session === appSession || approvals?.answersLogin(contents, authInfo.isProxy)
        ? routes.credentials(authInfo) : undefined;
      if (!credentials) return;
      event.preventDefault();
      callback(credentials.username, credentials.password);
    });
    let stopping = false;
    app.on('will-quit', event => {
      closeAccounts();
      jsaNames?.pause();
      textEngine.stop();
      if (stopping || !routes.active) return;
      stopping = true; event.preventDefault();
      // A stop that never finishes (route cleanup unconfirmed) must not keep
      // Restart from quitting: after the core's cleanup timeout the app quits
      // anyway, and exit kills what is left.
      const timeout = new Promise<void>(resolve => setTimeout(resolve, core.cleanupRecoveryPolicy().timeoutMs));
      void Promise.race([routes.stopAll(), timeout]).finally(() => app.quit());
    });
    process.on('exit', () => { routes.killAll(); textEngine.stop(); });
    // The dispatcher is the session's proxy before a page loads, and every
    // provider is refused until the page reports its routes.
    await routes.open();
    createWindow(appSession, appName);
  });
}
