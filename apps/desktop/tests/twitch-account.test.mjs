// Saved Twitch grants (#975): the encrypted store's compare-and-set, Forget,
// per-instance files, validation, unavailable OS encryption and the one-time
// move from the renderer's former IndexedDB records, and the bridge's sender
// and argument checks. Synthetic tokens only.
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { TWITCH_PROOF_CLIENT, TWITCH_PROOF_SCOPE } from '../dist/shared/twitch-app-grant.js';
import { TWITCH_ACCOUNT_CHANNELS, installTwitchAccountIpc } from '../dist/twitch-account-ipc.js';
import { TwitchAccountStore } from '../dist/twitch-account-store.js';
import { APP_ENTRY } from '../dist/policy.js';

// A real cipher stands in for safeStorage, so stored bytes are opaque.
function encryption(state = { available: true, failDecrypt: false, failEncrypt: false }) {
  const key = randomBytes(32);
  return { state, available: async () => state.available,
    encrypt: async text => { if (state.failEncrypt) throw Error('Synthetic private storage detail');
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), body]); },
    decrypt: async data => { if (state.failDecrypt) throw Error('Synthetic private storage detail');
      const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12)); decipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8'); } };
}
const ACCESS = 'PRIVATE_SYNTHETIC_ACCESS', REFRESH = 'PRIVATE_SYNTHETIC_REFRESH';
const grant = (extra = {}) => ({ clientId: TWITCH_PROOF_CLIENT, userId: '12345', login: 'owned_account', scopes: [TWITCH_PROOF_SCOPE],
  accessToken: ACCESS, refreshToken: REFRESH, retiringAccessToken: null, savedAtMs: 1_800_000_000_000, validatedAtMs: 1_800_000_000_000,
  providerExpiresAtMs: 1_800_003_600_000, ...extra });
