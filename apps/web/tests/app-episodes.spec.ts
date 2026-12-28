import { expect, test, type Page } from '@playwright/test';
import { withSavedStreams } from './app-saved-streams';
import { APP_ORIGIN } from './app-origin';

// The picker's collection Episodes page (#550), as on Android: a saved ABEMA
// series offers Episodes ›, its page lists the collection's episodes newest
// first with groups (#622), and an episode chosen for A or B plays in place
// of the collection. Provider listings come from a fake; nothing reaches ABEMA.
const origin = APP_ORIGIN;
const SERIES = '11111111-1111-4111-8111-111111111111';
const entry = (id: string, title: string, durationSeconds?: number) =>
  ({ resource: { kind: 'episode', identity: id, intent: 'VIDEO' }, title, ...(durationSeconds ? { durationSeconds } : {}) });
const slot = (id: string, title: string, durationSeconds?: number) =>
  ({ resource: { kind: 'slot', identity: 'sumo/' + id, intent: 'BROADCAST' }, title, ...(durationSeconds ? { durationSeconds } : {}) });
const groups = [{ id: '189-85_eg1', title: '生中継・見逃し' }, { id: '189-85_eg2', title: 'ハイライト' }];

async function boot(page: Page, options: { series?: boolean; hold?: boolean; lengths?: boolean } = {}) {
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { bootApp } from '/harness/src/app-main.ts';
    import { AppConfigStore } from '/harness/src/app-config.ts';
    import { AppEpisodesError } from '/harness/src/app-services.ts';
    const fake = window.episodesFake = { calls: [], queue: [], watched: [], lengths: [] };
    fake.answer = page => fake.queue.shift().resolve(page);
    fake.fail = failure => fake.queue.shift().reject(new AppEpisodesError(failure));
    const accounts = { sync() {}, observe: () => undefined, connect: async () => {}, validate: async () => {}, cancel() {}, forget: async () => {},
      subscribe: () => () => {},
      episodes(provider, parent, group, cursor, signal) {
        fake.calls.push({ instance: provider.id, parent, group: group ?? null, cursor: cursor ?? null });
        return new Promise((resolve, reject) => fake.queue.push({ resolve, reject }));
      },
      // Replay lengths (#672): each request waits for the test; leaving the page aborts it.
      ...(${options.lengths === true} ? { replayLengths(provider, resources, signal) {
        const call = { instance: provider.id, identities: resources.map(resource => resource.identity), aborted: false };
        fake.lengths.push(call);
        return new Promise((resolve, reject) => {
          call.resolve = found => resolve(found.map(([identity, seconds]) => ({ resource: resources.find(resource => resource.identity === identity) ??
            { kind: 'slot', identity, intent: 'BROADCAST' }, seconds })));
          call.reject = failure => reject(new AppEpisodesError(failure));
          signal.addEventListener('abort', () => { call.aborted = true; reject(new AppEpisodesError('TEMPORARY')); });
        });
      } } : {}) };
    const playback = ${options.hold ? `{ recovery: () => undefined, subscribe: () => () => {},
      // A start the test drives: its entry, and its abort.
      watch: (selection, sources, startup) => new Promise((resolve, reject) => {
        fake.watched.push(JSON.parse(JSON.stringify(selection))); fake.startup = startup; fake.resolve = resolve;
        startup.signal.addEventListener('abort', () => { fake.aborted = true; reject(Error('Stopped')); });
      }) }` : '{ async watch(selection, sources) { fake.watched.push(JSON.parse(JSON.stringify(selection))); } }'};
    const store = new AppConfigStore();
    if (!(await store.read()).providers[1].streams.length) await store.changeConfig(config => { ${withSavedStreams('config')} return config; });
    if (${options.series !== false} && !(await store.read()).providers[0].streams.some(stream => stream.id === '${SERIES}'))
      await store.changeConfig(config => {
        config.providers[0].streams.push({ id: '${SERIES}', title: 'ABEMA大相撲2026', resource: { kind: 'series', identity: '189-85', intent: 'COLLECTION' }, availability: 'UNKNOWN' });
        config.assignments.A = null; config.assignments.B = null; return config;
      });
    void bootApp(playback, accounts);
  ` }));
  await page.goto('app.html');
}
const fake = <T>(page: Page, run: (value: any) => T) => page.evaluate(run, undefined as never) as Promise<T>;
const answer = (page: Page, value: unknown) => page.evaluate(value => (window as any).episodesFake.answer(value), value);
const fail = (page: Page, failure: string) => page.evaluate(failure => (window as any).episodesFake.fail(failure), failure);
const setup = (page: Page) => page.evaluate(async () => { const { AppConfigStore } = await import('/harness/src/app-config.ts'); return new AppConfigStore().read(); });
const queued = (page: Page) => expect.poll(() => fake(page, () => (window as any).episodesFake.queue.length)).toBe(1);
const lengthCalls = (page: Page) => fake(page, () => (window as any).episodesFake.lengths.map((call: any) => ({ identities: call.identities, aborted: call.aborted })));
const lengths = (page: Page, at: number, found: [string, number][]) => page.evaluate(([at, found]) => (window as any).episodesFake.lengths[at as number].resolve(found), [at, found] as const);
const lengthsFail = (page: Page, at: number, failure: string) => page.evaluate(([at, failure]) => (window as any).episodesFake.lengths[at as number].reject(failure), [at, failure] as const);
const row = (page: Page, title: string) => page.locator('.source-row').filter({ has: page.locator('.source-copy > span', { hasText: title }) });

test('a saved series offers Episodes; choosing episodes for A and B persists and plays them', async ({ page }) => {
  await boot(page);
  const series = row(page, 'ABEMA大相撲2026');
  await expect(series.locator('small')).toHaveText(['Collection · choose an episode']);
  await expect(series.getByRole('button', { name: 'Episodes ›', exact: true })).toBeVisible();
  // Other items keep their rows; only the series offers episodes.
  await expect(page.getByRole('button', { name: 'Episodes ›', exact: true })).toHaveCount(1);
  await series.getByRole('checkbox', { name: 'Assign ABEMA大相撲2026 to feed A', exact: true }).check();
  await expect(page.locator('#app-selection-status')).toHaveText('Choose an episode for the selected collection with Episodes ›.');
  await expect(page.locator('#watch')).toBeDisabled();

  await series.getByRole('button', { name: 'Episodes ›', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#episodes/[0-9a-f-]{36}/${SERIES}$`));
  await expect(page.getByRole('heading', { level: 2, name: 'ABEMA大相撲2026', exact: true })).toBeVisible();
  await expect(page.locator('.episodes-heading small')).toHaveText('ABEMA · Episodes, newest first');
  await expect(page.getByRole('button', { name: 'Loading episodes…', exact: true })).toBeVisible();
  // Watch stays in place above the page, with the picker's message below it.
  await expect(page.locator('#watch')).toBeVisible();
  await expect(page.locator('#app-selection-status')).toHaveText('Choose an episode for the selected collection with Episodes ›.');
  expect(await fake(page, () => (window as any).episodesFake.calls.map((call: any) => [call.parent, call.group, call.cursor]))).toEqual([
    [{ kind: 'series', identity: '189-85', intent: 'COLLECTION' }, null, null]]);
  await answer(page, { entries: [slot('S12', '十二日目', 28800), entry('189-85_s1_p12', '幕内全取組ハイライト 12日目', 2700), entry('189-85_s1_p11', 'Preview', 40)],
    cursor: 'next-1', groups, group: '189-85_eg1' });
  const tabs = page.getByRole('tab');
  await expect(tabs).toHaveText(['生中継・見逃し', 'ハイライト']);
  await expect(tabs.first()).toHaveAttribute('aria-selected', 'true');
  const rows = page.locator('.episodes-page .source-row');
  await expect(rows.locator('.source-copy')).toHaveText(['十二日目8h', '幕内全取組ハイライト 12日目45m', 'Preview40s']);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Loading more episodes…', exact: true })).toBeVisible();
  await answer(page, { entries: [entry('189-85_s1_p10', 'Day 10', 7080)], groups, group: '189-85_eg1' });
  await expect(rows.locator('.source-copy')).toHaveText(['十二日目8h', '幕内全取組ハイライト 12日目45m', 'Preview40s', 'Day 101h 58m']);
  await expect(page.getByRole('button', { name: /^(More|Retry|Loading.*)$/ })).toHaveCount(0);
  expect((await fake(page, () => (window as any).episodesFake.calls))[1]).toMatchObject({ group: null, cursor: 'next-1' });

  // A for the broadcast, B for an episode of the same collection.
  await page.getByRole('checkbox', { name: 'Assign 十二日目 to feed A', exact: true }).check();
  await expect(page.getByRole('checkbox', { name: 'Assign 十二日目 to feed A', exact: true })).toBeChecked();
  await page.getByRole('checkbox', { name: 'Assign Day 10 to feed B', exact: true }).check();
  await expect(page.getByRole('checkbox', { name: 'Assign Day 10 to feed B', exact: true })).toBeChecked();
  await expect(page.locator('#watch')).toBeEnabled(); await expect(page.locator('#app-selection-status')).toHaveText('');

  await page.getByRole('button', { name: '‹ Back', exact: true }).click();
  await expect(page.locator('.episodes-page')).toHaveCount(0);
  await expect(series.getByRole('button', { name: 'Episodes ›', exact: true })).toBeFocused();
  await expect(series.locator('small')).toHaveText(['A: 十二日目', 'B: Day 10']);
  await expect(series.getByRole('checkbox', { name: 'Assign ABEMA大相撲2026 to feed B', exact: true })).toBeChecked();
  const saved = await setup(page), abema = saved.providers[0].id;
  expect(saved.assignments).toEqual({
    A: { itemId: SERIES, instanceId: abema, episode: { collection: { kind: 'series', identity: '189-85', intent: 'COLLECTION' },
      episode: { kind: 'slot', identity: 'sumo/S12', intent: 'BROADCAST' }, title: '十二日目' } },
    B: { itemId: SERIES, instanceId: abema, episode: { collection: { kind: 'series', identity: '189-85', intent: 'COLLECTION' },
      episode: { kind: 'episode', identity: '189-85_s1_p10', intent: 'VIDEO' }, title: 'Day 10' } } });

  await page.reload();
  await expect(row(page, 'ABEMA大相撲2026').locator('small')).toHaveText(['A: 十二日目', 'B: Day 10']);
  await expect(page.locator('#watch')).toBeEnabled();
  await page.locator('#watch').click();
  await expect.poll(() => fake(page, () => (window as any).episodesFake.watched.length)).toBe(1);
  expect(await fake(page, () => (window as any).episodesFake.watched[0])).toEqual(saved.assignments);

  // Re-checking the collection keeps its episode; unchecking empties the slot,
  // and another item for the slot drops the episode.
  await page.getByRole('checkbox', { name: 'Assign ABEMA大相撲2026 to feed A', exact: true }).uncheck();
  await expect(row(page, 'ABEMA大相撲2026').locator('small')).toHaveText(['B: Day 10']);
  await page.getByRole('checkbox', { name: 'Assign News · Live to feed B', exact: true }).check();
  await expect(row(page, 'ABEMA大相撲2026').locator('small')).toHaveText(['Collection · choose an episode']);
  await page.getByRole('checkbox', { name: 'Assign ABEMA大相撲2026 to feed B', exact: true }).check();
  await expect(page.locator('#app-selection-status')).toHaveText('Choose an episode for the selected collection with Episodes ›.');
  expect((await setup(page)).assignments).toEqual({ A: null, B: { itemId: SERIES, instanceId: abema } });
});

