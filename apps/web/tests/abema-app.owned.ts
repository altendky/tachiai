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
    const { ABEMA_APP_REPLAY: id, eligibleAbemaAppReplay: eligible, validateAbemaAppSelection: validate } = await import('/harness/src/abema-app-replay.ts');
    const cores = await import('/harness/src/abema-media-core.ts');
    const core = await cores.loadAbemaMediaCore(), provider = await cores.loadAbemaProviderCore();
    const eligibleAbemaAppReplay = (value: Record<string, unknown>) => eligible(provider, JSON.stringify(value), value);
    const validateAbemaAppSelection = (...rest: Parameters<typeof validate> extends [any, ...infer R] ? R : never) => validate(core, ...rest);
    const end = Math.floor(Date.now() / 1000) + 600, nonce = 'a'.repeat(32), token = 'OWNED_TOKEN';
    const metadata = { id, playback: { arin: 'OWNED_ARIN' }, label: { free: true }, freeEndAt: end,
      terms: [{ onDemandType: 3, endAt: end }] };
    const browser = { name: 'Chrome', major: '156', os: 'Linux', engine: 'Blink' };
    const manifest = { arin: 'OWNED_MANIFEST', url: 'https://vod-abematv.akamaized.net/program/' + id + '/manifest.mpd?advertised=original%2Bvalue', adInsertion: { mode: 4 } };
    const gateway = { streams: [{ drm: { systemId: '81376844-f976-481e-a84e-cc25d39b0b33', license: {
      urlTemplate: 'https://license.p-c3-e.abema-tv.com/abematv-dash{?t,pt,ct,cid}' } }, manifests: [manifest] }] };
    const selected = { nonce, episodeId: id, arin: 'OWNED_ARIN', expiresAtMs: end * 1000, browser, streamIndex: 0, manifestIndex: 0,
      uri: manifest.url + '&t=' + token + '&enc=clear', licenseUri: 'https://license.p-c3-e.abema-tv.com/abematv-dash?t=' + token + '&ct=program&cid=' + id,
      drm: 'CUSTOM', keySystem: 'CUSTOM', adMode: 'CSAI', gatewayCalls: 1, technology: 'dash', rawKey: false, manifestQuery: [] as { name: string; value: string }[] };
    const eligibility = eligibleAbemaAppReplay(metadata);
    let accepted = false; try { accepted = !!validateAbemaAppSelection(selected, eligibility, nonce, gateway, token, browser); } catch {}
    // Android's rules (#1373): every ad mode its player opens directly, and
    // the provider's manifest-query pairs.
    const modes = [[0, 'NONE'], [1, 'ABEMA_DEFAULT'], ['AD_INSERTION_MODE_CSAI', 'CSAI']].every(([mode, name]) => {
      const modal = structuredClone(gateway); modal.streams[0].manifests[0].adInsertion.mode = mode as number;
      try { return !!validateAbemaAppSelection({ ...selected, adMode: name }, eligibility, nonce, modal, token, browser); } catch { return false; }
    });
    let queried = false;
    try { queried = !!validateAbemaAppSelection({ ...selected, uri: manifest.url + '&utc_timing=true&t=' + token + '&enc=clear',
      manifestQuery: [{ name: 'utc_timing', value: 'true' }] }, eligibility, nonce, gateway, token, browser); } catch {}
    const refusedMetadata = [{ ...metadata, id: 'foreign' }, { ...metadata, label: { free: false } }, { ...metadata, freeEndAt: 1 },
      { ...metadata, rentalInfo: {} }, { ...metadata, trialWatching: { enabled: true } }, { ...metadata, partnerService: { id: null } },
      { ...metadata, partnerContentViewingAuthorities: ['owned'] }, { ...metadata, terms: [] }].every(value => {
      try { eligibleAbemaAppReplay(value); return false; } catch { return true; }
    });
    const refusedBindings = [{ ...selected, nonce: 'b'.repeat(32) }, { ...selected, arin: 'FOREIGN' }, { ...selected, expiresAtMs: selected.expiresAtMs + 1 },
      { ...selected, streamIndex: 1 }, { ...selected, gatewayCalls: 2 }, { ...selected, drm: 'WIDEVINE', keySystem: 'WIDEVINE' },
      { ...selected, uri: selected.uri + '&t=FOREIGN' }, { ...selected, uri: selected.uri.replace('OWNED_TOKEN', 'FOREIGN') },
      { ...selected, uri: selected.uri.replace('original%2Bvalue', 'changed') }, { ...selected, adMode: 'NONE' },
      { ...selected, rawKey: true }, { ...selected, technology: 'hls' }, { ...selected, manifestQuery: [{ name: 'utc_timing', value: 'true' }] },
      { ...selected, uri: selected.uri + '&utc_timing=true' }, { ...selected, manifestQuery: [{ name: 'utc_timing' }] },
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
    const mediaTailor = structuredClone(gateway); mediaTailor.streams[0].manifests[0].adInsertion.mode = 'AD_INSERTION_MODE_MEDIATAILOR' as unknown as number;
    let mediaTailorRefused = false;
    try { validateAbemaAppSelection(selected, eligibility, nonce, mediaTailor, token, browser); } catch { mediaTailorRefused = true; }
    const widevine = structuredClone(gateway); widevine.streams[0].drm.systemId = 'edef8ba9-79d6-4ace-a3c8-27dcd51d21ed';
    let widevineRefused = false;
    try { validateAbemaAppSelection(selected, eligibility, nonce, widevine, token, browser); } catch { widevineRefused = true; }
    return { accepted, modes, queried, refusedMetadata, refusedBindings, duplicateRefused, unknownTemplateRefused, mediaTailorRefused, widevineRefused };
  });
  expect(result).toEqual({ accepted: true, modes: true, queried: true, refusedMetadata: true, refusedBindings: true, duplicateRefused: true,
    unknownTemplateRefused: true, mediaTailorRefused: true, widevineRefused: true });
});

