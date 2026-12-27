import { test, expect } from '@playwright/test';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';

test('actual controlled DASH decode and advancement under denied encrypted-media policy, then shared cleanup', async ({ page }) => {
  await page.goto('./');
  const prepared = await page.evaluate(async () => {
    const { AbemaPlayback } = await import('/harness/src/abema-playback.ts');
    const manifest = new URL('/harness/media/a/manifest.mpd', location.href).href;
    const proof = (window as any).abemaFixture = new AbemaPlayback(document.body, { manifest,
      media: (uri: string) => new URL(uri).origin === location.origin && new URL(uri).pathname.startsWith('/harness/media/a/') && !new URL(uri).search });
    const button = document.createElement('button'); button.textContent = 'Fixture play'; button.onclick = () => { void proof.play(); }; document.body.append(button);
    const prepared = await proof.prepare(manifest, 'a'.repeat(32), 20000);
    return { prepared, evidence: proof.evidence() };
  });
  expect(prepared.prepared, JSON.stringify(prepared.evidence)).toBe('ready');
  await page.getByRole('button', { name: 'Fixture play' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).abemaFixture.evidence().frames)).toBeGreaterThan(2);
  await expect.poll(() => page.evaluate(() => (window as any).abemaFixture.evidence().advancedMs)).toBeGreaterThan(1000);
  const state = await page.evaluate(() => (window as any).abemaFixture.evidence());
  expect(state.boundary).toBe('NONE'); expect(state.width).toBe(640); expect(state.height).toBe(360);
  expect(state.counts.initialization).toBeGreaterThan(0); expect(state.counts.segment).toBeGreaterThan(0);
  expect(state.counts.deniedDrm).toBe(0);
  expect(state.formats.video?.codec).toBe('AVC');
  const retired = await page.evaluate(async () => {
    const proof = (window as any).abemaFixture;
    const before = proof.evidence();
    const cleanup = await Promise.all([proof.close(), proof.close()]);
    const after = proof.evidence();
    const numeric = (value: any) => ({ frames: value.frames, advancedMs: value.advancedMs, width: value.width, height: value.height });
    return { cleanup, before: numeric(before), after: numeric(after), boundary: after.boundary };
  });
  expect(retired.cleanup).toEqual(['confirmed', 'confirmed']);
  expect(retired.after).toEqual(retired.before); expect(retired.boundary).toBe('CANCELLED');
  expect(await page.evaluate(() => (window as any).abemaFixture.evidence().formats)).toEqual({ basis: 'last-sdk-buffered-playhead' });
});

test('actual decoded observations survive automatic failure while retired frame callbacks are ignored', async ({ page }) => {
  await page.goto('./');
  const ready = await page.evaluate(async () => {
    const { AbemaPlayback } = await import('/harness/src/abema-playback.ts');
    const manifest = new URL('/harness/media/a/manifest.mpd', location.href).href;
    const proof = (window as any).abemaFailure = new AbemaPlayback(document.body, { manifest,
      media: (uri: string) => uri.startsWith(new URL('/harness/media/a/', location.href).href) });
    const ready = await proof.prepare(manifest, 'a'.repeat(32), 20000);
    const video = (proof as any).video, request = video.requestVideoFrameCallback.bind(video);
    video.requestVideoFrameCallback = (callback: VideoFrameRequestCallback) => {
      (window as any).retiredFrameCallback = callback; return request(callback);
    };
    const button = document.createElement('button'); button.textContent = 'Decode before failure';
    button.onclick = () => { void proof.play(); }; document.body.append(button);
    return ready;
  });
  expect(ready).toBe('ready'); await page.getByRole('button', { name: 'Decode before failure' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).abemaFailure.evidence().advancedMs)).toBeGreaterThan(1000);
  const result = await page.evaluate(async () => {
    const proof = (window as any).abemaFailure, video = proof.video;
    const numeric = (value: any) => ({ frames: value.frames, advancedMs: value.advancedMs, width: value.width, height: value.height });
    const before = numeric(proof.evidence());
    try { proof.policy.fail('LIMIT'); } catch {} // Existing failure path closes automatically.
    const cleanup = await proof.close(), after = proof.evidence();
    (window as any).retiredFrameCallback(0, { mediaTime: 99, width: 8192, height: 8192 });
    return { before, after: numeric(after), late: numeric(proof.evidence()), cleanup, boundary: after.boundary, stage: after.stage,
      formats: after.formats, elementWidth: video.videoWidth, elementHeight: video.videoHeight };
  });
  expect(result.before.frames).toBeGreaterThan(2); expect(result.before.width).toBe(640); expect(result.before.height).toBe(360);
  expect(result.after).toEqual(result.before); expect(result.late).toEqual(result.before);
  expect(result.cleanup).toBe('confirmed'); expect(result.stage).toBe('cleanup'); expect(result.boundary).toBe('LIMIT');
  expect(result.formats).toEqual({ basis: 'last-sdk-buffered-playhead' });
  expect(result.elementWidth).toBe(0); expect(result.elementHeight).toBe(0);
});

test('XML preflight, auxiliary request types and source expiry fail before network admission', async ({ page }) => {
  await page.goto('./');
  const result = await page.evaluate(async () => {
    const { AbemaDashPolicy } = await import('/harness/src/abema-dash-policy.ts');
    const admissionLimits = await (await import('/harness/tests/abema-sdk.ts')).declaredLimits();
    const uri = 'https://linear-abematv.akamaized.net/channel/abema-news/manifest.mpd?t=synthetic';
    const audit = (body: string) => { const policy = new AbemaDashPolicy(uri, 'a'.repeat(32), 10000, undefined, undefined, false, false, undefined, admissionLimits);
      try { policy.audit(new TextEncoder().encode(body)); } catch {} return policy.boundary; };
    const root = (body: string) => '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011">' + body + '</MPD>';
    const boundaries = [audit(root('<Period><ContentProtection/></Period>')), audit(root('<UTCTiming/><Period/>')),
      audit(root('<Period><SegmentBase/></Period>')), audit(root('<Location>https://foreign.invalid/x</Location><Period/>')),
      audit('<!DOCTYPE MPD><MPD/>'), audit(root('<UTCTiming/>'))];
    const types = [2, 6, 5, 4]; // Pinned LICENSE, KEY, SERVER_CERTIFICATE, TIMING.
    const denied = [];
    for (const type of types) { const policy = new AbemaDashPolicy(uri, 'a'.repeat(32), 10000, undefined, undefined, false, false, undefined, admissionLimits);
      try { await policy.admit(type as any, { method: 'GET', body: null, uris: [uri], headers: {} } as any); } catch {}
      denied.push(policy.boundary); }
    let clock = 0;
    const expired = new AbemaDashPolicy(uri, 'a'.repeat(32), 1, () => true, () => clock);
    clock = 2; try { expired.active(); } catch {}
    return { boundaries, denied, expired: expired.boundary };
  });
  // Android's parser ignores UTCTiming and plays a single-file representation;
  // a manifest without a period is refused, as Android refuses it (#1375).
  expect(result.boundaries).toEqual(['PROTECTION', 'NONE', 'NONE', 'AUXILIARY', 'MANIFEST', 'LIMIT']);
  expect(result.denied).toEqual(['PROTECTION', 'PROTECTION', 'PROTECTION', 'AUXILIARY']);
  expect(result.expired).toBe('EXPIRED');
});

test('features Android ignores pass the audit and are removed before the SDK reads the manifest', async ({ page }) => {
  await page.goto('./');
  const results = await page.evaluate(async () => { const admissionLimits = await (await import('/harness/tests/abema-sdk.ts')).declaredLimits();
    return import('/harness/src/abema-dash-policy.ts').then(({ AbemaDashPolicy }) => {
    const uri = 'https://linear-abematv.akamaized.net/channel/abema-news/manifest.mpd?t=synthetic';
    const privateValue = 'PRIVATE_AUXILIARY_VALUE';
    // Android's Media3 parser reads none of these (#1375): it uses the
    // device's clock for every manifest and does not follow XLink, content
    // steering, MPD patches, XInclude or a template's index.
    const cases = ['<ContentSteering>' + privateValue + '</ContentSteering><Period/>', '<PatchLocation>' + privateValue + '</PatchLocation><Period/>',
      '<Period xmlns:x="http://www.w3.org/1999/xlink" x:href="' + privateValue + '" x:actuate="onLoad"/>',
      '<Period xmlns:xlink="urn:other" xlink:href="' + privateValue + '"/>',
      '<xi:include xmlns:xi="http://www.w3.org/2001/XInclude" href="' + privateValue + '"/><Period/>',
      '<Period><AdaptationSet><SegmentTemplate index="' + privateValue + '" media="$Number$.m4s"/></AdaptationSet></Period>',
      '<Period><UTCTiming schemeIdUri="urn:mpeg:dash:utc:http-head:2014" value="' + privateValue + '"/></Period>',
      ...['direct:2014', 'direct:2012', 'http-head:2014', 'http-xsdate:2014', 'http-iso:2014', 'ntp:2014', 'unknown:2014', ''].map(
        scheme => '<UTCTiming schemeIdUri="' + (scheme ? 'urn:mpeg:dash:utc:' + scheme : '') + '" value="' + privateValue + '"/><Period/>'),
      '<UTCTiming schemeIdUri="urn:mpeg:dash:utc:direct:2014" value="2024-02-30T00:00:00Z"/><Period/>'];
    const audit = (body: string) => {
      const policy = new AbemaDashPolicy(uri, 'a'.repeat(32), 10000, undefined, undefined, false, false, undefined, admissionLimits);
      const bytes = new TextEncoder().encode('<MPD xmlns="urn:mpeg:dash:schema:mpd:2011">' + body + '</MPD>');
      try { policy.audit(bytes); } catch {}
      const parsed = new TextDecoder().decode((policy as any).withoutIgnoredFeatures(bytes));
      return { boundary: policy.boundary, reason: policy.auxiliaryReason, removed: !parsed.includes(privateValue) && !/UTCTiming|XInclude|ContentSteering|PatchLocation|x:href|index=/.test(parsed),
        period: parsed.includes('Period'), template: !parsed.includes('SegmentTemplate') || parsed.includes('media="$Number$.m4s"') };
    };
    const refused = (body: string) => {
      const policy = new AbemaDashPolicy(uri, 'a'.repeat(32), 10000, undefined, undefined, false, false, undefined, admissionLimits);
      try { policy.audit(new TextEncoder().encode('<MPD xmlns="urn:mpeg:dash:schema:mpd:2011">' + body + '</MPD>')); } catch {}
      policy.close(); // Retirement and later failure must not relabel the first refusal.
      return { boundary: policy.boundary, reason: policy.auxiliaryReason, ended: policy.lifetime.signal.aborted, counts: policy.counts };
    };
    return { ignored: cases.map(audit), unchanged: audit('<Location>' + uri + '</Location><Period/>'),
      location: refused('<Location>' + privateValue + '</Location><Period/>'),
      relative: audit('<Location>manifest.mpd?t=synthetic</Location><Period/>'),
      spaced: refused('<Location> ' + uri + '</Location><Period/>'),
      protection: refused('<UTCTiming xmlns:cenc="urn:mpeg:cenc:2013" cenc:default_KID="' + privateValue + '"/><Period/>') };
  }); });
  for (const item of results.ignored) expect(item).toEqual({ boundary: 'NONE', reason: undefined, removed: true, period: true, template: true });
  expect(results.unchanged).toMatchObject({ boundary: 'NONE', removed: true });
  expect(results.relative).toMatchObject({ boundary: 'NONE' });
  for (const item of [results.location, results.spaced]) {
    expect(item).toEqual({ boundary: 'AUXILIARY', reason: 'CHANGED_LOCATION', ended: true,
      counts: { manifest: 0, index: 0, initialization: 0, segment: 0, deniedDrm: 0 } });
  }
  expect(results.protection.boundary).toBe('PROTECTION'); expect(results.protection.reason).toBeUndefined();
  expect(JSON.stringify(results)).not.toContain('PRIVATE_AUXILIARY_VALUE');
});

