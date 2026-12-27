import { expect, test, type Page } from '@playwright/test';

async function watch(page: Page, a = 'a-dash', b = 'b-hls') {
  await page.locator(`#source-A-${a}`).check();
  await page.locator(`#source-B-${b}`).check();
  await page.getByRole('button', { name: 'Watch', exact: true }).click();
}

async function playing(page: Page) {
  let last: unknown;
  try {
    await expect.poll(async () => {
      const feeds = await page.evaluate(() => {
        const state = window.pair.observe();
        return (['A', 'B'] as const).map(side => {
          const feed = state.feeds[side];
          return { state: feed?.state, paused: feed?.paused, positionMs: feed?.positionMs };
        });
      });
      last = feeds;
      return feeds.every(feed => feed.state === 'ready' && feed.paused === false && (feed.positionMs ?? 0) > 200);
    }).toBe(true);
  } catch (error) {
    // Only closed state/numeric fixture observations, never SDK errors or URLs.
    throw new Error(`Controlled fixture did not advance both feeds: ${JSON.stringify(last)}`, { cause: error });
  }
}

async function pause(page: Page) {
  await page.evaluate(() => window.pair.pause());
  await expect.poll(() => page.evaluate(() => {
    const feeds = window.pair.observe().feeds;
    return feeds.A?.paused && feeds.B?.paused;
  })).toBe(true);
}

test.beforeEach(async ({ page }) => {
  await page.goto('pair.html');
  await expect(page.getByRole('status')).toHaveText('Timing core ready');
});

test('explicit Watch starts duplicate independent real players with common audio defaults', async ({ page }) => {
  await expect(page.locator('video')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Watch', exact: true })).toBeDisabled();
  await page.locator('#source-A-a-dash').check();
  // One feed may be watched alone, as on Android (#888).
  await expect(page.getByRole('button', { name: 'Watch', exact: true })).toBeEnabled();
  await watch(page, 'a-dash', 'a-dash');
  await playing(page); // No extra Play click or autoplay-policy override.
  const result = await page.evaluate(async () => {
    const a = window.pair.slots.A.current!, b = window.pair.slots.B.current!;
    const frames = await Promise.all([a, b].map((player) => new Promise<number>((resolve) => {
      player.video.requestVideoFrameCallback((_now, metadata) => resolve(metadata.width));
    })));
    return { independent: a !== b && a.video !== b.video, frames, state: window.pair.observe() };
  });
  expect(result.independent).toBe(true);
  expect(result.frames).toEqual([640, 640]);
  expect(result.state.mix).toEqual({ overall: 50, balance: 50, muteA: false, muteB: false });
  expect(result.state.feeds.A?.volume).toBe(0.5);
  expect(result.state.feeds.B?.volume).toBe(0.5);
  expect(result.state.feeds.A?.muted).toBe(false);
  expect(result.state.feeds.B?.muted).toBe(false);
  expect(result.state.primary).toBe('A');
  expect(result.state.floating).toEqual({ x: 1, y: 0 });
});

test('blocked Watch keeps Play visible and one click starts both retained feeds', async ({ page }) => {
  await page.evaluate(() => {
    (window as any).ordinaryPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = () => Promise.reject(new DOMException('Blocked test start', 'NotAllowedError'));
  });
  await watch(page);
  await expect.poll(() => page.evaluate(() => window.pair.observe().results)).toEqual({ A: 'blocked', B: 'blocked' });
  const play = page.getByRole('button', { name: 'Play', exact: true });
  await expect(play).toBeVisible();
  await page.waitForTimeout(4300);
  await expect(play).toBeVisible();
  await page.evaluate(() => { HTMLMediaElement.prototype.play = (window as any).ordinaryPlay; });
  await play.click();
  await playing(page);
});

test('blocked joint Play returns to Play without replacing either ready player', async ({ page }) => {
  await watch(page); await playing(page); await pause(page);
  const result = await page.evaluate(async () => {
    const a = window.pair.slots.A.current, b = window.pair.slots.B.current;
    const ordinary = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = () => Promise.reject(new DOMException('Blocked test start', 'NotAllowedError'));
    try {
      const outcome = await window.pair.play();
      return { outcome, desiredPlaying: window.pair.observe().desiredPlaying,
        retained: a === window.pair.slots.A.current && b === window.pair.slots.B.current };
    } finally { HTMLMediaElement.prototype.play = ordinary; }
  });
  expect(result).toEqual({ outcome: 'blocked', desiredPlaying: false, retained: true });
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await playing(page);
});

test('late blocked startup reveals Play after the pending-start controls have hidden', async ({ page }) => {
  await page.evaluate(() => {
    const rejects: Array<(reason: DOMException) => void> = [];
    HTMLMediaElement.prototype.play = () => new Promise<void>((_resolve, reject) => { rejects.push(reject); });
    (window as any).blockedStarts = rejects;
  });
  await watch(page);
  await expect.poll(() => page.evaluate(() => (window as any).blockedStarts.length)).toBe(2);
  await expect(page.locator('#dock')).toBeHidden({ timeout: 6000 });
  await page.evaluate(() => {
    for (const reject of (window as any).blockedStarts) reject(new DOMException('Blocked test start', 'NotAllowedError'));
  });
  await expect.poll(() => page.evaluate(() => window.pair.observe().desiredPlaying)).toBe(false);
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible();
});

test('a blocked feed does not cancel its playing partner', async ({ page }) => {
  await page.evaluate(() => {
    const ordinary = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      return this.closest('#pane-A') ? Promise.reject(new DOMException('Blocked test start', 'NotAllowedError')) : ordinary.call(this);
    };
  });
  await watch(page);
  await expect.poll(() => page.evaluate(() => {
    const state = window.pair.observe();
    return { a: state.results.A, b: state.results.B, desired: state.desiredPlaying,
      bAdvancing: !state.feeds.B?.paused && (state.feeds.B?.positionMs ?? 0) > 200 };
  })).toEqual({ a: 'blocked', b: 'completed', desired: true, bAdvancing: true });
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible();
});

test('a blocked early feed preserves Watch intent until its delayed partner starts', async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/media/b/master.m3u8', async (route) => { await gate; await route.continue(); });
  await page.evaluate(() => {
    const ordinary = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      return this.closest('#pane-A') ? Promise.reject(new DOMException('Blocked test start', 'NotAllowedError')) : ordinary.call(this);
    };
  });
  await watch(page);
  try {
    await expect.poll(() => page.evaluate(() => window.pair.observe().results.A)).toBe('blocked');
    expect((await page.evaluate(() => window.pair.observe())).desiredPlaying).toBe(true);
  } finally { release(); }
  await expect.poll(() => page.evaluate(() => {
    const state = window.pair.observe();
    return state.desiredPlaying && state.results.B === 'completed' && !state.feeds.B?.paused &&
      (state.feeds.B?.positionMs ?? 0) > 200;
  })).toBe(true);
});

test('late blocked Play cannot clear a newer successful Play intent', async ({ page }) => {
  await watch(page); await playing(page); await pause(page);
  const result = await page.evaluate(async () => {
    const pair = window.pair;
    const players = [pair.slots.A.current!, pair.slots.B.current!];
    const ordinary = players.map((player) => player.play.bind(player));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    players.forEach((player) => { player.play = async () => { await gate; return 'blocked'; }; });
    const old = pair.play();
    players.forEach((player, index) => { player.play = ordinary[index]; });
    const latest = await pair.play();
    release();
    return { latest, old: await old, desiredPlaying: pair.observe().desiredPlaying };
  });
  expect(result).toEqual({ latest: 'completed', old: 'cancelled', desiredPlaying: true });
  await playing(page);
});

test('blocked preparation cannot clear a current manual Play that is still pending', async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/media/b/master.m3u8', async (route) => { await gate; await route.continue(); });
  await page.evaluate(() => {
    const ordinary = HTMLMediaElement.prototype.play;
    (window as any).ordinaryPlay = ordinary;
    HTMLMediaElement.prototype.play = () => Promise.reject(new DOMException('Blocked test start', 'NotAllowedError'));
  });
  await watch(page);
  await expect.poll(() => page.evaluate(() => window.pair.observe().results.A)).toBe('blocked');
  await page.evaluate(() => {
    const a = window.pair.slots.A.current!, ordinary = a.play.bind(a);
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    HTMLMediaElement.prototype.play = function () {
      return this.closest('#pane-B') ? Promise.reject(new DOMException('Blocked test start', 'NotAllowedError')) :
        (window as any).ordinaryPlay.call(this);
    };
    a.play = async () => { await pending; return ordinary(); };
    (window as any).finishManualPlay = finish;
    (window as any).manualPlay = window.pair.play();
  });
  release();
  await expect.poll(() => page.evaluate(() => window.pair.observe().results.B)).toBe('blocked');
  expect((await page.evaluate(() => window.pair.observe())).desiredPlaying).toBe(true);
  expect(await page.evaluate(async () => {
    (window as any).finishManualPlay();
    return await (window as any).manualPlay;
  })).toBe('completed');
  await expect.poll(() => page.evaluate(() => {
    const state = window.pair.observe();
    return state.desiredPlaying && !state.feeds.A?.paused && (state.feeds.A?.positionMs ?? 0) > 200;
  })).toBe(true);
});

