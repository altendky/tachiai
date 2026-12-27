// ABEMA account connection (#882): the pure sign-in rules, the encrypted
// store and the connection state machine, with synthetic unsigned tokens and
// stand-ins for the window and the route. No real provider is reached.
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  ABEMA_EMAIL_FILTER, AbemaAccountError, abemaApprovalNavigationAllowed, abemaApprovalPartition, abemaApprovalRequestAllowed,
  abemaApprovalResourceAllowed, abemaEmailRegistrationId, abemaEmailRequestFromPage, abemaEmailResult, abemaProfileResult,
  abemaTrustedEmailPage, accountJsonContentType, decodedAbemaGrant,
  parseAbemaAccountProfile, parseAbemaEmailCandidate, strictAccountUtf8, validAbemaInstanceId, approvalText, APPROVAL_BAR_MIN_HEIGHT, approvalBarHeight,
  APPROVAL_WINDOW, approvalWindowBounds, abemaProfileUrl, abemaEmailUrl, abemaProfileCheck, abemaEmailCheck, requireVerified, accountId, accountToken,
  accountResponseLimit,
} from '../dist/abema-account-policy.js';
import { readFileSync } from 'node:fs';
import { AbemaAccountStore } from '../dist/abema-account-store.js';
import { syncDirectory, writeSynced } from '../dist/durable-file.js';
import { AbemaAccounts } from '../dist/abema-account.js';
import { AbemaRenewalLedger, AbemaRenewalLedgerStore } from '../dist/abema-renewal-ledger.js';
import { loadCore } from '../dist/core.js';
import { ABEMA_ACCOUNT_CHANNELS, installAbemaAccountIpc } from '../dist/abema-account-ipc.js';
import * as myList from '../dist/abema-my-list.js';
import { APP_ENTRY } from '../dist/policy.js';

const core = loadCore();
const NOW = 1_800_000_000_000;
const USER = 'user_1-A';
const INSTANCE = '0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60';
const segment = value => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');
// A synthetic unsigned JWT; nothing here is a real token.
const jwt = (claims, header = { alg: 'none' }) => `${segment(header)}.${segment(claims)}.c2lnbmF0dXJl`;
const claims = (extra = {}) => ({ sub: USER, exp: NOW / 1000 + 3600, dev: 'device-1', ...extra });
const token = (extra) => jwt(claims(extra));
const refusedWith = category => error => error instanceof AbemaAccountError && error.category === category;
// The store's directory of shared-model records, and the former one.
const GRANTS = 'model-abema-grants', FORMER_GRANTS = 'abema-accounts';
const emailUrl = id => `https://api.p-c3-e.abema-tv.com/v1/users/${id}/email`;

// The JSON rules are the shared core's (conformance/provider/abema).
test('account bodies must be strict UTF-8', () => {
  assert.equal(strictAccountUtf8(Buffer.from('é')), 'é');
  for (const bytes of [[0xc3], [0xc0, 0x80], [0xed, 0xa0, 0x80], [0xff]]) assert.throws(() => strictAccountUtf8(Uint8Array.from(bytes)));
});

test('a grant is the token whose sub is the URL user, with an unexpired exp; the signature is not claimed', () => {
  const value = token();
  assert.deepEqual(decodedAbemaGrant(core, value, USER, NOW), { userId: USER, bearer: value, expiresAtMs: NOW + 3_600_000 });
  // The playback device id from the JWT's dev claim, the core's (conformance/provider/abema/bearer-device.json).
  const deviceId = grant => core.abemaBearerDeviceId(grant.bearer, grant.userId, grant.expiresAtMs, NOW);
  assert.equal(deviceId(decodedAbemaGrant(core, value, USER, NOW)), 'device-1');
  assert.throws(() => decodedAbemaGrant(core, token({ sub: 'other' }), USER, NOW), refusedWith('REFUSED'));
  assert.throws(() => decodedAbemaGrant(core, token({ exp: NOW / 1000 }), USER, NOW), refusedWith('EXPIRED'));
  assert.throws(() => decodedAbemaGrant(core, token({ exp: 0 }), USER, NOW), refusedWith('EXPIRED'));
  assert.throws(() => decodedAbemaGrant(core, token({ exp: 9223372036854775 }), USER, NOW), refusedWith('EXPIRED'));
  for (const bad of [token({ exp: '1900000000' }), token({ exp: 1900000000.5 }), jwt({ exp: NOW / 1000 + 60 }), `${token()}.x`,
    token().split('.').slice(0, 2).join('.'), `${segment({})}..x`, `a.${segment(claims()).slice(0, -1)}!.c`, `a.${'A'.repeat(5)}.c`,
    `a.${Buffer.from([0xff, 0xfe]).toString('base64url')}.c`, `a.${segment('{"sub":"user_1-A","sub":"user_1-A","exp":1900000000}')}.c`,
    `a.${segment('[1]')}.c`, 'x'.repeat(6145), `${token()} `])
    assert.throws(() => decodedAbemaGrant(core, bad, USER, NOW), refusedWith('REFUSED'), bad.slice(0, 30));
  assert.throws(() => decodedAbemaGrant(core, value, 'bad id', NOW), refusedWith('REFUSED'));
  assert.throws(() => deviceId(decodedAbemaGrant(core, token({ dev: undefined }), USER, NOW)));
  assert.throws(() => deviceId(decodedAbemaGrant(core, token({ dev: 'a b' }), USER, NOW)));
});

test('only ABEMA\'s own email GET with exactly one Bearer header is a candidate', () => {
  const url = emailUrl(USER), value = token();
  assert.equal(abemaEmailRegistrationId(core, url), USER);
  assert.deepEqual(parseAbemaEmailCandidate(core, url, 'GET', { Authorization: `Bearer ${value}` }, NOW), { userId: USER, bearer: value, expiresAtMs: NOW + 3_600_000 });
  assert.ok(parseAbemaEmailCandidate(core, url, 'GET', { authorization: `bEaReR ${value}`, Accept: '*/*' }, NOW));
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
  ]) assert.equal(parseAbemaEmailCandidate(core, candidate, method, headers, NOW), undefined, `${method} ${candidate.slice(-30)} ${Object.keys(headers)}`);
  assert.equal(ABEMA_EMAIL_FILTER, 'https://api.p-c3-e.abema-tv.com/v1/users/*');
});

test('the email request must come from ABEMA\'s own page', () => {
  assert.ok(abemaEmailRequestFromPage(core, {}, undefined));
  assert.ok(abemaEmailRequestFromPage(core, { Origin: 'https://abema.tv' }, 'https://abema.tv'));
  assert.ok(abemaEmailRequestFromPage(core, { origin: 'https://abema.tv' }, undefined));
  for (const [headers, initiator] of [[{ Origin: 'https://auth.abema.tv' }, undefined], [{ Origin: 'null' }, undefined],
    [{ Origin: 'https://abema.tv', origin: 'https://abema.tv' }, undefined], [{ Origin: 'https://abema.tv.example' }, undefined],
    [{}, 'https://evil.example'], [{ Origin: 'https://abema.tv' }, 'null'], [{ Origin: 'https://abema.tv/' }, undefined]])
    assert.ok(!abemaEmailRequestFromPage(core, headers, initiator), JSON.stringify([headers, initiator]));
  assert.ok(abemaTrustedEmailPage(core, 'https://abema.tv/account'));
  for (const url of ['https://auth.abema.tv/login', 'https://abema.tv.example/account', 'http://abema.tv/account', 'https://abema.tv:8443/account', 'about:blank'])
    assert.ok(!abemaTrustedEmailPage(core, url), url);
});

test('the sign-in window navigates only to ABEMA\'s account origins and loads only ABEMA resources', () => {
  for (const url of ['https://abema.tv/account', 'https://abema.tv/', 'https://auth.abema.tv/login?next=%2Faccount', 'https://abema.tv/account#x',
    // Android's rule (the core's): an explicit default port and no path are canonical too.
    'https://abema.tv:443/', 'https://abema.tv', 'https://auth.abema.tv:443/login'])
    assert.ok(abemaApprovalNavigationAllowed(core, url), url);
  for (const url of ['https://abema.tv:/', 'https://abema.tv:0443/', 'https://abema.tv:8443/', 'https://abema.tv//account', 'https://abema.tv/a%2f..%2fb', 'http://abema.tv/', 'https://ABEMA.tv/',
    'https://user@abema.tv/', 'https://user:pass@abema.tv/', 'https://abema.tv/a/../account', 'https://abema.tv/a/./b', 'https://abema.tv/%2e%2e/x',
    'https://abema.tv/%2E/x', 'https://abema.tv/a\\b', 'https://abema.tv/%5c', 'https://abema.tv/%00', 'https://abema.tv/%e2%80%ae', 'https://abema.tv/%ff',
    'https://abema.tv/%zz', 'https://abema.tv/ x', 'https://abema.tv./', 'https://abema.tv.example/', 'https://evilabema.tv/', 'https://www.abema.tv/',
    'https://api.p-c3-e.abema-tv.com/', 'https://xn--abema-tv-.com/', 'https://abema.tv/é', 'javascript:alert(1)', 'about:blank', '',
    `https://abema.tv/${'a'.repeat(8192)}`])
    assert.ok(!abemaApprovalNavigationAllowed(core, url), url.slice(0, 60));
  for (const url of ['https://api.p-c3-e.abema-tv.com/v1/users/x/email', 'https://gateway.p-c2-x.abema-tv.com/x', 'https://a.b.abema-tv.com/',
    'https://abema.tv/static/app.js', 'https://auth.abema.tv/x'])
    assert.ok(abemaApprovalResourceAllowed(core, url), url);
  assert.ok(abemaApprovalResourceAllowed(core, 'https://api.p-c3-e.abema-tv.com/v1/x', 'POST'));
  for (const url of ['https://abema-tv.com/', 'https://evil-abema-tv.com/', 'https://a_b.abema-tv.com/', 'https://-a.abema-tv.com/', 'https://a..abema-tv.com/',
    'https://api.p-c3-e.abema-tv.com.example/', 'https://api.p-c3-e.abema-tv.com:444/', 'https://vod-abematv.akamaized.net/x', 'https://api.abema.io/v1/channels',
    `https://${'a'.repeat(64)}.abema-tv.com/`, 'wss://abema.tv/'])
    assert.ok(!abemaApprovalResourceAllowed(core, url), url);
  // Region hosts: GET to exactly /region only.
  for (const host of ['ds-glb-linear-abematv.akamaized.net', 'ds-linear-abematv.akamaized.net']) {
    assert.ok(abemaApprovalResourceAllowed(core, `https://${host}/region`));
    for (const [url, method] of [[`https://${host}/region`, 'POST'], [`https://${host}/region?x=1`, 'GET'], [`https://${host}/region/`, 'GET'],
      [`https://${host}/`, 'GET'], [`https://${host}/regions`, 'GET'], [`https://${host}/region#x`, 'GET']])
      assert.ok(!abemaApprovalResourceAllowed(core, url, method), `${method} ${url}`);
  }
  assert.ok(abemaApprovalRequestAllowed(core, 'https://abema.tv/account', 'GET', true));
  assert.ok(!abemaApprovalRequestAllowed(core, 'https://api.p-c3-e.abema-tv.com/', 'GET', true));
  assert.ok(abemaApprovalRequestAllowed(core, 'https://api.p-c3-e.abema-tv.com/', 'GET', false));
  assert.equal(abemaApprovalPartition(INSTANCE), `persist:abema-approval-${INSTANCE}`);
  for (const id of ['', '../x', INSTANCE.toUpperCase(), 7, `${INSTANCE}x`]) {
    assert.ok(!validAbemaInstanceId(id));
    assert.throws(() => abemaApprovalPartition(id));
  }
});

test('profile and email responses map as on Android; the email itself is never returned', () => {
  assert.equal(parseAbemaAccountProfile(core, '{"profile":{"userId":"user_1-A","name":"x"},"other":[1]}'), USER);
  for (const body of ['{"profile":{}}', '{"profile":{"userId":"a b"}}', '{"profile":"x"}', '{"userId":"x"}', '{"profile":{"userId":"x","userId":"x"}}'])
    assert.throws(() => parseAbemaAccountProfile(core, body), refusedWith('REFUSED'), body);
  assert.deepEqual(abemaProfileResult(core, 200, '{"profile":{"userId":"user_1-A"}}'), { kind: 'identity', userId: USER });
  assert.throws(() => abemaProfileResult(core, 200, undefined), refusedWith('REFUSED'));
  assert.deepEqual(abemaProfileResult(core, 401, undefined), { kind: 'rejected' });
  assert.deepEqual(abemaProfileResult(core, 403, undefined), { kind: 'rejected' });
  for (const status of [301, 404, 429, 500]) assert.deepEqual(abemaProfileResult(core, status, undefined), { kind: 'inconclusive' });
  assert.equal(abemaEmailResult(core, 200, '{"email":"a@example.com","hasPassword":false}'), 'REGISTERED');
  assert.equal(abemaEmailResult(core, 200, '{"email":null}'), 'UNREGISTERED');
  assert.equal(abemaEmailResult(core, 200, '{"email":""}'), 'UNREGISTERED');
  for (const body of ['{}', '{"email":"a b@x"}', '{"email":"a@x","other":1}', '{"email":"a@x","hasPassword":"no"}', '{"email":1}',
    `{"email":"${'a'.repeat(321)}"}`, '{"email":"a\\u200b@x"}', 'not json', '{"email":"a@x","email":"b@x"}'])
    assert.equal(abemaEmailResult(core, 200, body), 'INCONCLUSIVE', body);
  assert.equal(abemaEmailResult(core, 200, '{"email":"a@x"}'), 'REGISTERED');
  assert.equal(abemaEmailResult(core, 401), 'REJECTED');
  assert.equal(abemaEmailResult(core, 403), 'REJECTED');
  assert.equal(abemaEmailResult(core, 404), 'UNREGISTERED');
  assert.equal(abemaEmailResult(core, 500), 'INCONCLUSIVE');
  for (const type of ['application/json', 'application/json; charset=utf-8', 'Application/JSON;charset="UTF-8"']) assert.ok(accountJsonContentType(core, type), type);
  for (const type of [undefined, 'text/json', 'application/json; charset=latin1', 'application/json, text/html']) assert.ok(!accountJsonContentType(core, type), String(type));
});