// The core's model rules (#1375), as Android applies them while Media3
// builds its model: timelines expand as Media3 expands them.
test('segment timelines, base URLs and periods follow the core model rules', async ({ page }) => {
  await page.goto('./');
  const results = await page.evaluate(async () => {
    const { AbemaDashPolicy } = await import('/harness/src/abema-dash-policy.ts');
    const admissionLimits = await (await import('/harness/tests/abema-sdk.ts')).declaredLimits();
    const uri = 'https://linear-abematv.akamaized.net/channel/abema-news/manifest.mpd?t=synthetic';
    const audit = (body: string) => {
      const policy = new AbemaDashPolicy(uri, 'a'.repeat(32), 10000, undefined, undefined, false, false, undefined, admissionLimits);
      try { policy.audit(new TextEncoder().encode('<MPD xmlns="urn:mpeg:dash:schema:mpd:2011">' + body + '</MPD>')); } catch {}
      return policy.boundary;
    };
    const timeline = (entries: string, period = '', timescale = '') => '<Period' + period + '><AdaptationSet><SegmentTemplate' + timescale +
      ' media="$Time$.m4s"><SegmentTimeline>' + entries + '</SegmentTimeline></SegmentTemplate><Representation id="v"/></AdaptationSet></Period>';
    const files = admissionLimits.files, segments = admissionLimits.segments;
    return {
      // One entry may repeat past one representation's segments while the manifest stays within its files.
      longEntry: audit(timeline('<S t="0" d="2" r="' + segments + '"/>')),
      tooMany: audit(timeline('<S t="0" d="2" r="' + files + '"/>')),
      untilNext: audit(timeline('<S t="0" d="2" r="-1"/><S t="10" d="2"/>')),
      untilPeriodEnd: audit(timeline('<S t="0" d="1" r="-1"/>', ' duration="PT10S"')),
      pastFilesToPeriodEnd: audit(timeline('<S t="0" d="1" r="-1"/>', ' duration="PT' + (files + 1) + 'S"')),
      inheritedTimescale: audit('<Period duration="PT10S"><AdaptationSet><SegmentTemplate timescale="' + files + '"/><Representation id="v">' +
        '<SegmentTemplate media="$Time$.m4s"><SegmentTimeline><S t="0" d="1" r="-1"/></SegmentTimeline></SegmentTemplate></Representation></AdaptationSet></Period>'),
      badNumber: audit(timeline('<S t="0" d="2.5"/>')),
      zeroDuration: audit(timeline('<S t="0" d="0"/>')),
      prefixed: audit('<Period><AdaptationSet><SegmentTemplate media="$Time$.m4s"><SegmentTimeline><m:S xmlns:m="urn:mpeg:dash:schema:mpd:2011" t="0" d="0"/>' +
        '</SegmentTimeline></SegmentTemplate></AdaptationSet></Period>'),
      noPeriod: audit(''),
      periods: audit('<Period/>'.repeat(admissionLimits.periods)),
      tooManyPeriods: audit('<Period/>'.repeat(admissionLimits.periods + 1)),
      relativeBases: audit('<BaseURL>https://linear-abematv.akamaized.net/a/</BaseURL>'.repeat(admissionLimits.baseUrls) +
        '<Period><BaseURL>b/</BaseURL></Period>'),
      tooManyResolved: audit('<BaseURL>https://linear-abematv.akamaized.net/a/</BaseURL>'.repeat(admissionLimits.baseUrls + 1) +
        '<Period><BaseURL>b/</BaseURL></Period>'),
    };
  });
  expect(results).toEqual({ longEntry: 'NONE', tooMany: 'LIMIT', untilNext: 'NONE', untilPeriodEnd: 'NONE', pastFilesToPeriodEnd: 'LIMIT',
    inheritedTimescale: 'LIMIT', badNumber: 'LIMIT', zeroDuration: 'LIMIT', prefixed: 'NONE', noPeriod: 'LIMIT', periods: 'NONE',
    tooManyPeriods: 'LIMIT', relativeBases: 'NONE', tooManyResolved: 'LIMIT' });
});

// Shaka would expand an open-ended entry from its own inputs, without the
// audit's bound: the SDK reads each as the elements Media3 makes of it.
test('open-ended timeline entries reach the SDK written out as Android expands them', async ({ page }) => {
  await page.goto('./');
  const written = await page.evaluate(async () => {
    const { AbemaDashPolicy } = await import('/harness/src/abema-dash-policy.ts');
    const admissionLimits = await (await import('/harness/tests/abema-sdk.ts')).declaredLimits();
    const uri = 'https://linear-abematv.akamaized.net/channel/abema-news/manifest.mpd?t=synthetic';
    const write = (entries: string, period = '') => {
      const policy = new AbemaDashPolicy(uri, 'a'.repeat(32), 10000, undefined, undefined, false, false, undefined, admissionLimits);
      const bytes = new TextEncoder().encode('<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Period' + period + '><AdaptationSet>' +
        '<SegmentTemplate media="$Time$.m4s"><SegmentTimeline>' + entries + '</SegmentTimeline></SegmentTemplate><Representation id="v"/></AdaptationSet></Period></MPD>');
      try { policy.audit(bytes); } catch { return policy.boundary; }
      const text = new TextDecoder().decode((policy as any).withoutIgnoredFeatures(bytes));
      return text.slice(text.indexOf('<SegmentTimeline>') + 17, text.indexOf('</SegmentTimeline>')).replace(/ xmlns="[^"]*"/g, '');
    };
    return {
      untilNext: write('<S t="0" d="2" r="-1"/><S t="10" d="2"/>'),
      untilPeriodEnd: write('<S t="0" d="1" r="-1"/>', ' duration="PT10S"'),
      // Media3 makes no element of an entry already past the next one's start.
      none: write('<S t="10" d="2" r="-1"/><S t="4" d="2"/>'),
      noneThenUntimed: write('<S t="6" d="2"/><S t="10" d="2" r="-1"/><S d="3"/>', ' duration="PT20S"'),
      unchanged: write('<S t="0" d="2" r="3"/>'),
    };
  });
  expect(written).toEqual({
    untilNext: '<S t="0" d="2" r="4"/><S t="10" d="2"/>',
    untilPeriodEnd: '<S t="0" d="1" r="9"/>',
    none: '<S t="4" d="2"/>',
    noneThenUntimed: '<S t="6" d="2"/><S d="3" t="10"/>',
    unchanged: '<S t="0" d="2" r="3"/>',
  });
});

