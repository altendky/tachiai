// ABEMA account connection (#882): the pure sign-in rules, the encrypted
// store and the connection state machine, with synthetic unsigned tokens and
// stand-ins for the window and the route. No real provider is reached.
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ABEMA_EMAIL_FILTER, AbemaAccountError, abemaApprovalNavigationAllowed, abemaApprovalPartition, abemaApprovalRequestAllowed,
  abemaApprovalResourceAllowed, abemaEmailRegistrationId, abemaEmailRequestFromPage, abemaEmailResult, abemaGrantDeviceId, abemaProfileResult,
  abemaTrustedEmailPage, accountJsonContentType, accountJsonObject, decodedAbemaGrant, parseAbemaAccountEmailRegistration,
  parseAbemaAccountProfile, parseAbemaEmailCandidate, strictAccountUtf8, validAbemaInstanceId, APPROVAL_TEXT,
} from '../dist/abema-account-policy.js';
import { readFileSync } from 'node:fs';
import { AbemaAccountStore } from '../dist/abema-account-store.js';
import { AbemaAccounts } from '../dist/abema-account.js';
import { ABEMA_ACCOUNT_CHANNELS, installAbemaAccountIpc } from '../dist/abema-account-ipc.js';
import { APP_ENTRY } from '../dist/policy.js';

const NOW = 1_800_000_000_000;
const USER = 'user_1-A';
const INSTANCE = '0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60';
const segment = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
// A synthetic unsigned JWT; nothing here is a real token.
const jwt = (claims, header = { alg: 'none' }) => `${segment(header)}.${segment(claims)}.c2lnbmF0dXJl`;
const claims = (extra = {}) => ({ sub: USER, exp: NOW / 1000 + 3600, dev: 'device-1', ...extra });
const token = (extra) => jwt(claims(extra));
const refusedWith = category => error => error instanceof AbemaAccountError && error.category === category;
const emailUrl = id => `https://api.p-c3-e.abema-tv.com/v1/users/${id}/email`;

test('strict JSON refuses duplicates, trailing input, relaxed syntax, bad Unicode and excess size or depth', () => {
  const value = accountJsonObject('{"a":1,"b":[true,null,"x\\u00e9"],"c":{"d":-0.5e2},"big":9223372036854775808}', 1000);
  assert.equal(value.get('a'), 1n);
  assert.deepEqual(value.get('b'), [true, null, 'xé']);
  assert.equal(value.get('c').get('d'), -50);
  assert.equal(value.get('big'), 9223372036854775808);
  for (const text of ['{"a":1,"a":2}', '{"a":1} x', '{"a":1,}', "{'a':1}", '{"a":01}', '{"a":1.}', '{"a":+1}', '[1]', '"x"', '{"a":"\\ud800"}',
    '{"a":"\\udc00x"}', '{"a":"\u0001"}', '{"a":"\\x"}', '{"a":NaN}', '{"a":1e999}', '{a:1}', '', '{"a":nul}',
    '{"a":' + '['.repeat(17) + ']'.repeat(17) + '}', `{"a":[${Array(1001).fill(0).join(',')}]}`])
    assert.throws(() => accountJsonObject(text, 100000), refusedWith('REFUSED'), text.slice(0, 40));
  assert.throws(() => accountJsonObject('{"a":"' + 'x'.repeat(100) + '"}', 50), refusedWith('REFUSED'));
  assert.throws(() => accountJsonObject('{"a":"' + 'é'.repeat(30) + '"}', 50), refusedWith('REFUSED'));
  assert.throws(() => accountJsonObject(`{${Array.from({ length: 4097 }, (_, i) => `"k${i}":0`).join(',')}}`, 1_000_000), refusedWith('REFUSED'));
  assert.equal(strictAccountUtf8(Buffer.from('é')), 'é');
  for (const bytes of [[0xc3], [0xc0, 0x80], [0xed, 0xa0, 0x80], [0xff]]) assert.throws(() => strictAccountUtf8(Uint8Array.from(bytes)));
});

