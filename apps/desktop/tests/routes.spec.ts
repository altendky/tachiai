import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import { childPids as children, executable } from './child-processes.mjs';
import { approvalText, approvalWindowBounds } from '../dist/abema-account-policy.js';
import { loadCore } from '../dist/core.js';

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
const WIREGUARD = `[Interface]\nPrivateKey = ${WIREGUARD_PRIVATE_KEY}\nAddress = 10.0.0.2/32\nDNS = 10.0.0.1\n\n` +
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
// Linux runs on a virtual display (with-xvfb.sh), where the GPU process can
// fail to start and sometimes is not started again. The window then never
// paints, so it is never shown and gets no animation frames, and a click
// waits forever for the element to be stable. Software compositing needs no
// GPU process start.
const gpu = process.platform === 'linux' ? ['--disable-gpu'] : [];
async function launch(userData: string, options: Options = {}): Promise<ElectronApplication> {
  return electron.launch({ args: ['--password-store=basic', '--use-mock-keychain', '--disable-component-update', ...gpu, '.'], cwd: desktop, env: { ...process.env, TACHIAI_DESKTOP_WEB_ROOT: webRoot,
    TACHIAI_DESKTOP_USER_DATA: userData, TACHIAI_DESKTOP_ROUTE_SIDECAR: sidecar, TACHIAI_DESKTOP_ROUTE_DISPATCHER: dispatcher,
    TACHIAI_DESKTOP_ROUTE_SIDECAR_NATIVE: nativeSidecar,
    ...(options.storage === false ? {} : { TACHIAI_DESKTOP_TEST_ROUTE_STORAGE: 'basic_text' }),
    ...(options.fixture ? { TACHIAI_DESKTOP_TEST_ROUTE_FIXTURE: '1' } : {}) } as Record<string, string> });
}

// The page's first read after a launch loads the core model and opens the
// new profile's storage before it reports its routes and lists its sources.
// A Windows runner occasionally stalls a whole launch for seconds (its first
// navigation taking over 4 s where it usually takes under 1 s, #1456), so
// waits on that first read allow more than expect's default 5 s.
const FIRST_READ = { timeout: 15000 };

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
// its credentials, then answers 502 and closes, so nothing reaches a real
// provider. Answering 200 instead stands for a working route: the walk's
// tunnel to the provider is established (then closed).
function upstream(answer: { status: 200 | 502 } = { status: 502 }) {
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
      socket.end(answer.status === 200 ? 'HTTP/1.1 200 Connection established\r\n\r\n' : 'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
    });
  });
  return { server, seen, answer, close: () => { for (const socket of sockets) socket.destroy(); server.close(); } };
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

// The page's saved setup, as a user's earlier session left it in the former
// web record, written into its own store; the page migrates it and reports
// its routes to main.
const TWITCH_INSTANCE = 'c0000000-0000-4000-8000-000000000001', ABEMA_INSTANCE = 'c0000000-0000-4000-8000-000000000002';
// A broadcaster: a stream that names a login cannot play, as on Android (#991).
const STREAM = { id: '4b8ebc48-a448-39fd-be0f-02aaee86a7da', title: 'Virtual Japan · Live', resource: { kind: 'broadcaster', identity: '123', intent: 'CHANNEL' }, availability: 'UNKNOWN' };
async function setup(page: Page, twitch: string[] | null, abema: string[] = ['system']) {
  await page.evaluate(async ({ twitch, abema, ids, stream }) => {
    const providers = [{ id: ids.abema, service: 'abema', defaultName: 'ABEMA', customName: null, routes: abema, streams: [] },
      ...(twitch ? [{ id: ids.twitch, service: 'twitch', defaultName: 'Twitch', customName: null, routes: twitch, streams: [stream] }] : [])];
    const config = { schema: 1, providers, assignments: { A: twitch ? { itemId: stream.id, instanceId: ids.twitch } : null, B: null } };
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open('tachiai-app-public', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('setup');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction('setup', 'readwrite');
        tx.objectStore('setup').put(config, 'config'); tx.objectStore('setup').delete('bundle');
        tx.oncomplete = () => { open.result.close(); resolve(); }; tx.onerror = () => reject(tx.error);
      };
    });
    // As another window's change would: the page reads the setup again.
    new BroadcastChannel('tachiai-app-public-v1').postMessage('committed');
  }, { twitch, abema, ids: { twitch: TWITCH_INSTANCE, abema: ABEMA_INSTANCE }, stream: STREAM });
}

