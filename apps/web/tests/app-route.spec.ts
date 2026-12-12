import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';

const proxy = 'socks5://PRIVATE_ROUTE_USER:PRIVATE_ROUTE_PASSWORD@proxy.example.test:1080';
const vpn = `client\ndev tun\nproto udp\nremote 192.0.2.10 01194\nremote-cert-tls server\nverify-x509-name owned-vpn.example.test name\ntls-version-min 1.2\nnobind\n<ca>\n-----BEGIN CERTIFICATE-----\nc3ludGhldGljLWNh\n-----END CERTIFICATE-----\n</ca>\n<cert>\n-----BEGIN CERTIFICATE-----\nc3ludGhldGljLWNlcnQ=\n-----END CERTIFICATE-----\n</cert>\n<key>\n-----BEGIN PRIVATE KEY-----\nc3ludGhldGljLWtleQ==\n-----END PRIVATE KEY-----\n</key>`;
const connect = `[OpenConnect]\nServer=https://VPN.example.test/path\nBootstrap=192.0.2.10\n` + vpn.slice(vpn.indexOf('<ca>'));

test.beforeEach(async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin;
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto('./');
  await page.evaluate(async () => {
    const profile = await import('/harness/src/app-route-profile.ts'), storage = await import('/harness/src/app-route-store.ts');
    // The shared model's parser, admitting new imports as the Routes screen does.
    const model = await (await import('/harness/src/app-model-loader.ts')).loadAppModel();
    const stores: any[] = [];
    (window as any).ownedRoutes = { ...profile, parseAppRoute: (input: any, offered?: any) => profile.parseAppRoute(model, input, offered),
      restoreAppRoute: (kind: any, configuration: string) => profile.restoreAppRoute(model, kind, configuration),
      appRoutePublicKey: async (route: any) => route.publicKey,
      create() { const store = new storage.AppRouteStore(); stores.push(store); return store; },
      close: () => Promise.all(stores.map(store => store.close().catch(() => {}))) };
  });
});
test.afterEach(async ({ page }) => {
  if (!page.isClosed()) await page.evaluate(() => (window as any).ownedRoutes?.close());
});

test('native import grammars expose safe metadata and deterministic canonical private round trips', async ({ page }) => {
  const result = await page.evaluate(({ proxy, vpn, connect }) => {
    const { parseAppRoute: parse, privateAppRouteConfiguration: config } = (window as any).ownedRoutes;
    const key = (byte: number) => btoa(String.fromCharCode(...Array(32).fill(byte)));
    const wg = `# owned\n[Interface]\nPrivateKey=${key(1)}\nAddress=10.0.0.2/32, fd00::2/128\nDNS=1.1.1.1\nMTU=1280\n[Peer]\nPublicKey=${key(2)}\nAllowedIPs=0.0.0.0/0, ::/0\nEndpoint=WG.example.test:51820\nPersistentKeepalive=25`;
    const values = [parse('http://PRIVATE_ROUTE_USER:PRIVATE_ROUTE_PASSWORD@Proxy.example.test:8080/'), parse(proxy), parse(wg), parse(vpn), parse(connect)];
    return { metadata: values.map((value: any) => JSON.parse(JSON.stringify(value))),
      roundTrips: values.every((value: any) => config(parse(config(value))) === config(value)),
      privateOnly: values.every((value: any) => !/PRIVATE_ROUTE|c3ludGhldGlj|AQEBAQ|AgICAg/.test(JSON.stringify(value) + String(value))),
      httpExplicitDefault: parse('http://proxy.example.test:80').endpoint === 'proxy.example.test:80',
      socksCanonical: config(parse('socks5://%C3%A9:%2f%2B@PROXY.example.test:01080/')) === 'socks5://%C3%A9:%2F%2B@proxy.example.test:1080',
      ipv6: parse('socks5://[2001:db8::1]:1080').endpoint === '[2001:db8::1]:1080',
      vpnIPv6: parse(vpn.replace('192.0.2.10', '2001:0db8:0:0:0:0:0:000a')).endpoint === '[2001:db8::a]:1194' };
  }, { proxy, vpn, connect });
  expect(result).toEqual({ metadata: [
    { kind: 'http-connect', endpoint: 'Proxy.example.test:8080' }, { kind: 'socks5', endpoint: 'proxy.example.test:1080' },
    { kind: 'wireguard', endpoint: 'WG.example.test:51820' }, { kind: 'openvpn', endpoint: '192.0.2.10:1194' },
    { kind: 'openconnect', endpoint: 'vpn.example.test:443' }], roundTrips: true, privateOnly: true,
    httpExplicitDefault: true, socksCanonical: true, ipv6: true, vpnIPv6: true });
});

