// The diagnostics file (#1206): Android's logcat lines, formatted and
// redacted by the shared core, in a size-bounded, rotated file under the
// profile's logs directory. The bridge takes only structured events from the
// app's top frame, never a free-text line, and nothing secret reaches the file.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadCore } from '../dist/core.js';
import { APP_ENTRY } from '../dist/policy.js';
import { DIAGNOSTIC_CHANNELS, DIAGNOSTIC_LOG_FILE, DiagnosticLog, installDiagnosticIpc } from '../dist/diagnostic-log.js';
import { diagnosticFields, routeDiagnosticFields, routeProgressFields } from '../dist/shared/diagnostic-fields.js';

const core = loadCore();
const directory = () => join(mkdtempSync(join(tmpdir(), 'tachiai-diagnostics-')), 'logs');
const read = log => existsSync(log.path) ? readFileSync(log.path, 'utf8') : '';
const at = () => new Date(Date.UTC(2026, 11, 6, 1, 2, 3, 4));

// Secret-shaped values: URLs with and without queries, tokens, keys, cookies,
// account identifiers, a password, a license payload and frame-derived text.
const SECRETS = [
  'https://media.example.test/live/playlist.m3u8?token=CANARY1',
  'https://media.example.test/CANARY2/segment.mp4',
  'CANARY3.example.test',
  'eyJhbGciOiJIUzI1NiJ9.eyJDQU5BUlkiOjF9.CANARY4sig',
  'canary5k8x2m4p9q7r1s3t5v6w0y2z4a',
  'xcanarysixtokenqwertyuiopasdfghjk',
  'CANARY7ABCDEF0123456789ABCDEF0123',
  'session=CANARY8; Path=/; HttpOnly',
  'CANARY900-1234-4abc-8def-0123456789ab',
  'hunter2 CANARY10!',
  'CANARY11AAAAAQAAAAEAAAAB+/w==',
  '横綱CANARY12',
  'xCANARYaBcDeFgHiJkLmN13',
  'Bearer CANARY14',
];
const KEYS = ['provider', 'kind', 'slot', 'phase', 'stage', 'helper', 'startup', 'manifest', 'license', 'media', 'event', 'state', 'outcome',
  'failure', 'reason', 'category', 'status', 'read', 'source', 'routeSwitch', 'process', 'autoRecovery', 'worker'];

test('a line is the time, Android\'s tag and the core\'s fields', () => {
  const log = new DiagnosticLog(directory(), core, { now: at });
  try {
    log.record('twitchPlayback', diagnosticFields([['kind', 'live'], ['phase', 'ACCESS'], ['http', 200]]));
    log.record('abemaPlayback', diagnosticFields([['kind', 'replay'], ['helper', 'FAILED'], ['phase', 'program'], ['http', 403],
      ['failure', 'http-rejected'], ['category', undefined]]));
    log.record('viewer', diagnosticFields([['slot', 'A'], ['provider', 'abema'], ['event', 'READY'], ['attempt', 1]]));
    assert.equal(read(log), [
      '2026-12-06T01:02:03.004Z TachiaiPrototypeTwitch kind=LIVE phase=ACCESS http=200',
      '2026-12-06T01:02:03.004Z TachiaiCachedAbema kind=REPLAY helper=FAILED phase=PROGRAM http=403 failure=HTTP_REJECTED',
      '2026-12-06T01:02:03.004Z TachiaiPrototype slot=A provider=ABEMA event=READY attempt=1',
      ''].join('\n'));
    if (process.platform !== 'win32') {
      assert.equal(statSync(log.path).mode & 0o777, 0o600);
      assert.equal(statSync(log.directory).mode & 0o777, 0o700);
    }
  } finally { rmSync(join(log.directory, '..'), { recursive: true, force: true }); }
});

test('secret-shaped values never reach the file, under any key', () => {
  const log = new DiagnosticLog(directory(), core, { now: at });
  try {
    for (const tag of ['viewer', 'abemaPlayback', 'twitchPlayback', 'abemaAccount', 'twitchAccount', 'catalog', 'routeEngine'])
      for (const key of KEYS) for (const secret of SECRETS) log.record(tag, diagnosticFields([[key, secret]]));
    // Numbers that are not of their key's range, and a name under a number's key.
    log.record('abemaAccount', diagnosticFields([['http', 1234567890], ['route', 99999], ['elapsedMs', -5], ['count', 'CANARY15']]));
    // The route engine's own diagnostics name ordinals, never routes.
    log.record('viewer', routeDiagnosticFields(core, { end: 'switched', fromOrdinal: 1, toOrdinal: 2, feeds: [0, 1],
      reason: { kind: 'feed', reason: 'networkFailed' }, startup: null }));
    log.record('routeEngine', routeProgressFields('abema', { phase: 'trying', ordinal: 2, count: 3,
      route: { kind: 'imported', title: 'CANARY16 Tokyo' }, failure: 'transport', exhausted: false }));
    const text = read(log);
    assert.ok(text.length > 0);
    assert.ok(!/canary/i.test(text), 'no secret value');
    assert.ok(!/Tokyo|https?:|[?=;/@]{2}|=[^ \n]*[?/:@.;]/.test(text), 'no URL, host, path or cookie');
    for (const line of text.trimEnd().split('\n')) assert.match(line, /^\S+Z Tachiai\w+( [a-zA-Z]+=[A-Za-z0-9_]+)*$/);
    assert.match(text, /TachiaiPrototype routeSwitch=SWITCHED from=1 to=2 slots=A_B reason=NETWORK_FAILED\n/);
    assert.match(text, /TachiaiRouteEngine provider=ABEMA phase=TRYING route=2 count=3 failure=TRANSPORT\n/);
    assert.match(text, /TachiaiAbemaAccount http=REDACTED route=REDACTED elapsedMs=REDACTED count=REDACTED\n/);
  } finally { rmSync(join(log.directory, '..'), { recursive: true, force: true }); }
});