test('a grant is the token whose sub is the URL user, with an unexpired exp; the signature is not claimed', () => {
  const value = token();
  assert.deepEqual(decodedAbemaGrant(value, USER, NOW), { userId: USER, bearer: value, expiresAtMs: NOW + 3_600_000 });
  assert.equal(abemaGrantDeviceId(decodedAbemaGrant(value, USER, NOW), NOW), 'device-1');
  assert.throws(() => decodedAbemaGrant(token({ sub: 'other' }), USER, NOW), refusedWith('REFUSED'));
  assert.throws(() => decodedAbemaGrant(token({ exp: NOW / 1000 }), USER, NOW), refusedWith('EXPIRED'));
  assert.throws(() => decodedAbemaGrant(token({ exp: 0 }), USER, NOW), refusedWith('EXPIRED'));
  assert.throws(() => decodedAbemaGrant(token({ exp: 9223372036854775 }), USER, NOW), refusedWith('EXPIRED'));
  for (const bad of [token({ exp: '1900000000' }), token({ exp: 1900000000.5 }), jwt({ exp: NOW / 1000 + 60 }), `${token()}.x`,
    token().split('.').slice(0, 2).join('.'), `${segment({})}..x`, `a.${segment(claims()).slice(0, -1)}!.c`, `a.${'A'.repeat(5)}.c`,
    `a.${Buffer.from([0xff, 0xfe]).toString('base64url')}.c`, `a.${segment('{"sub":"user_1-A","sub":"user_1-A","exp":1900000000}')}.c`,
    `a.${segment('[1]')}.c`, 'x'.repeat(6145), `${token()} `])
    assert.throws(() => decodedAbemaGrant(bad, USER, NOW), refusedWith('REFUSED'), bad.slice(0, 30));
  assert.throws(() => decodedAbemaGrant(value, 'bad id', NOW), refusedWith('REFUSED'));
  assert.throws(() => abemaGrantDeviceId(decodedAbemaGrant(token({ dev: undefined }), USER, NOW), NOW), refusedWith('REFUSED'));
  assert.throws(() => abemaGrantDeviceId(decodedAbemaGrant(token({ dev: 'a b' }), USER, NOW), NOW), refusedWith('REFUSED'));
});

test('only ABEMA\'s own email GET with exactly one Bearer header is a candidate', () => {
  const url = emailUrl(USER), value = token();
  assert.equal(abemaEmailRegistrationId(url), USER);
  assert.deepEqual(parseAbemaEmailCandidate(url, 'GET', { Authorization: `Bearer ${value}` }, NOW), { userId: USER, bearer: value, expiresAtMs: NOW + 3_600_000 });
  assert.ok(parseAbemaEmailCandidate(url, 'GET', { authorization: `bEaReR ${value}`, Accept: '*/*' }, NOW));
  for (const [candidate, method, headers] of [
    [url, 'POST', { Authorization: `Bearer ${value}` }], [url, 'get', { Authorization: `Bearer ${value}` }],
    [url, 'GET', {}], [url, 'GET', { Authorization: `Bearer ${value}`, authorization: `Bearer ${value}` }],
    [url, 'GET', { Authorization: `Basic ${value}` }], [url, 'GET', { Authorization: `Bearer  ${value}` }], [url, 'GET', { Authorization: 'Bearer ' }],
    [url, 'GET', { Authorization: `Bearer ${'x'.repeat(6145)}` }], [url, 'GET', { Authorization: `Bearer ${token({ sub: 'other' })}` }],
    [url, 'GET', { Authorization: `Bearer ${token({ exp: NOW / 1000 - 1 })}` }],
    [`${url}?x=1`, 'GET', { Authorization: `Bearer ${value}` }], [`${url}/`, 'GET', { Authorization: `Bearer ${value}` }],
    [url.replace('/email', ''), 'GET', { Authorization: `Bearer ${value}` }], [url.replace('https:', 'http:'), 'GET', { Authorization: `Bearer ${value}` }],
    [url.replace('api.p-c3-e', 'api.p-c3-x'), 'GET', { Authorization: `Bearer ${value}` }],
    [url.replace('abema-tv.com', 'abema-tv.com:443'), 'GET', { Authorization: `Bearer ${value}` }],
    [emailUrl('a.b'), 'GET', { Authorization: `Bearer ${value}` }], [emailUrl('x'.repeat(257)), 'GET', { Authorization: `Bearer ${value}` }],
  ]) assert.equal(parseAbemaEmailCandidate(candidate, method, headers, NOW), undefined, `${method} ${candidate.slice(-30)} ${Object.keys(headers)}`);
  assert.equal(ABEMA_EMAIL_FILTER, 'https://api.p-c3-e.abema-tv.com/v1/users/*');
});