// Shaka's XML reader is not an XML parser (#1487): it skips characters
// before an attribute's name, finds namespaced attributes through one global
// prefix table and leaves entities in attribute values. The manifest it parses
// is written out from the audited document, so it reads only what the audit
// read: every element, attribute and text it sees is the audit's, unchanged.
test('the SDK reads the written manifest as the audit read it', async ({ page }) => {
  await page.goto('./');
  // The pinned SDK's own XML reader, which its compiled build does not export.
  const reader = await readFile(new URL('../node_modules/shaka-player/lib/util/tXml.js', import.meta.url), 'utf8');
  const results = await page.evaluate(async reader => {
    const { AbemaDashPolicy } = await import('/harness/src/abema-dash-policy.ts');
    const admissionLimits = await (await import('/harness/tests/abema-sdk.ts')).declaredLimits();
    const shaka = (await import('/harness/tests/abema-sdk.ts')).default as any;
    const namespace: any = { util: { StringUtils: shaka.util.StringUtils, ObjectUtils: shaka.util.ObjectUtils }, log: { error() {}, warning() {} } };
    new Function('goog', 'shaka', reader)({ provide() {}, require() {} }, namespace);
    const TXml = namespace.util.TXml, xlink = 'http://www.w3.org/1999/xlink', scte214 = 'urn:scte:dash:scte214-extensions';
    const uri = 'https://linear-abematv.akamaized.net/channel/abema-news/manifest.mpd?t=synthetic';
    const privateValue = 'PRIVATE_AUXILIARY_VALUE';
    // Every element Shaka reads is the audited one at that place, with the
    // same attributes and text (its root's declarations aside).
    const asAudited = (node: any, element: Element, root = true): boolean => {
      if (node.tagName !== element.tagName) return false;
      for (const [name, value] of Object.entries(node.attributes))
        if (!(root && name.startsWith('xmlns')) && element.getAttribute(name) !== value) return false;
      const children = TXml.getChildNodes(node), audited = [...element.children];
      if (!audited.length) {
        const text = element.textContent ?? '';
        if ((TXml.getTextContents(node) ?? '') !== (text.trim() ? text : '')) return false;
      }
      let at = 0;
      for (const child of children) {
        while (at < audited.length && !asAudited(child, audited[at], false)) at++;
        if (at++ >= audited.length) return false;
      }
      return true;
    };
    const write = (body: string, root = '') => {
      const policy = new AbemaDashPolicy(uri, 'a'.repeat(32), 10000, undefined, undefined, false, false, undefined, admissionLimits);
      const original = '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"' + root + '>' + body + '</MPD>', bytes = new TextEncoder().encode(original);
      try {
        policy.audit(bytes);
        const audited: Document = (policy as any).audited.document;
        const text = new TextDecoder().decode((policy as any).withoutIgnoredFeatures(bytes));
        // As in the page, the written manifest is the last Shaka parses, so
        // the global prefix table holds its declarations.
        let before = null;
        try { before = TXml.parseXmlString(original, 'MPD'); } catch {}
        const read = TXml.parseXmlString(text, 'MPD');
        return { boundary: policy.boundary, text, read, before, same: asAudited(read, audited.documentElement) };
      } catch { return { boundary: policy.boundary } as any; }
    };
    const find = (node: any, name: string): any => node.tagName === name ? node :
      TXml.getChildNodes(node).map((child: any) => find(child, name)).find(Boolean);
    const timeline = (entries: string, template = '') => '<Period duration="PT100S"><AdaptationSet><SegmentTemplate media="$Time$.m4s"' + template + '>' +
      '<SegmentTimeline>' + entries + '</SegmentTimeline></SegmentTemplate><Representation id="v"/></AdaptationSet></Period>';
    // An attribute name with a leading non-letter is another attribute to Shaka.
    const alias = write(timeline('<S t="0" d="1" _r="99"/>', ' _timescale="1000" _index="' + privateValue + '"'));
    // A timeline pattern, chunks and an index elsewhere: Media3 reads none.
    const pattern = write(timeline('<Pattern id="p"><P d="1" r="99"/></Pattern><S t="0" d="2" p="p" k="100"/>', ' k="100"'));
    const representationIndex = write('<Period><AdaptationSet><Representation id="v"><BaseURL>https://linear-abematv.akamaized.net/a.mp4</BaseURL>' +
      '<SegmentBase indexRange="0-99"><RepresentationIndex sourceURL="' + privateValue + '" range="0-9"/></SegmentBase></Representation></AdaptationSet></Period>');
    // An XLink attribute through the global prefix table: the root binds `a`
    // to XLink, the period rebinds it, and Shaka still finds `a:href`.
    const prefixTable = write('<Period xmlns:a="urn:other" a:href="' + privateValue + '" a:actuate="onLoad"/>', ' xmlns:a="' + xlink + '"');
    const prefixRead = { before: TXml.getAttributeNS(find(prefixTable.before, 'Period'), xlink, 'href'),
      after: TXml.getAttributeNS(find(prefixTable.read, 'Period'), xlink, 'href') };
    // Text and attribute values as the audit read them: CDATA, comments and
    // entities.
    const text = write('<BaseURL><![CDATA[https://linear-abematv.akamaized.net/&amp;/]]></BaseURL>' +
      '<Period><BaseURL>a<!-- comment -->b/&lt;</BaseURL><AdaptationSet><SegmentTemplate media="$Number$.m4s"><SegmentTimeline><S t="0" d="1"/>' +
      '</SegmentTimeline></SegmentTemplate><Representation id="a&amp;b" label=\'say "x"\'/></AdaptationSet></Period>');
    // A processing instruction holding an element: the pinned SDK reads it
    // in the source as an element named `?hidden`, not as a timeline entry,
    // and reads the written manifest's one entry.
    const instruction = write('<Period><AdaptationSet><SegmentTemplate media="$Number$.m4s"><SegmentTimeline><S t="0" d="1"/>' +
      '<?hidden <S d="1" r="99"/>?></SegmentTimeline></SegmentTemplate><Representation id="v"/></AdaptationSet></Period>');
    // Names Media3 reads by their written prefixes, which Shaka finds by namespace.
    const prefixed = write('<Period><AdaptationSet><Representation id="v" scte214:supplementalCodecs="dvh1.05.01" x:supplementalProfiles="db1p" ' +
      'xmlns:scte214="' + scte214 + '" xmlns:x="' + scte214 + '" xsi:type="t" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"/>' +
      '</AdaptationSet></Period>');
    const representation = find(prefixed.read, 'Representation');
    // Callback events, whose URLs Shaka would request and Media3 ignores.
    const events = write('<Period><EventStream schemeIdUri="urn:mpeg:dash:event:callback:2015" value="1"><Event id="1">' + privateValue +
      '</Event></EventStream><EventStream schemeIdUri="urn:example:other"><Event id="2"/></EventStream></Period>');
    const refusal = (body: string) => {
      const policy = new AbemaDashPolicy(uri, 'a'.repeat(32), 10000, undefined, undefined, false, false, undefined, admissionLimits);
      const bytes = new TextEncoder().encode(body);
      try { policy.audit(bytes); (policy as any).withoutIgnoredFeatures(bytes); } catch {}
      return policy.boundary;
    };
    const root = (body: string) => '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011">' + body + '</MPD>';
    return {
      cases: [alias, pattern, representationIndex, prefixTable, text, instruction, prefixed, events].map(item => ({ boundary: item.boundary, same: item.same })),
      alias: { before: find(alias.before, 'S').attributes.r, after: find(alias.read, 'S').attributes.r ?? null,
        template: Object.keys(find(alias.read, 'SegmentTemplate').attributes) },
      pattern: { patterns: !!find(pattern.read, 'Pattern'), s: find(pattern.read, 'S').attributes,
        template: find(pattern.read, 'SegmentTemplate').attributes.k ?? null },
      representationIndex: !!find(representationIndex.read, 'RepresentationIndex'),
      events: TXml.findChildren(find(events.read, 'Period'), 'EventStream').map((node: any) => node.attributes.schemeIdUri),
      prefixRead, privateWritten: [alias, representationIndex, prefixTable, events].some(item => item.text.includes(privateValue)),
      text: { before: TXml.getContents(find(text.before, 'BaseURL')), after: TXml.getContents(find(text.read, 'BaseURL')),
        nested: TXml.getContents(find(find(text.read, 'Period'), 'BaseURL')),
        id: find(text.read, 'Representation').attributes.id, idBefore: find(text.before, 'Representation').attributes.id,
        label: find(text.read, 'Representation').attributes.label },
      instruction: { before: TXml.findChildren(find(instruction.before, 'SegmentTimeline'), 'S').length, entries: TXml.findChildren(find(instruction.read, 'SegmentTimeline'), 'S').length },
      prefixed: { codecs: TXml.getAttributeNS(representation, scte214, 'supplementalCodecs'),
        profiles: TXml.getAttributeNS(representation, scte214, 'supplementalProfiles'), attributes: Object.keys(representation.attributes) },
      // The core's attribute rule (#1487): an entity left in a URL attribute
      // and a value holding both quotes, a namespace declaration's too; and
      // a prefixed root, which neither player finds.
      refused: [refusal(root(timeline('<S t="0" d="1"/>', ' initialization="init&amp;amp;.mp4"'))),
        refusal(root('<Period><AdaptationSet><Representation id="v" label="&quot;\'"/></AdaptationSet></Period>')),
        refusal(root('<Period xmlns:x="urn:&quot;\'"/>')),
        refusal('<m:MPD xmlns:m="urn:mpeg:dash:schema:mpd:2011" xmlns="urn:mpeg:dash:schema:mpd:2011"><Period/></m:MPD>')],
    };
  }, reader);
  for (const item of results.cases) expect(item).toEqual({ boundary: 'NONE', same: true });
  expect(results.alias).toEqual({ before: '99', after: null, template: ['media'] });
  expect(results.pattern).toEqual({ patterns: false, s: { t: '0', d: '2', p: 'p' }, template: null });
  expect(results.representationIndex).toBe(false);
  expect(results.prefixRead).toEqual({ before: 'PRIVATE_AUXILIARY_VALUE', after: null });
  expect(results.privateWritten).toBe(false);
  expect(results.text).toEqual({ before: 'https://linear-abematv.akamaized.net/&/', after: 'https://linear-abematv.akamaized.net/&amp;/',
    nested: 'ab/<', id: 'a&b', idBefore: 'a&amp;b', label: 'say "x"' });
  expect(results.instruction).toEqual({ before: 1, entries: 1 });
  expect(results.prefixed).toEqual({ codecs: 'dvh1.05.01', profiles: null, attributes: ['id', 'scte214:supplementalCodecs'] });
  expect(results.events).toEqual(['urn:example:other']);
  expect(results.refused).toEqual(['MANIFEST', 'MANIFEST', 'MANIFEST', 'MANIFEST']);
});

// Shaka's own parser builds from the written manifest the timeline the audit
// bounded, finds no XLink to follow and no callback event to request (#1487).
test('the pinned SDK parser builds only the audited timeline and follows no XLink', async ({ page }) => {
  await page.goto('./');
  const result = await page.evaluate(async () => {
    const { AbemaDashPolicy, guardedDashFactory } = await import('/harness/src/abema-dash-policy.ts');
    const admissionLimits = await (await import('/harness/tests/abema-sdk.ts')).declaredLimits();
    const shaka = (await import('/harness/tests/abema-sdk.ts')).default;
    const source = 'https://linear-abematv.akamaized.net/channel/abema-news/manifest.mpd?t=synthetic';
    const policy = new AbemaDashPolicy(source, 'a'.repeat(32), 10000, undefined, undefined, false, false, undefined, admissionLimits);
    const parser = guardedDashFactory(policy)();
    const configuration = shaka.util.PlayerConfiguration.createDefault().manifest;
    configuration.dash.clockSyncUri = ''; parser.configure(configuration, () => false);
    const requested: string[] = [], regions: string[] = [];
    let errors = 0;
    const host = { networkingEngine: { request: (_type: number, request: any) => {
      requested.push(request.uris[0] === source ? 'manifest' : 'other');
      if (request.uris[0] !== source) return shaka.util.AbortableOperation.failed(new Error('Unexpected controlled request'));
      const xml = '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:a="http://www.w3.org/1999/xlink" type="static" mediaPresentationDuration="PT100S" minBufferTime="PT1S">' +
        '<BaseURL>https://linear-abematv.akamaized.net/exact/</BaseURL>' +
        '<Period xmlns:a="urn:other" a:href="https://linear-abematv.akamaized.net/exact/remote.mpd" a:actuate="onLoad" duration="PT100S">' +
        '<EventStream schemeIdUri="urn:mpeg:dash:event:callback:2015"><Event presentationTime="1">https://linear-abematv.akamaized.net/exact/callback</Event></EventStream>' +
        '<EventStream schemeIdUri="urn:example:other"><Event presentationTime="1"/></EventStream>' +
        '<AdaptationSet mimeType="video/mp4" codecs="avc1.42c01e"><SegmentTemplate timescale="1" initialization="init.mp4" media="segment-$Time$-$SubNumber$.m4s">' +
        '<SegmentTimeline><Pattern id="p"><P d="1" r="99"/></Pattern><S t="0" d="2" p="p" _r="49" k="1000"/></SegmentTimeline></SegmentTemplate>' +
        '<Representation id="v" bandwidth="100000" width="640" height="360"/></AdaptationSet></Period></MPD>';
      let data = new TextEncoder().encode(xml);
      try { policy.audit(data); data = (policy as any).withoutIgnoredFeatures(data); } catch { return shaka.util.AbortableOperation.failed(new Error('Controlled audit refusal')); }
      return shaka.util.AbortableOperation.completed({ uri: source, originalUri: source, data, headers: { 'content-type': 'application/dash+xml' } });
    } }, filter: async () => {}, makeTextStreamsForClosedCaptions: () => {},
      onTimelineRegionAdded: (region: any) => { regions.push(region.schemeIdUri); }, onEvent: () => {},
      onError: () => { errors++; }, isLowLatencyMode: () => false, isAutoLowLatencyMode: () => false, enableLowLatencyMode: () => {},
      updateDuration: () => {}, newDrmInfo: () => {}, onManifestUpdated: () => {}, getBandwidthEstimate: () => 1000000,
      onMetadata: () => {}, onInitialVariantChosen: () => {}, getStreamingRetryParameters: () => shaka.util.PlayerConfiguration.createDefault().streaming.retryParameters };
    try {
      const model = await parser.start(source, host as any), stream = model.variants[0].video!;
      const references: shaka.media.SegmentReference[] = [];
      const iterator = stream.segmentIndex!.getIteratorForTime(0)!;
      for (let next = iterator.next(); !next.done; next = iterator.next()) if (next.value) references.push(next.value);
      return { references: references.map(ref => [ref.getStartTime(), ref.getEndTime(), ref.partialReferences.length]), requested, errors,
        regions, boundary: policy.boundary };
    } finally { await parser.stop(); }
  });
  // The audit's reading: one entry, unrepeated and whole (Shaka stretches a
  // static period's last segment to the period's end).
  expect(result).toEqual({ references: [[0, 100, 0]], requested: ['manifest'], errors: 0, regions: ['urn:example:other'], boundary: 'NONE' });
});

