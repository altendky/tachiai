// Synthetic OAuth/Helix/GraphQL only. No real accounts or provider requests.
import { expect, test, type Page } from '@playwright/test';
import { APP_ORIGIN } from './app-origin';

async function fixture(page: Page, flags: Record<string, unknown> = {}) {
  await page.evaluate(async flags => {
    const { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts');
    const { TwitchAppAccountStore } = await import('/harness/src/twitch-app-account-store.ts');
    const { clientId: TWITCH_PROOF_CLIENT, catalogScope: TWITCH_PROOF_SCOPE } = (await (async () => { const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); return core; })()).twitchAccountPolicy();
    const { loadAppModel } = await import('/harness/src/app-model-loader.ts'), { clearedTwitchAppDocument } = await import('/harness/src/twitch-app-grant.ts');
    const model = await loadAppModel();
    const clock = { wall: 1800000000000, mono: 1000 }, counts = { device: 0, token: 0, validate: 0, revoke: 0, api: 0, refresh: 0 };
    const gates: Record<string, () => void> = {}, revoked: string[] = [], authorization: boolean[] = [], refreshForms: string[][] = [], apiTokens: string[] = [];
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    const transport: typeof fetch = async (raw, init = {}) => {
      const url = new URL(String(raw));
      if (init.credentials !== 'omit' || init.redirect !== 'error' || init.cache !== 'no-store') throw Error('Owned transport contract');
      if (url.pathname === '/oauth2/device') {
        counts.device++; if (flags.deviceStatus) return json({ status: flags.deviceStatus, message: 'refused' }, flags.deviceStatus as number);
        return json({ device_code: 'SYNTHETIC_DEVICE', user_code: 'OWNED1234', verification_uri: flags.uri ?? 'https://www.twitch.tv/activate',
          ...(flags.fullUri === undefined ? {} : { verification_uri_complete: flags.fullUri }), expires_in: flags.challengeExpiry ?? 300,
          ...(flags.interval === 'omit' ? {} : { interval: flags.interval ?? 1 }) });
      }
      if (url.pathname === '/oauth2/token' && new URLSearchParams(String(init.body)).get('grant_type') === 'refresh_token') {
        const form = new URLSearchParams(String(init.body)); counts.refresh++; refreshForms.push([...form.keys()]);
        if (form.get('client_id') !== TWITCH_PROOF_CLIENT || form.get('refresh_token') !== (flags.refreshFrom ?? 'SYNTHETIC_REFRESH')) return json({ status: 400, message: 'Invalid refresh token' }, 400);
        if (flags.holdRefresh) await new Promise<void>(resolve => { gates.refresh = resolve; });
        if (flags.refreshFailure) throw Error('PRIVATE_SYNTHETIC_TRANSPORT');
        if (flags.refreshStatus) return json({ status: flags.refreshStatus, message: 'Invalid refresh token' }, flags.refreshStatus as number);
        return json({ access_token: 'SYNTHETIC_RENEWED', refresh_token: 'SYNTHETIC_ROTATED', token_type: 'bearer', scope: [TWITCH_PROOF_SCOPE],
          ...(flags.omitRefreshExpiry ? {} : { expires_in: flags.refreshExpiry ?? 3600 }) });
      }
      if (url.pathname === '/oauth2/token') {
        counts.token++;
        if (flags.holdToken) await new Promise<void>(resolve => { gates.token = resolve; });
        // The first poll gets no answer; only its signal ends it.
        if (flags.stallFirstToken && counts.token === 1) await new Promise<void>((_, reject) => { init.signal?.addEventListener('abort', () => reject(Error('aborted'))); });
        if (flags.tokenFailure) throw Error('PRIVATE_SYNTHETIC_TRANSPORT');
        if (flags.pollCode) return json({ error: flags.pollCode }, 400);
        if (flags.pollBody) return json(flags.pollBody, 400);
        if (flags.pollStatus) return new Response('<html>PRIVATE_SYNTHETIC_ERROR</html>', { status: flags.pollStatus as number, headers: { 'Content-Type': 'text/html' } });
        return json({ access_token: flags.accessToken ?? 'SYNTHETIC_ACCESS', refresh_token: 'SYNTHETIC_REFRESH', token_type: flags.tokenType ?? 'bearer', scope: [TWITCH_PROOF_SCOPE],
          ...(flags.omitTokenExpiry ? {} : { expires_in: flags.tokenExpiry ?? 3600 }) });
      }
      if (url.pathname === '/oauth2/validate') {
        counts.validate++; authorization.push(new Headers(init.headers).get('authorization') === 'OAuth ' + (flags.accessToken ?? 'SYNTHETIC_ACCESS'));
        if (flags.holdValidate) await new Promise<void>(resolve => { gates.validate = resolve; });
        // Twitch never answers; only the request's own limit ends it.
        if (flags.stallValidate || flags.stallFirstValidate && counts.validate === 1)
          await new Promise<void>((_, reject) => { init.signal?.addEventListener('abort', () => reject(Error('aborted'))); });
        if (flags.validationFailure) throw Error('PRIVATE_SYNTHETIC_CORS');
        const presented = new Headers(init.headers).get('authorization')?.slice('OAuth '.length) ?? '';
        if ((flags.rejected as string[] | undefined)?.includes(presented)) return json({ status: 401, message: 'invalid access token' }, 401);
        const renewed = presented === 'SYNTHETIC_RENEWED';
        return json({ client_id: flags.client ?? TWITCH_PROOF_CLIENT, user_id: renewed && flags.renewedUser || (flags.user ?? '12345'), login: 'owned_account', scopes: flags.scopes ?? [TWITCH_PROOF_SCOPE],
          ...(flags.omitValidationExpiry ? {} : { expires_in: renewed && flags.renewedValidationExpiry !== undefined ? flags.renewedValidationExpiry : flags.validationExpiry ?? 3600 }) },
          flags.validationStatus as number ?? 200);
      }
      if (url.pathname === '/oauth2/revoke') {
        counts.revoke++; const body = new URLSearchParams(String(init.body)); revoked.push(body.get('token')!);
        return new Response(null, { status: flags.revokeFailure ? 403 : 200 });
      }
      if (url.origin === 'https://api.twitch.tv' || url.origin === 'https://gql.twitch.tv') {
        counts.api++; const headers = new Headers(init.headers), presented = headers.get('authorization')?.replace(/^(Bearer|OAuth) /, '') ?? ''; apiTokens.push(presented);
        if ((flags.apiRejected as string[] | undefined)?.includes(presented)) return json({ status: 401, message: 'Invalid OAuth token' }, 401);
        authorization.push(headers.get('authorization') === (url.origin === 'https://api.twitch.tv' ? 'Bearer ' : 'OAuth ') + 'SYNTHETIC_ACCESS');
        authorization.push(headers.get('client-id') === (url.origin === 'https://api.twitch.tv' ? TWITCH_PROOF_CLIENT : ''));
        if (flags.holdApi) await new Promise<void>(resolve => { gates.api = resolve; });
        if (flags.streamApi) return new Response(new ReadableStream({ start(controller) {
          gates.body = () => { controller.enqueue(new TextEncoder().encode(JSON.stringify({ data: [{ id: '12345' }] }))); controller.close(); };
        } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        return json({ data: [{ id: '12345', login: 'owned_account' }] }, flags.apiStatus as number ?? 200);
      }
      throw Error('Owned endpoint refused');
    };
    // The desktop app's store, over an in-memory stand-in for main's compare-and-set.
    const memoryMain = () => {
      const records = new Map<string, any>(), ok = (value: unknown) => structuredClone({ ok: true, value });
      return { read: async (key: string) => flags.unencrypted ? { ok: false, category: 'UNAVAILABLE' } : ok(records.get(key) ?? null),
        replace: async (key: string, expected: string | null, document: string) => {
          if ((records.get(key)?.revision ?? null) !== expected) return ok(null);
          const committed = { revision: crypto.randomUUID(), document }; records.set(key, committed); return ok(committed);
        },
        clear: async (key: string) => {
          if (flags.unencrypted) return ok({ previous: null, unknown: records.delete(key) });
          const previous = records.get(key) ?? null; records.set(key, { revision: crypto.randomUUID(), document: clearedTwitchAppDocument(model, key) });
          return ok({ previous, unknown: false });
        },
        migrate: async () => ok('kept'), subscribe: () => () => {} };
    };
    const id = crypto.randomUUID(), store = flags.desktopStore
      ? new (await import('/harness/src/app-twitch-account-desktop.ts')).DesktopTwitchAccountStore(memoryMain()) : new TwitchAppAccountStore();
    const options = { store, fetch: transport, now: () => clock.mono, wallNow: () => clock.wall };
    // The saved record as the shared model reads it, beside the stored
    // revision and document: `grant` is null once cleared, and holds a
    // pair's fields, `retiringAccessToken` and, on a refresh marker,
    // `refreshing`.
    const record = async () => {
      const stored = await store.read(id);
      if (!stored) return undefined;
      const handle = model.twitchGrantFromStorageBytes(new TextEncoder().encode(stored.document), id);
      try {
        const info = model.twitchGrantInfo(handle), state = info.state?.kind;
        return { ...stored, instanceId: info.instance, state, grant: state === 'cleared' ? null : { userId: info.userId, login: info.login, savedAtMs: info.savedAtMs,
          providerExpiresAtMs: info.providerExpiresAtMs, accessToken: model.revealTwitchAccessToken(handle), refreshToken: model.revealTwitchRefreshToken(handle),
          retiringAccessToken: model.revealTwitchRetiringAccessToken(handle), ...(state === 'refreshing' ? { refreshing: true } : {}) } };
      } finally { handle.free(); }
    };
    const account = new TwitchAppAccount(id, options);
    (window as any).accountTest = { account, id, store, record, model, options, clock, counts, flags, gates, revoked, authorization, refreshForms, apiTokens, invalidations: 0, peers: [] };
    account.onInvalidated(() => { (window as any).accountTest.invalidations++; });
  }, flags);
}
async function connect(page: Page) {
  expect(await page.evaluate(() => (window as any).accountTest.account.connect())).toBe('challenge');
  await page.evaluate(() => { const f = (window as any).accountTest; f.clock.mono += 1000; f.clock.wall += 1000; });
  expect(await page.evaluate(() => (window as any).accountTest.account.poll())).toBe('authorized');
}
test.beforeEach(async ({ page }) => {
  await page.route('**/*', route => new URL(route.request().url()).origin === APP_ORIGIN ? route.continue() : route.abort());
  await page.goto('./');
});
test.afterEach(async ({ page }) => {
  if (!page.isClosed()) await page.evaluate(async () => {
    const f = (window as any).accountTest;
    await f?.account.dispose(); for (const peer of f?.peers ?? []) await peer.dispose();
  });
});

test('persistent account uses provider identity, native retention and a prefilled canonical activation link', async ({ page }) => {
  await fixture(page); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, before = f.account.observe(), saved = await f.record();
    await f.account.dispose(); const afterDispose = await f.record();
    const { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts');
    f.account = new TwitchAppAccount(f.id, f.options); const restored = await f.account.restore();
    return { before, restored, after: f.account.observe(), kept: !!afterDispose.grant, count: f.counts,
      bound: saved.instanceId === f.id && saved.grant.userId === '12345', authorization: f.authorization.every(Boolean) };
  });
  expect(result.bound).toBe(true); expect(result.kept).toBe(true); expect(result.authorization).toBe(true);
  expect(result.before).toMatchObject({ connected: true, hasSavedGrant: true, displayName: 'owned_account', state: 'connected' });
  expect(result.restored).toBe('connected'); expect(result.count).toMatchObject({ device: 1, token: 1, validate: 2, revoke: 0 });
  expect(JSON.stringify(result)).not.toMatch(/SYNTHETIC_ACCESS|SYNTHETIC_REFRESH|SYNTHETIC_DEVICE/);
});

// The shared core's activation link (twitch_activation_link), as Android
// reads verification_uri; verification_uri_complete is not read.
test('activation instructions keep only the canonical destination and the exact public code', async ({ page }) => {
  for (const [flags, link] of [
    [{}, 'https://www.twitch.tv/activate?device-code=OWNED1234'],
    [{ uri: 'https://www.twitch.tv/activate?public=true&device-code=OWNED1234' }, 'https://www.twitch.tv/activate?public=true&device-code=OWNED1234'],
    [{ uri: 'https://www.twitch.tv/activate?public=true' }, 'https://www.twitch.tv/activate?public=true&device-code=OWNED1234'],
    [{ fullUri: 'https://www.twitch.tv/activate?public=true&device-code=WRONG123' }, 'https://www.twitch.tv/activate?device-code=OWNED1234'],
  ] as const) {
    await fixture(page, flags); expect(await page.evaluate(() => (window as any).accountTest.account.connect())).toBe('challenge');
    const observation = await page.evaluate(() => (window as any).accountTest.account.observe());
    expect(observation.challenge.verificationUri).toBe(link);
    expect(observation.challenge.userCode).toBe('OWNED1234'); expect(JSON.stringify(observation)).not.toContain('SYNTHETIC_DEVICE');
    await page.evaluate(() => (window as any).accountTest.account.dispose());
  }
  for (const uri of ['https://www.twitch.tv/activate?public=true&device-code=WRONG123', 'https://twitch.tv/activate']) {
    await fixture(page, { uri });
    expect(await page.evaluate(() => (window as any).accountTest.account.connect())).toBe('failed');
    expect(await page.evaluate(() => (window as any).accountTest.counts.token)).toBe(0);
    await page.evaluate(() => (window as any).accountTest.account.dispose());
  }
});

// User decision 2026-12-02: only Twitch limits a grant's lifetime. Without a
// provider-stated expiry the grant stays usable past the former seven-day cap.
test('unspecified token and validation expiry add no local lifetime cap', async ({ page }) => {
  for (const flags of [{ omitTokenExpiry: true, validationExpiry: 0 }, { tokenExpiry: 0, validationExpiry: 0 }]) {
    await fixture(page, flags); await connect(page);
    const result = await page.evaluate(async () => {
      const f = (window as any).accountTest, stored = await f.record();
      f.clock.wall += 8 * 24 * 60 * 60 * 1000; f.clock.mono += 8 * 24 * 60 * 60 * 1000;
      const result = { current: f.account.current(), provider: stored.grant.providerExpiresAtMs,
        keys: Object.keys(stored.grant).includes('retentionUntilMs'), check: await f.account.check(), revoked: f.counts.revoke };
      await f.account.dispose(); return result;
    });
    expect(result).toEqual({ current: true, provider: null, keys: false, check: 'connected', revoked: 0 });
  }
});

// The shared model's record (#991), as Android keeps it.
async function putFormer(page: Page, record: unknown) {
  await page.evaluate(async record => {
    const f = (window as any).accountTest;
    const db: IDBDatabase = await new Promise((resolve, reject) => {
      const open = indexedDB.open('tachiai-twitch-accounts', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('accounts'); open.onsuccess = () => resolve(open.result); open.onerror = reject;
    });
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('accounts', 'readwrite'); tx.objectStore('accounts').put(record ?? { schema: 1, instanceId: f.id, revision: crypto.randomUUID(), grant: null }, f.id);
        tx.oncomplete = resolve; tx.onerror = tx.onabort = reject;
      });
    } finally { db.close(); }
  }, record);
}
const formerKeys = (page: Page) => page.evaluate(async () => {
  const f = (window as any).accountTest;
  const db: IDBDatabase = await new Promise((resolve, reject) => { const open = indexedDB.open('tachiai-twitch-accounts', 1); open.onsuccess = () => resolve(open.result); open.onerror = reject; });
  try {
    return await new Promise<string[]>((resolve, reject) => {
      const request = db.transaction('accounts').objectStore('accounts').getAllKeys();
      request.onsuccess = () => resolve((request.result as string[]).filter(key => key.endsWith(f.id)).map(key => key === f.id ? 'former' : 'model')); request.onerror = reject;
    });
  } finally { db.close(); }
});

