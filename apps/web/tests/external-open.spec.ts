import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

// The desktop's external-open rule (the core's external_open_allowed, #1500)
// against the browser's own URL parsing: Chromium, as Electron opens the link
// in it. The browser's answer is the rule the desktop kept before it moved to
// the core: https, no user name, password or port, and a listed host.
type Core = { externalOpenAllowed(url: string): boolean; routeSetupUrl(service: 'proton' | 'windscribe'): string };
const core: Core = createRequire(import.meta.url)('../../../build/core/node/tachiai_core_web.js');
const vector: { cases: { name: string; input: { url: string } }[] } =
  JSON.parse(readFileSync(new URL('../../../conformance/routes/external-open-allowed.json', import.meta.url), 'utf8'));

// The core refuses a host that is not ASCII once decoded, where the browser
// maps it with IDNA; these may only ever be refused by the core.
const IDNA = new Set(['full-width host refused here though IDNA maps it']);

test('the core reads external links as the browser does', async ({ page }) => {
  await page.goto('about:blank');
  const hosts = ['www.twitch.tv', 'twitch.tv', 'abema.tv', ...(['proton', 'windscribe'] as const).map(service => new URL(core.routeSetupUrl(service)).hostname)];
  const generated = hosts.flatMap(host => [`https://${host}/`, `HTTPS://${host.toUpperCase()}/x`, `https://${host}:443/`, `https:\\\\${host}\\x`,
    `https://${host}./`, `https://x${host}/`, `https://${host}.evil.example/`, `https://user@${host}/`, `https://${host}:8443/`, `http://${host}/`,
    `https://${host.replace('.', '%2E')}/`, ` https://${host}/ `, `https://evil.example@${host}/`, `https://${host}@evil.example/`]);
  const cases = [...vector.cases.map(({ name, input }) => ({ name, url: input.url })), ...generated.map(url => ({ name: url, url }))];
  const browser: boolean[] = await page.evaluate(([urls, allowed]) => urls.map(text => {
    let url: URL;
    try { url = new URL(text); } catch { return false; }
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && allowed.includes(url.hostname);
  }), [cases.map(({ url }) => url), hosts] as const);
  const differing = cases.filter(({ url }, index) => core.externalOpenAllowed(url) !== browser[index]).map(({ name }) => name);
  expect(differing).toEqual([...IDNA]);
  for (const [index, { url }] of cases.entries()) if (core.externalOpenAllowed(url)) expect(browser[index], url).toBe(true);
});
