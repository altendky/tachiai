import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';

// The provider frame's copy of the shared core's ABEMA media, CDN and license
// rules must give every one of the core's own answers (#991).
const vectors = (name: string) => JSON.parse(readFileSync(new URL(`../../../conformance/provider/abema/${name}.json`, import.meta.url), 'utf8'));
const suites = ['cdn-host', 'media-source', 'replay-source-bound', 'replay-stream', 'declared-media', 'license', 'cdn-review']
  .map(name => vectors(name));

test.beforeEach(async ({ page }) => { await page.goto('./'); });

// The provider frame's copy of the core's manifest load rule (#1373), with
// the core's limits.
test('the provider frame counts manifest loads by the shared core rule', async ({ page }) => {
  const feed = (name: string) => JSON.parse(readFileSync(new URL(`../../../conformance/feed/${name}.json`, import.meta.url), 'utf8'));
  const suite = feed('dash-manifest-load'), limits = feed('dash-manifest-limits').cases[0].expected;
  const mismatches = await page.evaluate(async ({ suite, limits }) => {
    const { dashManifestLoad } = await import('/harness/src/abema-dash-loads.ts');
    return suite.cases.flatMap((item: any) => {
      const actual = dashManifestLoad(item.input.loads, item.input.dynamic, item.input.nowMs, limits);
      return JSON.stringify(actual) === JSON.stringify(item.expected) ? [] : [`${item.name}: ${JSON.stringify(actual)}`];
    });
  }, { suite, limits });
  expect(mismatches).toEqual([]);
  expect(suite.cases.length).toBeGreaterThan(10);
});

test('the provider frame applies the shared core ABEMA media rules', async ({ page }) => {
  const mismatches = await page.evaluate(async (suites) => {
    const rules = await import('/harness/src/abema-protected-binding.ts');
    const run: Record<string, (input: any) => unknown> = {
      abema_cdn_host: input => rules.abemaCdnHost(input.host),
      abema_media_source_verdict: input => rules.abemaMediaSourceVerdict(input.url, input.source, input.mediaToken),
      abema_replay_source_bound: input => rules.abemaReplaySourceBound(input.url, input.advertised, input.episodeId, input.mediaToken,
        input.manifestQuery),
      abema_replay_stream_allowed: input => rules.abemaReplayStreamAllowed(input.stream),
      abema_declared_media_verdict: input => rules.abemaDeclaredMediaVerdict(input.url, input.manifest),
      abema_license_allowed: input => rules.abemaLicenseAllowed(input.url, input.method, input.binding, input.mediaToken),
      // The core's CDN review (#1553), a record or null.
      abema_cdn_review: input => rules.abemaCdnReview(input.url, input.stage, input.nowMs),
    };
    const canonical = (value: unknown): string => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item) ?
      Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item);
    const failed: string[] = [];
    for (const suite of suites) for (const item of suite.cases) {
      const actual = run[suite.function](item.input);
      if (canonical(actual) !== canonical(item.expected)) failed.push(`${suite.function}: ${item.name}: ${canonical(actual)}`);
    }
    return failed;
  }, suites);
  expect(mismatches).toEqual([]);
  expect(suites.reduce((count, suite) => count + suite.cases.length, 0)).toBeGreaterThan(200);
});

// The frame's copy of the core's protected manifest audits (#1375).
const audits = ['request-initialization', 'manifest-transitions', 'manifest-transition', 'common-pssh'].map(name => vectors(name));

test('the provider frame applies the shared core protected manifest audits', async ({ page }) => {
  const mismatches = await page.evaluate(async (suites) => {
    const audit = await import('/harness/src/abema-manifest-audit.ts');
    const core = await import('/harness/core/tachiai_core_web.js'); await core.default();
    const limits = core.dashManifestLimits();
    const run: Record<string, (input: any) => unknown> = {
      abema_request_initialization: input => audit.abemaRequestInitialization(input.document, limits),
      abema_manifest_transitions: input => audit.abemaManifestTransitions(input.expectedKids, limits) ?? null,
      abema_manifest_transition: input => audit.abemaManifestTransition(input.transitions, input.document, limits),
      abema_common_pssh_hex: input => audit.abemaCommonPsshHex(input.kids, limits) ?? null,
    };
    const canonical = (value: unknown): string => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item) ?
      Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item);
    const failed: string[] = [];
    for (const suite of suites) for (const item of suite.cases) {
      const actual = run[suite.function](item.input);
      if (canonical(actual) !== canonical(item.expected)) failed.push(`${suite.function}: ${item.name}: ${canonical(actual)}`);
    }
    return failed;
  }, audits);
  expect(mismatches).toEqual([]);
  expect(audits.reduce((count, suite) => count + suite.cases.length, 0)).toBeGreaterThan(100);
});