test('Check saves the record only when Twitch states an earlier expiry', async ({ page }) => {
  await fixture(page, { tokenExpiry: 3600, validationExpiry: 3600 }); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, first = await f.record();
    f.clock.wall += 1000; f.clock.mono += 1000; const same = await f.account.check(), unchanged = await f.record();
    f.flags.validationExpiry = 60; const tighter = await f.account.check(), tightened = await f.record();
    return { same, kept: unchanged.revision === first.revision, tighter, saved: tightened.revision !== first.revision,
      bound: tightened.grant.providerExpiresAtMs - f.clock.wall, user: tightened.grant.userId, current: f.account.current() };
  });
  expect(result).toEqual({ same: 'connected', kept: true, tighter: 'connected', saved: true, bound: 60000, user: '12345', current: true });
});

test('Twitch rejecting the saved pair leaves a reconnect record that keeps the old token for Forget to revoke', async ({ page }) => {
  await fixture(page); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest; f.flags.validationStatus = 400;
    const checked = await f.account.check(), observed = f.account.observe(), saved = await f.record(); f.flags.validationStatus = 200;
    const { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts');
    await f.account.dispose(); f.account = new TwitchAppAccount(f.id, f.options);
    const restored = await f.account.restore(), later = f.account.observe(), validations = f.counts.validate, forgotten = await f.account.forget();
    return { checked, observed, state: saved.state, retiring: saved.grant.retiringAccessToken === 'SYNTHETIC_ACCESS', access: saved.grant.accessToken,
      restored, later, validations, forgotten, revoked: f.revoked, cleared: (await f.record()).grant };
  });
  expect(result).toMatchObject({ checked: 'failed', observed: { connected: false, hasSavedGrant: true, reason: 'validation-failed' }, state: 'reconnect', retiring: true,
    access: null, restored: 'failed', later: { connected: false, hasSavedGrant: true, reason: 'expired' }, validations: 2, forgotten: 'revoked',
    revoked: ['SYNTHETIC_ACCESS'], cleared: null });
});

test('a clock rolled back before the saved pair needs reconnecting, as on Android', async ({ page }) => {
  await fixture(page); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest; f.clock.wall -= 60000;
    const checked = await f.account.check(), saved = await f.record();
    return { checked, observed: f.account.observe(), state: saved.state, retiring: saved.grant.retiringAccessToken === 'SYNTHETIC_ACCESS', validate: f.counts.validate };
  });
  expect(result).toMatchObject({ checked: 'failed', observed: { hasSavedGrant: true, reason: 'expired' }, state: 'reconnect', retiring: true, validate: 1 });
});

// As on Android, Connect replaces a record the model cannot read; reads keep it (#991 Q9).
test('Connect replaces a saved or former record the model cannot read', async ({ page }) => {
  await fixture(page);
  await putFormer(page, { schema: 2, future: true });
  await page.evaluate(async () => {
    const f = (window as any).accountTest;
    const db: IDBDatabase = await new Promise((resolve, reject) => { const open = indexedDB.open('tachiai-twitch-accounts', 1); open.onsuccess = () => resolve(open.result); open.onerror = reject; });
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('accounts', 'readwrite'); tx.objectStore('accounts').put({ revision: crypto.randomUUID(), document: '{"not":"a record"}' }, 'model-' + f.id);
        tx.oncomplete = resolve; tx.onerror = tx.onabort = reject;
      });
    } finally { db.close(); }
  });
  const restored = await page.evaluate(async () => { const f = (window as any).accountTest; return { restored: await f.account.restore(), observed: f.account.observe() }; });
  expect(restored).toMatchObject({ restored: 'failed', observed: { hasSavedGrant: false, localRecordUncertain: true, reason: 'storage-failed' } });
  expect(await formerKeys(page)).toEqual(['former', 'model']);
  await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, saved = await f.record();
    return { state: saved.state, access: saved.grant.accessToken === 'SYNTHETIC_ACCESS', observed: f.account.observe(), revoke: f.counts.revoke };
  });
  expect(result).toMatchObject({ state: 'ready', access: true, observed: { connected: true, hasSavedGrant: true }, revoke: 0 });
  expect(result.observed).not.toHaveProperty('localRecordUncertain');
  expect(await formerKeys(page)).toEqual(['model']);
});

test('a completed refresh drops the old access token without revoking it', async ({ page }) => {
  await fixture(page, { tokenExpiry: 10 }); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest; f.clock.wall += 11000; f.clock.mono += 11000;
    const checked = await f.account.check(), saved = await f.record();
    return { checked, access: saved.grant.accessToken === 'SYNTHETIC_RENEWED', retiring: saved.grant.retiringAccessToken, revoke: f.counts.revoke, refresh: f.counts.refresh };
  });
  expect(result).toEqual({ checked: 'connected', access: true, retiring: null, revoke: 0, refresh: 1 });
});

test('a former record is migrated once, a former Forget beside the model record clears it, and a refused one is kept', async ({ page }) => {
  await fixture(page); await connect(page);
  // A tab still running the former code forgets the account.
  await putFormer(page, undefined);
  expect(await formerKeys(page)).toEqual(['former', 'model']);
  const forgotten = await page.evaluate(async () => {
    const f = (window as any).accountTest, { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts');
    await f.account.dispose(); f.account = new TwitchAppAccount(f.id, f.options);
    return { restored: await f.account.restore(), observed: f.account.observe(), saved: (await f.record()).grant };
  });
  expect(forgotten).toMatchObject({ restored: 'disconnected', observed: { connected: false, hasSavedGrant: false }, saved: null });
  expect(await formerKeys(page)).toEqual(['model']);
  // A former record the model refuses stays where it is.
  await page.evaluate(async () => { const f = (window as any).accountTest; await f.account.dispose(); f.id = crypto.randomUUID(); });
  await fixture(page);
  await putFormer(page, { schema: 2, future: true });
  const refused = await page.evaluate(async () => { const f = (window as any).accountTest; return { restored: await f.account.restore(), observed: f.account.observe() }; });
  expect(refused).toMatchObject({ restored: 'failed', observed: { hasSavedGrant: false, localRecordUncertain: true, reason: 'storage-failed' } });
  expect(await formerKeys(page)).toEqual(['former']);
});

test('a record saved with the former local retention deadline stays usable after it passes', async ({ page }) => {
  await fixture(page, { omitTokenExpiry: true, validationExpiry: 0 });
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest;
    const { clientId: TWITCH_PROOF_CLIENT, catalogScope: TWITCH_PROOF_SCOPE } = (await (async () => { const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); return core; })()).twitchAccountPolicy();
    const saved = f.clock.wall - 8 * 24 * 60 * 60 * 1000;
    const db: IDBDatabase = await new Promise((resolve, reject) => {
      const open = indexedDB.open('tachiai-twitch-accounts', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('accounts'); open.onsuccess = () => resolve(open.result); open.onerror = reject;
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction('accounts', 'readwrite');
      tx.objectStore('accounts').put({ schema: 1, instanceId: f.id, revision: crypto.randomUUID(), grant: { clientId: TWITCH_PROOF_CLIENT,
        userId: '12345', login: 'owned_account', scopes: [TWITCH_PROOF_SCOPE], accessToken: 'SYNTHETIC_ACCESS', refreshToken: 'SYNTHETIC_REFRESH',
        retiringAccessToken: null, savedAtMs: saved, validatedAtMs: saved, providerExpiresAtMs: null,
        retentionUntilMs: saved + 7 * 24 * 60 * 60 * 1000 } }, f.id);
      tx.oncomplete = resolve; tx.onerror = reject;
    });
    db.close();
    const restored = await f.account.restore(), stored = await f.record();
    return { restored, current: f.account.current(), legacy: Object.keys(stored.grant).includes('retentionUntilMs'), revoked: f.counts.revoke };
  });
  expect(result).toEqual({ restored: 'connected', current: true, legacy: false, revoked: 0 });
});

test('zero validation cannot erase an earlier provider expiry, and its passing refreshes the pair on the next use', async ({ page }) => {
  await fixture(page, { tokenExpiry: 10, validationExpiry: 0 }); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, stored = await f.record();
    f.clock.wall += 11000; f.clock.mono += 11000;
    const lapsed = { current: f.account.current(), canRefresh: f.account.canRefresh(), user: f.account.userId(), observed: f.account.observe(), invalidations: f.invalidations };
    const before = f.counts.api, response = await f.account.request('https://api.twitch.tv/helix/users?login=owned_account'), saved = await f.record();
    return { cap: stored.grant.providerExpiresAtMs - stored.grant.savedAtMs, lapsed, status: response.status, api: f.counts.api - before,
      usedRenewed: f.apiTokens.at(-1) === 'SYNTHETIC_RENEWED', neverOldAfterExpiry: f.apiTokens.slice(before).every((token: string) => token === 'SYNTHETIC_RENEWED'),
      renewed: saved.grant.accessToken === 'SYNTHETIC_RENEWED' && saved.grant.refreshToken === 'SYNTHETIC_ROTATED', marker: Object.keys(saved.grant).includes('refreshing'),
      bound: saved.grant.providerExpiresAtMs - saved.grant.savedAtMs, refresh: f.counts.refresh, form: f.refreshForms[0], observed: f.account.observe(), invalidations: f.invalidations };
  });
  expect(result).toMatchObject({ cap: 10000, lapsed: { current: false, canRefresh: true, user: '12345', observed: { connected: false, hasSavedGrant: true, state: 'failed' }, invalidations: 1 },
    status: 200, api: 1, usedRenewed: true, neverOldAfterExpiry: true, renewed: true, marker: false, bound: 3600000, refresh: 1,
    form: ['client_id', 'grant_type', 'refresh_token'], observed: { connected: true, state: 'connected' }, invalidations: 1 });
  expect(result.lapsed.observed).not.toHaveProperty('reason');
  expect(result.observed).not.toHaveProperty('reason');
});

// User decision 2026-12-02: "let the provider limit such things. and let's refresh when we can".
test('Twitch rejecting the access token on validation or Helix use refreshes the pair once', async ({ page }) => {
  await fixture(page); await connect(page);
  const validation = await page.evaluate(async () => {
    const f = (window as any).accountTest; f.flags.rejected = ['SYNTHETIC_ACCESS'];
    const checked = await f.account.check(), saved = await f.record();
    return { checked, refresh: f.counts.refresh, renewed: saved.grant.accessToken === 'SYNTHETIC_RENEWED', current: f.account.current(), revoke: f.counts.revoke };
  });
  expect(validation).toEqual({ checked: 'connected', refresh: 1, renewed: true, current: true, revoke: 0 });
  await page.evaluate(() => (window as any).accountTest.account.dispose());
  await fixture(page); await connect(page);
  const helix = await page.evaluate(async () => {
    const f = (window as any).accountTest; f.flags.apiRejected = ['SYNTHETIC_ACCESS'];
    const response = await f.account.request('https://api.twitch.tv/helix/users?id=12345');
    const retried = f.apiTokens.length === 2 && f.apiTokens[0] === 'SYNTHETIC_ACCESS' && f.apiTokens[1] === 'SYNTHETIC_RENEWED';
    f.flags.apiRejected = ['SYNTHETIC_RENEWED']; f.flags.refreshFrom = 'SYNTHETIC_ROTATED';
    const again = await f.account.request('https://api.twitch.tv/helix/users?id=12345');
    return { status: response.status, retried, again: again.status, refresh: f.counts.refresh, api: f.counts.api, current: f.account.current() };
  });
  // The second refresh rotates again; its repeated request's 401 is returned to the caller.
  expect(helix).toEqual({ status: 200, retried: true, again: 401, refresh: 2, api: 4, current: true });
});