test('blocked retry leaves the healthy partner advancing with its Play intent', async ({ page }) => {
  let requests = 0;
  await page.route('**/media/a/manifest.mpd', (route) => ++requests === 1 ? route.abort() : route.continue());
  await watch(page);
  await expect.poll(() => page.evaluate(() => window.pair.observe().feeds.A?.state)).toBe('failed');
  await expect.poll(() => page.evaluate(() => (window.pair.observe().feeds.B?.positionMs ?? 0) > 200)).toBe(true);
  const result = await page.evaluate(async () => {
    const pair = window.pair, partner = pair.slots.B.current!;
    const before = partner.observe().positionMs!;
    const ordinary = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      return this.closest('#pane-A') ? Promise.reject(new DOMException('Blocked test start', 'NotAllowedError')) : ordinary.call(this);
    };
    try {
      const outcome = await pair.retry('A');
      return { outcome, before, retained: pair.slots.B.current === partner, desiredPlaying: pair.observe().desiredPlaying };
    } finally { HTMLMediaElement.prototype.play = ordinary; }
  });
  expect(result.outcome).toBe('blocked');
  expect(result.retained).toBe(true);
  expect(result.desiredPlaying).toBe(true);
  await expect.poll(() => page.evaluate(() => window.pair.observe().feeds.B?.positionMs ?? 0)).toBeGreaterThan(result.before);
});

test('centre-unity mixing, mute restoration and fine arrows preserve the other controls', async ({ page }) => {
  await watch(page);
  await playing(page);
  await page.getByRole('button', { name: 'Audio', exact: true }).click();
  await page.locator('#overall').fill('80');
  await page.locator('#balance').fill('25');
  let state = await page.evaluate(() => window.pair.observe());
  expect(state.feeds.A?.volume).toBeCloseTo(0.8);
  expect(state.feeds.B?.volume).toBeCloseTo(0.4);
  await page.getByRole('button', { name: 'Mute A · Fixture A · DASH', exact: true }).click();
  state = await page.evaluate(() => window.pair.observe());
  expect(state.feeds.A?.volume).toBe(0);
  expect(state.feeds.A?.muted).toBe(true);
  expect(state.feeds.B?.volume).toBeCloseTo(0.4);
  expect(state.mix.balance).toBe(25);
  await page.getByRole('button', { name: 'Unmute A · Fixture A · DASH', exact: true }).click();
  await page.getByRole('button', { name: 'Mix one percent toward B · Fixture B · HLS; hold to repeat', exact: true }).click();
  expect((await page.evaluate(() => window.pair.observe())).mix.balance).toBe(26);
  await page.getByRole('button', { name: 'Centre mix', exact: true }).click();
  state = await page.evaluate(() => window.pair.observe());
  expect(state.mix.overall).toBe(80);
  expect(state.feeds.A?.volume).toBeCloseTo(0.8);
  expect(state.feeds.B?.volume).toBeCloseTo(0.8);
  await page.locator('#balance').fill('100');
  state = await page.evaluate(() => window.pair.observe());
  expect(state.feeds.A?.volume).toBe(0);
  expect(state.feeds.B?.volume).toBeCloseTo(0.8);
});

test('one source list assigns A and B independently with 48 px checkbox targets', async ({ page }) => {
  await expect(page.getByRole('table', { name: 'Controlled sources' })).toHaveCount(1);
  await expect(page.getByRole('checkbox')).toHaveCount(10);
  await page.locator('#source-A-a-dash').check();
  await page.locator('#source-B-a-dash').check();
  await page.locator('#source-A-b-hls').check();
  await expect(page.locator('#source-A-a-dash')).not.toBeChecked();
  await expect(page.locator('#source-B-a-dash')).toBeChecked();
  expect((await page.evaluate(() => window.pair.observe())).selected).toEqual({ A: 'b-hls', B: 'a-dash' });
  for (const label of await page.locator('#source-list label').all()) {
    const box = (await label.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(48); expect(box.height).toBeGreaterThanOrEqual(48);
  }
  await page.locator('#source-A-b-hls').uncheck();
  await expect(page.locator('#watch')).toBeEnabled();
  await page.locator('#source-B-a-dash').uncheck();
  await expect(page.locator('#watch')).toBeDisabled();
});

test('a single selected feed plays alone with overall volume and no pair-only controls or swap', async ({ page }) => {
  await page.locator('#source-B-b-hls').check();
  await page.getByRole('button', { name: 'Watch', exact: true }).click();
  await expect.poll(() => page.evaluate(() => {
    const feed = window.pair.observe().feeds.B;
    return feed?.state === 'ready' && !feed.paused && (feed.positionMs ?? 0) > 200;
  })).toBe(true);
  expect(await page.evaluate(() => ({ a: window.pair.slots.A.current, videos: document.querySelectorAll('video').length }))).toEqual({ a: undefined, videos: 1 });
  // A mix that would halve a paired feed leaves the single feed at overall volume.
  expect(await page.evaluate(() => window.pair.setMix({ overall: 80, balance: 0 }))).toBe('completed');
  await expect.poll(() => page.locator('#pane-B video').evaluate(video => (video as HTMLVideoElement).volume)).toBeCloseTo(0.8);
  expect(await page.evaluate(async () => {
    window.pair.swap();
    return { primary: window.pair.observe().primary, advance: await window.pair.advance('B', 100) };
  })).toEqual({ primary: 'A', advance: 'unavailable' });
  await expect(page.locator('#pane-A')).toBeHidden();
  await page.evaluate(() => window.pair.stop());
});

test('held mix repeats suppress release click and stop on cancel, blur and panel dismissal', async ({ page }) => {
  await watch(page); await playing(page);
  await page.locator('#audio').click();
  const button = page.locator('#toward-B'), box = (await button.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  // The repeat runs until the release, so the balance is recorded as the
  // release is dispatched, before the button's own pointerup stops it (#1456).
  await page.evaluate(() => document.addEventListener('pointerup', () => {
    (window as any).atRelease = window.pair.observe().mix.balance;
  }, { capture: true, once: true }));
  await page.mouse.down();
  await expect.poll(() => page.evaluate(() => window.pair.observe().mix.balance)).toBeGreaterThan(51);
  await page.mouse.up();
  const released = await page.evaluate(() => (window as any).atRelease);
  expect(released).toBeGreaterThan(51);
  expect((await page.evaluate(() => window.pair.observe())).mix.balance).toBe(released);
  for (const cancel of ['pointercancel', 'blur', 'dismiss']) {
    await page.locator('#audio').click(); // Close and reopen for each independent hold.
    await page.locator('#audio').click();
    await page.evaluate(() => window.pair.setMix({ balance: 50 }));
    // Each hold is cancelled as it starts, well before its first repeat.
    await button.evaluate((node, kind) => node.addEventListener('pointerdown', (event) => {
      if (kind === 'blur') window.dispatchEvent(new Event('blur'));
      else if (kind === 'dismiss') document.getElementById('audio')!.click();
      else node.dispatchEvent(new PointerEvent('pointercancel', { pointerId: (event as PointerEvent).pointerId }));
    }, { once: true }), cancel);
    const target = (await button.boundingBox())!;
    await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(700);
    await page.mouse.up();
    expect((await page.evaluate(() => window.pair.observe())).mix.balance).toBe(50);
    if (cancel === 'dismiss') await page.locator('#audio').click();
  }
});

test('pane gestures reject foreign, cancelled, nonprimary and retired pointer ownership', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 720 });
  await watch(page); await playing(page);
  const pane = page.locator('#pane-B');
  await pane.evaluate((node) => node.addEventListener('pointerdown', (event) => {
    (window as any).panePointer = (event as PointerEvent).pointerId;
  }));
  const down = async () => {
    const box = (await pane.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
  };
  await down();
  await pane.evaluate((node) => node.dispatchEvent(new PointerEvent('pointerup', {
    pointerId: (window as any).panePointer + 10, isPrimary: true, button: 0,
  })));
  expect((await page.evaluate(() => window.pair.observe())).primary).toBe('A');
  await page.mouse.up();
  expect((await page.evaluate(() => window.pair.observe())).primary).toBe('B');
  await page.evaluate(() => window.pair.swap());
  for (const event of ['pointercancel', 'lostpointercapture']) {
    await down();
    await pane.evaluate((node, type) => node.dispatchEvent(new PointerEvent(type, { pointerId: (window as any).panePointer })), event);
    await page.mouse.up();
    expect((await page.evaluate(() => window.pair.observe())).primary).toBe('A');
  }
  await pane.click({ button: 'right' });
  expect((await page.evaluate(() => window.pair.observe())).primary).toBe('A');
  await pane.evaluate((node) => {
    for (const type of ['pointerdown', 'pointerup']) node.dispatchEvent(new PointerEvent(type, { pointerId: 88, button: 0, isPrimary: false }));
  });
  expect((await page.evaluate(() => window.pair.observe())).primary).toBe('A');
  await down();
  await page.evaluate(() => window.pair.swap()); // Changes role while the pointer is held.
  await page.mouse.up();
  expect((await page.evaluate(() => window.pair.observe())).primary).toBe('B');
});

