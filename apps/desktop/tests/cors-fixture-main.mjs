// Test-only Electron entry. It exercises the real app protocol and media
// header installer against a loopback server, with a loopback admission rule
// in place of the Twitch host list. The product entry is not involved.
import { app, BrowserWindow, protocol, session } from 'electron';
import { APP_SCHEME_PRIVILEGES, installAppProtocol } from '../dist/app-protocol.js';
import { installMediaCors } from '../dist/media-cors.js';
import { APP_ORIGIN, APP_PARTITION } from '../dist/policy.js';

const [root, port] = [process.env.TACHIAI_FIXTURE_ROOT, process.env.TACHIAI_FIXTURE_PORT];
if (process.env.TACHIAI_DESKTOP_USER_DATA) app.setPath('userData', process.env.TACHIAI_DESKTOP_USER_DATA);
protocol.registerSchemesAsPrivileged([APP_SCHEME_PRIVILEGES]);
app.enableSandbox();
app.on('window-all-closed', () => app.quit());
void app.whenReady().then(() => {
  const target = session.fromPartition(APP_PARTITION);
  installAppProtocol(target, root);
  installMediaCors(target, APP_ORIGIN, [`http://127.0.0.1:${port}/*`], request =>
    request.method === 'GET' && request.resourceType === 'xhr' && request.requestHeaders.Origin === APP_ORIGIN &&
    new URL(request.url).pathname.startsWith('/admitted/'));
  const window = new BrowserWindow({ show: false, webPreferences: { session: target, contextIsolation: true, sandbox: true } });
  void window.loadURL(`${APP_ORIGIN}/harness/index.html`);
});