// The provider frame's copy of the core's Clear Key challenge rule (#1373).
test('the provider frame applies the shared core Clear Key challenge rule', async ({ page }) => {
  const suite = JSON.parse(readFileSync(new URL('../../../conformance/playback/clear-key-request.json', import.meta.url), 'utf8'));
  const mismatches = await page.evaluate(async (suite) => {
    const { clearKeyRequest } = await import('/harness/src/abema-clear-key.ts');
    return suite.cases.flatMap((item: any) => {
      const actual = clearKeyRequest(item.input.body, item.input.expectedKids);
      return JSON.stringify(actual) === JSON.stringify(item.expected) ? [] : [`${item.name}: ${JSON.stringify(actual)}`];
    });
  }, suite);
  expect(mismatches).toEqual([]);
  expect(suite.cases.length).toBeGreaterThan(30);
});

// The provider frame's copy of the core's Clear Key licence rule (#1373),
// given the challenge's key IDs as the CDM owner gives them.
test('the provider frame applies the shared core Clear Key licence rule', async ({ page }) => {
  const suite = JSON.parse(readFileSync(new URL('../../../conformance/playback/clear-key-license.json', import.meta.url), 'utf8'));
  const mismatches = await page.evaluate(async (suite) => {
    const { clearKeyLicense, clearKeyRequest } = await import('/harness/src/abema-clear-key.ts');
    const decoded = (text: string) => {
      try { const binary = atob(text); return btoa(binary) === text ? Uint8Array.from(binary, character => character.charCodeAt(0)) : undefined; }
      catch { return undefined; }
    };
    return suite.cases.flatMap((item: any) => {
      const answer = decoded(item.input.answer), request = decoded(item.input.request);
      const standard = request !== undefined && clearKeyRequest(item.input.request, []).shape === 'standardKidsJson';
      const kids: string[] = standard ? JSON.parse(new TextDecoder().decode(request)).kids : [];
      const licence = standard && answer !== undefined ? clearKeyLicense(answer, kids) : undefined;
      const actual = licence === undefined ? null : new TextDecoder().decode(licence);
      return actual === item.expected ? [] : [`${item.name}: ${actual}`];
    });
  }, suite);
  expect(mismatches).toEqual([]);
  expect(suite.cases.length).toBeGreaterThan(20);
});

// The provider frame's copy of the core's Clear Key size bounds (#1497),
// which its CDM owner and license policy check.
test('the provider frame applies the shared core Clear Key size bounds', async ({ page }) => {
  const suite = JSON.parse(readFileSync(new URL('../../../conformance/playback/clear-key-limits.json', import.meta.url), 'utf8'));
  const bounds = await page.evaluate(async () => {
    const { CLEAR_KEY_REQUEST_BYTES, CLEAR_KEY_RESPONSE_BYTES } = await import('/harness/src/abema-clear-key.ts');
    return { requestBytes: CLEAR_KEY_REQUEST_BYTES, responseBytes: CLEAR_KEY_RESPONSE_BYTES };
  });
  expect(bounds).toEqual(suite.cases[0].expected);
});

// The provider frame's copy of the core's DASH model rules (#1375), with the
// core's limits.
test('the provider frame applies the shared core DASH model rules', async ({ page }) => {
  const feed = (name: string) => JSON.parse(readFileSync(new URL(`../../../conformance/feed/${name}.json`, import.meta.url), 'utf8'));
  const suites = ['dash-timeline-element', 'dash-segment-timeline', 'dash-base-url-element', 'dash-manifest-shape',
    'dash-representation-base-urls', 'dash-location', 'dash-attribute'].map(feed);
  const limits = { ...feed('dash-admission-limits').cases[0].expected, ...feed('dash-manifest-limits').cases[0].expected };
  const mismatches = await page.evaluate(async ({ suites, limits }) => {
    const model = await import('/harness/src/abema-dash-model.ts');
    const run: Record<string, (input: any) => unknown> = {
      dash_timeline_element: input => model.dashTimelineElement(input.prior, input.duration, limits),
      dash_segment_timeline: input => model.dashSegmentTimeline(input.input, limits),
      dash_base_url_element: input => model.dashBaseUrlElement(input.prior, input.inherited, input.resolved, limits),
      dash_manifest_shape_allowed: input => model.dashManifestShapeAllowed(input.periods, input.representations, limits),
      dash_representation_base_urls_allowed: input => model.dashRepresentationBaseUrlsAllowed(input.count, limits),
      dash_location_allowed: input => model.dashLocationAllowed(input.manifest, input.location),
      dash_attribute_allowed: input => model.dashAttributeAllowed(input.name, input.value),
    };
    const failed: string[] = [];
    for (const suite of suites) for (const item of suite.cases) {
      const actual = run[suite.function](item.input) ?? null;
      if (actual !== item.expected) failed.push(`${suite.function}: ${item.name}: ${String(actual)}`);
    }
    return failed;
  }, { suites, limits });
  expect(mismatches).toEqual([]);
  expect(suites.reduce((count: number, suite: any) => count + suite.cases.length, 0)).toBeGreaterThan(100);
});