test('planner and hold faults release timing ownership and preferred plans do not inspect fallback', async ({ page }) => {
  await watch(page); await playing(page); await pause(page);
  const result = await page.evaluate(async () => {
    const pair = window.pair, a = pair.slots.A.current!, b = pair.slots.B.current!;
    const planA = a.relativePlan.bind(a), planB = b.relativePlan.bind(b), holdA = a.pause.bind(a), holdB = b.pause.bind(b);
    let partnerHolds = 0, fallbackPlans = 0;
    b.pause = () => { partnerHolds++; holdB(); };
    a.pause = () => { throw new Error('injected hold'); };
    const hold = await pair.advance('A', 100), holdBusy = pair.observe().busy;
    a.pause = holdA;
    a.relativePlan = () => { throw new Error('injected plan'); };
    const plan = await pair.advance('A', 100), planBusy = pair.observe().busy;
    a.relativePlan = planA;
    b.relativePlan = () => { fallbackPlans++; throw new Error('unused fallback'); };
    const preferred = await pair.advance('A', 100);
    b.relativePlan = planB; b.pause = holdB;
    return { hold, holdBusy, plan, planBusy, partnerHolds, fallbackPlans, preferred, state: pair.observe() };
  });
  expect(result.hold).toBe('failed'); expect(result.holdBusy).toBe(false);
  expect(result.plan).toBe('failed'); expect(result.planBusy).toBe(false);
  // The core holds both before the planned feed's seek is planned, as
  // Android dispatches after its hold, so the planner fault holds B as well.
  expect(result.partnerHolds).toBe(4); expect(result.fallbackPlans).toBe(0);
  expect(result.preferred).toBe('completed'); expect(result.state.busy).toBe(false);
  expect(result.state.feeds.A?.paused && result.state.feeds.B?.paused).toBe(true);
});

test('absolute seek target validates safe integer addition before dispatch', async ({ page }) => {
  await watch(page); await playing(page); await pause(page);
  const result = await page.evaluate(async () => {
    const a = window.pair.slots.A.current!, original = a.relativePlan.bind(a), video = a.video;
    let writes = 0, accepted = 0;
    const position = video.currentTime;
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => position, set: () => { writes++; } });
    const outcomes = [];
    try {
      for (const [origin, target] of [[1, BigInt(Number.MAX_SAFE_INTEGER)], [0.5, 100n], [0, -1n]] as const) {
        a.relativePlan = () => ({ outcome: 'requested', originMs: origin, targetMs: target, toleranceMs: 100 });
        outcomes.push(await a.seekRelative(100n, true, () => { accepted++; }));
      }
      return { outcomes, writes, accepted };
    } finally { a.relativePlan = original; delete (video as any).currentTime; }
  });
  expect(result).toEqual({ outcomes: ['invalid', 'invalid', 'invalid'], writes: 0, accepted: 0 });
});

test('accepted timing requests enter the ledger before failed or timed-out settlement', async ({ page }) => {
  await watch(page); await playing(page); await pause(page);
  const result = await page.evaluate(async () => {
    const pair = window.pair, a = pair.slots.A.current!, video = a.video, position = video.currentTime;
    const originalTimer = window.setTimeout;
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => position, set: () => {} });
    try {
      const failed = pair.advance('A', 100), accepted = pair.observe().requestedAdjustmentMs;
      video.dispatchEvent(new Event('seeked'));
      const failedResult = await failed, failedLedger = pair.observe().requestedAdjustmentMs;
      window.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) =>
        originalTimer(handler, delay === 5000 ? 20 : delay, ...args)) as typeof window.setTimeout;
      const timeout = pair.advance('A', 100), timeoutAccepted = pair.observe().requestedAdjustmentMs;
      window.setTimeout = originalTimer;
      const timeoutResult = await timeout;
      const timeoutLedger = pair.observe().requestedAdjustmentMs;
      Object.defineProperty(video, 'currentTime', { configurable: true, get: () => position, set: () => { throw new Error('setter refused'); } });
      const refused = await pair.advance('A', 100);
      return { accepted, failedResult, failedLedger, timeoutAccepted, timeoutResult, timeoutLedger, refused, finalLedger: pair.observe().requestedAdjustmentMs };
    } finally { window.setTimeout = originalTimer; delete (video as any).currentTime; }
  });
  expect(result).toEqual({ accepted: 100, failedResult: 'failed', failedLedger: 100, timeoutAccepted: 200,
    timeoutResult: 'failed', timeoutLedger: 200, refused: 'failed', finalLedger: 200 });
});

test('swap, floating drag, viewport resize and the stacked layout retain both media elements and sessions', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 720 });
  await watch(page);
  await playing(page);
  await page.evaluate(() => {
    (window as any).retained = { a: window.pair.slots.A.current, b: window.pair.slots.B.current };
  });
  const stage = (await page.locator('#stage').boundingBox())!;
  let secondary = (await page.locator('#pane-B').boundingBox())!;
  expect(Math.abs(secondary.width - Math.min(stage.width * 0.32, stage.height * 16 / 9 * 0.65))).toBeLessThanOrEqual(2);
  await page.locator('#pane-B').click({ position: { x: secondary.width / 2, y: secondary.height / 2 } });
  expect((await page.evaluate(() => window.pair.observe())).primary).toBe('B');
  secondary = (await page.locator('#pane-A').boundingBox())!;
  // The visible bars overlay the video; the floating range lies between them (#656).
  const top = (await page.locator('#top-bar').boundingBox())!, bottom = (await page.locator('#bottom-bar').boundingBox())!;
  const rangeTop = top.y + top.height, rangeBottom = Math.min(bottom.y, stage.y + stage.height);
  const dx = stage.x + (stage.width - secondary.width) * 0.2 - secondary.x;
  const dy = rangeTop + (rangeBottom - rangeTop - secondary.height) * 0.7 - secondary.y;
  await page.mouse.move(secondary.x + secondary.width / 2, secondary.y + secondary.height / 2);
  await page.mouse.down();
  await page.mouse.move(secondary.x + secondary.width / 2 + dx, secondary.y + secondary.height / 2 + dy, { steps: 8 });
  await page.mouse.up();
  const floating = (await page.evaluate(() => window.pair.observe())).floating;
  expect(floating.x).toBeCloseTo(0.2, 1);
  expect(floating.y).toBeCloseTo(0.7, 1);
  // As Android, a move on the main pane drags nothing and still taps (#1495).
  const shown = await page.locator('#top-bar').isVisible();
  const main = (await page.locator('#pane-B').boundingBox())!;
  const mainPoint = { x: main.x + main.width * 0.75, y: main.y + main.height / 2 };
  await page.mouse.move(mainPoint.x, mainPoint.y);
  await page.mouse.down();
  await page.mouse.move(mainPoint.x + 40, mainPoint.y + 30, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => page.locator('#top-bar').isVisible()).toBe(!shown);
  expect((await page.evaluate(() => window.pair.observe())).floating).toEqual(floating);
  await page.setViewportSize({ width: 430, height: 850 });
  // A tall window keeps the PiP layout (user decision, 2026-12-03); ⋯ stacks it.
  await expect.poll(async () => {
    const a = (await page.locator('#pane-A').boundingBox())!, b = (await page.locator('#pane-B').boundingBox())!;
    return b.width === 430 && a.width < b.width / 2;
  }).toBe(true);
  if (!await page.locator('#more').isVisible()) await page.locator('#stage').click({ position: { x: 3, y: 3 } });
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Portrait / stacked layout', exact: true }).click();
  await expect.poll(async () => {
    const a = (await page.locator('#pane-A').boundingBox())!, b = (await page.locator('#pane-B').boundingBox())!;
    return Math.abs(b.y - (a.y + a.height));
  }).toBeLessThan(2);
  await page.setViewportSize({ width: 1100, height: 720 });
  expect(await page.evaluate(() => {
    const retained = (window as any).retained;
    return window.pair.slots.A.current === retained.a && window.pair.slots.B.current === retained.b &&
      retained.a.video.isConnected && retained.b.video.isConnected;
  })).toBe(true);
  expect((await page.evaluate(() => window.pair.observe())).floating).toEqual(floating);
});

test('all common timing steps use actual Wasm/media settlement and leave both paused', async ({ page }) => {
  await watch(page);
  await playing(page);
  await pause(page);
  await page.getByRole('button', { name: 'Timing', exact: true }).click();
  let total = 0;
  for (const step of [100, 250, 500, 1000, 5000]) {
    const before = await page.evaluate(() => window.pair.observe().feeds.A!.positionMs!);
    await page.getByRole('button', { name: `Advance A · Fixture A · DASH by ${step / 1000} s relative to B · Fixture B · HLS`, exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.pair.observe().busy)).toBe(false);
    const state = await page.evaluate(() => window.pair.observe());
    expect(state.status).toBe('completed');
    expect(Math.abs(state.feeds.A!.positionMs! - before - step)).toBeLessThanOrEqual(Math.min(100, step / 2));
    expect(state.feeds.A?.paused).toBe(true);
    expect(state.feeds.B?.paused).toBe(true);
    expect(state.desiredPlaying).toBe(false);
    total += step;
    expect(state.requestedAdjustmentMs).toBe(total);
  }
});

test('an Advance resumes the pair when both feeds were playing (#973)', async ({ page }) => {
  await watch(page);
  await playing(page);
  const before = await page.evaluate(() => window.pair.observe().feeds.A!.positionMs!);
  const result = await page.evaluate(async () => {
    const pending = window.pair.advance('A', 1000), held = window.pair.observe();
    return { held: { busy: held.busy, paused: held.feeds.A?.paused && held.feeds.B?.paused, desired: held.desiredPlaying }, result: await pending };
  });
  expect(result.held).toEqual({ busy: true, paused: true, desired: true });
  expect(result.result).toBe('completed');
  await expect.poll(() => page.evaluate(() => {
    const state = window.pair.observe();
    return state.desiredPlaying && !state.feeds.A?.paused && !state.feeds.B?.paused;
  })).toBe(true);
  const state = await page.evaluate(() => window.pair.observe());
  expect(state.requestedAdjustmentMs).toBe(1000);
  expect(state.feeds.A!.positionMs! - before).toBeGreaterThanOrEqual(1000 - 100);
});