test('guest live channel admission requires one open, non-DRM channel with its own advertised playlist', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { abemaAppLiveChannel: channel } = await import('/harness/src/abema-app-live.ts');
    const core = await (await import('/harness/src/abema-media-core.ts')).loadAbemaProviderCore();
    const abemaAppLiveChannel = (raw: unknown, id: string) => channel(core, JSON.stringify(raw), id);
    const dash = 'https://ds-linear-abematv.akamaized.net/channel/abema-news/1080/playlist.mpd';
    const open = { id: 'abema-news', name: 'News', viewingOpened: true, playback: { dash, hls: 'ignored' }, status: { drm: false } };
    const list = (...channels: unknown[]) => ({ channels: [{ id: 'abema-anime', name: 'Anime', viewingOpened: true, playback: { dash: dash.replace('abema-news', 'abema-anime') } }, ...channels] });
    const outcome = (raw: unknown) => { try { return abemaAppLiveChannel(raw, 'abema-news'); } catch (error) { return { refused: (error as any).notice ?? 'refused' }; } };
    return {
      admitted: outcome(list(open)),
      alternate: outcome(list({ ...open, playback: { dash, yospace: { dash: 'https://alternate.invalid/x.mpd' } } })),
      notOpen: outcome(list({ ...open, viewingOpened: false })),
      drm: outcome(list({ ...open, status: { drm: true } })),
      closedDrm: outcome(list({ ...open, viewingOpened: false, status: { drm: true } })),
      mistypedDrm: outcome(list({ ...open, status: { drm: 'yes' } })),
      refused: [list(), list(open, open), list({ ...open, playback: { dash: dash.replace('abema-news', 'abema-anime') } }),
        list({ ...open, playback: { dash: dash.replace('ds-linear-abematv.akamaized.net', 'foreign.invalid') } }), list({ ...open, playback: { dash: dash + '#x' } }),
        list({ ...open, playback: { dash, yospace: 'x' } }), { channels: [{ id: '../x' }] }, {}].map(value => outcome(value)),
    };
  });
  const dash = 'https://ds-linear-abematv.akamaized.net/channel/abema-news/1080/playlist.mpd';
  expect(result).toEqual({ admitted: { dash }, alternate: { dash, yospace: { dash: 'https://alternate.invalid/x.mpd' } },
    notOpen: { refused: 'channel-not-open' }, drm: { refused: 'preparation-failed' }, closedDrm: { refused: 'channel-not-open' },
    mistypedDrm: { refused: 'preparation-failed' }, refused: Array(8).fill({ refused: 'refused' }) });
});

