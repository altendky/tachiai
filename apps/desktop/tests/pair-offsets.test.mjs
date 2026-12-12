// Remembered pair offsets (#897): the encrypted store's record, capacity and
// failure rules, mirroring Android's PairOffsetStoreTest, and the bridge's
// sender and argument checks.
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadModel } from '../dist/core.js';
import { PAIR_OFFSET_CHANNELS, installPairOffsetIpc } from '../dist/pair-offset-ipc.js';
import { PairOffsetStore } from '../dist/pair-offset-store.js';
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
const key = index => index.toString(16).padStart(64, '0');
// The record's bound is the model's (#1556).
const MAX_PAIR_OFFSET_MS = loadModel().modelLimits().maxPairOffsetMs;
// The model's document, and the former schema-1 file it migrates from (#991).
const FILE = 'model-pair-offsets.bin', FORMER = 'pair-offsets.bin';
async function withDirectory(work) {
  const directory = await mkdtemp(join(tmpdir(), 'tachiai-pair-offsets-'));
  try { await work(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}
const correspondence = () => ({ aMs: 1_700_000_000_100, bMs: 1_800_000_000_200, aLive: true, bLive: true,
  aTimeline: { kind: 'dash', availabilityStartTimeMs: 1_700_000_000_000, periodStartMs: 0 },
  bTimeline: { kind: 'hls', samples: [{ sequence: 50, startTimeMs: 1_800_000_000_000, durationMs: 6000, discontinuity: 3 }] }, residualMs: -250 });

test('a missing record reads empty without writing; saves keep other pairs, disabled values and correspondences', async () => {
  await withDirectory(async directory => {
    const crypto = encryption(), store = new PairOffsetStore(directory, crypto);
    assert.deepEqual(await store.read(key(1)), { ok: true, value: null });
    assert.deepEqual(await readdir(directory), []);
    const first = { offsetMs: 26_400, enabled: true }, second = { offsetMs: -5_000, enabled: false, correspondence: correspondence() };
    assert.deepEqual(await store.save(key(1), first), { ok: true, value: null });
    assert.deepEqual(await store.save(key(2), second), { ok: true, value: null });
    const reopened = new PairOffsetStore(directory, crypto);
    assert.deepEqual(await reopened.read(key(1)), { ok: true, value: first });
    assert.deepEqual(await reopened.read(key(2)), { ok: true, value: second });
    await store.save(key(1), { ...first, enabled: false });
    assert.deepEqual(await store.read(key(1)), { ok: true, value: { ...first, enabled: false } });
    assert.deepEqual(await store.read(key(2)), { ok: true, value: second });
    // Encrypted at rest: neither the keys nor the values appear in the file.
    const bytes = (await readFile(join(directory, FILE))).toString('latin1');
    for (const text of [key(1).slice(-8) + '"', '26400', '1700000000100', 'offsetMs']) assert.ok(!bytes.includes(text), text);
    assert.deepEqual(await readdir(directory), [FILE]);
  });
});

test('64 pairs fit; a 65th is refused without evicting another, while an existing pair still updates', async () => {
  await withDirectory(async directory => {
    const store = new PairOffsetStore(directory, encryption());
    for (let index = 0; index < 64; index++) assert.equal((await store.save(key(index), { offsetMs: index, enabled: true })).ok, true);
    const before = await readFile(join(directory, FILE));
    assert.deepEqual(await store.save(key(64), { offsetMs: 1, enabled: true }), { ok: false, category: 'CAPACITY' });
    assert.deepEqual(await readFile(join(directory, FILE)), before);
    assert.deepEqual(await store.read(key(64)), { ok: true, value: null });
    assert.deepEqual(await store.save(key(0), { offsetMs: -MAX_PAIR_OFFSET_MS, enabled: false }), { ok: true, value: null });
    assert.deepEqual(await store.read(key(0)), { ok: true, value: { offsetMs: -MAX_PAIR_OFFSET_MS, enabled: false } });
    assert.deepEqual(await store.read(key(63)), { ok: true, value: { offsetMs: 63, enabled: true } });
  });
});

// Every pair fits, with the largest timeline evidence, as on Android (Q3).
test('64 pairs with the largest timeline evidence fit, and a 65th is refused', async () => {
  await withDirectory(async directory => {
    const samples = Array.from({ length: 8 }, (_, index) => ({ sequence: 1_000_000_000 + index,
      startTimeMs: 1_700_000_000_000 + index * 6000, durationMs: 6000, discontinuity: 0 }));
    const saved = { offsetMs: 25_000, enabled: true, correspondence: { ...correspondence(),
      aTimeline: { kind: 'hls', samples }, bTimeline: { kind: 'hls', samples } } };
    const store = new PairOffsetStore(directory, encryption());
    for (let index = 0; index < 64; index++) assert.deepEqual(await store.save(key(index), saved), { ok: true, value: null });
    const before = await readFile(join(directory, FILE));
    assert.deepEqual(await store.save(key(64), saved), { ok: false, category: 'CAPACITY' });
    assert.deepEqual(await readFile(join(directory, FILE)), before);
    for (let index = 0; index < 64; index++) assert.deepEqual(await store.read(key(index)), { ok: true, value: saved });
  });
});

// A former record the model cannot migrate stays as it was (core-data-model.md Q9).
test('corrupt or invalid former records fail closed and a save never replaces them', async () => {
  const valid = { offsetMs: 5000, enabled: true };
  const records = [
    'not json', JSON.stringify({ schema: 2, records: [] }), JSON.stringify({ schema: 1, records: {} }),
    JSON.stringify({ schema: 1, records: [], extra: 1 }),
    JSON.stringify({ schema: 1, records: Array.from({ length: 65 }, (_, index) => ({ key: key(index), ...valid })) }),
    JSON.stringify({ schema: 1, records: [{ key: 'invalid', ...valid }] }),
    JSON.stringify({ schema: 1, records: [{ key: key(1), ...valid }, { key: key(1), ...valid }] }),
    JSON.stringify({ schema: 1, records: [{ key: key(1), offsetMs: MAX_PAIR_OFFSET_MS + 1, enabled: true }] }),
    JSON.stringify({ schema: 1, records: [{ key: key(1), offsetMs: 0.5, enabled: true }] }),
    JSON.stringify({ schema: 1, records: [{ key: key(1), offsetMs: 0, enabled: 1 }] }),
    JSON.stringify({ schema: 1, records: [{ key: key(1), ...valid, extra: true }] }),
    JSON.stringify({ schema: 1, records: [{ key: key(1), ...valid, correspondence: { ...correspondence(), aMs: -1 } }] }),
    JSON.stringify({ schema: 1, records: [{ key: key(1), ...valid, correspondence: { ...correspondence(), residualMs: MAX_PAIR_OFFSET_MS + 1 } }] }),
    JSON.stringify({ schema: 1, records: [{ key: key(1), ...valid, correspondence: { ...correspondence(), aTimeline: { kind: 'replay', durationMs: 0 } } }] }),
    JSON.stringify({ schema: 1, records: [{ key: key(1), ...valid, correspondence: { ...correspondence(), aTimeline: { kind: 'other' } } }] }),
    JSON.stringify({ schema: 1, records: [{ key: key(1), ...valid, correspondence: { ...correspondence(),
      aTimeline: { kind: 'hls', samples: [{ sequence: 2, startTimeMs: 0, durationMs: 1, discontinuity: 0 }, { sequence: 2, startTimeMs: 0, durationMs: 1, discontinuity: 0 }] } } }] }),
    JSON.stringify({ schema: 1, records: [{ key: key(1), ...valid, correspondence: { ...correspondence(),
      aTimeline: { kind: 'hls', samples: Array.from({ length: 9 }, (_, sequence) => ({ sequence, startTimeMs: 0, durationMs: 1, discontinuity: 0 })) } } }] }),
    'x'.repeat(65537),
  ];
  for (const plaintext of records) await withDirectory(async directory => {
    const crypto = encryption(), store = new PairOffsetStore(directory, crypto);
    const bytes = await crypto.encrypt(plaintext);
    await writeFile(join(directory, FORMER), bytes);
    assert.deepEqual(await store.read(key(1)), { ok: false, category: 'INVALID_RECORD' }, plaintext.slice(0, 80));
    assert.deepEqual(await store.save(key(2), { offsetMs: 0, enabled: true }), { ok: false, category: 'INVALID_RECORD' });
    assert.deepEqual(await readFile(join(directory, FORMER)), bytes);
    assert.deepEqual(await readdir(directory), [FORMER]);
  });
});

// former-pair-offsets.json is the plaintext the store of 5d32f8d wrote for
// three pairs. It migrates once into the model's document, with no way back (Q5).
const FORMER_PAIRS = JSON.parse(readFileSync(new URL('./former-pair-offsets.json', import.meta.url), 'utf8'));
test('a former record migrates once into the model document, keeping every pair', async () => {
  await withDirectory(async directory => {
    const crypto = encryption();
    await writeFile(join(directory, FORMER), await crypto.encrypt(JSON.stringify(FORMER_PAIRS)));
    const store = new PairOffsetStore(directory, crypto);
    for (const { key: pair, ...preference } of FORMER_PAIRS.records) assert.deepEqual(await store.read(pair), { ok: true, value: preference });
    assert.deepEqual(await readdir(directory), [FILE]);
    const document = JSON.parse(await crypto.decrypt(await readFile(join(directory, FILE))));
    assert.equal(document.format, 'tachiai-pair-offsets');
    assert.deepEqual(document.records.map(record => record.key), FORMER_PAIRS.records.map(record => record.key));
    const reopened = new PairOffsetStore(directory, crypto);
    assert.deepEqual(await reopened.read(FORMER_PAIRS.records[1].key), { ok: true, value: { offsetMs: 26400, enabled: true } });
  });
});

test('storage failures never invent a save or replace the saved record', async () => {
  await withDirectory(async directory => {
    const crypto = encryption(), store = new PairOffsetStore(directory, crypto);
    await store.save(key(1), { offsetMs: 5000, enabled: true });
    const before = await readFile(join(directory, FILE));
    for (const failure of ['available', 'failDecrypt', 'failEncrypt']) {
      if (failure === 'available') crypto.state.available = false; else crypto.state[failure] = true;
      assert.deepEqual(await store.save(key(2), { offsetMs: 10_000, enabled: true }), { ok: false, category: 'STORAGE' }, failure);
      if (failure !== 'failEncrypt') assert.deepEqual(await store.read(key(1)), { ok: false, category: 'STORAGE' }, failure);
      assert.deepEqual(await readFile(join(directory, FILE)), before);
      assert.deepEqual(await readdir(directory), [FILE]);
      crypto.state.available = true; crypto.state.failDecrypt = crypto.state.failEncrypt = false;
    }
    assert.deepEqual(await store.read(key(1)), { ok: true, value: { offsetMs: 5000, enabled: true } });
    assert.deepEqual(await store.read(key(2)), { ok: true, value: null });
    // Ciphertext from another key cannot be read either; it stays in place.
    const other = new PairOffsetStore(directory, encryption());
    assert.deepEqual(await other.read(key(1)), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await other.save(key(2), { offsetMs: 1, enabled: true }), { ok: false, category: 'STORAGE' });
    assert.deepEqual(await readFile(join(directory, FILE)), before);
  });
});

// Drift 18: the web keyed an ABEMA broadcast slot as live. A read under the
// shared key moves a record saved only under the pair's former key, once.
test('a record saved under a pair\'s former key moves to its shared key once, re-oriented', async () => {
  await withDirectory(async directory => {
    const crypto = encryption(), store = new PairOffsetStore(directory, crypto), legacy = { key: key(1), reversed: true };
    const saved = { offsetMs: 1500, enabled: true, correspondence: correspondence() };
    await store.save(legacy.key, saved);
    const flipped = { offsetMs: -1500, enabled: true, correspondence: { aMs: saved.correspondence.bMs, bMs: saved.correspondence.aMs,
      aLive: true, bLive: true, aTimeline: saved.correspondence.bTimeline, bTimeline: saved.correspondence.aTimeline, residualMs: 250 } };
    assert.deepEqual(await store.read(key(2), legacy), { ok: true, value: flipped });
    assert.deepEqual(await store.read(legacy.key), { ok: true, value: null });
    const settled = await readFile(join(directory, FILE));
    assert.deepEqual(await new PairOffsetStore(directory, crypto).read(key(2)), { ok: true, value: flipped });
    assert.deepEqual(await store.read(key(2), legacy), { ok: true, value: flipped });
    assert.ok((await readFile(join(directory, FILE))).equals(settled));
    // A record already under the shared key wins; the former one is left as it is.
    await store.save(legacy.key, { offsetMs: 99, enabled: false });
    assert.deepEqual(await store.read(key(2), legacy), { ok: true, value: flipped });
    assert.deepEqual(await store.read(legacy.key), { ok: true, value: { offsetMs: 99, enabled: false } });
    // Without the former key, an absent pair reads empty and nothing is written.
    const before = await readFile(join(directory, FILE));
    assert.deepEqual(await store.read(key(3), { key: key(4), reversed: false }), { ok: true, value: null });
    assert.ok((await readFile(join(directory, FILE))).equals(before));
  });
});

test('the pair offsets bridge answers only the app window top frame with one valid key and preference', async () => {
  const frame = (url, top = true, ids = [1, 1]) => ({ url, origin: new URL(url).protocol === 'tachiai:' ? `tachiai://${new URL(url).host}` : new URL(url).origin,
    parent: top ? null : {}, processId: ids[0], routingId: ids[1] });
  const sender = { id: 7, mainFrame: { processId: 1, routingId: 1 } }, windows = new Set([sender]);
  const calls = [];
  const store = { read: async (...args) => (calls.push(['read', ...args]), { ok: true, value: null }),
    save: async (value, preference) => (calls.push(['save', value, preference]), { ok: true, value: null }) };
  const handlers = new Map();
  installPairOffsetIpc({ handle: (channel, handler) => handlers.set(channel, handler) }, windows, store);
  assert.deepEqual([...handlers.keys()].sort(), Object.values(PAIR_OFFSET_CHANNELS).sort());
  const app = { sender, senderFrame: frame(APP_ENTRY) };
  assert.deepEqual(await handlers.get(PAIR_OFFSET_CHANNELS.read)(app, key(1)), { ok: true, value: null });
  assert.deepEqual(await handlers.get(PAIR_OFFSET_CHANNELS.save)(app, key(1), { offsetMs: 1000, enabled: false }), { ok: true, value: null });
  // A read may add the pair's former key (drift 18).
  assert.deepEqual(await handlers.get(PAIR_OFFSET_CHANNELS.read)(app, key(1), { key: key(2), reversed: true }), { ok: true, value: null });
  assert.deepEqual(calls, [['read', key(1)], ['save', key(1), { offsetMs: 1000, enabled: false }], ['read', key(1), { key: key(2), reversed: true }]]);
  calls.length = 0;
  const others = [
    { sender, senderFrame: frame('tachiai://abema/harness/abema-app-player.html', false, [2, 5]) },
    { sender, senderFrame: frame(APP_ENTRY, false, [1, 2]) },
    { sender, senderFrame: frame('tachiai://app/harness/index.html') },
    { sender, senderFrame: null },
    { sender: { id: 8, mainFrame: { processId: 1, routingId: 1 } }, senderFrame: frame(APP_ENTRY) },
  ];
  for (const event of others) {
    assert.throws(() => handlers.get(PAIR_OFFSET_CHANNELS.read)(event, key(1)), /Refused/);
    assert.throws(() => handlers.get(PAIR_OFFSET_CHANNELS.save)(event, key(1), { offsetMs: 0, enabled: true }), /Refused/);
  }
  for (const args of [[], ['../pair-offsets.bin'], [key(0xab).toUpperCase()], [key(1), 'extra'], [key(1), { key: 'invalid', reversed: true }],
    [key(1), { key: key(2) }], [key(1), { key: key(2), reversed: 'yes' }], [key(1), { key: key(2), reversed: true, title: 'x' }],
    [key(1), { key: key(2), reversed: true }, 'extra']])
    assert.throws(() => handlers.get(PAIR_OFFSET_CHANNELS.read)(app, ...args), /Refused/, JSON.stringify(args));
  for (const args of [[key(1)], [key(1), { offsetMs: MAX_PAIR_OFFSET_MS + 1, enabled: true }], [key(1), { offsetMs: 0, enabled: true, title: 'x' }],
    [key(1), { offsetMs: 0, enabled: 'yes' }], ['invalid', { offsetMs: 0, enabled: true }], [key(1), { offsetMs: 0, enabled: true }, 'extra']])
    assert.throws(() => handlers.get(PAIR_OFFSET_CHANNELS.save)(app, ...args), /Refused/, JSON.stringify(args));
  assert.deepEqual(calls, []);
});
