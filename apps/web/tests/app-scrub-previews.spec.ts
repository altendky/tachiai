import { expect, test } from '@playwright/test';
import { APP_ORIGIN } from './app-origin';
import { scrubSheet, sheetColour } from './scrub-sheet';

// Scrub previews (#673, #956): the web's loader and the providers' sources,
// as Android's ScrubPreviewLoader, AbemaTimelineThumbnails and
// TwitchSeekPreviews, over owned sheets served at the providers' hosts. The
// image hosts grant no CORS; the desktop app's main process relieves them,
// which these routes stand in for.

const PREFIX = 'https://image.p-c2-x.abema-tv.com/media/programs/000-00_s10_p0001/1/timeline';
const RESIZE = '?width=1280&quality=50';
const VIDEO = '2080217716';
const STORYBOARD = `https://d1m7jfoe9zdc1j.cloudfront.net/owned_dir_1/storyboards/${VIDEO}-info.json`;

test.beforeEach(async ({ page }) => {
  await page.route('**/*', route => new URL(route.request().url()).origin === APP_ORIGIN ? route.continue() : route.abort());
  await page.goto('app.html');
});

test('ABEMA sheets load nearest first and give the target tile\'s pixels; a failed sheet shows none until a new scrub', async ({ page }) => {
  // The host's resizer answers 1280 wide: tiles of 128 × 72.
  const body = await scrubSheet(page, 10, 6, 128, 72);
  const asked: string[] = [], cookies: (string | undefined)[] = [];
  let failing = true;
  await page.route('https://image.p-c2-x.abema-tv.com/**', async route => {
    const url = route.request().url(); asked.push(url.slice(PREFIX.length)); cookies.push(await route.request().headerValue('cookie') ?? undefined);
    if (url === `${PREFIX}/1200.png${RESIZE}` && failing) return route.fulfill({ status: 404, headers: { 'access-control-allow-origin': APP_ORIGIN } });
    return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': APP_ORIGIN }, contentType: 'image/jpeg', body });
  });
  // One scrub over `positions`, then a feed without previews.
  const run = (positions: number[]) => page.evaluate(async ({ PREFIX, positions }) => {
    const { ScrubPreviewLoader } = await import('/harness/src/scrub-previews.ts');
    const { abemaScrubPreviewSource, loadScrubPreviewCore } = await import('/harness/src/scrub-preview-sources.ts');
    const core = await loadScrubPreviewCore();
    const w = window as unknown as { loader?: InstanceType<typeof ScrubPreviewLoader> };
    const loader = w.loader ??= new ScrubPreviewLoader(core, side => side === 'A' ? abemaScrubPreviewSource(core, PREFIX) : undefined);
    const results: unknown[] = [];
    for (const positionMs of positions) {
      // The last delivery for this target, once its sheets have had time to arrive.
      let last: { bounds: unknown; colour: number[] } | null = null;
      loader.request('A', positionMs, 3_600_000, image => {
        if (!image) { last = null; return; }
        const canvas = new OffscreenCanvas(1, 1), context = canvas.getContext('2d')!;
        const { left, top, width, height } = image.bounds;
        context.drawImage(image.sheet, left + width / 2, top + height / 2, 1, 1, 0, 0, 1, 1);
        last = { bounds: image.bounds, colour: [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)] };
      });
      await new Promise(resolve => setTimeout(resolve, 300));
      results.push(last);
    }
    loader.stop();
    let none: unknown = 'pending';
    loader.request('B', 0, 3_600_000, image => { none = image ?? null; });
    results.push(none);
    return results;
  }, { PREFIX, positions });

  // 25 s is tile 2 of the first sheet; 21:00 is tile 6 of the third, whose
  // sheet fails here; 1:00:00 clamps to the last tile of the sixth.
  const first = await run([25_000, 1_260_000, 3_600_000]);
  expect(first[0]).toEqual({ bounds: { left: 256, top: 0, width: 128, height: 72 }, colour: sheetColour(2) });
  expect(first[1]).toBeNull();
  expect(first[2]).toEqual({ bounds: { left: 1152, top: 360, width: 128, height: 72 }, colour: sheetColour(59) });
  expect(first[3]).toBeNull();
  // The target's sheet first, then the next and the previous; a failed
  // sheet is not asked again in the same scrub, nor a loaded one at all.
  expect(asked).toEqual(['/0.png', '/600.png', '/1200.png', '/1800.png', '/3000.png', '/2400.png'].map(name => name + RESIZE));
  expect(cookies.every(value => value === undefined)).toBe(true);
  failing = false;
  // The scrub ended, so a new one tries the failed sheet again.
  const second = await run([1_260_000]);
  expect(second[0]).toEqual({ bounds: { left: 768, top: 0, width: 128, height: 72 }, colour: sheetColour(6) });
  expect(asked.slice(6)).toEqual([`/1200.png${RESIZE}`]);
});