test('guest broadcast slots: future not started, airing plays the channel, ended needs Free catch-up; DRM, paid and Premium-only refuse', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { ABEMA_APP_GUEST_ACCESS: access, abemaAppSlotPlan } = await import('/harness/src/abema-app-live.ts');
    const core = await (await import('/harness/src/abema-media-core.ts')).loadAbemaProviderCore();
    const now = 1_800_000_000_000, s = now / 1000, dash = 'https://vod-abematv.akamaized.net/slot/SLOT_1/playlist.mpd';
    const ended = { id: 'SLOT_1', channelId: 'abema-news', startAt: s - 7200, endAt: s - 3600, timeshiftEndAt: s + 86400, timeshiftFreeEndAt: s + 3600,
      flags: { timeshift: true, timeshiftFree: true }, broadcastRegionPolicies: { linear: 1, timeshift: 'BROADCAST_REGION_ALLOW_ALL' }, playback: { dash } };
    const plan = (slot: unknown, raw: Record<string, unknown> = {}) => {
      try { return abemaAppSlotPlan(core, JSON.stringify({ slot, ...raw }), 'abema-news', 'SLOT_1', access, now); } catch (error) { return { refused: (error as any).notice ?? 'refused', startMs: (error as any).startMs }; }
    };
    return {
      future: plan({ ...ended, startAt: s + 60, endAt: s + 3600 }),
      airing: plan({ ...ended, startAt: s - 60, endAt: s + 3600, flags: {} }),
      airingPaused: plan({ ...ended, startAt: s - 60, endAt: s + 3600, flags: { paused: true } }),
      airingRegion: plan({ ...ended, startAt: s - 60, endAt: s + 3600, broadcastRegionPolicies: { linear: 2 } }),
      endedFree: plan(ended),
      noFreeEnd: plan({ ...ended, timeshiftFreeEndAt: 0 }),
      premiumOnly: plan({ ...ended, flags: { timeshift: true, timeshiftFree: false } }),
      freeWindowClosed: plan({ ...ended, timeshiftFreeEndAt: s - 1 }),
      timeshiftClosed: plan({ ...ended, timeshiftEndAt: s - 1 }),
      drm: plan({ ...ended, mark: { drm: true } }),
      paid: plan(ended, { payperview: {} }),
      foreign: [plan({ ...ended, id: 'SLOT_2' }), plan({ ...ended, channelId: 'abema-anime' }), plan({ ...ended, startAt: s, endAt: s }),
        plan({ ...ended, playback: { dash: dash.replace('SLOT_1', 'SLOT_2') } }), plan(null)],
    };
  });
  const dash = 'https://vod-abematv.akamaized.net/slot/SLOT_1/playlist.mpd', end = 1_800_000_000_000 + 3600000;
  // A slot that hasn't started carries its scheduled start for waiting (#587).
  // ABEMA's refusals name why (#1753).
  expect(result).toEqual({ future: { refused: 'not-live-yet', startMs: 1_800_000_060_000 }, airing: { mode: 'linear' }, airingPaused: { refused: 'abema-restricted' },
    airingRegion: { refused: 'abema-restricted' }, endedFree: { mode: 'catch-up', playlists: { dash }, expiresAtMs: end },
    noFreeEnd: { mode: 'catch-up', playlists: { dash }, expiresAtMs: 1_800_000_000_000 + 86400000 },
    premiumOnly: { refused: 'abema-not-free' }, freeWindowClosed: { refused: 'abema-window-ended' }, timeshiftClosed: { refused: 'abema-window-ended' },
    drm: { refused: 'abema-restricted' }, paid: { refused: 'abema-restricted' }, foreign: Array(5).fill({ refused: 'refused' }) });
});