test('malformed UTF8, proxy authority, credentials and oversized imports fail without reflection', async ({ page }) => {
  expect(await page.evaluate(() => {
    const { parseAppRoute: parse } = (window as any).ownedRoutes;
    const invalid = ['', 'https://PRIVATE_ROUTE.example.test:443', 'http://PRIVATE_ROUTE.example.test',
      'http://a:b@PRIVATE_ROUTE.example.test:0', 'http://a:b@PRIVATE_ROUTE.example.test:80/path', 'http://a:%ZZ@PRIVATE_ROUTE.example.test:80',
      'socks5://a:@PRIVATE_ROUTE.example.test:1080', 'socks5://:b@PRIVATE_ROUTE.example.test:1080', 'socks5://a:b:c@PRIVATE_ROUTE.example.test:1080',
      'socks5://a:%00@PRIVATE_ROUTE.example.test:1080', 'socks5://a:%FF@PRIVATE_ROUTE.example.test:1080',
      'socks5://a:%E2%80%AE@PRIVATE_ROUTE.example.test:1080', 'socks5://a:b@PRIVATE_ROUTE.example.test:000001',
      'http://[::ffff:192.0.2.1]:80', 'http://[fe80::1%eth0]:80', 'http://a:b@private..example.test:80',
      'http://a:b@192.00.2.1:80', 'http://a:b@proxy.example.test:80?PRIVATE_ROUTE=x', 'http://a:b@proxy.example.test:80#PRIVATE_ROUTE',
      '\uFEFF\uFEFFhttp://proxy.example.test:80', new TextEncoder().encode('\uFEFF\uFEFFhttp://proxy.example.test:80'),
      'http://a:b@proxy.example.test:80\u0000', new Uint8Array([0xff]), 'x'.repeat(8193)];
    return invalid.every(value => { try { parse(value); return false; } catch (error: any) {
      return ['SIZE', 'TEXT', 'FORMAT', 'VALUE'].includes(error.category) && !/PRIVATE_ROUTE|%FF|%ZZ/.test(String(error));
    } });
  })).toBe(true);
});

test('one UTF8 BOM is accepted without a browser-specific second BOM or NEL fallback', async ({ page }) => {
  expect(await page.evaluate(() => {
    const { parseAppRoute: parse } = (window as any).ownedRoutes;
    const input = '\uFEFFhttp://proxy.example.test:80';
    let refused = false; try { parse('\u0085http://proxy.example.test:80'); } catch (error: any) { refused = error.category === 'TEXT'; }
    return refused && parse(input).endpoint === 'proxy.example.test:80' && parse(new TextEncoder().encode(input)).endpoint === 'proxy.example.test:80';
  })).toBe(true);
});

test('WireGuard rejects scripts, duplicate fields, peer ambiguity and invalid literal values', async ({ page }) => {
  expect(await page.evaluate(() => {
    const { parseAppRoute: parse } = (window as any).ownedRoutes;
    const key = (byte: number) => btoa(String.fromCharCode(...Array(32).fill(byte)));
    const good = `[Interface]\nPrivateKey=${key(1)}\nAddress=10.0.0.2/32\n[Peer]\nPublicKey=${key(2)}\nAllowedIPs=0.0.0.0/0\nEndpoint=wg.example.test:51820`;
    const invalid = [good + '\nPostUp=PRIVATE_ROUTE', good + '\n[Peer]', good + '\nEndpoint=PRIVATE_ROUTE:80',
      good.replace(key(1), key(0)), good.replace('Address=10.0.0.2/32', 'Address=10.0.0.2/33'),
      good.replace('Address=10.0.0.2/32', 'Address=010.0.0.2/32'), good.replace('51820', '051820'),
      good.replace('[Peer]', 'DNS=PRIVATE_ROUTE.example.test\n[Peer]'), good.replace('[Peer]', 'MTU=575\n[Peer]'),
      good + '\nPersistentKeepalive=65536', good.replace('[Peer]', '[Unknown]'), good.replace('[Peer]', '[Interface]\n[Peer]')];
    return invalid.every(value => { try { parse(value); return false; } catch (error: any) {
      return ['VALUE', 'OPTION', 'PEERS'].includes(error.category) && !String(error).includes('PRIVATE_ROUTE');
    } });
  })).toBe(true);
});

