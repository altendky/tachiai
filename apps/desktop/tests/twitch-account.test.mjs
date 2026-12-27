// Saved Twitch grants (#975): the encrypted store of the shared model's
// documents (#991), its compare-and-set, Forget, per-instance files, model
// checks, unavailable OS encryption, the migration of main's former files and
// the renderer's former IndexedDB records, and the bridge's sender and
// argument checks. Synthetic tokens only.
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { clearedTwitchAppDocument, migratedTwitchAppDocument } from '../dist/shared/twitch-app-grant.js';
import { loadCore, loadModel } from '../dist/core.js';
import { TWITCH_ACCOUNT_CHANNELS, installTwitchAccountIpc } from '../dist/twitch-account-ipc.js';
import { TwitchAccountStore } from '../dist/twitch-account-store.js';
import { APP_ENTRY } from '../dist/policy.js';

// The shared core's client and scope, which a saved grant names.
const { clientId: TWITCH_PROOF_CLIENT, catalogScope: TWITCH_PROOF_SCOPE } = loadCore().twitchAccountPolicy();

const model = loadModel();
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
// The former record's grant, and the model's documents.
const grant = (extra = {}) => ({ clientId: TWITCH_PROOF_CLIENT, userId: '12345', login: 'owned_account', scopes: [TWITCH_PROOF_SCOPE],
  accessToken: ACCESS, refreshToken: REFRESH, retiringAccessToken: null, savedAtMs: 1_800_000_000_000, validatedAtMs: 1_800_000_000_000,
  providerExpiresAtMs: 1_800_003_600_000, ...extra });
