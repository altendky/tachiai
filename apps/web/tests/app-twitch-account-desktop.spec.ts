// The desktop app's Twitch grant store in the page (app-twitch-account-desktop.ts)
// against an owned stand-in for the main-process bridge: compare-and-set and
// Forget pass through, change signals, and the one-time move of former
// IndexedDB records. Synthetic tokens only; no provider requests.
import { expect, test, type Page } from '@playwright/test';
import { APP_ORIGIN } from './app-origin';

const LEGACY = 'tachiai-twitch-accounts';

// Installs window.desktopTest: an in-memory main with the store's rules, and
// helpers to seed and list the former IndexedDB records.
async function fixture(page: Page) {
  await page.evaluate(async LEGACY => {
    const { TWITCH_PROOF_CLIENT, TWITCH_PROOF_SCOPE } = await import('/harness/src/twitch-app-grant.ts');
    const records = new Map<string, any>(), listeners = new Set<(id: string) => void>(), calls: string[] = [];
    const flags = { migrateFails: false };
    const ok = (value: unknown) => structuredClone({ ok: true, value });
    const bridge = {
      read: async (id: string) => { calls.push('read'); return ok(records.get(id) ?? null); },
      replace: async (id: string, expected: string | null, grant: unknown) => {
        calls.push('replace');
        if ((records.get(id)?.revision ?? null) !== expected) return ok(null);
        const committed = { schema: 1, instanceId: id, revision: crypto.randomUUID(), grant }; records.set(id, committed); return ok(committed);
      },
      clear: async (id: string) => {
        calls.push('clear'); const previous = records.get(id) ?? null;
        records.set(id, { schema: 1, instanceId: id, revision: crypto.randomUUID(), grant: null }); return ok({ previous, unknown: false });
      },
      migrate: async (id: string, record: any) => {
        calls.push('migrate');
        if (flags.migrateFails) return { ok: false, category: 'STORAGE' };
        if (records.has(id)) return ok('kept');
        records.set(id, structuredClone(record)); return ok('saved');
      },
      subscribe: (listener: (id: string) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    };
    const grant = (access: string) => ({ clientId: TWITCH_PROOF_CLIENT, userId: '12345', login: 'owned_account', scopes: [TWITCH_PROOF_SCOPE],
      accessToken: access, refreshToken: access + '_REFRESH', retiringAccessToken: null, savedAtMs: 1800000000000, validatedAtMs: 1800000000000,
      providerExpiresAtMs: null });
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
    (window as any).desktopTest = { bridge, records, listeners, calls, flags, grant, seed, legacyKeys,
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
    const protectedRecord = { schema: 1, instanceId: kept, revision: crypto.randomUUID(), grant: t.grant('PRIVATE_PROTECTED') };
    t.records.set(kept, protectedRecord);
    await t.seed([[moved, legacy], [kept, { ...legacy, instanceId: kept }], [broken, { ...legacy, instanceId: broken, grant: { malformed: true } }],
      ['not-an-instance', legacy]]);
    const store = new t.module.DesktopTwitchAccountStore(t.bridge);
    const read = await store.read(moved), keptRead = await store.read(kept), brokenRead = await store.read(broken);
    return { read, expected: { ...legacy, grant: t.grant('PRIVATE_LEGACY') }, keptRead, protectedRecord, brokenRead: brokenRead ?? null,
      legacy: await t.legacyKeys(), migrations: t.calls.filter((call: string) => call === 'migrate').length };
  });
  expect(result.read).toEqual(result.expected);
  expect(result.keptRead).toEqual(result.protectedRecord);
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
    return { unmoved: unmoved ?? null, kept: kept.length, cleared, first, afterForget, later, second, forgotten: forgotten.grant, legacy: await t.legacyKeys() };
  });
  expect(result.unmoved).toBeNull();
  expect(result.kept).toBe(2);
  expect(result.cleared).toEqual({ previous: result.first, unknown: false });
  expect(result.afterForget).toHaveLength(1);
  expect(result.later).toEqual(result.second);
  expect(result.forgotten).toBeNull();
  expect(result.legacy).toBeNull();
});

test('compare-and-set passes through, and changes reach this store at once, the page\'s other stores and main\'s signal', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const t = (window as any).desktopTest, { DesktopTwitchAccountStore } = t.module, id = crypto.randomUUID();
    const store = new DesktopTwitchAccountStore(t.bridge), peer = new DesktopTwitchAccountStore(t.bridge);
    const seen: string[] = [];
    const offOwn = store.subscribe(id, () => seen.push('own')), offPeer = peer.subscribe(id, () => seen.push('peer'));
    const created = await store.replace(id, null, t.grant('PRIVATE_FIRST'));
    const immediate = [...seen];
    await new Promise(resolve => setTimeout(resolve, 10));
    const stale = await store.replace(id, null, t.grant('PRIVATE_OTHER')) ?? null;
    const marked = await store.replace(id, created.revision, { ...t.grant('PRIVATE_FIRST'), refreshing: true });
    let refused = false;
    try { await store.replace(id, marked.revision, { ...t.grant('PRIVATE_OTHER'), clientId: 'other' }); } catch { refused = true; }
    seen.length = 0;
    for (const listener of t.listeners) listener(id);
    for (const listener of t.listeners) listener('not-an-instance');
    const signalled = [...seen], subscriptions = t.listeners.size;
    offOwn(); offPeer();
    return { created: created.grant.accessToken, immediate, stale, marked: marked.grant.refreshing, refused, signalled, subscriptions, released: t.listeners.size };
  });
  expect(result).toEqual({ created: 'PRIVATE_FIRST', immediate: ['own'], stale: null, marked: true, refused: true,
    signalled: ['own', 'peer'], subscriptions: 2, released: 0 });
});