test('refused imports, the field label, the help and the titles are the core\'s English, with Android\'s wording', async ({ page }) => {
  expect(await page.evaluate(async () => {
    const own = (window as any).ownedRoutes, model = await (await import('/harness/src/app-model-loader.ts')).loadAppModel();
    const key = (byte: number) => btoa(String.fromCharCode(...Array(32).fill(byte)));
    const good = `[Interface]\nPrivateKey=${key(1)}\nAddress=10.0.0.2/32\n[Peer]\nPublicKey=${key(2)}\nAllowedIPs=0.0.0.0/0\nEndpoint=wg.example.test:51820`;
    const refused = (input: any, offered?: any) => { try { own.parseAppRoute(input, offered); return null; } catch (error: any) { return [error.category, error.message]; } };
    return {
      peers: refused(good + '\n[Peer]\nPublicKey=' + key(3) + '\nAllowedIPs=0.0.0.0/0'),
      format: refused('not a route'),
      desktopFormat: refused('not a route', ['http-connect', 'socks5', 'wireguard']),
      kind: refused('socks5://proxy.example.test:1080', ['wireguard']),
      text: refused('\u0085http://proxy.example.test:80'),
      size: refused('http://proxy.example.test:80/' + 'a'.repeat(8192)),
      label: own.appRouteLabel(model, ['socks5', 'wireguard', 'http-connect']),
      help: own.appRouteHelp(model, own.APP_ROUTE_KINDS),
      titles: own.APP_ROUTE_KINDS.map((kind: string) => own.appRouteTitle(model, kind)),
      kinds: [own.APP_ROUTE_KINDS, model.routeKinds().map((kind: any) => model.routeKindToken(kind))],
      unreadable: [own.APP_ROUTE_UNREADABLE, (await import('/harness/src/core-text.ts')).renderText(model.routeImportUnreadableText())],
    };
  })).toEqual({
    peers: ['PEERS', 'This first importer supports exactly one WireGuard peer.'],
    format: ['FORMAT', 'Use a WireGuard configuration or an http:// proxy URL with an explicit port or a socks5:// proxy URL with an explicit port or ' +
      'a certificate-only OpenVPN configuration with one numeric remote and inline CA, certificate and key or an [OpenConnect] certificate-only ' +
      'configuration with an HTTPS Server, numeric IPv4 Bootstrap and inline CA, certificate and key.'],
    desktopFormat: ['FORMAT', 'Use a WireGuard configuration or an http:// proxy URL with an explicit port or a socks5:// proxy URL with an explicit port.'],
    // A kind this desktop build does not run keeps the desktop's message (UX-016).
    kind: ['KIND', 'This kind of route is not available on this computer yet. Nothing was saved.'],
    text: ['TEXT', 'Use a UTF-8 text configuration, not an archive or image.'],
    size: ['SIZE', 'Configuration is too large. Maximum size is 8 KiB.'],
    label: 'WireGuard configuration or http:// proxy URL or socks5:// proxy URL',
    help: 'Import and save WireGuard or HTTP CONNECT proxy or SOCKS5 proxy or OpenVPN or OpenConnect route configurations, then assign one in ' +
      'Providers. Saving does not connect or change your system VPN; the native viewer opens the selected route at playback.',
    titles: ['WireGuard', 'HTTP CONNECT proxy', 'SOCKS5 proxy', 'OpenVPN', 'OpenConnect'],
    // The page's list of kinds is the model's, by token.
    kinds: Array(2).fill(['wireguard', 'http-connect', 'socks5', 'openvpn', 'openconnect']),
    // Shown if the model does not load, so the page keeps a copy of its line.
    unreadable: Array(2).fill('Could not read the configuration. Try sharing the downloaded file again, or use Import file.'),
  });
});

