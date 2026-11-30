import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, protocol, safeStorage, session, shell, type Session, type WebContents } from 'electron';
import { APP_SCHEME_PRIVILEGES, installAppProtocol } from './app-protocol.js';
import { installProviderCors } from './provider-cors.js';
import { installRouteIpc, ROUTE_CHANNELS } from './route-ipc.js';
import { RouteSessions } from './route-sessions.js';
import { RouteStore } from './route-store.js';
import {
  APP_ENTRY, APP_ORIGIN, APP_PARTITION, PROVIDER_CORS_RULES, admitCors, corsUrlPatterns, externalOpenAllowed,
  frameNavigationAllowed, isAppUrl, permissionAllowed, routeCiphertextUsable, routeEncryptionUsable,
} from './policy.js';

const here = dirname(fileURLToPath(import.meta.url));

// Development overrides exist only in unpackaged runs, for tests and local
// work; a packaged app always uses its bundled web build and normal profile.
const development = !app.isPackaged;
const webRoot = resolve(development && process.env.TACHIAI_DESKTOP_WEB_ROOT
  ? process.env.TACHIAI_DESKTOP_WEB_ROOT
  : app.isPackaged ? join(process.resourcesPath, 'web') : join(here, '..', '..', 'web', 'build', 'dist'));
if (development && process.env.TACHIAI_DESKTOP_USER_DATA) app.setPath('userData', resolve(process.env.TACHIAI_DESKTOP_USER_DATA));
// The route sidecar: bundled with a packaged app; for unpackaged runs, an
// override or the binary `npm run build:sidecar` writes.
const sidecarPath = () => app.isPackaged ? join(process.resourcesPath, 'route-sidecar')
  : process.env.TACHIAI_DESKTOP_ROUTE_SIDECAR ? resolve(process.env.TACHIAI_DESKTOP_ROUTE_SIDECAR) : join(here, '..', 'build', 'route-sidecar');
// Tests run without an OS keyring; only unpackaged runs may accept Linux's
// fixed-key "basic_text" backend, and only when asked to.
const allowBasicText = development && process.env.TACHIAI_DESKTOP_TEST_ROUTE_STORAGE === 'basic_text';

protocol.registerSchemesAsPrivileged([APP_SCHEME_PRIVILEGES]);
app.enableSandbox();
// Routed requests must use their route's TCP proxy: QUIC would bypass it.
app.commandLine.appendSwitch('disable-quic');

function hardenSession(target: Session): void {
  target.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(permissionAllowed(permission, details.requestingUrl ?? contents?.getURL())));
  target.setPermissionCheckHandler((_contents, permission, requestingOrigin) => permissionAllowed(permission, requestingOrigin));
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
    if (externalOpenAllowed(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
}

const appWindows = new Set<WebContents>();

function createWindow(target: Session, routes: RouteSessions): BrowserWindow {
  const window = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 360,
    minHeight: 480,
    backgroundColor: '#151719',
    title: 'Tachiai',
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
    },
  });
  window.once('ready-to-show', () => window.show());
  const contents = window.webContents, owner = contents.id;
  appWindows.add(contents);
  // A route belongs to the page that started it: once that page is replaced
  // (a committed reload), crashes or closes, its routes stop.
  contents.on('did-navigate', () => { void routes.release(owner); });
  contents.on('render-process-gone', () => { void routes.release(owner); });
  contents.once('destroyed', () => { appWindows.delete(contents); void routes.release(owner); });
  void window.loadURL(APP_ENTRY);
  return window;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('web-contents-created', (_event, contents) => hardenContents(contents));
  app.on('second-instance', () => {
    const [window] = BrowserWindow.getAllWindows();
    if (window) { if (window.isMinimized()) window.restore(); window.focus(); }
  });
  app.on('window-all-closed', () => app.quit());
  void app.whenReady().then(() => {
    if (!existsSync(join(webRoot, 'app.html'))) {
      dialog.showErrorBox('Tachiai', `The interface build was not found at ${webRoot}. Build apps/web first.`);
      app.quit();
      return;
    }
    hardenSession(session.defaultSession);
    const appSession = session.fromPartition(APP_PARTITION);
    hardenSession(appSession);
    installAppProtocol(appSession, webRoot);
    installProviderCors(appSession, APP_ORIGIN, corsUrlPatterns(PROVIDER_CORS_RULES), request => admitCors(request));
    const checked = (data: Buffer) => { if (!routeCiphertextUsable(process.platform, data, allowBasicText)) throw Error('Weak encryption'); return data; };
    const store = new RouteStore(app.getPath('userData'), {
      available: async () => routeEncryptionUsable(process.platform, await safeStorage.isAsyncEncryptionAvailable(),
        process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : undefined, allowBasicText),
      encrypt: async text => checked(await safeStorage.encryptStringAsync(text)),
      decrypt: async data => (await safeStorage.decryptStringAsync(checked(data))).result,
    }, () => { for (const contents of appWindows) if (isAppUrl(contents.getURL())) contents.send(ROUTE_CHANNELS.changed); });
    const routes = new RouteSessions(appSession, sidecarPath, id => store.profile(id));
    installRouteIpc(ipcMain, appWindows, store, routes);
    appSession.webRequest.onBeforeRequest((details, callback) => callback({ cancel: routes.blocks(details.url) }));
    app.on('login', (event, contents, details, authInfo, callback) => {
      const credentials = contents?.session === appSession ? routes.credentials(authInfo, details.url) : undefined;
      if (!credentials) return;
      event.preventDefault();
      callback(credentials.username, credentials.password);
    });
    let stopping = false;
    app.on('will-quit', event => {
      if (stopping || !routes.active) return;
      stopping = true; event.preventDefault();
      void routes.stopAll().finally(() => app.quit());
    });
    process.on('exit', () => routes.killAll());
    createWindow(appSession, routes);
  });
}