// Timing and Mark resume through the core's transaction_resume_next with
// Android's statuses (#1328).
test('an Advance and a marked alignment resume through the core and leave Android\'s statuses (#1328)', async ({ page }) => {
  await watch(page);
  await playing(page);
  expect(await page.evaluate(() => window.pair.advance('A', 1000))).toBe('completed');
  expect(await page.evaluate(() => window.pair.lastTiming?.status)).toEqual({ kind: 'resumeRequested', transaction: 'timing' });
  await playing(page);
  // A marked alignment of a pair that was playing.
  const result = await page.evaluate(async () => {
    const outcome = await (window.pair as any).adjust('align', -1000);
    return { outcome, attempt: window.pair.lastTiming, state: window.pair.observe() };
  });
  expect(result.outcome).toBe('completed');
  expect(result.attempt?.status).toEqual({ kind: 'resumeRequested', transaction: 'markedAlignment' });
  expect(result.state.desiredPlaying).toBe(true);
  await playing(page);
});

test('a resume refused by a feed names Android\'s reason and leaves both paused (#1328)', async ({ page }) => {
  await watch(page);
  await playing(page);
  const result = await page.evaluate(async () => {
    const b = window.pair.slots.B.current!, play = b.play.bind(b);
    b.play = async () => 'unavailable';
    try { return { outcome: await window.pair.advance('A', 1000), attempt: window.pair.lastTiming, state: window.pair.observe() }; }
    finally { b.play = play; }
  });
  expect(result.outcome).toBe('failed');
  expect(result.attempt?.status).toEqual({ kind: 'resumeFailed', transaction: 'timing', failure: { kind: 'playRefused' }, held: true });
  expect(result.state.desiredPlaying).toBe(false);
  expect(result.state.feeds.A?.paused && result.state.feeds.B?.paused).toBe(true);
});

// The pair reports its providers' admission (#1328): a feed no longer
// admitted ends a held transaction with Android's authorization statuses.
test('a pair no longer admitted ends Timing, Mark, a resume and a skip with Android\'s authorization statuses (#1328)', async ({ page }) => {
  await watch(page);
  await playing(page);
  // Each seek's own confirmation comes late, as a busy page can deliver it.
  await page.evaluate(() => {
    for (const side of ['A', 'B'] as const) {
      const player = window.pair.slots[side].current!, seek = player.seekRelative.bind(player);
      player.seekRelative = async (...args) => { const outcome = await seek(...args); await new Promise(resolve => setTimeout(resolve, 250)); return outcome; };
    }
  });
  // Admission lost while the step's seek settles: as soon as it is
  // dispatched. The step settles on sampled positions, never on the seek's own
  // confirmation, so a loss after that could follow the settled step (#1456).
  const timing = await page.evaluate(async () => {
    const a = window.pair.slots.A.current!, seek = a.seekRelative.bind(a);
    a.seekRelative = (...args) => { const outcome = seek(...args); (a as any).admitted = () => false; return outcome; };
    try { return { outcome: await window.pair.advance('A', 1000), attempt: window.pair.lastTiming, state: window.pair.observe() }; }
    finally { a.seekRelative = seek; delete (a as any).admitted; }
  });
  expect(timing.outcome).toBe('failed');
  expect(timing.attempt?.status).toEqual({ kind: 'seekCheckFailed' });
  expect(timing.state.desiredPlaying).toBe(false);
  expect(timing.state.feeds.A?.paused && timing.state.feeds.B?.paused).toBe(true);
  const mark = await page.evaluate(async () => {
    const players = [window.pair.slots.A.current!, window.pair.slots.B.current!], seeks = players.map(player => player.seekRelative.bind(player));
    players.forEach((player, index) => {
      player.seekRelative = (...args) => { const outcome = seeks[index](...args); (player as any).admitted = () => false; return outcome; };
    });
    try { return { outcome: await (window.pair as any).adjust('align', 1000), attempt: window.pair.lastTiming }; }
    finally { players.forEach((player, index) => { player.seekRelative = seeks[index]; delete (player as any).admitted; }); }
  });
  expect(mark.outcome).toBe('failed');
  expect(mark.attempt?.status).toEqual({ kind: 'markAuthorizationLost' });
  await page.evaluate(() => { for (const side of ['A', 'B'] as const) delete (window.pair.slots[side].current as any).seekRelative; });
  // Admission lost as the resume plays A: the core names it.
  await page.evaluate(() => window.pair.play());
  await playing(page);
  const resume = await page.evaluate(async () => {
    const a = window.pair.slots.A.current!, b = window.pair.slots.B.current!, play = a.play.bind(a);
    a.play = async () => { (b as any).admitted = () => false; return play(); };
    try { return { outcome: await window.pair.advance('A', 1000), attempt: window.pair.lastTiming, state: window.pair.observe() }; }
    finally { a.play = play; delete (b as any).admitted; }
  });
  expect(resume.outcome).toBe('failed');
  expect(resume.attempt?.status).toEqual({ kind: 'resumeFailed', transaction: 'timing', failure: { kind: 'authorizationChanged' }, held: true });
  expect(resume.state.desiredPlaying).toBe(false);
  // A skip that loses admission while it settles.
  const skip = await page.evaluate(() => {
    const move = window.pair.skip(5000);
    (window.pair.slots.B.current as any).admitted = () => false;
    return move;
  });
  expect(skip.plan.outcome).toBe('requested');
  await expect.poll(() => page.evaluate(() => window.pair.observe().moveStatus?.status)).toEqual({ kind: 'skipCheckFailed' });
  // A pair no longer admitted is neither moved nor adjusted: nothing changes.
  const refused = await page.evaluate(async () => ({ skip: window.pair.skip(5000), advance: await window.pair.advance('A', 1000) }));
  expect(refused.skip.plan.outcome).toBe('unavailable');
  expect(refused.advance).toBe('cancelled');
  // Nor played: Play pauses it, and the pause's own words stand as on
  // Android (#1558).
  const play = await page.evaluate(async () => ({ outcome: await window.pair.play(), status: window.pair.lastPlayStatus, state: window.pair.observe() }));
  expect(play.outcome).toBe('failed');
  expect(play.status).toEqual({ kind: 'paused' });
  expect(play.state.desiredPlaying).toBe(false);
});

// The check right before the players (#1558): one lost since Play began is
// Android's denial, and no feed is asked to play.
test('Play checks admission again right before the players, as Android (#1558)', async ({ page }) => {
  await watch(page);
  await playing(page);
  await pause(page);
  const result = await page.evaluate(async () => {
    const a = window.pair.slots.A.current!, b = window.pair.slots.B.current!;
    let checks = 0, asked = 0;
    (b as any).admitted = () => ++checks < 2;
    const plays = [a, b].map(player => player.play.bind(player));
    [a, b].forEach((player, index) => { player.play = () => { asked++; return plays[index](); }; });
    try {
      const outcome = await window.pair.play(), state = window.pair.observe();
      return { outcome, status: window.pair.lastPlayStatus, asked, desired: state.desiredPlaying,
        paused: [state.feeds.A?.paused, state.feeds.B?.paused] };
    } finally { delete (b as any).admitted; [a, b].forEach(player => { delete (player as any).play; }); }
  });
  expect(result).toEqual({ outcome: 'failed', status: { kind: 'playDenied', scope: 'pair' }, asked: 0, desired: false, paused: [true, true] });
});

test('one feed refusing a joint Play pauses both, as Android (#1558)', async ({ page }) => {
  await watch(page);
  await playing(page);
  await pause(page);
  const result = await page.evaluate(async () => {
    const b = window.pair.slots.B.current!;
    b.play = async () => 'failed';
    try {
      const outcome = await window.pair.play(), state = window.pair.observe();
      return { outcome, status: window.pair.lastPlayStatus, desired: state.desiredPlaying, failures: Object.values(state.feedFailures).filter(Boolean),
        paused: [state.feeds.A?.paused, state.feeds.B?.paused] };
    } finally { delete (b as any).play; }
  });
  expect(result).toEqual({ outcome: 'failed', status: { kind: 'playRefused', scope: 'pair', held: true }, desired: false, failures: [], paused: [true, true] });
  // Both are still prepared: Play starts them together.
  expect(await page.evaluate(() => window.pair.play())).toBe('completed');
  await playing(page);
});

// Play's live window check (#1328): a live feed outside its window that the
// oldest-point resume cannot repair fails as Android's LIVE_WINDOW_EXPIRED,
// and the other feed plays on alone.
test('Play fails a live feed outside its window that cannot resume at its oldest point, as Android (#1328)', async ({ page }) => {
  await watch(page);
  await playing(page);
  await page.evaluate(() => window.pair.pause());
  const one = await page.evaluate(async () => {
    const a = window.pair.slots.A.current!, observe = a.observe.bind(a);
    // Ahead of its window's end: no oldest point to resume at.
    a.observe = () => ({ ...observe(), live: true, windowStartMs: 1_000_000, durationMs: 60_000, seekable: true, positionMs: 61_000 });
    const outcome = await window.pair.play(), state = window.pair.observe();
    return { outcome, failure: state.feedFailures.A?.reason, bPaused: state.feeds.B?.paused, aPaused: observe().paused, desired: state.desiredPlaying,
      status: window.pair.lastPlayStatus };
  });
  // Play started again for B alone, in its words (#1558).
  expect(one).toEqual({ outcome: 'completed', failure: 'liveWindowExpired', bPaused: false, aPaused: true, desired: true,
    status: { kind: 'feedPlaying', single: false } });
  await expect(page.locator('#message-A span')).toHaveText('The live position is outside or missing from the current window.');
});