test('certificate-only native policies reject scripts, interactive auth, unsafe remotes and ambiguous formats', async ({ page }) => {
  expect(await page.evaluate(({ vpn, connect }) => {
    const { parseAppRoute: parse } = (window as any).ownedRoutes;
    const invalid = ['up PRIVATE_ROUTE', 'down PRIVATE_ROUTE', 'script-security 2', 'auth-user-pass PRIVATE_ROUTE',
      'compress lz4', 'management 127.0.0.1 9999', 'remote 192.0.2.11 443'].map(extra => vpn + '\n' + extra);
    invalid.push(...['PRIVATE_ROUTE.example.test', '0.1.2.3', '224.0.0.1', '255.255.255.255', '::', 'fe80::1', '::ffff:192.0.2.1'].map(host => vpn.replace('192.0.2.10', host)),
      vpn.replace('tls-version-min 1.2', 'tls-version-min 1.1'), vpn.replace('</key>', ''), vpn.replace('PRIVATE KEY', 'ENCRYPTED PRIVATE KEY'),
      vpn + '\n[Interface]', connect + '\nPassword=PRIVATE_ROUTE', connect.replace('https://VPN.example.test/path', 'http://VPN.example.test/path'),
      connect.replace('/path', '/../path'), connect.replace('192.0.2.10', '224.0.0.1'), connect.replace('-----END PRIVATE KEY-----', '-----END CERTIFICATE-----'),
      connect.replace('c3ludGhldGljLWtleQ==', 'PRIVATE_ROUTE:ENCRYPTED'));
    return invalid.every(value => { try { parse(value); return false; } catch (error: any) { return !!error.category && !String(error).includes('PRIVATE_ROUTE'); } });
  }, { vpn, connect })).toBe(true);
});

test('private route inventory persists encrypted profiles while summaries and preview stay public', async ({ page }) => {
  const result = await page.evaluate(async proxy => {
    const own = (window as any).ownedRoutes, store = own.create();
    const empty = await store.summaries(), imported = own.parseAppRoute(proxy), added = await store.add('Japan proxy', imported);
    const selected = await store.selected(added[0].id);
    const same = own.privateAppRouteConfiguration(selected) === own.privateAppRouteConfiguration(imported);
    const safe = !/PRIVATE_ROUTE/.test(JSON.stringify({ empty, added, selected }));
    const db = await new Promise<IDBDatabase>((resolve, reject) => { const open = indexedDB.open('tachiai-route-profiles', 1); open.onsuccess = () => resolve(open.result); open.onerror = () => reject(Error('Owned database')); });
    const raw: any = await new Promise(resolve => { const tx = db.transaction(['profiles', 'keys'], 'readonly');
      const record = tx.objectStore('profiles').get('model-inventory'), key = tx.objectStore('keys').get('origin-key');
      tx.oncomplete = () => resolve({ record: record.result, key: key.result }); });
    db.close(); await store.close();
    let exportRefused = false; try { await crypto.subtle.exportKey('raw', raw.key.key); } catch { exportRefused = true; }
    const second = own.create(), restored = await second.summaries();
    return { empty, same, safe, persisted: JSON.stringify(restored) === JSON.stringify(added), exportRefused,
      encryptedShape: Object.keys(raw.record).sort().join(',') === 'ciphertext,iv,revision,schema',
      encrypted: !new TextDecoder().decode(raw.record.ciphertext).includes('PRIVATE_ROUTE'),
      count: added.length, kind: added[0].kind, endpoint: added[0].endpoint };
  }, proxy);
  expect(result).toEqual({ empty: [], same: true, safe: true, persisted: true, exportRefused: true,
    encryptedShape: true, encrypted: true, count: 1, kind: 'socks5', endpoint: 'proxy.example.test:1080' });
});

