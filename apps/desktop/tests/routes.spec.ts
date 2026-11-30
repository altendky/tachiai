import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
const webRoot = process.env.TACHIAI_DESKTOP_WEB_ROOT ?? join(desktop, '..', 'web', 'build', 'dist');
const sidecar = process.env.TACHIAI_DESKTOP_ROUTE_SIDECAR ?? join(desktop, 'build', 'route-sidecar');
const SECRET = 'PRIVATE_route_secret_1';

interface Options { storage?: boolean; resolverRules?: string; zygote?: boolean }
// Never touches the user's keyring: Chromium's fixed-key store stands in,
// which only the unpackaged test override accepts.
async function launch(userData: string, options: Options = {}): Promise<ElectronApplication> {
  // On Linux, zygote-forked utility processes do not know the app's custom
  // scheme, so the out-of-process PAC resolver rejects every request from an
  // app page and routed requests fail closed (see the README). Playwright
  // already runs Electron unsandboxed; without the zygote the PAC resolver
  // works, so these tests can check the rest of the route end to end.
  const args = ['--password-store=basic', ...(options.resolverRules ? [`--host-resolver-rules=${options.resolverRules}`] : []),
    ...(options.resolverRules && !options.zygote ? ['--no-zygote'] : []), '.'];
  return electron.launch({ args, cwd: desktop, env: { ...process.env, TACHIAI_DESKTOP_WEB_ROOT: webRoot, TACHIAI_DESKTOP_USER_DATA: userData,
    TACHIAI_DESKTOP_ROUTE_SIDECAR: sidecar, ...(options.storage === false ? {} : { TACHIAI_DESKTOP_TEST_ROUTE_STORAGE: 'basic_text' }) } as Record<string, string> });
}

async function ready(app: ElectronApplication): Promise<Page> {
  const page = await app.firstWindow();
  await expect(page.locator('#picker')).toBeVisible();
  return page;
}

const bridge = (page: Page, method: string, ...args: unknown[]) => page.evaluate(async ({ method, args }) => {
  try { return await (window as any).tachiaiDesktop.routes[method](...args); } catch { return 'refused'; }
}, { method, args });

async function listen(server: Server): Promise<number> {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as { port: number }).port;
}

// An owned upstream HTTP CONNECT proxy: it records each tunnel request and
// its credentials, then closes, so nothing reaches a real provider.
function upstream() {
  const seen: { target: string; authorization: string | undefined }[] = [];
  const sockets = new Set<Socket>();
  const server = createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {});
    let head = '';
    socket.on('data', chunk => {
      head += chunk.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      const [line, ...headers] = head.split('\r\n');
      const authorization = headers.find(header => header.toLowerCase().startsWith('proxy-authorization:'))?.slice(20).trim();
      seen.push({ target: line, authorization });
      socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
    });
  });
  return { server, seen, close: () => { for (const socket of sockets) socket.destroy(); server.close(); } };
}

// Stands in for a provider's real address: any direct connection lands here.
function trap() {
  const state = { connections: 0 };
  const server = createServer(socket => { state.connections++; socket.on('error', () => {}); socket.destroy(); });
  return { server, state };
}

const routedFetch = (page: Page, url: string) => page.evaluate(async url => {
  try { await fetch(url, { mode: 'no-cors', cache: 'no-store', credentials: 'omit' }); return 'reached'; } catch { return 'failed'; }
}, url);

const sidecarPids = (app: ElectronApplication) => {
  try { return execFileSync('pgrep', ['-P', String(app.process().pid), '-x', 'route-sidecar'], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number); }
  catch { return []; }
};