test('the file stays bounded: it rotates and keeps two older files', () => {
  const log = new DiagnosticLog(directory(), core, { maxBytes: 400 });
  try {
    for (let index = 0; index < 100; index++) log.record('viewer', diagnosticFields([['event', 'READY'], ['count', index]]));
    const files = readdirSync(log.directory).sort();
    assert.deepEqual(files, ['diagnostics.1.log', 'diagnostics.2.log', DIAGNOSTIC_LOG_FILE]);
    for (const file of files) assert.ok(statSync(join(log.directory, file)).size <= 400, file);
    assert.match(read(log), /count=99\n$/);
    // A new log over the same directory continues the same file's size.
    const again = new DiagnosticLog(log.directory, core, { maxBytes: 400 });
    for (let index = 0; index < 20; index++) again.record('viewer', diagnosticFields([['event', 'READY'], ['count', index]]));
    for (const file of readdirSync(log.directory)) assert.ok(statSync(join(log.directory, file)).size <= 400, file);
    assert.equal(readdirSync(log.directory).length, 3);
  } finally { rmSync(join(log.directory, '..'), { recursive: true, force: true }); }
});

test('writing never throws: an unwritable directory or a refused event is dropped', () => {
  const root = mkdtempSync(join(tmpdir(), 'tachiai-diagnostics-'));
  try {
    const blocked = new DiagnosticLog(join(root, 'missing\0name'), core);
    blocked.record('viewer', diagnosticFields([['event', 'READY']]));
    const log = new DiagnosticLog(join(root, 'logs'), core);
    log.record('unknownTag', []);
    log.record('viewer', [{ key: 'password', value: { kind: 'name', value: 'CANARY' } }]);
    log.record('viewer', 'a free-text line');
    assert.equal(read(log), '');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const frame = (url, top = true, ids = [1, 1]) => ({ url, origin: new URL(url).protocol === 'tachiai:' ? `tachiai://${new URL(url).host}` : new URL(url).origin,
  parent: top ? null : {}, processId: ids[0], routingId: ids[1] });

test('the diagnostics bridge answers only the app window top frame, with a structured event', () => {
  const sender = { mainFrame: { processId: 1, routingId: 1 } }, windows = new Set([sender]), recorded = [];
  const handlers = new Map();
  installDiagnosticIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, windows,
    // As DiagnosticLog.record: a line the core refuses is dropped.
    { record: (tag, fields) => { try { recorded.push(core.diagnosticLine(tag, fields)); } catch {} } }, core.diagnosticPageTags(), core.diagnosticLimits());
  assert.deepEqual([...handlers.keys()], Object.values(DIAGNOSTIC_CHANNELS));
  const record = handlers.get(DIAGNOSTIC_CHANNELS.record), app = { sender, senderFrame: frame(APP_ENTRY) };
  const fields = diagnosticFields([['slot', 'B'], ['failure', 'networkFailed'], ['http', 0]]);
  const name = value => [{ key: 'state', value: { kind: 'name', value } }];
  for (const [event, ...args] of [
    [{ sender, senderFrame: frame('tachiai://abema/harness/abema-app-player.html', false, [2, 5]) }, 'viewer', fields],
    [{ sender, senderFrame: frame(APP_ENTRY, false, [1, 2]) }, 'viewer', fields],
    [{ sender, senderFrame: frame('tachiai://app/harness/index.html') }, 'viewer', fields],
    [{ sender, senderFrame: null }, 'viewer', fields],
    [{ sender: { mainFrame: { processId: 1, routingId: 1 } }, senderFrame: frame(APP_ENTRY) }, 'viewer', fields],
    [app],
    [app, 'viewer'],
    [app, 'viewer', fields, fields],
    [app, 'TachiaiPrototype slot=B failure=CANARY'],
    [app, 'viewer', 'slot=B failure=CANARY'],
    [app, 'unknown', fields],
    [app, 'viewer', [...fields, ...fields, ...fields, ...fields, ...fields, ...fields]],
    [app, 'viewer', [{ key: 'state' }]],
    [app, 'viewer', [{ key: 'state', value: { kind: 'name', value: 'OK' }, extra: 'CANARY' }]],
    [app, 'viewer', [{ key: 'state', value: { kind: 'text', value: 'CANARY' } }]],
    [app, 'viewer', [{ key: 'http', value: { kind: 'number', value: 1.5 } }]],
    [app, 'viewer', [{ key: 'retry', value: { kind: 'flag', value: 'true' } }]],
    [app, 'viewer', name('CANARY'.repeat(20))],
    [app, 'viewer', [null]],
  ]) assert.throws(() => record(event, ...args), /Refused/);
  assert.deepEqual(recorded, []);
  assert.deepEqual(record(app, 'viewer', fields), { ok: true });
  // A well-formed event with an unknown key or a secret value: the core
  // refuses the key and redacts the value.
  assert.deepEqual(record(app, 'viewer', [{ key: 'password', value: { kind: 'name', value: 'OK' } }]), { ok: true });
  assert.deepEqual(record(app, 'viewer', name('https://example.test/?token=CANARY')), { ok: true });
  assert.deepEqual(recorded, ['TachiaiPrototype slot=B failure=NETWORK_FAILED http=0', 'TachiaiPrototype state=REDACTED']);
});
