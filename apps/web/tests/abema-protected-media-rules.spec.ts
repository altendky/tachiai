import { readFileSync } from 'node:fs';
import { test, expect } from '@playwright/test';

// The provider frame's copy of the shared core's ABEMA media, CDN and license
// rules must give every one of the core's own answers (#991).
const vectors = (name: string) => JSON.parse(readFileSync(new URL(`../../../conformance/provider/abema/${name}.json`, import.meta.url), 'utf8'));
const suites = ['cdn-host', 'media-source', 'replay-source-bound', 'replay-stream', 'declared-media', 'license'].map(name => vectors(name));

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
