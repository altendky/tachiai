import { expect, test, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import { DesktopReplayPositions } from '../src/app-replay-positions-desktop';
import { provideAppModel } from '../src/app-model-loader';
import type { TachiaiModel } from '../src/app-model';
import { readFileSync } from 'node:fs';

// Remembered replay positions (#655 part 2): the browser app's own encrypted
// store, mirroring Android's ReplayPositionStoreTest, and the desktop bridge
// adapter's reply checks.
const key = (index: number) => index.toString(16).padStart(64, '0');
// The desktop bridge adapter checks records with the model.
const model: TachiaiModel = createRequire(import.meta.url)('../../../build/core/node/tachiai_model_web.js');
provideAppModel(model);
const MAX_REPLAY_POSITION_MS = model.modelLimits().maxReplayPositionMs;

async function open(page: Page) {
  const origin = new URL(test.info().project.use.baseURL as string).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  // Only the store runs in the page, not the app.
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts',
    route => route.fulfill({ contentType: 'application/javascript', body: 'export {};' }));
  await page.goto('app.html');
}

test('the browser store keeps the most recently saved first, encrypted under a nonextractable key', async ({ page }) => {
  await open(page);
  const result = await page.evaluate(async () => {
    const { BrowserReplayPositions } = await import('/harness/src/app-replay-position-store.ts');
    const key = (index: number) => index.toString(16).padStart(64, '0');
    const store = new BrowserReplayPositions(), entries = async (items: string[]) => [...(await store.read(items)).entries()];
    const empty = await entries([key(1)]);
    await store.record([{ item: key(1), positionMs: 8_045_000 }]);
    await store.record([{ item: key(2), positionMs: 0 }, { item: key(3), positionMs: 604_800_000 }]);
    const reopened = [...(await new BrowserReplayPositions().read([key(1), key(2), key(3), key(9)])).entries()];
    // Saving an item again moves it to the front with its new position.
    await store.record([{ item: key(1), positionMs: 8_055_000 }]);
    const moved = await entries([key(3), key(2), key(1), key(1)]);
    await store.forget([key(2), key(9)]);
    const forgotten = await entries([key(1), key(2), key(3)]);
    const stored = await new Promise<{ fields: string[]; extractable: boolean; text: string }>((resolve, reject) => {
      const open = indexedDB.open('tachiai-replay-positions');
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const tx = open.result.transaction(['records', 'keys']);
        const record = tx.objectStore('records').get('model-positions'), saved = tx.objectStore('keys').get('origin-key');
        tx.oncomplete = () => {
          open.result.close();
          resolve({ fields: Object.keys(record.result).sort(), extractable: saved.result.key.extractable,
            text: new TextDecoder().decode(record.result.ciphertext) });
        };
      };
    });
    const refused = await Promise.all([store.record([{ item: 'invalid', positionMs: 0 }]), store.record([{ item: key(1), positionMs: -1 }]),
      store.record([{ item: key(1), positionMs: 604_800_001 }]), store.record([{ item: key(1), positionMs: 0.5 }]),
      store.record([{ item: key(1), positionMs: 0 }, { item: key(1), positionMs: 1 }]), store.forget([key(1), key(1)]), store.read(['invalid'])]
      .map(promise => (promise as Promise<unknown>).then(() => 'saved', () => 'refused')));
    return { empty, reopened, moved, forgotten, stored, refused,
      after: await entries([key(1), key(3)]) };
  });
  expect(result.empty).toEqual([]);
  expect(result.reopened).toEqual([[key(2), 0], [key(3), MAX_REPLAY_POSITION_MS], [key(1), 8_045_000]]);
  expect(result.moved).toEqual([[key(1), 8_055_000], [key(2), 0], [key(3), MAX_REPLAY_POSITION_MS]]);
  expect(result.forgotten).toEqual([[key(1), 8_055_000], [key(3), MAX_REPLAY_POSITION_MS]]);
  expect(result.stored.fields).toEqual(['ciphertext', 'iv', 'revision', 'schema']);
  expect(result.stored.extractable).toBe(false);
  expect(result.stored.text).not.toContain('positionMs');
  expect(result.refused).toEqual(Array(7).fill('refused'));
  expect(result.after).toEqual(result.forgotten);
});

test('the browser store keeps the 200 most recently saved items', async ({ page }) => {
  await open(page);
  const result = await page.evaluate(async () => {
    const { BrowserReplayPositions } = await import('/harness/src/app-replay-position-store.ts');
    const key = (index: number) => index.toString(16).padStart(64, '0');
    const store = new BrowserReplayPositions();
    for (let index = 0; index < 205; index++) await store.record([{ item: key(index), positionMs: index * 1000 }]);
    const kept = (await store.read(Array.from({ length: 200 }, (_, index) => key(index)))).size +
      (await store.read(Array.from({ length: 5 }, (_, index) => key(200 + index)))).size;
    const dropped = [...(await store.read([key(0), key(4), key(5)])).keys()];
    // Touching an old item makes it the most recent, so another is dropped instead.
    await store.record([{ item: key(5), positionMs: 1 }, { item: key(1000), positionMs: 2 }]);
    return { kept, dropped, touched: [...(await store.read([key(5), key(6), key(7), key(1000)])).entries()] };
  });
  expect(result).toEqual({ kept: 200, dropped: [key(5)], touched: [[key(5), 1], [key(1000), 2], [key(7), 7000]] });
});

