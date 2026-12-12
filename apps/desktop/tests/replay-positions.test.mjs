// Remembered replay positions (#655 part 2): the encrypted store's order, cap
// and failure rules, mirroring Android's ReplayPositionStoreTest, the shared
// key check against the core, and the bridge's sender and argument checks.
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadCore, loadModel } from '../dist/core.js';
import { REPLAY_POSITION_CHANNELS, installReplayPositionIpc } from '../dist/replay-position-ipc.js';
import { ReplayPositionStore } from '../dist/replay-position-store.js';
import { APP_ENTRY } from '../dist/policy.js';

const repository = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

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
const key = index => index.toString(16).padStart(64, '0');
const at = (item, positionMs) => ({ item, positionMs });
// The record's rules are the model's (#1556).
const model = loadModel(), validReplayPositionKey = candidate => model.isStoredKey(candidate);
const { maxReplayPositions: MAX_REPLAY_POSITION_RECORDS, maxReplayPositionMs: MAX_REPLAY_POSITION_MS } = model.modelLimits();
// The model's document, and the former schema-1 file it migrates from (#991).
const FILE = 'model-replay-positions.bin', FORMER = 'replay-positions.bin';
async function withDirectory(work) {
  const directory = await mkdtemp(join(tmpdir(), 'tachiai-replay-positions-'));
  try { await work(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}
// Everything saved, most recent first.
async function everything(store, count = 1000) {
  const result = await store.read(Array.from({ length: Math.min(count, MAX_REPLAY_POSITION_RECORDS) }, (_, index) => key(index)));
  assert.equal(result.ok, true);
  return result.value;
}

test("the model's limits and key check agree with the core", async () => {
  const core = loadCore(), constants = core.timingConstants();
  assert.equal(MAX_REPLAY_POSITION_RECORDS, constants.maxReplayPositionRecords);
  assert.equal(MAX_REPLAY_POSITION_MS, constants.maxReplayPositionMs);
  const vectors = JSON.parse(await readFile(join(repository, 'conformance/timing/replay/valid-replay-position-key.json'), 'utf8'));
  assert.ok(vectors.cases.length > 0);
  for (const { name, input: { candidate }, expected } of vectors.cases) {
    assert.equal(core.validReplayPositionKey(candidate), expected, name);
    assert.equal(validReplayPositionKey(candidate), expected, name);
  }
  for (const candidate of ['', key(1).slice(1), key(1) + '0', key(0xab).toUpperCase(), 'g'.repeat(64), ` ${key(1).slice(1)}`])
    assert.equal(validReplayPositionKey(candidate), core.validReplayPositionKey(candidate), candidate);
  const keys = JSON.parse(await readFile(join(repository, 'conformance/timing/replay/replay-position-key.json'), 'utf8'));
  assert.ok(keys.cases.length > 0);
  for (const { name, input: { resource }, expected } of keys.cases) {
    assert.equal(core.replayPositionKey(resource), expected, name);
    assert.equal(validReplayPositionKey(expected), true, name);
  }
});

test('a missing record reads empty without writing; saves keep the most recently saved first', async () => {
  await withDirectory(async directory => {
    const crypto = encryption(), store = new ReplayPositionStore(directory, crypto);
    assert.deepEqual(await store.read([key(1)]), { ok: true, value: [] });
    assert.deepEqual(await readdir(directory), []);
    assert.deepEqual(await store.record([at(key(1), 8_045_000)]), { ok: true, value: null });
    assert.deepEqual(await store.record([at(key(2), 0), at(key(3), MAX_REPLAY_POSITION_MS)]), { ok: true, value: null });
    assert.deepEqual(await everything(new ReplayPositionStore(directory, crypto)),
      [at(key(2), 0), at(key(3), MAX_REPLAY_POSITION_MS), at(key(1), 8_045_000)]);
    // Saving an item again moves it to the front with its new position.
    await store.record([at(key(1), 8_055_000)]);
    assert.deepEqual(await everything(store), [at(key(1), 8_055_000), at(key(2), 0), at(key(3), MAX_REPLAY_POSITION_MS)]);
    // A read returns only the asked items; naming one twice is allowed.
    assert.deepEqual(await store.read([key(3), key(9), key(3)]), { ok: true, value: [at(key(3), MAX_REPLAY_POSITION_MS)] });
    assert.deepEqual(await store.read([]), { ok: true, value: [] });
    // An empty save writes nothing.
    const before = await readFile(join(directory, FILE));
    assert.deepEqual(await store.record([]), { ok: true, value: null });
    assert.deepEqual(await readFile(join(directory, FILE)), before);
    // Encrypted at rest: neither the keys nor the positions appear in the file.
    const bytes = before.toString('latin1');
    for (const text of [key(1).slice(-8), '8055000', 'positionMs', 'records']) assert.ok(!bytes.includes(text), text);
    assert.deepEqual(await readdir(directory), [FILE]);
  });
});

test('the cap keeps the 200 most recently saved items', async () => {
  await withDirectory(async directory => {
    const store = new ReplayPositionStore(directory, encryption());
    for (let index = 0; index < MAX_REPLAY_POSITION_RECORDS + 5; index++)
      assert.deepEqual(await store.record([at(key(index), index * 1000)]), { ok: true, value: null });
    const all = Array.from({ length: MAX_REPLAY_POSITION_RECORDS + 5 }, (_, index) => key(index));
    const kept = (await store.read(all.slice(0, 200))).value.concat((await store.read(all.slice(200))).value);
    assert.equal(kept.length, MAX_REPLAY_POSITION_RECORDS);
    const newest = (await store.read(all.slice(200))).value;
    assert.deepEqual(newest.map(position => position.item), all.slice(200).reverse());
    for (const index of [0, 4]) assert.deepEqual(await store.read([key(index)]), { ok: true, value: [] });
    assert.deepEqual(await store.read([key(5)]), { ok: true, value: [at(key(5), 5000)] });
    // Touching an old item makes it the most recent, so another is dropped instead.
    await store.record([at(key(5), 1), at(key(1000), 2)]);
    assert.deepEqual(await store.read([key(6), key(5), key(1000)]), { ok: true, value: [at(key(5), 1), at(key(1000), 2)] });
    assert.deepEqual((await store.read([key(7), key(204)])).value, [at(key(204), 204_000), at(key(7), 7000)]);
  });
});

test('forget removes only the given items and skips needless writes', async () => {
  await withDirectory(async directory => {
    const store = new ReplayPositionStore(directory, encryption());
    await store.record([at(key(1), 1000), at(key(2), 2000), at(key(3), 3000)]);
    assert.deepEqual(await store.forget([key(2), key(9)]), { ok: true, value: null });
    assert.deepEqual(await everything(store, 10), [at(key(1), 1000), at(key(3), 3000)]);
    const before = await readFile(join(directory, FILE));
    assert.deepEqual(await store.forget([key(9)]), { ok: true, value: null });
    assert.deepEqual(await store.forget([]), { ok: true, value: null });
    assert.deepEqual(await readFile(join(directory, FILE)), before);
  });
});

// A former record the model cannot migrate reads as empty, as before, and the
// next save replaces it.
test('corrupt, invalid or undecryptable records read empty and the next save replaces them', async () => {
  const valid = { item: key(1), positionMs: 5000 };
  const records = [
    'not json', JSON.stringify({ schema: 2, records: [] }), JSON.stringify({ schema: 1, records: {} }),
    JSON.stringify({ schema: 1, records: [], extra: 1 }),
    JSON.stringify({ schema: 1, records: Array.from({ length: 201 }, (_, index) => ({ item: key(index), positionMs: 0 })) }),
    JSON.stringify({ schema: 1, records: [{ ...valid, item: 'invalid' }] }),
    JSON.stringify({ schema: 1, records: [{ ...valid, item: key(1).toUpperCase().replace(/0/g, 'A') }] }),
    JSON.stringify({ schema: 1, records: [valid, valid] }),
    JSON.stringify({ schema: 1, records: [{ ...valid, positionMs: -1 }] }),
    JSON.stringify({ schema: 1, records: [{ ...valid, positionMs: MAX_REPLAY_POSITION_MS + 1 }] }),
    JSON.stringify({ schema: 1, records: [{ ...valid, positionMs: 0.5 }] }),
    JSON.stringify({ schema: 1, records: [{ ...valid, title: 'x' }] }),
    'x'.repeat(32769),
  ];
  for (const plaintext of records) await withDirectory(async directory => {
    const crypto = encryption(), store = new ReplayPositionStore(directory, crypto);
    await writeFile(join(directory, FORMER), await crypto.encrypt(plaintext));
    assert.deepEqual(await store.read([key(1), key(2)]), { ok: true, value: [] }, plaintext.slice(0, 80));
    assert.deepEqual(await store.forget([key(1)]), { ok: true, value: null });
    assert.deepEqual(await store.record([at(key(2), 9000)]), { ok: true, value: null });
    assert.deepEqual(await store.read([key(1), key(2)]), { ok: true, value: [at(key(2), 9000)] });
    assert.deepEqual(await readdir(directory), [FILE]);
  });
  await withDirectory(async directory => {
    // Bytes that do not decrypt, ciphertext from another key, and a failing decrypt.
    await writeFile(join(directory, FILE), 'not ciphertext');
    const crypto = encryption(), store = new ReplayPositionStore(directory, crypto);
    assert.deepEqual(await store.read([key(1)]), { ok: true, value: [] });
    await new ReplayPositionStore(directory, encryption()).record([at(key(1), 1000)]);
    assert.deepEqual(await store.read([key(1)]), { ok: true, value: [] });
    crypto.state.failDecrypt = true;
    assert.deepEqual(await store.read([key(1)]), { ok: true, value: [] });
    assert.deepEqual(await store.record([at(key(2), 2000)]), { ok: true, value: null });
    crypto.state.failDecrypt = false;
    assert.deepEqual(await store.read([key(1), key(2)]), { ok: true, value: [at(key(2), 2000)] });
  });
});

// former-replay-positions.json is the plaintext the store of 5d32f8d wrote
// for three items. It migrates once into the model's document, most recently
// saved first, with no way back (Q5).
const FORMER_POSITIONS = JSON.parse(readFileSync(new URL('./former-replay-positions.json', import.meta.url), 'utf8'));
test('a former record migrates once into the model document, keeping the order', async () => {
  await withDirectory(async directory => {
    const crypto = encryption();
    await writeFile(join(directory, FORMER), await crypto.encrypt(JSON.stringify(FORMER_POSITIONS)));
    const store = new ReplayPositionStore(directory, crypto), items = FORMER_POSITIONS.records.map(record => record.item);
    assert.deepEqual(await store.read([...items].reverse()), { ok: true, value: FORMER_POSITIONS.records });
    assert.deepEqual(await readdir(directory), [FILE]);
    const document = JSON.parse(await crypto.decrypt(await readFile(join(directory, FILE))));
    assert.equal(document.format, 'tachiai-replay-positions');
    assert.deepEqual(document.entries.map(entry => entry.key), items);
    assert.deepEqual(await new ReplayPositionStore(directory, crypto).read(items), { ok: true, value: FORMER_POSITIONS.records });
  });
});

test('storage failures reject without replacing the saved record', async () => {
  await withDirectory(async directory => {
    const crypto = encryption(), store = new ReplayPositionStore(directory, crypto);
    await store.record([at(key(1), 1000)]);
    const before = await readFile(join(directory, FILE));
    for (const failure of ['available', 'failEncrypt']) {
      if (failure === 'available') crypto.state.available = false; else crypto.state[failure] = true;
      assert.deepEqual(await store.record([at(key(2), 2000)]), { ok: false, category: 'STORAGE' }, failure);
      if (failure === 'failEncrypt') assert.deepEqual(await store.forget([key(1)]), { ok: false, category: 'STORAGE' }, failure);
      assert.deepEqual(await readFile(join(directory, FILE)), before);
      assert.deepEqual(await readdir(directory), [FILE]);
      crypto.state.available = true; crypto.state.failEncrypt = false;
    }
    assert.deepEqual(await store.read([key(1), key(2)]), { ok: true, value: [at(key(1), 1000)] });
  });
  // A directory that cannot hold the file.
  await withDirectory(async directory => {
    const store = new ReplayPositionStore(join(directory, 'missing'), encryption());
    assert.deepEqual(await store.record([at(key(1), 1000)]), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await readdir(directory), []);
  });
});

test('invalid items and positions are refused before reading or writing', async () => {
  await withDirectory(async directory => {
    const store = new ReplayPositionStore(directory, encryption());
    for (const positions of [[at('invalid', 1)], [at(key(1).toUpperCase().replace(/0/g, 'A'), 1)], [at(key(1), -1)],
      [at(key(1), MAX_REPLAY_POSITION_MS + 1)], [at(key(1), 0.5)], [at(key(1), 1), at(key(1), 2)], [{ ...at(key(1), 1), title: 'x' }],
      Array.from({ length: 201 }, (_, index) => at(key(index), 0)), 'invalid'])
      assert.deepEqual(await store.record(positions), { ok: false, category: 'STORAGE' }, JSON.stringify(positions).slice(0, 80));
    for (const items of [['invalid'], [key(1), key(1)], Array.from({ length: 201 }, (_, index) => key(index))])
      assert.deepEqual(await store.forget(items), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await store.read(['../replay-positions.bin']), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await readdir(directory), []);
  });
});

test('the replay positions bridge answers only the app window top frame with valid items', async () => {
  const frame = (url, top = true, ids = [1, 1]) => ({ url, origin: new URL(url).protocol === 'tachiai:' ? `tachiai://${new URL(url).host}` : new URL(url).origin,
    parent: top ? null : {}, processId: ids[0], routingId: ids[1] });
  const sender = { id: 7, mainFrame: { processId: 1, routingId: 1 } }, windows = new Set([sender]);
  const calls = [];
  const store = { read: async items => (calls.push(['read', items]), { ok: true, value: [] }),
    record: async positions => (calls.push(['record', positions]), { ok: true, value: null }),
    forget: async items => (calls.push(['forget', items]), { ok: true, value: null }) };
  const handlers = new Map();
  installReplayPositionIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, windows, store);
  assert.deepEqual([...handlers.keys()].sort(), Object.values(REPLAY_POSITION_CHANNELS).sort());
  const app = { sender, senderFrame: frame(APP_ENTRY) };
  assert.deepEqual(await handlers.get(REPLAY_POSITION_CHANNELS.read)(app, [key(1), key(1)]), { ok: true, value: [] });
  assert.deepEqual(await handlers.get(REPLAY_POSITION_CHANNELS.record)(app, [at(key(1), 1000)]), { ok: true, value: null });
  assert.deepEqual(await handlers.get(REPLAY_POSITION_CHANNELS.forget)(app, [key(1)]), { ok: true, value: null });
  assert.deepEqual(calls, [['read', [key(1), key(1)]], ['record', [at(key(1), 1000)]], ['forget', [key(1)]]]);
  calls.length = 0;
  const others = [
    { sender, senderFrame: frame('tachiai://abema/harness/abema-app-player.html', false, [2, 5]) },
    { sender, senderFrame: frame(APP_ENTRY, false, [1, 2]) },
    { sender, senderFrame: frame('tachiai://app/harness/index.html') },
    { sender, senderFrame: null },
    { sender: { id: 8, mainFrame: { processId: 1, routingId: 1 } }, senderFrame: frame(APP_ENTRY) },
  ];
  for (const event of others) {
    assert.throws(() => handlers.get(REPLAY_POSITION_CHANNELS.read)(event, [key(1)]), /Refused/);
    assert.throws(() => handlers.get(REPLAY_POSITION_CHANNELS.record)(event, [at(key(1), 0)]), /Refused/);
    assert.throws(() => handlers.get(REPLAY_POSITION_CHANNELS.forget)(event, [key(1)]), /Refused/);
  }
  const tooMany = Array.from({ length: 201 }, (_, index) => key(index));
  for (const args of [[], [key(1)], [['../replay-positions.bin']], [[key(0xab).toUpperCase()]], [[key(1)], 'extra'], [tooMany]])
    assert.throws(() => handlers.get(REPLAY_POSITION_CHANNELS.read)(app, ...args), /Refused/, JSON.stringify(args).slice(0, 80));
  for (const args of [[], [at(key(1), 0)], [[at(key(1), MAX_REPLAY_POSITION_MS + 1)]], [[at(key(1), -1)]], [[{ ...at(key(1), 0), title: 'x' }]],
    [[at(key(1), 0), at(key(1), 1)]], [[at('invalid', 0)]], [[at(key(1), 0)], 'extra'], [tooMany.map(item => at(item, 0))]])
    assert.throws(() => handlers.get(REPLAY_POSITION_CHANNELS.record)(app, ...args), /Refused/, JSON.stringify(args).slice(0, 80));
  for (const args of [[], [key(1)], [[key(1), key(1)]], [['invalid']], [[key(1)], 'extra'], [tooMany]])
    assert.throws(() => handlers.get(REPLAY_POSITION_CHANNELS.forget)(app, ...args), /Refused/, JSON.stringify(args).slice(0, 80));
  assert.deepEqual(calls, []);
});
