import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { TWITCH_PROOF_CLIENT, TWITCH_PROOF_SCOPE } from './twitch-policy';

// A master playlist that is no playlist is refused by the core's playlist
// admission (#1497), as Android's parser; one Shaka cannot parse is Shaka's.
for (const refusal of ['fetch-rejected', 'http-status', 'sdk', 'playlist-unsupported'] as const) test(`owned failure status belongs to its request after a successful manifest (${refusal})`, async ({page, baseURL}) => {
  let revocations = 0, masters = 0, children = 0, unexpected = 0;
  await page.route('**/*', async route => {
    const uri = new URL(route.request().url());
    if (uri.origin === new URL(baseURL!).origin) { await route.continue(); return; }
    const json = (body: unknown) => route.fulfill({json: body});
    if (uri.href === 'https://id.twitch.tv/oauth2/device') await json({device_code: 'synthetic-device', user_code: 'TEST1234',
      verification_uri: 'https://www.twitch.tv/activate', expires_in: 600, interval: 1});
    else if (uri.href === 'https://id.twitch.tv/oauth2/token') await json({access_token: 'synthetic-browser-grant', token_type: 'bearer', refresh_token: 'synthetic-unused-refresh', scope: [TWITCH_PROOF_SCOPE], expires_in: 3600});
    else if (uri.href === 'https://id.twitch.tv/oauth2/validate') await json({client_id: TWITCH_PROOF_CLIENT, scopes: [TWITCH_PROOF_SCOPE], user_id: '12345', expires_in: 3600});
    else if (uri.href === 'https://id.twitch.tv/oauth2/revoke') { revocations++; await route.fulfill({status: 200, body: ''}); }
    else if (uri.href === 'https://gql.twitch.tv/gql') await json({data: {videoPlaybackAccessToken: {signature: 'synthetic', value: '{}'}}});
    else if (uri.origin === 'https://usher.ttvnw.net' && uri.pathname === '/vod/v2/2080217716.m3u8') {
      masters++;
      await route.fulfill({status: 200, contentType: 'application/vnd.apple.mpegurl',
        body: refusal === 'playlist-unsupported' ? 'PRIVATE_INVALID_MANIFEST' : refusal === 'sdk' ? '#EXTM3U\nPRIVATE_INVALID_MANIFEST\n' : '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nchild.m3u8\n'});
    } else if (uri.origin === 'https://usher.ttvnw.net' && uri.pathname === '/vod/v2/child.m3u8') {
      children++;
      if (refusal === 'http-status') await route.fulfill({status: 403, body: 'PRIVATE_REFUSAL_BODY'});
      else await route.abort('failed');
    } else { unexpected++; await route.abort(); }
  });
  await page.goto('twitch-proof.html'); await page.waitForFunction(() => Boolean((window as any).twitchProof));
  await page.evaluate(() => (window as any).twitchProof.begin());
  await expect.poll(() => page.evaluate(() => (window as any).twitchProof.poll())).toBe('authorized');
  expect(await page.evaluate(() => (window as any).twitchProof.prepare('replay:2080217716'))).toBe('refused');
  const diagnostic = await page.evaluate(() => (window as any).twitchProof.diagnostic());
  expect(diagnostic).toMatchObject({stage: 'player-load', media: {refusal}});
  if (refusal === 'http-status') expect(diagnostic.http).toBe(403);
  // The refused playlist was answered; its body is what the core refused.
  else if (refusal === 'playlist-unsupported') expect(diagnostic.http).toBe(200);
  else expect(diagnostic.http).toBeUndefined();
  expect(JSON.stringify(diagnostic)).not.toContain('PRIVATE');
  expect(await page.evaluate(() => (window as any).twitchProof.close())).toEqual({media: 'destroyed', grant: 'revoked'});
  expect(await page.evaluate(() => (window as any).twitchProof.diagnostic())).toEqual(diagnostic);
  await expect(page.locator('video')).toHaveCount(0);
  // A playlist without an answer is tried again six times, as the core's
  // retry rule says (#1279); a 403 is not.
  expect(masters).toBe(1); expect(children).toBe(refusal === 'sdk' || refusal === 'playlist-unsupported' ? 0 : refusal === 'fetch-rejected' ? 7 : 1);
  expect(revocations).toBe(1); expect(unexpected).toBe(0);
});