test('the public region page must return Japan, NONE division and a reviewed CDN check', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { abemaAppRegion } = await import('/harness/src/abema-app-live.ts');
    const core = await (await import('/harness/src/abema-media-core.ts')).loadAbemaProviderCore();
    const region = { isAllowed: true, status: true, isoCountryCode: 'JP', divisionCode: 0, cdnURL: 'https://ds-glb-linear-abematv.akamaized.net/region', timezone: 'Asia/Tokyo' };
    const html = (value: unknown, suffix = ';') => '<html><script>window.__CLIENT_REGION__ = ' + JSON.stringify(value) + suffix + '</script></html>';
    const outcome = (text: string) => { try { return abemaAppRegion(core, text); } catch (error) { return (error as any).notice ?? 'refused'; } };
    return { admitted: outcome(html(region)), statusOff: outcome(html({ ...region, status: false, cdnURL: 'https://ds-linear-abematv.akamaized.net/region' })),
      refused: [html({ ...region, isoCountryCode: 'US' }), html({ ...region, isAllowed: false }), html({ ...region, divisionCode: 1 }),
        html({ ...region, cdnURL: 'https://foreign.invalid/region' }), html(region, ''), html(region) + html(region),
        html(region).replace('<html>', '<html class="com-application-SorryPage">'), '<html></html>'].map(outcome) };
  });
  expect(result).toEqual({ admitted: { status: true, cdnURL: 'https://ds-glb-linear-abematv.akamaized.net/region' },
    statusOff: { status: false, cdnURL: 'https://ds-linear-abematv.akamaized.net/region' }, refused: Array(8).fill('abema-region-refused') });
});

test('live selection binds the selector output to its channel or slot MPD and composes the ct license', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { validateAbemaAppLiveSelection: validate } = await import('/harness/src/abema-app-live.ts');
    const core = await (await import('/harness/src/abema-media-core.ts')).loadAbemaMediaCore();
    const validateAbemaAppLiveSelection = (raw: unknown, expected: Parameters<typeof validate>[2]) => validate(core, raw, expected);
    const token = 'OWNED_TOKEN', nonce = 'a'.repeat(32), clearKey = 'https://license.p-c3-e.abema-tv.com/abematv-dash';
    const channel = { nonce, contentType: 'channel' as const, channelId: 'abema-news', contentId: 'abema-news', mediaToken: token };
    const uri = 'https://ds-linear-abematv.akamaized.net/channel/abema-news/1080/playlist.mpd?t=' + token + '&enc=clear&dt=pc_chrome&ut=1&sw=0';
    const selected = { nonce, contentType: 'channel', contentId: 'abema-news', uri, clearKey };
    const slotUri = 'https://vod-abematv.akamaized.net/slot/SLOT_1/playlist.mpd?t=' + token + '&enc=clear&dt=pc_unknown&ut=1&ccf=0';
    const slot = validateAbemaAppLiveSelection({ ...selected, contentType: 'slot', contentId: 'SLOT_1', uri: slotUri },
      { ...channel, contentType: 'slot', contentId: 'SLOT_1' });
    const refused = [{ nonce: 'b'.repeat(32) }, { contentId: 'abema-anime' }, { clearKey: clearKey + '?x=1' }, { clearKey: 'https://foreign.invalid/abematv-dash' },
      { uri: uri.replace('enc=clear', 'enc=wv') }, { uri: uri.replace('dt=pc_chrome', 'dt=pc_firefox') }, { uri: uri.replace('&sw=0', '&sw=1') },
      { uri: uri + '&ccf=0' }, { uri: uri.replace(token, 'FOREIGN') }, { extra: true }].map(change => {
      try { validateAbemaAppLiveSelection({ ...selected, ...change }, channel); return false; } catch { return true; }
    });
    return { channel: validateAbemaAppLiveSelection(selected, channel), slot, refused };
  });
  expect(result).toEqual({
    channel: { uri: 'https://ds-linear-abematv.akamaized.net/channel/abema-news/1080/playlist.mpd?t=OWNED_TOKEN&enc=clear&dt=pc_chrome&ut=1&sw=0',
      licenseUri: 'https://license.p-c3-e.abema-tv.com/abematv-dash?t=OWNED_TOKEN&cid=abema-news&ct=channel' },
    slot: { uri: 'https://vod-abematv.akamaized.net/slot/SLOT_1/playlist.mpd?t=OWNED_TOKEN&enc=clear&dt=pc_unknown&ut=1&ccf=0',
      licenseUri: 'https://license.p-c3-e.abema-tv.com/abematv-dash?t=OWNED_TOKEN&cid=SLOT_1&ct=slot' },
    refused: Array(10).fill(true) });
});