// Android uses the device's clock for every manifest (#1375): its UTCTiming,
// valid or not, is removed before the SDK reads the manifest.
test('pinned SDK uses the device clock without timing requests whatever the manifest UTCTiming says', async ({ page }) => {
  await page.goto('./');
  const result = await page.evaluate(async () => {
    const { AbemaDashPolicy, guardedDashFactory } = await import('/harness/src/abema-dash-policy.ts');
    const admissionLimits = await (await import('/harness/tests/abema-sdk.ts')).declaredLimits();
    const shaka = (await import('/harness/tests/abema-sdk.ts')).default;
    const source = 'https://linear-abematv.akamaized.net/channel/abema-news/manifest.mpd?t=synthetic';
    const policy = new AbemaDashPolicy(source, 'a'.repeat(32), 10000, undefined, undefined, false, false, undefined, admissionLimits);
    const parser = guardedDashFactory(policy)();
    const configuration = shaka.util.PlayerConfiguration.createDefault().manifest;
    configuration.dash.clockSyncUri = ''; parser.configure(configuration, () => false);
    const now = Date.now, clock = Date.parse('2024-01-01T00:00:00Z');
    let invalid = false, manifests = 0, timing = 0, filters = 0, errors = 0, unchanged = true;
    const host = { networkingEngine: { request: (type: number) => {
      if (type !== shaka.net.NetworkingEngine.RequestType.MANIFEST) {
        timing++; return shaka.util.AbortableOperation.failed(new Error('Unexpected controlled request'));
      }
      manifests++;
      const xml = '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" availabilityStartTime="2023-12-31T23:59:40Z" minimumUpdatePeriod="PT60S" timeShiftBufferDepth="PT30S" minBufferTime="PT1S">' +
        '<UTCTiming schemeIdUri="urn:mpeg:dash:utc:direct:2014" value="' + (invalid ? 'PRIVATE_INVALID_REFRESH' : '2024-01-01T00:00:05Z') + '"/>' +
        '<BaseURL>https://linear-abematv.akamaized.net/exact/</BaseURL><Period start="PT0S"><AdaptationSet mimeType="video/mp4" codecs="avc1.42c01e"><SegmentTemplate timescale="1" duration="2" startNumber="1" initialization="init-$RepresentationID$.mp4" media="segment-$Number$.m4s"/><Representation id="v" bandwidth="100000" width="640" height="360"/></AdaptationSet></Period></MPD>';
      let data = new TextEncoder().encode(xml);
      try { policy.audit(data); data = (policy as any).withoutIgnoredFeatures(data); } catch { return shaka.util.AbortableOperation.failed(new Error('Controlled audit refusal')); }
      unchanged &&= !new TextDecoder().decode(data).includes('UTCTiming');
      return shaka.util.AbortableOperation.completed({ uri: source, originalUri: source, data, headers: { 'content-type': 'application/dash+xml' } });
    } }, filter: async () => { filters++; }, makeTextStreamsForClosedCaptions: () => {}, onTimelineRegionAdded: () => {}, onEvent: () => {},
      onError: () => { errors++; }, isLowLatencyMode: () => false, isAutoLowLatencyMode: () => false, enableLowLatencyMode: () => {},
      updateDuration: () => {}, newDrmInfo: () => {}, onManifestUpdated: () => {}, getBandwidthEstimate: () => 1000000,
      onMetadata: () => {}, onInitialVariantChosen: () => {}, getStreamingRetryParameters: () => shaka.util.PlayerConfiguration.createDefault().streaming.retryParameters };
    try {
      Date.now = () => clock;
      const model = await parser.start(source, host as any), snapshot = (policy as any).current;
      const offset = (model.presentationTimeline as any).clockOffset_;
      invalid = true; try { await parser.update(); } catch {}
      return { offset, manifests, timing, unchanged, errors, boundary: policy.boundary, reason: policy.auxiliaryReason,
        ended: policy.lifetime.signal.aborted, published: snapshot !== (policy as any).current, filters };
    } finally { await parser.stop(); Date.now = now; }
  });
  expect(result).toMatchObject({ offset: 0, manifests: 2, timing: 0, unchanged: true, errors: 0,
    boundary: 'NONE', reason: undefined, ended: false });
  expect(result.filters).toBeGreaterThanOrEqual(1);
});

test('pinned direct parsing never falls back to HTTP; a configured missing-clock HEAD still hits policy denial', async ({ page }) => {
  await page.goto('./');
  const result = await page.evaluate(async () => {
    const { AbemaDashPolicy } = await import('/harness/src/abema-dash-policy.ts');
    const admissionLimits = await (await import('/harness/tests/abema-sdk.ts')).declaredLimits();
    const shaka = (await import('/harness/tests/abema-sdk.ts')).default;
    const uri = 'https://linear-abematv.akamaized.net/channel/abema-news/manifest.mpd?t=synthetic';
    const policy = new AbemaDashPolicy(uri, 'a'.repeat(32), 10000, undefined, undefined, false, false, undefined, admissionLimits), parser = new shaka.dash.DashParser() as any;
    const configuration = shaka.util.PlayerConfiguration.createDefault().manifest;
    configuration.dash.clockSyncUri = ''; parser.configure(configuration, () => false);
    const requested: { type: number; method: string }[] = [];
    parser.playerInterface_ = { networkingEngine: { request: (type: number, request: any) => {
      requested.push({ type, method: request.method });
      return new shaka.util.AbortableOperation(policy.admit(type, request), async () => {});
    } } };
    const now = Date.now;
    try {
      Date.now = () => Date.parse('2024-01-01T00:00:00Z');
      const elements = (scheme: string, value?: string) => [{ attributes: { schemeIdUri: 'urn:mpeg:dash:utc:' + scheme, value } }];
      const offsets = [];
      for (const scheme of ['direct:2014', 'direct:2012'])
        offsets.push(await parser.parseUtcTiming_(() => [uri], elements(scheme, '2024-01-01T01:00:05+01:00')));
      const malformed = await parser.parseUtcTiming_(() => [uri], [...elements('direct:2014'), ...elements('http-head:2014', uri)]);
      const missing = await parser.parseUtcTiming_(() => [uri], []), beforeFallback = requested.length;
      configuration.dash.clockSyncUri = uri;
      const fallback = await parser.parseUtcTiming_(() => [uri], []);
      return { offsets, malformed, missing, beforeFallback, fallback, requested, boundary: policy.boundary, reason: policy.auxiliaryReason };
    } finally { await parser.stop(); Date.now = now; }
  });
  expect(result).toEqual({ offsets: [5000, 5000], malformed: 0, missing: 0, beforeFallback: 0, fallback: 0,
    requested: [{ type: 4, method: 'HEAD' }], boundary: 'AUXILIARY', reason: 'REQUEST_TYPE' });
});

test('actual owned fixture with inline direct UTC decodes without auxiliary requests and retires normally', async ({ page }) => {
  let manifests = 0, media = 0, denied = 0;
  const server = createServer(async (request, response) => {
    try {
      const name = (request.url ?? '').slice(1);
      if (!/^(manifest\.mpd|init-stream[01]\.m4s|chunk-stream[01]-[0-9]{5}\.m4s)$/.test(name)) { denied++; throw new Error(); }
      let bytes = await readFile(new URL('../build/public/media/a/' + name, import.meta.url));
      if (name === 'manifest.mpd') {
        manifests++;
        if (!bytes.includes('<ProgramInformation>')) throw new Error('Controlled fixture insertion point missing');
        bytes = Buffer.from(bytes.toString('utf8').replace('<ProgramInformation>',
          '<UTCTiming schemeIdUri="urn:mpeg:dash:utc:direct:2012" value="2024-02-29T12:30:45.123+01:00"/><ProgramInformation>'));
      } else media++;
      response.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': name.endsWith('.mpd') ? 'application/dash+xml' : 'video/mp4' });
      response.end(bytes);
    } catch { response.writeHead(404); response.end(); }
  });
  await new Promise<void>(yes => server.listen(0, '127.0.0.1', yes));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error();
  const origin = 'http://127.0.0.1:' + address.port;
  try {
    await page.goto('./');
    const ready = await page.evaluate(async origin => {
      const { AbemaPlayback } = await import('/harness/src/abema-playback.ts');
      const proof = (window as any).directUtcFixture = new AbemaPlayback(document.body, {
        manifest: origin + '/manifest.mpd', media: uri => new URL(uri).origin === origin && !new URL(uri).search });
      const button = document.createElement('button'); button.textContent = 'Direct UTC fixture'; button.onclick = () => { void proof.play(); }; document.body.append(button);
      return proof.prepare(origin + '/manifest.mpd', 'a'.repeat(32), 20000);
    }, origin);
    expect(ready).toBe('ready'); await page.getByRole('button', { name: 'Direct UTC fixture' }).click();
    await expect.poll(() => page.evaluate(() => (window as any).directUtcFixture.evidence().advancedMs)).toBeGreaterThan(1000);
    const result = await page.evaluate(async () => {
      const proof = (window as any).directUtcFixture, evidence = proof.evidence();
      return { evidence, cleanup: await Promise.all([proof.close(), proof.close()]) };
    });
    expect(result.evidence).toMatchObject({ boundary: 'NONE', width: 640, height: 360 });
    expect(result.evidence.frames).toBeGreaterThan(2); expect(result.evidence.counts.initialization).toBeGreaterThan(0);
    expect(result.evidence.counts.segment).toBeGreaterThan(0); expect(result.evidence.counts.deniedDrm).toBe(0);
    expect(result.evidence.auxiliaryReason).toBeUndefined();
    expect(result.cleanup).toEqual(['confirmed', 'confirmed']); expect(manifests).toBe(1); expect(media).toBeGreaterThan(0); expect(denied).toBe(0);
  } finally { server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); }
});

test('non-XML auxiliary admission and dispatch mismatch are distinguished before Fetch', async ({ page }) => {
  await page.goto('./');
  const result = await page.evaluate(async () => {
    const { AbemaDashPolicy } = await import('/harness/src/abema-dash-policy.ts');
    const admissionLimits = await (await import('/harness/tests/abema-sdk.ts')).declaredLimits();
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const limits = core.mediaRequestLimits();
    const shaka = (await import('/harness/tests/abema-sdk.ts')).default;
    const uri = 'https://linear-abematv.akamaized.net/channel/abema-news/manifest.mpd?t=synthetic';
    const request = () => ({ method: 'GET', body: null, uris: [uri], headers: {} });
    const admission = new AbemaDashPolicy(uri, 'a'.repeat(32), 10000, undefined, undefined, false, false, limits, admissionLimits);
    try { await admission.admit(shaka.net.NetworkingEngine.RequestType.TIMING, request() as any); } catch {}
    const dispatch = new AbemaDashPolicy(uri, 'a'.repeat(32), 10000, undefined, undefined, false, false, limits, admissionLimits), pending = request();
    await dispatch.admit(shaka.net.NetworkingEngine.RequestType.MANIFEST, pending as any);
    const register = shaka.net.NetworkingEngine.registerScheme, fetch = window.fetch;
    let plugin: any, fetches = 0;
    try {
      shaka.net.NetworkingEngine.registerScheme = ((scheme: string, callback: any) => { if (scheme === 'https') plugin = callback; }) as any;
      window.fetch = (() => { fetches++; throw new Error('Unexpected synthetic Fetch'); }) as any;
      dispatch.install();
      try { await plugin(uri, pending, shaka.net.NetworkingEngine.RequestType.SEGMENT, () => {}, () => {}).promise; } catch {}
    } finally { shaka.net.NetworkingEngine.registerScheme = register; window.fetch = fetch; }
    return { admission: [admission.boundary, admission.auxiliaryReason], dispatch: [dispatch.boundary, dispatch.auxiliaryReason],
      fetches, counts: dispatch.counts };
  });
  expect(result).toEqual({ admission: ['AUXILIARY', 'REQUEST_TYPE'], dispatch: ['AUXILIARY', 'DISPATCH_TYPE'], fetches: 0,
    counts: { manifest: 0, index: 0, initialization: 0, segment: 0, deniedDrm: 0 } });
});

test('actual controlled MPD audit reason survives owned preparation failure and cleanup', async ({ page }) => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/dash+xml' });
    response.end('<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Location>PRIVATE_AUXILIARY_VALUE</Location><Period/></MPD>');
  });
  await new Promise<void>(yes => server.listen(0, '127.0.0.1', yes));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error();
  try {
    await page.goto('./');
    const result = await page.evaluate(async manifest => {
      const { AbemaPlayback } = await import('/harness/src/abema-playback.ts');
      const proof = new AbemaPlayback(document.body, { manifest, media: () => false });
      const prepared = await proof.prepare(manifest, 'a'.repeat(32), 10000);
      const before = proof.evidence(), cleanup = await proof.close(), after = proof.evidence();
      return { prepared, cleanup, before, after };
    }, 'http://127.0.0.1:' + address.port + '/manifest.mpd');
    expect(result.prepared).toBe('refused'); expect(result.cleanup).toBe('confirmed');
    expect(result.after).toEqual(result.before);
    expect(result.after).toMatchObject({ boundary: 'AUXILIARY', auxiliaryReason: 'CHANGED_LOCATION',
      http: 200, publicationStage: 'IDLE', frames: 0, counts: { manifest: 0, index: 0, initialization: 0, segment: 0, deniedDrm: 0 } });
    expect(JSON.stringify(result)).not.toContain('PRIVATE_AUXILIARY_VALUE'); expect(requests).toBe(1);
  } finally { server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); }
});