// Episodes is part of Android's picker (the core's watch_navigation, #1249):
// opening it while Watch starts leaves the start running, and the viewer
// closes it when it opens.
test('Episodes opened while Watch starts leaves the start running, and the viewer closes it, as on Android', async ({ page }) => {
  await boot(page, { hold: true });
  const series = row(page, 'ABEMA大相撲2026'), status = page.locator('#app-picker-status');
  await page.getByRole('checkbox', { name: 'Assign News · Live to feed A', exact: true }).check();
  await page.locator('#watch').click();
  await expect(status).toHaveText('Checking provider connections…');
  await series.getByRole('button', { name: 'Episodes ›', exact: true }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'ABEMA大相撲2026', exact: true })).toBeVisible();
  expect(await fake(page, () => (window as any).episodesFake.aborted)).toBeUndefined();
  await page.evaluate(() => (window as any).episodesFake.startup.progress({ status: { kind: 'trying', ordinal: 1, count: 2, route: { kind: 'systemNetwork' } }, final: false }));
  await expect(status).toHaveText('Trying 1 of 2 · System network');
  // Its Back returns to the streams, still starting.
  await page.getByRole('button', { name: '‹ Back', exact: true }).click();
  await expect(page.locator('.episodes-page')).toHaveCount(0);
  await expect(page).toHaveURL(/#sources$/);
  expect(await fake(page, () => (window as any).episodesFake.aborted)).toBeUndefined();
  await expect(status).toHaveText('Trying 1 of 2 · System network');
  // Opened again, the viewer covering the picker closes it.
  await series.getByRole('button', { name: 'Episodes ›', exact: true }).click();
  await expect(page.locator('.episodes-page')).toHaveCount(1);
  await page.evaluate(() => (window as any).episodesFake.startup.entered());
  await expect(page.locator('#picker')).toBeHidden();
  await expect(page).toHaveURL(/#sources$/);
  expect(await fake(page, () => (window as any).episodesFake.watched.length)).toBe(1);
  expect(await fake(page, () => (window as any).episodesFake.aborted)).toBeUndefined();
});