test('Play with every feed outside its live window fails both and stays paused (#1328)', async ({ page }) => {
  await watch(page);
  await playing(page);
  await page.evaluate(() => window.pair.pause());
  const both = await page.evaluate(async () => {
    for (const side of ['A', 'B'] as const) {
      const player = window.pair.slots[side].current!, observe = player.observe.bind(player);
      player.observe = () => ({ ...observe(), live: true, windowStartMs: 1_000_000, durationMs: 60_000, seekable: true, positionMs: undefined });
    }
    const outcome = await window.pair.play(), state = window.pair.observe();
    return { outcome, failures: [state.feedFailures.A?.reason, state.feedFailures.B?.reason], desired: state.desiredPlaying,
      status: window.pair.lastPlayStatus };
  });
  expect(both.outcome).toBe('failed');
  expect(both.failures).toEqual(['liveWindowExpired', 'liveWindowExpired']);
  expect(both.desired).toBe(false);
  expect(both.status).toEqual({ kind: 'noPlayableFeeds' });
});

test('Play refuses while either feed of a pair is not ready, and plays neither, as Android (#1377)', async ({ page }) => {
  await watch(page);
  await playing(page);
  await pause(page);
  const refused = await page.evaluate(async () => {
    const b = window.pair.slots.B.current!, observe = b.observe.bind(b);
    // Seeking: not ready to play at its position.
    b.observe = () => ({ ...observe(), seeking: true });
    try {
      const outcome = await window.pair.play(), feeds = window.pair.observe().feeds;
      return { outcome, aPaused: feeds.A?.paused, bPaused: observe().paused, desired: window.pair.observe().desiredPlaying,
        status: window.pair.lastPlayStatus };
    } finally { b.observe = observe; }
  });
  // The refused Play is not kept for later, as Android's (#1558).
  expect(refused).toEqual({ outcome: 'unavailable', aPaused: true, bPaused: true, desired: false,
    status: { kind: 'notReadyForPlay', scope: 'pair' } });
  expect(await page.evaluate(() => window.pair.play())).toBe('completed');
  await playing(page);
});

test('a refused Advance holds nothing and the pair plays on (#973)', async ({ page }) => {
  await watch(page);
  await playing(page);
  const result = await page.evaluate(async () => {
    const a = window.pair.slots.A.current!, b = window.pair.slots.B.current!;
    // Neither feed can make the whole step: A has no room forward, B none back.
    const observe = (player: typeof a, room: 'forward' | 'back') => {
      const original = player.observe.bind(player);
      player.observe = () => {
        const value = original();
        return room === 'forward' ? { ...value, positionMs: value.durationMs } : { ...value, positionMs: 0 };
      };
      return () => { delete (player as any).observe; };
    };
    const restore = [observe(a, 'forward'), observe(b, 'back')];
    try { return { result: await window.pair.advance('A', 5000), state: window.pair.observe(), attempt: window.pair.lastTiming }; }
    finally { restore.forEach(undo => undo()); }
  });
  expect(result.result).toBe('outside-window');
  expect(result.attempt).toMatchObject({ kind: 'nudge', planned: 'outsideWindow', held: false });
  expect(result.state.desiredPlaying).toBe(true);
  expect(result.state.feeds.A?.paused || result.state.feeds.B?.paused).toBe(false);
  expect(result.state.requestedAdjustmentMs).toBe(0);
});

// The requested total shows what was asked for (user, 2026-12-03). A pair
// offset recovery after a feed moved on its own dispatches a RECOVERY command
// through the same marked alignment (Android's PairOffsetDeviationGuard; the
// web guard is #1034); the core's rule leaves the total unchanged.
test('a recovery after a feed moved on its own leaves the requested total as requested', async ({ page }) => {
  await watch(page);
  await playing(page);
  await pause(page);
  expect(await page.evaluate(() => window.pair.advance('A', 1000))).toBe('completed');
  expect((await page.evaluate(() => window.pair.observe())).requestedAdjustmentMs).toBe(1000);
  const result = await page.evaluate(async () => {
    const pair = window.pair as any, a = pair.slots.A.current, b = pair.slots.B.current;
    const gap = () => a.observe().positionMs - b.observe().positionMs;
    const applied = gap();
    // A slips 5 s on its own.
    const seeked = new Promise(resolve => a.video.addEventListener('seeked', resolve, { once: true }));
    a.video.currentTime += 5;
    await seeked;
    const slipped = gap();
    const recovery = { id: 1, origin: 'RECOVERY', token: {}, deltaMs: -5000, targetEnabled: true, targetOffsetMs: 1000, fallbackOffsetMs: 1000 };
    const outcome = await pair.adjust('align', recovery.deltaMs, recovery);
    const state = pair.observe();
    return { applied, slipped, restored: gap(), outcome, total: state.requestedAdjustmentMs, valid: state.adjustmentValid };
  });
  expect(result.outcome).toBe('completed');
  expect(Math.abs(result.slipped - result.applied - 5000)).toBeLessThanOrEqual(100);
  expect(Math.abs(result.restored - result.applied)).toBeLessThanOrEqual(200);
  // 1.0 s as requested, not -4.0 s.
  expect(result.total).toBe(1000);
  expect(result.valid).toBe(true);
  await expect(page.locator('#adjustment')).toHaveText('Requested A relative to B: 1.0 s (not measured).');
});

test('Advance moves the feed that keeps more live-window headroom, not always the named one (#973)', async ({ page }) => {
  await watch(page);
  await playing(page);
  await pause(page);
  const result = await page.evaluate(async () => {
    const a = window.pair.slots.A.current!, b = window.pair.slots.B.current!;
    await a.seekRelative(BigInt(3000 - a.observe().positionMs!), true);
    await b.seekRelative(BigInt(10000 - b.observe().positionMs!), true);
    // A reports a live window whose live point is 6 s ahead: A moving 5 s
    // forward would end 1 s from it, while B moving back keeps A 3 s inside.
    const original = a.observe.bind(a);
    a.observe = () => { const value = original(); return { ...value, live: true, windowStartMs: 1_000_000, durationMs: value.positionMs! + 6000 }; };
    const before = { a: original().positionMs!, b: b.observe().positionMs! };
    try {
      const outcome = await window.pair.advance('A', 5000);
      return { outcome, before, after: { a: original().positionMs!, b: b.observe().positionMs! }, state: window.pair.observe() };
    } finally { delete (a as any).observe; }
  });
  expect(result.outcome).toBe('completed');
  expect(result.after.a).toBe(result.before.a);
  expect(Math.abs(result.after.b - (result.before.b - 5000))).toBeLessThanOrEqual(100);
  expect(result.state.requestedAdjustmentMs).toBe(5000);
});

test('Mark rows follow Android: Advance <feed>, its steps and Mark, and the marked estimate (#973)', async ({ page }) => {
  await watch(page);
  await playing(page);
  await pause(page);
  await page.getByRole('button', { name: 'Timing', exact: true }).click();
  const a = 'A · Fixture A · DASH', b = 'B · Fixture B · HLS';
  await expect(page.locator('#advance-A-label')).toHaveText(`Advance ${a}`);
  await expect(page.locator('#advance-B-label')).toHaveText(`Advance ${b}`);
  await expect(page.locator('#timing-panel')).not.toContainText('remain paused');
  await expect(page.locator('#advance-A button')).toHaveText(['0.1 s', '0.25 s', '0.5 s', '1 s', '5 s', 'Mark']);
  const markA = page.getByRole('button', { name: `Mark matching event in feed ${a}`, exact: true });
  const markB = page.getByRole('button', { name: `Mark matching event in feed ${b}`, exact: true });
  const result = page.locator('#mark-result');
  await expect(result).toHaveText('Press Mark in each row when you see or hear the same event. The second mark aligns the feeds.');
  await expect(result).toHaveAttribute('aria-label', `Event marks for ${a} and ${b}: ${await result.textContent()}`);
  // Marking the same moment in both feeds finds no gap; the marks clear.
  await markA.click();
  await expect(markA).toHaveText('Marked');
  await expect(markA).toHaveAttribute('aria-pressed', 'true');
  await expect(markA).toHaveAttribute('aria-description', 'Event marked; activate to clear both marks');
  await expect(result).toHaveText('A marked. Mark B at the same event to align automatically.');
  // A marked button clears both marks.
  await markA.click();
  await expect(markA).toHaveText('Mark');
  await expect(result).toHaveText('Press Mark in each row when you see or hear the same event. The second mark aligns the feeds.');
  await markB.click();
  await expect(result).toHaveText('B marked. Mark A at the same event to align automatically.');
  await markA.click();
  await expect(result).toHaveText('No adjustment needed for these marks. Marks cleared; mark another matching event.');
  await expect(markA).toHaveText('Mark'); await expect(markB).toHaveText('Mark');
  expect((await page.evaluate(() => window.pair.observe())).requestedAdjustmentMs).toBe(0);

  // A is 2 s ahead of B after the event: the second mark moves A back 2 s.
  await markA.click();
  await page.evaluate(() => window.pair.slots.A.current!.seekRelative(2000n, true));
  await markB.click();
  await expect.poll(() => page.evaluate(() => window.pair.observe().busy)).toBe(false);
  await expect(result).toHaveText('Alignment applied. Marks cleared; mark another matching event.');
  let state = await page.evaluate(() => window.pair.observe());
  expect(state.requestedAdjustmentMs).toBe(-2000);
  expect(state.feeds.A?.paused && state.feeds.B?.paused).toBe(true);

  // An alignment that does not settle keeps the marks and shows the estimate.
  await markA.click();
  await page.evaluate(() => window.pair.slots.A.current!.seekRelative(2000n, true));
  await page.evaluate(() => {
    const player = window.pair.slots.A.current!;
    player.seekRelative = async () => 'failed';
  });
  await markB.click();
  await expect.poll(() => page.evaluate(() => window.pair.observe().busy)).toBe(false);
  await expect(result).toHaveText(/^Alignment requested from the marked event\. Marked estimate: A is about (1\.9|2\.0|2\.1) s ahead of B\. Advance B to close the gap\. Press a Marked button to clear both marks\.$/);
  await expect(markA).toHaveText('Marked'); await expect(markB).toHaveText('Marked');
  state = await page.evaluate(() => window.pair.observe());
  expect(state.requestedAdjustmentMs).toBe(-2000);
  await page.evaluate(() => { delete (window.pair.slots.A.current as any).seekRelative; });
  await markB.click();
  await expect(markA).toHaveText('Mark'); await expect(markB).toHaveText('Mark');
  await expect(result).toHaveText('Press Mark in each row when you see or hear the same event. The second mark aligns the feeds.');
});

