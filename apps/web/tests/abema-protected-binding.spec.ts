import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => { await page.goto('./'); });

test('renderer independently binds the exact fresh replay, advertisement, token and license', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { protectedReplayBinding } = await import('/harness/src/abema-protected-binding.ts');
    const original = 'https://vod-abematv.akamaized.net/program/394-72_s10_p8529/manifest.mpd?quality=auto';
    const packet = { request: { episodeId: '394-72_s10_p8529', nonce: 'a'.repeat(32),
      uri: original + '&t=PUBLIC_SYNTHETIC_TOKEN&enc=clear', advertisement: { uri: original,
        systemId: '81376844-f976-481e-a84e-cc25d39b0b33', adMode: 4 },
      mediaToken: 'PUBLIC_SYNTHETIC_TOKEN', protection: 'CUSTOM', adMode: 'CSAI',
      clockSampleNs: '1000000000', deadlineNs: '121000000000', expiresAtMs: 110000 },
      userId: 'PUBLIC_SYNTHETIC_USER', licenseUri: 'https://license.p-c3-e.abema-tv.com/abematv-dash?t=PUBLIC_SYNTHETIC_TOKEN&ct=program&cid=394-72_s10_p8529', deadlineMs: 10100 };
    const binding = protectedReplayBinding(packet, 100, 100000);
    packet.request.mediaToken = 'CHANGED_AFTER_BINDING';
    return { frozen: Object.isFrozen(binding), originalToken: binding.mediaToken === 'PUBLIC_SYNTHETIC_TOKEN',
      episode: binding.episodeId, deadline: binding.deadlineMs };
  });
  expect(result).toEqual({ frozen: true, originalToken: true, episode: '394-72_s10_p8529', deadline: 10100 });
});

test('renderer refuses stale, substituted, duplicate and unbound source inputs before player construction', async ({ page }) => {
  const results = await page.evaluate(async () => {
    const { protectedReplayBinding } = await import('/harness/src/abema-protected-binding.ts');
    const source = 'https://vod-abematv.akamaized.net/program/394-72_s10_p8529/manifest.mpd';
    const make = () => ({ request: { episodeId: '394-72_s10_p8529', nonce: 'a'.repeat(32),
      uri: source + '?t=PUBLIC_SYNTHETIC_TOKEN&enc=clear', advertisement: { uri: source,
        systemId: '81376844-f976-481e-a84e-cc25d39b0b33', adMode: 4 },
      mediaToken: 'PUBLIC_SYNTHETIC_TOKEN', protection: 'CUSTOM', adMode: 'CSAI',
      clockSampleNs: '1000000000', deadlineNs: '121000000000', expiresAtMs: 110000 },
      userId: 'PUBLIC_SYNTHETIC_USER', licenseUri: 'https://license.p-c3-e.abema-tv.com/abematv-dash?t=PUBLIC_SYNTHETIC_TOKEN&ct=program&cid=394-72_s10_p8529', deadlineMs: 10100 });
    const changes: ((packet: any) => void)[] = [
      p => { p.request.episodeId = 'different'; }, p => { p.request.nonce = ''; },
      p => { p.request.protection = 'CLEAR'; }, p => { p.request.adMode = 'NONE'; },
      p => { p.request.advertisement.systemId = 'foreign'; },
      p => { p.request.mediaToken = 'SUBSTITUTED'; }, p => { p.request.expiresAtMs = 100000; },
      p => { p.deadlineMs = 100; }, p => { p.deadlineMs = 120101; },
      p => { p.request.deadlineNs = '121000000001'; },
      p => { p.request.deadlineNs = '1001000000'; },
      p => { p.request.adMode = 'MEDIATAILOR'; p.request.advertisement.adMode = 'AD_INSERTION_MODE_MEDIATAILOR'; },
      p => { p.request.advertisement.manifestQuery = [{ name: 'utc_timing', value: 'true' }]; },
      p => { p.request.uri += '&utc_timing=true'; p.request.advertisement.manifestQuery = [{ name: 'utc_timing', value: 'false' }]; },
      p => { p.request.advertisement.manifestQuery = {}; },
      p => { p.request.advertisement.manifestQuery = [{ name: 'utc_timing', value: true }]; },
      p => { p.request.uri += '&t=PUBLIC_SYNTHETIC_TOKEN'; },
      p => { p.request.uri += '&undeclared=extra'; },
      p => { p.request.uri = p.request.uri.replace('vod-abematv', 'foreign-abematv'); },
      p => { p.request.advertisement.uri += '?enc=clear'; },
      p => { p.licenseUri += '&cid=394-72_s10_p8529'; },
      p => { p.licenseUri = p.licenseUri.replace('ct=program', 'ct=channel'); },
      p => { p.licenseUri = p.licenseUri.replace('PUBLIC_SYNTHETIC_TOKEN', 'SUBSTITUTED'); },
      p => { p.licenseUri = p.licenseUri.replace('license.p-c3-e.abema-tv.com', 'foreign.invalid'); },
      p => { p.request.extra = true; }, p => { p.extra = true; },
      p => { Object.defineProperty(p.request, 'nonce', { get: () => { throw Error('accessor read'); } }); },
    ];
    return changes.map(change => { const packet = make(); change(packet); try { protectedReplayBinding(packet, 100, 100000); return false; } catch { return true; } });
  });
  expect(results).toEqual(Array(27).fill(true));
});

