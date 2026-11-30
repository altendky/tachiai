import { expect, test } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const origin = 'http://127.0.0.1:4211', frameOrigin = 'http://abema.localhost:4211';
const publicDirectory = process.env.TACHIAI_ABEMA_PUBLIC_ASSETS;
test.beforeEach(async ({ page }) => {
  await page.route('**/*', route => [origin, frameOrigin].includes(new URL(route.request().url()).origin) ? route.continue() : route.abort());
  // A served page keeps its loopback address space, so it may frame the
  // provider origin; a page fulfilled by the test would count as public.
  await page.goto('tests/abema-app-test.html');
});

test('strict JSON and measured browser context refuse corruption without invented defaults', async ({ page }) => {
  const checked = await page.evaluate(async () => {
    const { abemaAppJson } = await import('/harness/src/abema-app-json.ts');
    const { captureAbemaAppBrowser, validateAbemaAppBrowser } = await import('/harness/src/abema-app-guest.ts');
    const actual = captureAbemaAppBrowser();
    const bad = ['{"x":1,"x":2}', '[1,]', '{"x":1e999}', '"\\ud800"'];
    const refusedJson = bad.every(text => { try { abemaAppJson(text); return false; } catch { return true; } });
    const refusedContext = [{ ...actual, osLang: '' }, { ...actual, osTimezone: '' }, { ...actual, osLang: 'PRIVATE\nVALUE' },
      { ...actual, osTimezone: 'https://private.invalid' }, { ...actual, extra: true }].every(value => {
      try { validateAbemaAppBrowser(value); return false; } catch { return true; }
    });
    return { refusedJson, refusedContext, measured: actual.osLang === navigator.language &&
      actual.osTimezone === Intl.DateTimeFormat().resolvedOptions().timeZone };
  });
  expect(checked).toEqual({ refusedJson: true, refusedContext: true, measured: true });
});

test('missing or malformed static capability refuses without guest operations or worker creation', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { abemaAppRuntimeAvailable } = await import('/harness/src/abema-app-runtime.ts');
    let requests = 0, selfOnly = true;
    const missing: typeof fetch = async input => { requests++; selfOnly &&= new URL(String(input)).origin === location.origin; return new Response('', { status: 404 }); };
    const malformed: typeof fetch = async input => { requests++; selfOnly &&= new URL(String(input)).origin === location.origin; return Response.json({ schema: 1, pins: [] }); };
    const absent = await abemaAppRuntimeAvailable({ signal: new AbortController().signal, fetch: missing });
    const bad = await abemaAppRuntimeAvailable({ signal: new AbortController().signal, fetch: malformed });
    return { absent, bad, requests, selfOnly, frames: document.querySelectorAll('iframe').length };
  });
  expect(result).toEqual({ absent: false, bad: false, requests: 2, selfOnly: true, frames: 0 });
});