// The marked estimate's seconds use the browser locale's decimal separator, as
// Android's "%.1f" in the device locale does (user decision, 2026-12-03).
test.describe('comma locale', () => {
  test.use({ locale: 'de-DE' });
  test('the marked estimate uses the locale\'s decimal separator', async ({ page }) => {
    await watch(page);
    await playing(page);
    await pause(page);
    await page.getByRole('button', { name: 'Timing', exact: true }).click();
    const result = page.locator('#mark-result');
    await page.getByRole('button', { name: 'Mark matching event in feed A · Fixture A · DASH', exact: true }).click();
    await page.evaluate(() => window.pair.slots.A.current!.seekRelative(2000n, true));
    await page.evaluate(() => { window.pair.slots.A.current!.seekRelative = async () => 'failed'; });
    await page.getByRole('button', { name: 'Mark matching event in feed B · Fixture B · HLS', exact: true }).click();
    await expect.poll(() => page.evaluate(() => window.pair.observe().busy)).toBe(false);
    await expect(result).toHaveText(/^Alignment requested from the marked event\. Marked estimate: A is about (1,9|2,0|2,1) s ahead of B\. Advance B to close the gap\. Press a Marked button to clear both marks\.$/);
  });
});

test('100 ms cannot settle at an unchanged clock', async ({ page }) => {
  await watch(page);
  await playing(page);
  await pause(page);
  const result = await page.evaluate(async () => {
    const player = window.pair.slots.A.current!, video = player.video;
    const start = video.currentTime;
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => start, set: () => {} });
    try {
      const pending = player.seekRelative(100n, true);
      video.dispatchEvent(new Event('seeked'));
      return await pending;
    } finally { delete (video as any).currentTime; }
  });
  expect(result).toBe('failed');
});

test('full-step selection uses the other feed only before dispatch and rejects short clamping', async ({ page }) => {
  await watch(page);
  await playing(page);
  await pause(page);
  const result = await page.evaluate(async () => {
    const a = window.pair.slots.A.current!, b = window.pair.slots.B.current!;
    await a.seekRelative(BigInt(a.observe().durationMs! - a.observe().positionMs! - 50), true);
    await b.seekRelative(BigInt(10000 - b.observe().positionMs!), true);
    const before = window.pair.observe();
    const fallback = await window.pair.advance('A', 5000);
    const after = window.pair.observe();
    await b.seekRelative(-BigInt(b.observe().positionMs!), true);
    const rejectedBefore = window.pair.observe();
    const rejected = await window.pair.advance('A', 100);
    return { before, fallback, after, rejectedBefore, rejected, rejectedAfter: window.pair.observe() };
  });
  expect(result.fallback).toBe('completed');
  expect(result.after.feeds.A?.positionMs).toBe(result.before.feeds.A?.positionMs);
  expect(Math.abs(result.after.feeds.B!.positionMs! - result.before.feeds.B!.positionMs! + 5000)).toBeLessThanOrEqual(100);
  expect(result.rejected).toBe('outside-window');
  expect(result.rejectedAfter.requestedAdjustmentMs).toBe(5000);
  expect(result.rejectedAfter.feeds.A?.positionMs).toBe(result.rejectedBefore.feeds.A?.positionMs);
  expect(result.rejectedAfter.feeds.B?.positionMs).toBe(result.rejectedBefore.feeds.B?.positionMs);
});

test('uncertain selected dispatch never retries the opposite feed', async ({ page }) => {
  await watch(page);
  await playing(page);
  await pause(page);
  const result = await page.evaluate(async () => {
    const a = window.pair.slots.A.current!, b = window.pair.slots.B.current!;
    const originalA = a.seekRelative.bind(a), originalB = b.seekRelative.bind(b);
    let aCalls = 0, bCalls = 0;
    a.seekRelative = async () => { aCalls++; return 'failed'; };
    b.seekRelative = (...args) => { bCalls++; return originalB(...args); };
    try { return { result: await window.pair.advance('A', 1000), aCalls, bCalls, state: window.pair.observe() }; }
    finally { a.seekRelative = originalA; b.seekRelative = originalB; }
  });
  expect(result.result).toBe('failed');
  expect(result.aCalls).toBe(1);
  expect(result.bCalls).toBe(0);
  expect(result.state.requestedAdjustmentMs).toBe(0);
  expect(result.state.feeds.A?.paused && result.state.feeds.B?.paused).toBe(true);
});

// Moving both feeds is the core's pair_move_next, as Android's NativeMixedPair (#1299).
test('a pair skip seeks A then B to their targets; a refused seek returns both to their start points', async ({ page }) => {
  await watch(page);
  await playing(page);
  await pause(page);
  const result = await page.evaluate(() => {
    const a = window.pair.slots.A.current!, b = window.pair.slots.B.current!;
    const before = { A: a.observe().positionMs!, B: b.observe().positionMs! };
    const original = { A: a.seekRelative.bind(a), B: b.seekRelative.bind(b) };
    const calls: Array<[string, number]> = [];
    let refuse = true;
    a.seekRelative = (delta, full, dispatched) => { calls.push(['A', Number(delta)]); return original.A(delta, full, dispatched); };
    // B refuses its seek without dispatching it.
    b.seekRelative = (delta, full, dispatched) => {
      calls.push(['B', Number(delta)]);
      if (refuse) { refuse = false; return Promise.resolve('unavailable'); }
      return original.B(delta, full, dispatched);
    };
    try {
      const move = window.pair.skip(10_000);
      return { move, calls, before, state: window.pair.observe() };
    } finally { a.seekRelative = original.A; b.seekRelative = original.B; }
  });
  expect(result.move.plan.outcome).toBe('unavailable');
  // B never moved, so its return is already where it was asked to be (no change, as Android's seekToMs).
  expect(result.calls.map(([side]) => side)).toEqual(['A', 'B', 'A']);
  expect(result.calls[0][1]).toBe(10_000);
  expect(result.calls[1][1]).toBe(10_000);
  expect(Math.abs(result.calls[2][1] + 10_000)).toBeLessThanOrEqual(100);
  expect(result.state.moveStatus?.status).toEqual({ kind: 'skipRefusedBy', side: 'b' });
  expect(result.state.adjustmentValid).toBe(true);
  expect(result.state.desiredPlaying).toBe(false);
  await expect.poll(() => page.evaluate(() => window.pair.observe().feeds.A?.positionMs)).toBeLessThan(result.before.A + 1000);
});

test('a pair skip refuses a seek that accepted another target and returns that feed', async ({ page }) => {
  await watch(page);
  await playing(page);
  await pause(page);
  const result = await page.evaluate(() => {
    const a = window.pair.slots.A.current!, b = window.pair.slots.B.current!;
    const plan = a.relativePlan.bind(a);
    let first = true;
    // A plans (and accepts) a target half a second short of the one asked.
    a.relativePlan = delta => {
      const value = plan(first ? delta - 500n : delta);
      first = false;
      return value;
    };
    const bCalls: bigint[] = [];
    const seekB = b.seekRelative.bind(b);
    b.seekRelative = (delta, full, dispatched) => { bCalls.push(delta); return seekB(delta, full, dispatched); };
    try { return { move: window.pair.skip(10_000), bCalls: bCalls.length, state: window.pair.observe() }; }
    finally { a.relativePlan = plan; b.seekRelative = seekB; }
  });
  expect(result.move.plan.outcome).toBe('unavailable');
  expect(result.bCalls).toBe(0);
  expect(result.state.moveStatus?.status).toEqual({ kind: 'skipRefusedBy', side: 'a' });
});