test('the email request must come from ABEMA\'s own page', () => {
  assert.ok(abemaEmailRequestFromPage({}, undefined));
  assert.ok(abemaEmailRequestFromPage({ Origin: 'https://abema.tv' }, 'https://abema.tv'));
  assert.ok(abemaEmailRequestFromPage({ origin: 'https://abema.tv' }, undefined));
  for (const [headers, initiator] of [[{ Origin: 'https://auth.abema.tv' }, undefined], [{ Origin: 'null' }, undefined],
    [{ Origin: 'https://abema.tv', origin: 'https://abema.tv' }, undefined], [{ Origin: 'https://abema.tv.example' }, undefined],
    [{}, 'https://evil.example'], [{ Origin: 'https://abema.tv' }, 'null'], [{ Origin: 'https://abema.tv/' }, undefined]])
    assert.ok(!abemaEmailRequestFromPage(headers, initiator), JSON.stringify([headers, initiator]));
  assert.ok(abemaTrustedEmailPage('https://abema.tv/account'));
  for (const url of ['https://auth.abema.tv/login', 'https://abema.tv.example/account', 'http://abema.tv/account', 'https://abema.tv:8443/account', 'about:blank'])
    assert.ok(!abemaTrustedEmailPage(url), url);
});

test('the sign-in window navigates only to ABEMA\'s account origins and loads only ABEMA resources', () => {
  for (const url of ['https://abema.tv/account', 'https://abema.tv/', 'https://auth.abema.tv/login?next=%2Faccount', 'https://abema.tv/account#x',
    'https://abema.tv:443/'.replace(':443', '')])
    assert.ok(abemaApprovalNavigationAllowed(url), url);
  for (const url of ['https://abema.tv', 'https://abema.tv:443/', 'https://abema.tv:8443/', 'http://abema.tv/', 'https://ABEMA.tv/',
    'https://user@abema.tv/', 'https://user:pass@abema.tv/', 'https://abema.tv/a/../account', 'https://abema.tv/a/./b', 'https://abema.tv/%2e%2e/x',
    'https://abema.tv/%2E/x', 'https://abema.tv/a\\b', 'https://abema.tv/%5c', 'https://abema.tv/%00', 'https://abema.tv/%e2%80%ae', 'https://abema.tv/%ff',
    'https://abema.tv/%zz', 'https://abema.tv/ x', 'https://abema.tv./', 'https://abema.tv.example/', 'https://evilabema.tv/', 'https://www.abema.tv/',
    'https://api.p-c3-e.abema-tv.com/', 'https://xn--abema-tv-.com/', 'https://abema.tv/é', 'javascript:alert(1)', 'about:blank', '',
    `https://abema.tv/${'a'.repeat(8192)}`])
    assert.ok(!abemaApprovalNavigationAllowed(url), url.slice(0, 60));
  for (const url of ['https://api.p-c3-e.abema-tv.com/v1/users/x/email', 'https://gateway.p-c2-x.abema-tv.com/x', 'https://a.b.abema-tv.com/',
    'https://abema.tv/static/app.js', 'https://auth.abema.tv/x'])
    assert.ok(abemaApprovalResourceAllowed(url), url);
  assert.ok(abemaApprovalResourceAllowed('https://api.p-c3-e.abema-tv.com/v1/x', 'POST'));
  for (const url of ['https://abema-tv.com/', 'https://evil-abema-tv.com/', 'https://a_b.abema-tv.com/', 'https://-a.abema-tv.com/', 'https://a..abema-tv.com/',
    'https://api.p-c3-e.abema-tv.com.example/', 'https://api.p-c3-e.abema-tv.com:444/', 'https://vod-abematv.akamaized.net/x', 'https://api.abema.io/v1/channels',
    `https://${'a'.repeat(64)}.abema-tv.com/`, 'wss://abema.tv/'])
    assert.ok(!abemaApprovalResourceAllowed(url), url);
  // Region hosts: GET to exactly /region only.
  for (const host of ['ds-glb-linear-abematv.akamaized.net', 'ds-linear-abematv.akamaized.net']) {
    assert.ok(abemaApprovalResourceAllowed(`https://${host}/region`));
    for (const [url, method] of [[`https://${host}/region`, 'POST'], [`https://${host}/region?x=1`, 'GET'], [`https://${host}/region/`, 'GET'],
      [`https://${host}/`, 'GET'], [`https://${host}/regions`, 'GET'], [`https://${host}/region#x`, 'GET']])
      assert.ok(!abemaApprovalResourceAllowed(url, method), `${method} ${url}`);
  }
  assert.ok(abemaApprovalRequestAllowed('https://abema.tv/account', 'GET', true));
  assert.ok(!abemaApprovalRequestAllowed('https://api.p-c3-e.abema-tv.com/', 'GET', true));
  assert.ok(abemaApprovalRequestAllowed('https://api.p-c3-e.abema-tv.com/', 'GET', false));
  assert.equal(abemaApprovalPartition(INSTANCE), `persist:abema-approval-${INSTANCE}`);
  for (const id of ['', '../x', INSTANCE.toUpperCase(), 7, `${INSTANCE}x`]) {
    assert.ok(!validAbemaInstanceId(id));
    assert.throws(() => abemaApprovalPartition(id));
  }
});