test('the account check and its URLs are the core\'s (#1374)', () => {
  assert.equal(abemaProfileUrl(core, USER), `https://api.p-c3-e.abema-tv.com/v1/users/${USER}`);
  assert.equal(abemaEmailUrl(core, USER), `https://api.p-c3-e.abema-tv.com/v1/users/${USER}/email`);
  for (const id of ['', 'a/b', 'a'.repeat(257)]) {
    assert.throws(() => abemaProfileUrl(core, id), refusedWith('REFUSED'), id);
    assert.throws(() => abemaEmailUrl(core, id), refusedWith('REFUSED'), id);
  }
  assert.equal(abemaProfileCheck(core, { kind: 'identity', userId: USER }, USER), 'verified');
  assert.equal(abemaProfileCheck(core, { kind: 'identity', userId: 'other' }, USER), 'identityMismatch');
  assert.equal(abemaProfileCheck(core, { kind: 'identity', userId: USER }, USER, USER), 'identityMismatch');
  assert.equal(abemaProfileCheck(core, { kind: 'rejected' }, USER), 'profileRejected');
  assert.equal(abemaEmailCheck(core, 'REGISTERED'), 'verified');
  assert.equal(abemaEmailCheck(core, 'UNREGISTERED'), 'emailUnregistered');
  requireVerified(core, 'verified');
  // Checking a saved account: an inconclusive answer is temporary.
  assert.throws(() => requireVerified(core, 'profileInconclusive'), refusedWith('TEMPORARY'));
  assert.throws(() => requireVerified(core, 'emailInconclusive'), refusedWith('TEMPORARY'));
  assert.throws(() => requireVerified(core, 'emailRejected'), refusedWith('REFUSED'));
  // A new sign-in refuses it.
  assert.throws(() => requireVerified(core, 'emailInconclusive', false), refusedWith('REFUSED'));
  assert.ok(accountId(core, USER) && !accountId(core, 'a b') && !accountId(core, 1));
  assert.ok(accountToken(core, 'a.b.c') && !accountToken(core, 'a'.repeat(6145)) && !accountToken(core, 'a b'));
  assert.equal(accountResponseLimit(core), 65536);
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
    const grant = decodedAbemaGrant(core, token(), USER, NOW);
    const first = await store.replace(INSTANCE, grant, NOW);
    assert.deepEqual(first, { ...grant, acceptedAtMs: NOW, generation: 1 });
    const second = await store.replace(INSTANCE, grant, NOW + 1);
    assert.equal(second.generation, 2);
    assert.deepEqual(await store.read(INSTANCE), second);
    // As on Android, a clock set back before the saved acceptance, an expired
    // bearer or one that disagrees with its decoded grant is refused and
    // nothing changes.
    await assert.rejects(store.replace(INSTANCE, grant, NOW), refusedWith('REFUSED'));
    await assert.rejects(store.replace(INSTANCE, grant, grant.expiresAtMs), refusedWith('REFUSED'));
    await assert.rejects(store.replace(INSTANCE, { ...grant, expiresAtMs: grant.expiresAtMs - 1 }, NOW + 2), refusedWith('REFUSED'));
    await assert.rejects(store.replace(INSTANCE, { ...grant, userId: 'someone-else' }, NOW + 2), refusedWith('REFUSED'));
    assert.deepEqual(await store.read(INSTANCE), second);
    const files = await readdir(join(directory, GRANTS));
    assert.deepEqual(files, [`${INSTANCE}.bin`]);
    const raw = await readFile(join(directory, GRANTS, files[0]));
    assert.ok(!raw.includes(Buffer.from(USER)) && !raw.includes(Buffer.from(grant.bearer.split('.')[1])));
    // Another instance is separate; a different key cannot read it.
    const other = '00000000-0000-0000-0000-000000000003';
    assert.equal(await store.read(other), null);
    await assert.rejects(new AbemaAccountStore(directory, encryptor()).read(INSTANCE), refusedWith('STORAGE_FAILED'));
    // Tampered or misplaced records are refused, never adopted.
    await writeFile(join(directory, GRANTS, `${other}.bin`), raw);
    await assert.rejects(store.read(other), refusedWith('STORAGE_FAILED'));
    await assert.rejects(store.read('../x'), refusedWith('REFUSED'));
    // The shared rule refuses Twitch's reserved ID (drift 12).
    await assert.rejects(store.replace('00000000-0000-0000-0000-000000000002', grant, NOW), refusedWith('REFUSED'));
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
    assert.deepEqual((await readdir(join(directory, GRANTS))).sort(), [`${INSTANCE}.bin`, `${other}.bin`].sort());
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('the store rolls back only its latest replacement, putting the earlier file back as it was (#1374)', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tachiai-abema-rollback-'));
  try {
    const store = new AbemaAccountStore(directory, encryptor());
    const grant = decodedAbemaGrant(core, token(), USER, NOW);
    // With no earlier account, the rollback leaves none.
    const first = await store.replace(INSTANCE, grant, NOW);
    assert.equal(await store.rollback(INSTANCE, first), null);
    assert.equal(await store.read(INSTANCE), null);
    assert.deepEqual(await readdir(join(directory, GRANTS)), []);
    const earlier = await store.replace(INSTANCE, grant, NOW);
    const raw = await readFile(join(directory, GRANTS, `${INSTANCE}.bin`));
    const next = await store.replace(INSTANCE, decodedAbemaGrant(core, later(), USER, NOW), NOW + 1);
    // Only the latest replacement, once.
    await assert.rejects(store.rollback(INSTANCE, earlier), refusedWith('STORAGE_FAILED'));
    const again = await store.replace(INSTANCE, decodedAbemaGrant(core, later(), USER, NOW), NOW + 2);
    await assert.rejects(store.rollback(INSTANCE, next), refusedWith('STORAGE_FAILED'));
    assert.deepEqual(await store.rollback(INSTANCE, again), next);
    await assert.rejects(store.rollback(INSTANCE, again), refusedWith('STORAGE_FAILED'));
    assert.deepEqual(await store.read(INSTANCE), next);
    // The earlier file comes back byte for byte; Forget ends any rollback.
    const last = await store.replace(INSTANCE, decodedAbemaGrant(core, later(5), USER, NOW), NOW + 3);
    await store.forget(INSTANCE);
    await assert.rejects(store.rollback(INSTANCE, last), refusedWith('STORAGE_FAILED'));
    assert.equal(await store.read(INSTANCE), null);
    await writeFile(join(directory, GRANTS, `${INSTANCE}.bin`), raw);
    assert.deepEqual(await store.read(INSTANCE), earlier);
    const latest = await store.replace(INSTANCE, decodedAbemaGrant(core, later(), USER, NOW), NOW + 4);
    assert.deepEqual(await store.rollback(INSTANCE, latest), earlier);
    assert.deepEqual(await readFile(join(directory, GRANTS, `${INSTANCE}.bin`)), raw);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

// former-abema-account.json is the plaintext the store of 0d74367 wrote for
// an account replaced twice. It migrates once into the model's record, its
// generation and acceptance kept, with no way back (Q5).
const FORMER_ACCOUNT = JSON.parse(readFileSync(new URL('./former-abema-account.json', import.meta.url), 'utf8'));
const FORMER_STORED = { userId: FORMER_ACCOUNT.userId, bearer: FORMER_ACCOUNT.bearer, expiresAtMs: FORMER_ACCOUNT.expiresAtMs,
  acceptedAtMs: FORMER_ACCOUNT.acceptedAtMs, generation: FORMER_ACCOUNT.generation };
async function withFormer(work) {
  const directory = await mkdtemp(join(tmpdir(), 'tachiai-abema-former-')), crypto = encryptor();
  try {
    await mkdir(join(directory, FORMER_GRANTS));
    await writeFile(join(directory, FORMER_GRANTS, `${INSTANCE}.bin`), await crypto.encrypt(JSON.stringify(FORMER_ACCOUNT)));
    await work(directory, crypto);
  } finally { await rm(directory, { recursive: true, force: true }); }
}

test('a former account file migrates once into the model record', async () => {
  await withFormer(async (directory, crypto) => {
    const store = new AbemaAccountStore(directory, crypto);
    assert.deepEqual(await store.list(), [INSTANCE]);
    assert.deepEqual(await store.read(INSTANCE), FORMER_STORED);
    assert.deepEqual(await readdir(join(directory, FORMER_GRANTS)), []);
    assert.deepEqual(await readdir(join(directory, GRANTS)), [`${INSTANCE}.bin`]);
    const record = JSON.parse(await crypto.decrypt(await readFile(join(directory, GRANTS, `${INSTANCE}.bin`))));
    assert.equal(record.format, 'tachiai-abema-grant');
    assert.equal(record.instance, INSTANCE);
    assert.equal(record.account.generation, FORMER_ACCOUNT.generation);
    assert.deepEqual(await new AbemaAccountStore(directory, crypto).read(INSTANCE), FORMER_STORED);
    // The next replacement follows the migrated generation and acceptance.
    await assert.rejects(store.replace(INSTANCE, decodedAbemaGrant(core, token(), USER, NOW - 1), NOW - 1), refusedWith('REFUSED'));
    assert.equal((await store.replace(INSTANCE, decodedAbemaGrant(core, token(), USER, NOW + 1), NOW + 1)).generation, FORMER_ACCOUNT.generation + 1);
  });
});

test('Forget removes a former account file that was never migrated', async () => {
  await withFormer(async (directory, crypto) => {
    const store = new AbemaAccountStore(directory, crypto);
    await store.forget(INSTANCE);
    assert.deepEqual(await readdir(join(directory, FORMER_GRANTS)), []);
    assert.equal(await store.read(INSTANCE), null);
    assert.deepEqual(await store.list(), []);
  });
});

test('a former file the model refuses stays untouched; a refused record beside a former file is migrated again', async () => {
  await withFormer(async (directory, crypto) => {
    const former = join(directory, FORMER_GRANTS, `${INSTANCE}.bin`);
    const refused = await crypto.encrypt(JSON.stringify({ ...FORMER_ACCOUNT, generation: 0 }));
    await writeFile(former, refused);
    const store = new AbemaAccountStore(directory, crypto);
    await assert.rejects(store.read(INSTANCE), refusedWith('STORAGE_FAILED'));
    assert.deepEqual(await readFile(former), refused);
    await assert.rejects(readdir(join(directory, GRANTS)), { code: 'ENOENT' });
    // Listed, so that its failure is reported.
    assert.deepEqual(await store.list(), [INSTANCE]);
    // An interrupted migration: the record the model refuses is replaced from the former file.
    await writeFile(former, await crypto.encrypt(JSON.stringify(FORMER_ACCOUNT)));
    await mkdir(join(directory, GRANTS));
    await writeFile(join(directory, GRANTS, `${INSTANCE}.bin`), await crypto.encrypt('{"format":"tachiai-abema-grant"}'));
    assert.deepEqual(await store.read(INSTANCE), FORMER_STORED);
    assert.deepEqual(await readdir(join(directory, FORMER_GRANTS)), []);
    // Without a former file, a record the model refuses is kept, not reset (Q9).
    const kept = await crypto.encrypt('{"format":"tachiai-abema-grant"}');
    await writeFile(join(directory, GRANTS, `${INSTANCE}.bin`), kept);
    await assert.rejects(store.read(INSTANCE), refusedWith('STORAGE_FAILED'));
    assert.deepEqual(await readFile(join(directory, GRANTS, `${INSTANCE}.bin`)), kept);
    // A refused record beside a former file the model also refuses: both stay as they were.
    await writeFile(former, refused);
    await assert.rejects(store.read(INSTANCE), refusedWith('STORAGE_FAILED'));
    assert.deepEqual(await readFile(join(directory, GRANTS, `${INSTANCE}.bin`)), kept);
    assert.deepEqual(await readFile(former), refused);
  });
});

test('Forget deletes the temporary files an interrupted write left for the grant, and startup deletes every one', async () => {
  await withFormer(async (directory, crypto) => {
    const store = new AbemaAccountStore(directory, crypto), other = '00000000-0000-0000-0000-000000000003';
    await store.read(INSTANCE);
    const leftovers = [[GRANTS, `${INSTANCE}.bin.${randomUUID()}.tmp`], [FORMER_GRANTS, `${INSTANCE}.bin.${randomUUID()}.tmp`],
      [GRANTS, `${other}.bin.${randomUUID()}.tmp`]];
    for (const [folder, name] of leftovers) await writeFile(join(directory, folder, name), 'encrypted bearer');
    await store.forget(INSTANCE);
    assert.deepEqual(await readdir(join(directory, GRANTS)), [leftovers[2][1]]);
    assert.deepEqual(await readdir(join(directory, FORMER_GRANTS)), []);
    assert.deepEqual(await store.list(), []);
    assert.deepEqual(await readdir(join(directory, GRANTS)), []);
  });
});

test('durable writes refuse an existing file and keep the written bytes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tachiai-durable-'));
  try {
    const file = join(directory, 'record.bin');
    await writeSynced(file, Buffer.from('first'));
    await assert.rejects(writeSynced(file, Buffer.from('second')), { code: 'EEXIST' });
    assert.equal(await readFile(file, 'utf8'), 'first');
    if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
    await syncDirectory(directory);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a valid record beside a former file keeps the record and deletes the former file', async () => {
  await withFormer(async (directory, crypto) => {
    const store = new AbemaAccountStore(directory, crypto);
    const grant = decodedAbemaGrant(core, token(), USER, NOW + 1);
    const saved = await store.replace(INSTANCE, grant, NOW + 1);
    // As if an older copy of the former file were left by an interrupted migration.
    await writeFile(join(directory, FORMER_GRANTS, `${INSTANCE}.bin`), await crypto.encrypt(JSON.stringify(FORMER_ACCOUNT)));
    assert.deepEqual(await store.read(INSTANCE), saved);
    assert.deepEqual(await readdir(join(directory, FORMER_GRANTS)), []);
  });
});

// A manual clock: timers run only when the test advances time.
function clock(start = NOW) {
  let now = start, next = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout: (run, ms) => { const id = next++; timers.set(id, { at: now + ms, run }); return id; },
    clearTimeout: id => { timers.delete(id); },
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) if (timer.at <= now && timers.delete(id)) timer.run();
    },
    // Runs every timer due within `ms`, in order and at its own time,
    // including those scheduled meanwhile, letting promises settle between.
    async flow(ms) {
      const end = now + ms;
      for (;;) {
        for (let i = 0; i < 6; i++) await settle();
        const [id, timer] = [...timers].sort((a, b) => a[1].at - b[1].at)[0] ?? [];
        if (!timer || timer.at > end) break;
        now = Math.max(now, timer.at); timers.delete(id); timer.run();
      }
      now = end;
      for (let i = 0; i < 6; i++) await settle();
    },
  };
}
function memoryStore() {
  const records = new Map(), calls = [], priors = new Map();
  return {
    records, calls, fail: undefined,
    async read(id) { calls.push('read'); if (this.fail === 'read') throw new AbemaAccountError('STORAGE_FAILED'); return records.get(id) ?? null; },
    async replace(id, grant, at, canCommit = () => true) {
      calls.push('replace'); if (this.fail === 'replace') throw new AbemaAccountError('STORAGE_FAILED');
      await this.beforeCommit?.();
      if (!canCommit()) throw new AbemaAccountError('CANCELLED');
      const prior = records.get(id) ?? null;
      const stored = { ...grant, acceptedAtMs: at, generation: (prior?.generation ?? 0) + 1 }; records.set(id, stored); priors.set(id, { stored, prior });
      await this.afterCommit?.();
      return stored;
    },
    async rollback(id, replaced) {
      calls.push('rollback'); const kept = priors.get(id); priors.delete(id);
      if (!kept || kept.stored !== replaced || records.get(id) !== replaced) throw new AbemaAccountError('STORAGE_FAILED');
      if (kept.prior) records.set(id, kept.prior); else records.delete(id);
      return kept.prior;
    },
    async forget(id) { calls.push('forget'); records.delete(id); },
  };
}
// The window and the route: replies by URL suffix, and the attempt for the test to drive.
function host(replies = {}) {
  const value = {
    attempt: undefined, windows: 0, closes: 0, resets: 0, requests: [], lists: [], histories: [], openResult: true, currentRoute: 'system',
    route: () => value.currentRoute, cleared: [],
    // Automatic renewals: each hidden browser's attempt and when it began;
    // `renewWith` answers it (a grant, undefined, 'hang' or a function).
    renewals: [], renewWith: undefined, assigned: true, routeAssigned: () => value.assigned,
    async renew(attempt, signal) {
      value.renewals.push({ attempt, at: value.clock?.now() });
      const answer = typeof value.renewWith === 'function' ? await value.renewWith(attempt, signal) : value.renewWith;
      if (answer === 'hang') return new Promise(resolve => signal.addEventListener('abort', () => resolve(undefined)));
      return answer;
    },
    async clear(id) { value.cleared.push(id); },
    async open(attempt, fresh) {
      if (!value.openResult) return undefined;
      if (fresh) value.resets++;
      value.attempt = attempt; value.windows++; return { close: () => { value.closes++; } };
    },
    async request(_id, url, bearer, signal, response) {
      value.requests.push({ path: new URL(url).pathname, bearer });
      if (new URL(url).pathname === '/v1/mylist') value.lists.push({ url, response });
      if (new URL(url).pathname === '/v1/video/viewing/histories') value.histories.push({ url, response });
      const list = typeof replies.myList === 'function' ? replies.myList(url) : replies.myList;
      const history = typeof replies.history === 'function' ? replies.history(url) : replies.history;
      const reply = url.endsWith('/email') ? replies.email ?? { status: 200, body: '{"email":"a@example.com"}' } :
        new URL(url).pathname === '/v1/mylist' ? list ?? { status: 200, body: '{"mylist":[]}' } :
        new URL(url).pathname === '/v1/video/viewing/histories' ? history ?? { status: 200, body: '{"histories":[]}' } :
        replies.profile ?? { status: 200, body: `{"profile":{"userId":"${USER}"}}` };
      if (reply === 'hang') return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('aborted'))));
      if (reply === 'fail') throw Error('network');
      return reply;
    },
  };
  return value;
}
const settle = () => new Promise(resolve => setImmediate(resolve));
// My List through the shared core, as the accounts use it.
const ABEMA_MY_LIST_RESPONSE_LIMIT = 512 * 1024;
const parseAbemaMyList = body => myList.parseAbemaCollection(core, 'myList', body);
const abemaMyListUrl = next => myList.abemaCollectionUrl(core, 'myList', next);
const abemaMyListRetryAt = (header, now) => myList.abemaMyListRetryAt(core, header, now);
const myListJsonContentType = type => myList.abemaMyListResponse(core).contentType(type);
// The renewal plans kept between runs, in memory; `fail` refuses reads or writes.
function memoryLedger(entries = []) {
  return {
    entries, writes: 0, fail: undefined,
    async read() { if (this.fail) throw Error('storage'); return structuredClone(this.entries); },
    async write(value) { if (this.fail) throw Error('storage'); this.writes++; this.entries = structuredClone(value); },
  };
}
async function accounts(replies, store = memoryStore(), ledger = memoryLedger(), start = NOW) {
  const time = clock(start), window = host(replies);
  window.clock = time;
  let changes = 0;
  const value = new AbemaAccounts(store, window, () => { changes++; }, { core, ledger }, time);
  value.status(INSTANCE);
  await settle();
  return { value, time, window, store, ledger, changes: () => changes, view: () => value.status(INSTANCE) };
}