test('Episodes groups, failures, Retry and an empty collection follow Android', async ({ page }) => {
  await boot(page);
  await row(page, 'ABEMA大相撲2026').getByRole('button', { name: 'Episodes ›', exact: true }).click();
  await expect.poll(() => fake(page, () => (window as any).episodesFake.queue.length)).toBe(1);
  await fail(page, 'RATE_LIMITED');
  await expect(page.locator('.episodes-page > p')).toHaveText('The provider is limiting requests. Try again shortly.');
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Loading episodes…', exact: true })).toBeVisible();
  await expect(page.locator('.episodes-page > p')).toHaveCount(0);
  await answer(page, { entries: [entry('189-85_s1_p12', 'Day 12', 2700)], cursor: 'c1', groups, group: '189-85_eg1' });
  // A tab lists its own group from the newest page, replacing the listing.
  await page.getByRole('tab', { name: 'ハイライト', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'ハイライト', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.episodes-page .source-row')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Loading episodes…', exact: true })).toBeVisible();
  await expect.poll(() => fake(page, () => (window as any).episodesFake.calls.at(-1))).toMatchObject({ group: '189-85_eg2', cursor: null });
  await answer(page, { entries: [], groups, group: '189-85_eg2' });
  await expect(page.locator('.episodes-page > p')).toHaveText('This collection has no episodes.');
  await expect(page.getByRole('button', { name: 'Retry', exact: true })).toHaveCount(0);
  // More after a failure restarts from the newest page with Retry.
  await page.getByRole('tab', { name: '生中継・見逃し', exact: true }).click();
  await answer(page, { entries: [entry('189-85_s1_p12', 'Day 12', 2700)], cursor: 'c2', groups, group: '189-85_eg1' });
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await expect.poll(() => fake(page, () => (window as any).episodesFake.queue.length)).toBe(1);
  await fail(page, 'NOT_FOUND');
  await expect(page.locator('.episodes-page > p')).toHaveText('This collection was not found.');
  await expect(page.locator('.episodes-page .source-row')).toHaveCount(1);
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.poll(() => fake(page, () => (window as any).episodesFake.calls.length)).toBe(6);
  expect((await fake(page, () => (window as any).episodesFake.calls)).at(-1)).toMatchObject({ group: '189-85_eg1', cursor: null });
  await fail(page, 'NOT_VERIFIED');
  await expect(page.locator('.episodes-page > p')).toHaveText('Episodes are not available for this collection now. Check its route in Providers.');
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.poll(() => fake(page, () => (window as any).episodesFake.queue.length)).toBe(1);
  await fail(page, 'TEMPORARY');
  await expect(page.locator('.episodes-page > p')).toHaveText('Episodes could not be loaded.');
  // Escape, as system Back, returns to the streams; loaded pages stay for the session.
  await page.keyboard.press('Escape');
  await expect(page.locator('.episodes-page')).toHaveCount(0);
  await row(page, 'ABEMA大相撲2026').getByRole('button', { name: 'Episodes ›', exact: true }).click();
  await expect(page.locator('.episodes-page > p')).toHaveText('Episodes could not be loaded.');
  // Browser Back closes the page too.
  await page.goBack();
  await expect(page.locator('.episodes-page')).toHaveCount(0);
  await expect(page.locator('#app-source-list .provider-source-group')).toHaveCount(2);
});