test('concurrent users share one refresh of the same pair', async ({ page }) => {
  // Queued requests on one controller: the second uses the first one's result.
  await fixture(page, { tokenExpiry: 10, holdRefresh: true }); await connect(page);
  await page.evaluate(() => {
    const f = (window as any).accountTest; f.clock.wall += 11000; f.clock.mono += 11000;
    f.first = f.account.request('https://api.twitch.tv/helix/users?id=12345').then((r: Response) => r.status);
    f.queued = f.account.request('https://api.twitch.tv/helix/videos?id=12345').then((r: Response) => r.status);
  });
  await expect.poll(() => page.evaluate(() => typeof (window as any).accountTest.gates.refresh)).toBe('function');
  const queued = await page.evaluate(async () => {
    const f = (window as any).accountTest; f.gates.refresh();
    return { first: await f.first, queued: await f.queued, refresh: f.counts.refresh, renewed: f.apiTokens.every((token: string) => token === 'SYNTHETIC_RENEWED') };
  });
  expect(queued).toEqual({ first: 200, queued: 200, refresh: 1, renewed: true });
  await page.evaluate(() => (window as any).accountTest.account.dispose());
  // Separate controllers, as in other tabs: one shares the flight, a later one
  // finds the in-flight marker and waits for its result instead of failing.
  await fixture(page, { tokenExpiry: 10, holdRefresh: true }); await connect(page);
  await page.evaluate(async () => {
    const f = (window as any).accountTest, { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts'),
      { TwitchAppAccountStore } = await import('/harness/src/twitch-app-account-store.ts');
    f.clock.wall += 11000; f.clock.mono += 11000;
    const peer = new TwitchAppAccount(f.id, { ...f.options, store: new TwitchAppAccountStore() }); f.peers.push(peer);
    f.checks = [f.account.check(), peer.check()];
  });
  await expect.poll(() => page.evaluate(() => typeof (window as any).accountTest.gates.refresh)).toBe('function');
  const controllers = await page.evaluate(async () => {
    const f = (window as any).accountTest, { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts'),
      { TwitchAppAccountStore } = await import('/harness/src/twitch-app-account-store.ts');
    const late = new TwitchAppAccount(f.id, { ...f.options, store: new TwitchAppAccountStore() }); f.peers.push(late);
    const lateCheck = late.check(); await new Promise(resolve => setTimeout(resolve, 50));
    const waiting = late.observe(); f.gates.refresh();
    return { waiting: waiting.accountState, outcomes: [...await Promise.all(f.checks), await lateCheck], refresh: f.counts.refresh,
      renewed: (await f.record()).grant.accessToken === 'SYNTHETIC_RENEWED' };
  });
  // Meanwhile the account is there, only not verified.
  expect(controllers).toEqual({ waiting: 'unverified', outcomes: ['connected', 'connected', 'connected'], refresh: 1, renewed: true });
});

// The account keeps the refresh's authorization failure, as Android's
// session reports it (#1491): any status but 200 is a rejection.
test('a rejected, lost, late or mismatched refresh requires reconnecting and never resends the old refresh token', async ({ page }) => {
  for (const [change, accountFailure] of [[{ refreshStatus: 400 }, 'rejected'], [{ refreshStatus: 401 }, 'rejected'], [{ refreshFailure: true }, 'network'],
    [{ refreshStatus: 503 }, 'rejected'], [{ renewedUser: '99999' }, 'userMismatch'], [{ late: true }, 'expired']] as const) {
    await fixture(page, { ...change, holdRefresh: 'late' in change }); await connect(page);
    if ('late' in change) {
      await page.evaluate(() => { const f = (window as any).accountTest; f.flags.rejected = ['SYNTHETIC_ACCESS']; f.checking = f.account.check(); });
      await expect.poll(() => page.evaluate(() => typeof (window as any).accountTest.gates.refresh)).toBe('function');
      await page.evaluate(() => { const f = (window as any).accountTest; f.clock.mono += 30000; f.gates.refresh(); });
    }
    const result = await page.evaluate(async () => {
      const f = (window as any).accountTest; f.flags.rejected = ['SYNTHETIC_ACCESS'];
      const checked = await (f.checking ?? f.account.check()), observed = f.account.observe(), saved = await f.record();
      const peer = new (await import('/harness/src/twitch-app-account.ts')).TwitchAppAccount(f.id, f.options); f.peers.push(peer);
      const validations = f.counts.validate, again = await f.account.check(), restoredPeer = await peer.restore();
      return { checked, observed, marker: saved.grant.refreshing === true, again, restoredPeer, refresh: f.counts.refresh, noValidation: f.counts.validate === validations,
        canRefresh: f.account.canRefresh(), current: f.account.current() };
    });
    expect(result, JSON.stringify(change)).toMatchObject({ checked: 'failed', observed: { connected: false, hasSavedGrant: true, state: 'failed', reason: 'expired',
      accountState: 'reconnectRequired', accountFailure }, marker: true,
      again: 'failed', restoredPeer: 'failed', refresh: 1, noValidation: true, canRefresh: false, current: false });
    // Reconnecting replaces the marker with a fresh pair and revokes the old access token.
    const reconnected = await page.evaluate(async () => {
      const f = (window as any).accountTest; f.flags = Object.assign(f.flags, { accessToken: 'SYNTHETIC_NEW', rejected: [], renewedUser: undefined });
      const reconnect = await f.account.reconnect(); f.clock.mono += 1000; f.clock.wall += 1000;
      const poll = await f.account.poll(), saved = await f.record();
      return { reconnect, poll, current: f.account.current(), fresh: saved.grant.accessToken === 'SYNTHETIC_NEW' && !Object.keys(saved.grant).includes('refreshing'),
        revokedOld: f.revoked.includes('SYNTHETIC_ACCESS') };
    });
    expect(reconnected).toEqual({ reconnect: 'challenge', poll: 'authorized', current: true, fresh: true, revokedOld: true });
    await page.evaluate(() => (window as any).accountTest.account.dispose());
  }
});

// The order is the shared core's (twitch_upkeep_apply, #1605). Here the 30
// seconds are the refresh's own, and a pair once saved is kept (#1618).
test('a slow validation leaves the refresh its 30 seconds, and a new pair saved late is kept', async ({ page }) => {
  await fixture(page); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, replace = f.store.replace.bind(f.store); let writes = 0;
    f.flags.rejected = ['SYNTHETIC_ACCESS']; f.flags.holdValidate = true;
    f.store.replace = async (...args: unknown[]) => {
      const written = await replace(...args); if (++writes === 2) { f.clock.mono += 30000; f.clock.wall += 30000; } return written;
    };
    const checking = f.account.check(); while (!f.gates.validate) await new Promise(resolve => setTimeout(resolve, 0));
    f.flags.holdValidate = false; f.clock.mono += 30000; f.clock.wall += 30000; f.gates.validate();
    const checked = await checking; f.store.replace = replace;
    return { checked, writes, renewed: (await f.record()).grant.accessToken === 'SYNTHETIC_RENEWED', state: (await f.record()).state, current: f.account.current(), refresh: f.counts.refresh };
  });
  expect(result).toEqual({ checked: 'connected', writes: 2, renewed: true, state: 'ready', current: true, refresh: 1 });
});
test('a saved marker needs reconnecting without repeating a failure, as on Android', async ({ page }) => {
  await fixture(page); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts');
    f.flags.rejected = ['SYNTHETIC_ACCESS']; f.flags.refreshFailure = true;
    const lost = await f.account.check(), first = f.account.observe();
    const peer = new TwitchAppAccount(f.id, f.options); f.peers.push(peer);
    const marked = await f.account.check(), again = 'accountFailure' in f.account.observe();
    return { lost, first, marked, again, restored: await peer.restore(), observed: peer.observe(), failure: 'accountFailure' in peer.observe(), refresh: f.counts.refresh, state: (await f.record()).state };
  });
  expect(result).toMatchObject({ lost: 'failed', first: { accountState: 'reconnectRequired', accountFailure: 'network' }, marked: 'failed', again: false, restored: 'failed',
    observed: { accountState: 'reconnectRequired', hasSavedGrant: true, reason: 'expired' }, failure: false, refresh: 1, state: 'refreshing' });
});
test('a new pair that cannot be saved leaves the refresh marker and is never asked for again', async ({ page }) => {
  await fixture(page); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, replace = f.store.replace.bind(f.store); let writes = 0;
    f.flags.rejected = ['SYNTHETIC_ACCESS'];
    f.store.replace = (...args: unknown[]) => ++writes === 2 ? Promise.reject(Error('PRIVATE_SYNTHETIC_STORAGE')) : replace(...args);
    const failed = await f.account.check(), observed = f.account.observe(); f.store.replace = replace;
    return { failed, observed, state: (await f.record()).state, again: await f.account.check(), refresh: f.counts.refresh };
  });
  expect(result).toMatchObject({ failed: 'failed', observed: { connected: false, reason: 'storage-failed', accountState: 'storageFailure' },
    state: 'refreshing', again: 'failed', refresh: 1 });
});
// Decision Q4: a Reconnect revokes the replaced pair's access token. One
// stopped before its record dropped that token leaves it to the next check.
test('a check revokes and drops a token an interrupted Reconnect left', async ({ page }) => {
  await fixture(page); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, replace = f.store.replace.bind(f.store); let writes = 0;
    f.flags.accessToken = 'SYNTHETIC_NEW';
    f.store.replace = (...args: unknown[]) => ++writes === 3 ? Promise.reject(Error('PRIVATE_SYNTHETIC_STORAGE')) : replace(...args);
    await f.account.reconnect(); f.clock.mono += 1000; f.clock.wall += 1000; await f.account.poll(); f.store.replace = replace;
    const left = await f.record(), revoked = f.revoked.length;
    const checked = await f.account.check(), saved = await f.record();
    return { left: left.state === 'ready' && left.grant.retiringAccessToken === 'SYNTHETIC_ACCESS', checked, asked: f.revoked.slice(revoked),
      pair: saved.grant.accessToken === 'SYNTHETIC_NEW', retiring: saved.grant.retiringAccessToken, refresh: f.counts.refresh };
  });
  expect(result).toEqual({ left: true, checked: 'connected', asked: ['SYNTHETIC_ACCESS'], pair: true, retiring: null, refresh: 0 });
});
for (const desktopStore of [false, true]) test(`an interrupted Forget leaves no token behind (${desktopStore ? 'desktop' : 'browser'} store)`, async ({ page }) => {
  await fixture(page, { desktopStore }); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts');
    // The page closes once the record is cleared, before any revocation.
    await f.store.clear(f.id); const document = (await f.store.read(f.id)).document;
    const peer = new TwitchAppAccount(f.id, f.options); f.peers.push(peer);
    return { kept: document.includes('SYNTHETIC'), state: (await f.record()).state, restored: await peer.restore(), observed: peer.observe() };
  });
  expect(result).toMatchObject({ kept: false, state: 'cleared', restored: 'disconnected', observed: { accountState: 'missing', hasSavedGrant: false } });
  expect(result.observed).not.toHaveProperty('notice');
});
// Without OS encryption main deletes the files, reports the record as unknown
// and refuses every read; the account is forgotten all the same.
test('a desktop Forget without OS encryption disconnects and claims no revocation', async ({ page }) => {
  await fixture(page, { desktopStore: true }); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest; f.flags.unencrypted = true;
    const checked = await f.account.check(), before = f.account.observe().accountState;
    const outcome = await f.account.forget(), observed = f.account.observe();
    const again = await f.account.forget(), after = f.account.observe();
    return { checked, before, outcome, observed, again, after, revoked: f.counts.revoke };
  });
  expect(result).toMatchObject({ checked: 'failed', before: 'storageFailure', outcome: 'unconfirmed', revoked: 0,
    observed: { connected: false, state: 'disconnected', reason: 'cleanup-unconfirmed', hasSavedGrant: false, accountState: 'missing', notice: { kind: 'forget', notice: 'revocationUnconfirmed' } },
    again: 'no-grant-held', after: { state: 'disconnected', accountState: 'missing', notice: { kind: 'forget', notice: 'forgotten' } } });
});

test('temporary validation answers keep the saved pair without refreshing it', async ({ page }) => {
  for (const status of [429, 500, 503]) {
    await fixture(page); await connect(page);
    const result = await page.evaluate(async status => {
      const f = (window as any).accountTest, before = await f.record(); f.flags.validationStatus = status;
      const failed = await f.account.check(), observation = f.account.observe(), after = await f.record();
      f.flags.validationStatus = 200; const retry = await f.account.check();
      return { failed, observation, unchanged: before.revision === after.revision, refresh: f.counts.refresh, retry, current: f.account.current() };
    }, status);
    expect(result).toMatchObject({ failed: 'failed', observation: { connected: false, hasSavedGrant: true, reason: 'network' }, unchanged: true, refresh: 0, retry: 'connected', current: true });
    await page.evaluate(() => (window as any).accountTest.account.dispose());
  }
  // A Forget racing nothing: a store failure before the marker also keeps the pair.
  await fixture(page, { tokenExpiry: 10 }); await connect(page);
  const unreadable = await page.evaluate(async () => {
    const f = (window as any).accountTest, { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts');
    f.clock.wall += 11000; f.clock.mono += 11000; await f.account.dispose(); let reads = 0;
    const failing = { read: (id: string) => ++reads === 2 ? Promise.reject(Error('Owned storage')) : f.store.read(id),
      replace: f.store.replace.bind(f.store), clear: f.store.clear.bind(f.store), subscribe: f.store.subscribe.bind(f.store) };
    f.account = new TwitchAppAccount(f.id, { ...f.options, store: failing });
    const first = await f.account.check(), saved = await f.record(), second = await f.account.check();
    return { first, kept: saved.grant.accessToken === 'SYNTHETIC_ACCESS' && !Object.keys(saved.grant).includes('refreshing'), second, refresh: f.counts.refresh };
  });
  expect(unreadable).toEqual({ first: 'failed', kept: true, second: 'connected', refresh: 1 });
});

test('a refreshed pair carries only its own provider expiry and zero or omitted means unbounded', async ({ page }) => {
  for (const flags of [{ refreshExpiry: 0, renewedValidationExpiry: 0 }, { omitRefreshExpiry: true, renewedValidationExpiry: 0 }, { refreshExpiry: 7200, renewedValidationExpiry: 0 }]) {
    await fixture(page, { tokenExpiry: 10, ...flags }); await connect(page);
    const result = await page.evaluate(async () => {
      const f = (window as any).accountTest; f.clock.wall += 11000; f.clock.mono += 11000;
      const checked = await f.account.check(), saved = await f.record();
      f.clock.wall += 30 * 24 * 60 * 60 * 1000; f.clock.mono += 30 * 24 * 60 * 60 * 1000;
      return { checked, bound: saved.grant.providerExpiresAtMs === null ? null : saved.grant.providerExpiresAtMs - saved.grant.savedAtMs,
        anchored: saved.grant.savedAtMs === f.clock.wall - 30 * 24 * 60 * 60 * 1000, currentLater: f.account.current(), refresh: f.counts.refresh };
    });
    expect(result).toEqual(flags.refreshExpiry === 7200 ? { checked: 'connected', bound: 7200000, anchored: true, currentLater: false, refresh: 1 } :
      { checked: 'connected', bound: null, anchored: true, currentLater: true, refresh: 1 });
    await page.evaluate(() => (window as any).accountTest.account.dispose());
  }
});

test('refresh and its failures put no credential into console output, observations or errors', async ({ page }) => {
  const output: string[] = [];
  page.on('console', message => output.push(message.text())); page.on('pageerror', error => output.push(String(error)));
  await fixture(page, { tokenExpiry: 10 }); await connect(page);
  const texts = await page.evaluate(async () => {
    const f = (window as any).accountTest, texts: string[] = [];
    f.clock.wall += 11000; f.clock.mono += 11000;
    await f.account.request('https://api.twitch.tv/helix/users?id=12345'); texts.push(JSON.stringify(f.account.observe()));
    f.flags.rejected = ['SYNTHETIC_RENEWED']; f.flags.refreshFrom = 'SYNTHETIC_ROTATED'; f.flags.refreshStatus = 400;
    try { await f.account.request('https://api.twitch.tv/helix/users?id=12345'); } catch (error) { texts.push(String(error), (error as Error).message); }
    texts.push(JSON.stringify(f.account.observe()));
    return texts;
  });
  expect(texts.length).toBe(4);
  expect([...texts, ...output].join('\n')).not.toMatch(/SYNTHETIC_|PRIVATE_SYNTHETIC|refresh_token=/);
  // Its diagnostic lines (#1206) name only each request's endpoint and status.
  await expect.poll(() => output.join('\n')).toMatch(/^TachiaiTwitchAuth phase=TOKEN http=400$/m);
  for (const line of output.filter(text => text.startsWith('Tachiai'))) expect(line).toMatch(/^TachiaiTwitchAuth( [a-zA-Z]+=[A-Z0-9_]+)*$/);
});

test('temporary validation failure retains the exact stored record for Retry without falsely connected status', async ({ page }) => {
  await fixture(page); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, before = await f.record(); f.flags.validationFailure = true;
    const failed = await f.account.check(), observation = f.account.observe(), after = await f.record();
    f.flags.validationFailure = false; const retry = await f.account.check();
    return { failed, observation, unchanged: before.revision === after.revision, retry, current: f.account.current(), revoke: f.counts.revoke };
  });
  expect(result).toMatchObject({ failed: 'failed', observation: { connected: false, hasSavedGrant: true, state: 'failed', reason: 'network' }, unchanged: true, retry: 'connected', current: true, revoke: 0 });
});