test('connecting verifies the captured grant over the route on return, then saves it', async () => {
  const { value, window, store, view } = await accounts();
  assert.deepEqual(view(), { status: 'MISSING', progress: 'IDLE', busy: false, connected: false, saved: false, expired: false, canForget: true, canCancel: false,
    myList: 'AUTHORIZATION_REQUIRED', history: 'AUTHORIZATION_REQUIRED', canContinue: false, returns: 0 });
  assert.equal(await value.connect(INSTANCE), true);
  // The sign-in window covers the app, which goes to the background as
  // Android's sign-in browser takes it there (#1249).
  assert.deepEqual(view(), { status: 'PAUSED', progress: 'IDLE', busy: false, connected: false, saved: false, expired: false, canForget: true, canCancel: true,
    myList: 'AUTHORIZATION_REQUIRED', history: 'AUTHORIZATION_REQUIRED', canContinue: false, returns: 0 });
  assert.equal(window.resets, 0);
  assert.equal(await value.connect(INSTANCE), false);
  assert.equal(await value.check(INSTANCE), false);
  // The latest observed grant is the one verified, as on Android.
  window.attempt.candidate(decodedAbemaGrant(core, token({ sub: 'other_user' }), 'other_user', NOW));
  const bearer = token();
  window.attempt.candidate(decodedAbemaGrant(core, bearer, USER, NOW));
  window.attempt.closed();
  await settle(); await settle();
  await settle();
  // A verified account then proves My List and History, each with its first page.
  assert.deepEqual(window.requests, [{ path: `/v1/users/${USER}`, bearer }, { path: `/v1/users/${USER}/email`, bearer }, { path: '/v1/mylist', bearer },
    { path: '/v1/video/viewing/histories', bearer }]);
  assert.deepEqual(view(), { status: 'CONNECTED', progress: 'IDLE', busy: false, connected: true, saved: true, expired: false, canForget: true, canCancel: false,
    myList: 'AVAILABLE', history: 'AVAILABLE', canContinue: false, returns: 1 });
  assert.equal(store.records.get(INSTANCE).generation, 1);
  assert.equal(window.attempt.current(), false);
  // Open account then Sign in again: the browser is cleared first; the account is kept until a new one is verified.
  assert.equal(await value.connect(INSTANCE, true), true);
  assert.equal(window.resets, 1);
  window.attempt.closed();
  await settle();
  // Back in the foreground the account needs the check the page then asks for.
  assert.deepEqual([view().status, view().returns], ['UNVERIFIED', 2]);
  assert.equal(store.records.get(INSTANCE).generation, 1);
  assert.equal(await value.check(INSTANCE, true), true);
  assert.equal(view().status, 'CONNECTED');
});