// A live window that follows the wall clock can read a held feed's position a
// millisecond apart from one reading to the next (#1911). The player's reply
// is the movement it accepted from where it was asked, so the skip moves.
test('a pair skip accepts a feed whose position reads a millisecond apart between readings', async ({ page }) => {
  await watch(page);
  await playing(page);
  await pause(page);
  const result = await page.evaluate(() => {
    const a = window.pair.slots.A.current!, observe = a.observe.bind(a), before = observe().positionMs!;
    let reads = 0;
    a.observe = () => {
      const value = observe();
      return value.positionMs === undefined ? value : { ...value, positionMs: value.positionMs - reads++ % 2 };
    };
    try { return { move: window.pair.skip(10_000), before, state: window.pair.observe() }; }
    finally { a.observe = observe; }
  });
  expect(result.move.plan.outcome).toBe('requested');
  expect(result.state.moveStatus?.status).not.toEqual({ kind: 'skipRefusedBy', side: 'a' });
  await expect.poll(() => page.evaluate(() => window.pair.observe().busy)).toBe(false);
  const state = await page.evaluate(() => window.pair.observe());
  expect(state.moveStatus?.status).not.toEqual({ kind: 'skipRefusedBy', side: 'a' });
  expect(Math.abs(state.feeds.A!.positionMs! - result.before - 10_000)).toBeLessThanOrEqual(100);
});

test('a pair skip whose feed is still playing once held moves neither and plays on', async ({ page }) => {
  await watch(page);
  await playing(page);
  const result = await page.evaluate(() => {
    const b = window.pair.slots.B.current!, pause = b.pause.bind(b);
    b.pause = () => {};
    try { return { move: window.pair.skip(10_000), state: window.pair.observe() }; }
    finally { b.pause = pause; }
  });
  expect(result.move.plan.outcome).toBe('unavailable');
  expect(result.move.reason).toEqual({ kind: 'notReady', side: 'b' });
  await expect.poll(() => page.evaluate(() => window.pair.observe().moveStatus?.status)).toEqual(
    { kind: 'skipUnmoved', reason: { kind: 'notReady', side: 'b' }, canceledBuild: false, resumed: true });
  await playing(page);
});

// Play takes over a held Timing step or move, as Android's NativeMixedPair.play
// (#1599). A feed whose position never moves keeps the step from settling
// while both feeds are ready.
test('Play during a Timing step, marked alignment or skip cancels it and plays (#1599)', async ({ page }) => {
  await watch(page); await playing(page);
  for (const kind of ['nudge', 'align', 'skip'] as const) {
    const result = await page.evaluate(async kind => {
      const pair = window.pair, videos = [pair.slots.A.current!.video, pair.slots.B.current!.video];
      for (const video of videos) {
        const position = video.currentTime;
        Object.defineProperty(video, 'currentTime', { configurable: true, get: () => position, set: () => {} });
      }
      try {
        const before = pair.observe().requestedAdjustmentMs;
        const pending = kind === 'skip' ? void pair.skip(1000) : (pair as any).adjust(kind, 1000) as Promise<string>;
        const held = pair.observe();
        const played = pair.play(), taken = pair.observe();
        const outcome = await played, step = await pending, state = pair.observe();
        return { held: [held.busy || held.holding, held.feeds.A?.paused, held.feeds.B?.paused], taken: taken.busy || taken.holding,
          outcome, step, status: pair.lastPlayStatus, desired: state.desiredPlaying, paused: [state.feeds.A?.paused, state.feeds.B?.paused],
          busy: state.busy || state.holding, added: state.requestedAdjustmentMs - before, valid: state.adjustmentValid, results: state.results };
      } finally { for (const video of videos) delete (video as any).currentTime; }
    }, kind);
    expect(result, kind).toEqual({ held: [true, true, true], taken: false, outcome: 'completed', step: kind === 'skip' ? undefined : 'cancelled',
      status: { kind: 'playRequested' }, desired: true, paused: [false, false], busy: false, added: kind === 'skip' ? 0 : 1000,
      // A marked alignment's seeks may have moved either feed.
      valid: kind === 'nudge', results: { A: 'completed', B: 'completed' } });
    await playing(page);
  }
});

// Pause ends a held Timing step at once, as Android's NativeMixedPair.pause
// (#1612). While a step the viewer asked for holds both feeds, the media
// controls show the pair paused even though it will resume, so their
// Play/Pause key plays, as Android's media session.
test('Pause during a Timing step or marked alignment cancels it; the media controls show it paused while it holds (#1612)', async ({ page }) => {
  await watch(page); await playing(page);
  for (const kind of ['nudge', 'align'] as const) {
    const result = await page.evaluate(async kind => {
      const pair = window.pair, videos = [pair.slots.A.current!.video, pair.slots.B.current!.video];
      for (const video of videos) {
        const position = video.currentTime;
        Object.defineProperty(video, 'currentTime', { configurable: true, get: () => position, set: () => {} });
      }
      try {
        const before = pair.observe().requestedAdjustmentMs;
        const pending = (pair as any).adjust(kind, 1000) as Promise<string>;
        const held = pair.observe();
        const paused = pair.pause(), taken = pair.observe();
        const step = await pending, state = pair.observe();
        return { held: [held.busy, held.desiredPlaying, held.mediaPlaying], paused, taken: taken.busy, step,
          desired: state.desiredPlaying, media: state.mediaPlaying, feeds: [state.feeds.A?.paused, state.feeds.B?.paused],
          busy: state.busy, added: state.requestedAdjustmentMs - before, valid: state.adjustmentValid };
      } finally { for (const video of videos) delete (video as any).currentTime; }
    }, kind);
    expect(result, kind).toEqual({ held: [true, true, false], paused: true, taken: false, step: 'cancelled', desired: false,
      media: false, feeds: [true, true], busy: false, added: 1000,
      // A marked alignment's seeks may have moved either feed.
      valid: kind === 'nudge' });
    await page.evaluate(() => window.pair.play());
    await playing(page);
    expect(await page.evaluate(() => window.pair.observe().mediaPlaying), kind).toBe(true);
  }
});

test('Play while a canceled Timing step still seeks is not ready and leaves both paused, as on Android (#1599)', async ({ page }) => {
  await watch(page); await playing(page);
  const result = await page.evaluate(async () => {
    const pair = window.pair, video = pair.slots.A.current!.video;
    const pending = pair.advance('A', 1000);
    Object.defineProperty(video, 'seeking', { configurable: true, get: () => true });
    try {
      const outcome = await pair.play(), step = await pending, state = pair.observe();
      return { outcome, step, status: pair.lastPlayStatus, desired: state.desiredPlaying, busy: state.busy,
        paused: [state.feeds.A?.paused, state.feeds.B?.paused] };
    } finally { delete (video as any).seeking; }
  });
  expect(result).toEqual({ outcome: 'unavailable', step: 'cancelled', status: { kind: 'notReadyForPlay', scope: 'pair' }, desired: false,
    busy: false, paused: [true, true] });
  await page.evaluate(() => window.pair.play());
  await playing(page);
});

test('Stop cancels pending timing without publishing an old adjustment into a new Watch', async ({ page }) => {
  await watch(page);
  await playing(page);
  await pause(page);
  const result = await page.evaluate(async () => {
    const video = window.pair.slots.A.current!.video, position = video.currentTime;
    Object.defineProperty(video, 'currentTime', { configurable: true, get: () => position, set: () => {} });
    const pending = window.pair.advance('A', 100);
    const stop = window.pair.stop();
    delete (video as any).currentTime;
    await stop;
    return pending;
  });
  expect(result).toBe('cancelled');
  await watch(page);
  await playing(page);
  expect((await page.evaluate(() => window.pair.observe())).requestedAdjustmentMs).toBe(0);
});

test('one failed fixture retries independently while preserving the partner and presentation', async ({ page }) => {
  let requests = 0;
  await page.route('**/media/a/manifest.mpd', (route) => ++requests === 1 ? route.abort() : route.continue());
  await watch(page);
  await expect.poll(() => page.evaluate(() => window.pair.observe().feeds.A?.state)).toBe('failed');
  await expect.poll(() => page.evaluate(() => window.pair.observe().feeds.B?.paused)).toBe(false);
  const before = await page.evaluate(() => {
    (window as any).retained = { a: window.pair.slots.A.current, b: window.pair.slots.B.current };
    window.pair.setMix({ overall: 70, balance: 25 });
    window.pair.swap();
    window.pair.moveFloating(0.25, 0.6);
    return window.pair.observe();
  });
  await page.locator('#retry-A').click();
  await playing(page);
  const after = await page.evaluate(() => window.pair.observe());
  expect(after.mix).toEqual(before.mix);
  expect(after.primary).toBe('B');
  expect(after.floating).toEqual(before.floating);
  expect(after.adjustmentValid).toBe(false);
  expect(await page.evaluate(() => {
    const retained = (window as any).retained;
    return window.pair.slots.A.current !== retained.a && retained.a.observe().state === 'disposed' &&
      window.pair.slots.B.current === retained.b && retained.b.video.isConnected;
  })).toBe(true);
  await expect.poll(() => page.evaluate(() => window.pair.observe().feeds.B!.positionMs!)).toBeGreaterThan(before.feeds.B!.positionMs!);
});

