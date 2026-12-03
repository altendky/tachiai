import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { childPids as children, executable } from './child-processes.mjs';
import { APPROVAL_TEXT, approvalWindowBounds } from '../dist/abema-account-policy.js';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
const webRoot = process.env.TACHIAI_DESKTOP_WEB_ROOT ?? join(desktop, '..', 'web', 'build', 'dist');
const sidecar = process.env.TACHIAI_DESKTOP_ROUTE_SIDECAR ?? join(desktop, 'build', executable('route-sidecar'));
const dispatcher = process.env.TACHIAI_DESKTOP_ROUTE_DISPATCHER ?? join(desktop, 'build', executable('route-dispatcher'));
// The OpenVPN and OpenConnect build, where scripts/build-desktop-natives.sh
// made one for this OS.
const NATIVE_TARGETS: Record<string, string> = { 'linux-x64': 'linux-x86_64', 'darwin-arm64': 'darwin-arm64', 'win32-x64': 'windows-x86_64' };
const nativeSidecar = process.env.TACHIAI_DESKTOP_ROUTE_SIDECAR_NATIVE ??
  join(desktop, 'build', 'native', NATIVE_TARGETS[`${process.platform}-${process.arch}`] ?? 'none', executable('route-sidecar-native'));
const nativeBuilt = existsSync(nativeSidecar);
const expectedKinds = [...(existsSync(sidecar) ? ['http-connect', 'socks5', 'wireguard'] : []), ...(nativeBuilt ? ['openconnect', 'openvpn'] : [])];
const SECRET = 'PRIVATE_route_secret_1';
// A throwaway pair from `wg genkey | tee private | wg pubkey`.
const WIREGUARD_PRIVATE_KEY = 'WLtrhYmFsE8J66M2FT2ByYKBWcvw5eEoxezihBKZaHc=', WIREGUARD_PUBLIC_KEY = 'NykjbORXFNbxG2TNL74v2p8JAxmPOLlR1VG2H4s9pUY=';
const WIREGUARD = `[Interface]\nPrivateKey = ${WIREGUARD_PRIVATE_KEY}\nAddress = 10.0.0.2/32\n\n` +
  '[Peer]\nPublicKey = 3p7bfXt9wbTTW2HC7OQ1Nz+DQ8hbeGdNrfx+FG+IK08=\nAllowedIPs = 0.0.0.0/0\nEndpoint = 203.0.113.1:51820\n';
// A synthetic OpenVPN profile the shared parser accepts.
const OPENVPN = ['client', 'dev tun', 'proto udp', 'remote 192.0.2.10 1194', 'remote-cert-tls server',
  'verify-x509-name owned-vpn.example.test name', 'tls-version-min 1.2', 'nobind',
  '<ca>', '-----BEGIN CERTIFICATE-----', 'c3ludGhldGljLWNh', '-----END CERTIFICATE-----', '</ca>',
  '<cert>', '-----BEGIN CERTIFICATE-----', 'c3ludGhldGljLWNlcnQ=', '-----END CERTIFICATE-----', '</cert>',
  '<key>', '-----BEGIN PRIVATE KEY-----', 'c3ludGhldGljLWtleQ==', '-----END PRIVATE KEY-----', '</key>', ''].join('\n');

interface Options { storage?: boolean; fixture?: boolean }
// Never touches the user's keyring: on Linux Chromium's fixed-key store stands
// in, which only the unpackaged test override accepts, and macOS uses a mock
// keychain. Windows encrypts with the user's DPAPI key, which stores nothing.
// The routing fixture uses
// provider hosts under .localhost and sends loopback through the dispatcher.
async function launch(userData: string, options: Options = {}): Promise<ElectronApplication> {
  return electron.launch({ args: ['--password-store=basic', '--use-mock-keychain', '--disable-component-update', '.'], cwd: desktop, env: { ...process.env, TACHIAI_DESKTOP_WEB_ROOT: webRoot,
    TACHIAI_DESKTOP_USER_DATA: userData, TACHIAI_DESKTOP_ROUTE_SIDECAR: sidecar, TACHIAI_DESKTOP_ROUTE_DISPATCHER: dispatcher,
    TACHIAI_DESKTOP_ROUTE_SIDECAR_NATIVE: nativeSidecar,
    ...(options.storage === false ? {} : { TACHIAI_DESKTOP_TEST_ROUTE_STORAGE: 'basic_text' }),
    ...(options.fixture ? { TACHIAI_DESKTOP_TEST_ROUTE_FIXTURE: '1' } : {}) } as Record<string, string> });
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

// The app page's CSP admits only real provider hosts, so fixture requests are
// made by a hidden window of the app session: the same proxy, dispatcher and
// request guard, and the dispatcher's 407 is answered through app 'login' as
// the app's own requests are. (The main process's session.fetch has no login
// handler, so it would depend on credentials an earlier request cached.)
const routedFetch = (app: ElectronApplication, url: string) => app.evaluate(async ({ BrowserWindow, session }, url) => {
  const window = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition('persist:tachiai'), sandbox: true, contextIsolation: true } });
  try { await window.loadURL(url); return 'reached'; } catch { return 'failed'; } finally { window.destroy(); }
}, url);

