// The desktop app's Twitch grant store in the page (app-twitch-account-desktop.ts)
// against an owned stand-in for the main-process bridge: compare-and-set and
// Forget pass through, change signals, and the one-time move of former
// IndexedDB records, which the shared model (#991) migrates. Synthetic tokens
// only; no provider requests.
import { expect, test, type Page } from '@playwright/test';
import { APP_ORIGIN } from './app-origin';

const LEGACY = 'tachiai-twitch-accounts';

// Installs window.desktopTest: an in-memory main with the store's rules, and
// helpers to seed and list the former IndexedDB records.
async function fixture(page: Page) {
  await page.evaluate(async LEGACY => {
    const { clearedTwitchAppDocument, migratedTwitchAppDocument, checkedTwitchAppDocument } =
      await import('/harness/src/twitch-app-grant.ts');
    const { clientId: TWITCH_PROOF_CLIENT, catalogScope: TWITCH_PROOF_SCOPE } = (await (async () => { const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); return core; })()).twitchAccountPolicy();
    const model = await (await import('/harness/src/app-model-loader.ts')).loadAppModel();
    const records = new Map<string, any>(), listeners = new Set<(id: string) => void>(), calls: string[] = [];
    const flags = { migrateFails: false };
    const ok = (value: unknown) => structuredClone({ ok: true, value });
    // Main checks every document and migrates former records with the model.
    const bridge = {
      read: async (id: string) => { calls.push('read'); return ok(records.get(id) ?? null); },
      replace: async (id: string, expected: string | null, document: string) => {
        calls.push('replace');
        try { checkedTwitchAppDocument(model, document, id); } catch { return { ok: false, category: 'STORAGE' }; }
        if ((records.get(id)?.revision ?? null) !== expected) return ok(null);
        const committed = { revision: crypto.randomUUID(), document }; records.set(id, committed); return ok(committed);
      },
      clear: async (id: string) => {
        calls.push('clear'); const previous = records.get(id) ?? null;
        records.set(id, { revision: crypto.randomUUID(), document: clearedTwitchAppDocument(model, id) }); return ok({ previous, unknown: false });
      },
      migrate: async (id: string, record: any) => {
        calls.push('migrate');
        if (flags.migrateFails) return { ok: false, category: 'STORAGE' };
        if (records.has(id)) return ok('kept');
        records.set(id, { revision: crypto.randomUUID(), document: migratedTwitchAppDocument(model, record, id) }); return ok('saved');
      },
      subscribe: (listener: (id: string) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    };
    // A former record's grant, and the model's documents.
    const grant = (access: string) => ({ clientId: TWITCH_PROOF_CLIENT, userId: '12345', login: 'owned_account', scopes: [TWITCH_PROOF_SCOPE],
      accessToken: access, refreshToken: access + '_REFRESH', retiringAccessToken: null, savedAtMs: 1800000000000, validatedAtMs: 1800000000000,
      providerExpiresAtMs: null });
    const document = (id: string, access: string) => migratedTwitchAppDocument(model, { schema: 1, instanceId: id, revision: crypto.randomUUID(), grant: grant(access) }, id);
    // A stored document's access token and state, as the model reads them.
    const view = (id: string, stored: { document: string } | undefined | null) => {
      if (!stored) return null;
      const handle = model.twitchGrantFromStorageBytes(new TextEncoder().encode(stored.document), id);
      try { return { state: model.twitchGrantInfo(handle).state?.kind, access: model.revealTwitchAccessToken(handle) }; } finally { handle.free(); }
    };
    const seed = (entries: [string, unknown][]) => new Promise<void>((resolve, reject) => {
      const open = indexedDB.open(LEGACY, 1);
      open.onupgradeneeded = () => open.result.createObjectStore('accounts');
      open.onerror = () => reject(Error('Owned fixture'));
      open.onsuccess = () => {
        const tx = open.result.transaction('accounts', 'readwrite');
        for (const [key, value] of entries) tx.objectStore('accounts').put(value, key);
        tx.oncomplete = () => { open.result.close(); resolve(); }; tx.onerror = () => reject(Error('Owned fixture'));
      };
    });
    const legacyKeys = async () => {
      if (!(await indexedDB.databases()).some(entry => entry.name === LEGACY)) return null;
      return new Promise<IDBValidKey[]>((resolve, reject) => {
        const open = indexedDB.open(LEGACY);
        open.onsuccess = () => {
          const request = open.result.transaction('accounts').objectStore('accounts').getAllKeys();
          request.onsuccess = () => { open.result.close(); resolve(request.result); }; request.onerror = () => reject(Error('Owned fixture'));
        };
        open.onerror = () => reject(Error('Owned fixture'));
      });
    };
    (window as any).desktopTest = { bridge, records, listeners, calls, flags, grant, document, view, model, seed, legacyKeys,
      module: await import('/harness/src/app-twitch-account-desktop.ts') };
  }, LEGACY);
}

