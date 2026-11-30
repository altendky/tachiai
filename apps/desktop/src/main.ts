import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, protocol, session, shell, type Session, type WebContents } from 'electron';
import { APP_SCHEME_PRIVILEGES, installAppProtocol } from './app-protocol.js';
import { installProviderCors } from './provider-cors.js';
import {
  APP_ENTRY, APP_ORIGIN, APP_PARTITION, PROVIDER_CORS_RULES, admitCors, corsUrlPatterns, externalOpenAllowed,
  frameNavigationAllowed, isAppUrl, permissionAllowed,
} from './policy.js';

const here = dirname(fileURLToPath(import.meta.url));

// Development overrides exist only in unpackaged runs, for tests and local
// work; a packaged app always uses its bundled web build and normal profile.
const development = !app.isPackaged;
const webRoot = resolve(development && process.env.TACHIAI_DESKTOP_WEB_ROOT
  ? process.env.TACHIAI_DESKTOP_WEB_ROOT
  : app.isPackaged ? join(process.resourcesPath, 'web') : join(here, '..', '..', 'web', 'build', 'dist'));
if (development && process.env.TACHIAI_DESKTOP_USER_DATA) app.setPath('userData', resolve(process.env.TACHIAI_DESKTOP_USER_DATA));

protocol.registerSchemesAsPrivileged([APP_SCHEME_PRIVILEGES]);
app.enableSandbox();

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
  contents.setWindowOpenHandler(({ url }) => {
    if (externalOpenAllowed(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
}

function createWindow(target: Session): BrowserWindow {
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
    createWindow(appSession);
  });
}