test('profile and email responses map as on Android; the email itself is never returned', () => {
  assert.equal(parseAbemaAccountProfile('{"profile":{"userId":"user_1-A","name":"x"},"other":[1]}'), USER);
  for (const body of ['{"profile":{}}', '{"profile":{"userId":"a b"}}', '{"profile":"x"}', '{"userId":"x"}', '{"profile":{"userId":"x","userId":"x"}}'])
    assert.throws(() => parseAbemaAccountProfile(body), refusedWith('REFUSED'), body);
  assert.deepEqual(abemaProfileResult(200, '{"profile":{"userId":"user_1-A"}}'), { kind: 'identity', id: USER });
  assert.throws(() => abemaProfileResult(200, undefined), refusedWith('REFUSED'));
  assert.deepEqual(abemaProfileResult(401, undefined), { kind: 'rejected' });
  assert.deepEqual(abemaProfileResult(403, undefined), { kind: 'rejected' });
  for (const status of [301, 404, 429, 500]) assert.deepEqual(abemaProfileResult(status, undefined), { kind: 'inconclusive' });
  assert.equal(parseAbemaAccountEmailRegistration('{"email":"a@example.com","hasPassword":false}'), 'REGISTERED');
  assert.equal(parseAbemaAccountEmailRegistration('{"email":null}'), 'UNREGISTERED');
  assert.equal(parseAbemaAccountEmailRegistration('{"email":""}'), 'UNREGISTERED');
  for (const body of ['{}', '{"email":"a b@x"}', '{"email":"a@x","other":1}', '{"email":"a@x","hasPassword":"no"}', '{"email":1}',
    `{"email":"${'a'.repeat(321)}"}`, '{"email":"a\\u200b@x"}', 'not json', '{"email":"a@x","email":"b@x"}'])
    assert.equal(parseAbemaAccountEmailRegistration(body), 'INCONCLUSIVE', body);
  assert.equal(abemaEmailResult(200, '{"email":"a@x"}'), 'REGISTERED');
  assert.equal(abemaEmailResult(401), 'REJECTED');
  assert.equal(abemaEmailResult(403), 'REJECTED');
  assert.equal(abemaEmailResult(404), 'UNREGISTERED');
  assert.equal(abemaEmailResult(500), 'INCONCLUSIVE');
  for (const type of ['application/json', 'application/json; charset=utf-8', 'Application/JSON;charset="UTF-8"']) assert.ok(accountJsonContentType(type), type);
  for (const type of [undefined, 'text/json', 'application/json; charset=latin1', 'application/json, text/html']) assert.ok(!accountJsonContentType(type), String(type));
});

// A stand-in for safeStorage: AES-GCM with a per-test key.
function encryptor({ available = true } = {}) {
  const key = randomBytes(32);
  return {
    available: async () => available,
    encrypt: async text => { const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), body]); },
    decrypt: async data => { const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12)); decipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8'); },
  };
}