const DIRECTORY = 'twitch-accounts';
const file = (directory, id) => join(directory, DIRECTORY, `${id}.bin`);
async function withDirectory(work) {
  const directory = await mkdtemp(join(tmpdir(), 'tachiai-twitch-accounts-'));
  try { await work(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}
const files = async directory => (await readdir(join(directory, DIRECTORY)).catch(() => [])).sort();

test('replace is a compare-and-set on the record revision; a mismatch changes nothing', async () => {
  await withDirectory(async directory => {
    const crypto = encryption(), store = new TwitchAccountStore(directory, crypto), id = randomUUID();
    assert.deepEqual(await store.read(id), { ok: true, value: null });
    assert.deepEqual(await files(directory), []);
    const first = await store.replace(id, null, grant());
    assert.equal(first.ok, true);
    assert.deepEqual(first.value, { schema: 1, instanceId: id, revision: first.value.revision, grant: grant() });
    // A writer that expected no record, or an older revision, loses.
    const before = await readFile(file(directory, id));
    assert.deepEqual(await store.replace(id, null, grant({ accessToken: 'OTHER' })), { ok: true, value: null });
    assert.deepEqual(await store.replace(id, randomUUID(), grant({ accessToken: 'OTHER' })), { ok: true, value: null });
    assert.deepEqual(await readFile(file(directory, id)), before);
    // The refresh marker, then the refreshed pair replacing it in one write.
    const marked = await store.replace(id, first.value.revision, grant({ refreshing: true }));
    assert.equal(marked.value.grant.refreshing, true);
    assert.notEqual(marked.value.revision, first.value.revision);
    assert.deepEqual(await store.replace(id, first.value.revision, grant({ accessToken: 'LATE' })), { ok: true, value: null });
    const refreshed = await store.replace(id, marked.value.revision, grant({ accessToken: 'RENEWED', refreshToken: 'ROTATED', retiringAccessToken: ACCESS }));
    assert.equal(refreshed.ok, true);
    const reopened = new TwitchAccountStore(directory, crypto);
    assert.deepEqual(await reopened.read(id), { ok: true, value: refreshed.value });
    assert.equal('refreshing' in refreshed.value.grant, false);
    // Encrypted at rest, one file per instance, no partial files left.
    const bytes = (await readFile(file(directory, id))).toString('latin1');
    for (const text of ['RENEWED', 'ROTATED', ACCESS, '12345', 'owned_account', 'accessToken']) assert.ok(!bytes.includes(text), text);
    assert.deepEqual(await files(directory), [`${id}.bin`]);
  });
});

test('a failed write keeps the previous record and leaves no partial file', async () => {
  await withDirectory(async directory => {
    const crypto = encryption(), store = new TwitchAccountStore(directory, crypto), id = randomUUID();
    const saved = (await store.replace(id, null, grant())).value, before = await readFile(file(directory, id));
    crypto.state.failEncrypt = true;
    assert.deepEqual(await store.replace(id, saved.revision, grant({ refreshing: true })), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await store.clear(id), { ok: false, category: 'STORAGE' });
    crypto.state.failEncrypt = false;
    assert.deepEqual(await readFile(file(directory, id)), before);
    assert.deepEqual(await files(directory), [`${id}.bin`]);
    assert.deepEqual(await store.read(id), { ok: true, value: saved });
  });
});

test('Forget replaces the record with an empty one under a new revision, even an unreadable record, and keeps other instances', async () => {
  await withDirectory(async directory => {
    const crypto = encryption(), store = new TwitchAccountStore(directory, crypto), id = randomUUID(), other = randomUUID();
    const saved = (await store.replace(id, null, grant())).value, kept = (await store.replace(other, null, grant({ userId: '678' }))).value;
    const cleared = await store.clear(id);
    assert.deepEqual(cleared, { ok: true, value: { previous: saved, unknown: false } });
    const empty = (await store.read(id)).value;
    assert.deepEqual(empty, { schema: 1, instanceId: id, revision: empty.revision, grant: null });
    assert.notEqual(empty.revision, saved.revision);
    // A late writer holding the forgotten revision cannot bring it back.
    assert.deepEqual(await store.replace(id, saved.revision, grant()), { ok: true, value: null });
    assert.deepEqual(await store.replace(id, null, grant()), { ok: true, value: null });
    assert.deepEqual(await store.read(other), { ok: true, value: kept });
    // Forget of an instance without a record still leaves an empty record.
    const fresh = randomUUID();
    assert.deepEqual(await store.clear(fresh), { ok: true, value: { previous: null, unknown: false } });
    assert.equal((await store.read(fresh)).value.grant, null);
    // An unreadable record: reads and writes refuse without touching it; Forget replaces it.
    await writeFile(file(directory, other), Buffer.from('not ciphertext'));
    assert.deepEqual(await store.read(other), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await store.replace(other, kept.revision, grant()), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await readFile(file(directory, other)), Buffer.from('not ciphertext'));
    assert.deepEqual(await store.clear(other), { ok: true, value: { previous: null, unknown: true } });
    assert.equal((await store.read(other)).value.grant, null);
    // A record for another instance, moved into this one's file, is refused.
    await writeFile(file(directory, id), await readFile(file(directory, fresh)));
    assert.deepEqual(await store.read(id), { ok: false, category: 'STORAGE' });
    assert.deepEqual((await files(directory)).length, 3);
  });
});

test('only valid instance ids, revisions and grants are stored', async () => {
  await withDirectory(async directory => {
    const store = new TwitchAccountStore(directory, encryption()), id = randomUUID();
    for (const bad of ['../route-profiles', '00000000-0000-0000-0000-000000000001', id.toUpperCase(), '', 5]) {
      assert.deepEqual(await store.read(bad), { ok: false, category: 'STORAGE' }, String(bad));
      assert.deepEqual(await store.replace(bad, null, grant()), { ok: false, category: 'STORAGE' }, String(bad));
      assert.deepEqual(await store.clear(bad), { ok: false, category: 'STORAGE' }, String(bad));
    }
    for (const bad of [grant({ clientId: 'other' }), grant({ scopes: ['user:read:follows', 'extra'] }), grant({ accessToken: 'x'.repeat(2049) }),
      grant({ refreshing: false }), grant({ extra: 1 }), grant({ retiringAccessToken: ACCESS }), grant({ validatedAtMs: 1 }), { ...grant(), accessToken: undefined }])
      assert.deepEqual(await store.replace(id, null, bad), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await store.replace(id, 'not-a-revision', grant()), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await files(directory), []);
    // A record saved before 2026-12-02 loses its former local deadline.
    const saved = await store.replace(id, null, grant({ retentionUntilMs: 1_800_600_000_000 }));
    assert.deepEqual(saved.value.grant, grant());
  });
});

test('without usable OS encryption nothing is read or stored, and Forget deletes the file', async () => {
  await withDirectory(async directory => {
    const crypto = encryption(), store = new TwitchAccountStore(directory, crypto), id = randomUUID(), absent = randomUUID();
    const saved = (await store.replace(id, null, grant())).value;
    crypto.state.available = false;
    assert.deepEqual(await store.read(id), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await store.replace(id, saved.revision, grant({ refreshing: true })), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await store.replace(absent, null, grant()), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await store.migrate(absent, { schema: 1, instanceId: absent, revision: randomUUID(), grant: grant() }), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await files(directory), [`${id}.bin`]);
    // The grant cannot be read to revoke it, so it is reported as unknown.
    assert.deepEqual(await store.clear(id), { ok: true, value: { previous: null, unknown: true } });
    assert.deepEqual(await store.clear(absent), { ok: true, value: { previous: null, unknown: false } });
    assert.deepEqual(await files(directory), []);
    crypto.state.available = true;
    assert.deepEqual(await store.read(id), { ok: true, value: null });
  });
});

test('a former IndexedDB record moves once: saved and read back when none exists, otherwise the protected record wins', async () => {
  await withDirectory(async directory => {
    const crypto = encryption(), store = new TwitchAccountStore(directory, crypto), id = randomUUID();
    const legacy = { schema: 1, instanceId: id, revision: randomUUID(), grant: grant({ retentionUntilMs: 1_800_600_000_000 }) };
    assert.deepEqual(await store.migrate(id, legacy), { ok: true, value: 'saved' });
    // The same revision, so a controller holding it keeps working.
    assert.deepEqual(await store.read(id), { ok: true, value: { ...legacy, grant: grant() } });
    const bytes = (await readFile(file(directory, id))).toString('latin1');
    assert.ok(!bytes.includes(ACCESS) && !bytes.includes(REFRESH));
    // A second copy (a crash before the renderer deleted its own) never replaces it.
    const newer = (await store.replace(id, legacy.revision, grant({ accessToken: 'RENEWED' }))).value;
    assert.deepEqual(await store.migrate(id, legacy), { ok: true, value: 'kept' });
    assert.deepEqual(await store.read(id), { ok: true, value: newer });
    // A forgotten instance's empty record also wins.
    const forgotten = randomUUID();
    await store.clear(forgotten);
    assert.deepEqual(await store.migrate(forgotten, { ...legacy, instanceId: forgotten }), { ok: true, value: 'kept' });
    assert.equal((await store.read(forgotten)).value.grant, null);
    // An unreadable protected record is not overwritten; the renderer keeps its copy.
    const damaged = randomUUID();
    await writeFile(file(directory, damaged), Buffer.from('not ciphertext'));
    assert.deepEqual(await store.migrate(damaged, { ...legacy, instanceId: damaged }), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await readFile(file(directory, damaged)), Buffer.from('not ciphertext'));
    // A record whose instance or shape does not match is refused.
    const other = randomUUID();
    for (const bad of [{ ...legacy }, { ...legacy, instanceId: other, revision: 'x' }, { ...legacy, instanceId: other, grant: { ...grant(), clientId: 'other' } }])
      assert.deepEqual(await store.migrate(other, bad), { ok: false, category: 'STORAGE' });
    assert.equal((await files(directory)).includes(`${other}.bin`), false);
    // The read-back must match: a cipher that loses data fails the move.
    const lossy = encryption(), lossyStore = new TwitchAccountStore(directory, lossy), decrypt = lossy.decrypt, moved = randomUUID();
    lossy.decrypt = async data => JSON.stringify({ ...JSON.parse(await decrypt(data)), revision: randomUUID() });
    assert.deepEqual(await lossyStore.migrate(moved, { ...legacy, instanceId: moved }), { ok: false, category: 'STORAGE' });
    assert.equal((await files(directory)).includes(`${moved}.bin`), false);
  });
});

test('the Twitch account bridge answers only the app window top frame with exact arguments, and tells other windows of changes', async () => {
  const frame = (url, top = true, ids = [1, 1]) => ({ url, origin: new URL(url).protocol === 'tachiai:' ? `tachiai://${new URL(url).host}` : new URL(url).origin,
    parent: top ? null : {}, processId: ids[0], routingId: ids[1] });
  const sent = [];
  const window = (id, url = APP_ENTRY) => ({ id, mainFrame: { processId: 1, routingId: 1 }, getURL: () => url, send: (...args) => sent.push([id, ...args]) });
  const sender = window(7), other = window(9), elsewhere = window(10, 'tachiai://abema/harness/abema-app-player.html');
  const windows = new Set([sender, other, elsewhere]);
  const calls = [], id = randomUUID(), revision = randomUUID(), record = { schema: 1, instanceId: id, revision, grant: grant() };
  let answer = { ok: true, value: record };
  const store = {
    read: async (...args) => (calls.push(['read', ...args]), answer),
    replace: async (...args) => (calls.push(['replace', ...args]), answer),
    clear: async (...args) => (calls.push(['clear', ...args]), answer),
    migrate: async (...args) => (calls.push(['migrate', ...args]), answer),
  };
  const handlers = new Map();
  installTwitchAccountIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, windows, store);
  assert.deepEqual([...handlers.keys()].sort(), Object.values(TWITCH_ACCOUNT_CHANNELS).filter(channel => !channel.endsWith(':changed')).sort());
  const app = { sender, senderFrame: frame(APP_ENTRY) }, invoke = (channel, event, ...args) => handlers.get(TWITCH_ACCOUNT_CHANNELS[channel])(event, ...args);
  assert.deepEqual(await invoke('read', app, id), answer);
  assert.deepEqual(sent, []);
  assert.deepEqual(await invoke('replace', app, id, null, grant()), answer);
  assert.deepEqual(await invoke('replace', app, id, revision, null), answer);
  assert.deepEqual(await invoke('clear', app, id), answer);
  assert.deepEqual(await invoke('migrate', app, id, record), answer);
  // Only the instance id, and only to the other app windows.
  assert.deepEqual(sent, Array(4).fill([9, TWITCH_ACCOUNT_CHANNELS.changed, id]));
  sent.length = 0;
  for (const value of [null, 'kept']) {
    answer = { ok: true, value };
    await invoke('replace', app, id, null, grant()); await invoke('migrate', app, id, record);
  }
  answer = { ok: false, category: 'STORAGE' };
  await invoke('clear', app, id);
  assert.deepEqual(sent, []);
  assert.deepEqual(calls.map(call => call[0]), ['read', 'replace', 'replace', 'clear', 'migrate', 'replace', 'migrate', 'replace', 'migrate', 'clear']);
  calls.length = 0;
  const others = [
    { sender, senderFrame: frame('tachiai://abema/harness/abema-app-player.html', false, [2, 5]) },
    { sender, senderFrame: frame(APP_ENTRY, false, [1, 2]) },
    { sender, senderFrame: frame('tachiai://app/harness/index.html') },
    { sender, senderFrame: null },
    { sender: window(8), senderFrame: frame(APP_ENTRY) },
  ];
  for (const event of others) {
    await assert.rejects(invoke('read', event, id), /Refused/);
    await assert.rejects(invoke('replace', event, id, null, grant()), /Refused/);
    await assert.rejects(invoke('clear', event, id), /Refused/);
    await assert.rejects(invoke('migrate', event, id, record), /Refused/);
  }
  for (const args of [[], ['../route-profiles'], [id.toUpperCase()], [id, 'extra']]) {
    await assert.rejects(invoke('read', app, ...args), /Refused/, JSON.stringify(args));
    await assert.rejects(invoke('clear', app, ...args), /Refused/, JSON.stringify(args));
  }
  for (const args of [[id], [id, null], [id, 'revision', grant()], [id, null, grant({ clientId: 'other' })], [id, null, grant({ accessToken: 'x'.repeat(4096) })],
    [id, null, { ...grant(), extra: true }], [id, null, grant(), 'extra'], ['../x', null, grant()], [id, undefined, grant()]])
    await assert.rejects(invoke('replace', app, ...args), /Refused/, JSON.stringify(args).slice(0, 80));
  for (const args of [[id], [id, { ...record, instanceId: randomUUID() }], [id, { ...record, revision: 'x' }], [id, { ...record, grant: { malformed: true } }],
    [id, record, 'extra']])
    await assert.rejects(invoke('migrate', app, ...args), /Refused/, JSON.stringify(args).slice(0, 80));
  assert.deepEqual(calls, []);
  assert.deepEqual(sent, []);
});