test('restoration rejects wrong client, user and scope without deleting the saved record', async ({ page }) => {
  for (const change of [{ client: 'different-client' }, { user: 'different_user' }, { scopes: ['other-scope'] }, { omitValidationExpiry: true }]) {
    await fixture(page); await connect(page);
    const result = await page.evaluate(async change => {
      const f = (window as any).accountTest; Object.assign(f.flags, change);
      return { result: await f.account.check(), current: f.account.current(), saved: !!(await f.record()).grant, revoke: f.counts.revoke };
    }, change);
    expect(result).toEqual({ result: 'failed', current: false, saved: true, revoke: 0 });
    await page.evaluate(() => (window as any).accountTest.account.dispose());
  }
});

// The core's classification (#991): another client, user or scope, or a
// rejection, needs reconnecting; a malformed answer is not a rejection.
test('validation reasons follow the core: mismatches are rejections, malformed answers are not', async ({ page }) => {
  for (const [change, reason] of [[{ client: 'different-client' }, 'validation-failed'], [{ user: 'different_user' }, 'validation-failed'],
    [{ scopes: ['other-scope'] }, 'validation-failed'], [{ validationStatus: 400 }, 'validation-failed'], [{ omitValidationExpiry: true }, 'invalid-response'],
    [{ validationExpiry: -1 }, 'invalid-response'], [{ scopes: 'user:read:follows' }, 'invalid-response'], [{ validationStatus: 503 }, 'network']] as const) {
    await fixture(page); await connect(page);
    const observed = await page.evaluate(async change => {
      const f = (window as any).accountTest; Object.assign(f.flags, change); await f.account.check(); return f.account.observe();
    }, change);
    expect(observed, JSON.stringify(change)).toMatchObject({ state: 'failed', reason, hasSavedGrant: true, connected: false });
    await page.evaluate(() => (window as any).accountTest.account.dispose());
  }
});

// Android's catalog (#1492): a list request whose account could not be used
// fails by the state its check left, the shared core's
// twitch_catalog_account_failure.
test('a list request without a usable account fails by its state, as Android\'s catalog does', async ({ page }) => {
  await fixture(page);
  const browse = (peer = false) => page.evaluate(async peer => {
    const f = (window as any).accountTest, { TwitchAppCatalog } = await import('/harness/src/twitch-app-catalog.ts');
    const account = peer ? f.peers[f.peers.length - 1] : f.account;
    try { await new TwitchAppCatalog(account).browse({ collection: 'live' }, undefined, undefined, new AbortController().signal); return 'listed'; }
    catch (error) { return (error as { failure?: string }).failure ?? 'other'; }
  }, peer);
  // Nothing saved: access is required.
  expect(await page.evaluate(() => (window as any).accountTest.account.restore())).toBe('disconnected');
  expect(await browse()).toBe('ACCESS_REQUIRED');
  // Saved but not yet checked: not verified.
  await connect(page);
  expect(await page.evaluate(async () => {
    const f = (window as any).accountTest, peer = new (await import('/harness/src/twitch-app-account.ts')).TwitchAppAccount(f.id, f.options);
    f.peers.push(peer); return peer.readLocal();
  })).toBe('disconnected');
  expect(await browse(true)).toBe('NOT_VERIFIED');
  // Twitch could not be reached: temporary.
  expect(await page.evaluate(async () => { const f = (window as any).accountTest; f.flags.validationStatus = 503; return f.account.check(); })).toBe('failed');
  expect(await browse()).toBe('TEMPORARY');
  // Twitch rejected the saved pair: it needs reconnecting.
  expect(await page.evaluate(async () => { const f = (window as any).accountTest; f.flags.validationStatus = 400; return f.account.check(); })).toBe('failed');
  expect(await browse()).toBe('ACCESS_REQUIRED');
});

// Android's preparation reads the saved login first: none is its missing
// login (Connect), an unreadable one is unavailable, and a pair Twitch
// rejected is a rejection (Reconnect). No request reaches Twitch.
test('a feed without a saved login fails as Android\'s missing login, not a rejection', async ({ page }) => {
  await fixture(page);
  const prepare = () => page.evaluate(async () => {
    const f = (window as any).accountTest, before = f.counts.api;
    const { prepareTwitchAppSource } = await import('/harness/src/twitch-app-source.ts');
    const { playbackFailureOf } = await import('/harness/src/playback-failure.ts');
    try { await prepareTwitchAppSource(f.account, { kind: 'broadcaster', identity: '12345', intent: 'CHANNEL' }, new AbortController().signal); }
    catch (error) { return { failure: playbackFailureOf(error), requests: f.counts.api - before }; }
    return { failure: undefined, requests: f.counts.api - before };
  });
  const missing = { failure: { stage: 'account', phase: 'identity', reason: 'login-missing', accountReason: 'missing' }, requests: 0 };
  // Nothing saved yet.
  expect(await page.evaluate(() => (window as any).accountTest.account.restore())).toBe('disconnected');
  expect(await prepare()).toEqual(missing);
  // Forgotten.
  await connect(page);
  expect(await page.evaluate(() => (window as any).accountTest.account.forget())).toBe('revoked');
  expect(await prepare()).toEqual(missing);
  // Twitch rejected the saved pair: it needs reconnecting.
  await connect(page);
  expect(await page.evaluate(async () => { const f = (window as any).accountTest; f.flags.validationStatus = 400; return f.account.check(); })).toBe('failed');
  expect(await prepare()).toEqual({ failure: { stage: 'account', phase: 'identity', reason: 'login-rejected', accountReason: 'validation-failed' }, requests: 0 });
  await page.evaluate(() => (window as any).accountTest.account.dispose());
  // A saved record that can't be read.
  await fixture(page);
  await page.evaluate(async () => {
    const f = (window as any).accountTest; await f.store.read(f.id);
    const db: IDBDatabase = await new Promise((resolve, reject) => { const open = indexedDB.open('tachiai-twitch-accounts', 1); open.onsuccess = () => resolve(open.result); open.onerror = reject; });
    try {
      await new Promise((resolve, reject) => {
        const tx = db.transaction('accounts', 'readwrite'); tx.objectStore('accounts').put({ revision: crypto.randomUUID(), document: '{"not":"a record"}' }, 'model-' + f.id);
        tx.oncomplete = resolve; tx.onerror = tx.onabort = reject;
      });
    } finally { db.close(); }
  });
  expect(await page.evaluate(() => (window as any).accountTest.account.restore())).toBe('failed');
  expect(await prepare()).toEqual({ failure: { stage: 'account', phase: 'identity', reason: 'login-unavailable', accountReason: 'storage-failed' }, requests: 0 });
});

test('fresh validation failure revokes only the unadopted candidate and never persists it', async ({ page }) => {
  await fixture(page, { client: 'different-client' });
  expect(await page.evaluate(() => (window as any).accountTest.account.connect())).toBe('challenge');
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest; f.clock.mono += 1000; f.clock.wall += 1000;
    return { result: await f.account.poll(), saved: !!(await f.record()).grant, revoke: f.counts.revoke, current: f.account.current() };
  });
  expect(result).toEqual({ result: 'failed', saved: false, revoke: 1, current: false });
});

test('cancelled polling captures and revokes a late grant before it can enter persistent storage', async ({ page }) => {
  await fixture(page, { holdToken: true });
  await page.evaluate(async () => { const f = (window as any).accountTest; await f.account.connect(); f.clock.mono += 1000; f.clock.wall += 1000; f.polling = f.account.poll(); });
  await expect.poll(() => page.evaluate(() => typeof (window as any).accountTest.gates.token)).toBe('function');
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, cancelling = f.account.cancel(); f.gates.token();
    const polled = await f.polling; await cancelling;
    return { polled, saved: !!(await f.record()).grant, revoke: f.counts.revoke, validate: f.counts.validate, current: f.account.current() };
  });
  expect(result).toEqual({ polled: 'cancelled', saved: false, revoke: 1, validate: 0, current: false });
});

test('Forget invalidates active authority, revokes once and leaves an instance-bound tombstone', async ({ page }) => {
  await fixture(page); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, [a, b] = await Promise.all([f.account.forget(), f.account.forget()]);
    return { a, b, saved: (await f.record()).grant, count: f.counts.revoke, observation: f.account.observe() };
  });
  expect(result).toMatchObject({ a: 'revoked', b: 'revoked', saved: null, count: 1, observation: { connected: false, hasSavedGrant: false, state: 'disconnected' } });
});

test('cross-controller Forget refuses a late validation result and cannot resurrect the old account', async ({ page }) => {
  await fixture(page); await connect(page);
  await page.evaluate(async () => {
    const f = (window as any).accountTest, { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts');
    f.peer = new TwitchAppAccount(f.id, { ...f.options, store: new (await import('/harness/src/twitch-app-account-store.ts')).TwitchAppAccountStore() }); f.peers.push(f.peer);
    await f.peer.restore(); f.flags.holdValidate = true; f.checking = f.peer.check();
  });
  await expect.poll(() => page.evaluate(() => typeof (window as any).accountTest.gates.validate)).toBe('function');
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, forgotten = await f.account.forget(); f.gates.validate();
    const checked = await f.checking;
    return { forgotten, checked, current: f.peer.current(), grant: (await f.record()).grant };
  });
  expect(result).toMatchObject({ forgotten: 'revoked', current: false, grant: null });
  expect(['failed', 'cancelled']).toContain(result.checked);
});

test('authorized requests inject exact credentials, preserve a source-specific refusal and bound caller body lifetime', async ({ page }) => {
  await fixture(page); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest;
    const users = await f.account.request('https://api.twitch.tv/helix/users?login=owned_account');
    f.flags.apiStatus = 403;
    const gql = await f.account.request('https://gql.twitch.tv/gql', { method: 'POST', body: JSON.stringify({ query: 'Owned synthetic query' }) });
    await new Promise(resolve => setTimeout(resolve, 5));
    return { users: await users.json(), status: gql.status, current: f.account.current(), allBound: f.authorization.every(Boolean), revoke: f.counts.revoke };
  });
  expect(result).toEqual({ users: { data: [{ id: '12345', login: 'owned_account' }] }, status: 403, current: true, allBound: true, revoke: 0 });
});

test('closed authenticated endpoint grammar and already-aborted requests send no provider request', async ({ page }) => {
  await fixture(page); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, { admittedTwitchAppApi } = await import('/harness/src/twitch-app-account.ts');
    const bad = ['https://api.twitch.tv/helix/users?id=1&login=owned', 'https://api.twitch.tv/helix/users?id=1&id=1',
      'https://api.twitch.tv/helix/streams?first=10', 'https://api.twitch.tv/helix/videos?id=1&after=unowned',
      'https://api.twitch.tv/helix/users?token=unowned', 'https://foreign.invalid/helix/users?id=1'];
    const allDenied = (await Promise.all(bad.map(uri => admittedTwitchAppApi(new URL(uri), 'GET')))).every(admitted => !admitted);
    const before = f.counts.validate, abort = new AbortController(); abort.abort(); let refused = false;
    try { await f.account.request('https://api.twitch.tv/helix/users?id=1', { signal: abort.signal }); } catch { refused = true; }
    return { allDenied, refused, noValidation: before === f.counts.validate, api: f.counts.api };
  });
  expect(result).toEqual({ allDenied: true, refused: true, noValidation: true, api: 0 });
});

test('private records are separate, strict and isolated by provider instance', async ({ page }) => {
  await fixture(page); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, { validateTwitchAppStored } = await import('/harness/src/twitch-app-account-store.ts');
    const saved = await f.record(), other = crypto.randomUUID(); let mismatch = false, malformed = false;
    try { validateTwitchAppStored(saved, other); } catch { mismatch = true; }
    try { validateTwitchAppStored({ ...saved, extra: 'owned' }, f.id); } catch { malformed = true; }
    return { mismatch, malformed, noOther: await f.store.read(other) === undefined,
      publicAbsent: !JSON.stringify(f.account.observe()).includes('SYNTHETIC_'), isolatedDb: indexedDB.databases ? (await indexedDB.databases()).some(db => db.name === 'tachiai-twitch-accounts') : true };
  });
  expect(result).toEqual({ mismatch: true, malformed: true, noOther: true, publicAbsent: true, isolatedDb: true });
});