// Android's replay stream and source rules (#1373): every ad mode its player
// opens directly, and the provider's manifest-query pairs.
test('renderer accepts the ad modes and manifest-query pairs Android plays', async ({ page }) => {
  const results = await page.evaluate(async () => {
    const { protectedReplayBinding } = await import('/harness/src/abema-protected-binding.ts');
    const source = 'https://vod-abematv.akamaized.net/program/394-72_s10_p8529/manifest.mpd';
    const make = () => ({ request: { episodeId: '394-72_s10_p8529', nonce: 'a'.repeat(32),
      uri: source + '?t=PUBLIC_SYNTHETIC_TOKEN&enc=clear', advertisement: { uri: source,
        systemId: '81376844-f976-481e-a84e-cc25d39b0b33', adMode: 4 } as Record<string, unknown>,
      mediaToken: 'PUBLIC_SYNTHETIC_TOKEN', protection: 'CUSTOM', adMode: 'CSAI',
      clockSampleNs: '1000000000', deadlineNs: '121000000000', expiresAtMs: 110000 },
      userId: 'PUBLIC_SYNTHETIC_USER', licenseUri: 'https://license.p-c3-e.abema-tv.com/abematv-dash?t=PUBLIC_SYNTHETIC_TOKEN&ct=program&cid=394-72_s10_p8529', deadlineMs: 10100 });
    const changes: ((packet: ReturnType<typeof make>) => void)[] = [
      () => {},
      p => { p.request.adMode = 'NONE'; p.request.advertisement.adMode = 0; },
      p => { p.request.adMode = 'ABEMA_DEFAULT'; p.request.advertisement.adMode = 'AD_INSERTION_MODE_ABEMA_DEFAULT'; },
      p => { p.request.advertisement.manifestQuery = []; },
      p => { p.request.uri = source + '?utc_timing=true&t=PUBLIC_SYNTHETIC_TOKEN&enc=clear';
        p.request.advertisement.manifestQuery = [{ name: 'utc_timing', value: 'true' }]; },
    ];
    return changes.map(change => { const packet = make(); change(packet);
      try { return protectedReplayBinding(packet, 100, 100000).uri === packet.request.uri; } catch { return false; } });
  });
  expect(results).toEqual(Array(5).fill(true));
});

test('normal replay scope independently binds two selected episodes and a provider viewing window beyond setup', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { protectedReplayBinding } = await import('/harness/src/abema-protected-binding.ts');
    const { abemaAppReplayScope } = await import('/harness/src/abema-app-scope.ts');
    const checked = [], rejected = [];
    for (const [index, id] of ['394-72_s10_p8529', '394-72_s10_p8530'].entries()) {
      const scope = abemaAppReplayScope({ mode: 'app', episodeId: id,
        sourceId: '00000000-0000-0000-0000-000000000001:00000000-0000-0000-0000-00000000000' + (index + 1) });
      const original = 'https://vod-abematv.akamaized.net/program/' + id + '/manifest.mpd';
      const packet = { request: { episodeId: id, nonce: 'a'.repeat(32), uri: original + '?t=PUBLIC_TOKEN&enc=clear',
        advertisement: { uri: original, systemId: '81376844-f976-481e-a84e-cc25d39b0b33', adMode: 4 }, mediaToken: 'PUBLIC_TOKEN',
        protection: 'CUSTOM', adMode: 'CSAI', clockSampleNs: '1000000000', deadlineNs: '121000000000', expiresAtMs: 700000 },
      userId: 'PUBLIC_USER', licenseUri: 'https://license.p-c3-e.abema-tv.com/abematv-dash?t=PUBLIC_TOKEN&ct=program&cid=' + id, deadlineMs: 600000 };
      const binding = protectedReplayBinding(packet, 100, 100000, scope);
      checked.push(binding.episodeId === id && binding.scope?.sourceId === scope.sourceId && Object.isFrozen(binding.scope) && binding.deadlineMs > 120000);
      const mutations = [() => protectedReplayBinding(packet, 100, 100000),
        () => protectedReplayBinding(packet, 100, 100000, { ...scope, episodeId: id + 'foreign' }),
        () => protectedReplayBinding({ ...packet, licenseUri: packet.licenseUri + 'foreign' }, 100, 100000, scope),
        () => protectedReplayBinding(packet, 100, 700000, scope),
        () => protectedReplayBinding({ ...packet, request: { ...packet.request, deadlineNs: '122000000000' } }, 100, 100000, scope)];
      rejected.push(...mutations.map(run => { try { run(); return false; } catch { return true; } }));
    }
    return { checked, rejected };
  });
  expect(result).toEqual({ checked: [true, true], rejected: Array(10).fill(true) });
});