test('independent replay admission binds eligibility, exact stream, token, advertisement and license template', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { ABEMA_APP_REPLAY: id, eligibleAbemaAppReplay, validateAbemaAppSelection } = await import('/harness/src/abema-app-replay.ts');
    const end = Math.floor(Date.now() / 1000) + 600, nonce = 'a'.repeat(32), token = 'OWNED_TOKEN';
    const metadata = { id, playback: { arin: 'OWNED_ARIN' }, label: { free: true }, freeEndAt: end,
      terms: [{ onDemandType: 3, endAt: end }] };
    const browser = { name: 'Chrome', major: '156', os: 'Linux', engine: 'Blink' };
    const manifest = { arin: 'OWNED_MANIFEST', url: 'https://vod-abematv.akamaized.net/program/' + id + '/manifest.mpd?advertised=original%2Bvalue', adInsertion: { mode: 4 } };
    const gateway = { streams: [{ drm: { systemId: '81376844-f976-481e-a84e-cc25d39b0b33', license: {
      urlTemplate: 'https://license.p-c3-e.abema-tv.com/abematv-dash{?t,pt,ct,cid}' } }, manifests: [manifest] }] };
    const selected = { nonce, episodeId: id, arin: 'OWNED_ARIN', expiresAtMs: end * 1000, browser, streamIndex: 0, manifestIndex: 0,
      uri: manifest.url + '&t=' + token + '&enc=clear', licenseUri: 'https://license.p-c3-e.abema-tv.com/abematv-dash?t=' + token + '&ct=program&cid=' + id,
      drm: 'CUSTOM', keySystem: 'CUSTOM', adMode: 'CSAI', gatewayCalls: 1 };
    const eligibility = eligibleAbemaAppReplay(metadata);
    let accepted = false; try { accepted = !!validateAbemaAppSelection(selected, eligibility, nonce, gateway, token, browser); } catch {}
    const refusedMetadata = [{ ...metadata, id: 'foreign' }, { ...metadata, label: { free: false } }, { ...metadata, freeEndAt: 1 },
      { ...metadata, rentalInfo: {} }, { ...metadata, trialWatching: { enabled: true } }, { ...metadata, partnerService: { id: null } },
      { ...metadata, partnerContentViewingAuthorities: ['owned'] }, { ...metadata, terms: [] }].every(value => {
      try { eligibleAbemaAppReplay(value); return false; } catch { return true; }
    });
    const refusedBindings = [{ ...selected, nonce: 'b'.repeat(32) }, { ...selected, arin: 'FOREIGN' }, { ...selected, expiresAtMs: selected.expiresAtMs + 1 },
      { ...selected, streamIndex: 1 }, { ...selected, gatewayCalls: 2 }, { ...selected, drm: 'WIDEVINE', keySystem: 'WIDEVINE' },
      { ...selected, uri: selected.uri + '&t=FOREIGN' }, { ...selected, uri: selected.uri.replace('OWNED_TOKEN', 'FOREIGN') },
      { ...selected, uri: selected.uri.replace('original%2Bvalue', 'changed') }, { ...selected, adMode: 'NONE' },
      { ...selected, licenseUri: selected.licenseUri.replace('OWNED_TOKEN', 'FOREIGN') },
      { ...selected, licenseUri: selected.licenseUri.replace('ct=program', 'ct=channel') },
      { ...selected, browser: { ...browser, major: '1' } }].every(value => {
      try { validateAbemaAppSelection(value, eligibility, nonce, gateway, token, browser); return false; } catch { return true; }
    });
    const duplicate = structuredClone(gateway); duplicate.streams[0].manifests.push(manifest);
    let duplicateRefused = false;
    try { validateAbemaAppSelection(selected, eligibility, nonce, duplicate, token, browser); } catch { duplicateRefused = true; }
    const malformed = structuredClone(gateway); malformed.streams[0].drm.license.urlTemplate += '&foreign=fixed';
    let unknownTemplateRefused = false;
    try { validateAbemaAppSelection(selected, eligibility, nonce, malformed, token, browser); } catch { unknownTemplateRefused = true; }
    return { accepted, refusedMetadata, refusedBindings, duplicateRefused, unknownTemplateRefused };
  });
  expect(result).toEqual({ accepted: true, refusedMetadata: true, refusedBindings: true, duplicateRefused: true, unknownTemplateRefused: true });
});