test('exact SDK reference/range/stream ownership, two snapshots and early index refusal are enforced', async ({ page }) => {
  await page.goto('./');
  const observed = await page.evaluate(async () => {
    const { AbemaDashPolicy } = await import('/harness/src/abema-dash-policy.ts');
    const admissionLimits = await (await import('/harness/tests/abema-sdk.ts')).declaredLimits();
    const source = 'https://linear-abematv.akamaized.net/channel/abema-news/manifest.mpd?t=synthetic';
    const media = (name: string) => 'https://linear-abematv.akamaized.net/media/' + name;
    const make = () => {
      const policy = new AbemaDashPolicy(source, 'a'.repeat(32), 10000, undefined, undefined, false, false, undefined, admissionLimits);
      let file = 'one', wait = Promise.resolve();
      const stream = { encrypted: false, drmInfos: [], keyIds: new Set(), createSegmentIndex: () => wait,
        segmentIndex: { getIteratorForTime: () => { let sent = false; return { next: () => {
          if (sent) return { done: true }; sent = true;
          return { done: false, value: { getUris: () => [media(file)], getStartByte: () => 10, getEndByte: () => 19,
            getStartTime: () => 0, getEndTime: () => 10, initSegmentReference: {
              getUris: () => [media('init')], getStartByte: () => 0, getEndByte: () => null } } };
        } }; } } };
      const model = { variants: [{ audio: stream }], presentationTimeline: { getSegmentAvailabilityStart: () => 0, getSegmentAvailabilityEnd: () => 10 } };
      const request = (uri: string, range = 'bytes=10-19') => ({ method: 'GET', body: null, uris: [uri], headers: { Range: range } });
      const context = { stream, type: 1 } as any; // Shaka 5.3.2 MEDIA_SEGMENT.
      return { policy, model, stream, request, context, file: (value: string) => { file = value; }, wait: (value: Promise<void>) => { wait = value; } };
    };
    const a = make();
    await a.policy.publish(a.model as any);
    let valid = false;
    try { valid = await a.policy.admit(1, a.request(media('one')) as any, a.context) === 'media'; } catch {}
    if (!valid) return { valid, boundary: a.policy.boundary };
    const b = make(); b.context.type = a.context.type;
    await b.policy.publish(b.model as any);
    b.file('two'); await b.policy.publish(b.model as any);
    const previous = await b.policy.admit(1, b.request(media('one')) as any, b.context);
    b.file('three'); await b.policy.publish(b.model as any);
    try { await b.policy.admit(1, b.request(media('one')) as any, b.context); } catch {}
    const altered = make(); altered.context.type = a.context.type; await altered.policy.publish(altered.model as any);
    try { await altered.policy.admit(1, altered.request(media('one'), 'bytes=10-20') as any, altered.context); } catch {}
    const foreign = make(); foreign.context.type = a.context.type; await foreign.policy.publish(foreign.model as any);
    try { await foreign.policy.admit(1, foreign.request(media('one')) as any, { ...foreign.context, stream: {} }); } catch {}
    let release!: () => void;
    const pending = make(); pending.context.type = a.context.type; pending.wait(new Promise<void>((resolve) => { release = resolve; }));
    const publishing = pending.policy.publish(pending.model as any);
    await Promise.resolve();
    try { await pending.policy.admit(1, pending.request(media('one')) as any, pending.context); } catch {}
    release(); try { await publishing; } catch {}
    const stopped = make(); await stopped.policy.publish(stopped.model as any); stopped.policy.close();
    try { await stopped.policy.admit(1, stopped.request(media('one')) as any, stopped.context); } catch {}
    return { valid, previous, evicted: b.policy.boundary, range: altered.policy.boundary,
      foreign: foreign.policy.boundary, earlyIndex: pending.policy.boundary, stopped: stopped.policy.boundary };
  });
  expect(observed).toEqual({ valid: true, previous: 'media', evicted: 'UNDECLARED', range: 'UNDECLARED',
    foreign: 'UNDECLARED', earlyIndex: 'EARLY_INDEX', stopped: 'CANCELLED' });
});

// Android declares a single-file representation's index with its files; the
// page admits Shaka's read of it while the stream is indexed (#1375), and
// each read must be that stream's own (#1487).
test('a single-file index is admitted only while its stream is indexed, as explicit ranges of its own files', async ({ page }) => {
  await page.goto('./');
  const observed = await page.evaluate(async () => {
    const { AbemaDashPolicy } = await import('/harness/src/abema-dash-policy.ts');
    const admissionLimits = await (await import('/harness/tests/abema-sdk.ts')).declaredLimits();
    const shaka = (await import('/harness/tests/abema-sdk.ts')).default;
    const source = 'https://linear-abematv.akamaized.net/channel/abema-news/manifest.mpd?t=synthetic';
    const media = (name: string) => 'https://linear-abematv.akamaized.net/media/' + name;
    const advanced = shaka.net.NetworkingEngine.AdvancedRequestType;
    type Read = { uri?: string; range?: string | null; type?: number; method?: string };
    // Each stream is one file, with an initialization reference when given
    // one (WebM's, read with the index).
    const run = async (reads: Read[], options: { init?: [number, number]; other?: Read[] } = {}) => {
      const policy = new AbemaDashPolicy(source, 'a'.repeat(32), 10000, undefined, undefined, false, false, undefined, admissionLimits);
      const kinds: string[] = [];
      const single = (file: string, reads: Read[]) => {
        const stream: any = { encrypted: false, drmInfos: [], keyIds: new Set(), createSegmentIndex: async () => {
          if (stream.segmentIndex) return; // The SDK reads an index once.
          for (const read of reads) {
            const request = { method: read.method ?? 'GET', body: null, uris: [read.uri ?? media(file)],
              headers: read.range === null ? {} : { Range: read.range ?? 'bytes=0-999' } };
            kinds.push(await policy.admit(1, request as any, { type: read.type ?? advanced.MEDIA_SEGMENT } as any));
          }
          const init = options.init && { getUris: () => [media(file)], getStartByte: () => options.init![0], getEndByte: () => options.init![1] };
          stream.segmentIndex = { getIteratorForTime: () => { let sent = false; return { next: () => {
            if (sent) return { done: true }; sent = true;
            return { done: false, value: { getUris: () => [media(file)], getStartByte: () => 1000, getEndByte: () => 1999,
              getStartTime: () => 0, getEndTime: () => 10, initSegmentReference: init ?? null } };
          } }; } };
        } };
        return stream;
      };
      const model = { variants: [{ audio: single('single.mp4', reads), video: options.other && single('other.mp4', options.other) }],
        presentationTimeline: { getSegmentAvailabilityStart: () => 0, getSegmentAvailabilityEnd: () => 10 } };
      try { await policy.publish(model as any); } catch {}
      return { kinds, boundary: policy.boundary, published: policy.publicationStage };
    };
    const outside = new AbemaDashPolicy(source, 'a'.repeat(32), 10000, undefined, undefined, false, false, undefined, admissionLimits);
    try { await outside.admit(1, { method: 'GET', body: null, uris: [media('single.mp4')], headers: { Range: 'bytes=0-999' } } as any,
      { type: advanced.MEDIA_SEGMENT } as any); } catch {}
    return {
      index: await run([{}]),
      webm: await run([{ type: advanced.INIT_SEGMENT }, {}], { init: [0, 999] }),
      both: await run([{}], { other: [{}] }),
      third: await run([{}, {}, {}]),
      // Another stream's file, read in this stream's window.
      otherStream: await run([{ uri: media('other.mp4') }], { other: [] }),
      otherFile: await run([{ uri: media('elsewhere.mp4') }]),
      noInitialization: await run([{ type: advanced.INIT_SEGMENT }, {}]),
      otherInitialization: await run([{ type: advanced.INIT_SEGMENT, range: 'bytes=0-99' }, {}], { init: [0, 999] }),
      openRange: await run([{ range: 'bytes=0-' }]),
      noRange: await run([{ range: null }]),
      foreign: await run([{ uri: 'https://foreign.invalid/single.mp4' }]),
      query: await run([{ uri: media('single.mp4?token=x') }]),
      head: await run([{ method: 'HEAD' }]),
      outside: outside.boundary,
    };
  });
  expect(observed.index).toEqual({ kinds: ['index'], boundary: 'NONE', published: 'PUBLISH' });
  expect(observed.webm).toEqual({ kinds: ['index', 'index'], boundary: 'NONE', published: 'PUBLISH' });
  expect(observed.both).toEqual({ kinds: ['index', 'index'], boundary: 'NONE', published: 'PUBLISH' });
  expect(observed.third.boundary).toBe('EARLY_INDEX');
  for (const refused of [observed.otherStream, observed.otherFile, observed.noInitialization, observed.otherInitialization])
    expect(refused).toMatchObject({ boundary: 'EARLY_INDEX', published: 'REFERENCES' });
  for (const refused of [observed.openRange, observed.noRange, observed.foreign, observed.query])
    expect(refused).toMatchObject({ kinds: [], boundary: 'EARLY_INDEX' });
  expect(observed.head).toMatchObject({ kinds: [], boundary: 'RESOURCE' });
  expect(observed.outside).toBe('EARLY_INDEX');
});

test('actual Fetch CORS and redirect refusal are not changed by browser interception', async ({ page }) => {
  test.setTimeout(90000);
  const counts = { denied: 0, redirected: 0, forbidden: 0, cookie: false };
  const server = createServer((request, response) => {
    if (request.headers.cookie) counts.cookie = true;
    if (request.url === '/denied.mpd') { counts.denied++; response.writeHead(200, { 'Content-Type': 'application/dash+xml' }); response.end('<MPD/>'); }
    else if (request.url === '/redirect.mpd') {
      counts.redirected++; response.writeHead(302, { 'Access-Control-Allow-Origin': '*', Location: '/forbidden' }); response.end();
    } else { counts.forbidden++; response.writeHead(200); response.end(); }
  });
  await new Promise<void>((yes) => server.listen(0, '127.0.0.1', yes));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error();
  const origin = 'http://127.0.0.1:' + address.port;
  try {
    for (const path of ['/denied.mpd', '/redirect.mpd']) {
      await page.goto('./');
      await page.context().addCookies([{ url: origin, name: 'ambient', value: 'synthetic' }]);
      const evidence = await page.evaluate(async ({ origin, path }) => {
        const { AbemaPlayback } = await import('/harness/src/abema-playback.ts');
        const manifest = origin + path;
        const proof = new AbemaPlayback(document.body, { manifest, media: () => false });
        await proof.prepare(manifest, 'a'.repeat(32), 30000);
        const evidence = proof.evidence(); await proof.close(); return evidence;
      }, { origin, path });
      expect(evidence.boundary).toBe('NETWORK'); expect(evidence.http).toBeUndefined();
    }
    // A browser sees either refusal as a request without an answer, which the
    // core's retry rule (#1279) tries again: the first attempt and six retries.
    expect(counts).toEqual({ denied: 7, redirected: 7, forbidden: 0, cookie: false });
  } finally { server.closeAllConnections(); await new Promise<void>((yes) => server.close(() => yes())); }
});