test('listed broadcasts show their replay lengths, a page of 20 at a time, as Android (#672)', async ({ page }) => {
  await boot(page, { lengths: true });
  await row(page, 'ABEMA大相撲2026').getByRole('button', { name: 'Episodes ›', exact: true }).click();
  const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => 'sumo/S' + (from + index));
  await queued(page);
  await answer(page, { entries: [entry('189-85_s1_p12', 'Highlights', 2700), ...ids(1, 21).map(id => slot(id.slice(5), 'Day ' + id.slice(6), 28800))],
    cursor: 'c1', groups, group: '189-85_eg1' });
  const copy = page.locator('.episodes-page .source-row .source-copy');
  await expect(copy).toHaveCount(22);
  // Only broadcasts are asked for, twenty at a time; episodes keep their duration.
  await expect.poll(() => lengthCalls(page)).toEqual([{ identities: ids(1, 20), aborted: false }]);
  // Only asked lengths of one second to seven days are shown; others keep their span.
  await lengths(page, 0, [['sumo/S1', 5400], ['sumo/S2', 0], ['sumo/S3', 8 * 86400], ['sumo/S4', 1.5], ['sumo/OTHER', 60]]);
  await expect(copy.nth(1)).toHaveText('Day 11h 30m');
  await expect(copy).toHaveText(['Highlights45m', 'Day 11h 30m', ...Array.from({ length: 20 }, (_, index) => 'Day ' + (index + 2) + '8h')]);
  // A read page moves on to the listing's next broadcasts.
  await expect.poll(() => lengthCalls(page)).toEqual([{ identities: ids(1, 20), aborted: false }, { identities: ['sumo/S21'], aborted: false }]);
  // A temporary failure stops there; the page shown again retries it, not the read ones.
  await lengthsFail(page, 1, 'TEMPORARY');
  await page.keyboard.press('Escape');
  await expect(page.locator('.episodes-page')).toHaveCount(0);
  expect(await lengthCalls(page)).toHaveLength(2);
  await row(page, 'ABEMA大相撲2026').getByRole('button', { name: 'Episodes ›', exact: true }).click();
  await expect.poll(async () => (await lengthCalls(page)).slice(2)).toEqual([{ identities: ['sumo/S21'], aborted: false }]);
  await lengths(page, 2, [['sumo/S21', 3600]]);
  await expect(copy.nth(21)).toHaveText('Day 211h');
  // More lists the next page; its broadcasts are asked for in turn.
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await queued(page);
  await answer(page, { entries: [slot('S22', 'Day 22', 28800), entry('189-85_s1_p11', 'Preview', 40)], groups, group: '189-85_eg1' });
  await expect(copy).toHaveCount(24);
  await expect.poll(async () => (await lengthCalls(page)).slice(3)).toEqual([{ identities: ['sumo/S22'], aborted: false }]);
  // Leaving the page cancels the request; shown again, it is asked for again.
  await page.keyboard.press('Escape');
  await expect.poll(async () => (await lengthCalls(page))[3].aborted).toBe(true);
  await row(page, 'ABEMA大相撲2026').getByRole('button', { name: 'Episodes ›', exact: true }).click();
  await expect.poll(async () => (await lengthCalls(page)).slice(4)).toEqual([{ identities: ['sumo/S22'], aborted: false }]);
  await lengths(page, 4, [['sumo/S22', 120]]);
  await expect(copy.nth(22)).toHaveText('Day 222m');
  await expect(copy.nth(23)).toHaveText('Preview40s');
  // A non-temporary failure is not retried until the listing reloads.
  await page.getByRole('tab', { name: 'ハイライト', exact: true }).click();
  await queued(page);
  await answer(page, { entries: [slot('S30', 'Day 30', 28800)], groups, group: '189-85_eg2' });
  await expect.poll(async () => (await lengthCalls(page)).slice(5)).toEqual([{ identities: ['sumo/S30'], aborted: false }]);
  await lengthsFail(page, 5, 'RATE_LIMITED');
  await page.keyboard.press('Escape');
  await row(page, 'ABEMA大相撲2026').getByRole('button', { name: 'Episodes ›', exact: true }).click();
  await expect(copy).toHaveText(['Day 308h']);
  expect(await lengthCalls(page)).toHaveLength(6);
  // Reloading the listing's first page tries its broadcasts again; known lengths stay.
  await page.getByRole('tab', { name: '生中継・見逃し', exact: true }).click();
  await queued(page);
  await answer(page, { entries: [slot('S1', 'Day 1', 28800), slot('S2', 'Day 2', 28800)], groups, group: '189-85_eg1' });
  await expect(copy).toHaveText(['Day 11h 30m', 'Day 28h']);
  await expect.poll(async () => (await lengthCalls(page)).slice(6)).toEqual([{ identities: ['sumo/S2'], aborted: false }]);
  await page.getByRole('tab', { name: 'ハイライト', exact: true }).click();
  await queued(page);
  await answer(page, { entries: [slot('S30', 'Day 30', 28800)], groups, group: '189-85_eg2' });
  // The run for the other listing was stopped by the load, and S30 is asked again.
  await expect.poll(async () => (await lengthCalls(page)).slice(6)).toEqual([{ identities: ['sumo/S2'], aborted: true }, { identities: ['sumo/S30'], aborted: false }]);
});