test('a WireGuard route\'s public key matches wg pubkey and only it reaches the summaries', async ({ page }) => {
  expect(await page.evaluate(async () => {
    const own = (window as any).ownedRoutes;
    const wireGuard = (privateKey: string) => own.parseAppRoute(`[Interface]\nPrivateKey = ${privateKey}\nAddress = 10.0.0.2/32\nDNS = 10.0.0.1\n\n` +
      '[Peer]\nPublicKey = 3p7bfXt9wbTTW2HC7OQ1Nz+DQ8hbeGdNrfx+FG+IK08=\nAllowedIPs = 0.0.0.0/0\nEndpoint = 203.0.113.1:51820\n');
    // RFC 7748 section 6.1 (Alice) and a throwaway `wg genkey | wg pubkey` pair.
    const vectors = [['dwdtCnMYpX08FsFyUbJmRd9ML4frwJkqsXf7pR25LCo=', 'hSDwCYkwp1R0i33ctD73Wg2/Og0mOBr066SpjqqbTmo='],
      ['WLtrhYmFsE8J66M2FT2ByYKBWcvw5eEoxezihBKZaHc=', 'NykjbORXFNbxG2TNL74v2p8JAxmPOLlR1VG2H4s9pUY=']];
    const derived = await Promise.all(vectors.map(([privateKey]) => own.appRoutePublicKey(wireGuard(privateKey))));
    const store = own.create(); await store.add('Proxy', own.parseAppRoute('socks5://proxy.example.test:1080'));
    const added = await store.add('Tunnel', wireGuard(vectors[1][0]));
    return { derived, proxy: await own.appRoutePublicKey(own.parseAppRoute('socks5://proxy.example.test:1080')),
      keys: added.map((route: any) => route.publicKey), private: JSON.stringify(await store.summaries()).includes(vectors[1][0]) };
  })).toEqual({ derived: ['hSDwCYkwp1R0i33ctD73Wg2/Og0mOBr066SpjqqbTmo=', 'NykjbORXFNbxG2TNL74v2p8JAxmPOLlR1VG2H4s9pUY='],
    proxy: null, keys: [null, 'NykjbORXFNbxG2TNL74v2p8JAxmPOLlR1VG2H4s9pUY='], private: false });
});

// Eight profiles of up to 8 KiB each, with no smaller total (Q3), as on Android.
test('names and the eight-profile bound preserve the entire previous inventory; eight large profiles fit', async ({ page }) => {
  expect(await page.evaluate(async proxy => {
    const own = (window as any).ownedRoutes, store = own.create(), profile = own.parseAppRoute(proxy);
    const invalidNames = ['', ' leading', 'trailing ', 'x'.repeat(49), 'hidden\u202e', 'control\n'];
    for (const name of invalidNames) { try { await store.add(name, profile); return false; } catch (error: any) { if (error.category !== 'NAME') return false; } }
    for (let i = 0; i < 8; i++) await store.add('Route ' + i, profile);
    const before = JSON.stringify(await store.summaries()); let limited = false;
    try { await store.add('Ninth', profile); } catch (error: any) { limited = error.category === 'LIMIT'; }
    const saved = await store.summaries();
    let missing = false; try { await store.selected(crypto.randomUUID()); } catch (error: any) { missing = error.category === 'MISSING'; }
    if (!limited || !missing || before !== JSON.stringify(saved)) return false;
    for (const item of saved) await store.remove(item.id);
    const large = own.parseAppRoute('http://user:' + 'P'.repeat(8000) + '@proxy.example.test:8080');
    for (let i = 0; i < 8; i++) await store.add('Large ' + i, large);
    const full = await store.summaries(), reopened = await own.create().summaries();
    return full.length === 8 && JSON.stringify(reopened) === JSON.stringify(full) &&
      own.privateAppRouteConfiguration(await store.selected(full[7].id)) === own.privateAppRouteConfiguration(large);
  }, proxy)).toBe(true);
});