const former = (id, extra = {}) => ({ schema: 1, instanceId: id, revision: randomUUID(), grant: grant(extra) });
const document = (id, extra = {}) => migratedTwitchAppDocument(model, former(id, extra), id);
const text = handle => { try { return new TextDecoder().decode(model.twitchGrantToStorageBytes(handle)); } finally { handle.free(); } };
const changed = (id, value, change) => {
  const handle = model.twitchGrantFromStorageBytes(new TextEncoder().encode(value), id);
  try { return text(change(handle)); } finally { handle.free(); }
};
const marker = (id, value) => changed(id, value, handle => model.twitchGrantBeginRefresh(handle));
// A stored document as the model reads it.
const view = (id, stored) => {
  const handle = model.twitchGrantFromStorageBytes(new TextEncoder().encode(stored.document), id);
  try { return { state: model.twitchGrantInfo(handle).state?.kind, access: model.revealTwitchAccessToken(handle) ?? null }; } finally { handle.free(); }
};
const DIRECTORY = 'model-twitch-grants', FORMER = 'twitch-accounts';
const file = (directory, id) => join(directory, DIRECTORY, `${id}.bin`), formerFile = (directory, id) => join(directory, FORMER, `${id}.bin`);
async function withDirectory(work) {
  const directory = await mkdtemp(join(tmpdir(), 'tachiai-twitch-accounts-'));
  try { await work(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}
const files = async (directory, name = DIRECTORY) => (await readdir(join(directory, name)).catch(() => [])).sort();
const storeIn = (directory, crypto = encryption()) => new TwitchAccountStore(directory, crypto, () => model);
// Main's former file: the browser's former record, encrypted.
async function writeFormer(directory, crypto, id, record) {
  await mkdir(join(directory, FORMER), { recursive: true });
  await writeFile(formerFile(directory, id), await crypto.encrypt(JSON.stringify(record)));
}

test('replace is a compare-and-set on the record revision; a mismatch changes nothing', async () => {
  await withDirectory(async directory => {
    const crypto = encryption(), store = storeIn(directory, crypto), id = randomUUID(), saved = document(id);
    assert.deepEqual(await store.read(id), { ok: true, value: null });
    assert.deepEqual(await files(directory), []);
    const first = await store.replace(id, null, saved);
    assert.equal(first.ok, true);
    assert.deepEqual(first.value, { revision: first.value.revision, document: saved });
    // A writer that expected no record, or an older revision, loses.
    const before = await readFile(file(directory, id));
    assert.deepEqual(await store.replace(id, null, document(id, { accessToken: 'OTHER' })), { ok: true, value: null });
    assert.deepEqual(await store.replace(id, randomUUID(), document(id, { accessToken: 'OTHER' })), { ok: true, value: null });
    assert.deepEqual(await readFile(file(directory, id)), before);
    // The refresh marker, then a later write against the first revision loses.
    const marked = await store.replace(id, first.value.revision, marker(id, saved));
    assert.equal(view(id, marked.value).state, 'refreshing');
    assert.notEqual(marked.value.revision, first.value.revision);
    assert.deepEqual(await store.replace(id, first.value.revision, document(id, { accessToken: 'LATE' })), { ok: true, value: null });
    const reopened = storeIn(directory, crypto);
    assert.deepEqual(await reopened.read(id), { ok: true, value: marked.value });
    // Encrypted at rest, one file per instance, no partial files left.
    const bytes = (await readFile(file(directory, id))).toString('latin1');
    for (const secret of [REFRESH, ACCESS, '12345', 'owned_account', 'refreshing']) assert.ok(!bytes.includes(secret), secret);
    assert.deepEqual(await files(directory), [`${id}.bin`]);
  });
});

test('a failed write keeps the previous record and leaves no partial file', async () => {
  await withDirectory(async directory => {
    const crypto = encryption(), store = storeIn(directory, crypto), id = randomUUID(), saved = document(id);
    const stored = (await store.replace(id, null, saved)).value, before = await readFile(file(directory, id));
    crypto.state.failEncrypt = true;
    assert.deepEqual(await store.replace(id, stored.revision, marker(id, saved)), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await store.clear(id), { ok: false, category: 'STORAGE' });
    crypto.state.failEncrypt = false;
    assert.deepEqual(await readFile(file(directory, id)), before);
    assert.deepEqual(await files(directory), [`${id}.bin`]);
    assert.deepEqual(await store.read(id), { ok: true, value: stored });
  });
});

test('Forget replaces the record with the cleared one under a new revision, even an unreadable record, and keeps other instances', async () => {
  await withDirectory(async directory => {
    const store = storeIn(directory), id = randomUUID(), other = randomUUID();
    const saved = (await store.replace(id, null, document(id))).value, kept = (await store.replace(other, null, document(other, { userId: '678' }))).value;
    const cleared = await store.clear(id);
    assert.deepEqual(cleared, { ok: true, value: { previous: saved, unknown: false } });
    const empty = (await store.read(id)).value;
    assert.deepEqual(view(id, empty), { state: 'cleared', access: null });
    assert.notEqual(empty.revision, saved.revision);
    // A late writer holding the forgotten revision cannot bring it back.
    assert.deepEqual(await store.replace(id, saved.revision, document(id)), { ok: true, value: null });
    assert.deepEqual(await store.replace(id, null, document(id)), { ok: true, value: null });
    assert.deepEqual(await store.read(other), { ok: true, value: kept });
    // Forget of an instance without a record still leaves a cleared record.
    const fresh = randomUUID();
    assert.deepEqual(await store.clear(fresh), { ok: true, value: { previous: null, unknown: false } });
    assert.equal(view(fresh, (await store.read(fresh)).value).state, 'cleared');
    // An unreadable record: reads and writes refuse (INVALID_RECORD) without touching it; Forget replaces it.
    await writeFile(file(directory, other), Buffer.from('not ciphertext'));
    assert.deepEqual(await store.read(other), { ok: false, category: 'INVALID_RECORD' });
    assert.deepEqual(await store.replace(other, kept.revision, document(other)), { ok: false, category: 'INVALID_RECORD' });
    assert.deepEqual(await readFile(file(directory, other)), Buffer.from('not ciphertext'));
    assert.deepEqual(await store.clear(other), { ok: true, value: { previous: null, unknown: true } });
    assert.equal(view(other, (await store.read(other)).value).state, 'cleared');
    // A record for another instance, moved into this one's file, is refused.
    await writeFile(file(directory, id), await readFile(file(directory, fresh)));
    assert.deepEqual(await store.read(id), { ok: false, category: 'INVALID_RECORD' });
    assert.deepEqual((await files(directory)).length, 3);
  });
});

test('only valid instance ids, revisions and documents the model accepts are stored', async () => {
  await withDirectory(async directory => {
    const store = storeIn(directory), id = randomUUID(), saved = document(id);
    for (const bad of ['../route-profiles', '00000000-0000-0000-0000-000000000001', id.toUpperCase(), '', 5]) {
      assert.deepEqual(await store.read(bad), { ok: false, category: 'STORAGE' }, String(bad));
      assert.deepEqual(await store.replace(bad, null, saved), { ok: false, category: 'STORAGE' }, String(bad));
      assert.deepEqual(await store.clear(bad), { ok: false, category: 'STORAGE' }, String(bad));
    }
    // Another instance's document, a document not in the model's own form,
    // and text that is no document.
    const spaced = JSON.stringify(JSON.parse(saved), null, 1);
    for (const bad of [document(randomUUID()), spaced, 'not a document', '', null, 5, 'x'.repeat(20000)])
      assert.deepEqual(await store.replace(id, null, bad), { ok: false, category: 'STORAGE' }, String(bad).slice(0, 40));
    assert.deepEqual(await store.replace(id, 'not-a-revision', saved), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await files(directory), []);
    assert.equal((await store.replace(id, null, clearedTwitchAppDocument(model, id))).ok, true);
  });
});

test('without usable OS encryption nothing is read or stored, and Forget deletes the files', async () => {
  await withDirectory(async directory => {
    const crypto = encryption(), store = storeIn(directory, crypto), id = randomUUID(), absent = randomUUID(), moved = randomUUID();
    const saved = (await store.replace(id, null, document(id))).value;
    await writeFormer(directory, crypto, moved, former(moved));
    crypto.state.available = false;
    assert.deepEqual(await store.read(id), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await store.replace(id, saved.revision, marker(id, saved.document)), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await store.replace(absent, null, document(absent)), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await store.migrate(absent, former(absent)), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await files(directory), [`${id}.bin`]);
    // The grant cannot be read to revoke it, so it is reported as unknown.
    assert.deepEqual(await store.clear(id), { ok: true, value: { previous: null, unknown: true } });
    assert.deepEqual(await store.clear(moved), { ok: true, value: { previous: null, unknown: true } });
    assert.deepEqual(await store.clear(absent), { ok: true, value: { previous: null, unknown: false } });
    assert.deepEqual(await files(directory), []);
    assert.deepEqual(await files(directory, FORMER), []);
    crypto.state.available = true;
    assert.deepEqual(await store.read(id), { ok: true, value: null });
  });
});

test('main\'s former file is migrated by the model once, a refused one is deleted, and a former Forget beside the record clears it', async () => {
  await withDirectory(async directory => {
    const crypto = encryption(), store = storeIn(directory, crypto), id = randomUUID();
    await writeFormer(directory, crypto, id, former(id, { retentionUntilMs: 1_800_600_000_000 }));
    const read = (await store.read(id)).value;
    assert.deepEqual(view(id, read), { state: 'ready', access: ACCESS });
    assert.deepEqual(await files(directory, FORMER), []);
    assert.deepEqual(await store.read(id), { ok: true, value: read });
    // A former file the model refuses is deleted on desktop (#1858): the
    // instance reads as not connected, and Connect starts from no record.
    const refused = randomUUID(), alsoRefused = randomUUID();
    await writeFormer(directory, crypto, refused, { schema: 2, instanceId: refused });
    assert.deepEqual(await store.read(refused), { ok: true, value: null });
    assert.deepEqual(await files(directory, FORMER), []);
    assert.equal((await files(directory)).includes(`${refused}.bin`), false);
    assert.deepEqual(await store.read(refused), { ok: true, value: null });
    await writeFormer(directory, crypto, alsoRefused, { ...former(alsoRefused), grant: { ...grant(), clientId: 'other' } });
    assert.equal((await store.replace(alsoRefused, null, document(alsoRefused))).ok, true);
    assert.deepEqual(await files(directory, FORMER), []);
    assert.deepEqual(view(alsoRefused, (await store.read(alsoRefused)).value), { state: 'ready', access: ACCESS });
    // Forget of one not yet read also deletes it; its token cannot be read to revoke.
    await writeFormer(directory, crypto, refused, { schema: 2, instanceId: refused });
    assert.deepEqual(await store.clear(refused), { ok: true, value: { previous: null, unknown: true } });
    assert.deepEqual(await files(directory, FORMER), []);
    // A former file left by an interrupted migration is deleted; an earlier
    // version's Forget written since clears the record.
    await writeFormer(directory, crypto, id, former(id, { accessToken: 'LEFTOVER' }));
    assert.deepEqual(await store.read(id), { ok: true, value: read });
    assert.deepEqual(await files(directory, FORMER), []);
    await writeFormer(directory, crypto, id, { schema: 1, instanceId: id, revision: randomUUID(), grant: null });
    assert.equal(view(id, (await store.read(id)).value).state, 'cleared');
    assert.deepEqual(await files(directory, FORMER), []);
    // Forget of a former file not yet migrated returns it for revocation.
    const pending = randomUUID();
    await writeFormer(directory, crypto, pending, former(pending));
    const cleared = (await store.clear(pending)).value;
    assert.deepEqual({ previous: view(pending, cleared.previous), unknown: cleared.unknown }, { previous: { state: 'ready', access: ACCESS }, unknown: false });
    assert.deepEqual(await files(directory, FORMER), []);
  });
});

test('a former file that cannot be read or decrypted is never deleted; only the model\'s refusal deletes one', async () => {
  await withDirectory(async directory => {
    const crypto = encryption(), store = storeIn(directory, crypto), refused = randomUUID(), unreadable = randomUUID(), blocked = randomUUID();
    await writeFormer(directory, crypto, refused, { schema: 2, instanceId: refused });
    const before = await readFile(formerFile(directory, refused));
    // Without usable OS encryption nothing is read, so nothing is deleted.
    crypto.state.available = false;
    assert.deepEqual(await store.read(refused), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await store.replace(refused, null, document(refused)), { ok: false, category: 'STORAGE' });
    crypto.state.available = true;
    // Nor when decryption fails: the record is unreadable, not refused.
    crypto.state.failDecrypt = true;
    assert.deepEqual(await store.read(refused), { ok: false, category: 'INVALID_RECORD' });
    crypto.state.failDecrypt = false;
    assert.deepEqual(await readFile(formerFile(directory, refused)), before);
    // Bytes that are not this store's ciphertext are unreadable and stay.
    await writeFile(formerFile(directory, unreadable), Buffer.from('not ciphertext'));
    assert.deepEqual(await store.read(unreadable), { ok: false, category: 'INVALID_RECORD' });
    assert.deepEqual(await readFile(formerFile(directory, unreadable)), Buffer.from('not ciphertext'));
    // A file that cannot be read is a storage failure and stays.
    await mkdir(formerFile(directory, blocked));
    assert.deepEqual(await store.read(blocked), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await files(directory, FORMER), [`${blocked}.bin`, `${refused}.bin`, `${unreadable}.bin`].sort());
    assert.deepEqual(await files(directory), []);
    // Once it can be read and the model refuses it, it is deleted.
    assert.deepEqual(await store.read(refused), { ok: true, value: null });
    assert.equal((await files(directory, FORMER)).includes(`${refused}.bin`), false);
  });
});

test('a former IndexedDB record moves once: migrated, saved and read back when none exists, otherwise the protected record wins', async () => {
  await withDirectory(async directory => {
    const crypto = encryption(), store = storeIn(directory, crypto), id = randomUUID();
    const legacy = former(id, { retentionUntilMs: 1_800_600_000_000 });
    assert.deepEqual(await store.migrate(id, legacy), { ok: true, value: 'saved' });
    const saved = (await store.read(id)).value;
    assert.deepEqual(view(id, saved), { state: 'ready', access: ACCESS });
    const bytes = (await readFile(file(directory, id))).toString('latin1');
    assert.ok(!bytes.includes(ACCESS) && !bytes.includes(REFRESH));
    // A second copy (a crash before the renderer deleted its own) never replaces it.
    const newer = (await store.replace(id, saved.revision, document(id, { accessToken: 'RENEWED' }))).value;
    assert.deepEqual(await store.migrate(id, legacy), { ok: true, value: 'kept' });
    assert.deepEqual(await store.read(id), { ok: true, value: newer });
    // A forgotten instance's cleared record also wins.
    const forgotten = randomUUID();
    await store.clear(forgotten);
    assert.deepEqual(await store.migrate(forgotten, { ...legacy, instanceId: forgotten }), { ok: true, value: 'kept' });
    assert.equal(view(forgotten, (await store.read(forgotten)).value).state, 'cleared');
    // An unreadable protected record is not overwritten; the renderer keeps its copy.
    const damaged = randomUUID();
    await writeFile(file(directory, damaged), Buffer.from('not ciphertext'));
    assert.deepEqual(await store.migrate(damaged, { ...legacy, instanceId: damaged }), { ok: false, category: 'INVALID_RECORD' });
    assert.deepEqual(await readFile(file(directory, damaged)), Buffer.from('not ciphertext'));
    // A record the model refuses, or one for another instance, is refused.
    const other = randomUUID();
    for (const bad of [{ ...legacy }, { ...legacy, instanceId: other, revision: 'x' }, { ...legacy, instanceId: other, grant: { ...grant(), clientId: 'other' } }, { schema: 2 }])
      assert.deepEqual(await store.migrate(other, bad), { ok: false, category: 'STORAGE' });
    assert.equal((await files(directory)).includes(`${other}.bin`), false);
    // The read-back must match: a cipher that loses data fails the move.
    const lossy = encryption(), lossyStore = storeIn(directory, lossy), decrypt = lossy.decrypt, moved = randomUUID();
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
  const calls = [], id = randomUUID(), revision = randomUUID(), record = former(id), saved = document(id);
  let answer = { ok: true, value: { revision, document: saved } };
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
  assert.deepEqual(await invoke('replace', app, id, null, saved), answer);
  assert.deepEqual(await invoke('replace', app, id, revision, saved), answer);
  assert.deepEqual(await invoke('clear', app, id), answer);
  assert.deepEqual(await invoke('migrate', app, id, record), answer);
  // Only the instance id, and only to the other app windows.
  assert.deepEqual(sent, Array(4).fill([9, TWITCH_ACCOUNT_CHANNELS.changed, id]));
  sent.length = 0;
  for (const value of [null, 'kept']) {
    answer = { ok: true, value };
    await invoke('replace', app, id, null, saved); await invoke('migrate', app, id, record);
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
    await assert.rejects(invoke('replace', event, id, null, saved), /Refused/);
    await assert.rejects(invoke('clear', event, id), /Refused/);
    await assert.rejects(invoke('migrate', event, id, record), /Refused/);
  }
  for (const args of [[], ['../route-profiles'], [id.toUpperCase()], [id, 'extra']]) {
    await assert.rejects(invoke('read', app, ...args), /Refused/, JSON.stringify(args));
    await assert.rejects(invoke('clear', app, ...args), /Refused/, JSON.stringify(args));
  }
  // The store checks a document with the model; the bridge refuses what can be no document.
  for (const args of [[id], [id, null], [id, revision, null], [id, 'revision', saved], [id, null, grant()], [id, null, 'x'.repeat(20000)],
    [id, null, saved, 'extra'], ['../x', null, saved], [id, undefined, saved]])
    await assert.rejects(invoke('replace', app, ...args), /Refused/, JSON.stringify(args).slice(0, 80));
  for (const args of [[id], [id, { padding: 'x'.repeat(20000) }], [id, record, 'extra']])
    await assert.rejects(invoke('migrate', app, ...args), /Refused/, JSON.stringify(args).slice(0, 80));
  assert.deepEqual(calls, []);
  assert.deepEqual(sent, []);
});