test.beforeEach(async ({ page }) => {
  await page.route('**/*', route => new URL(route.request().url()).origin === APP_ORIGIN ? route.continue() : route.abort());
  await page.goto('./');
  await fixture(page);
});

test('former IndexedDB records move to main once and the database is deleted; main\'s own record wins', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const t = (window as any).desktopTest, moved = crypto.randomUUID(), kept = crypto.randomUUID(), broken = crypto.randomUUID(), revision = crypto.randomUUID();
    const legacy = { schema: 1, instanceId: moved, revision, grant: { ...t.grant('PRIVATE_LEGACY'), retentionUntilMs: 1800600000000 } };
    const protectedRecord = { revision: crypto.randomUUID(), document: t.document(kept, 'PRIVATE_PROTECTED') };
    t.records.set(kept, protectedRecord);
    await t.seed([[moved, legacy], [kept, { ...legacy, instanceId: kept }], [broken, { ...legacy, instanceId: broken, grant: { malformed: true } }],
      ['not-an-instance', legacy]]);
    const store = new t.module.DesktopTwitchAccountStore(t.bridge);
    const read = await store.read(moved), keptRead = await store.read(kept), brokenRead = await store.read(broken);
    return { read: t.view(moved, read), keptRead, protectedRecord, brokenRead: brokenRead ?? null,
      legacy: await t.legacyKeys(), migrations: t.calls.filter((call: string) => call === 'migrate').length, broken };
  });
  expect(result.read).toEqual({ state: 'ready', access: 'PRIVATE_LEGACY' });
  expect(result.keptRead).toEqual(result.protectedRecord);
  // A record the model refuses is never sent to main; on desktop it is deleted
  // with the database and the account reads as not connected (#1858).
  expect(result).toMatchObject({ brokenRead: null, legacy: null, migrations: 2 });
  // A later store in the page does not migrate again.
  expect(await page.evaluate(async () => {
    const t = (window as any).desktopTest; t.calls.length = 0;
    await new t.module.DesktopTwitchAccountStore(t.bridge).read(crypto.randomUUID()); return t.calls;
  })).toEqual(['read']);
});

test('a failed move keeps the former record for the next attempt, and Forget removes it so it cannot return', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const t = (window as any).desktopTest, id = crypto.randomUUID(), other = crypto.randomUUID();
    const legacy = (instanceId: string) => ({ schema: 1, instanceId, revision: crypto.randomUUID(), grant: t.grant('PRIVATE_LEGACY') });
    const first = legacy(id), second = legacy(other);
    await t.seed([[id, first], [other, second]]);
    t.flags.migrateFails = true;
    const store = new t.module.DesktopTwitchAccountStore(t.bridge);
    // Main is the authority meanwhile; the former record stays where it was.
    const unmoved = await store.read(id), kept = await t.legacyKeys();
    // Forget still revokes the grant main never received, and deletes it here.
    const cleared = await store.clear(id), afterForget = await t.legacyKeys();
    t.flags.migrateFails = false;
    const later = await store.read(other), forgotten = await store.read(id);
    return { unmoved: unmoved ?? null, kept: kept.length, cleared: { previous: t.view(id, cleared.previous), unknown: cleared.unknown }, afterForget,
      later: t.view(other, later), forgotten: t.view(id, forgotten), legacy: await t.legacyKeys() };
  });
  expect(result.unmoved).toBeNull();
  expect(result.kept).toBe(2);
  expect(result.cleared).toEqual({ previous: { state: 'ready', access: 'PRIVATE_LEGACY' }, unknown: false });
  expect(result.afterForget).toHaveLength(1);
  expect(result.later).toEqual({ state: 'ready', access: 'PRIVATE_LEGACY' });
  expect(result.forgotten).toEqual({ state: 'cleared', access: null });
  expect(result.legacy).toBeNull();
});

