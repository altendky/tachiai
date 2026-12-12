// Runs the route manager, with the shared core's route engine, against the
// real route-dispatcher and route-sidecar (npm run build:sidecar), with a
// stand-in for the Electron session. Provider hosts are the .localhost
// fixture names, so no real provider is ever named or reached.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { connect as open, createServer } from 'node:net';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadCore } from '../dist/core.js';
import { ROUTE_FIXTURE_HOSTS } from '../dist/policy.js';
import { RouteManager } from '../dist/route-manager.js';
import { RouteProcess } from '../dist/route-process.js';
import { childPids, executable } from './child-processes.mjs';

const build = join(dirname(fileURLToPath(import.meta.url)), '..', 'build');
const paths = { dispatcher: () => join(build, executable('route-dispatcher')), sidecar: () => join(build, executable('route-sidecar')) };
const built = existsSync(paths.dispatcher()) && existsSync(paths.sidecar());
const core = loadCore();
const ROUTE = '0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60', NATIVE = '1b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60', GONE = '2b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60';
const OTHER = '3b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60', DEAD = '4b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60';
const ABEMA = 'a0000000-0000-4000-8000-000000000001', ABEMA_2 = 'a0000000-0000-4000-8000-000000000002', TWITCH = 'a0000000-0000-4000-8000-000000000003';

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

// An owned upstream HTTP CONNECT proxy standing in for a remote route: it
// records each tunnel request and answers 200 (a working route) or 502.
async function upstream(answer = 200) {
  const state = { seen: [], answer };
  const server = createServer(socket => {
    socket.on('error', () => {});
    socket.once('data', chunk => {
      state.seen.push(chunk.toString('latin1').split('\r\n')[0]);
      socket.end(state.answer === 200 ? 'HTTP/1.1 200 Connection established\r\n\r\n' : 'HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
    });
  });
  state.port = await listen(server); state.close = () => server.close();
  return state;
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

// A manager over a mutable saved-route inventory.
function managed(session, saved, options = {}) {
  // `lines`: its diagnostic lines (#1206), as the diagnostics file gets them.
  const state = { saved, lines: [] };
  const manager = new RouteManager(session, options.paths ?? paths, async () => ({ ok: true, value: state.saved.map(entry => ({ ...entry })) }),
    options.core ?? core, ROUTE_FIXTURE_HOSTS, '<-loopback>', (tag, fields) => state.lines.push(core.diagnosticLine(tag, fields)));
  return { manager, state };
}
// transport: the model's values for that configuration (reveal_route_transport).
const saved = (id, name, port, kind = 'http-connect') => ({ id, name, kind, configuration: kind === 'http-connect' ? `http://route_user:PRIVATE_route_pass@127.0.0.1:${port}` : 'x',
  transport: kind === 'http-connect' ? JSON.stringify({ host: '127.0.0.1', port, authorization: `Basic ${Buffer.from('route_user:PRIVATE_route_pass').toString('base64')}` }) : null });

// The dispatcher's proxy port and an authorization for it.
async function dispatcherAuth(manager, proxies) {
  const port = Number(/^127\.0\.0\.1:(\d+)$/.exec(proxies.at(-1).proxyRules)[1]);
  const challenge = await connect(port, 'owned-twitch.localhost:443');
  const realm = /realm="([^"]+)"/.exec(challenge.head)[1];
  const login = { isProxy: true, scheme: 'basic', host: '127.0.0.1', port, realm };
  const credentials = manager.credentials(login);
  return { port, login, credentials, auth: `Basic ${Buffer.from(`${credentials.username}:${credentials.password}`).toString('base64')}` };
}

// A window's playback run, recording what the engine sends it.
function viewer(manager, owner = '7/') {
  const log = { effects: [], feeds: new Map() };
  const sink = () => ({ effects: effects => log.effects.push(...effects), feeds: views => { for (const view of views) log.feeds.set(view.feed, view); } });
  return { log, sink, event: (run, event) => manager.event(owner, run, event) };
}
const progressOf = () => { const statuses = []; return { statuses, progress: (instanceId, status, final) => statuses.push({ instanceId, status, final }) }; };
const failure = (reason = 'networkFailed') => ({ reason, httpStatus: null, player: null, transientPreparation: false, scheduledStartEpochMs: null, routes: [], startup: null });