test('setup saved before episode choice still loads, and invalid episode choices are refused', async ({ page }) => {
  await boot(page, { series: false });
  await expect(page.locator('#app-source-list input')).toHaveCount(12);
  const result = await page.evaluate(async () => {
    const { AppConfigStore } = await import('/harness/src/app-config.ts'), model = await (await import('/harness/src/app-model-loader.ts')).loadAppModel();
    const { loadPickerCore, pickerApply, pickerSetupRead } = await import('/harness/src/app-picker.ts'), core = await loadPickerCore();
    const store = new AppConfigStore(), save = (value: any) => store.changeConfig(() => structuredClone(value));
    const resolved = (value: any) => pickerApply(core, value, pickerSetupRead(value)).config.assignments.A?.episode;
    const old = await store.read(); old.assignments.A = { itemId: '75bd57ba-c5fc-3463-bd77-095104506aa6', instanceId: old.providers[0].id };
    // The former web record's episode checks, in the model's migration.
    const refused = (value: unknown) => { try { model.migrateFromWebAppConfig(JSON.stringify(value), null); return false; } catch { return true; } };
    const collection = { kind: 'series', identity: '189-85', intent: 'COLLECTION' }, episode = { kind: 'episode', identity: '189-85_s1_p1', intent: 'VIDEO' };
    const withEpisode = (value: unknown) => { const next = structuredClone(old) as any; next.assignments.A = { ...next.assignments.A, episode: value }; return next; };
    const series = structuredClone(old) as any;
    series.providers[0].streams.push({ id: '11111111-1111-4111-8111-111111111111', title: 'Series', resource: collection, availability: 'UNKNOWN' });
    series.assignments.A = { itemId: '11111111-1111-4111-8111-111111111111', instanceId: series.providers[0].id, episode: { collection, episode, title: 'Day 1' } };
    // An episode survives only while its item still holds that collection.
    const moved = structuredClone(series); moved.providers[0].streams.at(-1).resource = { ...collection, identity: '189-86' };
    const savedOld = await save(old), savedSeries = await save(series), savedMoved = await save(moved);
    return {
      old: JSON.stringify(savedOld.assignments.A) === JSON.stringify(old.assignments.A),
      valid: JSON.stringify(savedSeries.assignments.A),
      kept: resolved(savedSeries)?.title ?? null,
      dropped: resolved(savedMoved) ?? null,
      refused: [withEpisode(null), withEpisode({ collection, episode }), withEpisode({ collection, episode, title: '' }),
        withEpisode({ collection: episode, episode, title: 'x' }), withEpisode({ collection, episode: collection, title: 'x' }),
        withEpisode({ collection, episode: { ...episode, identity: '../x' }, title: 'x' }), withEpisode({ collection, episode, title: 'x', extra: 1 })].map(refused),
    };
  });
  expect(result).toEqual({ old: true, valid: JSON.stringify({ itemId: '11111111-1111-4111-8111-111111111111', instanceId: '00000000-0000-0000-0000-000000000001',
    episode: { collection: { kind: 'series', identity: '189-85', intent: 'COLLECTION' }, episode: { kind: 'episode', identity: '189-85_s1_p1', intent: 'VIDEO' }, title: 'Day 1' } }),
  kept: 'Day 1', dropped: null, refused: Array(7).fill(true) });
});