test('the store keeps one encrypted account per instance, with generations, atomic replacement and Forget', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tachiai-abema-store-'));
  try {
    const store = new AbemaAccountStore(directory, encryptor());
    assert.equal(await store.read(INSTANCE), null);
    const grant = decodedAbemaGrant(token(), USER, NOW);
    const first = await store.replace(INSTANCE, grant, NOW);
    assert.deepEqual(first, { ...grant, acceptedAtMs: NOW, generation: 1 });
    const second = await store.replace(INSTANCE, grant, NOW + 1);
    assert.equal(second.generation, 2);
    assert.deepEqual(await store.read(INSTANCE), second);
    const files = await readdir(join(directory, 'abema-accounts'));
    assert.deepEqual(files, [`${INSTANCE}.bin`]);
    const raw = await readFile(join(directory, 'abema-accounts', files[0]));
    assert.ok(!raw.includes(Buffer.from(USER)) && !raw.includes(Buffer.from(grant.bearer.split('.')[1])));
    // Another instance is separate; a different key cannot read it.
    const other = '00000000-0000-0000-0000-000000000003';
    assert.equal(await store.read(other), null);
    await assert.rejects(new AbemaAccountStore(directory, encryptor()).read(INSTANCE), refusedWith('STORAGE_FAILED'));
    // Tampered or misplaced records are refused, never adopted.
    await writeFile(join(directory, 'abema-accounts', `${other}.bin`), raw);
    await assert.rejects(store.read(other), refusedWith('STORAGE_FAILED'));
    await assert.rejects(store.read('../x'), refusedWith('REFUSED'));
    await store.forget(INSTANCE);
    assert.equal(await store.read(INSTANCE), null);
    await store.forget(INSTANCE);
    // Weak or missing OS encryption: nothing is read or written.
    const weak = new AbemaAccountStore(directory, encryptor({ available: false }));
    await assert.rejects(weak.replace(INSTANCE, grant, NOW), refusedWith('STORAGE_FAILED'));
    await assert.rejects(weak.read(other), refusedWith('STORAGE_FAILED'));
    assert.equal(await store.read(INSTANCE), null);
    // A failed encryption leaves the earlier file and no partial one.
    const third = '00000000-0000-0000-0000-000000000004';
    await assert.rejects(store.replace(third, grant, NOW, () => false), refusedWith('CANCELLED'));
    assert.equal(await store.read(third), null);
    await store.replace(INSTANCE, grant, NOW);
    const failing = { ...encryptor(), decrypt: encryptor().decrypt };
    const broken = new AbemaAccountStore(directory, { ...failing, available: async () => true, encrypt: async () => { throw Error('Weak encryption'); } });
    await assert.rejects(broken.replace(other, grant, NOW), refusedWith('STORAGE_FAILED'));
    assert.deepEqual((await readdir(join(directory, 'abema-accounts'))).sort(), [`${INSTANCE}.bin`, `${other}.bin`].sort());
  } finally { await rm(directory, { recursive: true, force: true }); }
});

// A manual clock: timers run only when the test advances time.
function clock() {
  let now = NOW, next = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout: (run, ms) => { const id = next++; timers.set(id, { at: now + ms, run }); return id; },
    clearTimeout: id => { timers.delete(id); },
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) if (timer.at <= now && timers.delete(id)) timer.run();
    },
  };
}
function memoryStore() {
  const records = new Map(), calls = [];
  return {
    records, calls, fail: undefined,
    async read(id) { calls.push('read'); if (this.fail === 'read') throw new AbemaAccountError('STORAGE_FAILED'); return records.get(id) ?? null; },
    async replace(id, grant, at, canCommit = () => true) {
      calls.push('replace'); if (this.fail === 'replace') throw new AbemaAccountError('STORAGE_FAILED');
      await this.beforeCommit?.();
      if (!canCommit()) throw new AbemaAccountError('CANCELLED');
      const stored = { ...grant, acceptedAtMs: at, generation: (records.get(id)?.generation ?? 0) + 1 }; records.set(id, stored); return stored;
    },
    async forget(id) { calls.push('forget'); records.delete(id); },
  };
}
// The window and the route: replies by URL suffix, and the attempt for the test to drive.
function host(replies = {}) {
  const value = {
    attempt: undefined, windows: 0, closes: 0, resets: 0, requests: [], openResult: true, currentRoute: 'system',
    route: () => value.currentRoute, cleared: [],
    async clear(id) { value.cleared.push(id); },
    async open(attempt, fresh) {
      if (!value.openResult) return undefined;
      if (fresh) value.resets++;
      value.attempt = attempt; value.windows++; return { close: () => { value.closes++; } };
    },
    async request(_id, url, bearer, signal) {
      value.requests.push({ path: new URL(url).pathname, bearer });
      const reply = url.endsWith('/email') ? replies.email ?? { status: 200, body: '{"email":"a@example.com"}' } :
        replies.profile ?? { status: 200, body: `{"profile":{"userId":"${USER}"}}` };
      if (reply === 'hang') return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('aborted'))));
      if (reply === 'fail') throw Error('network');
      return reply;
    },
  };
  return value;
}
const settle = () => new Promise(resolve => setImmediate(resolve));
async function accounts(replies, store = memoryStore()) {
  const time = clock(), window = host(replies);
  let changes = 0;
  const value = new AbemaAccounts(store, window, () => { changes++; }, time);
  value.status(INSTANCE);
  await settle();
  return { value, time, window, store, changes: () => changes, view: () => value.status(INSTANCE) };
}