test('Reconnect replaces only after fresh validation, revokes the old grant and gets the new original lifetime', async ({ page }) => {
  await fixture(page, { tokenExpiry: 60, validationExpiry: 60 }); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest; f.flags.accessToken = 'SYNTHETIC_NEW'; f.flags.tokenExpiry = 3600; f.flags.validationExpiry = 3600;
    const reconnect = await f.account.reconnect(), retainedDuringChallenge = (await f.record()).grant.accessToken === 'SYNTHETIC_ACCESS';
    f.clock.mono += 1000; f.clock.wall += 1000; const poll = await f.account.poll(), saved = await f.record();
    f.clock.mono += 90000; f.clock.wall += 90000;
    return { reconnect, retainedDuringChallenge, poll, current: f.account.current(), id: f.account.userId(), newGrant: saved.grant.accessToken === 'SYNTHETIC_NEW',
      pending: saved.grant.retiringAccessToken, revokedOnlyOld: f.revoked.length === 1 && f.revoked[0] === 'SYNTHETIC_ACCESS' };
  });
  expect(result).toEqual({ reconnect: 'challenge', retainedDuringChallenge: true, poll: 'authorized', current: true, id: '12345', newGrant: true, pending: null, revokedOnlyOld: true });
});

test('canceling Reconnect preserves the old account and revokes only a late unadopted replacement', async ({ page }) => {
  await fixture(page); await connect(page);
  await page.evaluate(async () => {
    const f = (window as any).accountTest; f.flags.accessToken = 'SYNTHETIC_NEW'; f.flags.holdToken = true;
    await f.account.reconnect(); f.clock.mono += 1000; f.clock.wall += 1000; f.polling = f.account.poll();
  });
  await expect.poll(() => page.evaluate(() => typeof (window as any).accountTest.gates.token)).toBe('function');
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, cancelled = f.account.cancel(); f.gates.token();
    const polled = await f.polling; await cancelled; const saved = await f.record();
    return { polled, oldKept: saved.grant.accessToken === 'SYNTHETIC_ACCESS', current: f.account.current(), saved: f.account.observe().hasSavedGrant,
      onlyNewRevoked: f.revoked.length === 1 && f.revoked[0] === 'SYNTHETIC_NEW' };
  });
  expect(result).toEqual({ polled: 'cancelled', oldKept: true, current: true, saved: true, onlyNewRevoked: true });
});

// Decision Q4 (#991): Reconnect revokes the old access token once and drops
// it whether or not Twitch confirmed, as on Android.
test('a refused old-token revocation after Reconnect is not retried and keeps no copy', async ({ page }) => {
  await fixture(page); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest; f.flags.accessToken = 'SYNTHETIC_NEW'; f.flags.revokeFailure = true;
    await f.account.reconnect(); f.clock.mono += 1000; f.clock.wall += 1000;
    const outcome = await f.account.poll(), observed = f.account.observe(), saved = await f.record();
    f.flags.revokeFailure = false; const retry = await f.account.check();
    return { outcome, observed, cleared: saved.grant.retiringAccessToken === null, revoked: f.revoked.length === 1 && f.revoked[0] === 'SYNTHETIC_ACCESS',
      retry, current: f.account.current(), newKept: saved.grant.accessToken === 'SYNTHETIC_NEW' };
  });
  expect(result).toMatchObject({ outcome: 'authorized', observed: { connected: true, hasSavedGrant: true }, cleared: true, revoked: true, retry: 'connected', current: true, newKept: true });
  expect(result.observed).not.toHaveProperty('reason');
  expect(JSON.stringify(result)).not.toContain('SYNTHETIC_');
});

test('catalogue query grammar is closed and followed channels are bound to the current verified user', async ({ page }) => {
  await fixture(page); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, { admittedTwitchAppApi } = await import('/harness/src/twitch-app-account.ts');
    const good = ['/helix/search/channels?query=sumo&live_only=false&first=20', '/helix/search/channels?query=sumo&live_only=false&first=20&after=owned',
      '/helix/channels/followed?user_id=12345&first=100', '/helix/channels/followed?user_id=12345&first=100&after=owned',
      '/helix/streams/followed?user_id=12345&first=100', '/helix/streams/followed?user_id=12345&first=100&after=owned', '/helix/streams?first=20', '/helix/streams?user_id=12345&first=20&after=owned',
      '/helix/videos?user_id=12345&type=all&sort=time&first=20&after=owned'];
    const bad = ['/helix/search/channels?query=sumo&live_only=true&first=20', '/helix/channels/followed?first=100',
      '/helix/channels/followed?user_id=12345&first=20', '/helix/streams/followed?first=100', '/helix/streams/followed?user_id=12345&first=20',
      '/helix/streams?first=20&first=20', '/helix/videos?user_id=12345&type=all&sort=views&first=20'];
    let wrongUser = 0;
    for (const path of ['channels/followed', 'streams/followed'])
      try { await f.account.request(`https://api.twitch.tv/helix/${path}?user_id=999&first=100`); } catch { wrongUser++; }
    const admit = (path: string) => admittedTwitchAppApi(new URL('https://api.twitch.tv' + path), 'GET');
    return { good: (await Promise.all(good.map(admit))).every(Boolean),
      bad: (await Promise.all(bad.map(admit))).every(admitted => !admitted), wrongUser, api: f.counts.api, saved: !!(await f.record()).grant };
  });
  expect(result).toEqual({ good: true, bad: true, wrongUser: 2, api: 0, saved: true });
});

test('a canceled queued request performs neither validation nor API work after its partner settles', async ({ page }) => {
  await fixture(page, { holdApi: true }); await connect(page);
  await page.evaluate(() => {
    const f = (window as any).accountTest; f.first = f.account.request('https://api.twitch.tv/helix/users?id=12345');
    const abort = new AbortController(); f.second = f.account.request('https://api.twitch.tv/helix/videos?id=12345', { signal: abort.signal }).then(() => false, () => true); abort.abort();
  });
  await expect.poll(() => page.evaluate(() => typeof (window as any).accountTest.gates.api)).toBe('function');
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest; f.gates.api(); await f.first;
    return { refused: await f.second, validate: f.counts.validate, api: f.counts.api, current: f.account.current() };
  });
  expect(result).toEqual({ refused: true, validate: 2, api: 1, current: true });
});

test('request returns only after the original body finishes and its detached response remains readable', async ({ page }) => {
  await fixture(page, { streamApi: true }); await connect(page);
  await page.evaluate(() => {
    const f = (window as any).accountTest; f.finished = false;
    f.reading = f.account.request('https://api.twitch.tv/helix/users?id=12345').then((response: Response) => { f.finished = true; return response; });
  });
  await expect.poll(() => page.evaluate(() => typeof (window as any).accountTest.gates.body)).toBe('function');
  expect(await page.evaluate(() => (window as any).accountTest.finished)).toBe(false);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest; f.gates.body(); const response = await f.reading; await f.account.dispose();
    return { json: await response.json(), current: f.account.current(), saved: !!(await f.record()).grant, revoked: f.counts.revoke };
  });
  expect(result).toEqual({ json: { data: [{ id: '12345' }] }, current: false, saved: true, revoked: 0 });
});

test('one pending challenge is retained and its original expired deadline admits no token poll', async ({ page }) => {
  await fixture(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest; const first = await f.account.connect(), second = await f.account.connect();
    f.clock.mono += 301000; f.clock.wall += 301000;
    return { first, second, result: await f.account.poll(), device: f.counts.device, token: f.counts.token, current: f.account.current() };
  });
  expect(result).toEqual({ first: 'challenge', second: 'challenge', result: 'expired', device: 1, token: 0, current: false });
});

// The shared core's device rules (#991), as on Android: a lifetime of 1 to
// 3,600 seconds, a poll interval of 1 to 300 seconds or 5 when Twitch states
// none, and slow_down adding 5 seconds up to the challenge's lifetime.
test('the challenge polls every 5 seconds without a stated interval, accepts up to 300, and slow_down stays within its lifetime', async ({ page }) => {
  await fixture(page, { interval: 'omit', pollCode: 'authorization_pending' });
  const omitted = await page.evaluate(async () => {
    const f = (window as any).accountTest, connected = await f.account.connect(), interval = f.account.observe().challenge.intervalSeconds;
    f.clock.mono += 4999; const early = await f.account.poll();
    f.clock.mono += 1; const due = await f.account.poll();
    return { connected, interval, early, due, token: f.counts.token };
  });
  expect(omitted).toEqual({ connected: 'challenge', interval: 5, early: 'waiting', due: 'pending', token: 1 });
  await page.evaluate(() => (window as any).accountTest.account.dispose());
  for (const [flags, result] of [[{ interval: 300 }, 'challenge'], [{ interval: 301 }, 'failed'], [{ interval: 0 }, 'failed'],
    [{ interval: 1.5 }, 'failed'], [{ challengeExpiry: 3600 }, 'challenge'], [{ challengeExpiry: 3601 }, 'failed']] as const) {
    await fixture(page, flags);
    expect(await page.evaluate(() => (window as any).accountTest.account.connect()), JSON.stringify(flags)).toBe(result);
    await page.evaluate(() => (window as any).accountTest.account.dispose());
  }
  await fixture(page, { interval: 300, challengeExpiry: 302, pollCode: 'slow_down' });
  const slowed = await page.evaluate(async () => {
    const f = (window as any).accountTest; await f.account.connect();
    f.clock.mono += 300000; const first = await f.account.poll(), interval = f.account.observe().challenge.intervalSeconds;
    f.clock.mono += 1999; const waiting = await f.account.poll();
    f.clock.mono += 1; const expired = await f.account.poll();
    return { first, interval, waiting, expired, token: f.counts.token };
  });
  expect(slowed).toEqual({ first: 'slow-down', interval: 302, waiting: 'waiting', expired: 'expired', token: 1 });
});

// A sign-in pauses while the app is away and goes on when it returns, as
// Android's does (the shared core's twitch_sign_in_apply, #1372).
test('a waiting sign-in pauses while the app is away and polls on its return', async ({ page }) => {
  await fixture(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest; await f.account.connect();
    f.account.setForeground(false); f.clock.mono += 1000; f.clock.wall += 1000;
    const away = await f.account.poll(), observed = f.account.observe();
    const paused = { result: away, progress: observed.progress, challenge: !!observed.challenge, polls: f.counts.token };
    f.account.setForeground(true);
    const back = await f.account.poll();
    return { paused, back, polls: f.counts.token, progress: f.account.observe().progress };
  });
  expect(result).toEqual({ paused: { result: 'waiting', progress: { kind: 'paused' }, challenge: true, polls: 0 },
    back: 'authorized', polls: 1, progress: { kind: 'succeeded' } });
  // A paused activation still expires at its deadline.
  await page.evaluate(() => (window as any).accountTest.account.dispose());
  await fixture(page);
  const expired = await page.evaluate(async () => {
    const f = (window as any).accountTest; await f.account.connect();
    f.account.setForeground(false); f.clock.mono += 1000; await f.account.poll();
    f.clock.mono += 300000; const result = await f.account.poll();
    return { result, polls: f.counts.token, failure: f.account.observe().signInFailure };
  });
  expect(expired).toEqual({ result: 'expired', polls: 0, failure: { kind: 'activationExpired' } });
});

test('a poll the app\'s departure stops is sent again on its return, not failed', async ({ page }) => {
  await fixture(page, { stallFirstToken: true });
  await page.evaluate(async () => {
    const f = (window as any).accountTest; await f.account.connect(); f.clock.mono += 1000; f.polling = f.account.poll();
  });
  await expect.poll(() => page.evaluate(() => (window as any).accountTest.counts.token)).toBe(1);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest; f.account.setForeground(false);
    const stopped = await f.polling, observed = f.account.observe();
    const away = { result: stopped, challenge: !!observed.challenge, state: observed.state };
    f.account.setForeground(true); f.clock.mono += 1000; f.clock.wall += 1000;
    return { away, back: await f.account.poll(), polls: f.counts.token };
  });
  expect(result).toEqual({ away: { result: 'waiting', challenge: true, state: 'challenge' }, back: 'authorized', polls: 2 });
});

test('a validation the app\'s departure stops is repeated with the granted token, never polling again', async ({ page }) => {
  await fixture(page, { stallFirstValidate: true });
  await page.evaluate(async () => {
    const f = (window as any).accountTest; await f.account.connect(); f.clock.mono += 1000; f.clock.wall += 1000; f.polling = f.account.poll();
  });
  await expect.poll(() => page.evaluate(() => (window as any).accountTest.counts.validate)).toBe(1);
  await page.evaluate(() => (window as any).accountTest.account.setForeground(false));
  await expect.poll(() => page.evaluate(() => (window as any).accountTest.account.observe().progress)).toEqual({ kind: 'paused' });
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest; f.account.setForeground(true);
    return { polled: await f.polling, polls: f.counts.token, validations: f.counts.validate, current: f.account.current() };
  });
  expect(result).toEqual({ polled: 'authorized', polls: 1, validations: 2, current: true });
});

