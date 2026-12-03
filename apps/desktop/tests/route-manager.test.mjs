// Runs the route manager against the real route-dispatcher and route-sidecar
// (npm run build:sidecar), with a stand-in for the Electron session. Provider
// hosts are the .localhost fixture names, so no real provider is ever named or
// reached.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { connect as open, createServer } from 'node:net';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ROUTE_FIXTURE_HOSTS } from '../dist/policy.js';
import { RouteManager } from '../dist/route-manager.js';
import { childPids, executable } from './child-processes.mjs';

const build = join(dirname(fileURLToPath(import.meta.url)), '..', 'build');
const paths = { dispatcher: () => join(build, executable('route-dispatcher')), sidecar: () => join(build, executable('route-sidecar')) };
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

// A CONNECT tunnel kept open; resolves to the socket, or undefined.
function tunnel(port, target, auth) {
  return new Promise(resolve => {
    const client = open(port, '127.0.0.1', () => client.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: ${auth}\r\n\r\n`));
    let head = '';
    const onData = chunk => {
      head += chunk.toString('latin1');
      if (!head.includes('\r\n\r\n')) return;
      client.off('data', onData);
      resolve(/^HTTP\/1\.1 200/.test(head) ? client : (client.destroy(), undefined));
    };
    client.on('data', onData);
    client.on('error', () => resolve(undefined));
  });
}
const echoes = (socket, text) => new Promise(resolve => {
  socket.once('data', chunk => resolve(chunk.toString() === text)); socket.write(text);
});
const ended = socket => new Promise(resolve => { if (socket.destroyed || socket.readableEnded) resolve(true); socket.once('close', () => resolve(true)); });

// Child processes of this test by binary name (process names cut off at 15 characters).
const children = name => childPids(process.pid, name);
const until = async (check, ms = 10000) => { const end = Date.now() + ms; while (!await check()) { if (Date.now() > end) throw Error('Timed out'); await new Promise(r => setTimeout(r, 50)); } };

test('providers with an imported route go only through it, fail closed otherwise, and everything else goes direct', { skip: !built && 'npm run build:sidecar first' }, async () => {
  const route = await upstream(), echo = createServer(socket => { socket.on('error', () => {}); socket.pipe(socket); }), echoPort = await listen(echo);
  const proxies = [];
  let closes = 0;
  const session = { setProxy: async config => { proxies.push(config); }, closeAllConnections: async () => { closes++; } };
  let profiles = { [ROUTE]: { kind: 'http-connect', configuration: `http://route_user:PRIVATE_route_pass@127.0.0.1:${route.port}` },
    [NATIVE]: { kind: 'openvpn', configuration: 'x' } };
  const profile = async id => profiles[id] ? { ok: true, value: profiles[id] } : { ok: false, category: 'MISSING' };
  const manager = new RouteManager(session, paths, profile, ROUTE_FIXTURE_HOSTS, '<-loopback>');
  try {
    await manager.open();
    // The pure-Go sidecar build runs these kinds only.
    assert.deepEqual(manager.kinds, ['http-connect', 'socks5', 'wireguard']);
    const port = () => Number(/^127\.0\.0\.1:(\d+)$/.exec(proxies.at(-1).proxyRules)[1]);
    assert.deepEqual(proxies.at(-1), { mode: 'fixed_servers', proxyRules: `127.0.0.1:${port()}`, proxyBypassRules: '<-loopback>' });
    // An attached session (ABEMA's sign-in window) takes the same proxy, and
    // one that cannot is detached and told.
    const attached = { proxies: [], closes: 0, lost: 0 };
    assert.equal(await manager.attach({ setProxy: async config => { attached.proxies.push(config); },
      closeAllConnections: async () => { attached.closes++; } }, () => { attached.lost++; }), true);
    assert.deepEqual(attached.proxies, [proxies.at(-1)]);
    let broken = 0;
    assert.equal(await manager.attach({ setProxy: async () => { throw Error('x'); }, closeAllConnections: async () => {} }, () => { broken++; }), false);
    assert.equal(broken, 1);
    assert.equal(manager.carries('abema', 'https://owned-abema.localhost/x'), true);
    assert.equal(manager.carries('abema', 'https://owned-twitch.localhost/x'), false);
    assert.equal(manager.carries('abema', 'not a url'), false);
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

    // Until the page reports its routes, providers are refused; other hosts work.
    assert.equal(await status('owned-abema.localhost:443'), 503);
    assert.equal(manager.blocks('https://owned-abema.localhost/'), true);
    assert.equal(manager.blocks('https://example.com/'), false);
    assert.equal(await status(`127.0.0.1:${echoPort}`), 200);

    // On the system network a provider host goes direct, and its tunnel stays.
    await manager.assign({ abema: 'system', twitch: 'system' });
    assert.equal(manager.blocks('https://owned-abema.localhost/'), false);
    const direct = await tunnel(port(), `owned-abema.localhost:${echoPort}`, auth());
    assert.ok(direct && await echoes(direct, 'direct'));

    // Moving it onto a route closes that direct tunnel (dispatcher) and the
    // session's connections (main), and the next request uses the route.
    const before = closes, attachedBefore = attached.closes;
    assert.equal(await manager.settled('abema'), true);
    // A route change is seen by subscribers and changes the provider's identity.
    const identity = manager.identity('abema');
    let notified = 0;
    const unsubscribe = manager.subscribe(() => { notified++; });
    await manager.assign({ abema: ROUTE, twitch: 'system' });
    assert.equal(await manager.ready('abema', ROUTE), true);
    assert.equal(await manager.settled('abema'), true);
    assert.ok(notified > 0);
    unsubscribe();
    assert.notEqual(manager.identity('abema'), identity);
    assert.ok(manager.identity('abema').startsWith(`${ROUTE}#`));
    // Back to the same assignment later is still a different identity.
    const routed = manager.identity('abema');
    await manager.assign({ abema: 'system', twitch: 'system' });
    await manager.assign({ abema: ROUTE, twitch: 'system' });
    assert.equal(await manager.ready('abema', ROUTE), true);
    assert.notEqual(manager.identity('abema'), routed);
    assert.equal(await ended(direct), true);
    assert.ok(closes > before);
    assert.ok(attached.closes > attachedBefore);
    assert.equal(await status('owned-abema.localhost:443'), 200);
    assert.deepEqual(route.seen, ['CONNECT owned-abema.localhost:443 HTTP/1.1']);
    assert.equal(await status(`127.0.0.1:${echoPort}`), 200);
    assert.equal(route.seen.length, 1);
    assert.equal(manager.blocks('https://owned-abema.localhost/'), false);
    assert.equal(manager.blocks('https://owned-twitch.localhost/'), false);

    // A dead sidecar refuses its provider until the route is retried.
    const [sidecar] = children('route-sidecar');
    process.kill(sidecar, 'SIGKILL');
    await until(() => manager.blocks('https://owned-abema.localhost/'));
    await until(async () => await status('owned-abema.localhost:443') === 503);
    assert.equal(route.seen.length, 1);
    assert.equal(await manager.ready('abema', ROUTE), true);
    assert.equal(await status('owned-abema.localhost:443'), 200);

    // Routes that cannot run, disagreeing instances and removed routes refuse.
    for (const assignment of [NATIVE, GONE, 'conflict']) {
      await manager.assign({ abema: assignment, twitch: 'system' });
      assert.equal(await manager.settled('abema'), false);
      assert.equal(await status('owned-abema.localhost:443'), 503, assignment);
      assert.equal(manager.blocks('https://owned-abema.localhost/'), true);
    }
    assert.deepEqual(children('route-sidecar'), []);
    // ready() waits for an assignment sent just before it.
    void manager.assign({ abema: ROUTE, twitch: ROUTE });
    assert.equal(await manager.ready('twitch', ROUTE), true);
    assert.equal(await status('owned-twitch.localhost:443'), 200);
    assert.equal(children('route-sidecar').length, 2);
    profiles = {};
    await manager.refresh();
    assert.equal(await status('owned-abema.localhost:443'), 503);
    assert.equal(await status('owned-twitch.localhost:443'), 503);
    assert.deepEqual(children('route-sidecar'), []);

    // Back to the system network.
    await manager.assign({ abema: 'system', twitch: 'system' });
    assert.equal(manager.blocks('https://owned-abema.localhost/'), false);

    // A dead dispatcher is replaced a few times. After that the session goes
    // back to the system network and only routed providers are refused.
    await manager.assign({ abema: 'conflict', twitch: 'system' });
    for (let restart = 1; restart <= 3; restart++) {
      const count = proxies.length;
      process.kill(children('route-dispatcher')[0], 'SIGKILL');
      await until(() => proxies.length > count && !manager.blocks('https://owned-twitch.localhost/'));
      await until(() => JSON.stringify(attached.proxies.at(-1)) === JSON.stringify(proxies.at(-1)));
    }
    assert.notEqual(port(), login.port);
    process.kill(children('route-dispatcher')[0], 'SIGKILL');
    await until(() => proxies.at(-1).mode === 'system');
    await until(() => attached.proxies.at(-1).mode === 'system');
    assert.deepEqual(children('route-dispatcher'), []);
    assert.equal(manager.blocks('https://owned-abema.localhost/'), true);
    assert.equal(manager.blocks('https://owned-twitch.localhost/'), false);
    assert.equal(manager.blocks('https://example.com/'), false);
    // Reporting routes again starts a dispatcher.
    await manager.assign({ abema: 'system', twitch: 'system' });
    assert.equal(proxies.at(-1).mode, 'fixed_servers');
    assert.deepEqual(attached.proxies.at(-1), proxies.at(-1));
    assert.equal(attached.lost, 0);
  } finally {
    await manager.stopAll();
    assert.deepEqual([...children('route-dispatcher'), ...children('route-sidecar')], []);
    route.close(); echo.close();
  }
});

test('without a dispatcher, only providers that are not on the system network are refused', { skip: !built && 'npm run build:sidecar first' }, async () => {
  const route = await upstream();
  const proxies = [];
  const session = { setProxy: async config => { proxies.push(config); }, closeAllConnections: async () => {} };
  const profile = async () => ({ ok: true, value: { kind: 'http-connect', configuration: `http://127.0.0.1:${route.port}` } });
  const manager = new RouteManager(session, { ...paths, dispatcher: () => join(build, 'missing-route-dispatcher') }, profile, ROUTE_FIXTURE_HOSTS);
  try {
    await manager.open();
    assert.deepEqual(proxies, []);
    assert.equal(manager.blocks('https://example.com/'), false);
    assert.equal(manager.blocks('https://owned-abema.localhost/'), true);
    await manager.assign({ abema: 'system', twitch: ROUTE });
    assert.equal(manager.blocks('https://owned-abema.localhost/'), false);
    assert.equal(manager.blocks('https://owned-twitch.localhost/'), true);
    assert.equal(await manager.ready('twitch', ROUTE), false);
    assert.equal(manager.credentials({ isProxy: true, scheme: 'basic', host: '127.0.0.1', port: 1, realm: 'x' }), undefined);
  } finally {
    await manager.stopAll();
    assert.deepEqual(children('route-sidecar'), []);
    route.close();
  }
});

// Android's playback run owns its route session until its feeds stop: a held
// provider keeps its route through assignment changes and the route's
// deletion, never falling back to the system network, and the change applies
// once playback releases it.
test('playback holds a provider\'s route: changes and deletions wait for its release', { skip: !built && 'npm run build:sidecar first' }, async () => {
  const first = await upstream(), second = await upstream();
  const session = { setProxy: async () => {}, closeAllConnections: async () => {} };
  const proxies = [];
  session.setProxy = async config => { proxies.push(config); };
  const OTHER = '3b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60';
  let profiles = { [ROUTE]: { kind: 'http-connect', configuration: `http://127.0.0.1:${first.port}` },
    [OTHER]: { kind: 'http-connect', configuration: `http://127.0.0.1:${second.port}` } };
  const profile = async id => profiles[id] ? { ok: true, value: profiles[id] } : { ok: false, category: 'MISSING' };
  const manager = new RouteManager(session, paths, profile, ROUTE_FIXTURE_HOSTS, '<-loopback>');
  try {
    await manager.open();
    const port = () => Number(/^127\.0\.0\.1:(\d+)$/.exec(proxies.at(-1).proxyRules)[1]);
    const challenge = await connect(port(), 'owned-twitch.localhost:443');
    const realm = /realm="([^"]+)"/.exec(challenge.head)[1];
    const credentials = manager.credentials({ isProxy: true, scheme: 'basic', host: '127.0.0.1', port: port(), realm });
    const auth = `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}`;
    const status = async target => (await connect(port(), target, auth)).status;
    const twitch = 'https://owned-twitch.localhost/';
    const settles = promise => Promise.race([promise.then(value => ({ value })), new Promise(resolve => setTimeout(() => resolve('waiting'), 300))]);

    await manager.assign({ abema: 'system', twitch: ROUTE });
    // Only the provider's current route can be held.
    assert.equal(await manager.hold('w/1', 'twitch', OTHER), false);
    assert.equal(await manager.hold('w/1', 'twitch', 'system'), false);
    assert.equal(await manager.hold('w/1', 'twitch', ROUTE), true);
    assert.equal(await manager.ready('twitch', ROUTE), true);
    assert.equal(await status('owned-twitch.localhost:443'), 200);
    assert.equal(first.seen.length, 1);

    // Moving Twitch to the system network waits: its hosts still use the
    // held route and are never sent direct, and the held route stays ready.
    await manager.assign({ abema: 'system', twitch: 'system' });
    assert.equal(manager.blocks(twitch), false);
    assert.equal(await status('owned-twitch.localhost:443'), 200);
    assert.equal(first.seen.length, 2);
    assert.equal(await manager.ready('twitch', ROUTE), true);
    // Requests chosen for System network wait rather than use the held route.
    const direct = manager.settled('twitch'), system = manager.ready('twitch', 'system');
    assert.equal(await settles(direct), 'waiting');
    assert.equal(await settles(system), 'waiting');
    assert.equal(manager.moving(twitch), true);
    assert.equal(manager.moving('https://owned-abema.localhost/'), false);

    // Moving it to another route waits too: the new route's ready() waits,
    // and its traffic goes over neither the new route nor direct meanwhile.
    await manager.assign({ abema: 'system', twitch: OTHER });
    assert.deepEqual(await direct, false);
    assert.deepEqual(await system, false);
    const moved = manager.ready('twitch', OTHER);
    assert.equal(await settles(moved), 'waiting');
    assert.equal(await status('owned-twitch.localhost:443'), 200);
    assert.equal(first.seen.length, 3);
    assert.equal(second.seen.length, 0);
    assert.equal(children('route-sidecar').length, 1);

    // Deleting the held route waits as well; it keeps carrying its playback.
    profiles = { [OTHER]: profiles[OTHER] };
    await manager.refresh();
    assert.equal(await status('owned-twitch.localhost:443'), 200);
    assert.equal(first.seen.length, 4);
    assert.equal(manager.blocks(twitch), false);

    // A second owner may hold the same route; one release is not enough.
    assert.equal(await manager.hold('w/2', 'twitch', ROUTE), true);
    await manager.release('w/1');
    assert.equal(await settles(moved), 'waiting');
    // Releasing the last hold applies the change: the new route starts.
    await manager.release('w/2', 'twitch');
    assert.equal(await moved, true);
    assert.equal(await status('owned-twitch.localhost:443'), 200);
    assert.equal(second.seen.length, 1);
    assert.equal(first.seen.length, 4);
    assert.equal(await manager.ready('twitch', ROUTE), false);

    // A held route that was deleted fails closed once released.
    assert.equal(await manager.hold('w/3', 'twitch', OTHER), true);
    profiles = {};
    await manager.refresh();
    assert.equal(await status('owned-twitch.localhost:443'), 200);
    assert.equal(second.seen.length, 2);
    await manager.release('w/3');
    assert.equal(await status('owned-twitch.localhost:443'), 503);
    assert.equal(manager.blocks(twitch), true);
    assert.equal(second.seen.length, 2);

    // Released, a System network request that waited goes direct.
    await manager.assign({ abema: 'system', twitch: OTHER });
    assert.equal(await manager.hold('w/5', 'twitch', OTHER), true);
    await manager.assign({ abema: 'system', twitch: 'system' });
    const waited = manager.ready('twitch', 'system');
    assert.equal(await settles(waited), 'waiting');
    await manager.release('w/5');
    assert.equal(await waited, true);
    assert.equal(manager.moving(twitch), false);
    assert.equal(manager.blocks(twitch), false);
    const seen = second.seen.length + first.seen.length;
    const echo = createServer(socket => { socket.on('error', () => {}); socket.pipe(socket); });
    const unheld = await tunnel(port(), `owned-twitch.localhost:${await listen(echo)}`, auth);
    assert.ok(unheld && await echoes(unheld, 'direct'));
    unheld.destroy(); echo.close();
    assert.equal(second.seen.length + first.seen.length, seen);

    // A held system network keeps a provider direct while its new route waits.
    profiles = { [ROUTE]: { kind: 'http-connect', configuration: `http://127.0.0.1:${first.port}` } };
    await manager.assign({ abema: 'system', twitch: 'system' });
    assert.equal(await manager.hold('w/4', 'twitch', 'system'), true);
    await manager.assign({ abema: 'system', twitch: ROUTE });
    assert.equal(manager.blocks(twitch), false);
    assert.equal(await manager.ready('twitch', 'system'), true);
    const routed = manager.ready('twitch', ROUTE);
    assert.equal(await settles(routed), 'waiting');
    assert.equal(children('route-sidecar').length, 0);
    // Releasing every hold under a prefix, as main does for a window that
    // reloads or is destroyed, applies it.
    await manager.releaseAll('w/');
    assert.equal(await routed, true);
    assert.equal(first.seen.length, 4);
    assert.equal(await status('owned-twitch.localhost:443'), 200);
    assert.equal(first.seen.length, 5);
  } finally {
    await manager.stopAll();
    assert.deepEqual([...children('route-dispatcher'), ...children('route-sidecar')], []);
    first.close(); second.close();
  }
});