test('connecting verifies the captured grant over the route on return, then saves it', async () => {
  const { value, window, store, view } = await accounts();
  assert.deepEqual(view(), { status: 'MISSING', progress: 'IDLE', busy: false, connected: false, saved: false, expired: false, canForget: true, canCancel: false });
  assert.equal(await value.connect(INSTANCE), true);
  assert.deepEqual(view(), { status: 'MISSING', progress: 'WAITING_APPROVAL', busy: false, connected: false, saved: false, expired: false, canForget: true, canCancel: true });
  assert.equal(window.resets, 0);
  assert.equal(await value.connect(INSTANCE), false);
  assert.equal(await value.check(INSTANCE), false);
  // The latest observed grant is the one verified, as on Android.
  window.attempt.candidate(decodedAbemaGrant(token({ sub: 'other_user' }), 'other_user', NOW));
  const bearer = token();
  window.attempt.candidate(decodedAbemaGrant(bearer, USER, NOW));
  window.attempt.closed();
  await settle(); await settle();
  assert.deepEqual(window.requests, [{ path: `/v1/users/${USER}`, bearer }, { path: `/v1/users/${USER}/email`, bearer }]);
  assert.deepEqual(view(), { status: 'CONNECTED', progress: 'IDLE', busy: false, connected: true, saved: true, expired: false, canForget: true, canCancel: false });
  assert.equal(store.records.get(INSTANCE).generation, 1);
  assert.equal(window.attempt.current(), false);
  // Open account then Sign in again: the browser is cleared first; the account is kept until a new one is verified.
  assert.equal(await value.connect(INSTANCE, true), true);
  assert.equal(window.resets, 1);
  window.attempt.closed();
  await settle();
  assert.equal(view().status, 'CONNECTED');
  assert.equal(store.records.get(INSTANCE).generation, 1);
});

test('a refused, unregistered or mismatched account is not saved', async () => {
  for (const [replies, status] of [[{ profile: { status: 200, body: '{"profile":{"userId":"someone_else"}}' } }, 'NOT_VERIFIED'],
    [{ profile: { status: 401 } }, 'NOT_VERIFIED'], [{ profile: { status: 500 } }, 'NOT_VERIFIED'], [{ email: { status: 404 } }, 'NOT_VERIFIED'],
    [{ email: { status: 200, body: '{"email":null}' } }, 'NOT_VERIFIED'], [{ email: { status: 503 } }, 'NOT_VERIFIED'],
    [{ profile: 'fail' }, 'TEMPORARY']]) {
    const { value, window, store, view } = await accounts(replies);
    await value.connect(INSTANCE);
    window.attempt.candidate(decodedAbemaGrant(token(), USER, NOW));
    window.attempt.closed();
    await settle(); await settle();
    assert.equal(view().status, status, JSON.stringify(replies));
    assert.equal(store.records.size, 0);
    assert.equal(view().canCancel, false);
  }
});

test('closing without a grant, Cancel and the deadline end the attempt and drop any grant', async () => {
  const { value, window, store, time, view } = await accounts();
  await value.connect(INSTANCE);
  window.attempt.closed();
  await settle();
  assert.deepEqual([view().status, view().progress, view().canCancel, window.requests.length], ['MISSING', 'IDLE', false, 0]);
  await value.connect(INSTANCE);
  window.attempt.candidate(decodedAbemaGrant(token(), USER, NOW));
  assert.equal(value.cancel(INSTANCE), true);
  assert.equal(window.closes, 1);
  window.attempt.closed();
  await settle();
  assert.deepEqual([view().status, view().canCancel, window.requests.length, store.records.size], ['MISSING', false, 0, 0]);
  await value.connect(INSTANCE);
  const attempt = window.attempt;
  attempt.candidate(decodedAbemaGrant(token(), USER, NOW));
  time.advance(600_000);
  assert.equal(attempt.current(), false);
  assert.deepEqual([view().status, view().canCancel, window.closes], ['RECONNECT_REQUIRED', false, 2]);
  attempt.closed();
  await settle();
  assert.equal(window.requests.length, 0);
  // The window ending the sign-in itself (route, region, TLS) verifies nothing.
  await value.connect(INSTANCE);
  window.attempt.candidate(decodedAbemaGrant(token(), USER, NOW));
  window.attempt.refused();
  window.attempt.closed();
  await settle();
  assert.deepEqual([view().status, view().canCancel, view().progress, window.requests.length], ['RECONNECT_REQUIRED', false, 'IDLE', 0]);
  // A window that cannot open is a temporary failure.
  window.openResult = false;
  assert.equal(await value.connect(INSTANCE), false);
  assert.deepEqual([view().status, view().canCancel], ['TEMPORARY', false]);
});