test('a refused, unregistered or mismatched account is not saved', async () => {
  for (const [replies, status] of [[{ profile: { status: 200, body: '{"profile":{"userId":"someone_else"}}' } }, 'NOT_VERIFIED'],
    [{ profile: { status: 401 } }, 'NOT_VERIFIED'], [{ profile: { status: 500 } }, 'NOT_VERIFIED'], [{ email: { status: 404 } }, 'NOT_VERIFIED'],
    [{ email: { status: 200, body: '{"email":null}' } }, 'NOT_VERIFIED'], [{ email: { status: 503 } }, 'NOT_VERIFIED'],
    [{ profile: 'fail' }, 'TEMPORARY']]) {
    const { value, window, store, view } = await accounts(replies);
    await value.connect(INSTANCE);
    window.attempt.candidate(decodedAbemaGrant(core, token(), USER, NOW));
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
  window.attempt.candidate(decodedAbemaGrant(core, token(), USER, NOW));
  assert.equal(value.cancel(INSTANCE), true);
  assert.equal(window.closes, 1);
  window.attempt.closed();
  await settle();
  assert.deepEqual([view().status, view().canCancel, window.requests.length, store.records.size], ['MISSING', false, 0, 0]);
  await value.connect(INSTANCE);
  const attempt = window.attempt;
  attempt.candidate(decodedAbemaGrant(core, token(), USER, NOW));
  time.advance(600_000);
  assert.equal(attempt.current(), false);
  // The deadline closes the window; back in the foreground the status is the
  // base one, as Android's resume sets it.
  assert.deepEqual([view().status, view().canCancel, window.closes], ['MISSING', false, 2]);
  attempt.closed();
  await settle();
  assert.equal(window.requests.length, 0);
  // The window ending the sign-in itself (route, region, TLS) verifies nothing.
  await value.connect(INSTANCE);
  window.attempt.candidate(decodedAbemaGrant(core, token(), USER, NOW));
  window.attempt.refused();
  window.attempt.closed();
  await settle();
  assert.deepEqual([view().status, view().canCancel, view().progress, window.requests.length], ['MISSING', false, 'IDLE', 0]);
  // A window that cannot open is a temporary failure.
  window.openResult = false;
  assert.equal(await value.connect(INSTANCE), false);
  assert.deepEqual([view().status, view().canCancel], ['TEMPORARY', false]);
});

test('a sign-in that ends unsaved is noted once; a saved one is not (#1937)', async () => {
  const time = clock(NOW), window = host(), lines = [];
  window.clock = time;
  const value = new AbemaAccounts(memoryStore(), window, () => {}, { core, ledger: memoryLedger(),
    diagnostic: (tag, fields) => lines.push(core.diagnosticLine(tag, fields)) }, time);
  value.status(INSTANCE);
  await settle();
  const unsaved = () => lines.filter(line => line === 'TachiaiAbemaAccount event=ENDED_UNSAVED').length;
  await value.connect(INSTANCE);
  window.attempt.candidate(decodedAbemaGrant(core, token(), USER, NOW));
  assert.equal(value.cancel(INSTANCE), true);
  window.attempt.closed();
  await settle();
  assert.equal(unsaved(), 1);
  await value.connect(INSTANCE);
  window.attempt.candidate(decodedAbemaGrant(core, token(), USER, NOW));
  window.attempt.closed();
  await settle(); await settle(); await settle();
  assert.equal(value.status(INSTANCE).status, 'CONNECTED');
  assert.equal(unsaved(), 1);
  // Nothing but closed names reaches a line.
  assert.equal(lines.some(line => /user_|https|example|\./.test(line)), false);
});

test('a route change or Cancel before the save commits saves nothing', async () => {
  {
    const { value, window, store, view } = await accounts();
    await value.connect(INSTANCE);
    window.attempt.candidate(decodedAbemaGrant(core, token(), USER, NOW));
    window.currentRoute = '1b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60';
    assert.equal(window.attempt.current(), false);
    window.attempt.closed();
    await settle(); await settle();
    assert.deepEqual([view().status, store.records.size], ['TEMPORARY', 0]);
  }
  const { value, window, store, view } = await accounts();
  store.beforeCommit = async () => { value.cancel(INSTANCE); };
  await value.connect(INSTANCE);
  window.attempt.candidate(decodedAbemaGrant(core, token(), USER, NOW));
  window.attempt.closed();
  await settle(); await settle(); await settle();
  assert.deepEqual([view().status, view().saved, store.records.size, store.calls.includes('replace')], ['MISSING', false, 0, true]);
});

test('a replaced route ends the sign-in as cancelled, with or without a grant', async () => {
  for (const how of ['refused', 'closed']) {
    const { value, window, store, view } = await accounts();
    await value.connect(INSTANCE);
    window.attempt.candidate(decodedAbemaGrant(core, token(), USER, NOW));
    window.currentRoute = 'system#2';
    assert.equal(window.attempt.current(), false);
    // Captured after the change: refused.
    window.attempt.candidate(decodedAbemaGrant(core, token(), USER, NOW));
    if (how === 'refused') window.attempt.refused(); else window.attempt.closed();
    await settle(); await settle();
    // Ended by the window, the sign-in fails before the app returns to the
    // foreground, whose base status follows; a returned grant fails after it.
    assert.deepEqual([view().status, view().canCancel, window.requests.length, store.records.size],
      [how === 'refused' ? 'MISSING' : 'TEMPORARY', false, 0, 0], how);
  }
  // Without a grant, closing after a route change ends the sign-in at once.
  const { value, window, view } = await accounts();
  await value.connect(INSTANCE);
  window.currentRoute = 'other#3';
  window.attempt.closed();
  await settle();
  assert.deepEqual([view().status, view().canCancel], ['MISSING', false]);
});

test('deleting an instance ends its sign-in, deletes its grant and clears its browser; a racing save is not kept', async () => {
  const { value, window, store, view } = await accounts();
  store.records.set(INSTANCE, { ...decodedAbemaGrant(core, token(), USER, NOW), acceptedAtMs: NOW, generation: 1 });
  await value.connect(INSTANCE);
  window.attempt.candidate(decodedAbemaGrant(core, token(), USER, NOW));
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
  const { value, window } = await accounts({ email: 'hang' });
  const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  for (let n = 0; n < 40; n++) { value.status(id(n)); await settle(); }
  assert.equal(value.status(id(0)).status, 'MISSING');
  // One sign-in window at a time; each returned grant's verification stays busy.
  for (let n = 100; n < 132; n++) {
    assert.equal(await value.connect(id(n)), true);
    window.attempt.candidate(decodedAbemaGrant(core, token(), USER, NOW));
    window.attempt.closed(); await settle();
    assert.equal(value.status(id(n)).progress, 'CHECKING');
  }
  assert.throws(() => value.status(id(200)), refusedWith('REFUSED'));
});

test('Cancel during verification drops it; a stalled check reaches its time limit', async () => {
  const { value, window, store, time, view } = await accounts({ email: 'hang' });
  await value.connect(INSTANCE);
  window.attempt.candidate(decodedAbemaGrant(core, token(), USER, NOW));
  window.attempt.closed();
  await settle();
  assert.deepEqual([view().progress, view().busy, view().canCancel], ['CHECKING', true, true]);
  value.cancel(INSTANCE);
  await settle();
  assert.deepEqual([view().status, view().progress, view().busy, store.records.size], ['MISSING', 'IDLE', false, 0]);
  store.records.set(INSTANCE, { ...decodedAbemaGrant(core, token(), USER, NOW), acceptedAtMs: NOW, generation: 4 });
  const checking = value.check(INSTANCE);
  await settle();
  time.advance(15_000);
  assert.equal(await checking, false);
  assert.equal(view().status, 'TEMPORARY');
});

test('a hidden page pauses the account as Android\'s background does: a check ends, validation and My List go; a sign-in waits (#1245)', async () => {
  const store = memoryStore();
  store.records.set(INSTANCE, { ...decodedAbemaGrant(core, token(), USER, NOW), acceptedAtMs: NOW, generation: 1 });
  const replies = {};
  const { value, window, view } = await accounts(replies, store);
  assert.equal(await value.check(INSTANCE, true), true); await settle();
  assert.deepEqual([view().status, view().myList], ['CONNECTED', 'AVAILABLE']);
  value.setForeground(false);
  assert.deepEqual([view().status, view().progress, view().busy, view().connected, view().myList], ['PAUSED', 'IDLE', false, false, 'NOT_VERIFIED']);
  // No action starts while hidden, as Android's controller refuses them.
  assert.equal(await value.check(INSTANCE), false);
  assert.equal(await value.connect(INSTANCE), false);
  assert.equal(window.windows, 0);
  // Shown again, the account needs a fresh check, which the page asks for.
  value.setForeground(true);
  assert.deepEqual([view().status, view().progress, view().connected], ['UNVERIFIED', 'IDLE', false]);
  assert.equal(await value.check(INSTANCE, true), true); await settle();
  assert.equal(view().status, 'CONNECTED');
  // A check in progress ends when hidden; it changes nothing afterwards.
  replies.profile = 'hang';
  const checking = value.check(INSTANCE);
  await settle();
  assert.equal(view().progress, 'CHECKING');
  value.setForeground(false);
  assert.deepEqual([view().status, view().progress, view().busy], ['PAUSED', 'IDLE', false]);
  assert.equal(await checking, false);
  assert.deepEqual([view().status, view().progress, view().busy], ['PAUSED', 'IDLE', false]);
  value.setForeground(true);
  // A sign-in window keeps the accounts in the background (#1249) whether
  // the page is shown or not; its sign-in continues with Cancel offered.
  delete replies.profile;
  assert.equal(await value.connect(INSTANCE), true);
  const returns = view().returns;
  assert.deepEqual([view().status, view().progress, view().canCancel], ['PAUSED', 'IDLE', true]);
  value.setForeground(false); value.setForeground(true);
  assert.deepEqual([view().status, view().progress, view().canCancel, view().returns], ['PAUSED', 'IDLE', true, returns]);
  // A grant returned while the page is hidden waits for the foreground.
  value.setForeground(false);
  window.requests.length = 0;
  window.attempt.candidate(decodedAbemaGrant(core, token(), USER, NOW));
  window.attempt.closed();
  await settle(); await settle(); await settle();
  assert.deepEqual([view().status, view().progress, view().canCancel, window.requests.length], ['PAUSED', 'IDLE', true, 0]);
  value.setForeground(true);
  await settle(); await settle(); await settle();
  assert.deepEqual([view().status, view().progress, view().canCancel, view().returns], ['CONNECTED', 'IDLE', false, returns + 1]);
  // Hidden during its verification, the grant waits for Finish connection,
  // as Android's dialog offers it (the core's abema_sign_in_offers_finish).
  assert.equal(await value.connect(INSTANCE), true);
  replies.email = 'hang';
  window.attempt.candidate(decodedAbemaGrant(core, token(), USER, NOW));
  window.attempt.closed();
  await settle(); await settle();
  assert.deepEqual([view().progress, view().busy, view().canContinue], ['CHECKING', true, false]);
  value.setForeground(false);
  await settle();
  assert.deepEqual([view().status, view().progress, view().busy, view().canCancel, view().canContinue], ['PAUSED', 'IDLE', false, true, false]);
  delete replies.email;
  window.requests.length = 0;
  value.setForeground(true);
  await settle(); await settle();
  assert.deepEqual([view().status, view().progress, view().canCancel, view().canContinue, window.requests.length], ['UNVERIFIED', 'IDLE', true, true, 0]);
  assert.equal(value.finish(INSTANCE), true);
  assert.equal(view().canContinue, false);
  await settle(); await settle(); await settle(); await settle();
  assert.deepEqual([view().status, view().progress, view().canCancel, view().canContinue], ['CONNECTED', 'IDLE', false, false]);
  assert.equal(value.finish(INSTANCE), false);
  // Its Cancel ends the sign-in and drops the grant.
  assert.equal(await value.connect(INSTANCE), true);
  replies.email = 'hang';
  window.attempt.candidate(decodedAbemaGrant(core, token(), USER, NOW));
  window.attempt.closed();
  await settle(); await settle();
  value.setForeground(false); value.setForeground(true);
  assert.equal(view().canContinue, true);
  assert.equal(value.cancel(INSTANCE), true);
  assert.deepEqual([view().canContinue, view().canCancel, value.finish(INSTANCE)], [false, false, false]);
  delete replies.email;
});

// Desktop's account handling follows Android's through the core (#1374).
test('a check shows the saved account\'s base status as it begins, whatever the status was', async () => {
  const replies = { profile: 'fail' };
  const { value, view } = await accounts(replies, saved());
  assert.equal(await value.check(INSTANCE, true), false);
  assert.equal(view().status, 'TEMPORARY');
  replies.profile = 'hang';
  const checking = value.check(INSTANCE);
  assert.deepEqual([view().status, view().progress], ['UNVERIFIED', 'CHECKING']);
  value.setForeground(false);
  assert.equal(await checking, false);
});

test('a clock set back during a check ends it as temporary; the account is kept and checked again later', async () => {
  const store = saved();
  const { value, window, time, view } = await accounts({}, store);
  const request = window.request.bind(window);
  // The profile answers 10 seconds later; the clock is then set back 5 seconds,
  // still after the check began.
  window.request = async (...args) => {
    const reply = await request(...args);
    time.advance(new URL(args[1]).pathname.endsWith('/email') ? -5_000 : 10_000);
    return reply;
  };
  assert.equal(await value.check(INSTANCE, true), false);
  assert.deepEqual([view().status, view().saved, store.records.get(INSTANCE).generation], ['TEMPORARY', true, 1]);
  window.request = request;
  time.advance(10_000);
  assert.equal(await value.check(INSTANCE), true);
  assert.equal(view().status, 'CONNECTED');
});

// A connected account, then a sign-in whose grant is captured.
async function signingIn(replies = {}) {
  const run = await accounts(replies, saved());
  assert.equal(await run.value.check(INSTANCE, true), true); await settle();
  assert.equal(await run.value.connect(INSTANCE, true), true);
  run.window.attempt.candidate(decodedAbemaGrant(core, later(), USER, run.time.now()));
  return run;
}

test('a sign-in interrupted after its save is rolled back to the earlier account', async () => {
  for (const how of ['cancel', 'hide']) {
    const { value, window, store, view } = await signingIn();
    const prior = store.records.get(INSTANCE);
    store.afterCommit = () => { if (how === 'cancel') value.cancel(INSTANCE); else value.setForeground(false); };
    window.attempt.closed();
    for (let i = 0; i < 8; i++) await settle();
    assert.equal(store.records.get(INSTANCE), prior, how);
    assert.ok(store.calls.includes('rollback'), how);
    // Back from the sign-in window, the earlier account waits for the page's check.
    if (how === 'cancel') assert.deepEqual([view().status, view().canCancel, view().canContinue], ['UNVERIFIED', false, false]);
    // Hidden, its grant waits for Finish connection, which saves it.
    else {
      store.afterCommit = undefined;
      value.setForeground(true);
      await settle();
      assert.deepEqual([view().status, view().canContinue], ['UNVERIFIED', true]);
      assert.equal(value.finish(INSTANCE), true);
      for (let i = 0; i < 8; i++) await settle();
      assert.deepEqual([view().status, store.records.get(INSTANCE).generation], ['CONNECTED', 2]);
    }
  }
});

test('a clock set back during a sign-in\'s verification fails it as storage did, as on Android; nothing is saved', async () => {
  const { window, time, store, view } = await signingIn();
  // Before the latest time the earlier account was found usable.
  time.advance(-60_000);
  window.attempt.closed();
  for (let i = 0; i < 8; i++) await settle();
  assert.deepEqual([view().status, view().saved, store.records.get(INSTANCE).generation, store.calls.includes('replace')],
    ['STORAGE_FAILED', true, 1, false]);
});

test('a new sign-in replaces one waiting to be finished; a check waits for it', async () => {
  const replies = {};
  const { value, window, store, view } = await signingIn(replies);
  replies.email = 'hang';
  window.attempt.closed();
  await settle(); await settle();
  value.setForeground(false); value.setForeground(true);
  delete replies.email;
  assert.deepEqual([view().canCancel, view().canContinue], [true, true]);
  // Reading or checking waits for the sign-in, as Android's maintenance does.
  assert.equal(await value.check(INSTANCE), false);
  assert.equal(await value.check(INSTANCE, true), false);
  // Sign in again starts afresh: the waiting grant is dropped, never verified.
  const windows = window.windows;
  window.requests.length = 0;
  assert.equal(await value.connect(INSTANCE, true), true);
  assert.deepEqual([window.windows, view().canContinue, view().canCancel, window.requests.length], [windows + 1, false, true, 0]);
  window.attempt.closed();
  await settle(); await settle();
  assert.deepEqual([view().canCancel, store.records.get(INSTANCE).generation, window.requests.length], [false, 1, 0]);
});

test('an action publishes its progress before it returns to the page; Connect while a check runs is refused without a window', async () => {
  const store = memoryStore();
  store.records.set(INSTANCE, { ...decodedAbemaGrant(core, token(), USER, NOW), acceptedAtMs: NOW, generation: 1 });
  const { value, window, time, view, changes } = await accounts({ profile: 'hang' }, store);
  // The check made when the section opens is busy from the start, as Android's
  // runAction publishes Reading… synchronously.
  let before = changes();
  const checking = value.check(INSTANCE, true);
  assert.deepEqual([view().progress, view().busy], ['READING', true]);
  assert.ok(changes() > before);
  await settle(); await settle();
  assert.deepEqual([view().progress, view().busy], ['CHECKING', true]);
  // Android disables Connect by email while busy and its controller refuses
  // the action; nothing opens and the check's progress stays.
  before = changes();
  assert.equal(await value.connect(INSTANCE), false);
  assert.equal(await value.connect(INSTANCE, true), false);
  assert.equal(await value.check(INSTANCE), false);
  assert.deepEqual([window.windows, view().progress, view().busy, view().canCancel, changes()], [0, 'CHECKING', true, false, before]);
  // The check ends at its time limit; Connect is then admitted.
  time.advance(15_000);
  assert.equal(await checking, false);
  assert.deepEqual([view().status, view().progress, view().busy], ['TEMPORARY', 'IDLE', false]);
  // Through the bridge, Opening sign-in… is published before the answer.
  const sender = { id: 7, mainFrame: { processId: 1, routingId: 1 } }, handlers = new Map();
  installAbemaAccountIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, new Set([sender]), value);
  const app = { sender, senderFrame: { url: APP_ENTRY, origin: 'tachiai://app', parent: null, processId: 1, routingId: 1 } };
  before = changes();
  assert.deepEqual(handlers.get(ABEMA_ACCOUNT_CHANNELS.connect)(app, INSTANCE), { ok: true });
  assert.deepEqual([view().progress, view().busy, view().canCancel], ['PREPARING', true, true]);
  assert.ok(changes() > before);
  await settle();
  assert.deepEqual([window.windows, view().status, view().progress, view().busy, view().canCancel], [1, 'PAUSED', 'IDLE', false, true]);
});