// Android's TwitchLocalVideoImportCatalog (#1492): an instance that is not
// the app's to read shows the shared core's denied tab, one titled "All",
// with no Following, History or child lists.
test('a Twitch instance that is no longer the app\'s shows the core\'s denied tab, as on Android', async ({ page }) => {
  await fixture(page);
  await page.evaluate(async () => {
    const f = (window as any).accountTest, { BrowserAppAccounts } = await import('/harness/src/app-accounts.ts'),
      { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts'), { defaultAppConfig } = await import('/harness/src/app-config.ts');
    await f.account.dispose();
    f.manager = new BrowserAppAccounts({ createAccount: (id, store) => { const account = new TwitchAppAccount(id, { ...f.options, store }); f.peers.push(account); return account; } });
    f.provider = { ...(await defaultAppConfig()).providers[1], id: f.id, routes: ['system'] }; f.manager.sync([f.provider]);
  });
  const tabs = () => page.evaluate(() => {
    const f = (window as any).accountTest, caps = f.manager.catalog(f.provider);
    return caps && { browse: caps.browse.title, collections: caps.collections.map((c: { title: string }) => c.title), initial: caps.initial, children: caps.children.length };
  });
  await expect.poll(tabs).toEqual({ browse: 'Live channels', collections: ['Following', 'History', 'Continue watching'], initial: 'following', children: 1 });
  await page.evaluate(() => (window as any).accountTest.manager.sync([]));
  expect(await tabs()).toEqual({ browse: 'All', collections: [], initial: 'live', children: 0 });
  await page.evaluate(() => { const f = (window as any).accountTest; f.manager.sync([f.provider]); });
  expect(await tabs()).toEqual({ browse: 'Live channels', collections: ['Following', 'History', 'Continue watching'], initial: 'following', children: 1 });
});

test('leaving the page pauses a pending sign-in instead of cancelling it', async ({ page }) => {
  await fixture(page);
  await page.evaluate(async () => {
    const f = (window as any).accountTest, { BrowserAppAccounts } = await import('/harness/src/app-accounts.ts'),
      { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts'), { defaultAppConfig } = await import('/harness/src/app-config.ts');
    await f.account.dispose();
    f.manager = new BrowserAppAccounts({ createAccount: (id, store) => { const account = new TwitchAppAccount(id, { ...f.options, store }); f.peers.push(account); return account; } });
    f.provider = { ...(await defaultAppConfig()).providers[1], id: f.id, routes: ['system'] }; f.manager.sync([f.provider]);
  });
  await expect.poll(() => page.evaluate(() => { const f = (window as any).accountTest; return f.manager.observe(f.provider).busy; })).toBe(false);
  const away = await page.evaluate(async () => {
    const f = (window as any).accountTest; await f.manager.connect(f.provider);
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    f.clock.mono += 1000; f.clock.wall += 1000;
    return { result: await f.peers[0].poll(), challenge: !!f.peers[0].observe().challenge, progress: f.peers[0].observe().progress, polls: f.counts.token };
  });
  expect(away).toEqual({ result: 'waiting', challenge: true, progress: { kind: 'paused' }, polls: 0 });
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await expect.poll(() => page.evaluate(() => (window as any).accountTest.peers[0].current())).toBe(true);
  expect(await page.evaluate(() => (window as any).accountTest.counts.token)).toBe(1);
});

test('poll answers follow Twitch\'s error and message codes as on Android', async ({ page }) => {
  for (const [body, result] of [[{ message: 'authorization_pending' }, 'pending'], [{ error: 'authorization_pending', message: 'Bad Request' }, 'pending'],
    [{ error: 'slow_down' }, 'slow-down'], [{ error: 'access_denied' }, 'denied'], [{ message: 'expired_token' }, 'expired'],
    [{ error: 'unknown_error', message: 'authorization_pending' }, 'failed'], [{ error: 'authorization_pending', message: 'slow_down' }, 'failed'],
    [{ message: 'invalid device code' }, 'failed'], [{}, 'failed']] as const) {
    await fixture(page, { pollBody: body });
    const answer = await page.evaluate(async () => {
      const f = (window as any).accountTest; await f.account.connect(); f.clock.mono += 1000; return f.account.poll();
    });
    expect(answer, JSON.stringify(body)).toBe(result);
    await page.evaluate(() => (window as any).accountTest.account.dispose());
  }
});

// The core's InvalidCode is Android's INVALID_CODE, with its own reason
// rather than an invalid response.
test('a rejected device code fails with the invalid-code reason', async ({ page }) => {
  for (const body of [{ error: 'invalid_device_code' }, { message: 'invalid device code' }]) {
    await fixture(page, { pollBody: body });
    const result = await page.evaluate(async () => {
      const f = (window as any).accountTest; await f.account.connect(); f.clock.mono += 1000;
      return { answer: await f.account.poll(), reason: f.account.observe().reason };
    });
    expect(result, JSON.stringify(body)).toEqual({ answer: 'failed', reason: 'invalid-code' });
    await page.evaluate(() => (window as any).accountTest.account.dispose());
  }
});

// A Connect that ends without a grant has the shared core's sign-in failure,
// as Android classifies it (#1240).
test('a failed sign-in has Android\'s classification', async ({ page }) => {
  await fixture(page, { deviceStatus: 503 });
  const refused = await page.evaluate(async () => {
    const f = (window as any).accountTest; const answer = await f.account.connect(); return { answer, ended: f.account.observe().signInFailure };
  });
  expect(refused).toEqual({ answer: 'failed', ended: { kind: 'auth', failure: 'rejected' } });
  await page.evaluate(() => (window as any).accountTest.account.dispose());
  for (const [body, ended] of [[{ error: 'access_denied' }, { kind: 'denied' }], [{ message: 'expired_token' }, { kind: 'activationExpired' }],
    [{ error: 'invalid_device_code' }, { kind: 'invalidCode' }], [{ error: 'unknown_error' }, { kind: 'auth', failure: 'rejected' }],
    [{ error: 'authorization_pending', message: 'slow_down' }, { kind: 'auth', failure: 'invalidResponse' }]] as const) {
    await fixture(page, { pollBody: body });
    const result = await page.evaluate(async () => {
      const f = (window as any).accountTest; await f.account.connect(); f.clock.mono += 1000; await f.account.poll();
      return f.account.observe().signInFailure;
    });
    expect(result, JSON.stringify(body)).toEqual(ended);
    await page.evaluate(() => (window as any).accountTest.account.dispose());
  }
  // Only a 200 or 400 answer's body is read, as on Android
  // (twitch_oauth_reads_body, #1491): another status is Twitch's refusal,
  // whatever its body.
  for (const status of [429, 500, 503]) {
    await fixture(page, { pollStatus: status });
    const result = await page.evaluate(async () => {
      const f = (window as any).accountTest; await f.account.connect(); f.clock.mono += 1000;
      return { answer: await f.account.poll(), ended: f.account.observe().signInFailure };
    });
    expect(result, String(status)).toEqual({ answer: 'failed', ended: { kind: 'auth', failure: 'rejected' } });
    await page.evaluate(() => (window as any).accountTest.account.dispose());
  }
  await fixture(page, { pollBody: { error: 'access_denied' } });
  const cleared = await page.evaluate(async () => {
    const f = (window as any).accountTest; await f.account.connect(); f.clock.mono += 1000; await f.account.poll();
    await f.account.connect(); return f.account.observe().signInFailure ?? null;
  });
  expect(cleared).toBeNull();
  await page.evaluate(() => (window as any).accountTest.account.dispose());
  // A new token's validation reads any status but 200 as Twitch's refusal,
  // as Android's sign-in does (#1491).
  await fixture(page, { validationStatus: 503 });
  const unavailable = await page.evaluate(async () => {
    const f = (window as any).accountTest; await f.account.connect(); f.clock.mono += 1000;
    return { answer: await f.account.poll(), ended: f.account.observe().signInFailure };
  });
  expect(unavailable).toEqual({ answer: 'failed', ended: { kind: 'auth', failure: 'rejected' } });
});

test('a failed sign-in shows the core\'s two lines, as Android does', async ({ page }) => {
  await fixture(page, { deviceStatus: 503 });
  const view = await page.evaluate(async () => {
    const f = (window as any).accountTest, { BrowserAppAccounts } = await import('/harness/src/app-accounts.ts'),
      { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts'), { defaultAppConfig } = await import('/harness/src/app-config.ts');
    await f.account.dispose();
    const route = crypto.randomUUID(), current = { route, name: { kind: 'imported', title: 'Japan' } };
    const routes = { runsSavedRoutes: true, configured: (provider: { routes: string[] }) => provider.routes.length > 0, name: () => 'Japan',
      current: () => current, walk: () => undefined, subscribe: () => () => {}, evidence: async () => undefined, advance: async () => true,
      ready: async () => true, admission: () => ({ admit: async () => true, close() {} }) };
    const manager = new BrowserAppAccounts({ routes, createAccount: (id: string, store: unknown, wrap?: (transport: typeof fetch) => typeof fetch) =>
      new TwitchAppAccount(id, { ...f.options, store, fetch: wrap ? wrap(f.options.fetch) : f.options.fetch }) });
    const provider = { ...(await defaultAppConfig()).providers[1], id: f.id, routes: [route] };
    manager.sync([provider]);
    for (let wait = 0; wait < 50 && manager.observe(provider)?.busy; wait++) await new Promise(resolve => setTimeout(resolve, 20));
    await manager.connect(provider).catch(() => {});
    const { status, progress, message } = manager.observe(provider)!; manager.sync([]); return { status, progress, message };
  });
  // Android's section (#1244): the status stays the saved account's; the
  // failure's two lines follow the actions.
  expect(view).toEqual({ status: 'No saved Twitch account.', progress: 'Twitch authorization could not be accepted. Reconnect to retry.',
    message: 'Twitch rejected the authorization request. Reconnect to try again.' });
});

test('the account section shows Android\'s status, progress and message lines', async ({ page }) => {
  await fixture(page);
  const views = await page.evaluate(async () => {
    const f = (window as any).accountTest, { BrowserAppAccounts } = await import('/harness/src/app-accounts.ts'),
      { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts'), { defaultAppConfig } = await import('/harness/src/app-config.ts');
    await f.account.dispose();
    const route = crypto.randomUUID(), current = { route, name: { kind: 'imported', title: 'Japan' } };
    const routes = { runsSavedRoutes: true, configured: (provider: { routes: string[] }) => provider.routes.length > 0, name: () => 'Japan',
      current: () => current, walk: () => undefined, subscribe: () => () => {}, evidence: async () => undefined, advance: async () => true,
      ready: async () => true, admission: () => ({ admit: async () => true, close() {} }) };
    const manager = new BrowserAppAccounts({ routes, createAccount: (id: string, store: unknown, wrap?: (transport: typeof fetch) => typeof fetch) =>
      new TwitchAppAccount(id, { ...f.options, store, fetch: wrap ? wrap(f.options.fetch) : f.options.fetch }) });
    const provider = { ...(await defaultAppConfig()).providers[1], id: f.id, routes: [route] };
    const view = () => { const { status, progress, message } = manager.observe(provider)!; return { status, progress, message }; };
    manager.sync([provider]);
    for (let wait = 0; wait < 50 && manager.observe(provider)?.busy; wait++) await new Promise(resolve => setTimeout(resolve, 20));
    const idle = view();
    await manager.connect(provider); const waiting = view();
    manager.cancel(provider); await new Promise(resolve => setTimeout(resolve, 100));
    const cancelled = view();
    await manager.connect(provider); f.clock.mono += 1000; await (manager as any).entries.get(f.id).account.poll();
    const connected = view();
    await manager.forget(provider); const forgotten = view();
    manager.sync([]); return { idle, waiting, cancelled, connected, forgotten };
  });
  expect(views).toEqual({
    idle: { status: 'No saved Twitch account.' },
    waiting: { status: 'No saved Twitch account.', progress: 'Waiting for Twitch approval.' },
    cancelled: { status: 'No saved Twitch account.', progress: 'Twitch action cancelled.' },
    connected: { status: 'Twitch account validated for this foreground session.', progress: 'Twitch authorization validated.' },
    forgotten: { status: 'No saved Twitch account.', progress: 'Twitch authorization validated.', message: 'Twitch account forgotten on this device.' },
  });
});

// Android's 10-second connect and 15-second read timeouts and 30-second
// request budget, from the core's policy. A fetch cannot tell connecting
// from waiting, so Twitch's answer may take both timeouts together.
test('Twitch\'s authorization requests wait 25 seconds for an answer rather than 10', async ({ page }) => {
  await page.clock.install();
  await fixture(page); await connect(page);
  await page.evaluate(() => { const f = (window as any).accountTest; f.flags.stallValidate = true;
    f.checking = f.account.check().then((result: string) => { f.checked = { result, observed: f.account.observe() }; }); });
  await page.clock.runFor(24_000);
  expect(await page.evaluate(() => (window as any).accountTest.checked)).toBeUndefined();
  await page.clock.runFor(1_100);
  await page.evaluate(() => (window as any).accountTest.checking);
  expect(await page.evaluate(() => (window as any).accountTest.checked)).toMatchObject({ result: 'failed', observed: { reason: 'network', hasSavedGrant: true } });
});

test('a disposed controller cannot forget or request under a remembered account', async ({ page }) => {
  await fixture(page); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest; await f.account.dispose(); const forgotten = await f.account.forget(); let refused = false;
    try { await f.account.request('https://api.twitch.tv/helix/users?id=12345'); } catch { refused = true; }
    return { forgotten, refused, current: f.account.current(), id: f.account.userId(), saved: !!(await f.record()).grant, revoke: f.counts.revoke, api: f.counts.api };
  });
  expect(result).toEqual({ forgotten: 'unconfirmed', refused: true, current: false, id: undefined, saved: true, revoke: 0, api: 0 });
});

test('local-only Forget clears saved authority without making any transport request', async ({ page }) => {
  await fixture(page); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, before = { ...f.counts };
    const outcome = await f.account.forget({ localOnly: true }), stored = await f.record();
    let refused = false; try { await f.account.request('https://api.twitch.tv/helix/users?id=12345'); } catch { refused = true; }
    const second = await f.account.forget({ localOnly: true });
    return { outcome, second, tombstone: stored.grant === null, refused, current: f.account.current(), invalidated: f.invalidations,
      unchanged: JSON.stringify(before) === JSON.stringify(f.counts), observed: f.account.observe() };
  });
  expect(result).toMatchObject({ outcome: 'unconfirmed', second: 'no-grant-held', tombstone: true, refused: true, current: false, invalidated: 1,
    unchanged: true, observed: { state: 'disconnected', connected: false, hasSavedGrant: false } });
});