test.describe('unchanged actual pinned browser factories, with owned transport only', () => {
  test.skip(!publicDirectory, 'Explicit verified public runtime directory is required; no download fallback');
  test.beforeEach(async ({ page }) => {
    const files = new Map(await Promise.all(['application.js', 'support.js', 'utilities.js', 'legacy.js', 'dash.js'].map(async name =>
      [name, await readFile(join(publicDirectory!, name))] as const)));
    await page.route('**/harness/abema-app-runtime/*.js', route => {
      const name = new URL(route.request().url()).pathname.split('/').at(-1)!;
      const body = files.get(name); return body ? route.fulfill({ contentType: 'text/javascript', body }) : route.abort();
    });
  });

  test('static capability verifies all five pins including the unused-by-guest opaque adapter asset', async ({ page }) => {
    const check = () => page.evaluate(async () => {
      const { abemaAppRuntimeAvailable, ABEMA_APP_STATIC_PINS } = await import('/harness/src/abema-app-runtime.ts');
      const native = fetch.bind(window), owned: typeof fetch = (input, options) => String(input).endsWith('/manifest.json') ?
        Promise.resolve(Response.json({ schema: 1, pins: ABEMA_APP_STATIC_PINS.map(([name, size, sha256]) => ({ name, size, sha256 })) })) : native(input, options);
      return abemaAppRuntimeAvailable({ signal: new AbortController().signal, fetch: owned });
    });
    expect(await check()).toBe(true);
    await page.route('**/harness/abema-app-runtime/dash.js', route => route.fulfill({ contentType: 'text/javascript', body: 'owned corruption' }));
    expect(await check()).toBe(false);
  });

  test('static child loads only verified unchanged registration chunks and retains captured Fetch behind its adapter', async ({ page }) => {
    await page.evaluate(() => {
      const frame = document.createElement('iframe'); frame.id = 'owned-opaque';
      frame.src = 'http://abema.localhost:4211/harness/abema-app-player.html?mediaOrigin=https%3A%2F%2Fvod-abematv.akamaized.net'; document.body.append(frame);
    });
    const child = page.frameLocator('#owned-opaque'); await expect(child.locator('#surface')).toBeAttached();
    const frame = page.frames().find(frame => frame.url().includes('/abema-app-player.html'))!;
    const result = await frame.evaluate(async () => {
      const { loadAbemaAppOpaqueRuntime } = await import('/harness/src/abema-app-opaque.ts');
      const controller = new AbortController(), options = await loadAbemaAppOpaqueRuntime(() => !controller.signal.aborted, controller.signal);
      let denied = false; try { await fetch(location.href); } catch { denied = true; }
      const value = { captured: typeof options.fetch === 'function', transform: typeof options.transform === 'function',
        denied, registrationOnly: (globalThis as any).__LOADABLE_LOADED_CHUNKS__.length === 5,
        noAutomaticPlayer: (globalThis as any).dashjs.skipAutoCreate === true };
      controller.abort(); await (window as any).abemaProviderFrame.close(); return value;
    });
    expect(result).toEqual({ captured: true, transform: true, denied: true, registrationOnly: true, noAutomaticPlayer: true });
    await page.evaluate(() => document.getElementById('owned-opaque')!.remove());
  });

  test('actual pinned guest worker completes its closed factory contract', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const { AbemaAppRuntime } = await import('/harness/src/abema-app-runtime.ts');
      const runtime = await AbemaAppRuntime.create({ signal: new AbortController().signal, deadlineMs: performance.now() + 15000 });
      try {
        const value = await runtime.run('guest', {}) as any;
        return { ready: typeof value?.body === 'string', closedStage: '' };
      } catch (error) { return { ready: false, closedStage: (error as any)?.abemaStage ?? 'HOST' }; }
      finally { runtime.close(); }
    });
    expect(result).toEqual({ ready: true, closedStage: '' });
  });

  test('native worker prepares a fresh guest DTO; host binds profile and measured media token without persistence', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const { AbemaAppGuest } = await import('/harness/src/abema-app-guest.ts');
      const native = fetch.bind(window), calls: string[] = []; let bodyBound = false, settingsBound = true;
      const controller = new AbortController();
      const ownedFetch: typeof fetch = async (input, options) => {
        const uri = String(input);
        if (new URL(uri).origin === location.origin) return native(input, options);
        settingsBound &&= options?.credentials === 'omit' && options.redirect === 'error' && options.cache === 'no-store' && options.mode === 'cors';
        const headers = new Headers(options?.headers);
        if (uri === 'https://abema.tv/api/auth/login/guest') {
          calls.push('guest'); const body = JSON.parse(String(options?.body));
          bodyBound = options?.method === 'POST' && headers.get('Content-Type') === 'application/json' &&
            body.device_type === 3 && /^[a-f0-9-]{36}$/.test(body.device_id) && typeof body.application_key_secret === 'string' && !headers.has('Authorization');
          return Response.json({ user_id: 'OWNED_USER', access_token: 'OWNED_BEARER' });
        }
        if (headers.get('Authorization') !== 'Bearer OWNED_BEARER') throw Error('Owned bearer binding');
        if (uri === 'https://api.p-c3-e.abema-tv.com/v1/users/OWNED_USER') { calls.push('profile'); return Response.json({ profile: { userId: 'OWNED_USER' } }); }
        const target = new URL(uri);
        if (target.origin === 'https://api.p-c3-e.abema-tv.com' && target.pathname === '/v1/media/token') {
          calls.push('token'); settingsBound &&= target.searchParams.get('osLang') === navigator.language &&
            target.searchParams.get('osTimezone') === Intl.DateTimeFormat().resolvedOptions().timeZone && target.searchParams.size === 5;
          return Response.json({ token: 'OWNED_MEDIA_TOKEN' });
        }
        throw Error('Unexpected owned operation');
      };
      const guest = await AbemaAppGuest.prepare({ signal: controller.signal, fetch: ownedFetch, lifetimeMs: 15000 });
      const diagnostic = guest.diagnostic(); guest.close(); guest.close();
      return { calls, bodyBound, settingsBound, diagnostic, closed: guest.diagnostic().phase === 'closed',
        framesRemoved: document.querySelectorAll('iframe').length === 0,
        diagnosticPrivate: /OWNED_|https:|bearer|deviceId|userId/.test(JSON.stringify(diagnostic)) };
    });
    expect(result).toEqual({ calls: ['guest', 'profile', 'token'], bodyBound: true, settingsBound: true,
      diagnostic: { phase: 'ready', guestAccepted: true, profileMatched: true, tokenAccepted: true },
      closed: true, framesRemoved: true, diagnosticPrivate: false });
  });

  test('foreign profile refuses before token and removes the worker host', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const { AbemaAppGuest } = await import('/harness/src/abema-app-guest.ts');
      const native = fetch.bind(window); let requests = 0, refused = false;
      const owned: typeof fetch = async (input, options) => {
        const uri = String(input); if (new URL(uri).origin === location.origin) return native(input, options);
        requests++;
        if (requests === 1) return Response.json({ user_id: 'OWNED_USER', access_token: 'OWNED_BEARER' });
        return Response.json({ profile: { userId: 'FOREIGN_USER' } });
      };
      try { await AbemaAppGuest.prepare({ signal: new AbortController().signal, fetch: owned, lifetimeMs: 15000 }); } catch { refused = true; }
      return { requests, refused, framesRemoved: document.querySelectorAll('iframe').length === 0 };
    });
    expect(result).toEqual({ requests: 2, refused: true, framesRemoved: true });
  });

  test('worker host runs at the ABEMA frame origin and its worker inherits network-denying CSP', async ({ page }) => {
    await page.evaluate(async () => {
      const { AbemaAppRuntime } = await import('/harness/src/abema-app-runtime.ts');
      (window as any).ownedRuntime = await AbemaAppRuntime.create({ signal: new AbortController().signal, deadlineMs: performance.now() + 15000 });
    });
    const host = page.frames().find(frame => frame.url().endsWith('/abema-app-worker-host.html'))!;
    const result = await host.evaluate(async appOrigin => {
      const url = URL.createObjectURL(new Blob(['fetch("' + location.origin + '/must-not-run").then(()=>postMessage(false),()=>postMessage(true))'], { type: 'text/javascript' }));
      const worker = new Worker(url);
      const denied = await new Promise<boolean>(resolve => { worker.onmessage = event => resolve(event.data === true); worker.onerror = () => resolve(false); });
      worker.terminate(); URL.revokeObjectURL(url);
      const isolated = [() => parent.document, () => (parent as any).ownedRuntime].every(read => { try { read(); return false; } catch { return true; } });
      return { denied, hostFrozen: Object.isFrozen(window.abemaAppWorkerHost), isolated, origin: location.origin, parent: location.ancestorOrigins[0] === appOrigin };
    }, origin);
    const removed = await page.evaluate(() => { (window as any).ownedRuntime.close(); return document.querySelectorAll('iframe').length === 0; });
    expect({ ...result, removed }).toEqual({ denied: true, hostFrozen: true, isolated: true, origin: frameOrigin, parent: true, removed: true });
  });

  test('a corrupted public chunk refuses before any guest operation', async ({ page }) => {
    await page.route('**/harness/abema-app-runtime/application.js', route => route.fulfill({ contentType: 'text/javascript', body: 'owned corruption' }));
    const result = await page.evaluate(async () => {
      const { AbemaAppGuest } = await import('/harness/src/abema-app-guest.ts');
      const native = fetch.bind(window); let requests = 0, refused = false;
      const owned: typeof fetch = (input, options) => {
        if (new URL(String(input)).origin !== location.origin) { requests++; return Promise.reject(Error('Unexpected provider operation')); }
        return native(input, options);
      };
      try { await AbemaAppGuest.prepare({ signal: new AbortController().signal, fetch: owned, lifetimeMs: 15000 }); } catch { refused = true; }
      return { requests, refused, removed: document.querySelectorAll('iframe').length === 0 };
    });
    expect(result).toEqual({ requests: 0, refused: true, removed: true });
  });

  test('caller abort retires a pending guest request without profile/token adoption', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const { AbemaAppGuest } = await import('/harness/src/abema-app-guest.ts');
      const controller = new AbortController(), native = fetch.bind(window); let requests = 0, entered!: () => void;
      const atGuest = new Promise<void>(resolve => { entered = resolve; });
      const owned: typeof fetch = (input, options) => {
        if (new URL(String(input)).origin === location.origin) return native(input, options);
        requests++; entered(); return new Promise((_resolve, reject) => {
          options!.signal!.addEventListener('abort', () => reject(new DOMException('Owned abort', 'AbortError')), { once: true });
        });
      };
      const preparing = AbemaAppGuest.prepare({ signal: controller.signal, fetch: owned, lifetimeMs: 15000 });
      await atGuest; controller.abort(); let refused = false; try { await preparing; } catch { refused = true; }
      return { requests, refused, removed: document.querySelectorAll('iframe').length === 0 };
    });
    expect(result).toEqual({ requests: 1, refused: true, removed: true });
  });

  test.describe('headed actual navigator source selection', () => {
    test('two configured episodes use fresh guests and independently bound packets through unchanged factories', async ({ page }) => {
      const result = await page.evaluate(async () => {
        const { AbemaAppGuest } = await import('/harness/src/abema-app-guest.ts');
        const { abemaAppReplayScope } = await import('/harness/src/abema-app-scope.ts');
        const { protectedReplayBinding } = await import('/harness/src/abema-protected-binding.ts');
        const native = fetch.bind(window), operations: string[] = [], devices = new Set<string>(); let matched = true, repeatedRefused = true;
        for (const [index, id] of ['394-72_s10_p8529', '394-72_s10_p8530'].entries()) {
        const scope = abemaAppReplayScope({ mode: 'app', sourceId: '00000000-0000-0000-0000-000000000001:00000000-0000-0000-0000-00000000000' + (index + 1), episodeId: id });
        const end = Math.floor(Date.now() / 1000) + 600;
        const metadata = { id, playback: { arin: 'OWNED_ARIN' }, label: { free: true }, freeEndAt: end,
          terms: [{ onDemandType: 3, endAt: end }] };
        const gateway = { streams: [{ useCase: 4, streamingTechnology: 2, deviceCapability: 1,
          drm: { systemId: '81376844-f976-481e-a84e-cc25d39b0b33', license: {
            urlTemplate: 'https://license.p-c3-e.abema-tv.com/abematv-dash{?t,pt,ct,cid}' } },
          manifests: [{ arin: 'OWNED_MANIFEST', url: 'https://vod-abematv.akamaized.net/program/' + id + '/manifest.mpd?advertised=original%2Bvalue',
            adInsertion: { mode: 4 } }] }] };
        const owned: typeof fetch = async (input, options) => {
          const uri = String(input); if (new URL(uri).origin === location.origin) return native(input, options);
          if (uri === 'https://abema.tv/api/auth/login/guest') { operations.push('guest'); devices.add(JSON.parse(options!.body as string).device_id); return Response.json({ user_id: 'OWNED_USER', access_token: 'OWNED_BEARER' }); }
          if (uri === 'https://api.p-c3-e.abema-tv.com/v1/users/OWNED_USER') { operations.push('profile'); return Response.json({ profile: { userId: 'OWNED_USER' } }); }
          if (uri.startsWith('https://api.p-c3-e.abema-tv.com/v1/media/token?')) { operations.push('token'); return Response.json({ token: 'OWNED_TOKEN' }); }
          if (uri === 'https://api.p-c3-e.abema-tv.com/v1/video/programs/' + id) { operations.push('program'); return Response.json(metadata); }
          if (uri === 'https://streaming-api-cf.p-c2-x.abema-tv.com/v1/playbackResources/OWNED_ARIN') { operations.push('gateway'); return Response.json(gateway); }
          throw Error('Foreign owned operation');
        };
        const guest = await AbemaAppGuest.prepare({ signal: new AbortController().signal, fetch: owned, lifetimeMs: 15000 });
        try {
          const packet = await guest.replay(id, scope), sample = performance.now();
          const binding = protectedReplayBinding({ request: packet.request, userId: packet.userId, licenseUri: packet.licenseUri,
            deadlineMs: sample + 500000 }, sample, Date.now(), scope);
          matched &&= binding.episodeId === id && binding.scope?.sourceId === scope.sourceId && packet.request.protection === 'CUSTOM' && packet.request.adMode === 'CSAI' && guest.diagnostic().phase === 'source';
          let refused = false; try { await guest.replay(id, scope); } catch { refused = true; } repeatedRefused &&= refused;
        } finally { guest.close(); }
        }
        return { operations, matched, repeatedRefused, freshDevices: devices.size };
      });
      expect(result).toEqual({ operations: ['guest', 'profile', 'token', 'program', 'gateway', 'guest', 'profile', 'token', 'program', 'gateway'], matched: true, repeatedRefused: true, freshDevices: 2 });
    });
  });
});