test('simultaneous stale edits use encrypted-record CAS and cannot lose a committed route', async ({ page }) => {
  expect(await page.evaluate(async proxy => {
    const own = (window as any).ownedRoutes, a = own.create(), b = own.create(), profile = own.parseAppRoute(proxy);
    await a.add('Initial', profile);
    const original = crypto.subtle.encrypt.bind(crypto.subtle); let calls = 0, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    crypto.subtle.encrypt = (async (...args: any[]) => { if (++calls === 2) release(); await gate; return (original as any)(...args); }) as typeof crypto.subtle.encrypt;
    let results: PromiseSettledResult<any>[];
    try { results = await Promise.allSettled([a.add('One', profile), b.add('Two', profile)]); }
    finally { crypto.subtle.encrypt = original; }
    const success = results.filter(value => value.status === 'fulfilled').length;
    const refused = results.filter(value => value.status === 'rejected' && value.reason.category === 'CONFLICT').length;
    const saved = await a.summaries(); return success === 1 && refused === 1 && saved.length === 2 && saved.some((item: any) => item.name === 'Initial');
  }, proxy)).toBe(true);
});

for (const corruption of ['ciphertext', 'revision', 'missing-key', 'invalid-key', 'envelope'] as const) {
  test(`private ${corruption} corruption refuses reads and mutation without overwriting the record`, async ({ page }) => {
    expect(await page.evaluate(async ({ proxy, corruption }) => {
      const own = (window as any).ownedRoutes, store = own.create(); await store.add('Owned', own.parseAppRoute(proxy));
      const db = await new Promise<IDBDatabase>(resolve => { const open = indexedDB.open('tachiai-route-profiles', 1); open.onsuccess = () => resolve(open.result); });
      await new Promise<void>(resolve => {
        const tx = db.transaction(['profiles', 'keys'], 'readwrite'), profiles = tx.objectStore('profiles'), request = profiles.get('model-inventory');
        request.onsuccess = () => {
          const raw = request.result;
          if (corruption === 'ciphertext') new Uint8Array(raw.ciphertext)[0] ^= 1;
          if (corruption === 'revision') raw.revision = crypto.randomUUID();
          if (corruption === 'envelope') raw.privateUnexpected = 'PRIVATE_ROUTE';
          if (corruption === 'missing-key') tx.objectStore('keys').delete('origin-key');
          if (corruption === 'invalid-key') tx.objectStore('keys').put({ schema: 1, id: crypto.randomUUID(), key: 'PRIVATE_ROUTE' }, 'origin-key');
          profiles.put(raw, 'model-inventory');
        }; tx.oncomplete = () => resolve();
      });
      const snapshot = () => new Promise<string>(resolve => { const tx = db.transaction(['profiles', 'keys'], 'readonly'), record = tx.objectStore('profiles').get('model-inventory'), key = tx.objectStore('keys').get('origin-key');
        tx.oncomplete = () => resolve(JSON.stringify({ ...record.result, ciphertext: [...new Uint8Array(record.result.ciphertext)], key: key.result })); });
      const before = await snapshot();
      let failures = 0;
      for (const action of [() => store.summaries(), () => store.add('Replacement', own.parseAppRoute(proxy)), () => store.remove(crypto.randomUUID())]) {
        try { await action(); } catch (error: any) { if (error.category === 'STORAGE' && !String(error).includes('PRIVATE_ROUTE')) failures++; }
      }
      const same = before === await snapshot(); db.close(); return failures === 3 && same;
    }, { proxy, corruption })).toBe(true);
  });
}

test('cross-tab notifications are origin-checked and a throwing observer cannot undo a committed save', async ({ page }) => {
  await page.evaluate(() => {
    const own = (window as any).ownedRoutes, a = own.create(), b = own.create(); let received = 0;
    a.subscribe(() => { throw Error('Owned observer refusal'); });
    b.subscribe(() => { received++; });
    (b as any).channel.dispatchEvent(new MessageEvent('message', { origin: 'https://outside.invalid', data: 'changed' }));
    own.notifications = { a, b, count: () => received };
  });
  expect(await page.evaluate(() => (window as any).ownedRoutes.notifications.count())).toBe(0);
  expect(await page.evaluate(async proxy => {
    const own = (window as any).ownedRoutes; return (await own.notifications.a.add('Committed', own.parseAppRoute(proxy))).length;
  }, proxy)).toBe(1);
  await expect.poll(() => page.evaluate(() => (window as any).ownedRoutes.notifications.count())).toBe(1);
  expect(await page.evaluate(async () => (await (window as any).ownedRoutes.notifications.b.summaries()).length)).toBe(1);
});