for (const retirement of ['close', 'pagehide']) {
  test(retirement + ' before preparation permanently retires the proof page', async ({ page }) => {
    const result = await page.evaluate(async kind => {
      document.body.innerHTML = '<button id="play" disabled>Play</button><div id="surface"></div>';
      let captures = 0;
      window.__episodeTakeFetch = () => { captures++; throw Error('Must remain unused'); };
      window.__episodeOpaqueTransform = () => new ArrayBuffer(1);
      await import('/harness/src/abema-protected-playback-entry.ts');
      if (kind === 'close') await window.abemaProtectedProof!.close();
      else window.dispatchEvent(new Event('pagehide'));
      const source = 'https://vod-abematv.akamaized.net/program/394-72_s10_p8529/manifest.mpd';
      const request = { episodeId: '394-72_s10_p8529', nonce: 'a'.repeat(32),
        uri: source + '?t=PUBLIC_SYNTHETIC_TOKEN&enc=clear', advertisement: { uri: source,
          systemId: '81376844-f976-481e-a84e-cc25d39b0b33', adMode: 4 },
        mediaToken: 'PUBLIC_SYNTHETIC_TOKEN', protection: 'CUSTOM', adMode: 'CSAI',
        clockSampleNs: '1000000000', deadlineNs: '121000000000', expiresAtMs: Date.now() + 30000 };
      const prepare = await window.abemaProtectedProof!.prepare({ request, userId: 'PUBLIC_SYNTHETIC_USER',
        licenseUri: 'https://license.p-c3-e.abema-tv.com/abematv-dash?t=PUBLIC_SYNTHETIC_TOKEN&ct=program&cid=394-72_s10_p8529', deadlineMs: performance.now() + 10000 }, { requestMs: 15000, media: { headersMs: 15000, stallMs: 10000, responseBytes: 33554432, manifestBytes: 11322112 },
          admission: { segments: 43200, files: 172812, urlChars: 33179904, generatedReferences: 345624, bytes: 11322112, elements: 181004, depth: 32, attributes: 64, periods: 16, representations: 64, baseUrls: 16, baseUrlElements: 64, keyIds: 16, staticLoads: 3, liveLoadsPerMinute: 60 } });
      return { captures, prepare, play: await window.abemaProtectedProof!.play(),
        close: await window.abemaProtectedProof!.close(), evidence: window.abemaProtectedProof!.evidence(),
        disabled: (document.getElementById('play') as HTMLButtonElement).disabled };
    }, retirement);
    expect(result).toEqual({ captures: 0, prepare: 'refused', play: 'refused', close: 'confirmed', evidence: null, disabled: true });
  });
}