test.describe('desktop routes', () => {
  let userData: string;
  test.beforeAll(() => { test.skip(!existsSync(join(webRoot, 'app.html')), `Build apps/web first; ${webRoot} has no app.html`); });
  test.beforeEach(async () => { userData = await mkdtemp(join(tmpdir(), 'tachiai-routes-')); });
  test.afterEach(async () => { await rm(userData, { recursive: true, force: true, maxRetries: 5 }); });

  test('the routes bridge exists only in the app top frame', async () => {
    const app = await launch(userData);
    try {
      const page = await ready(app);
      expect(await page.evaluate(() => Object.keys((window as any).tachiaiDesktop.routes).sort()))
        .toEqual(['add', 'list', 'remove', 'start', 'stop', 'subscribe']);
      expect(await page.evaluate(() => ({ require: typeof (globalThis as any).require, ipc: typeof (globalThis as any).ipcRenderer })))
        .toEqual({ require: 'undefined', ipc: 'undefined' });
      await page.evaluate(() => new Promise<void>(resolve => {
        const frame = document.createElement('iframe'); frame.hidden = true; frame.onload = () => resolve();
        frame.src = 'tachiai://abema/harness/abema-app-worker-host.html'; document.body.append(frame);
      }));
      const child = page.frames().find(frame => frame.url() === 'tachiai://abema/harness/abema-app-worker-host.html')!;
      expect(await child.evaluate(() => ({ own: typeof (window as any).tachiaiDesktop,
        reach: [() => (parent as any).tachiaiDesktop, () => (top as any).tachiaiDesktop.routes].map(read => {
          try { return typeof read(); } catch { return 'blocked'; }
        }) }))).toEqual({ own: 'undefined', reach: ['blocked', 'blocked'] });
      const leaks = await app.evaluate(({ app, BrowserWindow }) => ({ quic: app.commandLine.hasSwitch('disable-quic'),
        webrtc: BrowserWindow.getAllWindows()[0].webContents.getWebRTCIPHandlingPolicy() }));
      expect(leaks).toEqual({ quic: true, webrtc: 'disable_non_proxied_udp' });
    } finally { await app.close(); }
  });

  test('saved routes round-trip in OS-encrypted storage and never return the private profile', async () => {
    const configuration = `http://fixture_user:${SECRET}@127.0.0.1:9`;
    for (const step of ['save', 'reopen'] as const) {
      const app = await launch(userData);
      try {
        const page = await ready(app);
        if (step === 'save') {
          const changes = page.evaluate(() => new Promise<string>(resolve => { (window as any).tachiaiDesktop.routes.subscribe(() => resolve('changed')); }));
          const added = await bridge(page, 'add', 'Fixture', configuration);
          expect(added).toEqual({ ok: true, value: [{ id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: 'Fixture', kind: 'http-connect', endpoint: '127.0.0.1:9' }] });
          expect(await changes).toBe('changed');
          // Arguments are checked in main: shape and size, then the parser.
          expect(await bridge(page, 'add', ' padded', configuration)).toBe('refused');
          expect(await bridge(page, 'add', 'Big', 'x'.repeat(8193))).toBe('refused');
          expect(await bridge(page, 'add', 'Other', 'not a route')).toEqual({ ok: false, category: 'FORMAT' });
          expect(await bridge(page, 'remove', '../route-profiles.bin')).toBe('refused');
          expect(await bridge(page, 'start', 'elsewhere', (added as any).value[0].id)).toBe('refused');
        } else {
          const listed = await bridge(page, 'list') as any;
          expect(listed).toEqual({ ok: true, value: [{ id: expect.any(String), name: 'Fixture', kind: 'http-connect', endpoint: '127.0.0.1:9' }] });
          expect(JSON.stringify(listed)).not.toContain(SECRET);
          const files = await readdir(userData);
          expect(files).toContain('route-profiles.bin');
          expect((await readFile(join(userData, 'route-profiles.bin'))).toString('latin1')).not.toContain(SECRET);
          expect(await bridge(page, 'remove', listed.value[0].id)).toEqual({ ok: true, value: [] });
          // The browser store is not used at all.
          expect(await page.evaluate(async () => (await indexedDB.databases()).map(database => database.name))).not.toContain('tachiai-route-profiles');
        }
      } finally { await app.close(); }
    }
  });

  test('saved routes are unavailable rather than stored without OS secret storage', async () => {
    const app = await launch(userData, { storage: false });
    try {
      const page = await ready(app);
      expect(await bridge(page, 'list')).toEqual({ ok: false, category: 'STORAGE' });
      expect(await bridge(page, 'add', 'Fixture', 'http://127.0.0.1:9')).toEqual({ ok: false, category: 'STORAGE' });
      expect(existsSync(join(userData, 'route-profiles.bin'))).toBe(false);
      await page.evaluate(() => { location.hash = 'routes'; });
      await expect(page.getByText('Saved routes unavailable.')).toBeVisible();
    } finally { await app.close(); }
  });

  test('the Routes screen saves and deletes through the desktop store unchanged', async () => {
    const app = await launch(userData);
    try {
      const page = await ready(app);
      await page.evaluate(() => { location.hash = 'routes'; });
      await expect(page.getByText('No saved routes.')).toBeVisible();
      await page.getByRole('button', { name: 'Paste / enter manually' }).click();
      await page.getByLabel('Route configuration').fill('http://127.0.0.1:9');
      await page.getByRole('button', { name: 'Preview import' }).click();
      await page.getByLabel('Route name').fill('Fixture');
      await page.getByRole('button', { name: 'Save route' }).click();
      await expect(page.getByText('Fixture · HTTP CONNECT proxy')).toBeVisible();
      expect(await bridge(page, 'list')).toEqual({ ok: true, value: [expect.objectContaining({ name: 'Fixture', endpoint: '127.0.0.1:9' })] });
      await page.getByRole('button', { name: 'Delete Fixture' }).click();
      await page.locator('#app-dialog').getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(page.getByText('No saved routes.')).toBeVisible();
    } finally { await app.close(); }
  });

  test('a routed provider goes only through its route, and fails rather than going direct without it', async () => {
    test.skip(!existsSync(sidecar), `Build the route sidecar first (npm run build:sidecar); ${sidecar} is missing`);
    const proxy = upstream(), direct = trap();
    const [proxyPort, directPort] = [await listen(proxy.server), await listen(direct.server)];
    // Provider names resolve only to the trap, so a direct request is seen
    // and nothing leaves this machine.
    const app = await launch(userData, { resolverRules:
      `MAP abema.tv 127.0.0.1:${directPort}, MAP gql.twitch.tv 127.0.0.1:${directPort}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1` });
    try {
      const page = await ready(app);
      const added = await bridge(page, 'add', 'Fixture', `http://fixture_user:${SECRET}@127.0.0.1:${proxyPort}`) as any;
      const id = added.value[0].id;
      const resolve = (url: string) => app.evaluate(({ session }, url) => session.fromPartition('persist:tachiai').resolveProxy(url), url);
      expect(await resolve('https://abema.tv/')).toBe('DIRECT');

      const started = await bridge(page, 'start', 'abema', id) as any;
      expect(started).toEqual({ ok: true, token: expect.stringMatching(/^[0-9a-f-]{36}$/) });
      expect(await resolve('https://abema.tv/')).toMatch(/^PROXY 127\.0\.0\.1:[0-9]+$/);
      expect(await resolve('https://vod-1-abematv.akamaized.net/')).toBe(await resolve('https://abema.tv/'));
      expect(await resolve('https://gql.twitch.tv/')).toBe('DIRECT');
      // Another route for the same provider cannot take over mid-watch.
      const other = await bridge(page, 'add', 'Other', 'http://127.0.0.1:9') as any;
      expect(await bridge(page, 'start', 'abema', other.value[1].id)).toEqual({ ok: false });

      expect(await routedFetch(page, 'https://abema.tv/route-check')).toBe('failed');
      expect(proxy.seen.map(entry => entry.target)).toEqual(['CONNECT abema.tv:443 HTTP/1.1']);
      expect(proxy.seen[0].authorization).toBe(`Basic ${Buffer.from(`fixture_user:${SECRET}`).toString('base64')}`);
      expect(direct.state.connections).toBe(0);
      // An unrouted host goes direct, and never through the route.
      expect(await routedFetch(page, 'https://gql.twitch.tv/route-check')).toBe('failed');
      expect(direct.state.connections).toBeGreaterThan(0);
      expect(proxy.seen).toHaveLength(1);

      // A sidecar that dies (killed) or stops on its own (signalled) leaves
      // the provider failing, never direct, until the watch stops the route.
      for (const signal of ['SIGKILL', 'SIGTERM'] as const) {
        const token = signal === 'SIGKILL' ? started.token : (await bridge(page, 'start', 'abema', id) as any).token;
        const [pid] = sidecarPids(app);
        expect(pid).toBeGreaterThan(0);
        const before = direct.state.connections, seen = proxy.seen.length;
        process.kill(pid, signal);
        await expect.poll(() => sidecarPids(app)).toEqual([]);
        expect(await routedFetch(page, 'https://abema.tv/route-check')).toBe('failed');
        expect(await routedFetch(page, 'https://vod-1-abematv.akamaized.net/route-check')).toBe('failed');
        expect({ direct: direct.state.connections, proxy: proxy.seen.length }).toEqual({ direct: before, proxy: seen });
        expect(await resolve('https://abema.tv/')).toMatch(/^PROXY 127\.0\.0\.1:[0-9]+$/);
        expect(await bridge(page, 'start', 'abema', id)).toEqual({ ok: false });
        expect(await bridge(page, 'stop', token)).toEqual({ ok: true });
        expect(await resolve('https://abema.tv/')).toBe('DIRECT');
      }

      // Stopping the watch's route stops its sidecar and restores direct.
      const token = (await bridge(page, 'start', 'abema', id) as any).token;
      expect(sidecarPids(app)).toHaveLength(1);
      expect(await bridge(page, 'stop', token)).toEqual({ ok: true });
      expect(await bridge(page, 'stop', token)).toEqual({ ok: false });
      expect(sidecarPids(app)).toEqual([]);
      const before = direct.state.connections;
      expect(await routedFetch(page, 'https://abema.tv/route-check')).toBe('failed');
      expect(direct.state.connections).toBeGreaterThan(before);

      // Closing the window stops a running route.
      await bridge(page, 'start', 'abema', id);
      const [running] = sidecarPids(app);
      expect(running).toBeGreaterThan(0);
      await app.close();
      const alive = () => { try { process.kill(running, 0); return true; } catch { return false; } };
      await expect.poll(alive).toBe(false);
    } finally {
      await app.close().catch(() => {});
      proxy.close(); direct.server.close();
    }
  });

  test('on Linux, where the PAC resolver cannot serve app pages, a routed provider fails closed', async () => {
    test.skip(process.platform !== 'linux' || !existsSync(sidecar), 'Linux with a built route sidecar only');
    const proxy = upstream(), direct = trap();
    const [proxyPort, directPort] = [await listen(proxy.server), await listen(direct.server)];
    const app = await launch(userData, { zygote: true, resolverRules: `MAP abema.tv 127.0.0.1:${directPort}, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1` });
    try {
      const page = await ready(app);
      const added = await bridge(page, 'add', 'Fixture', `http://127.0.0.1:${proxyPort}`) as any;
      expect(await bridge(page, 'start', 'abema', added.value[0].id)).toEqual({ ok: true, token: expect.any(String) });
      expect(await routedFetch(page, 'https://abema.tv/route-check')).toBe('failed');
      expect({ direct: direct.state.connections, proxy: proxy.seen.length }).toEqual({ direct: 0, proxy: 0 });
    } finally {
      await app.close();
      proxy.close(); direct.server.close();
    }
  });
});