// The former schema-1 inventory migrates once into the shared model's route
// inventory document (#991, core-data-model.md "Migration"), with no way back
// (Q5). app-former-routes.json is the plaintext the store of 5d32f8d wrote
// for four routes (captured from its encrypt call; the credentials and keys
// are synthetic). It is encrypted here as that store did.
const FORMER_ROUTES: { schema: 1; entries: Array<{ id: string; name: string; kind: string; configuration: string }> } =
  JSON.parse(readFileSync(new URL('./app-former-routes.json', import.meta.url), 'utf8'));
const seedFormer = (page: Page, plaintext: string) => page.evaluate(async plaintext => {
  const key = { schema: 1, id: crypto.randomUUID(), key: await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) };
  const revision = crypto.randomUUID(), iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 128,
    additionalData: new TextEncoder().encode('tachiai-route-profiles-v1:' + location.origin + ':' + revision) }, key.key, new TextEncoder().encode(plaintext));
  await new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('tachiai-route-profiles', 1);
    open.onupgradeneeded = () => { open.result.createObjectStore('profiles'); open.result.createObjectStore('keys'); };
    open.onsuccess = () => {
      const db = open.result, tx = db.transaction(['profiles', 'keys'], 'readwrite');
      tx.objectStore('keys').put(key, 'origin-key'); tx.objectStore('profiles').put({ schema: 1, revision, iv: iv.buffer, ciphertext }, 'inventory');
      tx.oncomplete = () => { db.close(); resolve(); }; tx.onerror = () => reject(Error('Owned write failed'));
    };
  });
}, plaintext);
// The keys in the route profiles store, and the former record's revision.
const storedKeys = (page: Page) => page.evaluate(() => new Promise<{ keys: string[]; former: string | null }>(resolve => {
  const open = indexedDB.open('tachiai-route-profiles', 1); open.onsuccess = () => {
    const db = open.result, tx = db.transaction('profiles'), keys = tx.objectStore('profiles').getAllKeys(), former = tx.objectStore('profiles').get('inventory');
    tx.oncomplete = () => { db.close(); resolve({ keys: (keys.result as string[]).sort(), former: former.result?.revision ?? null }); };
  };
}));

test('a former route inventory migrates once into the model\'s document, keeping every route and its configuration', async ({ page }) => {
  await seedFormer(page, JSON.stringify(FORMER_ROUTES));
  const result = await page.evaluate(async former => {
    const own = (window as any).ownedRoutes, store = own.create(), summaries = await store.summaries();
    const configurations = [];
    for (const entry of former.entries) configurations.push(own.privateAppRouteConfiguration(await store.selected(entry.id)));
    return { summaries: summaries.map((route: any) => [route.id, route.name, route.kind, route.endpoint]),
      same: configurations.every((value, position) => value === former.entries[position].configuration),
      again: JSON.stringify(await own.create().summaries()) === JSON.stringify(summaries) };
  }, FORMER_ROUTES);
  expect(result).toEqual({ summaries: FORMER_ROUTES.entries.map(entry => [entry.id, entry.name, entry.kind,
    { socks5: 'proxy.example.test:1080', 'http-connect': 'proxy.example.test:8080', wireguard: '203.0.113.1:51820', openvpn: '192.0.2.10:1194' }[entry.kind]]),
  same: true, again: true });
  // The former record is gone; only the document remains, under the same key.
  expect(await storedKeys(page)).toEqual({ keys: ['model-inventory'], former: null });
});

test('a former route inventory the model refuses is kept as it was, and saved routes are unreadable', async ({ page }) => {
  const refused = structuredClone(FORMER_ROUTES); refused.entries[1].id = refused.entries[0].id;
  await seedFormer(page, JSON.stringify(refused));
  const before = await storedKeys(page);
  expect(await page.evaluate(async () => {
    const own = (window as any).ownedRoutes, store = own.create(), categories = [];
    for (const action of [() => store.summaries(), () => store.add('Another', own.parseAppRoute('socks5://proxy.example.test:1080'))]) {
      try { await action(); categories.push('saved'); } catch (error: any) { categories.push(error.category); }
    }
    return categories;
  })).toEqual(['STORAGE', 'STORAGE']);
  expect(await storedKeys(page)).toEqual(before);
  expect(before.keys).toEqual(['inventory']);
});