test('unreadable data reads empty and the next save replaces it', async ({ page }) => {
  await open(page);
  const result = await page.evaluate(async () => {
    const { BrowserReplayPositions } = await import('/harness/src/app-replay-position-store.ts');
    const key = (index: number) => index.toString(16).padStart(64, '0');
    const database = () => new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open('tachiai-replay-positions', 1);
      open.onupgradeneeded = () => { open.result.createObjectStore('records'); open.result.createObjectStore('keys'); };
      open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
    });
    const raw = async (records?: unknown, keys?: unknown) => {
      const db = await database();
      try {
        return await new Promise<{ record: any; key: any }>((resolve, reject) => {
          const tx = db.transaction(['records', 'keys'], 'readwrite');
          if (records !== undefined) tx.objectStore('records').put(records, 'model-positions');
          if (keys !== undefined) tx.objectStore('keys').put(keys, 'origin-key');
          const record = tx.objectStore('records').get('model-positions'), saved = tx.objectStore('keys').get('origin-key');
          tx.oncomplete = () => resolve({ record: record.result, key: saved.result }); tx.onerror = () => reject(tx.error);
        });
      } finally { db.close(); }
    };
    const outcomes: unknown[] = [];
    const check = async (label: string, damage: () => Promise<unknown>) => {
      const store = new BrowserReplayPositions();
      await store.record([{ item: key(1), positionMs: 1000 }]);
      await damage();
      const read = [...(await store.read([key(1), key(2)])).entries()];
      // Forgetting what reads as absent writes nothing.
      const before = await raw();
      await store.forget([key(1)]);
      const untouched = (await raw()).record?.revision === before.record?.revision;
      await store.record([{ item: key(2), positionMs: 9000 }]);
      const replaced = [...(await new BrowserReplayPositions().read([key(1), key(2)])).entries()];
      outcomes.push({ label, read, untouched, replaced });
    };
    // Altered ciphertext.
    await check('ciphertext', async () => {
      const { record } = await raw(), corrupt = new Uint8Array(record.ciphertext.slice(0)); corrupt[0] ^= 1;
      await raw({ ...record, ciphertext: corrupt.buffer });
    });
    // A record that is not an envelope.
    await check('record', () => raw({ schema: 2 }));
    // A key that is not a usable key: key and record are replaced together.
    await check('key', () => raw(undefined, { schema: 1, id: 'not-a-key', key: null }));
    // A record without its key.
    await check('missing key', async () => {
      const db = await database();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('keys', 'readwrite'); tx.objectStore('keys').delete('origin-key');
        tx.oncomplete = () => resolve(); tx.onerror = () => reject(tx.error);
      });
      db.close();
    });
    const { key: finalKey } = await raw();
    return { outcomes, usableKey: finalKey.key instanceof CryptoKey && !finalKey.key.extractable };
  });
  expect(result.outcomes).toEqual(['ciphertext', 'record', 'key', 'missing key'].map(label =>
    ({ label, read: [], untouched: true, replaced: [[key(2), 9000]] })));
  expect(result.usableKey).toBe(true);
});

test('the desktop bridge adapter accepts only the asked items and reports every failure', async () => {
  const calls: unknown[][] = [];
  let reply: unknown = { ok: true, value: [{ item: key(2), positionMs: 1000 }] };
  const store = new DesktopReplayPositions({ read: async (...args) => (calls.push(['read', ...args]), reply),
    record: async (...args) => (calls.push(['record', ...args]), reply), forget: async (...args) => (calls.push(['forget', ...args]), reply) });
  expect([...(await store.read([key(1), key(2), key(2)])).entries()]).toEqual([[key(2), 1000]]);
  reply = { ok: true, value: [] }; expect((await store.read([key(1)])).size).toBe(0);
  expect(calls).toEqual([['read', [key(1), key(2), key(2)]], ['read', [key(1)]]]);
  for (const bad of [{ ok: false, category: 'STORAGE' }, { ok: true, value: [{ item: key(3), positionMs: 0 }] },
    { ok: true, value: [{ item: key(1), positionMs: MAX_REPLAY_POSITION_MS + 1 }] }, { ok: true, value: [{ item: key(1), positionMs: -1 }] },
    { ok: true, value: [{ item: key(1), positionMs: 0, title: 'x' }] }, { ok: true, value: [{ item: key(1), positionMs: 0 }, { item: key(1), positionMs: 0 }] },
    { ok: true, value: { [key(1)]: 0 } }, { ok: true, value: null }, { ok: true }, undefined]) {
    reply = bad; await expect(store.read([key(1)])).rejects.toThrow();
  }
  for (const bad of [{ ok: false, category: 'STORAGE' }, { ok: true }, { ok: true, value: [] }, undefined]) {
    reply = bad;
    await expect(store.record([{ item: key(1), positionMs: 0 }])).rejects.toThrow();
    await expect(store.forget([key(1)])).rejects.toThrow();
  }
  // The main process's success reply (replay-position-store.ts).
  reply = { ok: true, value: null };
  await expect(store.record([{ item: key(1), positionMs: 5000 }])).resolves.toBeUndefined();
  await expect(store.forget([key(1)])).resolves.toBeUndefined();
  calls.length = 0;
  // Invalid calls and empty ones never reach the bridge.
  await expect(store.read(['invalid'])).rejects.toThrow();
  await expect(store.record([{ item: key(1), positionMs: 0.5 }])).rejects.toThrow();
  await expect(store.record([{ item: key(1), positionMs: 0 }, { item: key(1), positionMs: 1 }])).rejects.toThrow();
  await expect(store.forget([key(1), key(1)])).rejects.toThrow();
  expect((await store.read([])).size).toBe(0);
  await store.record([]); await store.forget([]);
  expect(calls).toEqual([]);
});

