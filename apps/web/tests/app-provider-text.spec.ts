import { expect, test, type Page } from '@playwright/test';
import { APP_ORIGIN } from './app-origin';

// Provider text translation (#643) in the desktop app (#950), with a fake of
// its translation bridge: Android's Provider text and Source language
// sections, and provider text replaced once translated. The web app in a
// browser has no translator and shows neither (UX-044).
const origin = APP_ORIGIN;
const STREAMS = {
  abema: [{ id: '5d1b2a6e-0c4f-4e7a-9a43-2f6e3c1d7b01', title: 'ニュースチャンネル', resource: { kind: 'channel', identity: 'news-test', intent: 'CHANNEL' }, availability: 'UNKNOWN' }],
  twitch: [{ id: '5d1b2a6e-0c4f-4e7a-9a43-2f6e3c1d7b02', title: 'すもうのはいしんです', resource: { kind: 'broadcaster', identity: '555', intent: 'CHANNEL' }, availability: 'UNKNOWN' }],
};
const section = (page: Page, name: string) => page.locator('.settings-section').filter({ has: page.getByRole('heading', { name, exact: true }) });

test.beforeEach(async ({ page }) => {
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
});

// Boots the app with the streams above and, on desktop, a translation bridge
// that answers every language and translates by prefixing `EN `, and gives
// `lists` as the stored JSA names lists (#1906), which `glossaryLists` changes.
async function boot(page: Page, desktop: boolean, streams: typeof STREAMS = STREAMS, lists?: unknown[]) {
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { bootApp } from '/harness/src/app-main.ts';
    import { AppConfigStore } from '/harness/src/app-config.ts';
    const fake = window.translationFake = { prepared: [], translated: [] };
    ${desktop ? `window.tachiaiDesktop = { translation: {
      supportsTarget: async () => ({ ok: true, value: true }),
      supportsPair: async () => ({ ok: true, value: true }),
      prepare: async (source, target, enabled) => { fake.prepared.push([source, target, enabled]); return { ok: true }; },
      translate: async (text, source, target) => { fake.translated.push([source, target]); return { ok: true, value: 'EN ' + text }; },
      ${lists ? `glossaryLists: async () => ({ ok: true, value: fake.lists }),
      subscribeGlossary: listener => { fake.glossaryChanged = listener; return () => {}; },` : ''}
    } };
    fake.lists = ${JSON.stringify(lists ?? [])};` : ''}
    const store = new AppConfigStore(), saved = ${JSON.stringify(streams)};
    if (!(await store.read()).providers[0].streams.length) await store.changeConfig(config => {
      config.providers[0].streams = saved.abema; config.providers[1].streams = saved.twitch; return config;
    });
    void bootApp();
  ` }));
  await page.goto('app.html');
  await expect(page.locator('#app-source-list input')).toHaveCount(4);
}
const configure = async (page: Page, name: string) => {
  await page.getByRole('button', { name: 'Providers', exact: true }).click();
  await page.getByRole('button', { name: `Configure ${name}`, exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name, exact: true })).toBeVisible();
};

test('the web app in a browser has no translation settings and shows originals (UX-044)', async ({ page }) => {
  await boot(page, false);
  await expect(page.getByText('ニュースチャンネル', { exact: true })).toBeVisible();
  await configure(page, 'ABEMA');
  await expect(section(page, 'Connection')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Provider text', exact: true })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Source language', exact: true })).toHaveCount(0);
  await expect(page.getByRole('checkbox', { name: 'Translate provider text' })).toHaveCount(0);
});

test('desktop: Translate provider text and Source language as on Android, and translated titles once ready', async ({ page }) => {
  await boot(page, true);
  // Off by default: originals, and nothing reaches the translator.
  await expect(page.getByText('ニュースチャンネル', { exact: true })).toBeVisible();
  await configure(page, 'ABEMA');
  const text = section(page, 'Provider text'), source = section(page, 'Source language');
  const toggle = text.getByRole('checkbox', { name: 'Translate provider text', exact: true });
  await expect(toggle).not.toBeChecked();
  await expect(text.getByRole('status')).toHaveText('Off. Provider text is shown as supplied.');
  await expect(source.locator('.section-status')).toHaveText('Translation is off');
  // ABEMA's default is Japanese, so its model is prepared once the switch is on.
  const button = source.getByRole('button', { name: 'Source language: Japanese (default)', exact: true });
  await expect(button).toBeVisible();
  await toggle.check();
  await expect(toggle).toBeChecked();
  await expect(text.getByRole('status')).toHaveText(/^On\. /);
  await expect(source.locator('.section-status')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).translationFake.prepared)).toContainEqual(['ja', 'en', true]);
  // The provider's configured stream, then the picker's row, show the translation.
  await expect(page.getByRole('region', { name: 'Settings' }).getByText('EN ニュースチャンネル', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Back to providers', exact: true }).click();
  await page.getByRole('button', { name: 'Back to streams', exact: true }).click();
  await expect(page.getByRole('checkbox', { name: 'Assign EN ニュースチャンネル to feed A', exact: true })).toBeVisible();
  // Twitch keeps its own switch: its stream stays as supplied.
  await expect(page.getByText('すもうのはいしんです', { exact: true })).toBeVisible();

  // Choosing another Source language is saved for this provider.
  await configure(page, 'ABEMA');
  await source.getByRole('button', { name: 'Source language: Japanese (default)', exact: true }).click();
  const choices = source.getByRole('menu');
  await expect(choices.getByRole('menuitemradio', { name: 'Japanese (default)', exact: true })).toHaveAttribute('aria-checked', 'true');
  await choices.getByRole('menuitemradio', { name: 'Auto', exact: true }).click();
  await expect(source.getByRole('button', { name: 'Source language: Auto', exact: true })).toBeVisible();
  const stored = await page.evaluate(async () => {
    const { AppConfigStore } = await import('/harness/src/app-config.ts'); return new AppConfigStore().textSettings();
  });
  expect(stored.providerText).toHaveLength(1);
  expect(stored.languages).toHaveLength(1);

  // Twitch's default is Auto, which identifies this text as Japanese (UX-039).
  await page.getByRole('button', { name: 'Back to providers', exact: true }).click();
  await page.getByRole('button', { name: 'Configure Twitch', exact: true }).click();
  await expect(section(page, 'Source language').getByRole('button', { name: 'Source language: Auto (default)', exact: true })).toBeVisible();
  await section(page, 'Provider text').getByRole('checkbox', { name: 'Translate provider text', exact: true }).check();
  await expect(page.getByRole('region', { name: 'Settings' }).getByText('EN すもうのはいしんです', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).translationFake.translated)).toContainEqual(['ja', 'en']);
});

// #1906: the sumo glossary has the stored JSA names lists main checks for,
// and a newly stored list replaces it at once, as on Android.
test('desktop: the sumo glossary uses the stored JSA names lists and their changes', async ({ page }) => {
  const lists = [{ edition: 100_001, entries: [{ id: 900_002, source: '乙山', reading: 'おつやま', english: 'Otsuyama' }] }];
  // ABEMA's Source language is Japanese, so the glossary's mixed text is still translated.
  await boot(page, true, { ...STREAMS, abema: [{ ...STREAMS.abema[0], title: '大相撲 乙山' }] }, []);
  await configure(page, 'ABEMA');
  await section(page, 'Provider text').getByRole('checkbox', { name: 'Translate provider text', exact: true }).check();
  const settings = page.getByRole('region', { name: 'Settings' });
  // The shipped names only: this rikishi is not among them.
  await expect(settings.getByText('EN 大相撲 乙山', { exact: true })).toBeVisible();
  await page.evaluate(value => { const fake = (window as any).translationFake; fake.lists = value; fake.glossaryChanged(); }, lists);
  await expect(settings.getByText('EN 大相撲 Otsuyama', { exact: true })).toBeVisible();
});