test('ABEMA series pages use the exact content-list chain, newest first, with continuations', async ({ page }) => {
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto('app.html');
  const result = await page.evaluate(async () => {
    const { AbemaAppSeriesCatalog, fetchAbemaAppSeriesPage, abemaAppSeriesParent } = await import('/harness/src/abema-app-series.ts');
    const { BrowserAppAccounts } = await import('/harness/src/app-accounts.ts');
    const requested: string[] = [];
    const item = (n: number) => ({ type: 1, id: '189-85_s1_p' + n, episode: { title: 'Day ' + n }, info: { duration: 60 * n } });
    const replies: Record<string, unknown> = {
      'series/189-85?includes=liveEvent%2Cslot': { id: '189-85', seasons: [{ id: '189-85_s0' }, { id: '189-85_s1', name: '2026',
        episodeGroups: [{ id: '189-85_eg1', name: '生中継・見逃し' }, { id: '189-85_eg2', name: 'ハイライト' }] }] },
      'episodeGroups/189-85_eg1/sections?seasonId=189-85_s1&premiumUser=false': { sections: [{ viewingTypes: [1, 3] }, { viewingTypes: [3] }] },
      'episodeGroups/189-85_eg1/contents?seasonId=189-85_s1&orderType=desc&limit=20&offset=0&includes=liveEvent%2Cslot&viewingTypes=1%2C3': { episodeGroupContents: [
        { type: 3, id: 'SLOT12', episode: { title: ' 十二日目 ' }, slot: { channelId: 'sumo', startAt: 1000, endAt: 1000 + 28800 } },
        { type: 2, id: 'live-event', episode: { title: 'Live event' } },
        ...Array.from({ length: 17 }, (_, index) => item(29 - index)), item(12)] },
      'episodeGroups/189-85_eg1/contents?seasonId=189-85_s1&orderType=desc&limit=20&offset=20&includes=liveEvent%2Cslot&viewingTypes=1%2C3': { episodeGroupContents: [
        item(12), item(11)] },
    };
    const get = async (uri: string) => {
      requested.push(uri.replace('https://api.p-c3-e.abema-tv.com/v1/contentlist/', ''));
      const key = requested.at(-1)!;
      if (key.startsWith('series/missing')) return { status: 404 };
      if (key.startsWith('series/limited')) return { status: 429 };
      if (key.startsWith('series/gone')) return { status: 410 };
      if (key.startsWith('series/forbidden')) return { status: 403 };
      if (key.startsWith('series/broken')) return { status: 200, body: JSON.stringify({ id: 'other' }) };
      return key in replies ? { status: 200, body: JSON.stringify(replies[key]) } : { status: 500 };
    };
    const catalog = new AbemaAppSeriesCatalog(request => fetchAbemaAppSeriesPage(request, get));
    const series = { kind: 'series', identity: '189-85', intent: 'COLLECTION' } as const, signal = new AbortController().signal;
    const first = await catalog.browse(series, undefined, undefined, signal);
    const second = await catalog.browse(series, undefined, first.cursor, signal);
    const reused = await catalog.browse(series, undefined, first.cursor, signal).then(() => 'ok', error => error.failure);
    const failure = (identity: string) => catalog.browse({ ...series, identity }, undefined, undefined, signal).then(() => 'ok', error => error.failure);
    const accounts = new BrowserAppAccounts(), abema = { id: '00000000-0000-0000-0000-000000000001', service: 'abema', defaultName: 'ABEMA', customName: null,
      routes: ['system'], streams: [] } as any;
    return { requested, first: { ...first, cursor: typeof first.cursor }, second,
      reused, missing: await failure('missing'), limited: await failure('limited'), broken: await failure('broken'),
      gone: await failure('gone'), forbidden: await failure('forbidden'),
      parents: [await abemaAppSeriesParent(series), await abemaAppSeriesParent({ kind: 'season', identity: '189-85/189-85_s1', intent: 'COLLECTION' }),
        await abemaAppSeriesParent({ kind: 'slot_group', identity: 'x', intent: 'COLLECTION' }) ?? null,
        await abemaAppSeriesParent({ kind: 'series', identity: '../x', intent: 'COLLECTION' }) ?? null],
      offered: [await accounts.collectionEpisodes(abema, series), await accounts.collectionEpisodes(abema, { kind: 'slot_group', identity: 'x', intent: 'COLLECTION' }),
        await accounts.collectionEpisodes({ ...abema, service: 'twitch' }, series)] };
  });
  const episode = (n: number) => ({ resource: { kind: 'episode', identity: '189-85_s1_p' + n, intent: 'VIDEO' }, title: 'Day ' + n, durationSeconds: 60 * n });
  expect(result.requested.slice(0, 5)).toEqual([
    'series/189-85?includes=liveEvent%2Cslot',
    'episodeGroups/189-85_eg1/sections?seasonId=189-85_s1&premiumUser=false',
    'episodeGroups/189-85_eg1/contents?seasonId=189-85_s1&orderType=desc&limit=20&offset=0&includes=liveEvent%2Cslot&viewingTypes=1%2C3',
    'episodeGroups/189-85_eg1/contents?seasonId=189-85_s1&orderType=desc&limit=20&offset=20&includes=liveEvent%2Cslot&viewingTypes=1%2C3',
    'series/missing?includes=liveEvent%2Cslot',
  ]);
  expect(result.first).toEqual({ entries: [{ resource: { kind: 'slot', identity: 'sumo/SLOT12', intent: 'BROADCAST' }, title: '十二日目', durationSeconds: 28800 },
    ...Array.from({ length: 17 }, (_, index) => episode(29 - index)), episode(12)], cursor: 'string',
  groups: [{ id: '189-85_eg1', title: '生中継・見逃し' }, { id: '189-85_eg2', title: 'ハイライト' }], group: '189-85_eg1' });
  // A row already shown is not repeated when a newer item shifts the page.
  expect(result.second).toEqual({ entries: [episode(11)], groups: [{ id: '189-85_eg1', title: '生中継・見逃し' }, { id: '189-85_eg2', title: 'ハイライト' }], group: '189-85_eg1' });
  expect([result.reused, result.missing, result.limited, result.broken, result.gone, result.forbidden])
    .toEqual(['INVALID_INPUT', 'NOT_FOUND', 'RATE_LIMITED', 'TEMPORARY', 'NOT_FOUND', 'TEMPORARY']);
  expect(result.parents).toEqual([{ seriesId: '189-85' }, { seriesId: '189-85', seasonId: '189-85_s1' }, null, null]);
  expect(result.offered).toEqual([true, false, false]);
});