test('checking validates the saved account; expiry needs reconnection; Forget deletes only the grant', async () => {
  const store = memoryStore();
  store.records.set(INSTANCE, { ...decodedAbemaGrant(core, token(), USER, NOW), acceptedAtMs: NOW - 1, generation: 3 });
  const { value, window, time, view, changes } = await accounts({}, store);
  assert.deepEqual([view().status, view().saved], ['UNVERIFIED', true]);
  assert.equal(await value.check(INSTANCE, true), true);
  assert.deepEqual([view().status, view().connected], ['CONNECTED', true]);
  assert.equal(window.requests.length, 3);
  // A failed later connection keeps the saved account; its validation ended
  // when the sign-in window took the app to the background, as on Android.
  await value.connect(INSTANCE);
  window.attempt.candidate(decodedAbemaGrant(core, token({ sub: 'x2' }), 'x2', NOW));
  window.attempt.closed();
  await settle(); await settle();
  assert.equal(view().status, 'NOT_VERIFIED');
  assert.equal(await value.check(INSTANCE), true);
  assert.equal(view().status, 'CONNECTED');
  assert.equal(store.records.get(INSTANCE).userId, USER);
  // Expiry after renewals that failed: the saved grant is kept and needs reconnection.
  const before = changes();
  time.advance(3_600_000);
  assert.ok(changes() > before);
  assert.deepEqual([view().status, view().expired, view().connected], ['RECONNECT_REQUIRED', true, false]);
  const checking = value.check(INSTANCE);
  await time.flow(90_000);
  assert.equal(await checking, false);
  assert.deepEqual([view().status, view().saved], ['RECONNECT_REQUIRED', true]);
  assert.equal(await value.forget(INSTANCE), true);
  assert.deepEqual([view().status, view().saved, view().progress], ['MISSING', false, 'IDLE']);
  assert.equal(store.records.size, 0);
  assert.equal(window.resets, 0);
  // Rejected and unreachable checks.
  for (const [replies, status] of [[{ profile: { status: 403 } }, 'NOT_VERIFIED'], [{ email: { status: 500 } }, 'TEMPORARY'], [{ profile: 'fail' }, 'TEMPORARY']]) {
    const saved = memoryStore();
    saved.records.set(INSTANCE, { ...decodedAbemaGrant(core, token(), USER, NOW), acceptedAtMs: NOW, generation: 1 });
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
  assert.deepEqual(Object.keys(state).sort(), ['busy', 'canCancel', 'canContinue', 'canForget', 'connected', 'expired', 'history', 'myList', 'progress', 'returns', 'saved', 'status']);
  assert.deepEqual(handlers.get(ABEMA_ACCOUNT_CHANNELS.connect)(app, INSTANCE), { ok: true });
  for (const [event, ...args] of [[app], [app, INSTANCE, 'x'], [app, 'x'], [app, INSTANCE.toUpperCase()], [app, 7],
    [{ sender, senderFrame: { ...app.senderFrame, url: 'https://abema.tv/', origin: 'https://abema.tv' } }, INSTANCE],
    [{ sender: { id: 8, mainFrame: sender.mainFrame }, senderFrame: app.senderFrame }, INSTANCE]])
    for (const channel of [ABEMA_ACCOUNT_CHANNELS.status, ABEMA_ACCOUNT_CHANNELS.forget])
      assert.throws(() => handlers.get(channel)(event, ...args), /Refused/);
});

test('the sign-in window\'s texts are the core\'s, which Android shows too', () => {
  const vectors = JSON.parse(readFileSync(new URL('../../../conformance/provider/abema/approval-text.json', import.meta.url), 'utf8'));
  const english = new Map(vectors.cases.map(({ input, expected }) => [input.line, expected.parts.map(part => part.text).join('')]));
  const text = approvalText(core);
  assert.equal(Object.keys(text).length, 11);
  for (const [key, value] of Object.entries(text)) assert.equal(value, english.get(key), key);
  assert.throws(() => approvalText({ abemaApprovalText: () => ({ parts: [{ kind: 'time', epochMs: 0 }] }) }), /REFUSED/);
});

test('the sign-in window\'s bar takes its content\'s height, between its heading and half the window', () => {
  assert.equal(APPROVAL_BAR_MIN_HEIGHT, 48);
  // Whole CSS pixels times the bar's zoom, rounded up so no line is cut.
  assert.equal(approvalBarHeight(129.4, 1, 820), 130);
  assert.equal(approvalBarHeight(194, 1, 820), 194);
  assert.equal(approvalBarHeight(100, 1.5, 820), 150);
  // Never shorter than the heading, never more than half the window.
  assert.equal(approvalBarHeight(0, 1, 820), 48);
  assert.equal(approvalBarHeight(-20, 1, 820), 48);
  assert.equal(approvalBarHeight(1000, 1, 820), 410);
  assert.equal(approvalBarHeight(1000, 1, 481), 240);
  assert.equal(approvalBarHeight(1000, 1, 60), 48);
  for (const [reported, zoom] of [[NaN, 1], [Infinity, 1], ['130', 1], [undefined, 1], [null, 1], [130, 0], [130, -1], [130, NaN]])
    assert.equal(approvalBarHeight(reported, zoom, 820), 48, String(reported));
});

test('the sign-in window is wide enough for ABEMA\'s desktop site, within 90% of the display\'s work area', () => {
  assert.deepEqual(APPROVAL_WINDOW, { width: 1280, height: 900, minWidth: 360, minHeight: 480, workAreaShare: 0.9 });
  // A large display: the full default size, centred in the work area (offset by panels).
  assert.deepEqual(approvalWindowBounds({ x: 0, y: 32, width: 2560, height: 1408 }), { x: 640, y: 286, width: 1280, height: 900 });
  // A second display to the left.
  assert.deepEqual(approvalWindowBounds({ x: -1920, y: 0, width: 1920, height: 1040 }), { x: -1600, y: 70, width: 1280, height: 900 });
  // Smaller work areas: 90% each way, floored.
  assert.deepEqual(approvalWindowBounds({ x: 0, y: 0, width: 1280, height: 800 }), { x: 64, y: 40, width: 1152, height: 720 });
  assert.deepEqual(approvalWindowBounds({ x: 0, y: 0, width: 1011, height: 699 }), { x: 51, y: 35, width: 909, height: 629 });
  // Never below the window's minimum; a smaller work area keeps its top left.
  assert.deepEqual(approvalWindowBounds({ x: 10, y: 20, width: 300, height: 400 }), { x: 10, y: 20, width: 360, height: 480 });
  assert.deepEqual(approvalWindowBounds({ x: 0, y: 0, width: 380, height: 500 }), { x: 10, y: 10, width: 360, height: 480 });
});

// My List (#882): Android's AbemaMyListProjectionTest fixtures, the request
// it sends, and the collection binding's access and browse rules.
const myListFixture = () => ({ mylist: [{ contentId: 'one', contentType: 'CONTENT_TYPE_PROGRAM' }], dataSet: { programs: [{ id: 'one', title: 'Episode' }] } });
const myListBody = value => JSON.stringify(value);
const listRefused = body => assert.throws(() => parseAbemaMyList(body), refusedWith('REFUSED'), body.slice(0, 60));

test('My List pages join typed references to their dataset rows exactly, as on Android, keeping only identity and title', () => {
  const page = parseAbemaMyList(`{
    "mylist":[
      {"contentId":"same","contentType":"CONTENT_TYPE_SERIES"},
      {"contentId":"same","contentType":"CONTENT_TYPE_PROGRAM"},
      {"contentId":"slot-1","contentType":"CONTENT_TYPE_SLOT","slotGroupId":"group-1","slotIds":["slot-1"]},
      {"contentId":"group-1","contentType":"CONTENT_TYPE_SLOT_GROUP"},
      {"contentId":"event-1","contentType":"CONTENT_TYPE_LIVE_EVENT"}
    ],"dataSet":{
      "programs":[{"id":"same","title":"Episode","terms":[],"mediaStatus":{"unknown":true}}],
      "series":[{"id":"same","title":"Series"}],
      "slots":[{"id":"slot-1","title":"Future slot","channelId":"sumo","startAt":9999999999}],
      "slotGroups":[{"id":"group-1","title":"Group"}],
      "liveEvents":[{"id":"event-1","title":"Event","alias":"different-alias","realTime":{"startAt":9999999999}}]
    },"paging":{"next":"opaque+/=continuation"},"position":12345
  }`);
  assert.deepEqual(page.entries.map(entry => [entry.resource.kind, entry.resource.identity, entry.resource.intent]), [
    ['series', 'same', 'COLLECTION'], ['episode', 'same', 'VIDEO'], ['slot', 'sumo/slot-1', 'BROADCAST'], ['slot_group', 'group-1', 'COLLECTION'],
    ['live_event', 'event-1', 'BROADCAST']]);
  assert.ok(page.entries.every(entry => entry.availability === 'UNKNOWN' && Object.keys(entry).sort().join() === 'availability,resource,title'));
  assert.equal(page.next, 'opaque+/=continuation');
  // Empty is distinct from missing references or an unjoined dataset.
  assert.deepEqual(parseAbemaMyList('{"mylist":[],"dataSet":{},"paging":{"next":""}}'), { entries: [] });
  assert.deepEqual(parseAbemaMyList('{"mylist":[]}'), { entries: [] });
  for (const body of ['{"dataSet":{}}', '{"mylist":[{"contentId":"one","contentType":"CONTENT_TYPE_PROGRAM"}]}',
    '{"mylist":[{"contentId":"one","contentType":"CONTENT_TYPE_PROGRAM"}],"dataSet":{"series":[{"id":"one","title":"Wrong type"}]}}',
    '{"mylist":[{"contentId":"one","contentType":"CONTENT_TYPE_UNKNOWN"}],"dataSet":{}}',
    '{"mylist":[{"contentId":"one","contentType":"CONTENT_TYPE_CHANNEL"}],"dataSet":{}}',
    '{"mylist":[],"dataSet":{"programs":null}}', '{"mylist":[],"paging":{"next":null}}', '{"mylist":null}'])
    listRefused(body);
  // Repeated references collapse; a duplicate dataset id cannot substitute a title.
  const repeated = myListFixture(); repeated.mylist.push({ ...repeated.mylist[0] });
  assert.equal(parseAbemaMyList(myListBody(repeated)).entries.length, 1);
  repeated.dataSet.programs.push({ id: 'one', title: 'Substituted' });
  listRefused(myListBody(repeated));
});

test('My List refuses relaxed JSON, unsafe titles, oversized pages and bad continuations, as on Android', () => {
  for (const body of ['{"mylist":[],"my\\u006cist":[],"dataSet":{}}', '{"mylist":[],"ignored":{"key":1,"key":2}}', "{'mylist':[]}",
    '{"mylist":[],}', '{"mylist":[]}null', '{"mylist":[],"ignored":"\\ud800"}', '{"mylist":[],"ignored":01}', '{"mylist":[],"ignored":[,]}'])
    listRefused(body);
  const titled = title => { const value = myListFixture(); value.dataSet.programs[0].title = title; return myListBody(value); };
  assert.equal(parseAbemaMyList(titled(' Unicode \u{1F600} ')).entries[0].title, 'Unicode \u{1F600}');
  for (const title of ['', ' ', 'bad‍title', 'bad\u0000title', 'x'.repeat(161)]) listRefused(titled(title));
  const many = myListFixture();
  for (let i = 0; i < 20; i++) many.mylist.push({ contentId: 'one', contentType: 'CONTENT_TYPE_PROGRAM' });
  listRefused(myListBody(many));
  const rows = myListFixture(); rows.dataSet.programs = Array.from({ length: 501 }, (_, i) => ({ id: `p-${i}`, title: 'Title' }));
  listRefused(myListBody(rows));
  listRefused('{"mylist":[],"ignored":' + '['.repeat(33) + '0' + ']'.repeat(33) + '}');
  listRefused('{"mylist":[],"ignored":[' + Array(16_001).fill('0').join(',') + ']}');
  listRefused('{"mylist":[],"ignored":"' + 'あ'.repeat(ABEMA_MY_LIST_RESPONSE_LIMIT / 3) + '"}');
  // Within Android's bounds: deeper and larger than the account responses allow.
  assert.deepEqual(parseAbemaMyList('{"mylist":[],"ignored":' + '['.repeat(31) + '0' + ']'.repeat(31) + '}'), { entries: [] });
  assert.deepEqual(parseAbemaMyList('{"mylist":[],"ignored":[' + Array(5000).fill('0').join(',') + ']}'), { entries: [] });
  for (const next of ['\n', 'x'.repeat(2049), 'next​']) listRefused(myListBody({ ...myListFixture(), paging: { next } }));
  // The one fixed request; ABEMA's continuation is form-encoded as Android's URLEncoder does.
  const first = abemaMyListUrl();
  assert.equal(first, 'https://api.p-c3-e.abema-tv.com/v1/mylist?limit=20&order=updated_at_desc&withDataSet=true&include=liveEvent');
  const next = abemaMyListUrl(parseAbemaMyList(myListBody({ ...myListFixture(), paging: { next: 'next+/=&limit=100' } })).next);
  assert.equal(next, `${first}&next=next%2B%2F%3D%26limit%3D100`);
  assert.equal(abemaMyListUrl('a b*~é'), `${first}&next=a+b*%7E%C3%A9`);
  for (const url of [first, next]) assert.ok(abemaApprovalResourceAllowed(core, url), url);
  assert.throws(() => abemaMyListUrl(''), refusedWith('REFUSED'));
});

test('a rate-limited My List waits for Retry-After, bounded to a day, or a minute without one', () => {
  assert.equal(abemaMyListRetryAt('120', NOW), NOW + 120_000);
  assert.equal(abemaMyListRetryAt('99999999999999999', NOW), NOW + 86_400_000);
  assert.equal(abemaMyListRetryAt(undefined, NOW), NOW + 60_000);
  assert.equal(abemaMyListRetryAt('soon', NOW), NOW + 60_000);
  assert.equal(abemaMyListRetryAt(new Date(NOW + 5000).toUTCString(), NOW), NOW + 5000);
  assert.equal(abemaMyListRetryAt(new Date(NOW - 5000).toUTCString(), NOW), NOW);
  assert.equal(abemaMyListRetryAt(new Date(NOW + 3 * 86_400_000).toUTCString(), NOW), NOW + 86_400_000);
});

async function connectedAccounts(replies) {
  const store = memoryStore();
  store.records.set(INSTANCE, { ...decodedAbemaGrant(core, token(), USER, NOW), acceptedAtMs: NOW - 1, generation: 1 });
  const run = await accounts(replies, store);
  return run;
}
const pageOf = (ids, next) => ({ status: 200, body: myListBody({ mylist: ids.map(id => ({ contentId: id, contentType: 'CONTENT_TYPE_PROGRAM' })),
  dataSet: { programs: ids.map(id => ({ id, title: `Title ${id}` })) }, ...(next ? { paging: { next } } : {}) }) });

test('a clock set back before the latest validation needs reconnection until it passes it again, as on Android', async () => {
  const store = memoryStore();
  store.records.set(INSTANCE, { ...decodedAbemaGrant(core, token(), USER, NOW), acceptedAtMs: NOW - 1, generation: 3 });
  const { value, time, view } = await accounts({}, store);
  time.advance(60_000);
  assert.equal(await value.check(INSTANCE, true), true);
  assert.equal(view().status, 'CONNECTED');
  // Still after the grant's acceptance, but before the time it was validated at.
  time.advance(-30_000);
  assert.deepEqual([view().status, view().connected, view().expired], ['RECONNECT_REQUIRED', false, false]);
  assert.equal(await value.check(INSTANCE), false);
  assert.equal(view().status, 'RECONNECT_REQUIRED');
  time.advance(30_000);
  assert.equal(await value.check(INSTANCE), true);
  assert.equal(view().status, 'CONNECTED');
});

test('My List needs a validated account; its first page proves access and is the first browse', async () => {
  const missing = await accounts();
  assert.equal(missing.view().myList, 'AUTHORIZATION_REQUIRED');
  assert.deepEqual(await missing.value.myList(INSTANCE, null), { ok: false, failure: 'ACCESS_REQUIRED', retryAtMs: null });
  assert.equal(missing.window.lists.length, 0);
  const { value, window, view, store } = await connectedAccounts({ myList: url => url.includes('&next=') ? pageOf(['b']) : pageOf(['a'], 'provider-next') });
  // A saved account is not yet validated: no request is made for it.
  assert.equal(view().myList, 'NOT_VERIFIED');
  assert.deepEqual(await value.myList(INSTANCE, null), { ok: false, failure: 'ACCESS_REQUIRED', retryAtMs: null });
  assert.equal(window.lists.length, 0);
  assert.equal(await value.check(INSTANCE, true), true);
  // Until the first page is read, My List is still being checked.
  assert.equal(view().myList, 'CHECKING');
  await settle();
  assert.equal(view().myList, 'AVAILABLE');
  assert.deepEqual(window.lists.map(({ url }) => url), [abemaMyListUrl()]);
  const [{ response }] = window.lists;
  assert.equal(response.limit, ABEMA_MY_LIST_RESPONSE_LIMIT);
  assert.deepEqual(['application/json; charset=utf8', 'text/html'].map(response.contentType), [true, false]);
  assert.ok(window.requests.every(request => request.bearer === store.records.get(INSTANCE).bearer));
  // The proof's page is the first browse; its continuation is a single-use token.
  const first = await value.myList(INSTANCE, null);
  assert.equal(window.lists.length, 1);
  assert.deepEqual(first.entries, [{ resource: { kind: 'episode', identity: 'a', intent: 'VIDEO' }, title: 'Title a', availability: 'UNKNOWN' }]);
  assert.match(first.cursor, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.ok(!JSON.stringify(first).includes('provider-next'));
  assert.deepEqual(await value.myList(INSTANCE, crypto.randomUUID()), { ok: false, failure: 'INVALID_INPUT', retryAtMs: null });
  assert.equal(window.lists.length, 1);
  // The wrong token used up the continuation, as Android's single-use rule does.
  assert.deepEqual(await value.myList(INSTANCE, first.cursor), { ok: false, failure: 'INVALID_INPUT', retryAtMs: null });
  const again = await value.myList(INSTANCE, null);
  assert.equal(window.lists.length, 2);
  const second = await value.myList(INSTANCE, again.cursor);
  assert.deepEqual([second.ok, second.cursor, second.entries[0].title], [true, null, 'Title b']);
  assert.equal(window.lists.at(-1).url, abemaMyListUrl('provider-next'));
  assert.deepEqual(await value.myList(INSTANCE, again.cursor), { ok: false, failure: 'INVALID_INPUT', retryAtMs: null });
});

test('a refused, failed or unreadable first page leaves My List unavailable; browsing never changes the saved account', async () => {
  for (const [reply, access] of [[{ status: 401 }, 'AUTHORIZATION_REQUIRED'], [{ status: 403 }, 'AUTHORIZATION_REQUIRED'],
    [{ status: 500 }, 'NOT_VERIFIED'], [{ status: 200, body: '{"mylist":[{"contentId":"x","contentType":"CONTENT_TYPE_PROGRAM"}]}' }, 'NOT_VERIFIED'],
    ['fail', 'NOT_VERIFIED'], [{ status: 429 }, 'NOT_VERIFIED']]) {
    const { value, view, store } = await connectedAccounts({ myList: reply });
    assert.equal(await value.check(INSTANCE), true);
    await settle();
    assert.deepEqual([view().status, view().myList], ['CONNECTED', access], JSON.stringify(reply));
    assert.deepEqual(await value.myList(INSTANCE, null), { ok: false, failure: 'ACCESS_REQUIRED', retryAtMs: null });
    assert.equal(store.records.get(INSTANCE).generation, 1);
  }
  // Later pages: 401/403 needs the account again (the grant is kept), 429 waits, others are temporary.
  let reply = pageOf(['a']);
  const { value, view, store, time } = await connectedAccounts({ myList: () => reply });
  await value.check(INSTANCE); await settle();
  await value.myList(INSTANCE, null);
  reply = { status: 429, retryAfter: '30' };
  assert.deepEqual(await value.myList(INSTANCE, null), { ok: false, failure: 'RATE_LIMITED', retryAtMs: time.now() + 30_000 });
  reply = { status: 503 };
  assert.deepEqual(await value.myList(INSTANCE, null), { ok: false, failure: 'TEMPORARY', retryAtMs: null });
  reply = { status: 200, body: '{"mylist":' };
  assert.deepEqual(await value.myList(INSTANCE, null), { ok: false, failure: 'TEMPORARY', retryAtMs: null });
  assert.equal(view().myList, 'AVAILABLE');
  reply = { status: 401 };
  assert.deepEqual(await value.myList(INSTANCE, null), { ok: false, failure: 'ACCESS_REQUIRED', retryAtMs: null });
  assert.deepEqual([view().status, view().myList, view().saved, store.records.get(INSTANCE).generation], ['CONNECTED', 'AUTHORIZATION_REQUIRED', true, 1]);
  // Checking the account again proves My List again.
  reply = pageOf(['a']);
  await value.check(INSTANCE); await settle();
  assert.equal(view().myList, 'AVAILABLE');
});

test('expiry, Forget, a changed route or a new check end My List access and its pages', async () => {
  const { value, view, time, window } = await connectedAccounts({ myList: url => pageOf(['a'], url.includes('&next=') ? undefined : 'more') });
  await value.check(INSTANCE); await settle();
  const first = await value.myList(INSTANCE, null);
  window.currentRoute = 'other-route';
  assert.equal(view().myList, 'NOT_VERIFIED');
  assert.deepEqual(await value.myList(INSTANCE, first.cursor), { ok: false, failure: 'ACCESS_REQUIRED', retryAtMs: null });
  window.currentRoute = 'system';
  await value.check(INSTANCE); await settle();
  const page = await value.myList(INSTANCE, null);
  // A new check ends the earlier proof and its continuation.
  await value.check(INSTANCE); await settle();
  assert.deepEqual(await value.myList(INSTANCE, page.cursor), { ok: false, failure: 'INVALID_INPUT', retryAtMs: null });
  time.advance(3_600_000);
  assert.deepEqual([view().status, view().myList], ['RECONNECT_REQUIRED', 'RECONNECT_REQUIRED']);
  assert.deepEqual(await value.myList(INSTANCE, null), { ok: false, failure: 'ACCESS_REQUIRED', retryAtMs: null });
  await value.forget(INSTANCE);
  assert.equal(view().myList, 'AUTHORIZATION_REQUIRED');
  // While the account itself is being checked, so is My List.
  const slow = await connectedAccounts({ profile: 'hang' });
  void slow.value.check(INSTANCE); await settle();
  assert.deepEqual([slow.view().progress, slow.view().myList], ['CHECKING', 'CHECKING']);
  // A stalled request is abandoned at Android's 30 s limit, and Forget aborts one in flight.
  const stalled = await connectedAccounts({ myList: () => 'hang' });
  const checked = stalled.value.check(INSTANCE); await checked; await settle();
  stalled.time.advance(30_000); await settle();
  assert.equal(stalled.view().myList, 'NOT_VERIFIED');
  const hanging = await connectedAccounts({ myList: () => hangOnce.next() });
  const hangOnce = (function* () { yield pageOf(['a']); for (;;) yield 'hang'; })();
  await hanging.value.check(INSTANCE); await settle();
  await hanging.value.myList(INSTANCE, null);
  const pending = hanging.value.myList(INSTANCE, null);
  await settle();
  await hanging.value.forget(INSTANCE);
  assert.deepEqual(await pending, { ok: false, failure: 'ACCESS_REQUIRED', retryAtMs: null });
});

test('the My List and History bridges take one instance id and null or a page token, from the app frame only', async () => {
  const sender = { id: 7, mainFrame: { processId: 1, routingId: 1 } }, windows = new Set([sender]);
  const handlers = new Map();
  const { value } = await accounts();
  installAbemaAccountIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, windows, value);
  const app = { sender, senderFrame: { url: APP_ENTRY, origin: 'tachiai://app', parent: null, processId: 1, routingId: 1 } };
  for (const handler of [handlers.get(ABEMA_ACCOUNT_CHANNELS.myList), handlers.get(ABEMA_ACCOUNT_CHANNELS.history)]) {
    assert.deepEqual(await handler(app, INSTANCE, null), { ok: false, failure: 'ACCESS_REQUIRED', retryAtMs: null });
    assert.deepEqual(await handler(app, INSTANCE, crypto.randomUUID()), { ok: false, failure: 'ACCESS_REQUIRED', retryAtMs: null });
    for (const [event, ...args] of [[app, INSTANCE], [app, INSTANCE, undefined], [app, INSTANCE, 'next'], [app, INSTANCE, null, 'x'], [app, 'x', null],
      [{ sender, senderFrame: { ...app.senderFrame, url: 'https://abema.tv/', origin: 'https://abema.tv' } }, INSTANCE, null]])
      assert.throws(() => handler(event, ...args), /Refused/);
  }
});

// History (#946), as Android's History binding: its own proof, access and
// single-use continuations, over the same validated account and route.
const historyOf = (ids, next) => ({ status: 200, body: JSON.stringify({ histories: ids.map(id => ({ sourceId: id, type: 'VOD' })),
  dataSet: { vods: ids.map(id => ({ id, title: `Watched ${id}` })) }, ...(next ? { paging: { next } } : {}) }) });
test('History has its own first-page proof, access and pages, read from the core\'s History request', async () => {
  const historyUrl = next => myList.abemaCollectionUrl(core, 'history', next);
  assert.equal(historyUrl(), 'https://api.p-c3-e.abema-tv.com/v1/video/viewing/histories?limit=20&include=liveEvent');
  assert.equal(historyUrl('a b*~é'), `${historyUrl()}&next=a+b*%7E%C3%A9`);
  assert.throws(() => historyUrl(''), refusedWith('REFUSED'));
  const { value, window, view } = await connectedAccounts({ myList: { status: 401 },
    history: url => url.includes('&next=') ? historyOf(['b']) : historyOf(['a'], 'provider-next') });
  assert.equal(view().history, 'NOT_VERIFIED');
  assert.equal(await value.check(INSTANCE, true), true);
  assert.equal(view().history, 'CHECKING');
  await settle();
  // My List's refusal does not touch History.
  assert.deepEqual([view().myList, view().history], ['AUTHORIZATION_REQUIRED', 'AVAILABLE']);
  assert.deepEqual(window.histories.map(({ url }) => url), [historyUrl()]);
  const first = await value.history(INSTANCE, null);
  assert.deepEqual(first.entries, [{ resource: { kind: 'episode', identity: 'a', intent: 'VIDEO' }, title: 'Watched a', availability: 'UNKNOWN' }]);
  assert.ok(!JSON.stringify(first).includes('provider-next'));
  // A History token does not continue My List.
  assert.deepEqual(await value.myList(INSTANCE, first.cursor), { ok: false, failure: 'ACCESS_REQUIRED', retryAtMs: null });
  const second = await value.history(INSTANCE, first.cursor);
  assert.deepEqual([second.ok, second.cursor, second.entries[0].title], [true, null, 'Watched b']);
  assert.equal(window.histories.at(-1).url, historyUrl('provider-next'));
  assert.deepEqual(await value.history(INSTANCE, first.cursor), { ok: false, failure: 'INVALID_INPUT', retryAtMs: null });
  await value.forget(INSTANCE);
  assert.equal(view().history, 'AUTHORIZATION_REQUIRED');
});

test('each request accepts Android\'s content types: My List also takes utf8, the account checks do not', () => {
  // AbemaMyListHttpTransport.kt myListJsonContentType.
  for (const type of ['application/json', 'Application/JSON', 'application/json; charset=utf-8', 'application/json;charset=UTF-8',
    'application/json; charset=utf8', 'application/json ; Charset = UTF8 ', 'application/json; charset="utf-8"', 'application/json; charset="utf8"'])
    assert.equal(myListJsonContentType(type), true, type);
  for (const type of [undefined, '', 'text/html', 'text/html; charset=utf-8', 'application/json;', 'application/json; charset=latin1',
    'application/json; charset=utf-8; x=1', 'application/json; charset', 'application/json; charset=utf-8=x', 'application/jsonx',
    `application/json; charset=utf-8${' '.repeat(100)}`])
    assert.equal(myListJsonContentType(type), false, String(type));
  // AbemaAccountTransport.kt: UTF-8 written with its hyphen only.
  for (const type of ['application/json', 'application/json; charset=utf-8', 'APPLICATION/JSON;charset="UTF-8"'])
    assert.equal(accountJsonContentType(core, type), true, type);
  for (const type of [undefined, 'application/json; charset=utf8', 'application/json; charset="utf8"', 'text/html', 'application/json;'])
    assert.equal(accountJsonContentType(core, type), false, String(type));
});

// Automatic renewal (#969), ported from Android's timer, renewal job, readiness
// retry loop and renewal operation. A saved grant accepted an hour ago that
// expires in an hour (EXPIRY); its early due times are 15, 10 and 5 minutes before.
const EXPIRY = NOW + 3_600_000;
const later = (hours = 4) => token({ exp: NOW / 1000 + hours * 3600 });
function saved(store = memoryStore()) {
  store.records.set(INSTANCE, { ...decodedAbemaGrant(core, token(), USER, NOW), acceptedAtMs: NOW - 3_600_000, generation: 1 });
  return store;
}
// The timer and the renewal job are both due at the plan's first time. As on
// Android, the job joins only a renewal still in flight (#1553): this makes
// the first hidden browser answer a second later, so the job joins it.
function joinable(window, time, answer = () => undefined) {
  window.renewWith = () => window.renewals.length === 1 ? new Promise(resolve => time.setTimeout(() => resolve(answer()), 1000)) : answer();
}
// Expired without any renewal having run: the timer waits for a route meanwhile.
async function expired(replies) {
  const run = await accounts(replies, saved());
  run.window.assigned = false;
  run.time.advance(3_600_001);
  await settle();
  return run;
}

test('a saved grant\'s plan is the core\'s: due 15 minutes before expiry, never before half its lifetime', async () => {
  const { ledger } = await accounts({}, saved());
  await settle();
  assert.deepEqual(ledger.entries, [{ instanceId: INSTANCE, plan: { generation: { generation: 1, acceptedWallMs: NOW - 3_600_000, expiresWallMs: EXPIRY },
    dueWallMs: EXPIRY - 900_000, attempts: 0, earlyAttempts: 0, disposition: 'due' } }]);
  const short = memoryStore();
  short.records.set(INSTANCE, { ...decodedAbemaGrant(core, token({ exp: NOW / 1000 + 1200 }), USER, NOW), acceptedAtMs: NOW, generation: 3 });
  const { ledger: shortLedger } = await accounts({}, short);
  await settle();
  assert.equal(shortLedger.entries[0].plan.dueWallMs, NOW + 600_000);
});

test('the timer renews a saved grant 15 minutes before expiry in the hidden browser; the account stays connected', async () => {
  const store = saved();
  const { value, window, time, view } = await accounts({}, store);
  assert.equal(await value.check(INSTANCE, true), true); await settle();
  assert.deepEqual([view().status, view().myList], ['CONNECTED', 'AVAILABLE']);
  const renewed = later();
  window.renewWith = attempt => {
    assert.equal(attempt.instanceId, INSTANCE); assert.ok(attempt.current());
    return decodedAbemaGrant(core, renewed, USER, time.now());
  };
  window.requests.length = 0; window.lists.length = 0;
  await time.flow(EXPIRY - 900_001 - NOW);
  assert.equal(window.renewals.length, 0);
  await time.flow(1);
  assert.deepEqual(window.renewals.map(renewal => renewal.at), [EXPIRY - 900_000]);
  // The candidate's profile and registered email are verified over the route before it is saved.
  assert.deepEqual(window.requests, [{ path: `/v1/users/${USER}`, bearer: renewed }, { path: `/v1/users/${USER}/email`, bearer: renewed }]);
  const record = store.records.get(INSTANCE);
  assert.deepEqual([record.bearer, record.generation, record.acceptedAtMs], [renewed, 2, EXPIRY - 900_000]);
  assert.deepEqual([view().status, view().progress, view().busy, view().myList, view().expired], ['CONNECTED', 'IDLE', false, 'AVAILABLE', false]);
  assert.equal(window.renewals[0].attempt.current(), false);
  // My List follows the renewed grant without a new proof.
  assert.equal((await value.myList(INSTANCE, null)).ok, true);
  assert.equal(window.lists.length, 0);
  assert.equal((await value.myList(INSTANCE, null)).ok, true);
  assert.deepEqual(window.requests.at(-1), { path: '/v1/mylist', bearer: renewed });
  // The old expiry passes without any effect; the new grant has its own plan.
  await time.flow(EXPIRY + 60_000 - time.now());
  assert.deepEqual([view().status, window.renewals.length], ['CONNECTED', 1]);
  await time.flow(NOW + 4 * 3_600_000 - 900_000 - time.now());
  assert.equal(window.renewals.length, 2);
});

test('failed renewals keep the grant and follow Android\'s schedule: the timer\'s retries, the later early steps, then expiry', async () => {
  const store = saved();
  const { value, window, time, view, ledger } = await accounts({}, store);
  assert.equal(await value.check(INSTANCE, true), true);
  joinable(window, time);
  await time.flow(3 * 3_600_000);
  // The timer's attempts take the readiness path: relaunched after 2, 5 and
  // 15 seconds. The plan's own attempts are single: its first joined the
  // timer's (which answered a second later), then the later early steps and
  // natural expiry. A failure without evidence that ABEMA was unavailable is
  // not retried after expiry.
  const burst = seconds => [seconds, seconds + 2, seconds + 7, seconds + 22];
  assert.deepEqual(window.renewals.map(renewal => (renewal.at - EXPIRY) / 1000),
    [-900, ...burst(-899).slice(1), ...[-847, -705].flatMap(burst), -600, -300, 0]);
  assert.deepEqual([store.records.get(INSTANCE).generation, view().saved, view().status, view().expired], [1, true, 'RECONNECT_REQUIRED', true]);
  assert.deepEqual([ledger.entries[0].plan.earlyAttempts, ledger.entries[0].plan.attempts, ledger.entries[0].plan.disposition], [3, 1, 'deferredFailure']);
});

test('after expiry, a renewal that could not reach ABEMA is tried again 2 and then 10 minutes later', async () => {
  const store = saved();
  const { window, time, view, ledger } = await accounts({ profile: 'fail' }, store);
  joinable(window, time, () => decodedAbemaGrant(core, later(), USER, time.now()));
  await time.flow(3 * 3_600_000);
  const plan = window.renewals.filter(renewal => renewal.at >= EXPIRY).map(renewal => (renewal.at - EXPIRY) / 1000);
  assert.deepEqual(plan, [0, 120, 720]);
  assert.deepEqual([ledger.entries[0].plan.attempts, ledger.entries[0].plan.disposition], [3, 'exhausted']);
  assert.deepEqual([store.records.get(INSTANCE).generation, view().saved, view().expired], [1, true, true]);
});

test('a renewal job joins only a renewal in flight: one the timer has already ended defers its plan, as on Android (#1553)', async () => {
  const { window, time, ledger } = await accounts({}, saved());
  // The hidden browser answers at once, so the timer's renewal has ended
  // (and waits for its retry) when the job, due at the same time, runs.
  await time.flow(EXPIRY - 890_000 - NOW);
  assert.deepEqual(window.renewals.map(renewal => (renewal.at - EXPIRY) / 1000), [-900, -898, -893]);
  assert.deepEqual([ledger.entries[0].plan.earlyAttempts, ledger.entries[0].plan.attempts, ledger.entries[0].plan.disposition],
    [0, 0, 'deferredFailure']);
  // The timer keeps its own retries; the deferred plan makes no attempt of its own.
  await time.flow(EXPIRY + 3_600_000 - time.now());
  assert.deepEqual(window.renewals.map(renewal => (renewal.at - EXPIRY) / 1000), [-900, -898, -893, -878, -848, -846, -841, -826, -706, -704, -699, -684]);
});

test('a check that finds the grant expired renews it first, showing Renewing the remembered ABEMA account…', async () => {
  const { value, window, time, view, store } = await expired();
  assert.deepEqual([window.renewals.length, view().expired], [0, true]);
  let release;
  window.renewWith = () => new Promise(resolve => { release = resolve; });
  const checking = value.check(INSTANCE, true);
  await settle();
  assert.deepEqual([view().progress, view().busy, window.renewals.length], ['RENEWING', true, 1]);
  const renewed = later();
  release(decodedAbemaGrant(core, renewed, USER, time.now()));
  assert.equal(await checking, true);
  await settle();
  assert.deepEqual([view().status, view().progress, view().busy, view().expired, view().myList], ['CONNECTED', 'IDLE', false, false, 'AVAILABLE']);
  assert.deepEqual([store.records.get(INSTANCE).bearer, store.records.get(INSTANCE).generation], [renewed, 2]);
  // The renewal verified the candidate, then the check validated the saved account.
  assert.deepEqual(window.requests.map(request => request.path), [`/v1/users/${USER}`, `/v1/users/${USER}/email`, `/v1/users/${USER}`,
    `/v1/users/${USER}/email`, '/v1/mylist', '/v1/video/viewing/histories']);
  assert.ok(window.requests.every(request => request.bearer === renewed));
});

test('Check connection does not renew an expired grant: as on Android, the account needs reconnection (#1245)', async () => {
  const { value, window, view, store } = await expired();
  assert.equal(await value.check(INSTANCE), false);
  await settle();
  assert.deepEqual([view().status, view().progress, window.renewals.length, store.records.get(INSTANCE).generation], ['RECONNECT_REQUIRED', 'IDLE', 0, 1]);
});

test('a check\'s failed renewal is relaunched after 2, 5 and 15 seconds, then the expired account needs reconnection', async () => {
  const { value, window, time, view, store } = await expired();
  const start = time.now();
  const checking = value.check(INSTANCE, true);
  await settle();
  assert.equal(view().progress, 'RENEWING');
  await time.flow(30_000);
  assert.equal(await checking, false);
  assert.deepEqual(window.renewals.map(renewal => (renewal.at - start) / 1000), [0, 2, 7, 22]);
  assert.deepEqual([view().status, view().progress, view().saved, store.records.get(INSTANCE).generation], ['RECONNECT_REQUIRED', 'IDLE', true, 1]);
  // Another check within 10 seconds of that failure is answered with it: no
  // browser opens, and the spent retries do not start again.
  const again = value.check(INSTANCE, true);
  await time.flow(30_000);
  assert.equal(await again, false);
  assert.equal(window.renewals.length, 4);
  // A later check, once that failure is no longer replayed, renews again.
  const later = value.check(INSTANCE, true);
  await time.flow(30_000);
  assert.equal(await later, false);
  assert.equal(window.renewals.length, 4 + 4);
});

test('a renewal a sign-in cancels is not relaunched; the timer tries again once the sign-in ends', async () => {
  const { value, window, time, ledger } = await accounts({}, saved());
  window.renewWith = 'hang';
  await time.flow(EXPIRY - 900_000 - NOW);
  assert.equal(window.renewals.length, 1);
  assert.equal(await value.connect(INSTANCE), true);
  await time.flow(60_000);
  assert.equal(window.renewals.length, 1);
  // The plan's attempt joined it and moves to the next early time.
  assert.deepEqual([ledger.entries[0].plan.earlyAttempts, ledger.entries[0].plan.dueWallMs, ledger.entries[0].plan.disposition],
    [1, EXPIRY - 600_000, 'retry']);
  window.attempt.closed();
  await time.flow(30_000);
  assert.equal(window.renewals.length, 2);
});

test('the plan outlives the app: a restart continues it without repeating attempts', async () => {
  const ledger = memoryLedger(), store = saved();
  const first = await accounts({}, store, ledger);
  joinable(first.window, first.time);
  await first.time.flow(EXPIRY - 500_000 - NOW);
  first.value.close();
  assert.deepEqual([ledger.entries[0].plan.earlyAttempts, ledger.entries[0].plan.dueWallMs, ledger.entries[0].plan.disposition],
    [2, EXPIRY - 300_000, 'retry']);
  // The next run starts 400 seconds before expiry: the timer's new window
  // fires at once, with its own retries, and the plan's single attempts
  // continue at 5 minutes and expiry.
  const second = await accounts({}, store, ledger, EXPIRY - 400_000);
  await second.time.flow(3_600_000);
  const burst = seconds => [seconds, seconds + 2, seconds + 7, seconds + 22];
  assert.deepEqual(second.window.renewals.map(renewal => (renewal.at - EXPIRY) / 1000), [...burst(-400), ...burst(-348), -300, ...burst(-206), 0]);
  assert.deepEqual([ledger.entries[0].plan.earlyAttempts, ledger.entries[0].plan.attempts, ledger.entries[0].plan.disposition], [3, 1, 'deferredFailure']);
});

test('a plan running when the app stopped is interrupted, as after Android\'s process death; the timer still renews', async () => {
  const plan = { generation: { generation: 1, acceptedWallMs: NOW - 3_600_000, expiresWallMs: EXPIRY }, dueWallMs: EXPIRY - 900_000,
    attempts: 0, earlyAttempts: 1, disposition: 'running' };
  const ledger = memoryLedger([{ instanceId: INSTANCE, plan }]);
  const { window, time } = await accounts({}, saved(), ledger, EXPIRY - 800_000);
  await time.flow(3_600_000);
  assert.deepEqual(ledger.entries, [{ instanceId: INSTANCE, plan: { ...plan, disposition: 'deferredInterrupted' } }]);
  assert.deepEqual(window.renewals.map(renewal => (renewal.at - EXPIRY) / 1000), [-800, -798, -793, -778, -748, -746, -741, -726, -606, -604, -599, -584]);
});

test('without a usable plan ledger nothing renews automatically, and the check made on opening still renews', async () => {
  const ledger = memoryLedger();
  ledger.fail = 'read';
  const { value, window, time } = await accounts({}, saved(), ledger);
  await time.flow(EXPIRY - NOW + 1_000);
  assert.equal(window.renewals.length, 0);
  window.renewWith = () => decodedAbemaGrant(core, later(), USER, time.now());
  assert.equal(await value.check(INSTANCE, true), true);
  assert.equal(window.renewals.length, 1);
});

test('the plan ledger is one encrypted file of public scheduling metadata, strictly checked', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tachiai-abema-ledger-'));
  try {
    const encryption = encryptor();
    const store = new AbemaRenewalLedgerStore(directory, encryption, core);
    assert.deepEqual(await store.read(), []);
    const plan = { generation: { generation: 2, acceptedWallMs: NOW - 3_600_000, expiresWallMs: EXPIRY }, dueWallMs: EXPIRY - 600_000,
      attempts: 0, earlyAttempts: 1, disposition: 'retry' };
    await store.write([{ instanceId: INSTANCE, plan }]);
    assert.deepEqual(await store.read(), [{ instanceId: INSTANCE, plan }]);
    assert.deepEqual(await readdir(directory), ['abema-renewal-jobs.bin']);
    const raw = await readFile(join(directory, 'abema-renewal-jobs.bin'));
    assert.ok(!raw.includes(Buffer.from(INSTANCE)));
    // Another key, a malformed or contradictory plan, or weak encryption is refused.
    await assert.rejects(new AbemaRenewalLedgerStore(directory, encryptor(), core).read());
    for (const bad of [{ ...plan, disposition: 'due' }, { ...plan, attempts: 4 }, { ...plan, dueWallMs: EXPIRY - 900_001 },
      { ...plan, disposition: 'other' }, { ...plan, generation: { ...plan.generation, generation: 0 } }])
      await assert.rejects(store.write([{ instanceId: INSTANCE, plan: bad }]));
    await assert.rejects(store.write([{ instanceId: '../x', plan }]));
    await assert.rejects(store.write([{ instanceId: INSTANCE, plan }, { instanceId: INSTANCE, plan }]));
    await writeFile(join(directory, 'abema-renewal-jobs.bin'), await encryption.encrypt(JSON.stringify({ schema: 1, entries: [{ instanceId: INSTANCE,
      generation: 2, acceptedWallMs: NOW, expiresWallMs: EXPIRY, dueWallMs: EXPIRY, attempts: 0, earlyAttempts: 0, disposition: 'due', extra: 1 }] })));
    const unmigrated = await readFile(join(directory, 'abema-renewal-jobs.bin'));
    await assert.rejects(store.read());
    assert.deepEqual(await readFile(join(directory, 'abema-renewal-jobs.bin')), unmigrated);
    await assert.rejects(new AbemaRenewalLedgerStore(directory, encryptor({ available: false }), core).write([]));
    // The plaintext is the core's document as canonical base64; anything else is refused.
    await store.write([{ instanceId: INSTANCE, plan }]);
    const text = await encryption.decrypt(await readFile(join(directory, 'abema-renewal-jobs.bin')));
    assert.equal(core.abemaRenewalLedgerDecode(Buffer.from(text, 'base64')).length, 1);
    for (const bad of [`${text}\n`, ` ${text}`, text.slice(0, -4), '', Buffer.from('{}').toString('base64')]) {
      await writeFile(join(directory, 'abema-renewal-jobs.bin'), await encryption.encrypt(bad));
      await assert.rejects(new AbemaRenewalLedgerStore(directory, encryption, core).read());
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});

// The ledger document names each plan's job, which Android's scheduler
// runs. Desktop's plans keep the schedule and job ID first stored for their
// instance; a removed plan frees its job ID.
test('a desktop plan keeps its job identities while it is stored, within the core\'s job IDs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tachiai-abema-ledger-'));
  try {
    const encryption = encryptor(), file = join(directory, 'abema-renewal-jobs.bin');
    const jobs = async () => core.abemaRenewalLedgerDecode(Buffer.from(await encryption.decrypt(await readFile(file)), 'base64'))
      .map(({ instance, schedule, jobId }) => ({ instance, schedule, jobId }));
    const { firstJobId, jobs: limit } = core.abemaRenewalLedgerLimits();
    const store = new AbemaRenewalLedgerStore(directory, encryption, core);
    const plan = { generation: { generation: 2, acceptedWallMs: NOW - 3_600_000, expiresWallMs: EXPIRY }, dueWallMs: EXPIRY - 900_000,
      attempts: 0, earlyAttempts: 0, disposition: 'due' };
    const other = '00000000-0000-0000-0000-000000000003';
    await store.write([{ instanceId: INSTANCE, plan }]);
    const [first] = await jobs();
    assert.equal(first.jobId, firstJobId);
    assert.ok(validAbemaInstanceId(first.schedule));
    await store.write([{ instanceId: INSTANCE, plan: { ...plan, disposition: 'running', earlyAttempts: 1 } }, { instanceId: other, plan }]);
    const [kept, second] = await jobs();
    assert.deepEqual(kept, first);
    assert.equal(second.jobId, firstJobId + 1);
    assert.notEqual(second.schedule, first.schedule);
    // A new run reads the same identities; a removed plan frees its job ID.
    const again = new AbemaRenewalLedgerStore(directory, encryption, core);
    await again.read();
    await again.write([{ instanceId: other, plan }]);
    assert.deepEqual(await jobs(), [second]);
    await again.write([{ instanceId: other, plan }, { instanceId: INSTANCE, plan }]);
    assert.equal((await jobs())[1].jobId, firstJobId);
    // As on Android, a plan per provider instance: one more is refused before it is written.
    const many = Array.from({ length: limit + 1 }, (_, index) => ({ instanceId: `00000000-0000-0000-0000-${String(index + 100).padStart(12, '0')}`, plan }));
    await assert.rejects(new AbemaRenewalLedgerStore(directory, encryption, core).write(many));
    await assert.rejects(new AbemaRenewalLedger(memoryLedger(many.slice(0, limit)), core).reconcile(INSTANCE, plan.generation), /Full/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

// former-abema-renewal-jobs.json is the plaintext the ledger store wrote
// before the shared document (#1374): schema-1 JSON with a plan that was
// running when the app stopped and one waiting to retry. It migrates once
// into the document with every plan unchanged, and the account and grant
// files beside it are untouched.
const FORMER_LEDGER = JSON.stringify(JSON.parse(readFileSync(new URL('./former-abema-renewal-jobs.json', import.meta.url), 'utf8')));
const FORMER_PLANS = JSON.parse(FORMER_LEDGER).entries.map(({ instanceId, generation, acceptedWallMs, expiresWallMs, ...plan }) =>
  ({ instanceId, plan: { generation: { generation, acceptedWallMs, expiresWallMs }, dueWallMs: plan.dueWallMs, attempts: plan.attempts,
    earlyAttempts: plan.earlyAttempts, disposition: plan.disposition } }));
async function withFormerLedger(work) {
  const directory = await mkdtemp(join(tmpdir(), 'tachiai-abema-ledger-former-')), encryption = encryptor();
  try {
    await mkdir(join(directory, GRANTS));
    await writeFile(join(directory, GRANTS, `${INSTANCE}.bin`), 'grant');
    await writeFile(join(directory, 'abema-renewal-jobs.bin'), await encryption.encrypt(FORMER_LEDGER));
    await work(directory, encryption);
    assert.equal(await readFile(join(directory, GRANTS, `${INSTANCE}.bin`), 'utf8'), 'grant');
    assert.deepEqual((await readdir(directory)).sort(), ['abema-renewal-jobs.bin', GRANTS].sort());
  } finally { await rm(directory, { recursive: true, force: true }); }
}

test('a former JSON plan ledger migrates once into the shared document, every plan kept', async () => {
  await withFormerLedger(async (directory, encryption) => {
    const file = join(directory, 'abema-renewal-jobs.bin');
    assert.deepEqual(await new AbemaRenewalLedgerStore(directory, encryption, core).read(), FORMER_PLANS);
    const records = core.abemaRenewalLedgerDecode(Buffer.from(await encryption.decrypt(await readFile(file)), 'base64'));
    const { firstJobId } = core.abemaRenewalLedgerLimits();
    assert.deepEqual(records.map(({ instance, jobId, plan }) => ({ instanceId: instance, jobId, plan })),
      FORMER_PLANS.map((entry, index) => ({ ...entry, jobId: firstJobId + index })));
    assert.ok(records.every(record => validAbemaInstanceId(record.schedule)));
    assert.notEqual(records[0].schedule, records[1].schedule);
    // Once: the next run reads the document as it is.
    const migrated = await readFile(file);
    assert.deepEqual(await new AbemaRenewalLedgerStore(directory, encryption, core).read(), FORMER_PLANS);
    assert.deepEqual(await readFile(file), migrated);
  });
  // A former file that cannot be stored (encryption gone weak) stays as it was.
  await withFormerLedger(async (directory, encryption) => {
    const file = join(directory, 'abema-renewal-jobs.bin'), former = await readFile(file);
    const weak = { ...encryption, encrypt: async () => { throw Error('Weak encryption'); } };
    await assert.rejects(new AbemaRenewalLedgerStore(directory, weak, core).read());
    assert.deepEqual(await readFile(file), former);
    assert.deepEqual(await new AbemaRenewalLedgerStore(directory, encryption, core).read(), FORMER_PLANS);
  });
});

test('only the same registered account with a later expiry replaces the grant', async () => {
  // Through the check made on opening: a different registered account asks the user to choose
  // (not retried); a storage failure is not retried either.
  const other = token({ sub: 'other_user', exp: NOW / 1000 + 4 * 3600 });
  for (const [replies, renewWith, attempts, fail] of [
    [{ profile: { status: 200, body: '{"profile":{"userId":"other_user"}}' } }, now => decodedAbemaGrant(core, other, 'other_user', now), 1],
    [{}, now => decodedAbemaGrant(core, later(), USER, now), 1, 'replace'],
    [{ profile: { status: 401 } }, now => decodedAbemaGrant(core, later(), USER, now), 4],
    [{ email: { status: 200, body: '{"email":null}' } }, now => decodedAbemaGrant(core, later(), USER, now), 4],
    [{ email: 'fail' }, now => decodedAbemaGrant(core, later(), USER, now), 4],
    [{}, now => ({ ...decodedAbemaGrant(core, later(), USER, now), expiresAtMs: now + 1 }), 4],
  ]) {
    const { value, window, time, view, store } = await expired(replies);
    store.fail = fail;
    window.renewWith = () => renewWith(time.now());
    const checking = value.check(INSTANCE, true);
    await time.flow(30_000);
    assert.equal(await checking, false);
    store.fail = undefined;
    assert.deepEqual([window.renewals.length, store.records.get(INSTANCE).bearer, view().status], [attempts, token(), 'RECONNECT_REQUIRED'], JSON.stringify(replies));
  }
  // Through the timer: a candidate that does not expire later is not saved.
  const store = saved();
  const { window, time } = await accounts({}, store);
  window.renewWith = () => decodedAbemaGrant(core, token(), USER, time.now());
  await time.flow(EXPIRY - 900_000 - NOW + 1_000);
  assert.ok(window.renewals.length >= 1);
  assert.deepEqual([store.records.get(INSTANCE).generation, store.calls.includes('replace')], [1, false]);
});

test('callers join one renewal; an unexpired grant never waits for it', async () => {
  const store = saved();
  const { value, window, time, view } = await accounts({}, store);
  let release;
  window.renewWith = () => new Promise(resolve => { release = resolve; });
  await time.flow(EXPIRY - 900_000 - NOW);
  assert.equal(window.renewals.length, 1);
  // An early renewal in flight: a check proceeds at once.
  assert.equal(await value.check(INSTANCE), true);
  assert.deepEqual([view().status, view().progress, window.renewals.length], ['CONNECTED', 'IDLE', 1]);
  release(undefined);
  await settle();
  // Past expiry, a check joins the renewal the timer started.
  const { value: expiredValue, window: expiredWindow, time: expiredTime, view: expiredView, store: expiredStore } = await expired();
  let resolveRenewal;
  expiredWindow.renewWith = () => new Promise(resolve => { resolveRenewal = resolve; });
  expiredWindow.assigned = true;
  await expiredTime.flow(30_000);
  assert.equal(expiredWindow.renewals.length, 1);
  const checking = expiredValue.check(INSTANCE, true);
  await settle();
  assert.deepEqual([expiredView().progress, expiredWindow.renewals.length], ['RENEWING', 1]);
  resolveRenewal(decodedAbemaGrant(core, later(), USER, expiredTime.now()));
  assert.equal(await checking, true);
  assert.deepEqual([expiredView().status, expiredStore.records.get(INSTANCE).generation, expiredWindow.renewals.length], ['CONNECTED', 2, 1]);
});

test('each instance renews on its own: one renewal at a time per instance, its result replayed only to it (#1374)', async () => {
  const OTHER = '00000000-0000-0000-0000-000000000002';
  const store = saved();
  store.records.set(OTHER, { ...store.records.get(INSTANCE) });
  const { value, window, time } = await accounts({}, store);
  value.status(OTHER);
  await settle();
  const releases = [];
  window.renewWith = () => new Promise(resolve => { releases.push(resolve); });
  await time.flow(EXPIRY - 900_000 - NOW);
  // Both instances' timers renew at once, each in its own hidden browser.
  assert.deepEqual(window.renewals.map(renewal => renewal.attempt.instanceId).sort(), [INSTANCE, OTHER].sort());
  for (const release of releases) release(undefined);
  await settle();
  // Past expiry, one instance's failure is replayed to it within its
  // cooldown, while the other instance renews.
  const two = saved();
  two.records.set(OTHER, { ...two.records.get(INSTANCE) });
  const run = await accounts({}, two);
  run.value.status(OTHER);
  await settle();
  run.window.assigned = false;
  run.time.advance(3_600_001);
  await settle();
  run.window.assigned = true;
  const of = instance => run.window.renewals.filter(renewal => renewal.attempt.instanceId === instance).length;
  const first = run.value.check(INSTANCE, true);
  await run.time.flow(30_000);
  assert.equal(await first, false);
  const spent = of(INSTANCE);
  assert.deepEqual([spent, of(OTHER)], [4, 1]);
  // Within 10 seconds of its failure, the instance's own check is answered
  // with it at once; the other instance's renewals are its own.
  assert.equal(await run.value.check(INSTANCE, true), false);
  assert.equal(of(INSTANCE), spent);
  const other = run.value.check(OTHER, true);
  await run.time.flow(5_000);
  assert.equal(of(INSTANCE), spent);
  assert.ok(of(OTHER) > 1);
  await run.time.flow(30_000);
  assert.equal(await other, false);
});

test('a sign-in, Forget, a changed route or the app closing ends a renewal without saving it', async () => {
  for (const how of ['connect', 'forget', 'route', 'close', 'remove']) {
    const store = saved();
    const { value, window, time } = await accounts({}, store);
    let release, aborted = false;
    window.renewWith = (_attempt, signal) => { signal.addEventListener('abort', () => { aborted = true; }); return new Promise(resolve => { release = resolve; }); };
    await time.flow(EXPIRY - 900_000 - NOW);
    const attempt = window.renewals[0].attempt;
    assert.ok(attempt.current(), how);
    if (how === 'connect') assert.equal(await value.connect(INSTANCE), true);
    if (how === 'forget') await value.forget(INSTANCE);
    if (how === 'route') window.currentRoute = 'other#2';
    if (how === 'close') value.close();
    if (how === 'remove') await value.remove(INSTANCE);
    assert.equal(attempt.current(), false, how);
    if (how !== 'route') assert.ok(aborted, how);
    release(decodedAbemaGrant(core, later(), USER, time.now()));
    await settle(); await settle(); await settle();
    assert.ok(!store.calls.includes('replace'), how);
    assert.equal(window.requests.filter(request => request.bearer !== token()).length, 0, how);
  }
  // Forget while the replacement is being written: nothing is kept.
  const store = saved();
  const { value, window, time, view } = await accounts({}, store);
  window.renewWith = () => decodedAbemaGrant(core, later(), USER, time.now());
  store.beforeCommit = async () => { await value.forget(INSTANCE); };
  await time.flow(EXPIRY - 900_000 - NOW);
  assert.deepEqual([store.records.size, view().saved, view().status], [0, false, 'MISSING']);
});

test('a sign-in in progress or an unassigned route postpones the timer without spending its attempt', async () => {
  const store = saved();
  const { value, window, time } = await accounts({}, store);
  window.assigned = false;
  await time.flow(EXPIRY - 900_000 - NOW + 60_000);
  assert.equal(window.renewals.length, 0);
  window.assigned = true;
  assert.equal(await value.connect(INSTANCE), true);
  await time.flow(60_000);
  assert.equal(window.renewals.length, 0);
  window.attempt.closed();
  await time.flow(30_000);
  assert.equal(window.renewals.length, 1);
  assert.ok(window.renewals[0].at <= EXPIRY - 900_000 + 150_000);
});

test('startup schedules every saved account; the store lists only valid saved instances', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tachiai-abema-renewal-'));
  try {
    const encrypt = { available: async () => true, encrypt: async text => Buffer.from(text), decrypt: async data => data.toString() };
    const store = new AbemaAccountStore(directory, encrypt);
    assert.deepEqual(await store.list(), []);
    await store.replace(INSTANCE, decodedAbemaGrant(core, token(), USER, NOW), NOW - 3_600_000);
    await writeFile(join(directory, GRANTS, 'not-an-instance.bin'), 'x');
    await writeFile(join(directory, GRANTS, `${INSTANCE}.bin.tmp`), 'x');
    assert.deepEqual(await store.list(), [INSTANCE]);
    assert.deepEqual((await readdir(join(directory, GRANTS))).sort(), [`${INSTANCE}.bin`, 'not-an-instance.bin']);
  } finally { await rm(directory, { recursive: true, force: true }); }
  const time = clock(), window = host();
  window.clock = time;
  // A plan left for an instance without a saved account is removed.
  const other = '00000000-0000-0000-0000-000000000003', ledger = memoryLedger([{ instanceId: other, plan: { generation: { generation: 1,
    acceptedWallMs: NOW - 3_600_000, expiresWallMs: EXPIRY }, dueWallMs: EXPIRY - 900_000, attempts: 0, earlyAttempts: 0, disposition: 'due' } }]);
  const value = new AbemaAccounts(saved(), window, () => {}, { core, ledger }, time);
  await value.start([INSTANCE, 'not-an-instance']);
  await time.flow(EXPIRY - 900_000 - NOW);
  assert.deepEqual(window.renewals.map(renewal => renewal.at), [EXPIRY - 900_000]);
  assert.deepEqual(ledger.entries.map(entry => entry.instanceId), [INSTANCE]);
});

test('playback readiness renews an expired grant, and a feed follows only that renewal\'s same-account successor (#1856)', async () => {
  const { value, window, time, store } = await expired();
  const held = await value.saved(INSTANCE);
  let resolveRenewal, renewing = 0;
  window.renewWith = () => new Promise(resolve => { resolveRenewal = resolve; });
  window.assigned = true;
  const ready = value.readiness(INSTANCE, time.now() + 90_000, () => true, () => { renewing++; });
  await time.flow(1_000);
  assert.ok(renewing >= 1);
  resolveRenewal(decodedAbemaGrant(core, later(), USER, time.now()));
  assert.equal(await ready, 'ready');
  const renewed = await value.saved(INSTANCE);
  assert.equal(renewed.generation, 2);
  assert.equal(value.follows(INSTANCE, held, renewed), true);
  assert.equal(value.follows(INSTANCE, renewed, renewed), true);
  // Not the other way round, and not another account's grant.
  assert.equal(value.follows(INSTANCE, renewed, held), false);
  assert.equal(value.follows(INSTANCE, held, { ...renewed, bearer: token({ sub: 'x2' }), userId: 'x2' }), false);
  // Forget ends the chain.
  await value.forget(INSTANCE);
  assert.equal(store.records.has(INSTANCE), false);
  assert.equal(value.follows(INSTANCE, held, renewed), false);
  // Without a saved account, playback is ready at once.
  assert.equal(await value.readiness(INSTANCE, time.now() + 90_000, () => true, () => { renewing += 100; }), 'ready');
  assert.ok(renewing < 100);
});