test('providers go only through the route the engine chose, fail closed otherwise, and everything else goes direct', { skip: !built && 'npm run build:sidecar first' }, async () => {
  const route = await upstream(), echo = createServer(socket => { socket.on('error', () => {}); socket.pipe(socket); }), echoPort = await listen(echo);
  const proxies = [];
  let closes = 0;
  const session = { setProxy: async config => { proxies.push(config); }, closeAllConnections: async () => { closes++; } };
  const { manager, state } = managed(session, [saved(ROUTE, 'Tokyo 1', route.port), saved(NATIVE, 'Native', 0, 'openvpn')]);
  try {
    await manager.open();
    // The pure-Go sidecar build runs these kinds only.
    assert.deepEqual(manager.kinds, ['http-connect', 'socks5', 'wireguard']);
    assert.deepEqual(proxies.at(-1), { mode: 'fixed_servers', proxyRules: proxies.at(-1).proxyRules, proxyBypassRules: '<-loopback>' });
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
    const { port, login, auth } = await dispatcherAuth(manager, proxies);
    for (const wrong of [{ ...login, port: port + 1 }, { ...login, realm: 'x' }, { ...login, host: 'localhost' }, { ...login, isProxy: false }])
      assert.equal(manager.credentials(wrong), undefined);
    const status = async target => (await connect(port, target, auth)).status;

    // Until the page reports its routes, providers are refused; other hosts work.
    assert.equal(await status('owned-abema.localhost:443'), 503);
    assert.equal(manager.blocks('https://owned-abema.localhost/'), true);
    assert.equal(manager.blocks('https://example.com/'), false);
    assert.equal(await status(`127.0.0.1:${echoPort}`), 200);
    assert.equal(await manager.ready('abema'), false);

    // On the System network a provider host goes direct, and its tunnel stays.
    await manager.settings([{ id: ABEMA, service: 'abema', routes: ['system'] }, { id: TWITCH, service: 'twitch', routes: ['system'] }]);
    assert.equal(await manager.ready('abema'), true);
    assert.equal(manager.blocks('https://owned-abema.localhost/'), false);
    assert.deepEqual(manager.current().abema, { route: 'system', name: { kind: 'systemNetwork' } });
    const direct = await tunnel(port, `owned-abema.localhost:${echoPort}`, auth);
    assert.ok(direct && await echoes(direct, 'direct'));

    // Moving it onto a saved route: the walk asks that route for a tunnel to
    // the provider, then the dispatcher closes the direct tunnel, main the
    // session's connections, and the provider's next request uses the route.
    const before = closes, attachedBefore = attached.closes, identity = manager.identity('abema');
    let notified = 0;
    const unsubscribe = manager.subscribe(() => { notified++; });
    await manager.settings([{ id: ABEMA, service: 'abema', routes: [ROUTE] }, { id: TWITCH, service: 'twitch', routes: ['system'] }]);
    assert.equal(await manager.ready('abema'), true);
    assert.ok(notified > 0);
    unsubscribe();
    assert.notEqual(manager.identity('abema'), identity);
    assert.ok(manager.identity('abema').startsWith('route#'));
    assert.deepEqual(manager.current().abema, { route: ROUTE, name: { kind: 'imported', title: 'Tokyo 1' } });
    // Main's own walk is the provider's latest walk.
    assert.deepEqual({ ...manager.walkStatuses().abema, progress: undefined },
      { instanceId: ABEMA, status: { kind: 'using', route: { kind: 'imported', title: 'Tokyo 1' } }, progress: undefined });
    assert.equal(await ended(direct), true);
    assert.ok(closes > before);
    assert.ok(attached.closes > attachedBefore);
    assert.deepEqual(route.seen, ['CONNECT owned-abema.localhost:443 HTTP/1.1']);
    assert.equal(await status('owned-abema.localhost:443'), 200);
    assert.equal(route.seen.length, 2);
    // The walk, its attempt and both route processes reach the diagnostic
    // lines by kind and ordinal only: never the route's name, address or login.
    const lines = state.lines.join('\n');
    assert.match(lines, /^TachiaiRouteEngine process=DISPATCHER event=STARTED$/m);
    assert.match(lines, /^TachiaiRouteEngine process=SIDECAR kind=HTTP_CONNECT event=STARTED$/m);
    assert.match(lines, /^TachiaiRouteEngine provider=ABEMA event=ATTEMPT attempt=\d+ outcome=ADMITTED$/m);
    assert.match(lines, /^TachiaiRouteEngine provider=ABEMA phase=SELECTED route=1 count=1$/m);
    for (const secret of ['Tokyo', 'PRIVATE_route_pass', 'route_user', ROUTE, ABEMA, '127.0.0.1', 'localhost', `${route.port}`])
      assert.ok(!lines.includes(secret), `no ${secret}`);
    assert.equal(await status(`127.0.0.1:${echoPort}`), 200);
    assert.equal(route.seen.length, 2);
    assert.equal(manager.blocks('https://owned-abema.localhost/'), false);
    assert.equal(manager.blocks('https://owned-twitch.localhost/'), false);

    // A dead sidecar refuses its provider until it is needed again; then the
    // provider walks its routes again.
    const [sidecar] = children('route-sidecar');
    process.kill(sidecar, 'SIGKILL');
    await until(() => manager.blocks('https://owned-abema.localhost/'));
    await until(async () => await status('owned-abema.localhost:443') === 503);
    const seen = route.seen.length;
    assert.equal(await manager.ready('abema'), true);
    assert.equal(route.seen.length, seen + 1);
    assert.equal(await status('owned-abema.localhost:443'), 200);

    // Routes that cannot run, missing routes and disagreeing instances refuse.
    for (const settings of [[{ id: ABEMA, service: 'abema', routes: [NATIVE] }], [{ id: ABEMA, service: 'abema', routes: [GONE] }],
      [{ id: ABEMA, service: 'abema', routes: [ROUTE] }, { id: ABEMA_2, service: 'abema', routes: ['system', ROUTE] }]]) {
      await manager.settings([...settings, { id: TWITCH, service: 'twitch', routes: ['system'] }]);
      assert.equal(await manager.settled('abema'), false, JSON.stringify(settings));
      assert.equal(await status('owned-abema.localhost:443'), 503);
      assert.equal(manager.blocks('https://owned-abema.localhost/'), true);
    }
    await until(() => children('route-sidecar').length === 0);
    // A route both providers use runs once.
    await manager.settings([{ id: ABEMA, service: 'abema', routes: [ROUTE] }, { id: TWITCH, service: 'twitch', routes: [ROUTE] }]);
    assert.equal(await manager.ready('twitch'), true);
    assert.equal(await manager.ready('abema'), true);
    assert.equal(await status('owned-twitch.localhost:443'), 200);
    assert.equal(await status('owned-abema.localhost:443'), 200);
    assert.equal(children('route-sidecar').length, 1);
    // Deleting the route fails both providers closed and stops it.
    state.saved = [];
    await manager.refresh();
    assert.equal(await status('owned-abema.localhost:443'), 503);
    assert.equal(await status('owned-twitch.localhost:443'), 503);
    await until(() => children('route-sidecar').length === 0);

    // Back to the System network.
    await manager.settings([{ id: ABEMA, service: 'abema', routes: ['system'] }, { id: TWITCH, service: 'twitch', routes: ['system'] }]);
    assert.equal(await manager.ready('abema'), true);
    assert.equal(manager.blocks('https://owned-abema.localhost/'), false);

    // A dead dispatcher is replaced a few times. After that the session goes
    // back to the system network and only routed providers are refused.
    await manager.settings([{ id: ABEMA, service: 'abema', routes: [GONE] }, { id: TWITCH, service: 'twitch', routes: ['system'] }]);
    for (let restart = 1; restart <= 3; restart++) {
      const count = proxies.length;
      process.kill(children('route-dispatcher')[0], 'SIGKILL');
      await until(() => proxies.length > count && !manager.blocks('https://owned-twitch.localhost/'));
      await until(() => JSON.stringify(attached.proxies.at(-1)) === JSON.stringify(proxies.at(-1)));
    }
    process.kill(children('route-dispatcher')[0], 'SIGKILL');
    await until(() => proxies.at(-1).mode === 'system');
    await until(() => attached.proxies.at(-1).mode === 'system');
    assert.deepEqual(children('route-dispatcher'), []);
    assert.equal(manager.blocks('https://owned-abema.localhost/'), true);
    assert.equal(manager.blocks('https://owned-twitch.localhost/'), false);
    assert.equal(manager.blocks('https://example.com/'), false);
    // Reporting routes again starts a dispatcher.
    await manager.settings([{ id: ABEMA, service: 'abema', routes: ['system'] }, { id: TWITCH, service: 'twitch', routes: ['system'] }]);
    await until(() => proxies.at(-1).mode === 'fixed_servers');
    await until(() => JSON.stringify(attached.proxies.at(-1)) === JSON.stringify(proxies.at(-1)));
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
  const { manager } = managed(session, [saved(ROUTE, 'Tokyo 1', route.port)], { paths: { ...paths, dispatcher: () => join(build, 'missing-route-dispatcher') } });
  try {
    await manager.open();
    assert.deepEqual(proxies, []);
    assert.equal(manager.blocks('https://example.com/'), false);
    assert.equal(manager.blocks('https://owned-abema.localhost/'), true);
    await manager.settings([{ id: ABEMA, service: 'abema', routes: ['system'] }, { id: TWITCH, service: 'twitch', routes: [ROUTE] }]);
    assert.equal(await manager.ready('abema'), true);
    assert.equal(manager.blocks('https://owned-abema.localhost/'), false);
    assert.equal(manager.blocks('https://owned-twitch.localhost/'), true);
    assert.equal(await manager.ready('twitch'), false);
    assert.equal(manager.credentials({ isProxy: true, scheme: 'basic', host: '127.0.0.1', port: 1, realm: 'x' }), undefined);
  } finally {
    await manager.stopAll();
    assert.deepEqual(children('route-sidecar'), []);
    route.close();
  }
});

// The session's proxy is installed within the core's route install bound, as
// Android's WebView proxy override (#1498): one that outlasts it stops the
// dispatcher and puts the session back to the system network behind it.
test('a session proxy install that outlasts the core bound goes back to the system network', { skip: !built && 'npm run build:sidecar first' }, async () => {
  const proxies = [];
  const session = { setProxy: config => { proxies.push(config); return config.mode === 'fixed_servers' ? new Promise(() => {}) : Promise.resolve(); },
    closeAllConnections: async () => {} };
  const { manager, state } = managed(session, []);
  try {
    const began = Date.now();
    await manager.open();
    assert.ok(Date.now() - began >= core.playbackLimits().routeInstallMs);
    assert.deepEqual(proxies.map(config => config.mode), ['fixed_servers', 'system']);
    assert.ok(state.lines.some(line => / process=DISPATCHER event=PROXY_FAILED/.test(line)), state.lines.join('\n'));
    await until(() => children('route-dispatcher').length === 0);
    assert.equal(manager.blocks('https://example.com/'), false);
  } finally {
    await manager.stopAll();
  }
});

// The dispatcher's acknowledgement of each table, which moves a provider to
// its route, has the same bound (#1498).
test('the dispatcher acknowledges each table within the core route install bound', { skip: !built && 'npm run build:sidecar first' }, async () => {
  const session = { setProxy: async () => {}, closeAllConnections: async () => {} };
  const bounds = [], apply = RouteProcess.prototype.apply;
  RouteProcess.prototype.apply = function (revision, update, timeoutMs) { bounds.push(timeoutMs); return apply.call(this, revision, update, timeoutMs); };
  const { manager } = managed(session, []);
  try {
    await manager.open();
    await manager.settings([{ id: TWITCH, service: 'twitch', routes: ['system'] }]);
    assert.ok(bounds.length > 0);
    assert.deepEqual(new Set(bounds), new Set([core.playbackLimits().routeInstallMs]));
  } finally {
    RouteProcess.prototype.apply = apply;
    await manager.stopAll();
  }
});

// R2: Watch walks the provider's routes in order; a route whose tunnel is
// refused is passed over for the next, with Android's status lines, and a
// walk that finds none fails without ever going direct.
test('the startup walk tries the next route when one fails, and reports each status line', { skip: !built && 'npm run build:sidecar first' }, async () => {
  const dead = await upstream(502), route = await upstream();
  const proxies = [];
  const session = { setProxy: async config => { proxies.push(config); }, closeAllConnections: async () => {} };
  const { manager } = managed(session, [saved(DEAD, 'Tokyo 1', dead.port), saved(ROUTE, 'Tokyo 2', route.port)]);
  try {
    await manager.open();
    await manager.settings([{ id: TWITCH, service: 'twitch', routes: [DEAD, ROUTE] }]);
    const { statuses, progress } = progressOf();
    const scopes = await manager.startup('7/watch', [{ instanceId: TWITCH, service: 'twitch' }], progress, new AbortController().signal);
    assert.equal(scopes.length, 1);
    assert.deepEqual(statuses.map(({ status, final }) => [status, final]), [
      [{ kind: 'trying', ordinal: 1, count: 2, route: { kind: 'imported', title: 'Tokyo 1' } }, false],
      [{ kind: 'trying', ordinal: 2, count: 2, route: { kind: 'imported', title: 'Tokyo 2' } }, false],
      [{ kind: 'using', route: { kind: 'imported', title: 'Tokyo 2' } }, true]]);
    assert.ok(dead.seen.includes('CONNECT owned-twitch.localhost:443 HTTP/1.1'));
    // A page's Connection hears the provider's latest walk and its instance.
    const walked = manager.walkStatuses();
    assert.equal(walked.abema, null);
    assert.deepEqual({ instanceId: walked.twitch.instanceId, status: walked.twitch.status }, { instanceId: TWITCH, status: statuses.at(-1).status });
    assert.equal(await manager.ready('twitch'), true);
    const { auth, port } = await dispatcherAuth(manager, proxies);
    const before = dead.seen.length;
    assert.equal((await connect(port, 'owned-twitch.localhost:443', auth)).status, 200);
    assert.equal(dead.seen.length, before);
    // The refused route's sidecar does not outlive its attempt.
    await until(() => children('route-sidecar').length === 1);

    // No working route: the walk fails, nothing goes direct, and the run's
    // feed names the route that could not be prepared.
    route.answer = 502;
    manager.release('7/');
    await manager.settings([{ id: TWITCH, service: 'twitch', routes: [ROUTE, DEAD] }]);
    const failed = progressOf();
    const none = await manager.startup('7/again', [{ instanceId: TWITCH, service: 'twitch' }], failed.progress, new AbortController().signal);
    assert.equal(failed.statuses.at(-1).status.kind, 'allFailed');
    assert.ok(manager.walkStatuses().twitch.progress > walked.twitch.progress);
    assert.deepEqual(manager.walkStatuses().twitch.status, { kind: 'allFailed' });
    const { log, sink } = viewer(manager);
    const run = manager.play('7/', '7/again', [{ feed: 0, instanceId: TWITCH, service: 'twitch' }], sink);
    assert.ok(none && run);
    assert.deepEqual(log.effects, [{ kind: 'failFeeds', feeds: [0], failure: { ...failure('routeFailed'), routes: [{ kind: 'imported', title: 'Tokyo 1' }], startup: 'transport' } }]);
    // The provider keeps its last route; nothing goes direct.
    assert.notEqual((await connect(port, 'owned-twitch.localhost:443', auth)).status, 200);

    // Stop during startup cancels the walk.
    const controller = new AbortController();
    const cancelled = manager.startup('7/stop', [{ instanceId: TWITCH, service: 'twitch' }], () => controller.abort(), controller.signal);
    assert.equal(await cancelled, undefined);
  } finally {
    await manager.stopAll();
    assert.deepEqual([...children('route-dispatcher'), ...children('route-sidecar')], []);
    dead.close(); route.close();
  }
});

// R7–R10 (#271): a playing feed whose route dies spends its retry burst on
// that route, then moves to the next working route with the engine's notices.
test('a route that dies during playback moves its feeds to the next route after the retry burst', { skip: !built && 'npm run build:sidecar first', timeout: 60000 }, async () => {
  const route = await upstream(), other = await upstream();
  const proxies = [];
  const session = { setProxy: async config => { proxies.push(config); }, closeAllConnections: async () => {} };
  const { manager } = managed(session, [saved(ROUTE, 'Tokyo 1', route.port), saved(OTHER, 'Tokyo 2', other.port)]);
  try {
    await manager.open();
    await manager.settings([{ id: TWITCH, service: 'twitch', routes: [ROUTE, OTHER] }]);
    await manager.startup('7/w', [{ instanceId: TWITCH, service: 'twitch' }], () => {}, new AbortController().signal);
    const { log, sink, event } = viewer(manager);
    const run = manager.play('7/', '7/w', [{ feed: 0, instanceId: TWITCH, service: 'twitch' }], sink);
    assert.ok(event(run, { kind: 'feedReady', feed: 0 }));
    assert.deepEqual(log.feeds.get(0), { feed: 0, status: { kind: 'route', route: { kind: 'imported', title: 'Tokyo 1' } }, pane: null, moving: false, recovery: { attempt: null, pending: false, exhausted: false } });
    // Another window cannot send this run's events.
    assert.equal(manager.event('8/', run, { kind: 'feedReady', feed: 0 }), false);

    assert.equal(await manager.ready('twitch'), true);
    assert.equal(manager.blocks('https://owned-twitch.localhost/'), false);
    const { auth, port } = await dispatcherAuth(manager, proxies);
    process.kill(children('route-sidecar')[0], 'SIGKILL');
    await until(async () => (await connect(port, 'owned-twitch.localhost:443', auth)).status === 503);
    // Each failure follows a refused request, the route's transport evidence;
    // the first, the feed's observed playback.
    const playing = { activity: 'ready', playing: true, playWhenReady: true, error: false, clockMs: 0, liveClock: true };
    const fail = played => {
      manager.blocks('https://owned-twitch.localhost/x');
      if (played) event(run, { kind: 'feedObserved', feed: 0, sample: playing, blocked: false });
      event(run, { kind: 'feedFailed', feed: 0, failure: failure(), waiting: false, retryable: true, live: true });
    };
    fail(true);
    for (let attempt = 1; attempt <= 3; attempt++) {
      await until(() => log.effects.filter(effect => effect.kind === 'retryFeeds' && effect.retry === 'automatic').length === attempt, 15000);
      // The pane names each automatic attempt (Android's "attempt N of 3").
      assert.deepEqual(log.feeds.get(0).recovery, { attempt, pending: false, exhausted: false });
      fail(false);
    }
    await until(() => log.effects.some(effect => effect.kind === 'retireFeeds'));
    const retire = log.effects.find(effect => effect.kind === 'retireFeeds');
    assert.deepEqual(log.feeds.get(0).pane, { kind: 'trying', from: { kind: 'imported', title: 'Tokyo 1' }, trying: null });
    assert.equal(log.feeds.get(0).moving, true);
    event(run, { kind: 'feedsRetired', switch: retire.switch, confirmed: true });
    await until(() => log.effects.some(effect => effect.kind === 'retryFeeds' && effect.retry === 'routeSwitched'));
    assert.deepEqual(log.feeds.get(0).pane, { kind: 'trying', from: { kind: 'imported', title: 'Tokyo 1' }, trying: { kind: 'imported', title: 'Tokyo 2' } });
    assert.deepEqual(log.feeds.get(0).status, { kind: 'trying', route: { kind: 'imported', title: 'Tokyo 2' } });
    assert.equal(await manager.ready('twitch'), true);
    event(run, { kind: 'feedReady', feed: 0 });
    await until(() => log.effects.some(effect => effect.kind === 'notice'));
    assert.deepEqual(log.effects.at(-1), { kind: 'notice', notice: { kind: 'nowUsing', route: { kind: 'imported', title: 'Tokyo 2' } } });
    assert.deepEqual(log.feeds.get(0), { feed: 0, status: { kind: 'route', route: { kind: 'imported', title: 'Tokyo 2' } }, pane: null, moving: false, recovery: { attempt: null, pending: false, exhausted: false } });
    assert.equal((await connect(port, 'owned-twitch.localhost:443', auth)).status, 200);
    assert.equal(other.seen.at(-1), 'CONNECT owned-twitch.localhost:443 HTTP/1.1');
  } finally {
    await manager.stopAll();
    assert.deepEqual([...children('route-dispatcher'), ...children('route-sidecar')], []);
    route.close(); other.close();
  }
});

// R12 (user decisions 2026-12-03): a settings change during playback.
test('settings changes during playback: an edited or removed route reconnects, a removed provider or stream stops', { skip: !built && 'npm run build:sidecar first', timeout: 60000 }, async () => {
  const route = await upstream(), other = await upstream(), edited = await upstream();
  const session = { setProxy: async () => {}, closeAllConnections: async () => {} };
  const { manager, state } = managed(session, [saved(ROUTE, 'Tokyo 1', route.port), saved(OTHER, 'Tokyo 2', other.port)]);
  const watch = async (key, settings) => {
    await manager.settings(settings);
    await manager.startup(key, [{ instanceId: TWITCH, service: 'twitch' }], () => {}, new AbortController().signal);
    const view = viewer(manager);
    const run = manager.play('7/', key, [{ feed: 0, instanceId: TWITCH, service: 'twitch' }], view.sink);
    view.event(run, { kind: 'feedReady', feed: 0 });
    return { ...view, run };
  };
  const retired = async ({ log, event, run }) => {
    await until(() => log.effects.some(effect => effect.kind === 'retireFeeds'));
    event(run, { kind: 'feedsRetired', switch: log.effects.find(effect => effect.kind === 'retireFeeds').switch, confirmed: true });
  };
  try {
    await manager.open();
    const instances = [{ id: TWITCH, service: 'twitch', routes: [ROUTE, OTHER] }];
    // Another route added, the list reordered: the playing route stays.
    let playing = await watch('7/a', instances);
    await manager.settings([{ id: TWITCH, service: 'twitch', routes: [OTHER, ROUTE, 'system'] }]);
    assert.deepEqual(playing.log.effects, []);
    assert.deepEqual(manager.current().twitch.route, ROUTE);

    // The playing route taken off the list: walk the current routes.
    await manager.settings([{ id: TWITCH, service: 'twitch', routes: [OTHER] }]);
    await retired(playing);
    await until(() => playing.log.effects.some(effect => effect.kind === 'retryFeeds' && effect.retry === 'routeSwitched'));
    assert.deepEqual(playing.log.feeds.get(0).pane, { kind: 'routeRemoved', route: { kind: 'imported', title: 'Tokyo 1' }, trying: { kind: 'imported', title: 'Tokyo 2' } });
    assert.equal(await manager.ready('twitch'), true);
    assert.deepEqual(manager.current().twitch.route, OTHER);
    manager.stopPlayback('7/', playing.run);

    // The playing route edited: the edited route is tried first.
    playing = await watch('7/b', instances);
    assert.deepEqual(manager.current().twitch.route, ROUTE);
    state.saved = [saved(ROUTE, 'Tokyo 1', edited.port), saved(OTHER, 'Tokyo 2', other.port)];
    await manager.refresh();
    await until(() => playing.log.effects.some(effect => effect.kind === 'retireFeeds'));
    assert.deepEqual(playing.log.feeds.get(0).pane, { kind: 'routeChanged', route: { kind: 'imported', title: 'Tokyo 1' } });
    await retired(playing);
    await until(() => playing.log.effects.some(effect => effect.kind === 'retryFeeds' && effect.retry === 'routeSwitched'));
    assert.equal(await manager.ready('twitch'), true);
    assert.deepEqual(manager.current().twitch.route, ROUTE);
    assert.deepEqual(edited.seen, ['CONNECT owned-twitch.localhost:443 HTTP/1.1']);
    manager.stopPlayback('7/', playing.run);

    // The playing route's profile deleted, with no other route: no route is
    // working, and the System network is never tried.
    playing = await watch('7/c', [{ id: TWITCH, service: 'twitch', routes: [ROUTE] }]);
    state.saved = [saved(OTHER, 'Tokyo 2', other.port)];
    await manager.refresh();
    await retired(playing);
    await until(() => playing.log.effects.some(effect => effect.kind === 'failFeeds' && effect.failure.reason === 'routesExhausted'));
    assert.deepEqual(playing.log.effects.at(-1).failure.routes, [{ kind: 'imported', title: 'Tokyo 1' }]);
    assert.equal(manager.blocks('https://owned-twitch.localhost/'), true);
    manager.stopPlayback('7/', playing.run);

    // A removed stream, then a removed provider, stop their feeds.
    state.saved = [saved(ROUTE, 'Tokyo 1', route.port)];
    playing = await watch('7/d', [{ id: TWITCH, service: 'twitch', routes: [ROUTE] }]);
    playing.event(playing.run, { kind: 'streamRemoved', feed: 0 });
    assert.deepEqual(playing.log.effects.at(-1), { kind: 'failFeeds', feeds: [0], failure: failure('streamRemoved') });
    manager.stopPlayback('7/', playing.run);
    playing = await watch('7/e', [{ id: TWITCH, service: 'twitch', routes: [ROUTE] }]);
    await manager.settings([]);
    assert.deepEqual(playing.log.effects.at(-1), { kind: 'failFeeds', feeds: [0], failure: failure('providerRemoved') });
  } finally {
    await manager.stopAll();
    assert.deepEqual([...children('route-dispatcher'), ...children('route-sidecar')], []);
    route.close(); other.close(); edited.close();
  }
});

// R4: an account or catalog operation is bound to its instance's route; any
// change to that instance's routes refuses it for good, and the next
// operation binds again.
test('bindings fail closed when the instance\'s routes change, and the next operation binds again', { skip: !built && 'npm run build:sidecar first' }, async () => {
  const route = await upstream();
  const session = { setProxy: async () => {}, closeAllConnections: async () => {} };
  const { manager } = managed(session, [saved(ROUTE, 'Tokyo 1', route.port)]);
  try {
    await manager.open();
    await manager.settings([{ id: TWITCH, service: 'twitch', routes: [ROUTE] }]);
    const binding = await manager.bind('7/', TWITCH, 'twitch');
    assert.ok(binding);
    assert.equal(await manager.check('7/', binding), true);
    assert.equal(await manager.check('8/', binding), false);
    assert.equal(await manager.bind('7/', ABEMA, 'twitch'), undefined);
    await manager.settings([{ id: TWITCH, service: 'twitch', routes: [ROUTE, 'system'] }]);
    assert.equal(await manager.check('7/', binding), false);
    // Even when the old list returns.
    await manager.settings([{ id: TWITCH, service: 'twitch', routes: [ROUTE] }]);
    assert.equal(await manager.check('7/', binding), false);
    const again = await manager.bind('7/', TWITCH, 'twitch');
    assert.ok(again && again !== binding);
    assert.equal(await manager.check('7/', again), true);
    // A window's bindings end with it.
    manager.release('7/');
    assert.equal(await manager.check('7/', again), false);
  } finally {
    await manager.stopAll();
    route.close();
  }
});

// A paused viewer switches only when it resumes (R12); meanwhile a playing
// System network that was taken off the provider's routes carries nothing.
test('a removed System network stops carrying its provider at once, even while a paused viewer holds it', { skip: !built && 'npm run build:sidecar first' }, async () => {
  const route = await upstream();
  const session = { setProxy: async () => {}, closeAllConnections: async () => {} };
  const { manager } = managed(session, [saved(ROUTE, 'Tokyo 1', route.port)]);
  try {
    await manager.open();
    await manager.settings([{ id: TWITCH, service: 'twitch', routes: ['system', ROUTE] }]);
    await manager.startup('7/w', [{ instanceId: TWITCH, service: 'twitch' }], () => {}, new AbortController().signal);
    const { log, sink, event } = viewer(manager);
    const run = manager.play('7/', '7/w', [{ feed: 0, instanceId: TWITCH, service: 'twitch' }], sink);
    event(run, { kind: 'feedReady', feed: 0 });
    assert.equal(await manager.ready('twitch'), true);
    assert.equal(manager.blocks('https://owned-twitch.localhost/'), false);
    event(run, { kind: 'paused', paused: true });
    await manager.settings([{ id: TWITCH, service: 'twitch', routes: [ROUTE] }]);
    assert.equal(manager.blocks('https://owned-twitch.localhost/'), true);
    assert.deepEqual(log.effects, []);
    // Resumed, it switches to the route that is configured.
    event(run, { kind: 'paused', paused: false });
    await until(() => log.effects.some(effect => effect.kind === 'retireFeeds'));
  } finally {
    await manager.stopAll();
    route.close();
  }
});

// A route the engine stops (here the one a settings change moved playback
// off) is reported stopping until its sidecar has exited, so the picker
// keeps Watch back as Android's does ("The previous route is still
// stopping"), and pages hear when that starts and ends.
test('a stopped route is reported stopping until its sidecar exits', { skip: !built && 'npm run build:sidecar first', timeout: 60000 }, async () => {
  const route = await upstream(), other = await upstream();
  const session = { setProxy: async () => {}, closeAllConnections: async () => {} };
  const { manager } = managed(session, [saved(ROUTE, 'Tokyo 1', route.port), saved(OTHER, 'Tokyo 2', other.port)]);
  try {
    await manager.open();
    await manager.settings([{ id: TWITCH, service: 'twitch', routes: [ROUTE, OTHER] }]);
    await manager.startup('7/w', [{ instanceId: TWITCH, service: 'twitch' }], () => {}, new AbortController().signal);
    const { log, sink, event } = viewer(manager);
    const run = manager.play('7/', '7/w', [{ feed: 0, instanceId: TWITCH, service: 'twitch' }], sink);
    event(run, { kind: 'feedReady', feed: 0 });
    assert.equal(await manager.ready('twitch'), true);
    assert.equal(manager.routesStopping(), false);
    const seen = [false];
    manager.subscribe(() => { if (seen.at(-1) !== manager.routesStopping()) seen.push(manager.routesStopping()); });
    await manager.settings([{ id: TWITCH, service: 'twitch', routes: [OTHER] }]);
    await until(() => log.effects.some(effect => effect.kind === 'retireFeeds'));
    event(run, { kind: 'feedsRetired', switch: log.effects.find(effect => effect.kind === 'retireFeeds').switch, confirmed: true });
    await until(() => log.effects.some(effect => effect.kind === 'retryFeeds' && effect.retry === 'routeSwitched'));
    await until(() => !manager.routesStopping());
    assert.deepEqual(seen, [false, true, false]);
    assert.equal(children('route-sidecar').length, 1);
    manager.stopPlayback('7/', run);
  } finally {
    await manager.stopAll();
    route.close(); other.close();
  }
});

// A route whose sidecar has not stopped within the core's cleanup timeout
// leaves route cleanup unconfirmed (Android's ROUTE_CLEANUP_UNCONFIRMED), and
// pages hear it. It stays unconfirmed once the sidecar exits; only a restart
// clears it.
test('a route stop that outlasts the cleanup timeout stays unconfirmed', { skip: !built && 'npm run build:sidecar first', timeout: 60000 }, async () => {
  const route = await upstream(), other = await upstream();
  const session = { setProxy: async () => {}, closeAllConnections: async () => {} };
  const quick = new Proxy(core, { get: (target, key) => key === 'cleanupRecoveryPolicy' ? () => ({ timeoutMs: 200 }) : target[key] });
  const { manager } = managed(session, [saved(ROUTE, 'Tokyo 1', route.port), saved(OTHER, 'Tokyo 2', other.port)], { core: quick });
  // The next sidecar stop waits until the test lets it finish.
  const stop = RouteProcess.prototype.stop;
  let hold = false, release;
  RouteProcess.prototype.stop = function () {
    if (!hold) return stop.call(this);
    hold = false;
    return new Promise(resolve => { release = () => stop.call(this).then(resolve); });
  };
  try {
    await manager.open();
    await manager.settings([{ id: TWITCH, service: 'twitch', routes: [ROUTE, OTHER] }]);
    await manager.startup('7/w', [{ instanceId: TWITCH, service: 'twitch' }], () => {}, new AbortController().signal);
    const { log, sink, event } = viewer(manager);
    const run = manager.play('7/', '7/w', [{ feed: 0, instanceId: TWITCH, service: 'twitch' }], sink);
    event(run, { kind: 'feedReady', feed: 0 });
    assert.equal(await manager.ready('twitch'), true);
    let heard = 0;
    manager.subscribe(() => { if (manager.routeCleanupUnconfirmed()) heard++; });
    hold = true;
    await manager.settings([{ id: TWITCH, service: 'twitch', routes: [OTHER] }]);
    await until(() => log.effects.some(effect => effect.kind === 'retireFeeds'));
    event(run, { kind: 'feedsRetired', switch: log.effects.find(effect => effect.kind === 'retireFeeds').switch, confirmed: true });
    await until(() => manager.routeCleanupUnconfirmed());
    assert.ok(heard > 0);
    assert.equal(manager.routesStopping(), true);
    // A late exit is not a receipt.
    release(); release = undefined;
    await until(() => !manager.routesStopping());
    assert.equal(manager.routeCleanupUnconfirmed(), true);
    manager.stopPlayback('7/', run);
  } finally {
    RouteProcess.prototype.stop = stop;
    release?.();
    await manager.stopAll();
    route.close(); other.close();
  }
});

// A playback route whose sidecar died and was started again by a walk is
// still playback's: its stop holds Watch back.
test('a playback route started again after its sidecar died still holds Watch back while it stops', { skip: !built && 'npm run build:sidecar first', timeout: 60000 }, async () => {
  const route = await upstream(), other = await upstream();
  const session = { setProxy: async () => {}, closeAllConnections: async () => {} };
  const { manager } = managed(session, [saved(ROUTE, 'Tokyo 1', route.port), saved(OTHER, 'Tokyo 2', other.port)]);
  try {
    await manager.open();
    await manager.settings([{ id: TWITCH, service: 'twitch', routes: [ROUTE, OTHER] }]);
    await manager.startup('7/w', [{ instanceId: TWITCH, service: 'twitch' }], () => {}, new AbortController().signal);
    const { log, sink, event } = viewer(manager);
    const run = manager.play('7/', '7/w', [{ feed: 0, instanceId: TWITCH, service: 'twitch' }], sink);
    event(run, { kind: 'feedReady', feed: 0 });
    assert.equal(await manager.ready('twitch'), true);
    const first = children('route-sidecar')[0];
    process.kill(first, 'SIGKILL');
    const [key] = [...manager.transports.keys()];
    await until(() => manager.transports.get(key).state === 'failed');
    // A walk's attempt on the same route (here a recovery walk's, called
    // directly) replaces the failed transport and starts its sidecar again.
    assert.equal(await manager.transport(key).started, true);
    assert.notEqual(children('route-sidecar')[0], first);
    let stopping = false;
    manager.subscribe(() => { stopping ||= manager.routesStopping(); });
    await manager.settings([{ id: TWITCH, service: 'twitch', routes: [OTHER] }]);
    await until(() => log.effects.some(effect => effect.kind === 'retireFeeds'));
    event(run, { kind: 'feedsRetired', switch: log.effects.find(effect => effect.kind === 'retireFeeds').switch, confirmed: true });
    await until(() => log.effects.some(effect => effect.kind === 'retryFeeds' && effect.retry === 'routeSwitched'));
    await until(() => !manager.routesStopping());
    assert.equal(stopping, true);
    manager.stopPlayback('7/', run);
  } finally {
    await manager.stopAll();
    route.close(); other.close();
  }
});

// A route only a walk used is not playback's: its stop does not hold Watch
// back, as on Android, and another route's start does not wait for it.
test('a route a walk passed over stops without holding Watch or the next route back', { skip: !built && 'npm run build:sidecar first', timeout: 60000 }, async () => {
  const dead = await upstream(502), route = await upstream();
  const session = { setProxy: async () => {}, closeAllConnections: async () => {} };
  const { manager } = managed(session, [saved(DEAD, 'Tokyo 1', dead.port), saved(ROUTE, 'Tokyo 2', route.port)]);
  // The first sidecar stop (the refused route's) waits until the test lets it finish.
  const stop = RouteProcess.prototype.stop;
  let held = false, release;
  RouteProcess.prototype.stop = function () {
    if (held) return stop.call(this);
    held = true;
    return new Promise(resolve => { release = () => stop.call(this).then(resolve); });
  };
  try {
    await manager.open();
    await manager.settings([{ id: TWITCH, service: 'twitch', routes: [DEAD, ROUTE] }]);
    let stopping = false;
    manager.subscribe(() => { stopping ||= manager.routesStopping(); });
    const scopes = await manager.startup('7/watch', [{ instanceId: TWITCH, service: 'twitch' }], () => {}, new AbortController().signal);
    assert.equal(scopes.length, 1);
    assert.equal(await manager.ready('twitch'), true);
    assert.ok(release, 'the refused route is still stopping');
    assert.equal(stopping, false);
    assert.equal(manager.routesStopping(), false);
    release(); release = undefined;
    await until(() => children('route-sidecar').length === 1);
  } finally {
    RouteProcess.prototype.stop = stop;
    release?.();
    await manager.stopAll();
    dead.close(); route.close();
  }
});

// A released sidecar still stopping keeps the manager active, so quitting
// stops it rather than leaving it to be killed at exit.
test('a sidecar still stopping keeps the manager active', { skip: !built && 'npm run build:sidecar first', timeout: 60000 }, async () => {
  const dead = await upstream(502), route = await upstream();
  const session = { setProxy: async () => {}, closeAllConnections: async () => {} };
  // No dispatcher, so only route sidecars can keep the manager active.
  const { manager } = managed(session, [saved(DEAD, 'Tokyo 1', dead.port), saved(ROUTE, 'Tokyo 2', route.port)],
    { paths: { dispatcher: () => join(build, 'missing-dispatcher'), sidecar: paths.sidecar } });
  const stop = RouteProcess.prototype.stop;
  let held = false, release;
  RouteProcess.prototype.stop = function () {
    if (held) return stop.call(this);
    held = true;
    return new Promise(resolve => { release = () => stop.call(this).then(resolve); });
  };
  try {
    await manager.open();
    await manager.settings([{ id: TWITCH, service: 'twitch', routes: [DEAD, ROUTE] }]);
    await manager.startup('7/watch', [{ instanceId: TWITCH, service: 'twitch' }], () => {}, new AbortController().signal);
    // The window goes away and the provider's routes are removed, so its
    // route stops too; the refused route is still stopping.
    manager.release('7/');
    await manager.settings([]);
    await until(() => release && children('route-sidecar').length === 1 && manager.transports.size === 0);
    assert.equal(manager.active, true);
    release(); release = undefined;
    await until(() => !manager.active);
  } finally {
    RouteProcess.prototype.stop = stop;
    release?.();
    await manager.stopAll();
    dead.close(); route.close();
  }
});

// The cleanup timeout runs from the stop itself: a playback route stopped
// while its sidecar is still starting (here slower than the timeout) waits
// for that start first, and the wait does not count against the timeout.
test('a route stop waiting for its sidecar to start does not count against the cleanup timeout', { skip: !built && 'npm run build:sidecar first', timeout: 60000 }, async () => {
  const route = await upstream();
  const session = { setProxy: async () => {}, closeAllConnections: async () => {} };
  const quick = new Proxy(core, { get: (target, key) => key === 'cleanupRecoveryPolicy' ? () => ({ timeoutMs: 200 }) : target[key] });
  const { manager } = managed(session, [saved(ROUTE, 'Tokyo 1', route.port)], { core: quick });
  const start = RouteProcess.start;
  RouteProcess.start = async function (...args) {
    await new Promise(resolve => setTimeout(resolve, 1000));
    return start.apply(this, args);
  };
  try {
    await manager.open();
    // No instance walks the route; the saved routes are read.
    await manager.settings([]);
    // The engine's StartRoute and StopRoute for the route, called directly
    // while its sidecar is still starting.
    const key = manager.saved.get(ROUTE).key;
    manager.startRoute(key);
    const transport = manager.transports.get(key);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(transport.state, 'starting');
    let stopped = false;
    manager.subscribe(() => { stopped ||= manager.routesStopping(); });
    manager.stopRoute(key);
    await until(() => stopped && !manager.routesStopping());
    // The start, already running, stops its own sidecar once it finds the
    // route released.
    assert.equal(await transport.started, false);
    await until(() => children('route-sidecar').length === 0);
    assert.equal(manager.routeCleanupUnconfirmed(), false);
  } finally {
    RouteProcess.start = start;
    await manager.stopAll();
    route.close();
  }
});

// A page's provider read that failed gets its request's network error as
// transport evidence (D6), never its URL. Route-unavailability evidence walks
// on from the instance's next route, as Android's walk does; after the last
// route the walk is exhausted.
test('a failed read\'s network error is its evidence, and an unavailable route walks on to the next, then exhausts', { skip: !built && 'npm run build:sidecar first' }, async () => {
  const first = await upstream(), second = await upstream();
  const session = { setProxy: async () => {}, closeAllConnections: async () => {} };
  const { manager } = managed(session, [saved(ROUTE, 'Tokyo 1', first.port), saved(OTHER, 'Tokyo 2', second.port)]);
  try {
    await manager.open();
    await manager.settings([{ id: TWITCH, service: 'twitch', routes: [ROUTE, OTHER] }]);
    assert.equal(await manager.ready('twitch'), true);
    assert.equal(manager.current().twitch.route, ROUTE);

    // Each provider's own errors since the read began; none waits briefly, then is null.
    const since = Date.now();
    manager.observeError('https://owned-twitch.localhost/oauth2/validate?token=x', 'net::ERR_NAME_NOT_RESOLVED');
    manager.observeError('https://example.com/', 'net::ERR_CONNECTION_REFUSED');
    assert.deepEqual(await manager.readEvidence('twitch', since), { failure: 'dns', phase: 'dns', localCancellation: false });
    assert.equal(await manager.readEvidence('abema', since), null);
    assert.equal(await manager.readEvidence('twitch', Date.now() + 1000), null);
    // An error heard just after the page's question still answers it.
    const later = Date.now(), waiting = manager.readEvidence('twitch', later);
    setTimeout(() => manager.observeError('https://owned-twitch.localhost/x', 'net::ERR_CONNECTION_REFUSED'), 50);
    assert.deepEqual(await waiting, { failure: 'connect', phase: 'connect', localCancellation: false });

    // Only the route that carries the provider, for an instance of it.
    assert.equal(manager.advance(TWITCH, 'twitch', 2), false);
    assert.equal(manager.advance(ABEMA, 'twitch', 1), false);
    // Route 1 of 2 was unavailable: the walk tries route 2 and uses it.
    const before = manager.walkStatuses().twitch.progress;
    assert.equal(manager.advance(TWITCH, 'twitch', 1), true);
    await until(() => manager.current().twitch?.route === OTHER);
    assert.equal(manager.walkStatuses().twitch.instanceId, TWITCH);
    assert.ok(manager.walkStatuses().twitch.progress > before);
    assert.deepEqual(manager.walkStatuses().twitch.status, { kind: 'using', route: { kind: 'imported', title: 'Tokyo 2' } });
    assert.ok(second.seen.includes('CONNECT owned-twitch.localhost:443 HTTP/1.1'));
    // The last route was unavailable: every configured route failed.
    assert.equal(manager.advance(TWITCH, 'twitch', 2), true);
    await until(() => manager.walkStatuses().twitch.status.kind === 'allFailed');
  } finally {
    await manager.stopAll();
    first.close(); second.close();
  }
});
