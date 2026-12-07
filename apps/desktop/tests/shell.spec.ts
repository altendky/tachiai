import { createServer, type IncomingHttpHeaders } from 'node:http';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';

const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
const webRoot = process.env.TACHIAI_DESKTOP_WEB_ROOT ?? join(desktop, '..', 'web', 'build', 'dist');
const entry = 'tachiai://app/harness/app.html';

// Electron's Chromium sandbox needs unprivileged user namespaces on Linux.
// CI hosts that disallow them document that separately; never pass --no-sandbox.
// The fixed-key password store keeps the app away from the user's keyring.
// Linux runs on a virtual display (with-xvfb.sh), where the GPU process can
// fail to start and sometimes is not started again. The window then never
// paints, so it is never shown and gets no animation frames, and a click
// waits forever for the element to be stable. Software compositing needs no
// GPU process start.
const gpu = process.platform === 'linux' ? ['--disable-gpu'] : [];
async function launch(main: string, env: Record<string, string>): Promise<ElectronApplication> {
  return electron.launch({ args: ['--password-store=basic', '--use-mock-keychain', ...gpu, main], cwd: desktop, env: { ...process.env, ...env } as Record<string, string> });
}

// Takes the app to the background and back as its user would (#1249): on
// macOS by hiding the app, as Command-H does, since a window's own
// visibility there also follows it being covered and main ignores it
// (window-lifecycle.ts); elsewhere by hiding the window.
const toBackground = (app: ElectronApplication) => app.evaluate(({ app, BrowserWindow }) => {
  if (process.platform === 'darwin') app.hide(); else BrowserWindow.getAllWindows()[0].hide();
});
const toForeground = (app: ElectronApplication) => app.evaluate(({ app, BrowserWindow }) => {
  if (process.platform === 'darwin') app.show(); else BrowserWindow.getAllWindows()[0].show();
});