test('local-only Forget strengthens a pending Forget and captures a late grant without validation, adoption or revocation', async ({ page }) => {
  await fixture(page, { holdToken: true });
  await page.evaluate(async () => {
    const f = (window as any).accountTest; await f.account.connect(); f.clock.mono += 1000; f.clock.wall += 1000; f.polling = f.account.poll();
  });
  await expect.poll(() => page.evaluate(() => typeof (window as any).accountTest.gates.token)).toBe('function');
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, first = f.account.forget(), forgetting = f.account.forget({ localOnly: true });
    const beforeRelease = f.account.current(); f.gates.token();
    return { outcome: await forgetting, polling: await f.polling, joined: first === forgetting, beforeRelease, current: f.account.current(),
      tombstone: (await f.record()).grant === null, counts: f.counts, observed: f.account.observe() };
  });
  // The poll Forget ended is cancelled; the token it was issued is left
  // unrevoked, which Forget reports (#1245).
  expect(result).toMatchObject({ outcome: 'unconfirmed', polling: 'cancelled', joined: true, beforeRelease: false, current: false, tombstone: true,
    counts: { token: 1, validate: 0, revoke: 0 }, observed: { hasSavedGrant: false, reason: 'cleanup-unconfirmed' } });
});

// A Reconnect marker left by a validation Twitch rejected keeps the old
// access token for revocation (decision Q4).
test('local-only Forget clears reconnect cleanup records without retrying either remote revocation', async ({ page }) => {
  await fixture(page); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest; f.flags.validationStatus = 400;
    await f.account.check(); f.flags.validationStatus = 200;
    const prior = await f.record(), before = { ...f.counts }, outcome = await f.account.forget({ localOnly: true });
    return { hadRetiring: !!prior.grant.retiringAccessToken, outcome, unchanged: JSON.stringify(before) === JSON.stringify(f.counts),
      tombstone: (await f.record()).grant === null, current: f.account.current() };
  });
  expect(result).toEqual({ hadRetiring: true, outcome: 'unconfirmed', unchanged: true, tombstone: true, current: false });
});

test('local-only Forget tombstone refuses a peer validation that finishes after clearing', async ({ page }) => {
  await fixture(page); await connect(page);
  await page.evaluate(async () => {
    const f = (window as any).accountTest, { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts');
    const peer = new TwitchAppAccount(f.id, f.options); f.peers.push(peer); f.flags.holdValidate = true; f.peerWork = peer.restore();
  });
  await expect.poll(() => page.evaluate(() => typeof (window as any).accountTest.gates.validate)).toBe('function');
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, outcome = await f.account.forget({ localOnly: true }); f.gates.validate();
    return { outcome, peer: await f.peerWork, peerCurrent: f.peers[0].current(), tombstone: (await f.record()).grant === null, revoked: f.counts.revoke };
  });
  expect(result).toMatchObject({ outcome: 'unconfirmed', peerCurrent: false, tombstone: true, revoked: 0 });
  // Peer notification may abort validation before its final CAS refuses it.
  expect(['failed', 'cancelled']).toContain(result.peer);
});

test('private store closes its channel after the last listener and reopens only for subscriptions or one-shot notification', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const Original = window.BroadcastChannel, open = new Set<BroadcastChannel>();
    let created = 0, closed = 0, posts = 0;
    class OwnedChannel extends Original {
      constructor(name: string) { super(name); created++; open.add(this); }
      close() { if (open.delete(this)) closed++; super.close(); }
      postMessage(value: unknown) { posts++; super.postMessage(value); }
    }
    window.BroadcastChannel = OwnedChannel;
    try {
      const { TwitchAppAccountStore } = await import('/harness/src/twitch-app-account-store.ts');
      // The app loads the model before it builds anything.
      await (await import('/harness/src/app-model-loader.ts')).loadAppModel();
      const store = new TwitchAppAccountStore(), peer = new TwitchAppAccountStore(), id = crypto.randomUUID();
      const initial = open.size, first = store.subscribe(id, () => {}), second = store.subscribe(crypto.randomUUID(), () => {});
      const subscribed = open.size; first(); const oneLeft = open.size; second(); second(); const released = open.size;
      const again = store.subscribe(id, () => {}), reopened = open.size; again();
      let received = 0; const offPeer = peer.subscribe(id, () => { received++; });
      await store.clear(id);
      await new Promise<void>((resolve, reject) => {
        const deadline = performance.now() + 2000;
        const check = () => { if (received) resolve(); else if (performance.now() >= deadline) reject(Error('Owned notification timeout')); else setTimeout(check, 5); }; check();
      });
      const afterWrite = open.size; offPeer();
      return { initial, subscribed, oneLeft, released, reopened, received, afterWrite, final: open.size, created, closed, posts };
    } finally { for (const channel of open) channel.close(); window.BroadcastChannel = Original; }
  });
  expect(result).toEqual({ initial: 0, subscribed: 1, oneLeft: 1, released: 0, reopened: 1, received: 1, afterWrite: 1, final: 0, created: 4, closed: 4, posts: 1 });
});

test('local inspection reads known and expired saved grants without transport or playback authority', async ({ page }) => {
  for (const expired of [false, true]) {
    await fixture(page); await connect(page);
    const result = await page.evaluate(async expired => {
      const f = (window as any).accountTest, { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts');
      await f.account.dispose();
      if (expired) { f.clock.wall += 3600001; f.clock.mono += 3600001; }
      const before = { ...f.counts }; f.account = new TwitchAppAccount(f.id, f.options);
      const outcome = await f.account.readLocal(), observed = f.account.observe();
      const forgotten = await f.account.forget({ localOnly: true });
      return { outcome, observed, forgotten, current: f.account.current(), id: f.account.userId(),
        noTransport: JSON.stringify(before) === JSON.stringify(f.counts), tombstone: (await f.record()).grant === null };
    }, expired);
    expect(result).toEqual({ outcome: 'disconnected', observed: { state: 'disconnected', connected: false, hasSavedGrant: true, accountState: 'unverified', read: true },
      forgotten: 'unconfirmed', current: false, id: undefined, noTransport: true, tombstone: true });
  }
});

test('local inspection reports corrupt private state without claiming a grant or connection and permits explicit clearing', async ({ page }) => {
  await fixture(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest; await f.account.dispose();
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('tachiai-twitch-accounts', 1); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(Error('Owned database'));
    });
    try { await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('accounts', 'readwrite');
      tx.objectStore('accounts').put({ schema: 1, instanceId: f.id, revision: crypto.randomUUID(), grant: { malformed: true } }, f.id);
      tx.oncomplete = () => resolve(); tx.onerror = tx.onabort = () => reject(Error('Owned corrupt fixture'));
    }); } finally { db.close(); }
    const { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts'); f.account = new TwitchAppAccount(f.id, f.options);
    const restored = await f.account.restore(), restoredObservation = f.account.observe();
    const outcome = await f.account.readLocal(), observed = f.account.observe(), forgotten = await f.account.forget({ localOnly: true });
    return { restored, restoredObservation, outcome, observed, forgotten, after: f.account.observe(), tombstone: (await f.record()).grant === null, counts: f.counts };
  });
  expect(result).toMatchObject({ restored: 'failed', restoredObservation: { connected: false, hasSavedGrant: false, localRecordUncertain: true, reason: 'storage-failed' },
    outcome: 'failed', observed: { state: 'failed', connected: false, hasSavedGrant: false, localRecordUncertain: true, reason: 'storage-failed' },
    forgotten: 'unconfirmed', after: { state: 'disconnected', connected: false, hasSavedGrant: false, reason: 'cleanup-unconfirmed' },
    tombstone: true, counts: { device: 0, token: 0, validate: 0, revoke: 0, api: 0 } });
  expect(result.after).not.toHaveProperty('localRecordUncertain');
});

test('a local read completing after Forget cannot republish the cleared saved identity', async ({ page }) => {
  await fixture(page); await connect(page);
  await page.evaluate(async () => {
    const f = (window as any).accountTest, { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts');
    await f.account.dispose(); const saved = await f.record();
    const heldStore = { read: () => new Promise(resolve => { f.gates.local = () => resolve(saved); }),
      replace: f.store.replace.bind(f.store), clear: f.store.clear.bind(f.store), subscribe: f.store.subscribe.bind(f.store) };
    f.account = new TwitchAppAccount(f.id, { ...f.options, store: heldStore }); f.reading = f.account.readLocal();
  });
  await expect.poll(() => page.evaluate(() => typeof (window as any).accountTest.gates.local)).toBe('function');
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, forgetting = f.account.forget({ localOnly: true }); f.gates.local();
    return { read: await f.reading, forgotten: await forgetting, observed: f.account.observe(), tombstone: (await f.record()).grant === null, revoked: f.counts.revoke };
  });
  expect(result).toMatchObject({ read: 'cancelled', forgotten: 'unconfirmed', observed: { connected: false, hasSavedGrant: false }, tombstone: true, revoked: 0 });
});

test('an unavailable-route manager exposes local Forget while saved authority stays disconnected', async ({ page }) => {
  await fixture(page); await connect(page);
  await page.evaluate(async () => {
    const f = (window as any).accountTest, { BrowserAppAccounts } = await import('/harness/src/app-accounts.ts'),
      { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts'), { defaultAppConfig } = await import('/harness/src/app-config.ts');
    await f.account.dispose(); f.before = { ...f.counts };
    f.manager = new BrowserAppAccounts({ createAccount: (id, store) => { const account = new TwitchAppAccount(id, { ...f.options, store }); f.peers.push(account); return account; } });
    f.provider = { ...(await defaultAppConfig()).providers[1], id: f.id, routes: [crypto.randomUUID()] }; f.manager.sync([f.provider]);
  });
  await expect.poll(() => page.evaluate(() => { const f = (window as any).accountTest; return f.manager.observe(f.provider).canForget; })).toBe(true);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, observed = f.manager.observe(f.provider); await f.manager.forget(f.provider);
    const after = f.manager.observe(f.provider); f.manager.sync([]);
    return { observed, after, noTransport: JSON.stringify(f.before) === JSON.stringify(f.counts), tombstone: (await f.record()).grant === null };
  });
  expect(result).toMatchObject({ observed: { connected: false, saved: true, canForget: true }, after: { connected: false, saved: false, canForget: false }, noTransport: true, tombstone: true });
});