test('a storage failure deletes nothing, not even a record the model refuses; a later attempt deletes it', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const t = (window as any).desktopTest, broken = crypto.randomUUID();
    await t.seed([[broken, { schema: 1, instanceId: broken, revision: crypto.randomUUID(), grant: { malformed: true } }]]);
    // The former database cannot be listed, so nothing is read or deleted.
    const databases = indexedDB.databases;
    indexedDB.databases = () => Promise.reject(Error('Owned fixture'));
    const store = new t.module.DesktopTwitchAccountStore(t.bridge);
    let failed: unknown;
    try { failed = await store.read(broken) ?? null; } finally { indexedDB.databases = databases; }
    const kept = await t.legacyKeys();
    const later = await store.read(broken) ?? null;
    return { failed, kept, later, broken, legacy: await t.legacyKeys(), migrations: t.calls.filter((call: string) => call === 'migrate').length };
  });
  expect(result).toEqual({ failed: null, kept: [result.broken], later: null, broken: result.broken, legacy: null, migrations: 0 });
});

test('main\'s INVALID_RECORD answer reaches the controller as an unreadable record', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const t = (window as any).desktopTest, { TwitchAppRecordUnreadable } = await import('/harness/src/twitch-app-grant.ts'), id = crypto.randomUUID();
    const store = new t.module.DesktopTwitchAccountStore({ ...t.bridge, read: async () => ({ ok: false, category: 'INVALID_RECORD' }) });
    const other = new t.module.DesktopTwitchAccountStore({ ...t.bridge, read: async () => ({ ok: false, category: 'STORAGE' }) });
    const kind = async (work: Promise<unknown>) => { try { await work; return 'read'; } catch (error) { return error instanceof TwitchAppRecordUnreadable ? 'unreadable' : 'storage'; } };
    return { invalid: await kind(store.read(id)), storage: await kind(other.read(id)) };
  });
  expect(result).toEqual({ invalid: 'unreadable', storage: 'storage' });
});

test('compare-and-set passes through, and changes reach this store at once, the page\'s other stores and main\'s signal', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const t = (window as any).desktopTest, { DesktopTwitchAccountStore } = t.module, id = crypto.randomUUID();
    const store = new DesktopTwitchAccountStore(t.bridge), peer = new DesktopTwitchAccountStore(t.bridge);
    const seen: string[] = [];
    const offOwn = store.subscribe(id, () => seen.push('own')), offPeer = peer.subscribe(id, () => seen.push('peer'));
    const created = await store.replace(id, null, t.document(id, 'PRIVATE_FIRST'));
    const immediate = [...seen];
    await new Promise(resolve => setTimeout(resolve, 10));
    const stale = await store.replace(id, null, t.document(id, 'PRIVATE_OTHER')) ?? null;
    const handle = t.model.twitchGrantFromStorageBytes(new TextEncoder().encode(created.document), id), begun = t.model.twitchGrantBeginRefresh(handle);
    const marker = new TextDecoder().decode(t.model.twitchGrantToStorageBytes(begun)); handle.free(); begun.free();
    const marked = await store.replace(id, created.revision, marker);
    let refused = false;
    try { await store.replace(id, marked.revision, 'not a document'); } catch { refused = true; }
    seen.length = 0;
    for (const listener of t.listeners) listener(id);
    for (const listener of t.listeners) listener('not-an-instance');
    const signalled = [...seen], subscriptions = t.listeners.size;
    offOwn(); offPeer();
    return { created: t.view(id, created).access, immediate, stale, marked: t.view(id, marked).state, refused, signalled, subscriptions, released: t.listeners.size };
  });
  expect(result).toEqual({ created: 'PRIVATE_FIRST', immediate: ['own'], stale: null, marked: 'refreshing', refused: true,
    signalled: ['own', 'peer'], subscriptions: 2, released: 0 });
});