test('template/BaseURL resolution is admitted only after the SDK publishes exact references; foreign and query resources refuse', async ({ page }) => {
  await page.goto('./');
  const result = await page.evaluate(async () => {
    const { AbemaDashPolicy, guardedDashFactory } = await import('/harness/src/abema-dash-policy.ts');
    const admissionLimits = await (await import('/harness/tests/abema-sdk.ts')).declaredLimits();
    const shaka = (await import('/harness/tests/abema-sdk.ts')).default;
    const source = 'https://linear-abematv.akamaized.net/channel/abema-news/manifest.mpd?t=synthetic';
    const cases = [];
    for (const base of ['https://linear-abematv.akamaized.net/exact/', 'https://foreign.invalid/exact/', 'https://linear-abematv.akamaized.net/exact/?unexpected=query']) {
      const policy = new AbemaDashPolicy(source, 'a'.repeat(32), 10000, undefined, undefined, false, false, undefined, admissionLimits);
      const suffix = base.includes('?') ? '?unverified=value' : '';
      const xml = `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT4S" minBufferTime="PT1S"><BaseURL>${base.replace('&', '&amp;')}</BaseURL><Period><AdaptationSet mimeType="video/mp4" codecs="avc1.42c01e"><SegmentTemplate timescale="1" duration="2" startNumber="1" initialization="init-$RepresentationID$.mp4" media="segment-$Number$.m4s${suffix}"/><Representation id="v" bandwidth="100000" width="640" height="360"/></AdaptationSet></Period></MPD>`;
      const parser = guardedDashFactory(policy)();
      parser.configure(shaka.util.PlayerConfiguration.createDefault().manifest, () => false);
      const headers = { 'content-type': 'application/dash+xml' };
      const host = { networkingEngine: { request: (_type: unknown, request: any) => {
          policy.audit(new TextEncoder().encode(xml));
          return shaka.util.AbortableOperation.completed({ uri: source, originalUri: source, data: new TextEncoder().encode(xml), headers });
        } }, filter: async () => {}, makeTextStreamsForClosedCaptions: () => {},
        onTimelineRegionAdded: () => {}, onEvent: () => {}, onError: () => {}, isLowLatencyMode: () => false,
        isAutoLowLatencyMode: () => false, enableLowLatencyMode: () => {}, updateDuration: () => {},
        newDrmInfo: () => {}, onManifestUpdated: () => {}, getBandwidthEstimate: () => 1000000,
        onMetadata: () => {}, onInitialVariantChosen: () => {},
        getStreamingRetryParameters: () => shaka.util.PlayerConfiguration.createDefault().streaming.retryParameters };
      let exact = false, sibling = 'NONE', errorCode = 0;
      try {
        const model = await parser.start(source, host as any);
        const stream = model.variants[0].video;
        const reference = stream.segmentIndex.getIteratorForTime(0).next().value;
        const uri = reference.getUris()[0];
        exact = await policy.admit(1, { method: 'GET', body: null, uris: [uri], headers: {} } as any, { stream, type: 1 } as any) === 'media';
        try { await policy.admit(1, { method: 'GET', body: null, uris: [uri + '-sibling'], headers: {} } as any, { stream, type: 1 } as any); } catch {}
        sibling = policy.boundary;
      } catch (error) { errorCode = typeof (error as any)?.code === 'number' ? (error as any).code : -1; }
      cases.push({ exact, boundary: policy.boundary, sibling, errorCode, approval: policy.mediaApprovalNeeded() }); await parser.stop();
    }
    return cases;
  });
  // Only the foreign origin is pending the core's CDN review (#1553); a
  // family file refused for its query is not.
  expect(result).toEqual([{ exact: true, boundary: 'UNDECLARED', sibling: 'UNDECLARED', errorCode: 0, approval: false },
    { exact: false, boundary: 'RESOURCE', sibling: 'NONE', errorCode: -1, approval: true },
    { exact: false, boundary: 'RESOURCE', sibling: 'NONE', errorCode: -1, approval: false }]);
});

test('concurrent cleanup waits for retirement; failed retirement and cancellation cannot admit replacement', async ({ page }) => {
  await page.goto('./');
  const result = await page.evaluate(async () => {
    const { AbemaPlayback } = await import('/harness/src/abema-playback.ts');
    const manifest = new URL('/harness/media/a/manifest.mpd', location.href).href;
    const setup = () => new AbemaPlayback(document.body, { manifest, media: (uri: string) => uri.startsWith(new URL('/harness/media/a/', location.href).href) });
    const proof = setup(); const ready = await proof.prepare(manifest, 'a'.repeat(32), 20000);
    const player = (proof as any).player, original = player.destroy.bind(player);
    let release!: () => void; const gate = new Promise<void>(yes => { release = yes; });
    player.destroy = async () => { await gate; await original(); };
    const first = proof.close(), second = proof.close(); let settled = false; void second.then(() => { settled = true; });
    await Promise.resolve(); const held = !settled;
    const during = await proof.prepare(manifest, 'b'.repeat(32), 10000);
    release(); const closed = await Promise.all([first, second]);
    const failed = setup(); await failed.prepare(manifest, 'c'.repeat(32), 20000);
    const destroy = (failed as any).player.destroy.bind((failed as any).player);
    (failed as any).player.destroy = async () => { await destroy(); throw new Error('synthetic'); };
    const unconfirmed = await failed.close(), replacement = await failed.prepare(manifest, 'd'.repeat(32), 10000);
    return { ready, shared: first === second, held, during, closed, unconfirmed, replacement,
      formats: failed.evidence().formats, playAfterStop: await proof.play() };
  });
  expect(result).toEqual({ ready: 'ready', shared: true, held: true, during: 'refused', closed: ['confirmed', 'confirmed'],
    unconfirmed: 'unconfirmed', replacement: 'refused', formats: { basis: 'last-sdk-buffered-playhead' }, playAfterStop: 'refused' });
});

test('actual ranged media transport requires exact 206 range/length and an unchanged admission receipt', async ({ page }) => {
  let hits = 0, forbidden = 0;
  const server = createServer((request, response) => {
    if (request.url === '/forbidden') forbidden++;
    else hits++;
    const good = request.url === '/good', short = request.url === '/short';
    response.writeHead(request.url === '/ignored-range' ? 200 : 206, {
      'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Content-Range',
      'Content-Range': good || short ? 'bytes 10-19/100' : 'bytes 11-20/100' });
    response.end(Buffer.alloc(short ? 9 : 10));
  });
  await new Promise<void>(yes => server.listen(0, '127.0.0.1', yes));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error();
  const origin = 'http://127.0.0.1:' + address.port;
  try {
    await page.goto('./');
    const outcomes = await page.evaluate(async origin => {
      const { AbemaDashPolicy } = await import('/harness/src/abema-dash-policy.ts');
    const admissionLimits = await (await import('/harness/tests/abema-sdk.ts')).declaredLimits();
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const limits = core.mediaRequestLimits();
      const shaka = (await import('/harness/tests/abema-sdk.ts')).default;
      const outcomes = [];
      for (const path of ['/good', '/ignored-range', '/bad-range', '/short', '/forbidden']) {
        const uri = origin + path;
        const policy = new AbemaDashPolicy(origin + '/manifest.mpd', 'a'.repeat(32), 10000, raw => raw === uri, undefined, false, false, limits, admissionLimits);
        const stream = { encrypted: false, drmInfos: [], keyIds: new Set(), createSegmentIndex: async () => {}, segmentIndex: {
          getIteratorForTime: () => { let done = false; return { next: () => done ? { done: true } : (done = true, { done: false,
            value: { getUris: () => [uri], getStartByte: () => 10, getEndByte: () => 19, getStartTime: () => 0, getEndTime: () => 2 } }) }; } } };
        await policy.publish({ variants: [{ video: stream }], presentationTimeline: { getSegmentAvailabilityStart: () => 0, getSegmentAvailabilityEnd: () => 2 } } as any);
        policy.install();
        const engine = new shaka.net.NetworkingEngine();
        engine.configure(shaka.util.PlayerConfiguration.createDefault().networking);
        if (path !== '/forbidden') engine.registerRequestFilter(async (type: any, request: any, context: any) => { await policy.admit(type, request, context); });
        const parameters = shaka.net.NetworkingEngine.defaultRetryParameters(); parameters.maxAttempts = 1;
        const request = shaka.net.NetworkingEngine.makeRequest([uri], parameters); request.headers.Range = 'bytes=10-19';
        let size = 0;
        try { size = (await engine.request(1, request, { stream, type: 1 }).promise).data.byteLength; } catch {}
        outcomes.push({ boundary: policy.boundary, size, segments: policy.counts.segment });
        await engine.destroy(); policy.close();
      }
      return outcomes;
    }, origin);
    expect(outcomes).toEqual([{ boundary: 'NONE', size: 10, segments: 1 },
      { boundary: 'RESOURCE', size: 0, segments: 0 }, { boundary: 'RESOURCE', size: 0, segments: 0 },
      { boundary: 'RESOURCE', size: 0, segments: 0 }, { boundary: 'UNDECLARED', size: 0, segments: 0 }]);
    expect(hits).toBe(4); expect(forbidden).toBe(0);
  } finally { server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); }
});

test('publication waits for SDK acceptance and never commits a rejected or protected model', async ({ page }) => {
  await page.goto('./');
  const result = await page.evaluate(async () => {
    const { AbemaDashPolicy } = await import('/harness/src/abema-dash-policy.ts');
    const admissionLimits = await (await import('/harness/tests/abema-sdk.ts')).declaredLimits();
    const { declaredModel } = await import('/harness/tests/abema-sdk.ts');
    const source = 'https://linear-abematv.akamaized.net/channel/abema-news/manifest.mpd?t=synthetic';
    const media = 'https://linear-abematv.akamaized.net/exact/one';
    const policy = new AbemaDashPolicy(source, 'a'.repeat(32), 10000, undefined, undefined, false, false, undefined, admissionLimits);
    const { stream, model } = declaredModel(() => media);
    await policy.publish(model as any);
    const previous = (policy as any).current;
    let reject!: () => void, called = false;
    const gate = new Promise<void>((_yes, no) => { reject = () => no(new Error('synthetic rejection')); });
    const publishing = policy.publish(model as any, () => { called = true; return gate; });
    for (let spin = 0; !called && spin < 200; spin++) await Promise.resolve();
    if (!called) throw new Error('Controlled filter not reached');
    let settled = false;
    const request = policy.admit(1, { method: 'GET', body: null, uris: [media], headers: {} } as any, { stream, type: 1 } as any)
      .then(() => { settled = true; }, () => { settled = true; });
    await Promise.resolve();
    const held = !settled, hidden = (policy as any).current === previous;
    reject(); try { await publishing; } catch {} await request;
    let acceptedProtected = false;
    const protectedPolicy = new AbemaDashPolicy(source, 'b'.repeat(32), 10000, undefined, undefined, false, false, undefined, admissionLimits);
    const protectedModel = declaredModel(() => media); protectedModel.stream.encrypted = true;
    try { await protectedPolicy.publish(protectedModel.model as any, async () => { acceptedProtected = true; }); } catch {}
    return { held, hidden, unchanged: (policy as any).current === previous, boundary: policy.boundary,
      ended: policy.lifetime.signal.aborted, acceptedProtected, protectedBoundary: protectedPolicy.boundary,
      protectedEntries: (protectedPolicy as any).current.files.size };
  });
  expect(result).toEqual({ held: true, hidden: true, unchanged: true, boundary: 'MANIFEST', ended: true,
    acceptedProtected: false, protectedBoundary: 'PROTECTION', protectedEntries: 0 });
});