test.describe('product shell', () => {
  let userData: string;
  test.beforeAll(() => { test.skip(!existsSync(join(webRoot, 'app.html')), `Build apps/web first; ${webRoot} has no app.html`); });
  test.beforeEach(async () => { userData = await mkdtemp(join(tmpdir(), 'tachiai-desktop-')); });
  test.afterEach(async () => { await rm(userData, { recursive: true, force: true }); });

  test('loads the web app from the app scheme with no Node access', async () => {
    const app = await launch('.', { TACHIAI_DESKTOP_WEB_ROOT: webRoot, TACHIAI_DESKTOP_USER_DATA: userData });
    try {
      const page = await app.firstWindow();
      await expect(page).toHaveURL(entry);
      await expect(page).toHaveTitle('Tachiai');
      await expect(page.locator('#picker')).toBeVisible();
      expect(await page.evaluate(() => ({
        secure: isSecureContext, origin: location.origin,
        node: typeof (globalThis as any).require, process: typeof (globalThis as any).process,
      }))).toEqual({ secure: true, origin: 'tachiai://app', node: 'undefined', process: 'undefined' });
      const prefs = await app.evaluate(({ BrowserWindow }) => {
        const contents = BrowserWindow.getAllWindows()[0].webContents;
        return { sandboxed: contents.getLastWebPreferences()?.sandbox, isolated: contents.getLastWebPreferences()?.contextIsolation,
          throttled: contents.getBackgroundThrottling() };
      });
      // A covered window keeps its page visible and playing (#1249).
      expect(prefs).toEqual({ sandboxed: true, isolated: true, throttled: false });
    } finally { await app.close(); }
  });

  // Android's background (#1249): a hidden window pauses the ABEMA accounts,
  // which main reports as Paused until the window is shown again.
  test('hiding the window takes the app to the background and showing it returns it', async () => {
    const app = await launch('.', { TACHIAI_DESKTOP_WEB_ROOT: webRoot, TACHIAI_DESKTOP_USER_DATA: userData });
    try {
      const page = await app.firstWindow();
      await expect(page.locator('#picker')).toBeVisible();
      const status = () => page.evaluate(async () => ((await (globalThis as any).tachiaiDesktop.abemaAccount
        .status('00000000-0000-4000-8000-000000000001')) as { status: string }).status);
      await expect.poll(status).toBe('MISSING');
      // The window is shown once its page has painted; hide it only after that.
      await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible())).toBe(true);
      await toBackground(app);
      await expect.poll(() => page.evaluate(() => (globalThis as any).tachiaiDesktop.window.shown())).toBe(false);
      await expect.poll(status).toBe('PAUSED');
      await toForeground(app);
      await expect.poll(status).toBe('MISSING');
    } finally { await app.close(); }
  });

  // Android's onPause (#1249): hiding the window with the viewer open stops it
  // as Stop does, ends its display sleep blocker, and the picker says why.
  // Showing the window again starts nothing. The open viewer's Twitch feed
  // fails before reaching the network (no route process and no account).
  test('hiding the window stops the open viewer and its display sleep blocker, as Android\'s background does', async () => {
    const app = await launch('.', { TACHIAI_DESKTOP_WEB_ROOT: webRoot, TACHIAI_DESKTOP_USER_DATA: userData });
    try {
      const page = await app.firstWindow();
      await expect(page.locator('#picker')).toBeVisible();
      await page.evaluate(async () => {
        const stream = { id: '4b8ebc48-a448-39fd-be0f-02aaee86a7da', title: 'Virtual Japan · Live', resource: { kind: 'broadcaster', identity: '123', intent: 'CHANNEL' }, availability: 'UNKNOWN' };
        const twitch = 'c0000000-0000-4000-8000-000000000001';
        const config = { schema: 1, providers: [{ id: twitch, service: 'twitch', defaultName: 'Twitch', customName: null, routes: ['system'], streams: [stream] }],
          assignments: { A: { itemId: stream.id, instanceId: twitch }, B: null } };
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
        new BroadcastChannel('tachiai-app-public-v1').postMessage('committed');
      });
      const held = () => app.evaluate(({ powerSaveBlocker }) => Array.from({ length: 64 }, (_, id) => id).filter(id => powerSaveBlocker.isStarted(id)).length);
      const status = page.locator('#app-picker-status');
      await expect(page.locator('#app-source-list input')).not.toHaveCount(0);
      await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible())).toBe(true);
      await expect(page.locator('#watch')).toBeEnabled(); await page.locator('#watch').click();
      await expect(page.locator('#viewer')).toBeVisible(); await expect(page.locator('#message-A')).toBeVisible();
      await expect.poll(held).toBe(1);
      await toBackground(app);
      await expect(page.locator('#viewer')).toBeHidden();
      await expect(status).toHaveText('Playback stopped while the app was in the background.');
      await expect.poll(held).toBe(0);
      await toForeground(app);
      await expect.poll(() => page.evaluate(() => (globalThis as any).tachiaiDesktop.window.shown())).toBe(true);
      await expect(page.locator('#picker')).toBeVisible(); await expect(page.locator('#watch')).toBeEnabled();
      await expect(status).toHaveText('Playback stopped while the app was in the background.');
      await expect(page.locator('#viewer')).toBeHidden(); expect(await held()).toBe(0);
    } finally { await app.close(); }
  });

  test('the Open-source licenses screen adds the desktop package\'s own notices', async () => {
    const notices = join(userData, 'native-licenses');
    await mkdir(join(notices, 'openconnect'), { recursive: true });
    await writeFile(join(notices, 'THIRD-PARTY-NOTICES.md'), '# Desktop native notices\n');
    await writeFile(join(notices, 'openconnect', 'COPYING.LGPL'), 'LGPL text\n');
    const app = await launch('.', { TACHIAI_DESKTOP_WEB_ROOT: webRoot, TACHIAI_DESKTOP_USER_DATA: userData, TACHIAI_DESKTOP_LICENSES: notices });
    try {
      const page = await app.firstWindow();
      await expect(page.locator('#picker')).toBeVisible();
      await page.getByRole('button', { name: 'More options', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Open-source licenses', exact: true }).click();
      await expect(page.getByRole('heading', { level: 3, name: 'native-licenses', exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { level: 3, name: 'tachiai-core-licenses', exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'THIRD-PARTY-NOTICES.md', exact: true }).click();
      await expect(page.locator('.license-text')).toHaveText('# Desktop native notices\n');
      expect(await page.evaluate(async () => (await fetch('/harness/licenses/desktop/index.json')).ok)).toBe(true);
    } finally { await app.close(); }
  });

  test('refuses navigation away from the app and files outside the web root', async () => {
    const app = await launch('.', { TACHIAI_DESKTOP_WEB_ROOT: webRoot, TACHIAI_DESKTOP_USER_DATA: userData });
    try {
      const page = await app.firstWindow();
      await expect(page.locator('#picker')).toBeVisible();
      await page.evaluate(() => { location.href = 'https://example.com/'; });
      await page.waitForTimeout(500);
      expect(page.url()).toBe(entry);
      expect(await page.evaluate(async () => (await fetch('/harness/%2e%2e/package.json')).status)).toBe(404);
      expect(await page.evaluate(async () => (await fetch('/harness/app.html', { method: 'POST' })).status)).toBe(405);
      const opened = await page.evaluate(() => window.open('https://example.com/') === null);
      expect(opened).toBe(true);
    } finally { await app.close(); }
  });

  // The Status panel's Copy button writes from a click on the app page (#908).
  test('lets the app page write plain text to the clipboard from a click', async () => {
    const app = await launch('.', { TACHIAI_DESKTOP_WEB_ROOT: webRoot, TACHIAI_DESKTOP_USER_DATA: userData });
    try {
      const page = await app.firstWindow();
      await expect(page.locator('#picker')).toBeVisible();
      await app.evaluate(({ clipboard }) => clipboard.writeText('before'));
      await page.evaluate(() => {
        const button = document.createElement('button'); button.id = 'clipboard-check'; button.textContent = 'Copy';
        button.onclick = () => navigator.clipboard.writeText('copied text').then(
          () => { button.dataset.result = 'written'; }, (error: Error) => { button.dataset.result = error.name; });
        document.body.prepend(button);
      });
      await page.locator('#clipboard-check').click();
      await expect(page.locator('#clipboard-check')).toHaveAttribute('data-result', 'written');
      expect(await app.evaluate(({ clipboard }) => clipboard.readText())).toBe('copied text');
    } finally { await app.close(); }
  });

  // Android has no menu bar (#975). macOS keeps its app menu at the top of the screen.
  test('the app window has no menu bar, and its text fields still copy and paste', async () => {
    test.skip(process.platform === 'darwin', 'macOS keeps its standard app menu');
    const app = await launch('.', { TACHIAI_DESKTOP_WEB_ROOT: webRoot, TACHIAI_DESKTOP_USER_DATA: userData });
    try {
      const page = await app.firstWindow();
      await expect(page.locator('#picker')).toBeVisible();
      expect(await app.evaluate(({ BrowserWindow, Menu }) => ({ application: Menu.getApplicationMenu(),
        windows: BrowserWindow.getAllWindows().map(window => window.isMenuBarVisible()) }))).toEqual({ application: null, windows: [false] });
      await page.evaluate(() => {
        for (const id of ['edit-from', 'edit-to']) { const input = document.createElement('input'); input.id = id; document.body.prepend(input); }
      });
      await page.locator('#edit-from').fill('copied by keys');
      await page.locator('#edit-from').press('Control+a');
      await page.locator('#edit-from').press('Control+c');
      await page.locator('#edit-to').press('Control+v');
      await expect(page.locator('#edit-to')).toHaveValue('copied by keys');
    } finally { await app.close(); }
  });

  // The viewer keeps the display awake while open (#975). Only the app page
  // asks, with one boolean, and its blocker ends with its page or renderer.
  test('holds one display sleep blocker while the app page asks, until its page or renderer ends', async () => {
    const app = await launch('.', { TACHIAI_DESKTOP_WEB_ROOT: webRoot, TACHIAI_DESKTOP_USER_DATA: userData });
    try {
      const page = await app.firstWindow();
      await expect(page.locator('#picker')).toBeVisible();
      const held = () => app.evaluate(({ powerSaveBlocker }) => Array.from({ length: 64 }, (_, id) => id).filter(id => powerSaveBlocker.isStarted(id)).length);
      const set = (...args: unknown[]) => page.evaluate(args => (window as any).tachiaiDesktop.keepAwake.set(...args)
        .then(() => 'ok', (error: Error) => /Refused/.test(error.message) ? 'refused' : error.message), args);
      expect(await held()).toBe(0);
      for (const args of [['true'], [1], [null], []]) expect(await set(...args)).toBe('refused');
      expect(await held()).toBe(0);
      expect(await set(true)).toBe('ok');
      expect(await set(true)).toBe('ok');
      expect(await held()).toBe(1);
      expect(await set(false)).toBe('ok');
      expect(await held()).toBe(0);
      // In-page history keeps it; a reload ends it.
      expect(await set(true)).toBe('ok');
      await page.evaluate(() => history.pushState({}, '', location.href));
      expect(await held()).toBe(1);
      await page.reload();
      await expect(page.locator('#picker')).toBeVisible();
      await expect.poll(held).toBe(0);
      // A renderer that is gone ends it.
      expect(await set(true)).toBe('ok');
      expect(await held()).toBe(1);
      // The renderer is killed and reloaded from main, each step bounded, so
      // the app always closes with a live page (a crashed one could hang
      // Playwright's close on a slow runner).
      expect(await app.evaluate(({ BrowserWindow, powerSaveBlocker }) => new Promise<string | number>(resolve => {
        const contents = BrowserWindow.getAllWindows()[0].webContents, timer = setTimeout(() => resolve('renderer not gone'), 15000);
        contents.once('render-process-gone', () => setImmediate(() => { clearTimeout(timer);
          resolve(Array.from({ length: 64 }, (_, id) => id).filter(id => powerSaveBlocker.isStarted(id)).length); }));
        process.kill(contents.getOSProcessId(), 'SIGKILL');
      }))).toBe(0);
      expect(await app.evaluate(({ BrowserWindow }) => new Promise<string>(resolve => {
        const contents = BrowserWindow.getAllWindows()[0].webContents, timer = setTimeout(() => resolve('not reloaded'), 15000);
        contents.once('did-finish-load', () => { clearTimeout(timer); resolve('reloaded'); });
        contents.reload();
      }))).toBe('reloaded');
      expect(await held()).toBe(0);
    } finally { await app.close(); }
  });

  test('a closed window ends its display sleep blocker', async () => {
    const app = await launch('.', { TACHIAI_DESKTOP_WEB_ROOT: webRoot, TACHIAI_DESKTOP_USER_DATA: userData });
    try {
      const page = await app.firstWindow();
      await expect(page.locator('#picker')).toBeVisible();
      await page.evaluate(() => (window as any).tachiaiDesktop.keepAwake.set(true));
      expect(await app.evaluate(({ BrowserWindow, powerSaveBlocker }) => new Promise<number[]>(resolve => {
        const window = BrowserWindow.getAllWindows()[0], held = () => Array.from({ length: 64 }, (_, id) => id).filter(id => powerSaveBlocker.isStarted(id)).length;
        const before = held();
        window.webContents.once('destroyed', () => setImmediate(() => resolve([before, held()])));
        window.close();
      }))).toEqual([1, 0]);
    } finally { await app.close().catch(() => {}); }
  });

  test('the page\'s structured diagnostics reach the profile\'s diagnostics file, redacted; free text is refused', async () => {
    const app = await launch('.', { TACHIAI_DESKTOP_WEB_ROOT: webRoot, TACHIAI_DESKTOP_USER_DATA: userData });
    try {
      const page = await app.firstWindow();
      await expect(page.locator('#picker')).toBeVisible();
      const record = (...args: unknown[]) => page.evaluate(args => (window as any).tachiaiDesktop.diagnostics.record(...args)
        .then(() => 'ok', (error: Error) => /Refused/.test(error.message) ? 'refused' : error.message), args);
      const name = (key: string, value: string) => ({ key, value: { kind: 'name', value } });
      expect(await record('TachiaiPrototype state=CANARY')).toBe('refused');
      expect(await record('viewer', 'state=CANARY')).toBe('refused');
      expect(await record('viewer', [name('state', 'https://example.test/live.m3u8?token=CANARY')])).toBe('ok');
      expect(await record('viewer', [name('slot', 'A'), name('event', 'READY')])).toBe('ok');
      const text = await readFile(join(userData, 'logs', 'diagnostics.log'), 'utf8');
      // Route engine lines may land between them: compare only the page's own records, in order.
      const prototype = text.trimEnd().split('\n').filter(line => / TachiaiPrototype /.test(line));
      expect(prototype.map(line => line.replace(/^\S+Z /, ''))).toEqual(
        ['TachiaiPrototype state=REDACTED', 'TachiaiPrototype slot=A event=READY']);
      expect(text).not.toMatch(/CANARY|https?:/);
      for (const line of text.trimEnd().split('\n')) expect(line).toMatch(/^\S+Z Tachiai\w+( [a-zA-Z]+=[A-Za-z0-9_]+)*$/);
    } finally { await app.close(); }
  });

  test('runs provider frames at their own origin, served only their frame files', async () => {
    const app = await launch('.', { TACHIAI_DESKTOP_WEB_ROOT: webRoot, TACHIAI_DESKTOP_USER_DATA: userData });
    try {
      const page = await app.firstWindow();
      await expect(page.locator('#picker')).toBeVisible();
      const statuses = await app.evaluate(async ({ session }) => {
        const target = session.fromPartition('persist:tachiai');
        const status = async (url: string) => (await target.fetch(url)).status;
        return { host: await status('tachiai://abema/harness/abema-app-worker-host.html'),
          app: await status('tachiai://abema/harness/app.html'), index: await status('tachiai://abema/harness/') };
      });
      expect(statuses).toEqual({ host: 200, app: 404, index: 404 });
      const contentDocument = await page.evaluate(() => new Promise<boolean>(resolve => {
        const frame = document.createElement('iframe'); frame.hidden = true;
        frame.onload = () => resolve(frame.contentDocument === null);
        frame.src = 'tachiai://abema/harness/abema-app-worker-host.html'; document.body.append(frame);
      }));
      const child = page.frames().find(frame => frame.url() === 'tachiai://abema/harness/abema-app-worker-host.html')!;
      const inside = await child.evaluate(() => ({ origin: location.origin,
        parent: [() => parent.document, () => (parent as any).location.href].every(read => { try { read(); return false; } catch { return true; } }) }));
      expect({ contentDocument, ...inside }).toEqual({ contentDocument: true, origin: 'tachiai://abema', parent: true });
      // A provider frame cannot turn itself into an app-origin frame.
      await child.evaluate(() => { location.href = 'tachiai://app/harness/app.html'; });
      await page.waitForTimeout(500);
      expect(page.frames().filter(frame => frame !== page.mainFrame()).map(frame => frame.url())).not.toContain('tachiai://app/harness/app.html');
    } finally { await app.close(); }
  });

  test('keeps browser storage across restarts', async () => {
    for (const write of [true, false]) {
      const app = await launch('.', { TACHIAI_DESKTOP_WEB_ROOT: webRoot, TACHIAI_DESKTOP_USER_DATA: userData });
      try {
        const page = await app.firstWindow();
        await expect(page.locator('#picker')).toBeVisible();
        const value = await page.evaluate(async (put) => new Promise<string | undefined>((resolve, reject) => {
          const open = indexedDB.open('tachiai-desktop-restart-check', 1);
          open.onupgradeneeded = () => open.result.createObjectStore('values');
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const store = open.result.transaction('values', 'readwrite').objectStore('values');
            const done = (result?: string) => { open.result.close(); resolve(result); };
            if (put) { const request = store.put('kept', 'key'); request.onsuccess = () => done('kept'); }
            else { const request = store.get('key'); request.onsuccess = () => done(request.result); }
          };
        }), write);
        expect(value).toBe('kept');
      } finally { await app.close(); }
    }
  });
});

test('the provider header rule strips Origin and grants only admitted requests, at any status, and their preflights', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tachiai-cors-root-'));
  const userData = await mkdtemp(join(tmpdir(), 'tachiai-cors-data-'));
  await writeFile(join(root, 'index.html'), '<!doctype html><title>fixture</title>');
  const seen: { method: string; path: string; headers: IncomingHttpHeaders }[] = [];
  // Like ABEMA: refuse any request that carries a foreign Origin. Plain
  // OPTIONS (no Origin) is also refused, so the preflight answer is exercised.
  const server = createServer((request, response) => {
    seen.push({ method: request.method ?? '', path: request.url ?? '', headers: request.headers });
    if (request.headers.origin) { response.writeHead(403); response.end(); return; }
    if (request.method === 'OPTIONS') { response.writeHead(405); response.end(); return; }
    // A provider's error status (#1185): a removed program, a rate limit.
    const refusal = new Map([['/admitted/missing', 404], ['/admitted/limited', 429]]).get(request.url ?? '');
    if (refusal) { response.writeHead(refusal, { 'Content-Type': 'text/plain' }); response.end('refused'); return; }
    response.writeHead(200, { 'Content-Type': 'text/plain' }); response.end(`ok ${request.method}`);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const app = await launch(join('tests', 'cors-fixture-main.mjs'),
    { TACHIAI_FIXTURE_ROOT: root, TACHIAI_FIXTURE_PORT: String(port), TACHIAI_DESKTOP_USER_DATA: userData });
  try {
    const page = await app.firstWindow();
    await expect(page).toHaveURL('tachiai://app/harness/index.html');
    const result = await page.evaluate(async (base) => {
      const read = async (path: string, init: RequestInit = {}) => {
        try { const response = await fetch(base + path, { credentials: 'omit', ...init }); return await response.text(); }
        catch { return 'blocked'; }
      };
      const status = async (path: string, init: RequestInit = {}) => {
        try { return (await fetch(base + path, { credentials: 'omit', ...init })).status; } catch { return 'blocked'; }
      };
      const bearer = { headers: { Authorization: 'Bearer fixture' } };
      const json = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' };
      return {
        simple: await read('/admitted/segment.ts'), bearer: await read('/admitted/token', bearer), json: await read('/admitted/guest', json),
        otherSimple: await read('/other/segment.ts'), otherBearer: await read('/other/token', bearer),
        missing: await status('/admitted/missing'), limited: await status('/admitted/limited', bearer), otherMissing: await status('/other/missing'),
      };
    }, `http://127.0.0.1:${port}`);
    expect(result).toEqual({ simple: 'ok GET', bearer: 'ok GET', json: 'ok POST', otherSimple: 'blocked', otherBearer: 'blocked',
      missing: 404, limited: 429, otherMissing: 'blocked' });
    for (const entry of seen.filter(entry => entry.path.startsWith('/admitted/'))) expect(entry.headers.origin).toBeUndefined();
    expect(seen.filter(entry => entry.path.startsWith('/admitted/')).map(entry => `${entry.method} ${entry.path}`)).toEqual([
      'GET /admitted/segment.ts', 'OPTIONS /admitted/token', 'GET /admitted/token', 'OPTIONS /admitted/guest', 'POST /admitted/guest',
      'GET /admitted/missing', 'OPTIONS /admitted/limited', 'GET /admitted/limited']);
    expect(seen.find(entry => entry.path === '/other/segment.ts')?.headers.origin).toBe('tachiai://app');
    expect(seen.some(entry => entry.method === 'GET' && entry.path === '/other/token')).toBe(false);
  } finally {
    await app.close();
    server.close();
    await rm(root, { recursive: true, force: true });
    await rm(userData, { recursive: true, force: true });
  }
});

// #1279: a provider frame's admitted request (ABEMA media) carries the frame's
// own origin, loses it, and its answer, an error status included, is granted
// to that origin only, so the frame reads the status Android's player reads.
test('a provider frame\'s admitted request is granted to the frame origin at any status', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tachiai-cors-root-'));
  const userData = await mkdtemp(join(tmpdir(), 'tachiai-cors-data-'));
  await writeFile(join(root, 'index.html'), '<!doctype html><title>fixture</title>');
  await writeFile(join(root, 'abema-app-player.html'), '<!doctype html><title>frame fixture</title>');
  const seen: { path: string; origin?: string }[] = [];
  const server = createServer((request, response) => {
    seen.push({ path: request.url ?? '', origin: request.headers.origin });
    const status = request.url?.endsWith('/missing') ? 403 : request.url?.endsWith('/busy') ? 503 : 200;
    response.writeHead(status, { 'Content-Type': 'text/plain' }); response.end('answer');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const app = await launch(join('tests', 'cors-fixture-main.mjs'),
    { TACHIAI_FIXTURE_ROOT: root, TACHIAI_FIXTURE_PORT: String(port), TACHIAI_DESKTOP_USER_DATA: userData });
  try {
    const page = await app.firstWindow();
    await expect(page).toHaveURL('tachiai://app/harness/index.html');
    const statuses = (base: string) => page.evaluate(async base => {
      const status = async (path: string) => {
        try { return (await fetch(base + path, { credentials: 'omit', redirect: 'error' })).status; } catch { return 'blocked'; }
      };
      return { origin: location.origin, ok: await status('/frame/segment'), missing: await status('/frame/missing'), busy: await status('/frame/busy') };
    }, base);
    const base = `http://127.0.0.1:${port}`;
    // From the app's own origin the frame's rule grants nothing.
    expect(await statuses(base)).toEqual({ origin: 'tachiai://app', ok: 'blocked', missing: 'blocked', busy: 'blocked' });
    await page.goto('tachiai://abema/harness/abema-app-player.html');
    expect(await statuses(base)).toEqual({ origin: 'tachiai://abema', ok: 200, missing: 403, busy: 503 });
    // The app's requests keep their Origin; the frame's admitted ones lose it.
    expect(seen.slice(0, 3).map(entry => entry.origin)).toEqual(['tachiai://app', 'tachiai://app', 'tachiai://app']);
    expect(seen.slice(3).map(entry => entry.origin)).toEqual([undefined, undefined, undefined]);
  } finally {
    await app.close();
    server.close();
    await rm(root, { recursive: true, force: true });
    await rm(userData, { recursive: true, force: true });
  }
});