test('Retry restores a failed feed\'s position after the replacement player\'s own start seek (#939)', async ({ page }) => {
  await watch(page);
  await playing(page);
  await expect.poll(() => page.evaluate(() => window.pair.observe().feeds.A!.positionMs!), { timeout: 10000 }).toBeGreaterThan(3000);
  // The real player fails mid-play, as when Shaka reports a playback error.
  const failedAtMs = await page.evaluate(() => {
    const player = window.pair.slots.A.current as unknown as { player: { dispatchEvent(event: object): void }; video: HTMLVideoElement };
    player.player.dispatchEvent({ type: 'error' });
    return Math.round(player.video.currentTime * 1000);
  });
  await expect.poll(() => page.evaluate(() => window.pair.observe().feeds.A?.state)).toBe('failed');
  // The replacement is the ordinary BrowserPlayer, with no test-only wait for media data.
  expect(await page.evaluate(() => window.pair.retry('A'))).toBe('completed');
  const restored = await page.evaluate(() => window.pair.observe().feeds.A!);
  expect(restored.state).toBe('ready');
  expect(restored.positionMs!).toBeGreaterThan(failedAtMs - 1000);
  expect(restored.positionMs!).toBeLessThan(failedAtMs + 2000);
  await playing(page);
  expect(await page.evaluate(() => window.pair.observe().feeds.A!.positionMs!)).toBeGreaterThan(failedAtMs - 1000);
});

test('a Retry is not held by a Timing adjustment or a quality save, and replacing a held feed ends the adjustment', async ({ page }) => {
  await watch(page);
  await playing(page);
  // The adjustment's seeks settle only when feed A's player is replaced.
  const started = await page.evaluate(() => {
    const a = window.pair.slots.A.current as any, b = window.pair.slots.B.current as any, dispose = a.dispose.bind(a);
    const waiters: Array<() => void> = [];
    a.seekRelative = (_delta: bigint, _full: boolean, dispatched?: () => void) => {
      dispatched?.(); return new Promise(resolve => waiters.push(() => resolve('cancelled')));
    };
    b.seekRelative = (_delta: bigint, _full: boolean, dispatched?: () => void) => {
      dispatched?.(); return new Promise(resolve => waiters.push(() => resolve('completed')));
    };
    a.dispose = () => { for (const wake of waiters) wake(); return dispose(); };
    (window as any).advance = window.pair.advance('A', 1000);
    return window.pair.observe().busy;
  });
  expect(started).toBe(true);
  // The released hold's Play lands while the prepared replacement is still
  // seeking, as its restore can leave it; Play refuses a seeking feed (#1456).
  await page.evaluate(() => {
    const pair = window.pair as any, play = pair.play.bind(pair);
    pair.play = async (...args: unknown[]) => {
      delete pair.play;
      const until = performance.now() + 5000;
      while ((pair.preparing.A !== undefined || pair.slots.A.current?.observe().state !== 'ready') && performance.now() < until) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      const video = pair.slots.A.current.video as HTMLVideoElement;
      video.currentTime += 0.3;
      (window as any).releasedWhileSeeking = pair.preparing.A === undefined && pair.slots.A.current.observe().seeking === true;
      return play(...args);
    };
  });
  // Feed A fails while both feeds are held; its Retry runs at once.
  await page.evaluate(() => (window.pair.slots.A.current as any).player.dispatchEvent({ type: 'error' }));
  await expect.poll(() => page.evaluate(() => window.pair.observe().feeds.A?.state)).toBe('failed');
  await expect(page.locator('#retry-A')).toBeEnabled();
  const result = await page.evaluate(async () => ({ retry: await window.pair.retry('A'), advance: await (window as any).advance }));
  expect(result).toEqual({ retry: 'completed', advance: 'cancelled' });
  // The adjustment's hold is released and the pair plays on as requested.
  const after = await page.evaluate(() => window.pair.observe());
  expect(after.busy).toBe(false);
  expect(after.desiredPlaying).toBe(true);
  expect(after.adjustmentValid).toBe(false);
  await playing(page);
  expect(await page.evaluate(() => (window as any).releasedWhileSeeking)).toBe(true);
  // A quality save in progress does not hold a Retry either.
  await page.evaluate(() => {
    const store = (window.pair as any).store;
    store.save = () => new Promise(() => {});
    void window.pair.saveQualityDefault('A', 'video');
    (window.pair.slots.A.current as any).player.dispatchEvent({ type: 'error' });
  });
  await expect.poll(() => page.evaluate(() => window.pair.observe().feeds.A?.state)).toBe('failed');
  expect(await page.evaluate(() => window.pair.observe().savingQuality)).toBe(true);
  expect(await page.evaluate(() => window.pair.retry('A'))).toBe('completed');
  await playing(page);
});

test('common Back order and idle visibility do not change playback', async ({ page }) => {
  await watch(page);
  await playing(page);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.locator('#more-menu')).toBeHidden();
  await expect(page.locator('#dock')).toBeVisible();
  await page.getByRole('button', { name: 'Audio', exact: true }).click();
  await page.waitForTimeout(4100);
  await expect(page.locator('#dock')).toBeVisible();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.locator('#audio-panel')).toBeHidden();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.locator('#dock')).toBeHidden();
  expect((await page.evaluate(() => window.pair.observe())).desiredPlaying).toBe(true);
  // The next Back asks "Stop playback?" (#617).
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('dialog', { name: 'Stop playback?' }).getByRole('button', { name: 'Stop', exact: true }).click();
  await expect(page.locator('#picker')).toBeVisible();
  await expect(page.locator('video')).toHaveCount(0);
  await watch(page);
  await playing(page);
  await expect(page.locator('#dock')).toBeHidden({ timeout: 6500 });
});

test('Status Copy puts exactly the panel text shown at the click on the clipboard', async ({ page }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await watch(page);
  await playing(page);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Playback status' }).click();
  await expect(page.locator('#status-panel')).toBeVisible();
  // Playback rewrites the panel many times a second: record what it showed
  // as Copy was pressed, in the same task and before the copy handler runs.
  await page.evaluate(() => document.addEventListener('click', event => {
    if ((event.target as Element).id !== 'status-copy') return;
    document.body.dataset.shownAtCopy = document.getElementById('observations')!.textContent ?? '';
  }, { capture: true }));
  await page.getByRole('button', { name: 'Copy playback status' }).click();
  const shown = await page.evaluate(() => document.body.dataset.shownAtCopy);
  expect(shown).toMatch(/^Play requested; no synchronization lock\.\nRequested A relative to B: /);
  // Android's Copy adds the panel's note after its details.
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe(`${shown}\nRequested offsets are not measured synchronization. Live movement is limited to the available window.`);
  await expect(page.locator('#status-panel')).toBeVisible();
});

test('Stop during loading and background retirement refuse stale players and permit fresh Watch', async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/media/a/manifest.mpd', async (route) => { await gate; await route.abort(); });
  const requested = page.waitForRequest('**/media/a/manifest.mpd');
  await watch(page);
  await requested;
  await page.evaluate(() => { (window as any).retired = window.pair.slots.A.current; });
  await page.evaluate(() => window.pair.stop());
  release();
  await expect(page.locator('video')).toHaveCount(0);
  await page.unroute('**/media/a/manifest.mpd');
  await watch(page, 'b-dash', 'b-hls');
  await playing(page);
  expect(await page.evaluate(() => {
    const retired = (window as any).retired;
    retired.video.dispatchEvent(new Event('timeupdate'));
    return retired.observe().state;
  })).toBe('disposed');
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await expect.poll(() => page.evaluate(() => window.pair.observe().status)).toBe('background');
  await expect(page.locator('video')).toHaveCount(0);
});

test('uncertain retired-player cleanup stops the presentation and prevents replacement admission', async ({ page }) => {
  let requests = 0;
  await page.route('**/media/a/manifest.mpd', (route) => ++requests === 1 ? route.abort() : route.continue());
  await watch(page);
  await expect.poll(() => page.evaluate(() => window.pair.observe().feeds.A?.state)).toBe('failed');
  const result = await page.evaluate(async () => {
    const failed = window.pair.slots.A.current!;
    const dispose = failed.dispose.bind(failed);
    failed.dispose = async () => { await dispose(); throw new Error('Synthetic cleanup refusal'); };
    return window.pair.retry('A');
  });
  expect(result).toBe('failed');
  await expect.poll(() => page.evaluate(() => window.pair.observe().status)).toBe('cleanup-failed');
  await expect(page.locator('video')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Watch', exact: true })).toBeDisabled();
  expect(await page.evaluate(() => window.pair.watch())).toBe('unavailable');
});

test('a retired player whose cleanup is unconfirmed by the retry deadline stops the presentation', async ({ page }) => {
  await page.clock.install();
  await page.goto('pair.html');
  await expect(page.getByRole('status')).toHaveText('Timing core ready');
  let requests = 0;
  await page.route('**/media/a/manifest.mpd', (route) => ++requests === 1 ? route.abort() : route.continue());
  await watch(page);
  await expect.poll(() => page.evaluate(() => window.pair.observe().feeds.A?.state)).toBe('failed');
  await page.evaluate(() => {
    const failed = window.pair.slots.A.current!;
    failed.dispose = () => new Promise<void>(() => undefined);
    (window as any).retried = window.pair.retry('A');
  });
  await page.clock.fastForward(19_000);
  expect(await page.evaluate(() => window.pair.observe().status)).not.toBe('cleanup-failed');
  await page.clock.fastForward(1_000);
  expect(await page.evaluate(() => (window as any).retried)).toBe('failed');
  await expect.poll(() => page.evaluate(() => window.pair.observe().status)).toBe('cleanup-failed');
  await expect(page.getByRole('button', { name: 'Watch', exact: true })).toBeDisabled();
});