test('ABEMA series replay lengths take up to three runs, keep what was read and refuse bad requests, as Android (#672)', async ({ page }) => {
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto('app.html');
  const result = await page.evaluate(async () => {
    const { AbemaAppSeriesCatalog } = await import('/harness/src/abema-app-series.ts');
    const { AppEpisodesError } = await import('/harness/src/app-services.ts');
    const slot = (id: string) => ({ kind: 'slot', identity: 'sumo/' + id, intent: 'BROADCAST' }) as const;
    const runs: string[][] = [];
    // Each run's reply, in order; a string fails the run.
    const lengths = (replies: ({ seconds: (number | undefined)[]; unread: number } | string)[]) => new AbemaAppSeriesCatalog(undefined, async slots => {
      runs.push(slots.map(slot => slot.channelId + '/' + slot.slotId));
      const reply = replies.shift()!;
      if (typeof reply === 'string') throw new AppEpisodesError(reply as never);
      return reply;
    });
    const signal = new AbortController().signal;
    const read = (catalog: InstanceType<typeof AbemaAppSeriesCatalog>, resources: unknown[], using = signal) => catalog.replayLengths(resources as never, using)
      .then(found => found.map(length => [length.resource.identity, length.seconds]), error => error.failure);
    const outcomes: Record<string, unknown> = {};
    // The unread suffix continues in the next run; an unread slot's answer is ignored.
    outcomes.continued = await read(lengths([{ seconds: [100, undefined, undefined], unread: 1 }, { seconds: [300], unread: 0 }]), ['S1', 'S2', 'S3'].map(slot));
    outcomes.continuedRuns = runs.splice(0);
    // As Android, a length for a broadcast the run left unread is malformed.
    outcomes.unreadAnswered = await read(lengths([{ seconds: [100, undefined, 999], unread: 1 }]), ['S1', 'S2', 'S3'].map(slot));
    runs.splice(0);
    outcomes.capped = await read(lengths([{ seconds: [undefined], unread: 1 }, { seconds: [undefined], unread: 1 }, { seconds: [undefined], unread: 1 },
      { seconds: [1], unread: 0 }]), [slot('S1')]);
    outcomes.cappedRuns = runs.splice(0).length;
    outcomes.kept = await read(lengths([{ seconds: [60, undefined], unread: 1 }, 'RATE_LIMITED']), [slot('S1'), slot('S2')]);
    outcomes.failed = await read(lengths(['RATE_LIMITED']), [slot('S1')]);
    outcomes.malformed = await read(lengths([{ seconds: [60, 60], unread: 0 }]), [slot('S1')]);
    runs.splice(0);
    const unused = lengths([]);
    outcomes.refused = [
      await read(unused, []), await read(unused, Array.from({ length: 21 }, (_, index) => slot('S' + index))),
      await read(unused, [slot('S1'), slot('S1')]), await read(unused, [{ kind: 'episode', identity: '189-85_s1_p1', intent: 'VIDEO' }]),
      await read(unused, [{ kind: 'slot', identity: 'S1', intent: 'BROADCAST' }]), await read(unused, [{ kind: 'slot', identity: 'sumo/S1', intent: 'VIDEO' }])];
    outcomes.refusedRuns = runs.length;
    const aborted = new AbortController(); aborted.abort();
    outcomes.aborted = await read(lengths([]), [slot('S1')], aborted.signal);
    const closed = lengths([]); closed.close();
    outcomes.closed = await read(closed, [slot('S1')]);
    return outcomes;
  });
  expect(result).toEqual({
    continued: [['sumo/S1', 100], ['sumo/S3', 300]], unreadAnswered: 'TEMPORARY', continuedRuns: [['sumo/S1', 'sumo/S2', 'sumo/S3'], ['sumo/S3']],
    capped: [], cappedRuns: 3, kept: [['sumo/S1', 60]], failed: 'RATE_LIMITED', malformed: 'TEMPORARY',
    refused: Array(6).fill('INVALID_INPUT'), refusedRuns: 0, aborted: 'TEMPORARY', closed: 'ACCESS_REQUIRED',
  });
});

test('an ABEMA replay-length run reads finished catch-up broadcasts five at a time within its window, as Android (#672)', async ({ page }) => {
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto('app.html');
  const result = await page.evaluate(async () => {
    const { abemaAppReplayLengthRun } = await import('/harness/src/abema-app-guest.ts');
    const { loadAbemaProviderCore } = await import('/harness/src/abema-media-core.ts');
    const core = await loadAbemaProviderCore(), now = Date.now() / 1000 | 0;
    // Synthetic slot answers: finished with catch-up unless named otherwise.
    const answer = (id: string, options: { end?: number; timeshift?: boolean; drm?: boolean; playback?: unknown } = {}) => JSON.stringify({ slot: { id,
      channelId: 'sumo', startAt: now - 7200, endAt: options.end ?? now - 60, flags: { timeshift: options.timeshift ?? true },
      ...(options.drm ? { mark: { drm: true } } : {}), playback: options.playback ?? { dash: `https://vod-abematv.akamaized.net/slot/${id}/playlist.mpd` } } });
    const manifest = (duration: string) => `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="${duration}"><Period/></MPD>`;
    const slots: Record<string, string | undefined> = { S1: answer('S1'), S2: answer('S2', { end: now + 600 }), S3: undefined, S4: answer('S4', { timeshift: false }),
      // Any playback object goes to the selector unchanged, as Android's.
      S5: answer('S5', { drm: true }), S6: answer('S6', { playback: { hls: 'x', dash: 1, yospace: [null] } }), S7: answer('S7'), S8: answer('S8') };
    const manifests: Record<string, string | undefined> = { S1: manifest('PT1H58M3S'), S5: manifest('PT45M'), S6: undefined, S7: '<MPD/>', S8: manifest('PT8M') };
    let active = 0, most = 0;
    const selected: unknown[] = [];
    const reads = (alive = () => {}) => ({
      slot: async (slot: { slotId: string }) => {
        active++; most = Math.max(most, active);
        await new Promise(resolve => setTimeout(resolve, 20)); active--;
        return slots[slot.slotId];
      },
      select: async (slot: { slotId: string }, playlists: unknown, isDrm: boolean) => {
        selected.push([slot.slotId, playlists, isDrm]);
        return slot.slotId === 'S8' ? undefined : 'manifest:' + slot.slotId;
      },
      manifest: async (uri: string) => manifests[uri.slice(9)],
      alive,
    });
    const all = Object.keys(slots).map(slotId => ({ channelId: 'sumo', slotId }));
    const run = await abemaAppReplayLengthRun(core, all, performance.now(), reads());
    const chosen = selected.splice(0);
    // Nothing starts after the run's window.
    const late = await abemaAppReplayLengthRun(core, all.slice(0, 2), performance.now() - 16_001, reads());
    const ended = await abemaAppReplayLengthRun(core, all.slice(0, 1), performance.now(), reads(() => { throw new Error('closed'); }))
      .then(() => 'read', () => 'ended');
    // undefined: the slot keeps its listed span.
    const shown = (value: typeof run) => ({ seconds: value.seconds.map(seconds => seconds ?? 'span'), unread: value.unread });
    return { run: shown(run), most, selected: chosen, late: shown(late), ended };
  });
  expect(result.run).toEqual({ seconds: [7083, 'span', 'span', 'span', 2700, 'span', 'span', 'span'], unread: 0 });
  expect(result.most).toBe(5);
  expect(result.selected).toEqual(['S1', 'S5', 'S6', 'S7', 'S8'].map(id => [id,
    id === 'S6' ? { hls: 'x', dash: 1, yospace: [null] } : { dash: `https://vod-abematv.akamaized.net/slot/${id}/playlist.mpd` }, id === 'S5']));
  expect(result.late).toEqual({ seconds: ['span', 'span'], unread: 2 });
  expect(result.ended).toBe('ended');
});

