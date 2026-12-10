import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';

// The provider frame's copy of the shared core's ABEMA media, CDN and license
// rules must give every one of the core's own answers (#991).
const vectors = (name: string) => JSON.parse(readFileSync(new URL(`../../../conformance/provider/abema/${name}.json`, import.meta.url), 'utf8'));
const suites = ['cdn-host', 'media-source', 'replay-source-bound', 'declared-media', 'license'].map(name => vectors(name));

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
      abema_replay_source_bound: input => rules.abemaReplaySourceBound(input.url, input.advertised, input.episodeId, input.mediaToken),
      abema_declared_media_verdict: input => rules.abemaDeclaredMediaVerdict(input.url, input.manifest),
      abema_license_allowed: input => rules.abemaLicenseAllowed(input.url, input.method, input.binding, input.mediaToken),
    };
    const failed: string[] = [];
    for (const suite of suites) for (const item of suite.cases) {
      const actual = run[suite.function](item.input);
      if (actual !== item.expected) failed.push(`${suite.function}: ${item.name}: ${String(actual)}`);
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