test('configured ABEMA resources map to replay, channel and slot scopes only', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { abemaAppResourceScope } = await import('/harness/src/abema-app-scope.ts');
    const id = '00000000-0000-0000-0000-000000000001:00000000-0000-0000-0000-000000000003';
    const outcome = (resource: { kind: string; identity: string; intent: string }) => { try { return abemaAppResourceScope(id, resource); } catch { return 'refused'; } };
    return [outcome({ kind: 'episode', identity: '394-72_s10_p8529', intent: 'VIDEO' }), outcome({ kind: 'channel', identity: 'abema-news', intent: 'CHANNEL' }),
      outcome({ kind: 'slot', identity: 'abema-news/SLOT_1', intent: 'BROADCAST' }), outcome({ kind: 'slot', identity: 'abema-news', intent: 'BROADCAST' }),
      outcome({ kind: 'slot', identity: 'a/b/c', intent: 'BROADCAST' }), outcome({ kind: 'series', identity: 'x', intent: 'COLLECTION' }),
      outcome({ kind: 'channel', identity: '../x', intent: 'CHANNEL' })];
  });
  const sourceId = '00000000-0000-0000-0000-000000000001:00000000-0000-0000-0000-000000000003';
  expect(result).toEqual([{ mode: 'app', sourceId, episodeId: '394-72_s10_p8529' }, { mode: 'live', sourceId, channelId: 'abema-news' },
    { mode: 'live', sourceId, channelId: 'abema-news', slotId: 'SLOT_1' }, 'refused', 'refused', 'refused', 'refused']);
});

