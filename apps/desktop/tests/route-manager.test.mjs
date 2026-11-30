// Runs the route manager against the real route-dispatcher and route-sidecar
// (npm run build:sidecar), with a stand-in for the Electron session. Provider
// hosts are the .test fixture names, so no real provider is ever named.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect as open, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ROUTE_FIXTURE_HOSTS } from '../dist/policy.js';
import { RouteManager } from '../dist/route-manager.js';

const build = join(dirname(fileURLToPath(import.meta.url)), '..', 'build');
const paths = { dispatcher: () => join(build, 'route-dispatcher'), sidecar: () => join(build, 'route-sidecar') };
const built = existsSync(paths.dispatcher()) && existsSync(paths.sidecar());
const ROUTE = '0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60', NATIVE = '1b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60', GONE = '2b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60';

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

// An owned upstream HTTP CONNECT proxy standing in for a remote route.
async function upstream() {
  const seen = [];
  const server = createServer(socket => {
    socket.on('error', () => {});
    socket.once('data', chunk => { seen.push(chunk.toString('latin1').split('\r\n')[0]); socket.end('HTTP/1.1 200 Connection established\r\n\r\n'); });
  });
  return { seen, port: await listen(server), close: () => server.close() };
}

// One CONNECT through the dispatcher; resolves to its status code.
function connect(port, target, auth) {
  return new Promise(resolve => {
    const client = open(port, '127.0.0.1', () => client.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n` +
      (auth ? `Proxy-Authorization: ${auth}\r\n` : '') + '\r\n'));
    let head = '';
    client.on('data', chunk => {
      head += chunk.toString('latin1');
      const match = /^HTTP\/1\.1 (\d{3})/.exec(head);
      if (match && head.includes('\r\n\r\n')) { client.destroy(); resolve({ status: Number(match[1]), head }); }
    });
    client.on('error', () => resolve({ status: 0, head }));
    client.on('close', () => resolve({ status: 0, head }));
  });
}

// Child processes of this test by binary name (process names cut off at 15 characters).
const children = name => { try { return execFileSync('pgrep', ['-P', String(process.pid), '-f', `/${name}$`], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number); } catch { return []; } };
const until = async (check, ms = 10000) => { const end = Date.now() + ms; while (!await check()) { if (Date.now() > end) throw Error('Timed out'); await new Promise(r => setTimeout(r, 50)); } };

test('providers with an imported route go only through it, fail closed otherwise, and everything else goes direct', { skip: !built && 'npm run build:sidecar first' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tachiai-route-manager-'));
  const route = await upstream(), echo = createServer(socket => socket.pipe(socket)), echoPort = await listen(echo);
  const proxies = [];
  const session = { setProxy: async config => { proxies.push(config); }, closeAllConnections: async () => {} };
  let profiles = { [ROUTE]: { kind: 'http-connect', configuration: `http://route_user:PRIVATE_route_pass@127.0.0.1:${route.port}` },
    [NATIVE]: { kind: 'openvpn', configuration: 'x' } };
  const profile = async id => profiles[id] ? { ok: true, value: profiles[id] } : { ok: false, category: 'MISSING' };
  const manager = new RouteManager(session, paths, profile, directory, ROUTE_FIXTURE_HOSTS, '<-loopback>');
  try {
    await manager.open();
    const port = () => Number(/^127\.0\.0\.1:(\d+)$/.exec(proxies.at(-1).proxyRules)[1]);
    assert.deepEqual(proxies.at(-1), { mode: 'fixed_servers', proxyRules: `127.0.0.1:${port()}`, proxyBypassRules: '<-loopback>' });
    // The dispatcher challenges; main answers only its exact port and realm.
    const challenge = await connect(port(), `127.0.0.1:${echoPort}`);
    assert.equal(challenge.status, 407);
    const realm = /realm="([^"]+)"/.exec(challenge.head)[1];
    const login = { isProxy: true, scheme: 'basic', host: '127.0.0.1', port: port(), realm };
    const credentials = manager.credentials(login);
    assert.ok(credentials);
    for (const wrong of [{ ...login, port: port() + 1 }, { ...login, realm: 'x' }, { ...login, host: 'localhost' }, { ...login, isProxy: false }])
      assert.equal(manager.credentials(wrong), undefined);
    const auth = () => `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`;
    const status = async target => (await connect(port(), target, auth())).status;

    // System: unrouted and provider hosts alike go direct.
    assert.equal(await status(`127.0.0.1:${echoPort}`), 200);
    assert.equal(manager.blocks('https://owned-abema.test/'), false);

    // An imported route carries its provider, and nothing else.
    await manager.assign({ abema: ROUTE, twitch: 'system' });
    assert.equal(await manager.ready('abema', ROUTE), true);
    assert.equal(await status('owned-abema.test:443'), 200);
    assert.deepEqual(route.seen, ['CONNECT owned-abema.test:443 HTTP/1.1']);
    assert.equal(await status(`127.0.0.1:${echoPort}`), 200);
    assert.equal(route.seen.length, 1);
    assert.equal(manager.blocks('https://owned-abema.test/'), false);
    assert.equal(manager.blocks('https://owned-twitch.test/'), false);

    // A dead sidecar refuses its provider until the route is retried.
    const [sidecar] = children('route-sidecar');
    process.kill(sidecar, 'SIGKILL');
    await until(() => manager.blocks('https://owned-abema.test/'));
    await until(async () => await status('owned-abema.test:443') === 503);
    assert.equal(route.seen.length, 1);
    assert.equal(await manager.ready('abema', ROUTE), true);
    assert.equal(await status('owned-abema.test:443'), 200);

    // Routes that cannot run, disagreeing instances and removed routes refuse.
    for (const assignment of [NATIVE, GONE, 'conflict']) {
      await manager.assign({ abema: assignment, twitch: 'system' });
      assert.equal(await status('owned-abema.test:443'), 503, assignment);
      assert.equal(manager.blocks('https://owned-abema.test/'), true);
    }
    assert.deepEqual(children('route-sidecar'), []);
    await manager.assign({ abema: ROUTE, twitch: ROUTE });
    assert.equal(await manager.ready('twitch', ROUTE), true);
    assert.equal(await status('owned-twitch.test:443'), 200);
    assert.equal(children('route-sidecar').length, 2);
    profiles = {};
    await manager.refresh();
    assert.equal(await status('owned-abema.test:443'), 503);
    assert.equal(await status('owned-twitch.test:443'), 503);
    assert.deepEqual(children('route-sidecar'), []);

    // Back to the system network.
    await manager.assign({ abema: 'system', twitch: 'system' });
    assert.equal(manager.blocks('https://owned-abema.test/'), false);

    // A dead dispatcher blocks everything until its replacement is in place.
    // It is replaced a few times; after that it stays down, and every
    // request is cancelled, until the page reports its routes again.
    for (let restart = 1; restart <= 3; restart++) {
      const before = proxies.length;
      process.kill(children('route-dispatcher')[0], 'SIGKILL');
      await until(() => proxies.length > before && !manager.blocks('https://example.com/'));
    }
    assert.notEqual(port(), login.port);
    process.kill(children('route-dispatcher')[0], 'SIGKILL');
    await until(() => manager.blocks('https://example.com/'));
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.ok(manager.blocks('https://example.com/') && manager.blocks('https://owned-twitch.test/'));
    assert.deepEqual(children('route-dispatcher'), []);
    await manager.assign({ abema: 'system', twitch: 'system' });
    assert.equal(manager.blocks('https://example.com/'), false);
  } finally {
    await manager.stopAll();
    assert.deepEqual([...children('route-dispatcher'), ...children('route-sidecar')], []);
    route.close(); echo.close();
    await rm(directory, { recursive: true, force: true });
  }
});