// The former schema-1 record migrates once into the shared model's document
// (#991, core-data-model.md "Migration"), with no way back (Q5).
// app-former-replay-positions.json is the plaintext the stores of 5d32f8d wrote
// (their shared serializer) for three items; it is encrypted here as the
// former browser store did.
const FORMER_POSITIONS: { schema: 1; records: Array<{ item: string; positionMs: number }> } =
  JSON.parse(readFileSync(new URL('./app-former-replay-positions.json', import.meta.url), 'utf8'));
const seedFormer = (page: Page, plaintext: string) => page.evaluate(async plaintext => {
  const key = { schema: 1, id: crypto.randomUUID(), key: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) };
  const revision = crypto.randomUUID(), iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 128,
    additionalData: new TextEncoder().encode('tachiai-replay-positions-v1:' + location.origin + ':' + revision) }, key.key, new TextEncoder().encode(plaintext));
  await new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('tachiai-replay-positions', 1);
    open.onupgradeneeded = () => { open.result.createObjectStore('records'); open.result.createObjectStore('keys'); };
    open.onsuccess = () => {
      const db = open.result, tx = db.transaction(['records', 'keys'], 'readwrite');
      tx.objectStore('keys').put(key, 'origin-key'); tx.objectStore('records').put({ schema: 1, revision, iv: iv.buffer, ciphertext }, 'positions');
      tx.oncomplete = () => { db.close(); resolve(); }; tx.onerror = () => reject(Error('Owned write failed'));
    };
  });
}, plaintext);
const recordKeys = (page: Page) => page.evaluate(() => new Promise<string[]>(resolve => {
  const open = indexedDB.open('tachiai-replay-positions', 1); open.onsuccess = () => {
    const request = open.result.transaction('records').objectStore('records').getAllKeys();
    request.onsuccess = () => { open.result.close(); resolve((request.result as string[]).sort()); };
  };
}));

test('a former record migrates once into the model\'s document, most recently saved first', async ({ page }) => {
  await open(page);
  await seedFormer(page, JSON.stringify(FORMER_POSITIONS));
  const items = FORMER_POSITIONS.records.map(record => record.item);
  const result = await page.evaluate(async items => {
    const { BrowserReplayPositions } = await import('/harness/src/app-replay-position-store.ts');
    const first = [...(await new BrowserReplayPositions().read([...items].reverse())).entries()];
    return { first, again: [...(await new BrowserReplayPositions().read(items)).entries()] };
  }, items);
  const expected = FORMER_POSITIONS.records.map(record => [record.item, record.positionMs]);
  expect(result).toEqual({ first: expected, again: expected });
  expect(await recordKeys(page)).toEqual(['model-positions']);
});

test('a former record the model refuses reads as empty and the next save replaces it', async ({ page }) => {
  await open(page);
  await seedFormer(page, JSON.stringify({ ...FORMER_POSITIONS, records: [FORMER_POSITIONS.records[0], FORMER_POSITIONS.records[0]] }));
  const item = FORMER_POSITIONS.records[0].item;
  const read = await page.evaluate(async item => {
    const { BrowserReplayPositions } = await import('/harness/src/app-replay-position-store.ts');
    return [...(await new BrowserReplayPositions().read([item])).entries()];
  }, item);
  expect(read).toEqual([]);
  expect(await recordKeys(page)).toEqual(['positions']);
  expect(await page.evaluate(async item => {
    const { BrowserReplayPositions } = await import('/harness/src/app-replay-position-store.ts');
    const store = new BrowserReplayPositions(); await store.record([{ item, positionMs: 1000 }]);
    return [...(await store.read([item])).entries()];
  }, item)).toEqual([[item, 1000]]);
  expect(await recordKeys(page)).toEqual(['model-positions']);
});