test('Watch plays each chosen episode as its own feed, labeled with the episode title', async ({ page }) => {
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.route(url => url.origin === origin && url.pathname === '/harness/src/app-entry.ts', route => route.fulfill({ contentType: 'application/javascript', body: `
    import { BrowserAppPlayback } from '/harness/src/app-playback.ts';
    import { PairOffsetIdentity } from '/harness/src/pair-offset.ts';
    const reads = window.episodeOffsetReads = [];
    const playback = window.episodePlayback = new BrowserAppPlayback({ get: () => undefined, subscribe: () => () => {} }, undefined,
      { read: async (...args) => { reads.push(args); return null; }, save: async () => {} });
    playback.abemaReady = true;
    const instanceId = '00000000-0000-0000-0000-000000000001', id = '11111111-1111-4111-8111-111111111111';
    const collection = { kind: 'series', identity: '189-85', intent: 'COLLECTION' };
    const series = { id, instanceId, service: 'abema', providerName: 'ABEMA', title: 'ABEMA大相撲2026', routes: ['system'], resource: collection, availability: 'UNKNOWN' };
    const a = { kind: 'slot', identity: 'sumo/SLOT12', intent: 'BROADCAST' }, b = { kind: 'episode', identity: '189-85_s1_p10', intent: 'VIDEO' };
    // The shared key (#991) plays the broadcast slot as a replay; the web's
    // former key, which played it as live, goes with the read (drift 18).
    const expected = await PairOffsetIdentity.forPair(
      { instanceId, providerId: 'abema', resourceKind: 'slot', identity: 'sumo/SLOT12', intent: 'BROADCAST' },
      { instanceId, providerId: 'abema', resourceKind: 'episode', identity: '189-85_s1_p10', intent: 'VIDEO' });
    window.expectedOffsetRead = [expected.key, expected.legacy];
    window.episodeWatch = playback.watch({ A: { itemId: id, instanceId, episode: { collection, episode: a, title: '十二日目' } },
      B: { itemId: id, instanceId, episode: { collection, episode: b, title: 'Day 10' } } }, [series]).then(() => 'done', error => error.message);
    // A collection without its episode never plays.
    window.episodeRefusal = await new BrowserAppPlayback({ get: () => undefined, subscribe: () => () => {} })
      .watch({ A: { itemId: id, instanceId }, B: null }, [series]).then(() => 'played', error => error.message);
  ` }));
  await page.goto('app.html');
  await expect(page.locator('#mute-A')).toHaveAttribute('aria-label', 'Mute A · ABEMA · 十二日目');
  await expect(page.locator('#mute-B')).toHaveAttribute('aria-label', 'Mute B · ABEMA · Day 10');
  const expectedRead = await page.evaluate(() => (window as any).expectedOffsetRead);
  expect(expectedRead[1]).toMatchObject({ key: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(expectedRead[1].key).not.toBe(expectedRead[0]);
  await expect.poll(() => page.evaluate(() => (window as any).episodeOffsetReads)).toEqual([expectedRead]);
  expect(await page.evaluate(() => (window as any).episodeRefusal)).toBe('Selected stream unavailable.');
  if (!await page.locator('#stop').isVisible()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
  await page.locator('#stop').click(); await page.locator('#confirm-stop').click();
  expect(await page.evaluate(() => (window as any).episodeWatch)).toBe('done');
});

test('an Episodes page\'s listing and replay lengths go through the provider-data store into saved streams, shown from the next setup read (#1995)', async ({ page }) => {
  await boot(page, { lengths: true });
  // Once the fixture has saved its streams, a saved broadcast that the series lists.
  await expect(row(page, 'ABEMA大相撲2026')).toHaveCount(1);
  const saved = '22222222-2222-4222-8222-222222222222';
  await page.evaluate(async saved => {
    const { AppConfigStore } = await import('/harness/src/app-config.ts');
    await new AppConfigStore().changeConfig(config => { config.providers[0].streams.push({ id: saved, title: 'Saved day 1',
      resource: { kind: 'slot', identity: 'sumo/s1', intent: 'BROADCAST' }, availability: 'UNKNOWN' }); return config; });
  }, saved);
  await page.reload();
  await expect(row(page, 'Saved day 1')).toHaveCount(1);
  await row(page, 'ABEMA大相撲2026').getByRole('button', { name: 'Episodes ›', exact: true }).click();
  await queued(page);
  await answer(page, { entries: [slot('s1', 'Day 1', 28800), slot('s2', 'Day 2', 28800)], groups, group: '189-85_eg1' });
  await expect(page.locator('.episodes-page .source-row .source-copy')).toHaveCount(2);
  await expect.poll(() => lengthCalls(page)).toEqual([{ identities: ['sumo/s1', 'sumo/s2'], aborted: false }]);
  await lengths(page, 0, [['sumo/s1', 5400]]);
  // The listing read the title and length, not the availability it does not state; the replay length is the length read's.
  const stream = async () => (await setup(page)).providers[0].streams.find(item => item.id === saved);
  await expect.poll(stream).toEqual({ id: saved, title: 'Day 1', resource: { kind: 'slot', identity: 'sumo/s1', intent: 'BROADCAST' }, availability: 'UNKNOWN',
    durationSeconds: 28800, replayLengthSeconds: 5400 });
  await page.keyboard.press('Escape');
  await expect(page.locator('.episodes-page')).toHaveCount(0);
  await expect(row(page, 'Saved day 1')).toHaveCount(0);
  await expect(row(page, 'Day 1')).toHaveCount(1);
});