// The worker's module boundary (#1221) with owned chunks in the pinned
// bundles' shape: its own source, re-pinned to these chunks, in a real worker.
// ABEMA's legacy selector imports the guest application-key helper (2833)
// through its module graph. Live selection gets an inert 2833 whose exports
// refuse; the owned 2833 factory throws, so selection fails if it ever runs.
test('live selection loads only an inert guest key helper and refuses at SOURCE when selection reads it', async ({ page }) => {
  const result = await page.evaluate(async () => {
    const { default: source } = await import('/harness/src/abema-app-worker.ts?raw') as { default: string };
    const chunk = (id: number, modules: string) => `(globalThis.__LOADABLE_LOADED_CHUNKS__||=[]).push([[${id}],{${modules}}]);`;
    const hex = async (bytes: ArrayBuffer) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
      .map(value => value.toString(16).padStart(2, '0')).join('');
    const url = 'https://linear-abematv.akamaized.net/channel/abema-news/manifest.mpd';
    const run = async (selector: string, contentType = 'channel', isDrm?: boolean, playlists: unknown = { dash: url }) => {
      const texts: Record<string, string> = {
        'support.js': chunk(26, '1(){}'),
        'utilities.js': chunk(9328, '2(){}'),
        'application.js': chunk(6143, '60506(e,t){t.N={browser:{name:"Chrome"},os:{name:"Linux"}}},' +
          '2833(){throw Error("guest key helper evaluated")},67578(e,t,r){const helper=r(2833);t.register=()=>helper.b2(helper.B9())},' +
          '40557(e,t){t.default=()=>{}}'),
        'legacy.js': chunk(8204, `21470(e,t,r){const user=r(67578);t.tw=o=>{${selector}}},68610(e,t){t.Y1={Streaming:"STREAMING"}},` +
          '78307(e,t){t.rC={CLEARKEY:"https://license.p-c3-e.abema-tv.com/abematv-dash"}}'),
      };
      const artifacts = Object.entries(texts).map(([name, text]) => ({ name, bytes: new TextEncoder().encode(text).buffer }));
      const pins = (await Promise.all(artifacts.map(async ({ name, bytes }) => `'${name}': [${bytes.byteLength}, '${await hex(bytes)}'],`))).join('\n');
      const owned = source.replace(/(\/\/ abema-bundles:begin web-worker-pins[^\n]*\n)[\s\S]*?(\n\s*\/\/ abema-bundles:end web-worker-pins)/,
        (_match, begin: string, end: string) => `${begin}const pins = {\n${pins}\n};${end}`);
      if (owned === source) throw Error('Worker pins were not replaced');
      const worker = new Worker(URL.createObjectURL(new Blob([owned], { type: 'text/javascript' })));
      try {
        return await new Promise<Record<string, unknown>>((resolve, reject) => {
          worker.onmessage = event => resolve(JSON.parse(event.data));
          worker.onerror = () => reject(Error('Worker failed'));
          // A replay length's selection (#672) names no content type and passes the slot's DRM mark.
          worker.postMessage({ id: crypto.randomUUID(), phase: isDrm === undefined ? 'live' : 'length', artifacts,
            input: { ...(isDrm === undefined ? { contentType } : { isDrm }), contentId: 'abema-news', playlists,
              mediaToken: 'OWNED_TOKEN', nonce: 'a'.repeat(32), navigator: { userAgent: 'Owned', platform: 'Linux', vendor: '', maxTouchPoints: 0 } } },
          artifacts.map(item => item.bytes));
        });
      } finally { worker.terminate(); }
    };
    const outcome = (reply: Record<string, unknown>) => reply.outcome === 'READY' ? JSON.parse(reply.wire as string).uri : reply.reason;
    const selected = 'return o.sourceParam.playlists.dash+"?t="+o.sourceParam.mediaToken';
    return {
      channel: outcome(await run(selected)),
      slot: outcome(await run(selected, 'slot')),
      // Selection that reaches the guest helper, even one that swallows the
      // refusal, and any other refused module still fail the selection.
      calledHelper: outcome(await run(`user.register();${selected}`)),
      swallowedHelper: outcome(await run(`try{user.register()}catch{}${selected}`)),
      licenseHelper: outcome(await run(`r(40557);${selected}`)),
      length: JSON.parse((await run(`${selected}+"&drm="+o.sourceParam.isDrm+"&cff="+o.sourceParam.cffId`, 'slot', true)).wire as string),
      lengthClear: JSON.parse((await run(`${selected}+"&drm="+o.sourceParam.isDrm`, 'slot', false)).wire as string).uri,
      lengthHelper: outcome(await run(`user.register();${selected}`, 'slot', false)),
      // A replay length passes the slot's playback object unchanged, as Android's; live refuses it.
      lengthPlayback: JSON.parse((await run('return JSON.stringify(o.sourceParam.playlists)', 'slot', false, { hls: 'x', n: [1] })).wire as string).uri,
      livePlayback: outcome(await run(selected, 'slot', undefined, { hls: 'x', n: [1] })),
      lengthArray: outcome(await run(selected, 'slot', false, [url])),
    };
  });
  const uri = 'https://linear-abematv.akamaized.net/channel/abema-news/manifest.mpd?t=OWNED_TOKEN';
  expect(result).toEqual({ channel: uri, slot: uri, calledHelper: 'SOURCE', swallowedHelper: 'SOURCE', licenseHelper: 'SOURCE',
    length: { nonce: 'a'.repeat(32), contentId: 'abema-news', uri: uri + '&drm=true&cff=0' }, lengthClear: uri + '&drm=false', lengthHelper: 'SOURCE',
    lengthPlayback: '{"hls":"x","n":[1]}', livePlayback: 'GLOBALS', lengthArray: 'GLOBALS' });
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
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const requestMs = core.abemaRequestLimits().requestMs;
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
      const guest = await AbemaAppGuest.prepare({ signal: controller.signal, fetch: ownedFetch, lifetimeMs: 15000, requestMs });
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
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const requestMs = core.abemaRequestLimits().requestMs;
      const native = fetch.bind(window); let requests = 0, refused = false;
      const owned: typeof fetch = async (input, options) => {
        const uri = String(input); if (new URL(uri).origin === location.origin) return native(input, options);
        requests++;
        if (requests === 1) return Response.json({ user_id: 'OWNED_USER', access_token: 'OWNED_BEARER' });
        return Response.json({ profile: { userId: 'FOREIGN_USER' } });
      };
      try { await AbemaAppGuest.prepare({ signal: new AbortController().signal, fetch: owned, lifetimeMs: 15000, requestMs }); } catch { refused = true; }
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
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const requestMs = core.abemaRequestLimits().requestMs;
      const native = fetch.bind(window); let requests = 0, refused = false;
      const owned: typeof fetch = (input, options) => {
        if (new URL(String(input)).origin !== location.origin) { requests++; return Promise.reject(Error('Unexpected provider operation')); }
        return native(input, options);
      };
      try { await AbemaAppGuest.prepare({ signal: new AbortController().signal, fetch: owned, lifetimeMs: 15000, requestMs }); } catch { refused = true; }
      return { requests, refused, removed: document.querySelectorAll('iframe').length === 0 };
    });
    expect(result).toEqual({ requests: 0, refused: true, removed: true });
  });

  test('caller abort retires a pending guest request without profile/token adoption', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const { AbemaAppGuest } = await import('/harness/src/abema-app-guest.ts');
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const requestMs = core.abemaRequestLimits().requestMs;
      const controller = new AbortController(), native = fetch.bind(window); let requests = 0, entered!: () => void;
      const atGuest = new Promise<void>(resolve => { entered = resolve; });
      const owned: typeof fetch = (input, options) => {
        if (new URL(String(input)).origin === location.origin) return native(input, options);
        requests++; entered(); return new Promise((_resolve, reject) => {
          options!.signal!.addEventListener('abort', () => reject(new DOMException('Owned abort', 'AbortError')), { once: true });
        });
      };
      const preparing = AbemaAppGuest.prepare({ signal: controller.signal, fetch: owned, lifetimeMs: 15000, requestMs });
      await atGuest; controller.abort(); let refused = false; try { await preparing; } catch { refused = true; }
      return { requests, refused, removed: document.querySelectorAll('iframe').length === 0 };
    });
    expect(result).toEqual({ requests: 1, refused: true, removed: true });
  });

  // Android's helper times each request with the shared core's limit and ends
  // a request that outlives it as a preparation timeout (#1258).
  test('a guest request that outlives the core limit fails as Android\'s preparation timeout', async ({ page }) => {
    test.setTimeout(90000);
    const result = await page.evaluate(async () => {
      const { AbemaAppGuest } = await import('/harness/src/abema-app-guest.ts');
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const requestMs = core.abemaRequestLimits().requestMs;
      const native = fetch.bind(window); let requests = 0, sent = 0;
      const owned: typeof fetch = (input, options) => {
        if (new URL(String(input)).origin === location.origin) return native(input, options);
        requests++;
        if (requests === 1) return Promise.resolve(Response.json({ user_id: 'OWNED_USER', access_token: 'OWNED_BEARER' }));
        sent = performance.now();
        return new Promise((_resolve, reject) => {
          options!.signal!.addEventListener('abort', () => reject(new DOMException('Owned abort', 'AbortError')), { once: true });
        });
      };
      let failure: unknown;
      try { await AbemaAppGuest.prepare({ signal: new AbortController().signal, fetch: owned, lifetimeMs: 60000, requestMs }); }
      catch (error) { failure = (error as any)?.failure; }
      return { requestMs, requests, waited: performance.now() - sent, failure, removed: document.querySelectorAll('iframe').length === 0 };
    });
    expect(result.requestMs).toBe(15000);
    expect(result.waited).toBeGreaterThanOrEqual(result.requestMs - 50);
    expect(result.waited).toBeLessThan(result.requestMs + 5000);
    expect({ requests: result.requests, failure: result.failure, removed: result.removed }).toEqual({ requests: 2,
      failure: { stage: 'timeout', phase: 'profile', reason: 'preparation-timeout' }, removed: true });
  });

  test('actual pinned worker selects guest live channel and slot sources through the unchanged legacy selector', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const { AbemaAppGuest } = await import('/harness/src/abema-app-guest.ts');
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const requestMs = core.abemaRequestLimits().requestMs;
      const { protectedAppBinding } = await import('/harness/src/abema-protected-binding.ts');
      const native = fetch.bind(window), sourceId = '00000000-0000-0000-0000-000000000001:00000000-0000-0000-0000-000000000003';
      const s = Math.floor(Date.now() / 1000), operations: string[] = [];
      const channels = { channels: [{ id: 'abema-news', name: 'News', viewingOpened: true, status: { drm: false },
        playback: { dash: 'https://ds-linear-abematv.akamaized.net/channel/abema-news/1080/playlist.mpd' } }] };
      const region = { isAllowed: true, status: false, isoCountryCode: 'JP', divisionCode: 0, cdnURL: 'https://ds-glb-linear-abematv.akamaized.net/region' };
      const slot = { id: 'SLOT_1', channelId: 'abema-news', startAt: s - 7200, endAt: s - 3600, timeshiftEndAt: s + 86400, timeshiftFreeEndAt: s + 3600,
        flags: { timeshift: true, timeshiftFree: true }, broadcastRegionPolicies: { linear: 1, timeshift: 1 },
        playback: { dash: 'https://vod-abematv.akamaized.net/slot/SLOT_1/playlist.mpd' },
        timelineThumbComponent: { urlPrefix: 'https://image.p-c2-x.abema-tv.com/media/slots/SLOT_1/rec-1/timeline', extension: 'png' } };
      const owned: typeof fetch = async (input, options) => {
        const uri = String(input); if (new URL(uri).origin === location.origin) return native(input, options);
        if (uri === 'https://abema.tv/api/auth/login/guest') { operations.push('guest'); return Response.json({ user_id: 'OWNED_USER', access_token: 'OWNED_BEARER' }); }
        if (uri === 'https://api.p-c3-e.abema-tv.com/v1/users/OWNED_USER') { operations.push('profile'); return Response.json({ profile: { userId: 'OWNED_USER' } }); }
        if (uri.startsWith('https://api.p-c3-e.abema-tv.com/v1/media/token?')) { operations.push('token'); return Response.json({ token: 'OWNED_TOKEN' }); }
        if (uri === 'https://api.abema.io/v1/channels') { operations.push('channels'); return Response.json(channels); }
        if (uri === 'https://abema.tv/now-on-air/abema-news') { operations.push('region'); return new Response('<script>window.__CLIENT_REGION__ = ' + JSON.stringify(region) + ';</script>'); }
        if (uri === 'https://api.p-c3-e.abema-tv.com/v1/media/slots/SLOT_1?include=payperview' && new Headers(options?.headers).get('Authorization') === 'Bearer OWNED_BEARER') {
          operations.push('slot'); return Response.json({ slot });
        }
        throw Error('Foreign owned operation');
      };
      const packets = [], timelines: (string | null)[] = [];
      for (const scope of [{ mode: 'live', sourceId, channelId: 'abema-news' }, { mode: 'live', sourceId, channelId: 'abema-news', slotId: 'SLOT_1' }] as const) {
        const guest = await AbemaAppGuest.prepare({ signal: new AbortController().signal, fetch: owned, lifetimeMs: 15000, requestMs,
          timeline: prefix => { timelines.push(prefix ?? null); } });
        try {
          const packet = await guest.live(scope), sample = performance.now();
          const binding = protectedAppBinding({ request: packet.request, userId: packet.userId, licenseUri: packet.licenseUri, deadlineMs: sample + 500000 }, sample, Date.now(), scope);
          packets.push({ live: binding.live, enc: new URL(packet.request.uri).searchParams.get('enc'), ct: new URL(packet.licenseUri).searchParams.get('ct') });
        } finally { guest.close(); }
      }
      return { operations, packets, timelines };
    });
    // A catch-up names its timeline thumbnails for scrub previews (#673); a channel has none.
    expect(result).toEqual({ operations: ['guest', 'profile', 'token', 'channels', 'guest', 'profile', 'token', 'region', 'slot'],
      packets: [{ live: { type: 'channel', id: 'abema-news' }, enc: 'clear', ct: 'channel' }, { live: { type: 'slot', id: 'SLOT_1' }, enc: 'clear', ct: 'slot' }],
      timelines: [null, 'https://image.p-c2-x.abema-tv.com/media/slots/SLOT_1/rec-1/timeline'] });
  });

  test.describe('headed actual navigator source selection', () => {
    test('two configured episodes use fresh guests and independently bound packets through unchanged factories', async ({ page }) => {
      const result = await page.evaluate(async () => {
        const { AbemaAppGuest } = await import('/harness/src/abema-app-guest.ts');
        const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const requestMs = core.abemaRequestLimits().requestMs;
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
        const guest = await AbemaAppGuest.prepare({ signal: new AbortController().signal, fetch: owned, lifetimeMs: 15000, requestMs });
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