test('renderer binds a live channel or slot packet to its scope, content, token and ct license', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { protectedAppBinding } = await import('/harness/src/abema-protected-binding.ts');
    const sourceId = '00000000-0000-0000-0000-000000000001:00000000-0000-0000-0000-000000000003';
    const channel = { mode: 'live', sourceId, channelId: 'abema-news' }, slot = { ...channel, slotId: 'SLOT_1' };
    const token = 'PUBLIC_SYNTHETIC_TOKEN';
    const make = (contentType = 'channel') => ({ request: { contentType, contentId: contentType === 'channel' ? 'abema-news' : 'SLOT_1',
      nonce: 'a'.repeat(32), uri: contentType === 'channel' ?
        'https://ds-linear-abematv.akamaized.net/channel/abema-news/1080/playlist.mpd?t=' + token + '&enc=clear&dt=pc_chrome&ut=1' :
        'https://vod-abematv.akamaized.net/slot/SLOT_1/playlist.mpd?t=' + token + '&enc=clear&dt=pc_unknown&ut=1&ccf=0&sw=0',
      mediaToken: token, clockSampleNs: '1000000000', deadlineNs: '121000000000', expiresAtMs: contentType === 'channel' ? null : 110000 },
    userId: 'PUBLIC_SYNTHETIC_USER', licenseUri: 'https://license.p-c3-e.abema-tv.com/abematv-dash?t=' + token +
      (contentType === 'channel' ? '&cid=abema-news&ct=channel' : '&cid=SLOT_1&ct=slot'), deadlineMs: Infinity as number });
    const bound = protectedAppBinding(make(), 100, 100000, channel as any);
    const linear = protectedAppBinding(make(), 100, 100000, slot as any);
    const catchUp = protectedAppBinding({ ...make('slot'), deadlineMs: 10100 }, 100, 100000, slot as any);
    const changes: ((packet: any) => void)[] = [
      p => { p.request.contentId = 'abema-anime'; }, p => { p.request.contentType = 'program'; }, p => { p.request.expiresAtMs = 110000; },
      p => { p.request.mediaToken = 'SUBSTITUTED'; }, p => { p.licenseUri = p.licenseUri.replace('ct=channel', 'ct=program'); },
      p => { p.request.uri = p.request.uri.replace('enc=clear', 'enc=wv'); }, p => { p.request.episodeId = 'abema-news'; },
      p => { p.deadlineMs = 100; }, p => { p.request.deadlineNs = '1000000000'; }, p => { p.userId = 'bad user'; },
    ];
    const refused = changes.map(change => { const packet = make(); change(packet); try { protectedAppBinding(packet, 100, 100000, channel as any); return false; } catch { return true; } });
    let slotAsChannelScope = false; try { protectedAppBinding(make('slot'), 100, 100000, channel as any); } catch { slotAsChannelScope = true; }
    let expiredSlot = false; try { protectedAppBinding(make('slot'), 100, 110000, slot as any); } catch { expiredSlot = true; }
    let replayScope = false; try { protectedAppBinding(make(), 100, 100000, { mode: 'app', sourceId, episodeId: 'abema-news' } as any); } catch { replayScope = true; }
    return { channel: [bound.live, bound.expiresAtMs, bound.episodeId, Object.isFrozen(bound)], linear: linear.live,
      catchUp: [catchUp.live, catchUp.expiresAtMs], refused, slotAsChannelScope, expiredSlot, replayScope };
  });
  expect(result).toEqual({ channel: [{ type: 'channel', id: 'abema-news' }, Infinity, 'abema-news', true], linear: { type: 'channel', id: 'abema-news' },
    catchUp: [{ type: 'slot', id: 'SLOT_1' }, 110000], refused: Array(10).fill(true), slotAsChannelScope: true, expiredSlot: true, replayScope: true });
});

test('the app page checks a packet with the shared core rules it passes (#1373)', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { protectedAppBinding } = await import('/harness/src/abema-protected-binding.ts');
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default();
    const original = 'https://vod-abematv.akamaized.net/program/394-72_s10_p8529/manifest.mpd?quality=auto';
    const packet = () => ({ request: { episodeId: '394-72_s10_p8529', nonce: 'a'.repeat(32),
      uri: original + '&t=PUBLIC_SYNTHETIC_TOKEN&enc=clear', advertisement: { uri: original,
        systemId: '81376844-f976-481e-a84e-cc25d39b0b33', adMode: 4 },
      mediaToken: 'PUBLIC_SYNTHETIC_TOKEN', protection: 'CUSTOM', adMode: 'CSAI',
      clockSampleNs: '1000000000', deadlineNs: '121000000000', expiresAtMs: 110000 },
      userId: 'PUBLIC_SYNTHETIC_USER', licenseUri: 'https://license.p-c3-e.abema-tv.com/abematv-dash?t=PUBLIC_SYNTHETIC_TOKEN&ct=program&cid=394-72_s10_p8529', deadlineMs: 10100 });
    const calls: string[] = [];
    const counting = {
      abemaMediaSourceVerdict: (...args: Parameters<typeof core.abemaMediaSourceVerdict>) => { calls.push('source'); return core.abemaMediaSourceVerdict(...args); },
      abemaReplaySourceBound: (...args: Parameters<typeof core.abemaReplaySourceBound>) => { calls.push('replay'); return core.abemaReplaySourceBound(...args); },
      abemaReplayStreamAllowed: (...args: Parameters<typeof core.abemaReplayStreamAllowed>) => { calls.push('stream'); return core.abemaReplayStreamAllowed(...args); },
      abemaLicenseAllowed: (...args: Parameters<typeof core.abemaLicenseAllowed>) => { calls.push('license'); return core.abemaLicenseAllowed(...args); },
    };
    const bound = protectedAppBinding(packet(), 100, 100000, undefined, counting).episodeId;
    let refused = false;
    try { protectedAppBinding(packet(), 100, 100000, undefined, { ...counting, abemaLicenseAllowed: () => false }); } catch { refused = true; }
    return { bound, calls, refused };
  });
  expect(result).toEqual({ bound: '394-72_s10_p8529', calls: ['stream', 'replay', 'license', 'stream', 'replay'], refused: true });
});