test('pinned parser initial and refresh paths wait for host.filter and report rejection without publishing it', async ({ page }) => {
  await page.goto('./');
  const result = await page.evaluate(async () => {
    const { AbemaDashPolicy, guardedDashFactory } = await import('/harness/src/abema-dash-policy.ts');
    const admissionLimits = await (await import('/harness/tests/abema-sdk.ts')).declaredLimits();
    const shaka = (await import('/harness/tests/abema-sdk.ts')).default;
    const source = 'https://linear-abematv.akamaized.net/channel/abema-news/manifest.mpd?t=synthetic';
    const start = new Date(Date.now() - 20000).toISOString();
    const xml = `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="dynamic" availabilityStartTime="${start}" minimumUpdatePeriod="PT60S" timeShiftBufferDepth="PT30S" minBufferTime="PT1S"><BaseURL>https://linear-abematv.akamaized.net/exact/</BaseURL><Period start="PT0S"><AdaptationSet mimeType="video/mp4" codecs="avc1.42c01e"><SegmentTemplate timescale="1" duration="2" startNumber="1" initialization="init-$RepresentationID$.mp4" media="segment-$Number$.m4s"/><Representation id="v" bandwidth="100000" width="640" height="360"/></AdaptationSet></Period></MPD>`;
    const policy = new AbemaDashPolicy(source, 'a'.repeat(32), 10000, undefined, undefined, false, false, undefined, admissionLimits);
    const parser = guardedDashFactory(policy)(); parser.configure(shaka.util.PlayerConfiguration.createDefault().manifest, () => false);
    let called = 0, errors = 0, release!: () => void, reject!: () => void;
    const host = { networkingEngine: { request: () => {
      policy.audit(new TextEncoder().encode(xml));
      return shaka.util.AbortableOperation.completed({ uri: source, originalUri: source,
        data: new TextEncoder().encode(xml), headers: { 'content-type': 'application/dash+xml' } });
    } }, filter: () => { called++; return new Promise<void>((yes, no) => { release = yes; reject = () => no(new Error('synthetic')); }); },
      makeTextStreamsForClosedCaptions: () => {}, onTimelineRegionAdded: () => {}, onEvent: () => {},
      onError: () => { errors++; }, isLowLatencyMode: () => false, isAutoLowLatencyMode: () => false,
      enableLowLatencyMode: () => {}, updateDuration: () => {}, newDrmInfo: () => {}, onManifestUpdated: () => {},
      getBandwidthEstimate: () => 1000000, onMetadata: () => {}, onInitialVariantChosen: () => {},
      getStreamingRetryParameters: () => shaka.util.PlayerConfiguration.createDefault().streaming.retryParameters };
    let initialSettled = false;
    const starting = parser.start(source, host as any).then(model => { initialSettled = true; return model; });
    for (let spin = 0; called < 1 && spin < 1000; spin++) await Promise.resolve();
    if (called < 1) throw new Error('Controlled initial filter not reached');
    const initialHeld = !initialSettled, initialEmpty = (policy as any).current.files.size === 0;
    release(); await starting;
    const accepted = (policy as any).current;
    let refreshSettled = false;
    const updating = parser.update().then(() => { refreshSettled = true; }, () => { refreshSettled = true; });
    for (let spin = 0; called < 2 && spin < 1000; spin++) await Promise.resolve();
    if (called < 2) throw new Error('Controlled refresh filter not reached');
    const refreshHeld = !refreshSettled, candidateHidden = (policy as any).current === accepted;
    reject(); await updating; await Promise.resolve();
    const result = { called, initialHeld, initialEmpty, refreshHeld, candidateHidden,
      unchanged: (policy as any).current === accepted, boundary: policy.boundary, ended: policy.lifetime.signal.aborted, errors };
    await parser.stop(); return result;
  });
  expect(result).toEqual({ called: 2, initialHeld: true, initialEmpty: true, refreshHeld: true, candidateHidden: true,
    unchanged: true, boundary: 'MANIFEST', ended: true, errors: 1 });
});

test('late play fulfillment cannot restore play state after shared cleanup', async ({ page }) => {
  await page.goto('./');
  const result = await page.evaluate(async () => {
    const { AbemaPlayback } = await import('/harness/src/abema-playback.ts');
    const manifest = new URL('/harness/media/a/manifest.mpd', location.href).href;
    const proof = new AbemaPlayback(document.body, { manifest, media: (uri: string) => uri.startsWith(new URL('/harness/media/a/', location.href).href) });
    const ready = await proof.prepare(manifest, 'a'.repeat(32), 20000);
    const video = (proof as any).video;
    let release!: () => void;
    video.play = () => new Promise<void>(yes => { release = yes; });
    const playing = proof.play();
    const first = proof.close(), second = proof.close();
    const cleanup = await Promise.all([first, second]);
    release();
    return { ready, cleanup, result: await playing, stage: proof.evidence().stage,
      boundary: proof.evidence().boundary, formats: proof.evidence().formats, detached: !video.isConnected };
  });
  expect(result).toEqual({ ready: 'ready', cleanup: ['confirmed', 'confirmed'], result: 'refused', stage: 'cleanup',
    boundary: 'CANCELLED', formats: { basis: 'last-sdk-buffered-playhead' }, detached: true });
});

test('dispatch consumes receipts, retains snapshot ownership and refuses Range aliases or mutation before Fetch', async ({ page }) => {
  const hits: Record<string, number> = {};
  const server = createServer((request, response) => {
    const path = request.url ?? 'unknown'; hits[path] = (hits[path] ?? 0) + 1;
    response.writeHead(206, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Content-Range',
      'Content-Range': 'bytes 10-19/100' }); response.end(Buffer.alloc(10));
  });
  await new Promise<void>(yes => server.listen(0, '127.0.0.1', yes));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error();
  const origin = 'http://127.0.0.1:' + address.port;
  try {
    await page.goto('./');
    const outcomes = await page.evaluate(async origin => {
      const { AbemaDashPolicy } = await import('/harness/src/abema-dash-policy.ts');
    const admissionLimits = await (await import('/harness/tests/abema-sdk.ts')).declaredLimits();
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const limits = core.mediaRequestLimits();
      const { default: shaka, declaredModel } = await import('/harness/tests/abema-sdk.ts');
      const outcomes = [];
      for (const path of ['/previous', '/evicted', '/duplicate', '/alias-after', '/mutated', '/recase', '/undefined-after', '/replay']) {
        const uri = origin + path; let declared = uri;
        const policy = new AbemaDashPolicy(origin + '/manifest.mpd', 'a'.repeat(32), 10000, raw => raw.startsWith(origin + '/'), undefined, false, false, limits, admissionLimits);
        const { stream, model } = declaredModel(() => declared, 10, 19);
        await policy.publish(model as any); policy.install();
        const engine = new shaka.net.NetworkingEngine(); engine.configure(shaka.util.PlayerConfiguration.createDefault().networking);
        const filter = async (type: any, request: any, context: any) => { await policy.admit(type, request, context); };
        engine.registerRequestFilter(filter);
        engine.registerRequestFilter(async (_type: any, request: any) => {
          if (path === '/previous' || path === '/evicted') {
            declared = origin + '/second'; await policy.publish(model as any);
            if (path === '/evicted') { declared = origin + '/third'; await policy.publish(model as any); }
          }
          if (path === '/alias-after') request.headers.range = 'bytes=10-19';
          if (path === '/mutated') request.headers.Range = 'bytes=11-20';
          if (path === '/recase') { delete request.headers.Range; request.headers.range = 'bytes=10-19'; }
          if (path === '/undefined-after') request.headers['X-Changed'] = undefined;
        });
        const parameters = shaka.net.NetworkingEngine.defaultRetryParameters(); parameters.maxAttempts = 1;
        const request = shaka.net.NetworkingEngine.makeRequest([uri], parameters); request.headers.Range = 'bytes=10-19';
        if (path === '/duplicate') request.headers.range = 'bytes=10-19';
        let size = 0, replaySize = 0;
        try { size = (await engine.request(1, request, { stream, type: 1 }).promise).data.byteLength; } catch {}
        if (path === '/replay') {
          engine.unregisterRequestFilter(filter);
          try { replaySize = (await engine.request(1, request, { stream, type: 1 }).promise).data.byteLength; } catch {}
        }
        outcomes.push({ size, replaySize, boundary: policy.boundary }); await engine.destroy(); policy.close();
      }
      return outcomes;
    }, origin);
    expect(outcomes).toEqual([{ size: 10, replaySize: 0, boundary: 'NONE' }, { size: 0, replaySize: 0, boundary: 'UNDECLARED' },
      { size: 0, replaySize: 0, boundary: 'RESOURCE' }, { size: 0, replaySize: 0, boundary: 'UNDECLARED' },
      { size: 0, replaySize: 0, boundary: 'UNDECLARED' }, { size: 0, replaySize: 0, boundary: 'UNDECLARED' },
      { size: 0, replaySize: 0, boundary: 'UNDECLARED' },
      { size: 10, replaySize: 0, boundary: 'UNDECLARED' }]);
    expect(hits).toEqual({ '/previous': 1, '/replay': 1 });
  } finally { server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); }
});

test('publication cannot evict an in-flight receipt and deliver its stale body to Shaka', async ({ page }) => {
  let hits = 0;
  const server = createServer((_request, response) => {
    hits++; response.writeHead(206, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Content-Range',
      'Content-Range': 'bytes 10-19/100' }); response.write(Buffer.alloc(5)); // Hold the second half until owned cancellation.
  });
  await new Promise<void>(yes => server.listen(0, '127.0.0.1', yes));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error();
  const origin = 'http://127.0.0.1:' + address.port;
  try {
    await page.goto('./');
    await page.evaluate(async origin => {
      const { AbemaDashPolicy } = await import('/harness/src/abema-dash-policy.ts');
    const admissionLimits = await (await import('/harness/tests/abema-sdk.ts')).declaredLimits();
      const core = await import('/harness/core/tachiai_core_web.js'); await core.default(); const limits = core.mediaRequestLimits();
      const { default: shaka, declaredModel } = await import('/harness/tests/abema-sdk.ts');
      let declared = origin + '/inflight', delivered = 0;
      const policy = new AbemaDashPolicy(origin + '/manifest.mpd', 'a'.repeat(32), 10000, raw => raw.startsWith(origin + '/'), undefined, false, false, limits, admissionLimits);
      const { stream, model } = declaredModel(() => declared, 10, 19);
      await policy.publish(model as any); policy.install();
      const engine = new shaka.net.NetworkingEngine(); engine.configure(shaka.util.PlayerConfiguration.createDefault().networking);
      engine.registerRequestFilter(async (type: any, request: any, context: any) => { await policy.admit(type, request, context); });
      const parameters = shaka.net.NetworkingEngine.defaultRetryParameters(); parameters.maxAttempts = 1;
      const request = shaka.net.NetworkingEngine.makeRequest([declared], parameters, async () => { delivered++; }); request.headers.Range = 'bytes=10-19';
      const pending = engine.request(1, request, { stream, type: 1 }).promise.then(() => true, () => false);
      (window as any).staleReceipt = { policy, engine, pending, model, delivered: () => delivered,
        change: (value: string) => { declared = origin + value; } };
    }, origin);
    await expect.poll(() => hits).toBe(1);
    const result = await page.evaluate(async () => {
      const state = (window as any).staleReceipt;
      state.change('/second'); await state.policy.publish(state.model);
      state.change('/third'); try { await state.policy.publish(state.model); } catch {}
      const resolved = await state.pending;
      const result = { resolved, boundary: state.policy.boundary, delivered: state.delivered(), segments: state.policy.counts.segment };
      await state.engine.destroy(); state.policy.close(); return result;
    });
    expect(result).toEqual({ resolved: false, boundary: 'UNDECLARED', delivered: 0, segments: 0 });
    expect(hits).toBe(1);
  } finally { server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); }
});

// #1276: a long replay's manifest, as the owned fixture. 8 h of 2 s segments
// (timescale 12288) in `videos` video representations and one audio, every
// segment served from the fixture's own first minute.
// With `uncompressed`, each video representation carries its own timeline
// written out one entry per segment, the largest document a real-shaped
// manifest needs for the same segments.
function longManifest(videos: number, hours = 8, timeline = true, uncompressed = false) {
  const segments = hours * 1800, seconds = hours * 3600;
  // ABEMA's starts have fifteen digits; the entries are indented as served.
  const entries = uncompressed ? Array.from({ length: segments }, (_, index) =>
    `\n\t\t\t\t\t\t<S t="${153000000000000 + index * 24576}" d="24576" />`).join('') : '';
  const own = '<SegmentTemplate timescale="12288" presentationTimeOffset="153000000000000" initialization="init-$RepresentationID$.m4s" media="chunk-$RepresentationID$-$Number%05d$.m4s" startNumber="1">' +
    `<SegmentTimeline>${entries}</SegmentTimeline></SegmentTemplate>`;
  const video = Array.from({ length: videos }, (_, index) =>
    `<Representation id="v${index}" mimeType="video/mp4" codecs="avc1.42c01e" bandwidth="${358514 + index}" width="640" height="360" sar="1:1"` +
    (uncompressed ? `>${own}</Representation>` : '/>')).join('');
  const template = timeline ? `<SegmentTimeline><S t="0" d="24576" r="${segments - 1}"/></SegmentTimeline></SegmentTemplate>` :
    '</SegmentTemplate>';
  return `<?xml version="1.0" encoding="utf-8"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-live:2011" type="static" mediaPresentationDuration="PT${seconds}S" maxSegmentDuration="PT2S" minBufferTime="PT4S"><Period id="0" start="PT0S">` +
    `<AdaptationSet id="0" contentType="video" segmentAlignment="true">${uncompressed ? '' : `<SegmentTemplate timescale="12288" ${timeline ? '' : 'duration="24576" '}initialization="init-$RepresentationID$.m4s" media="chunk-$RepresentationID$-$Number%05d$.m4s" startNumber="1">${template}`}${video}</AdaptationSet>` +
    `<AdaptationSet id="1" contentType="audio" segmentAlignment="true"><Representation id="a" mimeType="audio/mp4" codecs="mp4a.40.2" bandwidth="20196" audioSamplingRate="48000"><SegmentTemplate timescale="48000" duration="96000" initialization="init-$RepresentationID$.m4s" media="chunk-$RepresentationID$-$Number%05d$.m4s" startNumber="1"/></Representation></AdaptationSet>` +
    '</Period></MPD>';
}