// A playback run driven through the page's bridge, as the viewer drives it:
// startup, play and feed events, recording the progress and run messages
// main sends back.
async function record(page: Page) {
  await page.evaluate(() => {
    const owned = (window as any).routeMessages = { progress: [] as unknown[], run: [] as unknown[] };
    (window as any).tachiaiDesktop.routes.listen((kind: 'progress' | 'run', value: unknown) => owned[kind].push(value));
  });
}
const messages = (page: Page): Promise<{ progress: any[]; run: any[] }> => page.evaluate(() => (window as any).routeMessages);
const effects = async (page: Page) => (await messages(page)).run.flatMap(message => message.effects ?? []);
const views = async (page: Page) => (await messages(page)).run.flatMap(message => message.feeds ?? []);
const feedFailure = { reason: 'networkFailed', httpStatus: null, player: null, transientPreparation: false, scheduledStartEpochMs: null, routes: [], startup: null };
async function play(page: Page): Promise<number> {
  const token = '7c5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60';
  expect(await bridge(page, 'startup', token, [{ instanceId: TWITCH_INSTANCE, service: 'twitch' }])).toMatchObject({ ok: true });
  const played = await bridge(page, 'play', token, [{ feed: 0, instanceId: TWITCH_INSTANCE, service: 'twitch' }]) as any;
  expect(played).toEqual({ ok: true, run: expect.any(Number) });
  expect(await bridge(page, 'event', played.run, { kind: 'feedReady', feed: 0 })).toEqual({ ok: true });
  return played.run;
}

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
        .toEqual(['add', 'advance', 'bind', 'cancel', 'check', 'current', 'event', 'evidence', 'kinds', 'list', 'listen', 'play', 'ready', 'remove', 'settings', 'startup', 'stop',
          'subscribe', 'unbind']);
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
          expect(await bridge(page, 'remove', '../route-inventory.bin')).toBe('refused');
          expect(await bridge(page, 'ready', 'elsewhere')).toBe('refused');
          expect(await bridge(page, 'settings', [{ id: (added as any).value[0].id, service: 'abema', routes: ['direct'] }])).toBe('refused');
        } else {
          const listed = await bridge(page, 'list') as any;
          expect(listed).toEqual({ ok: true, value: [{ id: expect.any(String), name: 'Fixture', kind: 'http-connect', endpoint: '127.0.0.1:9', publicKey: null }] });
          expect(JSON.stringify(listed)).not.toContain(SECRET);
          const files = await readdir(userData);
          expect(files).toContain('route-inventory.bin');
          expect((await readFile(join(userData, 'route-inventory.bin'))).toString('latin1')).not.toContain(SECRET);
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
          const stored = (await readFile(join(userData, 'model-pair-offsets.bin'))).toString('latin1');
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
          const stored = (await readFile(join(userData, 'model-replay-positions.bin'))).toString('latin1');
          expect(stored).not.toContain(first); expect(stored).not.toContain('8045000');
        }
      } finally { await app.close(); }
    }
  });

  test('Twitch grants are kept encrypted in main as the model\'s documents, and former IndexedDB records move there once', async () => {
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
    const onDisk = async (id: string) => (await readFile(join(userData, 'model-twitch-grants', `${id}.bin`))).toString('latin1');
    const stored = { ok: true, value: { revision: expect.stringMatching(/^[0-9a-f-]{36}$/), document: expect.any(String) } };
    for (const step of ['save', 'migrate'] as const) {
      const app = await launch(userData);
      try {
        const page = await ready(app);
        if (step === 'save') {
          expect(await page.evaluate(() => Object.keys((window as any).tachiaiDesktop.twitchAccount).sort()))
            .toEqual(['clear', 'migrate', 'read', 'replace', 'subscribe']);
          // The app's accounts use main's store: the browser database is never opened.
          expect(await databases(page)).not.toContain(LEGACY);
          // Main migrates a former record with the shared model (#991).
          expect(await twitch(page, 'migrate', saved, { ...legacyRecord, instanceId: saved, grant: grant('PRIVATE_SAVED_ACCESS') })).toEqual({ ok: true, value: 'saved' });
          const read = await twitch(page, 'read', saved) as any;
          expect(read).toEqual(stored); expect(read.value.document).toContain('PRIVATE_SAVED_ACCESS');
          expect(await twitch(page, 'replace', saved, null, read.value.document)).toEqual({ ok: true, value: null });
          expect(await twitch(page, 'replace', '../route-profiles', null, read.value.document)).toBe('refused');
          expect(await twitch(page, 'replace', saved, read.value.revision, grant('PRIVATE_OTHER_ACCESS'))).toBe('refused');
          // Main refuses a document the model does not accept for this instance.
          expect(await twitch(page, 'replace', saved, read.value.revision, 'not a document')).toEqual({ ok: false, category: 'STORAGE' });
          const created = await twitch(page, 'replace', saved, read.value.revision, read.value.document) as any;
          expect(created).toEqual(stored); expect(created.value.revision).not.toBe(read.value.revision);
          expect(await twitch(page, 'read', saved)).toEqual(created);
          const bytes = await onDisk(saved);
          expect(bytes).not.toContain('PRIVATE_SAVED_ACCESS'); expect(bytes).not.toContain('owned_account');
          expect(await databases(page)).not.toContain(LEGACY);
          await seed(page, [[moved, legacyRecord], [broken, { schema: 1, instanceId: broken, revision, grant: { malformed: true } }]]);
        } else {
          // Moved at startup; a record the model refuses is deleted (#1858),
          // so the database is deleted too and that account reads as not connected.
          await expect.poll(async () => ((await twitch(page, 'read', moved)) as any).value?.document ?? '').toContain('PRIVATE_LEGACY_ACCESS');
          expect(await onDisk(moved)).not.toContain('PRIVATE_LEGACY_ACCESS');
          expect(await twitch(page, 'read', broken)).toEqual({ ok: true, value: null });
          await expect.poll(() => databases(page)).not.toContain(LEGACY);
          const cleared = await twitch(page, 'clear', saved) as any;
          expect(cleared).toEqual({ ok: true, value: { previous: stored.value, unknown: false } });
          expect(cleared.value.previous.document).toContain('PRIVATE_SAVED_ACCESS');
          expect((await twitch(page, 'read', saved) as any).value.document).not.toContain('PRIVATE_SAVED_ACCESS');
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
      expect(existsSync(join(userData, 'model-twitch-grants', `${waiting}.bin`))).toBe(false);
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
      expect(existsSync(join(userData, 'route-inventory.bin'))).toBe(false);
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
      // Android's label, naming the kinds this build runs. The form may render
      // again (the route kinds arriving, for one) between the field being found
      // and filled, which leaves the text in the replaced field and the new
      // Preview disabled, so fill until Preview accepts it.
      const preview = page.getByRole('button', { name: 'Preview import' });
      await expect(async () => {
        await page.getByLabel(/http:\/\/ proxy URL/).fill('http://127.0.0.1:9');
        await expect(preview).toBeEnabled({ timeout: 1000 });
      }).toPass();
      await preview.click();
      // Likewise while the name is typed, so fill until Save accepts it.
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
      // The page reports its setup's System network routes itself.
      await expect.poll(() => bridge(page, 'ready', 'abema'), FIRST_READ).toEqual({ ok: true });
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
      // The Translate checkbox (#1936), with the core's label, only where the
      // text engine is built: off the first time, then remembered.
      const translate = bar.getByRole('checkbox', { name: 'Translate', exact: true });
      const targets: Record<string, string> = { 'linux-x64': 'linux-x86_64', 'darwin-arm64': 'darwin-arm64', 'win32-x64': 'windows-x86_64' };
      const target = targets[`${process.platform}-${process.arch}`];
      const engine = target && join(desktop, 'build', 'text-engine', target, process.platform === 'win32' ? 'tachiai-text-engine.exe' : 'tachiai-text-engine');
      if (engine && existsSync(engine)) {
        await expect(translate).toBeVisible();
        await expect(translate).not.toBeChecked();
        await translate.check();
        await expect.poll(async () => JSON.parse(await readFile(join(userData, 'model-sign-in-settings.json'), 'utf8').catch(() => '{}')).translate)
          .toBe(true);
        await translate.uncheck();
        await expect.poll(async () => JSON.parse(await readFile(join(userData, 'model-sign-in-settings.json'), 'utf8')).translate ?? false)
          .toBe(false);
      } else {
        await expect(translate).toHaveCount(0);
      }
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
      const statuses = Object.entries(approvalText(loadCore())).filter(([key]) => key !== 'title' && key !== 'return').map(([, text]) => text)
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
      await expect.poll(() => bridge(page, 'ready', 'abema'), FIRST_READ).toEqual({ ok: true });
      const instance = '0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60', now = Date.now();
      // A synthetic unsigned token that expired an hour ago, saved as the former
      // store saved one; it moves into the model's record once read (#991).
      const segment = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const bearer = `${segment({ alg: 'none' })}.${segment({ sub: 'user_1-A', exp: Math.floor(now / 1000) - 3600 })}.c2lnbmF0dXJl`;
      const record = JSON.stringify({ schema: 1, instanceId: instance, userId: 'user_1-A', bearer, expiresAtMs: (Math.floor(now / 1000) - 3600) * 1000,
        acceptedAtMs: now - 7_200_000, generation: 1 });
      const directory = join(userData, 'abema-accounts'), former = join(directory, `${instance}.bin`);
      const file = join(userData, 'model-abema-grants', `${instance}.bin`);
      await app.evaluate(async ({ safeStorage }, { directory, former, record }) => {
        const fs = (process as any).getBuiltinModule('node:fs');
        fs.mkdirSync(directory, { recursive: true });
        fs.writeFileSync(former, await safeStorage.encryptStringAsync(record));
      }, { directory, former, record });
      const account = (method: string) => page.evaluate(({ method, instance }) => (window as any).tachiaiDesktop.abemaAccount[method](instance), { method, instance });
      await expect.poll(async () => ((await account('status')) as any).expired).toBe(true);
      expect(existsSync(former)).toBe(false);
      const saved = await readFile(file);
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
    const proxy = upstream({ status: 200 }), direct = trap();
    const [proxyPort, directPort] = [await listen(proxy.server), await listen(direct.server)];
    const app = await launch(userData, { fixture: true });
    try {
      const page = await ready(app);
      await expect(page.locator('#app-source-list .source-group-heading').first()).toBeAttached(FIRST_READ);
      const added = await bridge(page, 'add', 'Fixture', `http://fixture_user:${SECRET}@127.0.0.1:${proxyPort}`) as any;
      const id = added.value[0].id;
      await setup(page, null, [id]);
      // Main has this setup only once the page has read and reported it; until
      // then the previous setup (ABEMA and Twitch on the System network)
      // answers, so wait for ABEMA to be on its route rather than for a ready
      // answer the previous setup also gives.
      await expect.poll(() => bridge(page, 'current').then(({ abema, twitch }: any) => ({ abema, twitch })))
        .toEqual({ abema: { route: id, name: { kind: 'imported', title: 'Fixture' } }, twitch: null });
      expect(await bridge(page, 'ready', 'abema')).toEqual({ ok: true });
      // A provider without configured routes has none.
      expect(await bridge(page, 'ready', 'twitch')).toEqual({ ok: false });
      // The walk asked the route for a tunnel to ABEMA.
      expect(proxy.seen.map(entry => entry.target)).toEqual(['CONNECT owned-abema.localhost:443 HTTP/1.1']);
      expect(proxy.seen[0].authorization).toBe(`Basic ${Buffer.from(`fixture_user:${SECRET}`).toString('base64')}`);

      proxy.answer.status = 502;
      const since = Date.now();
      expect(await routedFetch(app, 'https://owned-abema.localhost/route-check')).toBe('failed');
      expect(proxy.seen.map(entry => entry.target)).toEqual(['CONNECT owned-abema.localhost:443 HTTP/1.1', 'CONNECT owned-abema.localhost:443 HTTP/1.1']);
      // The page's failed read gets that request's network error as its
      // route's transport evidence (the route refused the tunnel: connect),
      // never its URL; another provider has none.
      expect(await bridge(page, 'evidence', 'abema', since)).toEqual({ ok: true, evidence: { failure: 'connect', phase: 'connect', localCancellation: false } });
      expect(await bridge(page, 'evidence', 'twitch', since)).toEqual({ ok: true, evidence: null });
      expect(direct.state.connections).toBe(0);
      // An unrouted host goes direct through the dispatcher, never through the route.
      expect(await routedFetch(app, `https://127.0.0.1:${directPort}/route-check`)).toBe('failed');
      const reached = direct.state.connections;
      expect(reached).toBeGreaterThan(0);
      expect(proxy.seen).toHaveLength(2);

      // A sidecar that dies, or stops on its own, refuses its provider until
      // the provider walks its routes again; nothing goes direct meanwhile.
      for (const signal of ['SIGKILL', 'SIGTERM'] as const) {
        const [pid] = childPids(app, 'route-sidecar');
        expect(pid).toBeGreaterThan(0);
        process.kill(pid, signal);
        await expect.poll(() => childPids(app, 'route-sidecar')).toEqual([]);
        const seen = proxy.seen.length;
        expect(await routedFetch(app, 'https://owned-abema.localhost/route-check')).toBe('failed');
        expect({ direct: direct.state.connections, proxy: proxy.seen.length }).toEqual({ direct: reached, proxy: seen });
        proxy.answer.status = 200;
        expect(await bridge(page, 'ready', 'abema')).toEqual({ ok: true });
        proxy.answer.status = 502;
        expect(await routedFetch(app, 'https://owned-abema.localhost/route-check')).toBe('failed');
        expect(proxy.seen.length).toBe(seen + 2);
      }

      // A removed route refuses its provider, and its sidecar is gone.
      expect(await bridge(page, 'remove', id)).toEqual({ ok: true, value: [] });
      await expect.poll(() => childPids(app, 'route-sidecar')).toEqual([]);
      const seen = proxy.seen.length;
      expect(await routedFetch(app, 'https://owned-abema.localhost/route-check')).toBe('failed');
      expect({ direct: direct.state.connections, proxy: proxy.seen.length }).toEqual({ direct: reached, proxy: seen });
      expect(await bridge(page, 'ready', 'abema')).toEqual({ ok: false });

      // Quitting stops the route processes.
      proxy.answer.status = 200;
      const readded = await bridge(page, 'add', 'Fixture', `http://127.0.0.1:${proxyPort}`) as any;
      await setup(page, null, [readded.value[0].id]);
      await expect.poll(() => bridge(page, 'ready', 'abema')).toEqual({ ok: true });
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
    const proxy = upstream({ status: 200 });
    const proxyPort = await listen(proxy.server);
    const app = await launch(userData, { fixture: true });
    try {
      const page = await ready(app);
      await expect(page.locator('#app-source-list .source-group-heading').first()).toBeAttached(FIRST_READ);
      const added = await bridge(page, 'add', 'Fixture', `http://127.0.0.1:${proxyPort}`) as any;
      const id = added.value[0].id;
      await setup(page, [id]);
      // As above: wait for main to have this setup, with Twitch on its route.
      await expect.poll(async () => (await bridge(page, 'current') as any).twitch).toEqual({ route: id, name: { kind: 'imported', title: 'Fixture' } });
      expect(await bridge(page, 'ready', 'twitch')).toEqual({ ok: true });
      expect(await bridge(page, 'ready', 'abema')).toEqual({ ok: true });
      proxy.answer.status = 502;
      const twitch = 'https://owned-twitch.localhost/route-check', seen = proxy.seen.length;
      expect(await routedFetch(app, twitch)).toBe('failed');
      expect(proxy.seen.slice(seen).map(entry => entry.target)).toEqual(['CONNECT owned-twitch.localhost:443 HTTP/1.1']);
      // ABEMA stays on the System network: its host never reaches Twitch's route.
      expect(await routedFetch(app, 'https://owned-abema.localhost/route-check')).toBe('failed');
      expect(proxy.seen).toHaveLength(seen + 1);
      // A dead route refuses Twitch rather than send it over the System network.
      const [pid] = childPids(app, 'route-sidecar');
      process.kill(pid, 'SIGKILL');
      await expect.poll(() => childPids(app, 'route-sidecar')).toEqual([]);
      expect(await routedFetch(app, twitch)).toBe('failed');
      expect(proxy.seen).toHaveLength(seen + 1);
      // Needing Twitch again walks its routes again and carries it through its route.
      proxy.answer.status = 200;
      expect(await bridge(page, 'ready', 'twitch')).toEqual({ ok: true });
      proxy.answer.status = 502;
      expect(await routedFetch(app, twitch)).toBe('failed');
      expect(proxy.seen).toHaveLength(seen + 3);
    } finally {
      await app.close().catch(() => {});
      proxy.close();
    }
  });

  // Watch's startup walk (R2, UX-014 "Walk like Android"): the picker shows
  // each status line; a route whose tunnel is refused is passed over for the
  // next; when no route works the viewer opens and the feed names the route
  // that could not be prepared (#955), with no System network fallback.
  test('Watch walks to the next route when the first fails, and a failed walk opens the viewer naming the route', async () => {
    test.skip(!existsSync(sidecar) || !existsSync(dispatcher), 'Build the route processes first (npm run build:sidecar)');
    const dead = upstream(), live = upstream({ status: 200 });
    await listen(dead.server); await listen(live.server);
    const app = await launch(userData, { fixture: true });
    try {
      const page = await ready(app);
      const first = (await bridge(page, 'add', 'Tokyo 1', `http://127.0.0.1:${(dead.server.address() as any).port}`) as any).value[0].id;
      const second = (await bridge(page, 'add', 'Tokyo 2', `http://127.0.0.1:${(live.server.address() as any).port}`) as any).value.at(-1).id;
      await setup(page, [first, second]);
      await expect(page.locator('#app-source-list input')).not.toHaveCount(0);
      await expect(page.locator('#watch')).toBeEnabled();
      await page.evaluate(() => {
        const shown = (window as any).statusLines = [] as string[], status = document.getElementById('app-picker-status')!;
        // Each text the status line is given, even one replaced in the same task.
        new MutationObserver(records => { for (const record of records) for (const node of record.addedNodes) {
          const text = node.textContent ?? ''; if (text && shown.at(-1) !== text) shown.push(text);
        } }).observe(status, { childList: true, subtree: true });
      });
      await page.locator('#watch').click();
      // Tokyo 2 carries Twitch: the feed gets as far as its sign-in.
      await expect(page.locator('#message-A span')).toHaveText(/Twitch login/);
      expect(await page.evaluate(() => (window as any).statusLines)).toEqual(['Checking provider connections…', 'Trying 1 of 2 · Tokyo 1',
        'Trying 2 of 2 · Tokyo 2', 'Using Tokyo 2']);
      // Tokyo 1 was asked for a tunnel to Twitch, by main's own walk for the
      // setup and again by Watch's, and refused it each time.
      expect(dead.seen.length).toBeGreaterThan(0);
      expect(new Set(dead.seen.map(entry => entry.target))).toEqual(new Set(['CONNECT owned-twitch.localhost:443 HTTP/1.1']));
      expect(live.seen.at(-1)!.target).toBe('CONNECT owned-twitch.localhost:443 HTTP/1.1');
      expect(await bridge(page, 'current')).toMatchObject({ twitch: { route: second, name: { kind: 'imported', title: 'Tokyo 2' } } });
      if (!await page.locator('#stop').isVisible()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
      await page.locator('#stop').click(); await page.locator('#confirm-stop').click();
      await expect(page.locator('#picker')).toBeVisible();

      // Neither route works now: the viewer opens with the route that failed
      // last, no Retry, and Twitch is refused rather than sent direct.
      live.answer.status = 502;
      await page.evaluate(() => { (window as any).statusLines.length = 0; });
      await expect(page.locator('#watch')).toBeEnabled();
      await page.locator('#watch').click();
      await expect(page.locator('#message-A span')).toHaveText('The route Tokyo 2 could not be prepared. Tachiai doesn\'t fall back to the System network.');
      await expect(page.locator('#retry-A')).toBeHidden();
      expect(await page.evaluate(() => (window as any).statusLines)).toEqual(['Checking provider connections…', 'Trying 1 of 2 · Tokyo 1',
        'Trying 2 of 2 · Tokyo 2', 'All configured routes failed']);
      // The diagnostics file (#1206) follows the walks by ordinal and the
      // feed's failure by its closed values: never a route's name, address or port.
      const lines = await readFile(join(userData, 'logs', 'diagnostics.log'), 'utf8');
      expect(lines).toMatch(/ TachiaiRouteEngine provider=TWITCH phase=TRYING route=2 count=2$/m);
      expect(lines).toMatch(/ TachiaiRouteEngine provider=TWITCH phase=SELECTED route=2 count=2$/m);
      expect(lines).toMatch(/ TachiaiRouteEngine provider=TWITCH phase=FAILED route=2 count=2 failure=TRANSPORT exhausted=true$/m);
      expect(lines).toMatch(/ TachiaiRouteEngine provider=TWITCH event=ATTEMPT attempt=\d+ outcome=REJECTED reason=TRANSPORT failure=\w+ phase=\w+$/m);
      expect(lines).toMatch(/ TachiaiRouteEngine process=SIDECAR kind=HTTP_CONNECT event=STARTED$/m);
      expect(lines).toMatch(/ TachiaiPrototypeTwitch kind=LIVE helper=FAILED stage=ACCOUNT phase=SOURCE http=0 failure=LOGIN_EXPIRED reason=INVALIDATED$/m);
      for (const secret of ['Tokyo', '127.0.0.1', 'localhost', first, second, `${(dead.server.address() as any).port}`, `${(live.server.address() as any).port}`])
        expect(lines).not.toContain(secret);
    } finally {
      await app.close().catch(() => {});
      dead.close(); live.close();
    }
  });

  // Automatic route recovery (#271) through main's engine: the feed's retry
  // burst on its dead route, then the switch to the next route with the
  // engine's pane and notice, and nothing ever sent direct. The page drives
  // the run through its bridge as the viewer does. Chromium reports the
  // route's refusals as failed tunnels, which main takes as the route's
  // connect failure (D6).
  test('a route dying during playback moves Twitch to the next route after the retry burst, never direct', async () => {
    test.skip(!existsSync(sidecar) || !existsSync(dispatcher), 'Build the route processes first (npm run build:sidecar)');
    test.setTimeout(90_000);
    const one = upstream({ status: 200 }), two = upstream({ status: 200 }), direct = trap();
    await listen(one.server); await listen(two.server); const directPort = await listen(direct.server);
    const app = await launch(userData, { fixture: true });
    try {
      const page = await ready(app);
      const first = (await bridge(page, 'add', 'Tokyo 1', `http://127.0.0.1:${(one.server.address() as any).port}`) as any).value[0].id;
      const second = (await bridge(page, 'add', 'Tokyo 2', `http://127.0.0.1:${(two.server.address() as any).port}`) as any).value.at(-1).id;
      await setup(page, [first, second]);
      // As above: wait for main to have this setup, with Twitch on Tokyo 1.
      // Twitch is ready at once under the default setup the page may still
      // be reporting, and a startup then finds its instance gone (revoked).
      await expect.poll(async () => (await bridge(page, 'current') as any).twitch).toEqual({ route: first, name: { kind: 'imported', title: 'Tokyo 1' } });
      expect(await bridge(page, 'ready', 'twitch')).toEqual({ ok: true });
      await record(page);
      const run = await play(page);
      await expect.poll(async () => (await views(page)).at(-1)).toEqual({ feed: 0, status: { kind: 'route', route: { kind: 'imported', title: 'Tokyo 1' } }, pane: null,
        moving: false, recovery: { attempt: null, pending: false, exhausted: false } });
      // D6: the route's own refusal of a tunnel reaches Chromium as a failed tunnel.
      one.answer.status = 502;
      // Twitch's host, and the same host at the trap's port, which a direct
      // connection would reach (routes carry port 443 only).
      const twitch = 'https://owned-twitch.localhost/route-check', leak = `https://owned-twitch.localhost:${directPort}/route-check`;
      const failure = await app.evaluate(async ({ BrowserWindow, session }, url) => {
        const window = new BrowserWindow({ show: false, webPreferences: { session: session.fromPartition('persist:tachiai'), sandbox: true, contextIsolation: true } });
        try { await window.loadURL(url); return 'reached'; } catch (error) { return String((error as Error).message); } finally { window.destroy(); }
      }, twitch);
      expect(failure).toContain('ERR_TUNNEL_CONNECTION_FAILED');

      // The route's process dies: its provider is refused, the feed's burst
      // retries it three times, then the switch moves it to Tokyo 2.
      process.kill(childPids(app, 'route-sidecar')[0], 'SIGKILL');
      await expect.poll(() => childPids(app, 'route-sidecar')).toEqual([]);
      const fail = async (played: boolean) => {
        expect(await routedFetch(app, twitch)).toBe('failed');
        expect(await routedFetch(app, leak)).toBe('failed');
        // The first failure follows the feed's observed playback.
        if (played) expect(await bridge(page, 'event', run, { kind: 'feedObserved', feed: 0, blocked: false,
          sample: { activity: 'ready', playing: true, playWhenReady: true, error: false, clockMs: 0, liveClock: true } })).toEqual({ ok: true });
        expect(await bridge(page, 'event', run, { kind: 'feedFailed', feed: 0, failure: feedFailure, waiting: false, retryable: true, live: true })).toEqual({ ok: true });
      };
      await fail(true);
      for (let attempt = 1; attempt <= 3; attempt++) {
        await expect.poll(async () => (await effects(page)).filter(effect => effect.kind === 'retryFeeds' && effect.retry === 'automatic').length, { timeout: 15_000 }).toBe(attempt);
        await fail(false);
      }
      await expect.poll(async () => (await effects(page)).some(effect => effect.kind === 'retireFeeds'), { timeout: 10_000 }).toBe(true);
      expect((await views(page)).at(-1).pane).toEqual({ kind: 'trying', from: { kind: 'imported', title: 'Tokyo 1' }, trying: null });
      const retire = (await effects(page)).find(effect => effect.kind === 'retireFeeds');
      expect(await bridge(page, 'event', run, { kind: 'feedsRetired', switch: retire.switch, confirmed: true })).toEqual({ ok: true });
      await expect.poll(async () => (await effects(page)).some(effect => effect.kind === 'retryFeeds' && effect.retry === 'routeSwitched')).toBe(true);
      expect((await views(page)).at(-1)).toMatchObject({ feed: 0, status: { kind: 'trying', route: { kind: 'imported', title: 'Tokyo 2' } },
        pane: { kind: 'trying', from: { kind: 'imported', title: 'Tokyo 1' }, trying: { kind: 'imported', title: 'Tokyo 2' } } });
      expect(await bridge(page, 'ready', 'twitch')).toEqual({ ok: true });
      expect(await bridge(page, 'event', run, { kind: 'feedReady', feed: 0 })).toEqual({ ok: true });
      await expect.poll(async () => (await effects(page)).at(-1)).toEqual({ kind: 'notice', notice: { kind: 'nowUsing', route: { kind: 'imported', title: 'Tokyo 2' } } });
      // Twitch now goes through Tokyo 2.
      const seen = two.seen.length;
      two.answer.status = 502;
      expect(await routedFetch(app, twitch)).toBe('failed');
      expect(two.seen.slice(seen).map(entry => entry.target)).toEqual(['CONNECT owned-twitch.localhost:443 HTTP/1.1']);
      expect(await routedFetch(app, leak)).toBe('failed');
      // Nothing was ever sent direct, which only a configured System network does.
      expect(direct.state.connections).toBe(0);
      expect(await bridge(page, 'stop', run)).toEqual({ ok: true });
      await setup(page, ['system']);
      await expect.poll(() => bridge(page, 'current').then((value: any) => value.twitch?.route)).toBe('system');
      expect(await routedFetch(app, leak)).toBe('failed');
      expect(direct.state.connections).toBeGreaterThan(0);
    } finally {
      await app.close().catch(() => {});
      one.close(); two.close(); direct.server.close();
    }
  });

  // Settings changes during playback (R12, user decisions 2026-12-03): the
  // playing route's deletion, or its removal from the provider's routes,
  // moves the feed with the approved notice; removing the provider stops it.
  // (Desktop saves no route edits: an edit is a new route.)
  test('removing the playing route moves the feed to the next route, and removing its provider stops it', async () => {
    test.skip(!existsSync(sidecar) || !existsSync(dispatcher), 'Build the route processes first (npm run build:sidecar)');
    const one = upstream({ status: 200 }), two = upstream({ status: 200 });
    await listen(one.server); await listen(two.server);
    const app = await launch(userData, { fixture: true });
    try {
      const page = await ready(app);
      const first = (await bridge(page, 'add', 'Tokyo 1', `http://127.0.0.1:${(one.server.address() as any).port}`) as any).value[0].id;
      const second = (await bridge(page, 'add', 'Tokyo 2', `http://127.0.0.1:${(two.server.address() as any).port}`) as any).value.at(-1).id;
      await setup(page, [first, second]);
      // As above: wait for main to have this setup, with Twitch on Tokyo 1.
      // Twitch is ready at once under the default setup the page may still
      // be reporting, and a startup then finds its instance gone (revoked).
      await expect.poll(async () => (await bridge(page, 'current') as any).twitch).toEqual({ route: first, name: { kind: 'imported', title: 'Tokyo 1' } });
      expect(await bridge(page, 'ready', 'twitch')).toEqual({ ok: true });
      await record(page);
      let run = await play(page);
      // Another route's change leaves the playing route alone.
      await setup(page, [first, second, 'system']);
      await expect.poll(() => page.evaluate(() => (window as any).tachiaiDesktop.routes.current().then((value: any) => value.twitch.route))).toBe(first);
      expect(await effects(page)).toEqual([]);

      // Deleting the playing route's profile: the walk tries the next route.
      expect(await bridge(page, 'remove', first)).toMatchObject({ ok: true });
      await expect.poll(async () => (await effects(page)).some(effect => effect.kind === 'retireFeeds')).toBe(true);
      const retire = (await effects(page)).find(effect => effect.kind === 'retireFeeds');
      expect(await bridge(page, 'event', run, { kind: 'feedsRetired', switch: retire.switch, confirmed: true })).toEqual({ ok: true });
      await expect.poll(async () => (await effects(page)).some(effect => effect.kind === 'retryFeeds')).toBe(true);
      expect((await views(page)).at(-1).pane).toEqual({ kind: 'routeRemoved', route: { kind: 'imported', title: 'Tokyo 1' }, trying: { kind: 'imported', title: 'Tokyo 2' } });
      expect(await bridge(page, 'ready', 'twitch')).toEqual({ ok: true });
      expect(await bridge(page, 'current')).toMatchObject({ twitch: { route: second } });
      await expect.poll(() => childPids(app, 'route-sidecar').length).toBe(1);
      expect(await bridge(page, 'stop', run)).toEqual({ ok: true });

      // Taking the playing route off the provider's list, with no other: no
      // configured route is working, and the System network is not tried.
      await page.evaluate(() => { (window as any).routeMessages.run.length = 0; });
      run = await play(page);
      await setup(page, []);
      await expect.poll(async () => (await effects(page)).some(effect => effect.kind === 'retireFeeds')).toBe(true);
      const again = (await effects(page)).find(effect => effect.kind === 'retireFeeds');
      expect(await bridge(page, 'event', run, { kind: 'feedsRetired', switch: again.switch, confirmed: true })).toEqual({ ok: true });
      await expect.poll(async () => (await effects(page)).some(effect => effect.kind === 'failFeeds' && effect.failure.reason === 'routesExhausted')).toBe(true);
      expect(await bridge(page, 'ready', 'twitch')).toEqual({ ok: false });
      expect(await bridge(page, 'stop', run)).toEqual({ ok: true });

      // Removing the provider stops its feed with no recovery action.
      await setup(page, [second]);
      await expect.poll(() => bridge(page, 'ready', 'twitch')).toEqual({ ok: true });
      await page.evaluate(() => { (window as any).routeMessages.run.length = 0; });
      run = await play(page);
      await setup(page, null);
      await expect.poll(async () => (await effects(page)).at(-1)).toEqual({ kind: 'failFeeds', feeds: [0], failure: { ...feedFailure, reason: 'providerRemoved' } });
    } finally {
      await app.close().catch(() => {});
      one.close(); two.close();
    }
  });
});