test('the desktop app runs a routed instance\'s account over its saved route only; a browser still refuses that route', async ({ page }) => {
  await fixture(page); await connect(page);
  await page.evaluate(async () => {
    const f = (window as any).accountTest, { BrowserAppAccounts } = await import('/harness/src/app-accounts.ts'),
      { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts'), { defaultAppConfig } = await import('/harness/src/app-config.ts');
    await f.account.dispose();
    // Each provider request records whether the desktop route was ready when it was sent.
    const transport = f.options.fetch, route = crypto.randomUUID();
    f.sent = []; f.routeReady = true; f.readies = []; f.current = { route, name: { kind: 'imported', title: 'Japan' } };
    f.listeners = new Set(); f.advanced = [];
    f.options.fetch = async (input: string, init: RequestInit) => {
      f.sent.push(new URL(input).pathname + ' ' + f.routeReady); if (f.unreachable) throw new TypeError('Failed to fetch'); return transport(input, init);
    };
    // The route engine in main: the instance's route carries Twitch, and
    // each request is admitted over it first.
    f.routes = { runsSavedRoutes: true, configured: (provider: { routes: string[] }) => provider.routes.length > 0, name: (id: string) => id === route ? 'Japan' : undefined,
      current: () => f.current, walk: () => f.walk, subscribe: (listener: () => void) => { f.listeners.add(listener); return () => f.listeners.delete(listener); },
      evidence: async () => f.evidence, advance: async (...args: unknown[]) => { f.advanced.push(args); return true; },
      ready: async (service: string) => { f.readies.push(service + ' ready'); return f.routeReady; },
      admission: (instanceId: string, service: string) => ({ admit: async () => { f.readies.push(service + ' ' + (instanceId === f.id)); return f.routeReady; }, close() {} }) };
    const create = (routed: boolean) => (id: string, store: unknown, wrap?: (transport: typeof fetch) => typeof fetch) => {
      if (routed !== !!wrap) throw Error('Unexpected transport');
      const account = new TwitchAppAccount(id, { ...f.options, store, fetch: wrap ? wrap(f.options.fetch) : f.options.fetch }); f.peers.push(account); return account;
    };
    f.manager = new BrowserAppAccounts({ createAccount: create(true), routes: f.routes });
    f.browser = new BrowserAppAccounts({ createAccount: create(false) });
    f.provider = { ...(await defaultAppConfig()).providers[1], id: f.id, routes: [route, 'system'] };
    f.manager.sync([f.provider]);
  });
  await expect.poll(() => page.evaluate(() => { const f = (window as any).accountTest; return f.manager.observe(f.provider).connected; })).toBe(true);
  const connected = await page.evaluate(() => { const f = (window as any).accountTest;
    return { view: f.manager.observe(f.provider), connection: f.manager.connectionStatus(f.provider), discover: f.manager.canDiscover(f.provider),
      admitted: f.manager.get(f.id) !== undefined, sent: [...f.sent], readies: [...f.readies] }; });
  expect(connected).toMatchObject({ view: { status: 'Twitch account validated for this foreground session.', busy: false, connected: true, saved: true },
    connection: 'Using Japan', discover: true, admitted: true, sent: ['/oauth2/validate true'] });
  // The route is awaited before the first check, and each request is admitted over it.
  expect(connected.readies.slice(0, 2)).toEqual(['twitch ready', 'twitch true']);
  expect(new Set(connected.readies)).toEqual(new Set(['twitch ready', 'twitch true']));
  // Discovery and lookup go through the account, so over the route as well.
  const lookup = await page.evaluate(async () => { const f = (window as any).accountTest; f.sent.length = 0;
    await f.manager.lookup(f.provider, 'https://www.twitch.tv/owned_account', new AbortController().signal).catch(() => {}); return [...f.sent]; });
  expect(lookup.length).toBeGreaterThan(0);
  expect(lookup.every(entry => entry.endsWith(' true'))).toBe(true);
  // While the route is not ready nothing is sent at all: no System network fallback.
  const down = await page.evaluate(async () => {
    const f = (window as any).accountTest; f.routeReady = false; f.sent.length = 0; const before = { ...f.counts };
    const checked = await f.peers[0].check(); const view = f.manager.observe(f.provider);
    let lookup = 'sent'; try { await f.manager.lookup(f.provider, 'https://www.twitch.tv/owned_account', new AbortController().signal); } catch { lookup = 'refused'; }
    await f.manager.connect(f.provider).catch(() => {});
    return { checked, view, lookup, sent: [...f.sent], untouched: JSON.stringify(before) === JSON.stringify(f.counts),
      connection: f.manager.connectionStatus(f.provider), discover: f.manager.canDiscover(f.provider) };
  });
  expect(down).toMatchObject({ checked: 'failed', view: { status: 'Twitch account unavailable temporarily. Check the saved route and retry.',
    message: 'Twitch authorization could not be checked. Check the saved route and retry.', connected: false, saved: true },
    lookup: 'refused', sent: [], untouched: true, connection: 'Connection stopped', discover: false });
  // On desktop a check whose request failed with route-unavailability
  // evidence walks on to the next route, then checks again over it.
  const moved = await page.evaluate(async () => {
    const f = (window as any).accountTest; f.routeReady = true; f.unreachable = true;
    f.evidence = { failure: 'dns', phase: 'dns', localCancellation: false };
    const checked = await f.peers[0].check();
    for (let i = 0; i < 100 && !f.advanced.length; i++) await new Promise(resolve => setTimeout(resolve, 20));
    const lines = [f.manager.connectionStatus(f.provider)];
    f.walk = { instanceId: f.id, status: { kind: 'trying', ordinal: 2, count: 2, route: { kind: 'systemNetwork' } }, progress: 1000 };
    lines.push(f.manager.connectionStatus(f.provider));
    f.unreachable = false; f.current = { route: 'system', name: { kind: 'systemNetwork' } };
    f.walk = { instanceId: f.id, status: { kind: 'using', route: { kind: 'systemNetwork' } }, progress: 1001 };
    for (const listener of f.listeners) listener();
    for (let i = 0; i < 100 && f.manager.connectionStatus(f.provider) !== 'Using System network'; i++) await new Promise(resolve => setTimeout(resolve, 20));
    lines.push(f.manager.connectionStatus(f.provider));
    f.current = { route: f.provider.routes[0], name: { kind: 'imported', title: 'Japan' } }; f.walk = undefined; f.evidence = undefined;
    return { checked, advanced: [...f.advanced], lines };
  });
  expect(moved).toEqual({ checked: 'failed', advanced: [[await page.evaluate(() => (window as any).accountTest.id), 'twitch', 1]],
    lines: ['Trying 1 of 2 · Japan', 'Trying 2 of 2 · System network', 'Using System network'] });
  // A browser has no route transport: with only a saved route it keeps its
  // message and sends nothing, and its walk finds no route it can run.
  const browser = await page.evaluate(async () => {
    const f = (window as any).accountTest, provider = { ...f.provider, routes: [f.provider.routes[0]] }; f.sent.length = 0; f.browser.sync([provider]);
    await new Promise(resolve => setTimeout(resolve, 50));
    const value = { view: f.browser.observe(provider), admitted: f.browser.get(f.id) !== undefined, sent: [...f.sent], connection: f.browser.connectionStatus(provider) };
    f.browser.suspend(); return value;
  });
  expect(browser).toMatchObject({ view: { status: 'Saved route unavailable. Catalog access is blocked; local Forget remains available.', busy: true, connected: false },
    admitted: false, sent: [], connection: 'All configured routes failed' });
  // Forget revokes over the route once it is ready again.
  const forgotten = await page.evaluate(async () => {
    const f = (window as any).accountTest; f.routeReady = true; f.sent.length = 0;
    await f.manager.forget(f.provider); return { sent: [...f.sent], revoked: f.revoked.length, tombstone: (await f.record()).grant === null };
  });
  expect(forgotten).toEqual({ sent: ['/oauth2/revoke true'], revoked: 1, tombstone: true });
  // Android's read-only validation holds the route for sign-in without a
  // saved grant. While no route carries Twitch, Connection shows the
  // engine's walk: its own instance's progress, and its end for every instance.
  const walks = await page.evaluate(() => {
    const f = (window as any).accountTest, other = { ...f.provider, id: crypto.randomUUID() }, japan = { kind: 'imported', title: 'Japan' };
    const lines = [f.manager.connectionStatus(f.provider)];
    f.current = undefined; lines.push(f.manager.connectionStatus(f.provider));
    f.walk = { instanceId: f.id, status: { kind: 'trying', ordinal: 2, count: 2, route: japan } };
    lines.push(f.manager.connectionStatus(f.provider), f.manager.connectionStatus(other));
    f.walk = { instanceId: f.id, status: { kind: 'allFailed' } };
    lines.push(f.manager.connectionStatus(f.provider), f.manager.connectionStatus(other));
    return lines;
  });
  expect(walks).toEqual(['Using Japan · sign-in', 'Waiting for route', 'Trying 2 of 2 · Japan', 'Waiting for route',
    'All configured routes failed', 'All configured routes failed']);
});

test('the desktop app asks for a route for an instance without one', async ({ page }) => {
  await fixture(page);
  const view = await page.evaluate(async () => {
    const f = (window as any).accountTest, { BrowserAppAccounts } = await import('/harness/src/app-accounts.ts'),
      { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts'), { defaultAppConfig } = await import('/harness/src/app-config.ts');
    const manager = new BrowserAppAccounts({ routes: { runsSavedRoutes: true, configured: provider => provider.routes.length > 0, current: () => undefined,
      ready: async () => true, admission: () => ({ admit: async () => true, close() {} }), subscribe: () => () => {} } as any, createAccount: (id, store, wrap) => {
      if (wrap) throw Error('Unexpected route'); const account = new TwitchAppAccount(id, { ...f.options, store }); f.peers.push(account); return account;
    } }), provider = { ...(await defaultAppConfig()).providers[1], id: f.id, routes: [] };
    manager.sync([provider]); await new Promise(resolve => setTimeout(resolve, 50));
    const value = { view: manager.observe(provider), admitted: manager.get(f.id) !== undefined, counts: { ...f.counts } }; manager.suspend(); return value;
  });
  expect(view).toMatchObject({ view: { status: 'Saved route unavailable. Catalog access is blocked; local Forget remains available.', connected: false }, admitted: false,
    counts: { device: 0, token: 0, validate: 0, revoke: 0, api: 0 } });
});

test('the desktop app sends a System network instance\'s requests only once main admits them over its route', async ({ page }) => {
  await fixture(page); await connect(page);
  await page.evaluate(async () => {
    const f = (window as any).accountTest, { BrowserAppAccounts } = await import('/harness/src/app-accounts.ts'),
      { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts'), { defaultAppConfig } = await import('/harness/src/app-config.ts');
    await f.account.dispose();
    const transport = f.options.fetch;
    f.sent = []; f.readies = []; f.waiting = []; f.held = false;
    f.options.fetch = async (input: string, init: RequestInit) => { f.sent.push(new URL(input).pathname); return transport(input, init); };
    // While main has not admitted it, a request waits.
    const routes = { runsSavedRoutes: true, configured: (provider: { routes: string[] }) => provider.routes.length > 0, current: () => undefined,
      subscribe: () => () => {}, ready: async () => true,
      admission: (_instanceId: string, service: string) => ({ admit: () => { f.readies.push(service + ' admit');
        return f.held ? new Promise(resolve => f.waiting.push(resolve)) : Promise.resolve(true); }, close() {} }) };
    f.manager = new BrowserAppAccounts({ routes, createAccount: (id: string, store: unknown, wrap?: (transport: typeof fetch) => typeof fetch) => {
      if (!wrap) throw Error('Unexpected transport');
      const account = new TwitchAppAccount(id, { ...f.options, store, fetch: wrap(f.options.fetch) }); f.peers.push(account); return account;
    } });
    f.provider = { ...(await defaultAppConfig()).providers[1], id: f.id, routes: ['system'] };
    f.manager.sync([f.provider]);
  });
  await expect.poll(() => page.evaluate(() => { const f = (window as any).accountTest; return f.manager.observe(f.provider).connected; })).toBe(true);
  expect(new Set(await page.evaluate(() => (window as any).accountTest.readies))).toEqual(new Set(['twitch admit']));
  // Held: a lookup waits and sends nothing, over the held route or any other.
  const held = await page.evaluate(async () => {
    const f = (window as any).accountTest; f.held = true; f.sent.length = 0;
    f.lookup = f.manager.lookup(f.provider, 'https://www.twitch.tv/owned_account', new AbortController().signal).then(() => 'done', () => 'failed');
    await new Promise(resolve => setTimeout(resolve, 200));
    return { sent: [...f.sent], waiting: f.waiting.length };
  });
  expect(held).toEqual({ sent: [], waiting: 1 });
  // Released: it goes out over System network.
  const released = await page.evaluate(async () => {
    const f = (window as any).accountTest; f.held = false; for (const resolve of f.waiting.splice(0)) resolve(true);
    await f.lookup; return [...f.sent];
  });
  expect(released.length).toBeGreaterThan(0);
});

test('deleting a provider forgets its saved account, revoking over its system route', async ({ page }) => {
  await fixture(page); await connect(page);
  await page.evaluate(async () => {
    const f = (window as any).accountTest, { BrowserAppAccounts } = await import('/harness/src/app-accounts.ts'),
      { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts'), { defaultAppConfig } = await import('/harness/src/app-config.ts');
    await f.account.dispose();
    f.manager = new BrowserAppAccounts({ createAccount: (id, store) => { const account = new TwitchAppAccount(id, { ...f.options, store }); f.peers.push(account); return account; } });
    f.provider = { ...(await defaultAppConfig()).providers[1], id: f.id, routes: ['system'] }; f.manager.sync([f.provider]);
  });
  await expect.poll(() => page.evaluate(() => { const f = (window as any).accountTest; return f.manager.observe(f.provider).connected; })).toBe(true);
  await page.evaluate(() => { const f = (window as any).accountTest; f.before = f.counts.revoke; f.manager.sync([]); });
  await expect.poll(() => page.evaluate(async () => { const f = (window as any).accountTest; return (await f.record()).grant; })).toBeNull();
  const result = await page.evaluate(() => { const f = (window as any).accountTest;
    return { revoked: f.counts.revoke - f.before, current: f.peers[0].current(), admitted: f.manager.get(f.id) === undefined }; });
  expect(result).toEqual({ revoked: 1, current: false, admitted: true });
});

test('deleting a provider while its activation is polling saves no late grant', async ({ page }) => {
  await fixture(page, { holdToken: true });
  await page.evaluate(async () => {
    const f = (window as any).accountTest, { BrowserAppAccounts } = await import('/harness/src/app-accounts.ts'),
      { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts'), { defaultAppConfig } = await import('/harness/src/app-config.ts');
    await f.account.dispose();
    f.manager = new BrowserAppAccounts({ createAccount: (id, store) => { const account = new TwitchAppAccount(id, { ...f.options, store }); f.peers.push(account); return account; } });
    f.provider = { ...(await defaultAppConfig()).providers[1], id: f.id, routes: ['system'] }; f.manager.sync([f.provider]);
  });
  await expect.poll(() => page.evaluate(() => { const f = (window as any).accountTest; return f.manager.observe(f.provider).busy; })).toBe(false);
  await page.evaluate(async () => {
    const f = (window as any).accountTest; await f.manager.connect(f.provider); f.clock.mono += 1000; f.clock.wall += 1000; f.polling = f.peers[0].poll();
  });
  await expect.poll(() => page.evaluate(() => typeof (window as any).accountTest.gates.token)).toBe('function');
  // The approved token is in flight when the provider is deleted.
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest; f.manager.sync([]); f.gates.token();
    const polled = await f.polling;
    return { polled, current: f.peers[0].current() };
  });
  expect(result).toEqual({ polled: 'cancelled', current: false });
  await expect.poll(() => page.evaluate(async () => { const f = (window as any).accountTest; return (await f.record())?.grant ?? null; })).toBeNull();
  expect(await page.evaluate(() => (window as any).accountTest.counts.validate)).toBe(0);
});

test('the desktop app\'s store keeps the account behaviour: connect, restore, refresh on expiry and Forget', async ({ page }) => {
  await fixture(page, { desktopStore: true, tokenExpiry: 10 }); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, { TwitchAppAccount } = await import('/harness/src/twitch-app-account.ts');
    const connected = (await f.record()).grant.accessToken;
    await f.account.dispose(); f.account = new TwitchAppAccount(f.id, f.options);
    const restored = await f.account.restore();
    f.clock.wall += 11000; f.clock.mono += 11000;
    const response = await f.account.request('https://api.twitch.tv/helix/users?login=owned_account'), refreshed = (await f.record()).grant;
    const forgotten = await f.account.forget();
    return { connected, restored, status: response.status, refreshed: refreshed.accessToken, marker: 'refreshing' in refreshed, refresh: f.counts.refresh,
      forgotten, saved: (await f.record()).grant, revoked: f.revoked, legacy: (await indexedDB.databases()).map(entry => entry.name) };
  });
  expect(result).toEqual({ connected: 'SYNTHETIC_ACCESS', restored: 'connected', status: 200, refreshed: 'SYNTHETIC_RENEWED', marker: false, refresh: 1,
    forgotten: 'revoked', saved: null, revoked: ['SYNTHETIC_RENEWED'], legacy: [] });
});

test('the viewer\'s periodic re-check reads the saved grant again, as Android\'s checkAuthorization does', async ({ page }) => {
  // The desktop stand-in sends no change notifications, so only the re-check
  // can notice a record replaced elsewhere.
  await fixture(page, { desktopStore: true }); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest, unchanged = await f.account.checkStored(), before = f.invalidations;
    const saved = await f.store.read(f.id); await f.store.replace(f.id, saved.revision, saved.document);
    const notified = f.account.current(), replaced = await f.account.checkStored();
    return { unchanged, before, notified, replaced, after: f.invalidations, reason: f.account.observe().reason, again: await f.account.checkStored() };
  });
  expect(result).toEqual({ unchanged: true, before: 0, notified: true, replaced: false, after: 1, reason: 'stale', again: false });
});

test('an unreadable saved grant on the viewer\'s re-check invalidates the account', async ({ page }) => {
  await fixture(page, { desktopStore: true }); await connect(page);
  const result = await page.evaluate(async () => {
    const f = (window as any).accountTest;
    f.store.read = async () => { throw Error('Twitch account storage unavailable'); };
    return { checked: await f.account.checkStored(), invalidations: f.invalidations, reason: f.account.observe().reason };
  });
  expect(result).toEqual({ checked: false, invalidations: 1, reason: 'storage-failed' });
});