test('a route change or Cancel before the save commits saves nothing', async () => {
  {
    const { value, window, store, view } = await accounts();
    await value.connect(INSTANCE);
    window.attempt.candidate(decodedAbemaGrant(token(), USER, NOW));
    window.currentRoute = '1b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60';
    assert.equal(window.attempt.current(), false);
    window.attempt.closed();
    await settle(); await settle();
    assert.deepEqual([view().status, store.records.size], ['TEMPORARY', 0]);
  }
  const { value, window, store, view } = await accounts();
  store.beforeCommit = async () => { value.cancel(INSTANCE); };
  await value.connect(INSTANCE);
  window.attempt.candidate(decodedAbemaGrant(token(), USER, NOW));
  window.attempt.closed();
  await settle(); await settle(); await settle();
  assert.deepEqual([view().status, view().saved, store.records.size, store.calls.includes('replace')], ['MISSING', false, 0, true]);
});

test('a replaced route ends the sign-in as cancelled, with or without a grant', async () => {
  for (const how of ['refused', 'closed']) {
    const { value, window, store, view } = await accounts();
    await value.connect(INSTANCE);
    window.attempt.candidate(decodedAbemaGrant(token(), USER, NOW));
    window.currentRoute = 'system#2';
    assert.equal(window.attempt.current(), false);
    // Captured after the change: refused.
    window.attempt.candidate(decodedAbemaGrant(token(), USER, NOW));
    if (how === 'refused') window.attempt.refused(); else window.attempt.closed();
    await settle(); await settle();
    assert.deepEqual([view().status, view().canCancel, window.requests.length, store.records.size], ['TEMPORARY', false, 0, 0], how);
  }
  // Without a grant, closing after a route change is also a cancelled sign-in.
  const { value, window, view } = await accounts();
  await value.connect(INSTANCE);
  window.currentRoute = 'other#3';
  window.attempt.closed();
  await settle();
  assert.equal(view().status, 'TEMPORARY');
});

test('deleting an instance ends its sign-in, deletes its grant and clears its browser; a racing save is not kept', async () => {
  const { value, window, store, view } = await accounts();
  store.records.set(INSTANCE, { ...decodedAbemaGrant(token(), USER, NOW), acceptedAtMs: NOW, generation: 1 });
  await value.connect(INSTANCE);
  window.attempt.candidate(decodedAbemaGrant(token(), USER, NOW));
  let release;
  store.beforeCommit = () => new Promise(resolve => { release = resolve; });
  window.attempt.closed();
  await settle(); await settle(); await settle();
  assert.ok(release, 'save started');
  const removing = value.remove(INSTANCE);
  release();
  assert.equal(await removing, true);
  await settle();
  assert.equal(store.records.size, 0);
  assert.deepEqual(window.cleared, [INSTANCE]);
  assert.ok(store.calls.includes('forget'));
  assert.deepEqual([view().status, view().saved], ['MISSING', false]);
  await assert.rejects(value.remove('x'), refusedWith('REFUSED'));
});

test('idle entries make room past the instance limit; busy ones do not', async () => {
  const { value } = await accounts();
  const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  for (let n = 0; n < 40; n++) { value.status(id(n)); await settle(); }
  assert.equal(value.status(id(0)).status, 'MISSING');
  for (let n = 100; n < 132; n++) assert.equal(await value.connect(id(n)), true);
  assert.throws(() => value.status(id(200)), refusedWith('REFUSED'));
});

test('Cancel during verification drops it; a stalled check reaches its time limit', async () => {
  const { value, window, store, time, view } = await accounts({ email: 'hang' });
  await value.connect(INSTANCE);
  window.attempt.candidate(decodedAbemaGrant(token(), USER, NOW));
  window.attempt.closed();
  await settle();
  assert.deepEqual([view().progress, view().busy, view().canCancel], ['CHECKING', true, true]);
  value.cancel(INSTANCE);
  await settle();
  assert.deepEqual([view().status, view().progress, view().busy, store.records.size], ['MISSING', 'IDLE', false, 0]);
  store.records.set(INSTANCE, { ...decodedAbemaGrant(token(), USER, NOW), acceptedAtMs: NOW, generation: 4 });
  const checking = value.check(INSTANCE);
  await settle();
  time.advance(15_000);
  assert.equal(await checking, false);
  assert.equal(view().status, 'TEMPORARY');
});