for (const lifetime of ['finite', 'bounded-unknown'] as const) test(`owned provider host decodes only synthetic fixture media and cleans up (${lifetime})`, async ({ page, baseURL }) => {
  let revocations = 0;
  let unexpected = 0;
  await page.route('**/*', async (route) => {
    const uri = new URL(route.request().url());
    if (uri.origin === new URL(baseURL!).origin) { await route.continue(); return; }
    const json = (body: unknown) => route.fulfill({ json: body });
    if (uri.href === 'https://id.twitch.tv/oauth2/device') {
      await json({ device_code: 'synthetic-device', user_code: 'TEST1234',
        verification_uri: 'https://www.twitch.tv/activate', expires_in: 600, interval: 1 });
    } else if (uri.href === 'https://id.twitch.tv/oauth2/token') {
      await json({ access_token: 'synthetic-browser-grant', token_type: 'bearer', refresh_token: 'synthetic-unused-refresh', scope: [TWITCH_PROOF_SCOPE],
        ...(lifetime === 'finite' ? { expires_in: 3600 } : {}) });
    } else if (uri.href === 'https://id.twitch.tv/oauth2/validate') {
      await json({ client_id: TWITCH_PROOF_CLIENT, scopes: [TWITCH_PROOF_SCOPE], user_id: '12345',
        expires_in: lifetime === 'finite' ? 3600 : 0 });
    } else if (uri.href === 'https://id.twitch.tv/oauth2/revoke') {
      revocations++;
      await route.fulfill({ status: 200, body: '' });
    } else if (uri.href === 'https://gql.twitch.tv/gql') {
      await json({ data: { videoPlaybackAccessToken: { signature: 'synthetic', value: '{}' } } });
    } else if (uri.origin === 'https://usher.ttvnw.net') {
      const file = uri.pathname === '/vod/v2/2080217716.m3u8' ? 'master.m3u8' : uri.pathname.split('/').at(-1)!;
      if (!/^(master|media_[01])\.m3u8$|^init-stream[01]\.m4s$|^chunk-stream[01]-[0-9]{5}\.m4s$/.test(file)) {
        unexpected++; await route.abort(); return;
      }
      const body = await readFile(resolve('build/public/media/a', file));
      await route.fulfill({ body, contentType: file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4' });
    } else { unexpected++; await route.abort(); }
  });
  await page.goto('twitch-proof.html');
  await page.waitForFunction(() => Boolean((window as any).twitchProof));
  expect(await page.evaluate(() => (window as any).twitchProof.sample())).toEqual({ state: 'unavailable' });
  expect(await page.evaluate(() => (window as any).twitchProof.prepare('live:unapproved'))).toBe('refused');
  await page.evaluate(() => (window as any).twitchProof.begin());
  await expect.poll(() => page.evaluate(() => (window as any).twitchProof.poll())).toBe('authorized');
  expect(await page.evaluate(() => (window as any).twitchProof.prepare('replay:2080217716'))).toBe('ready');
  const readyDiagnostic = await page.evaluate(() => (window as any).twitchProof.diagnostic());
  expect(readyDiagnostic).toMatchObject({ stage: 'player-ready', http: 200, media: { method: 'GET' } });
  expect(readyDiagnostic.media.refusal).toBeUndefined(); // Buffering can already have another request in flight.
  await page.getByRole('button', { name: 'Play diagnostic' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).twitchProof.sample().seconds)).toBeGreaterThan(0.25);
  const sample = await page.evaluate(() => (window as any).twitchProof.sample());
  expect(sample.width).toBe(640); expect(sample.height).toBe(360);
  expect(sample.selected).toBe('replay:2080217716'); expect(sample.muted).toBe(true);
  expect(await page.evaluate(() => (window as any).twitchProof.seek(5000n))).toBe('unsupported');
  expect(await page.evaluate(() => (window as any).twitchProof.sample().seconds)).toBeLessThan(5);
  await page.evaluate(() => (window as any).twitchProof.stopPlayer());
  await page.route('https://usher.ttvnw.net/**', (route) => route.fulfill({ status: 403, body: 'synthetic-private-response' }));
  expect(await page.evaluate(() => (window as any).twitchProof.prepare('replay:2080217716'))).toBe('refused');
  expect(await page.evaluate(() => (window as any).twitchProof.diagnostic())).toMatchObject({ stage: 'player-load', http: 403,
    media: { checkpoint: 'response', refusal: 'http-status', requestKind: 'manifest', method: 'GET', sdkCategory: 1, sdkCode: 1002 } });
  expect(await page.evaluate(() => (window as any).twitchProof.close())).toEqual({ media: 'destroyed', grant: 'revoked' });
  expect(await page.evaluate(() => (window as any).twitchProof.close())).toEqual({ media: 'destroyed', grant: 'revoked' });
  expect(await page.evaluate(() => (window as any).twitchProof.prepare('replay:2080217716'))).toBe('refused');
  await expect(page.locator('video')).toHaveCount(0);
  expect(revocations).toBe(1); expect(unexpected).toBe(0);
});

// The core's usable answer is explicitly not forbidden without its reason.
for (const fixture of [
  { authorization: { isForbidden: false, forbiddenReasonCode: 'NONE' }, status: 'not-forbidden', reason: 'absent', manifestEndpoint: 'unversioned-live' },
  { authorization: { isForbidden: false, forbiddenReasonCode: 'NONE' }, status: 'not-forbidden', reason: 'absent' },
  { authorization: { isForbidden: true, forbiddenReasonCode: 'GEOBLOCKED' }, status: 'forbidden', reason: 'GEOBLOCKED' },
  { authorization: { isForbidden: false, forbiddenReasonCode: 'UNAUTHORIZED' }, status: 'unavailable', reason: 'UNAUTHORIZED' },
  { authorization: undefined, status: 'unavailable', reason: 'absent' },
] as const) test(`live source permission gates owned player creation and retains bounded diagnostics: ${fixture.status}/${fixture.reason}/${'manifestEndpoint' in fixture ? fixture.manifestEndpoint : 'v2'}`, async ({ page, baseURL }) => {
  const manifestEndpoint = 'manifestEndpoint' in fixture ? fixture.manifestEndpoint : 'v2';
  let revoked = 0, mediaRequests = 0, unexpected = 0, backendMatched = false;
  await page.route('**/*', async route => {
    const uri = new URL(route.request().url());
    if (uri.origin === new URL(baseURL!).origin) { await route.continue(); return; }
    const json = (body: unknown) => route.fulfill({ json: body });
    if (uri.href === 'https://id.twitch.tv/oauth2/device') await json({ device_code: 'synthetic-device', user_code: 'TEST1234',
      verification_uri: 'https://www.twitch.tv/activate', expires_in: 600, interval: 1 });
    else if (uri.href === 'https://id.twitch.tv/oauth2/token') await json({ access_token: 'synthetic-browser-grant', token_type: 'bearer', refresh_token: 'synthetic-unused-refresh', scope: [TWITCH_PROOF_SCOPE], expires_in: 3600 });
    else if (uri.href === 'https://id.twitch.tv/oauth2/validate') await json({ client_id: TWITCH_PROOF_CLIENT,
      scopes: [TWITCH_PROOF_SCOPE], user_id: '12345', expires_in: 3600 });
    else if (uri.href === 'https://id.twitch.tv/oauth2/revoke') { revoked++; await route.fulfill({ status: 200, body: '' }); }
    else if (uri.href === 'https://gql.twitch.tv/gql') {
      const body = route.request().postDataJSON();
      expect(body.query).toContain('playerBackend: "mediaplayer"');
      expect(body.query).toContain('authorization { isForbidden forbiddenReasonCode }');
      await json({ data: { streamPlaybackAccessToken: { signature: 'synthetic', value: '{}',
        ...(fixture.authorization ? { authorization: fixture.authorization } : {}) } } });
    } else if (uri.origin === 'https://usher.ttvnw.net') {
      mediaRequests++;
      const first = uri.pathname === (manifestEndpoint === 'unversioned-live' ?
        '/api/channel/hls/virtualjapan.m3u8' : '/api/v2/channel/hls/virtualjapan.m3u8');
      if (first) backendMatched = uri.searchParams.get('player_backend') === 'mediaplayer';
      const file = first ? 'master.m3u8' : uri.pathname.split('/').at(-1)!;
      if (!/^(master|media_[01])\.m3u8$|^init-stream[01]\.m4s$|^chunk-stream[01]-[0-9]{5}\.m4s$/.test(file)) {
        unexpected++; await route.abort(); return;
      }
      await route.fulfill({ body: await readFile(resolve('build/public/media/a', file)),
        contentType: file.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4' });
    } else { unexpected++; await route.abort(); }
  });
  await page.goto('twitch-proof.html'); await page.waitForFunction(() => Boolean((window as any).twitchProof));
  await page.evaluate(endpoint => (window as any).twitchProof.begin(endpoint), manifestEndpoint);
  await expect.poll(() => page.evaluate(() => (window as any).twitchProof.poll())).toBe('authorized');
  await page.evaluate(() => {
    const create = document.createElement.bind(document); (window as any).videoCreations = 0;
    document.createElement = ((tag: string, options?: ElementCreationOptions) => {
      if (tag.toLowerCase() === 'video') (window as any).videoCreations++;
      return create(tag, options);
    }) as typeof document.createElement;
  });
  const allowed = fixture.status === 'not-forbidden';
  expect(await page.evaluate(() => (window as any).twitchProof.prepare('live:virtualjapan'))).toBe(allowed ? 'ready' : 'refused');
  expect(await page.evaluate(() => (window as any).twitchProof.diagnostic())).toMatchObject({
    stage: allowed ? 'player-ready' : 'source-access', http: 200, livePermission: { status: fixture.status, reason: fixture.reason } });
  if (allowed) {
    await page.getByRole('button', { name: 'Play diagnostic' }).click();
    await expect.poll(() => page.evaluate(() => (window as any).twitchProof.sample().seconds)).toBeGreaterThan(.25);
    expect(await page.evaluate(() => (window as any).twitchProof.sample().width)).toBe(640);
    expect(backendMatched).toBe(true); expect(mediaRequests).toBeGreaterThan(0);
  } else {
    expect(mediaRequests).toBe(0); expect(await page.evaluate(() => (window as any).videoCreations)).toBe(0);
    expect(await page.evaluate(() => (window as any).twitchProof.sample())).toEqual({ state: 'unavailable' });
  }
  expect(await page.evaluate(() => (window as any).twitchProof.close())).toEqual({ media: 'destroyed', grant: 'revoked' });
  expect(await page.evaluate(() => (window as any).twitchProof.diagnostic().livePermission)).toEqual({ status: fixture.status, reason: fixture.reason });
  expect(revoked).toBe(1); expect(unexpected).toBe(0);
});