// The app's route processes by binary name (process names cut off at 15 characters).
const childPids = (app: ElectronApplication, name: string): number[] => children(app.process().pid, name);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test.describe('desktop routes', () => {
  let userData: string;
  test.beforeAll(() => { test.skip(!existsSync(join(webRoot, 'app.html')), `Build apps/web first; ${webRoot} has no app.html`); });
  test.beforeEach(async () => { userData = await mkdtemp(join(tmpdir(), 'tachiai-routes-')); });
  test.afterEach(async () => { await rm(userData, { recursive: true, force: true, maxRetries: 5 }); });

  test('the routes, pair offsets, replay positions, Twitch account, updates and recovery bridges exist only in the app top frame', async () => {
    const app = await launch(userData);
    try {
      const page = await ready(app);
      expect(await page.evaluate(() => Object.keys((window as any).tachiaiDesktop.routes).sort()))
        .toEqual(['add', 'assign', 'hold', 'kinds', 'list', 'ready', 'release', 'remove', 'subscribe']);
      expect(await bridge(page, 'kinds')).toEqual(expectedKinds);
      // Unpackaged runs have no update feed, so the streams screen offers no check.
      expect(await page.evaluate(() => Object.keys((window as any).tachiaiDesktop.updates).sort())).toEqual(['check', 'download', 'restart', 'supported']);
      expect(await page.evaluate(() => (window as any).tachiaiDesktop.updates.supported())).toBe(false);
      expect(await page.evaluate(() => Object.keys((window as any).tachiaiDesktop.pairOffsets).sort())).toEqual(['read', 'save']);
      expect(await page.evaluate(() => Object.keys((window as any).tachiaiDesktop.replayPositions).sort())).toEqual(['forget', 'read', 'record']);
      expect(await page.evaluate(() => Object.keys((window as any).tachiaiDesktop.recovery))).toEqual(['restart']);
      // Restart relaunches the app and quits it, through the normal quit.
      await app.evaluate(({ app }) => {
        const owned = globalThis as any; owned.restartCalls = []; owned.restartOriginal = { relaunch: app.relaunch, quit: app.quit };
        app.relaunch = () => { owned.restartCalls.push('relaunch'); }; app.quit = () => { owned.restartCalls.push('quit'); };
      });
      expect(await page.evaluate(() => (window as any).tachiaiDesktop.recovery.restart())).toEqual({ ok: true });
      expect(await app.evaluate(({ app }) => { const owned = globalThis as any; Object.assign(app, owned.restartOriginal); return owned.restartCalls; }))
        .toEqual(['relaunch', 'quit']);
      await page.locator('#app-more').click();
      await expect(page.locator('#app-menu [role="menuitem"]')).toHaveText(['Open-source licenses']);
      await page.locator('#app-more').click();
      expect(await page.evaluate(() => ({ require: typeof (globalThis as any).require, ipc: typeof (globalThis as any).ipcRenderer })))
        .toEqual({ require: 'undefined', ipc: 'undefined' });
      await page.evaluate(() => new Promise<void>(resolve => {
        const frame = document.createElement('iframe'); frame.hidden = true; frame.onload = () => resolve();
        frame.src = 'tachiai://abema/harness/abema-app-worker-host.html'; document.body.append(frame);
      }));
      const child = page.frames().find(frame => frame.url() === 'tachiai://abema/harness/abema-app-worker-host.html')!;
      expect(await child.evaluate(() => ({ own: typeof (window as any).tachiaiDesktop,
        reach: [() => (parent as any).tachiaiDesktop, () => (top as any).tachiaiDesktop.routes, () => (top as any).tachiaiDesktop.updates,
          () => (top as any).tachiaiDesktop.pairOffsets, () => (top as any).tachiaiDesktop.replayPositions, () => (top as any).tachiaiDesktop.twitchAccount,
          () => (top as any).tachiaiDesktop.recovery].map(read => {
          try { return typeof read(); } catch { return 'blocked'; }
        }) }))).toEqual({ own: 'undefined', reach: ['blocked', 'blocked', 'blocked', 'blocked', 'blocked', 'blocked', 'blocked'] });
      const leaks = await app.evaluate(async ({ app, BrowserWindow, session }) => ({ quic: app.commandLine.hasSwitch('disable-quic'),
        webrtc: BrowserWindow.getAllWindows()[0].webContents.getWebRTCIPHandlingPolicy(),
        proxy: await session.fromPartition('persist:tachiai').resolveProxy('https://example.com/') }));
      // Every request of the app session goes to the route dispatcher.
      expect(leaks).toEqual({ quic: true, webrtc: 'disable_non_proxied_udp', proxy: expect.stringMatching(/^PROXY 127\.0\.0\.1:\d+$/) });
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
          expect(added).toEqual({ ok: true, value: [{ id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: 'Fixture', kind: 'http-connect', endpoint: '127.0.0.1:9', publicKey: null }] });
          expect(await changes).toBe('changed');
          // Arguments are checked in main: shape and size, then the parser.
          expect(await bridge(page, 'add', ' padded', configuration)).toBe('refused');
          expect(await bridge(page, 'add', 'Big', 'x'.repeat(8193))).toBe('refused');
          expect(await bridge(page, 'add', 'Other', 'not a route')).toEqual({ ok: false, category: 'FORMAT' });
          expect(await bridge(page, 'remove', '../route-profiles.bin')).toBe('refused');
          expect(await bridge(page, 'ready', 'elsewhere', (added as any).value[0].id)).toBe('refused');
          expect(await bridge(page, 'assign', { abema: 'direct', twitch: 'system' })).toBe('refused');
        } else {
          const listed = await bridge(page, 'list') as any;
          expect(listed).toEqual({ ok: true, value: [{ id: expect.any(String), name: 'Fixture', kind: 'http-connect', endpoint: '127.0.0.1:9', publicKey: null }] });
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

  test('pair offsets round-trip in OS-encrypted storage, one pair at a time', async () => {
    const key = 'ab'.repeat(32), other = 'cd'.repeat(32);
    const offsets = (page: Page, method: string, ...args: unknown[]) => page.evaluate(async ({ method, args }) => {
      try { return await (window as any).tachiaiDesktop.pairOffsets[method](...args); } catch { return 'refused'; }
    }, { method, args });
    for (const step of ['save', 'reopen'] as const) {
      const app = await launch(userData);
      try {
        const page = await ready(app);
        if (step === 'save') {
          expect(await offsets(page, 'read', key)).toEqual({ ok: true, value: null });
          expect(await offsets(page, 'save', key, { offsetMs: 26400, enabled: true })).toEqual({ ok: true, value: null });
          expect(await offsets(page, 'save', other, { offsetMs: -5000, enabled: false })).toEqual({ ok: true, value: null });
          expect(await offsets(page, 'save', key, { offsetMs: 86400001, enabled: true })).toBe('refused');
          expect(await offsets(page, 'read', '../pair-offsets.bin')).toBe('refused');
        } else {
          expect(await offsets(page, 'read', key)).toEqual({ ok: true, value: { offsetMs: 26400, enabled: true } });
          expect(await offsets(page, 'read', other)).toEqual({ ok: true, value: { offsetMs: -5000, enabled: false } });
          const stored = (await readFile(join(userData, 'pair-offsets.bin'))).toString('latin1');
          expect(stored).not.toContain(key); expect(stored).not.toContain('26400');
        }
      } finally { await app.close(); }
    }
    // Without OS secret storage nothing is read or saved.
    test.skip(process.platform !== 'linux', 'macOS and Windows always have OS secret storage');
    const app = await launch(userData, { storage: false });
    try {
      const page = await ready(app);
      expect(await offsets(page, 'read', key)).toEqual({ ok: false, category: 'STORAGE' });
      expect(await offsets(page, 'save', key, { offsetMs: 0, enabled: true })).toEqual({ ok: false, category: 'STORAGE' });
    } finally { await app.close(); }
  });

  test('replay positions round-trip in OS-encrypted storage, only the asked items', async () => {
    const first = 'ab'.repeat(32), second = 'cd'.repeat(32);
    const positions = (page: Page, method: string, ...args: unknown[]) => page.evaluate(async ({ method, args }) => {
      try { return await (window as any).tachiaiDesktop.replayPositions[method](...args); } catch { return 'refused'; }
    }, { method, args });
    for (const step of ['save', 'reopen'] as const) {
      const app = await launch(userData);
      try {
        const page = await ready(app);
        if (step === 'save') {
          expect(await positions(page, 'read', [first])).toEqual({ ok: true, value: [] });
          expect(await positions(page, 'record', [{ item: first, positionMs: 8045000 }, { item: second, positionMs: 0 }])).toEqual({ ok: true, value: null });
          expect(await positions(page, 'record', [{ item: first, positionMs: 604800001 }])).toBe('refused');
          expect(await positions(page, 'read', ['../replay-positions.bin'])).toBe('refused');
        } else {
          expect(await positions(page, 'read', [second])).toEqual({ ok: true, value: [{ item: second, positionMs: 0 }] });
          expect(await positions(page, 'forget', [second])).toEqual({ ok: true, value: null });
          expect(await positions(page, 'read', [first, second])).toEqual({ ok: true, value: [{ item: first, positionMs: 8045000 }] });
          const stored = (await readFile(join(userData, 'replay-positions.bin'))).toString('latin1');
          expect(stored).not.toContain(first); expect(stored).not.toContain('8045000');
        }
      } finally { await app.close(); }
    }
  });

  test('Twitch grants are kept encrypted in main, and former IndexedDB records move there once', async () => {
    const LEGACY = 'tachiai-twitch-accounts', moved = '11111111-2222-4333-8444-555555555555', broken = '66666666-7777-4888-8999-aaaaaaaaaaaa';
    const saved = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff', revision = '01234567-89ab-4cde-8f01-23456789abcd';
    const grant = (access: string) => ({ clientId: 'ue6666qo983tsx6so1t0vnawi233wa', userId: '12345', login: 'owned_account', scopes: ['user:read:follows'],
      accessToken: access, refreshToken: `${access}_REFRESH`, retiringAccessToken: null, savedAtMs: 1800000000000, validatedAtMs: 1800000000000,
      providerExpiresAtMs: null });
    const twitch = (page: Page, method: string, ...args: unknown[]) => page.evaluate(async ({ method, args }) => {
      try { return await (window as any).tachiaiDesktop.twitchAccount[method](...args); } catch { return 'refused'; }
    }, { method, args });
    const databases = (page: Page) => page.evaluate(async () => (await indexedDB.databases()).map(database => database.name));
    // Writes records into the former browser store, as earlier desktop builds did.
    const seed = (page: Page, records: [string, unknown][]) => page.evaluate(({ name, records }) => new Promise<void>((resolve, reject) => {
      const open = indexedDB.open(name, 1);
      open.onupgradeneeded = () => open.result.createObjectStore('accounts');
      open.onerror = () => reject(Error('Owned fixture'));
      open.onsuccess = () => {
        const tx = open.result.transaction('accounts', 'readwrite');
        for (const [key, value] of records) tx.objectStore('accounts').put(value, key);
        tx.oncomplete = () => { open.result.close(); resolve(); }; tx.onerror = () => reject(Error('Owned fixture'));
      };
    }), { name: LEGACY, records });
    const legacyRecord = { schema: 1, instanceId: moved, revision, grant: { ...grant('PRIVATE_LEGACY_ACCESS'), retentionUntilMs: 1800600000000 } };
    const onDisk = async (id: string) => (await readFile(join(userData, 'twitch-accounts', `${id}.bin`))).toString('latin1');
    for (const step of ['save', 'migrate'] as const) {
      const app = await launch(userData);
      try {
        const page = await ready(app);
        if (step === 'save') {
          expect(await page.evaluate(() => Object.keys((window as any).tachiaiDesktop.twitchAccount).sort()))
            .toEqual(['clear', 'migrate', 'read', 'replace', 'subscribe']);
          // The app's accounts use main's store: the browser database is never opened.
          expect(await databases(page)).not.toContain(LEGACY);
          const created = await twitch(page, 'replace', saved, null, grant('PRIVATE_SAVED_ACCESS')) as any;
          expect(created).toEqual({ ok: true, value: { schema: 1, instanceId: saved, revision: expect.stringMatching(/^[0-9a-f-]{36}$/), grant: grant('PRIVATE_SAVED_ACCESS') } });
          expect(await twitch(page, 'replace', saved, null, grant('PRIVATE_OTHER_ACCESS'))).toEqual({ ok: true, value: null });
          expect(await twitch(page, 'replace', '../route-profiles', null, grant('PRIVATE_OTHER_ACCESS'))).toBe('refused');
          expect(await twitch(page, 'replace', saved, created.value.revision, { ...grant('PRIVATE_OTHER_ACCESS'), clientId: 'other' })).toBe('refused');
          expect(await twitch(page, 'read', saved)).toEqual(created);
          const stored = await onDisk(saved);
          expect(stored).not.toContain('PRIVATE_SAVED_ACCESS'); expect(stored).not.toContain('owned_account');
          expect(await databases(page)).not.toContain(LEGACY);
          await seed(page, [[moved, legacyRecord], [broken, { schema: 1, instanceId: broken, revision, grant: { malformed: true } }]]);
        } else {
          // Moved at startup, then the database is deleted.
          await expect.poll(() => databases(page)).not.toContain(LEGACY);
          const { retentionUntilMs: _, ...current } = legacyRecord.grant;
          expect(await twitch(page, 'read', moved)).toEqual({ ok: true, value: { ...legacyRecord, grant: current } });
          expect(await onDisk(moved)).not.toContain('PRIVATE_LEGACY_ACCESS');
          // An unreadable record is not moved.
          expect(await twitch(page, 'read', broken)).toEqual({ ok: true, value: null });
          expect((await twitch(page, 'read', saved) as any).value.grant).toEqual(grant('PRIVATE_SAVED_ACCESS'));
          const cleared = await twitch(page, 'clear', saved) as any;
          expect(cleared).toEqual({ ok: true, value: { previous: expect.objectContaining({ instanceId: saved }), unknown: false } });
          expect((await twitch(page, 'read', saved) as any).value.grant).toBeNull();
          expect(await onDisk(saved)).not.toContain('PRIVATE_SAVED_ACCESS');
        }
      } finally { await app.close(); }
    }
    // Without OS secret storage nothing moves or is read: the former record stays where it was.
    test.skip(process.platform !== 'linux', 'macOS and Windows always have OS secret storage');
    const app = await launch(userData, { storage: false });
    try {
      const page = await ready(app);
      const waiting = 'cccccccc-dddd-4eee-8fff-000000000000';
      await seed(page, [[waiting, { ...legacyRecord, instanceId: waiting }]]);
      await page.reload(); await expect(page.locator('#picker')).toBeVisible();
      expect(await twitch(page, 'read', waiting)).toEqual({ ok: false, category: 'STORAGE' });
      expect(await databases(page)).toContain(LEGACY);
      expect(existsSync(join(userData, 'twitch-accounts', `${waiting}.bin`))).toBe(false);
    } finally { await app.close(); }
  });

  test('saved routes are unavailable rather than stored without OS secret storage', async () => {
    // Only Linux can start without OS secret storage; the unit tests cover the
    // other platforms' admission rules.
    test.skip(process.platform !== 'linux', 'macOS and Windows always have OS secret storage');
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
    test.skip(!existsSync(sidecar), 'Build the route processes first (npm run build:sidecar)');
    const app = await launch(userData);
    try {
      const page = await ready(app);
      await page.evaluate(() => { location.hash = 'routes'; });
      await expect(page.getByText('No saved routes.')).toBeVisible();
      await page.getByRole('button', { name: 'Paste / enter manually' }).click();
      await page.getByLabel('Route configuration').fill('http://127.0.0.1:9');
      await page.getByRole('button', { name: 'Preview import' }).click();
      // The form may render again (the route kinds arriving, for one) while the
      // name is typed, so fill until Save accepts it.
      const save = page.getByRole('button', { name: 'Save route' });
      await expect(async () => {
        await page.getByLabel('Route name').fill('Fixture');
        await expect(save).toBeEnabled({ timeout: 1000 });
      }).toPass();
      await save.click();
      await expect(page.getByText('Fixture · HTTP CONNECT proxy')).toBeVisible();
      expect(await bridge(page, 'list')).toEqual({ ok: true, value: [expect.objectContaining({ name: 'Fixture', endpoint: '127.0.0.1:9' })] });
      await page.getByRole('button', { name: 'Delete Fixture' }).click();
      await page.locator('#app-dialog').getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(page.getByText('No saved routes.')).toBeVisible();
      // A WireGuard route shows the public key main derives; the private key stays in main.
      await page.locator('input[type=file]').setInputFiles({ name: 'route.conf', mimeType: 'text/plain', buffer: Buffer.from(WIREGUARD) });
      await expect(page.getByText(`Public key: ${WIREGUARD_PUBLIC_KEY}`, { exact: true })).toBeVisible();
      await expect(async () => {
        await page.getByLabel('Route name').fill('Tunnel');
        await expect(save).toBeEnabled({ timeout: 1000 });
      }).toPass();
      await save.click();
      await expect(page.getByText(`203.0.113.1:51820 · Public key: ${WIREGUARD_PUBLIC_KEY} · Saved only · not connected`, { exact: true })).toBeVisible();
      const listed = await bridge(page, 'list');
      expect(listed).toEqual({ ok: true, value: [expect.objectContaining({ name: 'Tunnel', kind: 'wireguard', publicKey: WIREGUARD_PUBLIC_KEY })] });
      expect(JSON.stringify(listed)).not.toContain(WIREGUARD_PRIVATE_KEY);
      await page.getByRole('button', { name: 'Delete Tunnel' }).click();
      await page.locator('#app-dialog').getByRole('button', { name: 'Delete', exact: true }).click();
      await expect(page.getByText('No saved routes.')).toBeVisible();
      await page.locator('input[type=file]').setInputFiles({ name: 'route.ovpn', mimeType: 'text/plain', buffer: Buffer.from(OPENVPN) });
      if (nativeBuilt) {
        // The native build runs OpenVPN, so import offers to save it.
        await expect(page.getByText('OpenVPN · Endpoint: 192.0.2.10:1194')).toBeVisible();
        await page.getByRole('button', { name: 'Discard import' }).click();
      } else {
        // Without it, import refuses OpenVPN and saves nothing.
        await expect(page.getByRole('alert')).toHaveText('This kind of route is not available on this computer yet. Nothing was saved.');
        await expect(page.getByLabel('Route name')).toHaveCount(0);
        expect(await bridge(page, 'add', 'VPN', OPENVPN)).toEqual({ ok: false, category: 'KIND' });
      }
      await expect(page.getByText('No saved routes.')).toBeVisible();
    } finally { await app.close(); }
  });

  test('the ABEMA sign-in window opens at once with its bar rendered and no menu bar', async () => {
    // In the routing fixture abema.tv belongs to no route, so the sign-in
    // page's requests are refused and nothing reaches ABEMA.
    const app = await launch(userData, { fixture: true });
    try {
      const page = await ready(app);
      expect(await bridge(page, 'assign', { abema: 'system', twitch: 'system' })).toEqual({ ok: true });
      const instance = '0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60';
      const account = (method: string) => page.evaluate(({ method, instance }) => (window as any).tachiaiDesktop.abemaAccount[method](instance), { method, instance });
      expect(await account('connect')).toEqual({ ok: true });
      await expect.poll(() => app.windows().some(candidate => candidate.url().startsWith('data:text/html'))).toBe(true);
      const bar = app.windows().find(candidate => candidate.url().startsWith('data:text/html'))!;
      // The bar's own page, read from its DOM: Android's heading, back control and status line.
      await expect(bar.getByRole('heading', { name: 'ABEMA sign-in', exact: true })).toBeVisible();
      await expect(bar.getByRole('button', { name: 'Return to Tachiai', exact: true })).toBeVisible();
      await expect(bar.getByRole('status')).toHaveText(/^(Preparing ABEMA’s browser|If already signed in|ABEMA’s page could not be loaded)/);
      expect(await bar.evaluate(() => getComputedStyle(document.body).backgroundColor)).not.toBe('rgb(255, 255, 255)');
      // Wide enough for ABEMA's desktop site, within the app window's display.
      const sizes = await app.evaluate(({ BaseWindow, screen }) => {
        const windows = BaseWindow.getAllWindows();
        const signIn = windows.find(candidate => candidate.getTitle() === 'ABEMA sign-in')!;
        const main = windows.find(candidate => candidate !== signIn)!;
        const { width, height } = signIn.getBounds();
        return { window: { width, height }, workArea: screen.getDisplayMatching(main.getBounds()).workArea };
      });
      const expected = approvalWindowBounds(sizes.workArea);
      expect(sizes.window).toEqual({ width: expected.width, height: expected.height });
      expect(sizes.window.width).toBeGreaterThan(520);
      // The bar is as tall as its heading and whole status line, as Android's
      // is, and ABEMA's page starts below it: every status shows whole, in one
      // or two lines at the default width and at the window's narrowest.
      const shown = () => bar.evaluate(() => {
        const status = document.getElementById('status')!;
        return { text: status.textContent, bottom: status.getBoundingClientRect().bottom, height: innerHeight, width: innerWidth,
          clipped: status.scrollHeight > status.clientHeight };
      });
      const bounds = () => app.evaluate(({ BaseWindow }) => {
        const window = BaseWindow.getAllWindows().find(candidate => candidate.getTitle() === 'ABEMA sign-in')!;
        const [bar, page] = window.contentView.children.map(view => view.getBounds());
        return { bar, page, content: window.getContentBounds() };
      });
      const statuses = Object.entries(APPROVAL_TEXT).filter(([key]) => key !== 'title' && key !== 'return').map(([, text]) => text)
        .sort((a, b) => b.length - a.length);
      const whole = async (text: string) => {
        // Main may send its own status meanwhile; this one is shown again until it holds.
        await app.evaluate(({ webContents }, text) =>
          webContents.getAllWebContents().find(contents => contents.getURL().startsWith('data:text/html'))!.send('tachiai:abema-approval:status', text), text);
        const status = await shown(), layout = await bounds();
        expect(status.text).toBe(text);
        expect(status.clipped).toBe(false);
        expect(status.bottom).toBeLessThanOrEqual(status.height);
        expect(layout.bar.height).toBe(Math.ceil(status.bottom));
        expect(layout.page.y).toBe(layout.bar.height);
        expect(layout.page.y + layout.page.height).toBe(layout.content.height);
        return layout.bar.height;
      };
      // Heading 48, padding 16 and two 21.6 px lines.
      for (const text of statuses) await expect(async () => expect(await whole(text)).toBeLessThanOrEqual(108)).toPass({ timeout: 10000 });
      await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().find(candidate => candidate.getTitle() === 'ABEMA sign-in')!.setSize(360, 820));
      await expect.poll(async () => (await shown()).width).toBeLessThanOrEqual(360);
      for (const text of statuses) await expect(async () => { await whole(text); }).toPass({ timeout: 10000 });
      expect((await account('status') as any).canCancel).toBe(true);
      const windows = await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().map(window => ({ title: window.getTitle(), menu: window.isMenuBarVisible() })));
      const signIn = windows.filter(window => window.title === 'ABEMA sign-in');
      expect(signIn).toHaveLength(1);
      // macOS has only the app menu, at the top of the screen.
      if (process.platform !== 'darwin') expect(signIn[0].menu).toBe(false);
      // Return to Tachiai ends the sign-in.
      await bar.getByRole('button', { name: 'Return to Tachiai', exact: true }).click();
      await expect.poll(async () => { const state = await account('status') as any; return [state.progress, state.canCancel]; }).toEqual(['IDLE', false]);
    } finally { await app.close(); }
  });

  test('an expired saved ABEMA account is renewed in a window that is never shown; a failed renewal keeps it', async () => {
    // As above, the fixture routes no ABEMA host, so the renewal page's
    // requests are refused and nothing reaches ABEMA.
    const app = await launch(userData, { fixture: true });
    try {
      const page = await ready(app);
      expect(await bridge(page, 'assign', { abema: 'system', twitch: 'system' })).toEqual({ ok: true });
      const instance = '0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60', now = Date.now();
      // A synthetic unsigned token that expired an hour ago, saved as main saves one.
      const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const bearer = `${segment({ alg: 'none' })}.${segment({ sub: 'user_1-A', exp: Math.floor(now / 1000) - 3600 })}.c2lnbmF0dXJl`;
      const record = JSON.stringify({ schema: 1, instanceId: instance, userId: 'user_1-A', bearer, expiresAtMs: (Math.floor(now / 1000) - 3600) * 1000,
        acceptedAtMs: now - 7_200_000, generation: 1 });
      const directory = join(userData, 'abema-accounts'), file = join(directory, `${instance}.bin`);
      await app.evaluate(async ({ safeStorage }, { directory, file, record }) => {
        const fs = (process as any).getBuiltinModule('node:fs');
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(file, await safeStorage.encryptStringAsync(record));
      }, { directory, file, record });
      const saved = await readFile(file);
      const account = (method: string) => page.evaluate(({ method, instance }) => (window as any).tachiaiDesktop.abemaAccount[method](instance), { method, instance });
      await expect.poll(async () => ((await account('status')) as any).expired).toBe(true);
      // Each renewal's browser lives briefly here: main records every one it sees.
      await app.evaluate(({ BaseWindow }) => {
        const seen = (globalThis as any).renewalWindows = new Map<number, boolean>();
        setInterval(() => { for (const window of BaseWindow.getAllWindows()) if (window.getTitle() === 'ABEMA sign-in') seen.set(window.id, seen.get(window.id) || window.isVisible()); }, 1);
      });
      expect(await account('load')).toEqual({ ok: true });
      await expect.poll(async () => ((await account('status')) as any).progress).toBe('RENEWING');
      // Its page fails, and the check's retries (2, 5 and 15 s) fail too: the
      // grant is kept and needs reconnection.
      await expect.poll(async () => { const state = await account('status') as any; return [state.progress, state.status, state.saved]; },
        { timeout: 45_000 }).toEqual(['IDLE', 'RECONNECT_REQUIRED', true]);
      // A browser per attempt (sampled, so a short-lived one may be missed), none ever shown, none left.
      const visible = await app.evaluate(() => [...(globalThis as any).renewalWindows.values()]);
      expect(visible.length).toBeGreaterThan(0);
      expect(visible.every(shown => shown === false)).toBe(true);
      expect(await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows().filter(window => window.getTitle() === 'ABEMA sign-in').length)).toBe(0);
      expect(app.windows().filter(candidate => candidate.url().startsWith('data:text/html'))).toHaveLength(0);
      expect((await readFile(file)).equals(saved)).toBe(true);
    } finally { await app.close(); }
  });

  test('a routed provider goes only through its route, everything else goes direct, and a dead route refuses', async () => {
    test.skip(!existsSync(sidecar) || !existsSync(dispatcher), 'Build the route processes first (npm run build:sidecar)');
    const proxy = upstream(), direct = trap();
    const [proxyPort, directPort] = [await listen(proxy.server), await listen(direct.server)];
    const app = await launch(userData, { fixture: true });
    try {
      const page = await ready(app);
      // The page reports its own (system) routes before it shows its setup.
      await expect(page.locator('#app-source-list .source-group-heading').first()).toBeAttached();
      const added = await bridge(page, 'add', 'Fixture', `http://fixture_user:${SECRET}@127.0.0.1:${proxyPort}`) as any;
      const id = added.value[0].id;
      expect(await bridge(page, 'assign', { abema: id, twitch: 'system' })).toEqual({ ok: true });
      expect(await bridge(page, 'ready', 'abema', id)).toEqual({ ok: true });
      expect(await bridge(page, 'ready', 'twitch', id)).toEqual({ ok: false });

      expect(await routedFetch(app, 'https://owned-abema.localhost/route-check')).toBe('failed');
      expect(proxy.seen.map(entry => entry.target)).toEqual(['CONNECT owned-abema.localhost:443 HTTP/1.1']);
      expect(proxy.seen[0].authorization).toBe(`Basic ${Buffer.from(`fixture_user:${SECRET}`).toString('base64')}`);
      expect(direct.state.connections).toBe(0);
      // An unrouted host goes direct through the dispatcher, never through the route.
      expect(await routedFetch(app, `https://127.0.0.1:${directPort}/route-check`)).toBe('failed');
      const reached = direct.state.connections;
      expect(reached).toBeGreaterThan(0);
      expect(proxy.seen).toHaveLength(1);

      // A sidecar that dies, or stops on its own, refuses its provider until
      // the route is retried; nothing goes direct meanwhile.
      for (const signal of ['SIGKILL', 'SIGTERM'] as const) {
        const [pid] = childPids(app, 'route-sidecar');
        expect(pid).toBeGreaterThan(0);
        process.kill(pid, signal);
        await expect.poll(() => childPids(app, 'route-sidecar')).toEqual([]);
        const seen = proxy.seen.length;
        expect(await routedFetch(app, 'https://owned-abema.localhost/route-check')).toBe('failed');
        expect({ direct: direct.state.connections, proxy: proxy.seen.length }).toEqual({ direct: reached, proxy: seen });
        expect(await bridge(page, 'ready', 'abema', id)).toEqual({ ok: true });
        expect(await routedFetch(app, 'https://owned-abema.localhost/route-check')).toBe('failed');
        expect(proxy.seen.length).toBe(seen + 1);
      }

      // A removed route refuses its provider, and back on the system network
      // its sidecar is gone.
      expect(await bridge(page, 'remove', id)).toEqual({ ok: true, value: [] });
      await expect.poll(() => childPids(app, 'route-sidecar')).toEqual([]);
      const seen = proxy.seen.length;
      expect(await routedFetch(app, 'https://owned-abema.localhost/route-check')).toBe('failed');
      expect({ direct: direct.state.connections, proxy: proxy.seen.length }).toEqual({ direct: reached, proxy: seen });
      expect(await bridge(page, 'assign', { abema: 'system', twitch: 'system' })).toEqual({ ok: true });

      // Quitting stops the route processes.
      const readded = await bridge(page, 'add', 'Fixture', `http://127.0.0.1:${proxyPort}`) as any;
      await bridge(page, 'assign', { abema: readded.value[0].id, twitch: 'system' });
      expect(await bridge(page, 'ready', 'abema', readded.value[0].id)).toEqual({ ok: true });
      const running = [...childPids(app, 'route-sidecar'), ...childPids(app, 'route-dispatcher')];
      expect(running).toHaveLength(2);
      await app.close();
      await expect.poll(() => running.filter(alive)).toEqual([]);
    } finally {
      await app.close().catch(() => {});
      proxy.close(); direct.server.close();
    }
  });

  test('a routed Twitch goes only through its route and is refused, never sent direct, while that route is down', async () => {
    test.skip(!existsSync(sidecar) || !existsSync(dispatcher), 'Build the route processes first (npm run build:sidecar)');
    const proxy = upstream();
    const proxyPort = await listen(proxy.server);
    const app = await launch(userData, { fixture: true });
    try {
      const page = await ready(app);
      await expect(page.locator('#app-source-list .source-group-heading').first()).toBeAttached();
      const added = await bridge(page, 'add', 'Fixture', `http://127.0.0.1:${proxyPort}`) as any;
      const id = added.value[0].id;
      expect(await bridge(page, 'assign', { abema: 'system', twitch: id })).toEqual({ ok: true });
      expect(await bridge(page, 'ready', 'twitch', id)).toEqual({ ok: true });
      expect(await bridge(page, 'ready', 'abema', id)).toEqual({ ok: false });
      const twitch = 'https://owned-twitch.localhost/route-check';
      expect(await routedFetch(app, twitch)).toBe('failed');
      expect(proxy.seen.map(entry => entry.target)).toEqual(['CONNECT owned-twitch.localhost:443 HTTP/1.1']);
      // ABEMA stays on the system network: its host never reaches Twitch's route.
      expect(await routedFetch(app, 'https://owned-abema.localhost/route-check')).toBe('failed');
      expect(proxy.seen).toHaveLength(1);
      // A dead route refuses Twitch rather than send it over the system network.
      const [pid] = childPids(app, 'route-sidecar');
      process.kill(pid, 'SIGKILL');
      await expect.poll(() => childPids(app, 'route-sidecar')).toEqual([]);
      expect(await routedFetch(app, twitch)).toBe('failed');
      expect(proxy.seen).toHaveLength(1);
      // Retrying the route carries Twitch through it again.
      expect(await bridge(page, 'ready', 'twitch', id)).toEqual({ ok: true });
      expect(await routedFetch(app, twitch)).toBe('failed');
      expect(proxy.seen).toHaveLength(2);
    } finally {
      await app.close().catch(() => {});
      proxy.close();
    }
  });

  test('playback keeps a provider on its held route through a change until the page releases it or reloads', async () => {
    test.skip(!existsSync(sidecar) || !existsSync(dispatcher), 'Build the route processes first (npm run build:sidecar)');
    const proxy = upstream();
    const proxyPort = await listen(proxy.server);
    const app = await launch(userData, { fixture: true });
    try {
      const page = await ready(app);
      await expect(page.locator('#app-source-list .source-group-heading').first()).toBeAttached();
      const added = await bridge(page, 'add', 'Fixture', `http://127.0.0.1:${proxyPort}`) as any;
      const id = added.value[0].id, session = '4c5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60';
      expect(await bridge(page, 'assign', { abema: 'system', twitch: id })).toEqual({ ok: true });
      expect(await bridge(page, 'ready', 'twitch', id)).toEqual({ ok: true });
      // Only the provider's current route can be held.
      expect(await bridge(page, 'hold', session, 'twitch', 'system')).toEqual({ ok: false });
      expect(await bridge(page, 'hold', session, 'twitch', id)).toEqual({ ok: true });
      const twitch = 'https://owned-twitch.localhost/route-check';
      // Moving Twitch to System network waits: its playback keeps the route,
      // and nothing is sent direct.
      expect(await bridge(page, 'assign', { abema: 'system', twitch: 'system' })).toEqual({ ok: true });
      expect(await routedFetch(app, twitch)).toBe('failed');
      expect(proxy.seen).toHaveLength(1);
      // Deleting the held route waits as well.
      expect(await bridge(page, 'remove', id)).toMatchObject({ ok: true });
      expect(await routedFetch(app, twitch)).toBe('failed');
      expect(proxy.seen).toHaveLength(2);
      expect(childPids(app, 'route-sidecar')).toHaveLength(1);
      // Requests chosen for System network wait rather than use the held route.
      await page.evaluate(() => { const w = window as any; w.systemReady = 'waiting';
        w.tachiaiDesktop.routes.ready('twitch', 'system').then((result: unknown) => { w.systemReady = result; }); });
      await page.waitForTimeout(300);
      expect(await page.evaluate(() => (window as any).systemReady)).toBe('waiting');
      // Reloading the page releases its holds; the change then applies.
      await page.reload(); await ready(app);
      await expect.poll(() => childPids(app, 'route-sidecar')).toEqual([]);
      expect(await bridge(page, 'ready', 'twitch', 'system')).toEqual({ ok: true });
      expect(await routedFetch(app, twitch)).toBe('failed');
      expect(proxy.seen).toHaveLength(2);
    } finally {
      await app.close().catch(() => {});
      proxy.close();
    }
  });
});