async function longServer(manifest: () => string) {
  const hits = { manifest: 0, media: 0, denied: 0 };
  const server = createServer(async (request, response) => {
    try {
      const name = (request.url ?? '').slice(1);
      if (name === 'manifest.mpd') {
        hits.manifest++;
        response.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/dash+xml' }); response.end(manifest()); return;
      }
      const file = /^init-(v[0-9]+|a)\.m4s$/.exec(name) ?? /^chunk-(v[0-9]+|a)-([0-9]{5})\.m4s$/.exec(name);
      if (!file) { hits.denied++; throw new Error(); }
      const stream = file[1] === 'a' ? 1 : 0, number = file[2] === undefined ? undefined : (Number(file[2]) - 1) % 30 + 1;
      const bytes = await readFile(new URL('../build/public/media/a/' + (number === undefined ? `init-stream${stream}.m4s` :
        `chunk-stream${stream}-${String(number).padStart(5, '0')}.m4s`), import.meta.url));
      hits.media++;
      response.writeHead(200, { 'Access-Control-Allow-Origin': '*', 'Content-Type': 'video/mp4' }); response.end(bytes);
    } catch { response.writeHead(404); response.end(); }
  });
  await new Promise<void>(yes => server.listen(0, '127.0.0.1', yes));
  const address = server.address(); if (!address || typeof address === 'string') throw new Error();
  return { hits, origin: 'http://127.0.0.1:' + address.port,
    close: async () => { server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); } };
}

test('a long replay within the core limits is admitted and plays, declaring each initialization once', async ({ page }) => {
  const xml = longManifest(5), served = await longServer(() => xml);
  try {
    await page.goto('./');
    const prepared = await page.evaluate(async origin => {
      const { AbemaPlayback } = await import('/harness/src/abema-playback.ts');
      const proof = (window as any).longFixture = new AbemaPlayback(document.body, {
        manifest: origin + '/manifest.mpd', media: uri => new URL(uri).origin === origin && !new URL(uri).search });
      const button = document.createElement('button'); button.textContent = 'Long fixture'; button.onclick = () => { void proof.play(); }; document.body.append(button);
      const started = performance.now(), ready = await proof.prepare(origin + '/manifest.mpd', 'a'.repeat(32), 60000);
      const policy = (proof as any).policy;
      if (!policy) return { ready, evidence: proof.evidence() };
      const files: Map<string, string | Set<string>> = policy.current.files;
      const inits = [...files.keys()].filter(uri => uri.includes('/init-'));
      return { ready, preparedMs: performance.now() - started, files: files.size, inits: inits.length,
        initUses: inits.map(uri => files.get(uri)).every(uses => typeof uses === 'string'), boundary: policy.boundary };
    }, served.origin);
    // 5 video and 1 audio representation: 14400 segments each, and each initialization once.
    expect(prepared).toMatchObject({ ready: 'ready', files: 6 * 14400 + 6, inits: 6, initUses: true, boundary: 'NONE' });
    console.log(`long replay admission: ${prepared.files} files prepared in ${Math.round(prepared.preparedMs)} ms`);
    await page.getByRole('button', { name: 'Long fixture' }).click();
    await expect.poll(() => page.evaluate(() => (window as any).longFixture.evidence().advancedMs)).toBeGreaterThan(1000);
    const result = await page.evaluate(async () => {
      const proof = (window as any).longFixture, evidence = proof.evidence();
      return { evidence, cleanup: await Promise.all([proof.close(), proof.close()]) };
    });
    expect(result.evidence).toMatchObject({ boundary: 'NONE', width: 640, height: 360 });
    expect(result.evidence.counts.initialization).toBeGreaterThan(0); expect(result.evidence.counts.segment).toBeGreaterThan(0);
    expect(result.cleanup).toEqual(['confirmed', 'confirmed']);
    expect(served.hits.manifest).toBe(1); expect(served.hits.media).toBeGreaterThan(0); expect(served.hits.denied).toBe(0);
  } finally { await served.close(); }
});

test('an uncompressed long replay the admission limits admit fits the document limits', async ({ page }) => {
  // #1276: 8 h of 2 s segments, each of ten video representations with its own
  // timeline of one entry per segment, and one audio representation.
  const xml = longManifest(10, 8, true, true), served = await longServer(() => xml);
  try {
    await page.goto('./');
    const limits = await page.evaluate(async () => (await import('/harness/tests/abema-sdk.ts')).declaredLimits());
    expect(new TextEncoder().encode(xml).length).toBeLessThanOrEqual(limits.bytes);
    expect(new TextEncoder().encode(xml).length).toBeGreaterThan(5 * 1024 * 1024);
    const prepared = await page.evaluate(async origin => {
      const { AbemaPlayback } = await import('/harness/src/abema-playback.ts');
      const proof = new AbemaPlayback(document.body, { manifest: origin + '/manifest.mpd', media: uri => new URL(uri).origin === origin && !new URL(uri).search });
      const started = performance.now(), ready = await proof.prepare(origin + '/manifest.mpd', 'a'.repeat(32), 120000);
      const policy = (proof as any).policy, result = { ready, preparedMs: performance.now() - started,
        files: policy?.current.files.size, boundary: proof.evidence().boundary };
      await proof.close(); return result;
    }, served.origin);
    expect(prepared).toMatchObject({ ready: 'ready', files: 11 * 14400 + 11, boundary: 'NONE' });
    console.log(`uncompressed long replay admission: ${prepared.files} files prepared in ${Math.round(prepared.preparedMs)} ms`);
    expect(served.hits.denied).toBe(0);
  } finally { await served.close(); }
});

test('a manifest document over the core limits is refused before the SDK parses it', async ({ page }) => {
  await page.goto('./');
  const result = await page.evaluate(async () => {
    const limits = await (await import('/harness/tests/abema-sdk.ts')).declaredLimits();
    const { AbemaDashPolicy } = await import('/harness/src/abema-dash-policy.ts');
    const uri = 'https://fixture.invalid/manifest.mpd';
    const open = '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:x="urn:x"><Period>', close = '</Period></MPD>';
    // A manifest without a period is refused (#1375), so each holds one.
    const nested = (depth: number) => '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Period/>' + '<a>'.repeat(depth - 1) + '</a>'.repeat(depth - 1) + '</MPD>';
    const attributes = (count: number) => open + '<a ' + Array.from({ length: count }, (_, index) => `x:a${index}="1"`).join(' ') + '/>' + close;
    const many = (name: string, count: number) => '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011">' +
      `<${name}/>`.repeat(count) + (name === 'Period' ? '' : '<Period/>') + '</MPD>';
    const documents: Record<string, string> = {
      bytes: open + '<!--' + ' '.repeat(limits.bytes) + '-->' + close, bytesWithin: open + '<!--' + ' '.repeat(limits.bytes - 200) + '-->' + close,
      elements: open + '<a/>'.repeat(limits.elements) + close, elementsWithin: open + '<a/>'.repeat(limits.elements - 2) + close,
      depth: nested(limits.depth + 1), depthWithin: nested(limits.depth),
      attributes: attributes(limits.attributes + 1), attributesWithin: attributes(limits.attributes),
      periods: many('Period', limits.periods + 1), periodsWithin: many('Period', limits.periods),
      representations: open + '<AdaptationSet>' + '<Representation/>'.repeat(limits.representations + 1) + '</AdaptationSet>' + close,
      representationsWithin: open + '<AdaptationSet>' + '<Representation/>'.repeat(limits.representations) + '</AdaptationSet>' + close,
      baseUrls: many('BaseURL', limits.baseUrlElements + 1), baseUrlsWithin: many('BaseURL', limits.baseUrlElements),
    };
    const outcomes: Record<string, string> = {};
    for (const [name, document] of Object.entries(documents)) {
      const policy = new AbemaDashPolicy(uri, 'a'.repeat(32), 10000, undefined, undefined, false, false, undefined, limits);
      try { policy.audit(new TextEncoder().encode(document)); } catch {}
      outcomes[name] = policy.boundary; policy.close();
    }
    return { limits, outcomes };
  });
  const vector = async (name: string) => JSON.parse(await readFile(new URL(`../../../conformance/feed/${name}.json`, import.meta.url), 'utf8')).cases[0].expected;
  expect(result.limits).toEqual({ ...await vector('dash-admission-limits'), ...await vector('dash-manifest-limits') });
  expect(result.outcomes).toEqual({ bytes: 'LIMIT', bytesWithin: 'NONE', elements: 'LIMIT', elementsWithin: 'NONE', depth: 'LIMIT', depthWithin: 'NONE',
    attributes: 'LIMIT', attributesWithin: 'NONE', periods: 'LIMIT', periodsWithin: 'NONE', representations: 'LIMIT',
    representationsWithin: 'NONE', baseUrls: 'LIMIT', baseUrlsWithin: 'NONE' });
});

test('a manifest over the core limits is refused before any media request', async ({ page }) => {
  await page.goto('./');
  const limits = await page.evaluate(async () => (await import('/harness/tests/abema-sdk.ts')).declaredLimits());
  // Too many files: 8 h of 2 s segments in 12 video representations and one audio.
  // One representation longer than 24 h, with and without a timeline.
  const cases: [string, string][] = [['files', longManifest(12)], ['segments', longManifest(1, 24.5, false)],
    ['timeline', longManifest(1, 24.5)]];
  const outcomes: Record<string, unknown> = {};
  for (const [name, xml] of cases) {
    const served = await longServer(() => xml);
    try {
      outcomes[name] = await page.evaluate(async origin => {
        const { AbemaPlayback } = await import('/harness/src/abema-playback.ts');
        const proof = new AbemaPlayback(document.body, { manifest: origin + '/manifest.mpd', media: uri => new URL(uri).origin === origin && !new URL(uri).search });
        const ready = await proof.prepare(origin + '/manifest.mpd', 'a'.repeat(32), 60000), evidence = proof.evidence();
        await proof.close();
        return { ready, boundary: evidence.boundary, segments: evidence.counts.segment, initialization: evidence.counts.initialization };
      }, served.origin);
      expect(served.hits.media, name).toBe(0); expect(served.hits.denied, name).toBe(0);
    } finally { await served.close(); }
  }
  const vector = (name: string) => readFile(new URL(`../../../conformance/feed/${name}.json`, import.meta.url), 'utf8').then(text => JSON.parse(text).cases[0].expected);
  expect(limits).toEqual({ ...await vector('dash-admission-limits'), ...await vector('dash-manifest-limits') });
  expect(outcomes).toEqual({
    files: { ready: 'refused', boundary: 'RESOURCE', segments: 0, initialization: 0 },
    segments: { ready: 'refused', boundary: 'LIMIT', segments: 0, initialization: 0 },
    timeline: { ready: 'refused', boundary: 'LIMIT', segments: 0, initialization: 0 } });
});