test('checking validates the saved account; expiry needs reconnection; Forget deletes only the grant', async () => {
  const store = memoryStore();
  store.records.set(INSTANCE, { ...decodedAbemaGrant(token(), USER, NOW), acceptedAtMs: NOW - 1, generation: 3 });
  const { value, window, time, view, changes } = await accounts({}, store);
  assert.deepEqual([view().status, view().saved], ['UNVERIFIED', true]);
  assert.equal(await value.check(INSTANCE, true), true);
  assert.deepEqual([view().status, view().connected], ['CONNECTED', true]);
  assert.equal(window.requests.length, 2);
  // A failed later connection keeps the validated account.
  await value.connect(INSTANCE);
  window.attempt.candidate(decodedAbemaGrant(token({ sub: 'x2' }), 'x2', NOW));
  window.attempt.closed();
  await settle(); await settle();
  assert.equal(view().status, 'CONNECTED');
  assert.equal(store.records.get(INSTANCE).userId, USER);
  // Expiry: no renewal yet, so the page shows Reconnect needed.
  const before = changes();
  time.advance(3_600_000);
  assert.ok(changes() > before);
  assert.deepEqual([view().status, view().expired, view().connected], ['RECONNECT_REQUIRED', true, false]);
  assert.equal(await value.check(INSTANCE), false);
  assert.equal(view().status, 'RECONNECT_REQUIRED');
  assert.equal(await value.forget(INSTANCE), true);
  assert.deepEqual([view().status, view().saved, view().progress], ['MISSING', false, 'IDLE']);
  assert.equal(store.records.size, 0);
  assert.equal(window.resets, 0);
  // Rejected and unreachable checks.
  for (const [replies, status] of [[{ profile: { status: 403 } }, 'NOT_VERIFIED'], [{ email: { status: 500 } }, 'TEMPORARY'], [{ profile: 'fail' }, 'TEMPORARY']]) {
    const saved = memoryStore();
    saved.records.set(INSTANCE, { ...decodedAbemaGrant(token(), USER, NOW), acceptedAtMs: NOW, generation: 1 });
    const run = await accounts(replies, saved);
    assert.equal(await run.value.check(INSTANCE), false);
    assert.equal(run.view().status, status, JSON.stringify(replies));
  }
  const failing = memoryStore();
  failing.fail = 'read';
  const broken = await accounts({}, failing);
  assert.equal(broken.view().status, 'STORAGE_FAILED');
});

test('the account bridge answers only the app window top frame, with one instance id, and returns only UI state', async () => {
  const sender = { id: 7, mainFrame: { processId: 1, routingId: 1 } }, windows = new Set([sender]);
  const handlers = new Map();
  const { value } = await accounts();
  installAbemaAccountIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, windows, value);
  assert.deepEqual([...handlers.keys()].sort(), Object.values(ABEMA_ACCOUNT_CHANNELS).filter(name => name !== ABEMA_ACCOUNT_CHANNELS.changed).sort());
  const app = { sender, senderFrame: { url: APP_ENTRY, origin: 'tachiai://app', parent: null, processId: 1, routingId: 1 } };
  const state = await handlers.get(ABEMA_ACCOUNT_CHANNELS.status)(app, INSTANCE);
  assert.deepEqual(Object.keys(state).sort(), ['busy', 'canCancel', 'canForget', 'connected', 'expired', 'progress', 'saved', 'status']);
  assert.deepEqual(handlers.get(ABEMA_ACCOUNT_CHANNELS.connect)(app, INSTANCE), { ok: true });
  for (const [event, ...args] of [[app], [app, INSTANCE, 'x'], [app, 'x'], [app, INSTANCE.toUpperCase()], [app, 7],
    [{ sender, senderFrame: { ...app.senderFrame, url: 'https://abema.tv/', origin: 'https://abema.tv' } }, INSTANCE],
    [{ sender: { id: 8, mainFrame: sender.mainFrame }, senderFrame: app.senderFrame }, INSTANCE]])
    for (const channel of [ABEMA_ACCOUNT_CHANNELS.status, ABEMA_ACCOUNT_CHANNELS.forget])
      assert.throws(() => handlers.get(channel)(event, ...args), /Refused/);
});

test('the sign-in window\'s texts are Android\'s, verbatim', () => {
  const android = ['feature/connections/AbemaApprovalBrowserActivity.kt', 'feature/connections/AbemaApprovalBrowserRuntime.kt']
    .map(file => readFileSync(new URL(`../../android/app/src/main/kotlin/net/fstab/tachiai/${file}`, import.meta.url), 'utf8')).join('\n');
  for (const text of Object.values(APPROVAL_TEXT)) assert.ok(android.includes(`"${text}"`), text);
});