test('a Twitch storyboard is found anonymously and only its own sheets are read; one that is missing shows none', async ({ page }) => {
  const body = await scrubSheet(page, 5, 6, 220, 124);
  const calls: string[] = [];
  let answer: unknown = { data: { video: { seekPreviewsURL: STORYBOARD } } };
  const grant = { 'access-control-allow-origin': APP_ORIGIN, 'access-control-allow-headers': 'accept, content-type, client-id',
    'access-control-allow-methods': 'POST' };
  await page.route('https://gql.twitch.tv/**', async route => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: grant });
    const headers = await request.allHeaders();
    calls.push(`gql ${headers['client-id']} ${headers.authorization ?? 'anonymous'} ${JSON.parse(request.postData()!).variables.id}`);
    return route.fulfill({ status: 200, headers: grant, contentType: 'application/json', body: JSON.stringify(answer) });
  });
  await page.route('https://*.cloudfront.net/**', async route => {
    const name = new URL(route.request().url()).pathname.split('/').at(-1)!; calls.push(name);
    const headers = { 'access-control-allow-origin': APP_ORIGIN };
    if (name.endsWith('-info.json')) return route.fulfill({ status: 200, headers, contentType: 'application/json', body: JSON.stringify([
      { quality: 'low', count: 30, interval: 2, cols: 5, rows: 6, width: 160, height: 90, images: [`${VIDEO}-low-0.jpg`] },
      { quality: 'high', count: 30, interval: 2, cols: 5, rows: 6, width: 220, height: 124, images: [`${VIDEO}-high-0.jpg`] }]) });
    return route.fulfill({ status: 200, headers, contentType: 'image/jpeg', body });
  });
  const run = () => page.evaluate(async VIDEO => {
    const { ScrubPreviewLoader } = await import('/harness/src/scrub-previews.ts');
    const { twitchScrubPreviewSource, loadScrubPreviewCore } = await import('/harness/src/scrub-preview-sources.ts');
    const core = await loadScrubPreviewCore();
    const loader = new ScrubPreviewLoader(core, () => twitchScrubPreviewSource(core, VIDEO));
    let last: unknown = 'pending';
    // 33 s of a 60 s video is tile 16; tiles past the count clamp to the last.
    loader.request('A', 33_000, 60_000, image => { last = image ? image.bounds : null; });
    await new Promise(resolve => setTimeout(resolve, 500));
    const shown = last;
    loader.request('A', 59_999, 60_000, image => { last = image ? image.bounds : null; });
    return [shown, last, twitchScrubPreviewSource(core, 'not-a-video') === undefined];
  }, VIDEO);
  expect(await run()).toEqual([{ left: 220, top: 372, width: 220, height: 124 }, { left: 880, top: 620, width: 220, height: 124 }, true]);
  expect(calls).toEqual([`gql ue6666qo983tsx6so1t0vnawi233wa anonymous ${VIDEO}`, `${VIDEO}-info.json`, `${VIDEO}-high-0.jpg`]);
  // Another video's storyboard is none: the feed scrubs without previews.
  answer = { data: { video: { seekPreviewsURL: STORYBOARD.replace(VIDEO, '1') } } };
  expect(await run()).toEqual([null, null, true]);
  expect(calls.slice(3)).toEqual([`gql ue6666qo983tsx6so1t0vnawi233wa anonymous ${VIDEO}`]);
});
