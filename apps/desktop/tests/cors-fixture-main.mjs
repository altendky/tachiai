// Test-only Electron entry. It exercises the real app protocol and provider
// header installer against a loopback server, with a loopback admission rule
// in place of the provider rules. The product entry is not involved.
import { app, BrowserWindow, protocol, session } from 'electron';
import { APP_SCHEME_PRIVILEGES, installAppProtocol } from '../dist/app-protocol.js';
import { installProviderCors } from '../dist/provider-cors.js';
import { APP_ORIGIN, APP_PARTITION, providerFrameOrigin } from '../dist/policy.js';

const [root, port] = [process.env.TACHIAI_FIXTURE_ROOT, process.env.TACHIAI_FIXTURE_PORT];
if (process.env.TACHIAI_DESKTOP_USER_DATA) app.setPath('userData', process.env.TACHIAI_DESKTOP_USER_DATA);
protocol.registerSchemesAsPrivileged([APP_SCHEME_PRIVILEGES]);
app.enableSandbox();
app.on('window-all-closed', () => app.quit());
void app.whenReady().then(() => {
  const target = session.fromPartition(APP_PARTITION);
  installAppProtocol(target, root);
  installProviderCors(target, APP_ORIGIN, [`http://127.0.0.1:${port}/*`], request => {
    // Like ABEMA media (#1279): admitted only from ABEMA's frame origin, and
    // granted to it.
    if (request.resourceType === 'xhr' && request.method === 'GET' && request.requestHeaders.Origin === providerFrameOrigin('abema') &&
      new URL(request.url).pathname.startsWith('/frame/'))
      return { rule: 'fixture-frame', preflight: false, method: 'GET', headers: [], origin: providerFrameOrigin('abema') };
    if (request.resourceType !== 'xhr' || request.requestHeaders.Origin !== APP_ORIGIN ||
      !new URL(request.url).pathname.startsWith('/admitted/')) return undefined;
    if (request.method !== 'OPTIONS') return { rule: 'fixture', preflight: false, method: request.method, headers: [] };
    const headers = (request.requestHeaders['Access-Control-Request-Headers'] ?? '').split(',').map(name => name.trim()).filter(Boolean);
    return { rule: 'fixture', preflight: true, method: request.requestHeaders['Access-Control-Request-Method'], headers };
  });
  const window = new BrowserWindow({ show: false, webPreferences: { session: target, contextIsolation: true, sandbox: true } });
  void window.loadURL(`${APP_ORIGIN}/harness/index.html`);
});
