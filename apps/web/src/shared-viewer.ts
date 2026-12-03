import shaka from 'shaka-player/dist/shaka-player.compiled';
import { type TimingCore } from './player';
import { viewerMediaKeys } from './viewer-media-keys';
import { PairFixture, SIDES, TIMING_STEPS, pairBounds, type Side } from './pair';
import { qualityTitle, observedQualityTitle, qualityExplanation, sameRequest } from './quality';
import { controlDockWidth, reservingPanel, viewerLayout, type ViewerLayout } from './viewer-layout';
import { ViewerHistory, type ViewerHistoryPanel } from './viewer-history';
import type { PairBootstrap } from './pair-bootstrap';
import { pairOffsetAction, pairOffsetView } from './pair-offset';
import { feedPane } from './feed-pane';
import { routeStatusLines } from './app-route-text';
import './pair-style.css';


// The route engine's view of each feed (by its source id): its route line in
// Status and its pane during a route switch; and the brief notice once a
// moved feed plays again ("Now using Tokyo 2").
export interface SharedViewerRoutes {
  view(id: string | undefined): { status?: string; pane?: string };
  notice(): string | undefined;
}
export interface SharedViewerOptions extends PairBootstrap {
  picker?: boolean;
  routes?: SharedViewerRoutes;
  onStopped?(cleanupConfirmed: boolean, failed: boolean): void;
}
export interface SharedViewer {
  readonly pair: PairFixture;
  readonly ready: Promise<void>;
  watch(selection: Readonly<Record<Side, string | undefined>>): Promise<void>;
  stop(background?: boolean): Promise<void>;
  dispose(): void;
}
let corePromise: Promise<TimingCore> | undefined;
function loadCore(): Promise<TimingCore> {
  return corePromise ??= (async () => {
    const core: TimingCore = await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
    await core.default(); shaka.polyfill.installAll();
    if (!shaka.Player.isBrowserSupported()) throw new Error('Browser media support is unavailable.');
    return core;
  })();
}

export async function mountSharedViewer(bootstrap: SharedViewerOptions): Promise<SharedViewer> {
  const core = await loadCore(), fixtures = bootstrap.sources;
  const events = new AbortController(), generated: HTMLElement[] = [];
  const handlers = ['onclick', 'onchange', 'oninput', 'onpointerdown', 'onpointermove', 'onpointerup', 'onpointercancel', 'onlostpointercapture'] as const;
  const touched = new Map<HTMLElement, Map<string, unknown>>();
  const element = <T extends HTMLElement>(id: string): T => {
    const value = document.getElementById(id) as T;
    if (!value) throw new Error('Viewer controls unavailable.');
    if (!touched.has(value)) touched.set(value, new Map(handlers.map(key => [key, value[key]])));
    return value;
  };
  let disposed = false, failed = false, stopped = false, stopping: Promise<void> | undefined;
  let readyResolve!: () => void, readyReject!: (reason: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  void ready.catch(() => {});
  let controls = true;
  let panel: ViewerHistoryPanel | undefined;
  let menu = false;
  let idle: number | undefined;
  let repeat: number | undefined;
  let held: number | undefined;
  let repeatOwner: { button: HTMLButtonElement; pointerId: number; repeated: boolean } | undefined;
  const suppressedClicks = new WeakSet<HTMLButtonElement>();
  const resetGestures = new Set<() => void>();
  let renderedRevision: number | undefined;
  let renderedPlaying = false;
  let pair: PairFixture;
  let navigation: ViewerHistory | undefined;
  const stage = element('stage');
  let measuredLayout: ViewerLayout | undefined;
  const landscape = () => window.innerWidth > window.innerHeight;
  const clearIdle = () => { clearTimeout(idle); idle = undefined; };
  const stopRepeat = (cancelled = true, pointerId?: number) => {
    if (pointerId !== undefined && repeatOwner?.pointerId !== pointerId) return;
    clearTimeout(held); clearInterval(repeat); held = repeat = undefined;
    if (repeatOwner && (cancelled || repeatOwner.repeated)) suppressedClicks.add(repeatOwner.button);
    repeatOwner = undefined;
  };
  const resetPointers = () => { stopRepeat(); for (const reset of resetGestures) reset(); };
  // The viewer keeps the screen on while it is open, also while every feed
  // waits for its show (#587), where the browser allows a screen wake lock.
  // The browser releases it when the page is hidden; a refusal is not retried
  // until the page is shown again.
  let wakeLock: WakeLockSentinel | undefined, wakeRequested = false, wakeRefused = false, wakeWanted = false;
  const keepAwake = (wanted: boolean) => {
    wakeWanted = wanted;
    if (!wanted) { const lock = wakeLock; wakeLock = undefined; void lock?.release().catch(() => {}); return; }
    if (wakeLock && !wakeLock.released || wakeRequested || wakeRefused || document.visibilityState !== 'visible' ||
        typeof navigator.wakeLock?.request !== 'function') return;
    wakeRequested = true;
    navigator.wakeLock.request('screen').then(lock => {
      wakeRequested = false;
      if (wakeWanted && !disposed) wakeLock = lock; else void lock.release().catch(() => {});
    }, () => { wakeRequested = false; wakeRefused = true; });
  };

  const layout = () => {
    if (!pair) return;
    const state = pair.observe();
    if (state.mode !== 'viewer' || renderedRevision !== pair.revision) resetPointers();
    renderedRevision = pair.revision;
    if (state.mode !== 'viewer') return;
    const viewer = element('viewer'), dock = element('dock'), body = element('panel-body');
    const usableTop = viewer.getBoundingClientRect().top + window.scrollY;
    viewer.style.height = `${Math.max(0, window.innerHeight - usableTop)}px`;
    const { width, height } = viewer.getBoundingClientRect();
    dock.style.width = `${controlDockWidth(width, landscape(), panel !== undefined)}px`;
    // Lifting the cap to measure leaves nothing to scroll, which resets the
    // panel's scroll. This runs on every render during playback, so a reader
    // further down a panel such as Status was thrown back to the top.
    const scrollTop = body.scrollTop;
    body.style.maxHeight = 'none';
    const toolbarHeight = dock.querySelector('nav')!.getBoundingClientRect().height;
    dock.style.setProperty('--toolbar-height', `${toolbarHeight}px`);
    const next = viewerLayout(width, height, landscape(), panel !== undefined, controls, state.fitVideo,
      toolbarHeight, body.getBoundingClientRect().height, reservingPanel(panel));
    body.style.maxHeight = `${next.bodyCap}px`;
    body.scrollTop = scrollTop;
    if (measuredLayout && [next.stage.width, next.stage.height, next.floatingRight, next.floatingBottom].some((value, i) =>
      value !== [measuredLayout!.stage.width, measuredLayout!.stage.height, measuredLayout!.floatingRight, measuredLayout!.floatingBottom][i])) resetPointers();
    measuredLayout = next;
    stage.style.width = `${next.stage.width}px`; stage.style.height = `${next.stage.height}px`;
    dock.dataset.position = next.sideDock ? 'side' : 'bottom';
    const aspect = (side: Side) => {
      const feed = state.feeds[side];
      return feed && feed.width > 0 && feed.height > 0 ? feed.width / feed.height : 16 / 9;
    };
    const bounds = pairBounds(next.stage.width, next.stage.height, landscape(), state.primary,
      state.floating, aspect('A'), aspect('B'), next.floatingRight, next.floatingBottom);
    // A single feed fills the stage in every orientation; its empty slot has no pane.
    if (!pair.paired) for (const side of SIDES) bounds[side] = { left: 0, top: 0, width: next.stage.width, height: next.stage.height };
    for (const side of SIDES) {
      const pane = element(`pane-${side}`), rect = bounds[side];
      Object.assign(pane.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`,
        height: `${rect.height}px`, zIndex: landscape() && side !== state.primary ? '1' : '0' });
    }
  };

  const renderPresentation = () => {
    const state = pair.observe();
    if (renderedPlaying && !state.desiredPlaying) controls = true;
    renderedPlaying = state.desiredPlaying;
    navigation?.update({ mode: state.mode, presentation: pair.revision, controls, panel, menu });
    keepAwake(state.mode === 'viewer');
    element('picker').hidden = bootstrap.picker === false || state.mode !== 'sources';
    element('viewer').hidden = state.mode !== 'viewer';
    if (bootstrap.picker !== false) {
      element<HTMLButtonElement>('watch').disabled = !state.watchAllowed || navigation?.pending === true;
      for (const source of fixtures) for (const side of SIDES) {
        element<HTMLInputElement>(`source-${side}-${source.id}`).checked = state.selected[side] === source.id;
      }
    }
    element('dock').hidden = !controls;
    element('audio-panel').hidden = panel !== 'audio';
    element('timing-panel').hidden = panel !== 'timing';
    element('status-panel').hidden = panel !== 'status';
    element('quality-panel').hidden = panel !== 'quality';
    element('panel-body').hidden = panel === undefined;
    element('panel-title').textContent = panel ? `${{ audio: 'Audio', timing: 'Timing', status: 'Status', quality: 'Quality' }[panel]} controls` : '';
    // Fit applies only to a panel that keeps its own space.
    element('fit-video').hidden = !reservingPanel(panel);
    element('fit-video').textContent = `Fit video: ${state.fitVideo ? 'on' : 'off'}`;
    element('fit-video').setAttribute('aria-pressed', String(state.fitVideo));
    element('more-menu').hidden = !menu;
    // Pair-only controls are absent for a single feed, as in NativePairViewer:
    // Timing, the A ↔ B mix, Centre mix, the other slot's mute and Swap.
    const paired = state.mode !== 'viewer' || pair.paired;
    element('timing').hidden = !paired;
    element('dock').querySelector('nav')!.style.gridTemplateColumns = paired ? '' : 'repeat(5, minmax(48px, 1fr))';
    for (const id of ['toward-A', 'centre', 'toward-B', 'swap']) element(id).hidden = !paired;
    element('balance').closest('label')!.hidden = !paired;
    element('transport').textContent = state.desiredPlaying ? 'Pause' : 'Play';
    element<HTMLButtonElement>('transport').disabled = state.busy;
    element<HTMLInputElement>('overall').value = String(state.mix.overall);
    element<HTMLInputElement>('balance').value = String(state.mix.balance);
    for (const side of SIDES) {
      const feed = state.feeds[side], shown = paired || state.selected[side] !== undefined;
      element(`pane-${side}`).hidden = !shown;
      element(`mute-${side}`).hidden = !shown;
      for (const kind of ['video', 'audio'] as const) element(`quality-${side}-${kind}`).closest('fieldset')!.hidden = !shown;
      const label = fixtures.find((source) => source.id === state.selected[side])?.label ?? side;
      element(`chip-${side}`).textContent = `${side} · ${label}`;
      // Android's feed message and recovery action (#971); the action names its feed.
      const view = feedPane({ ready: feed?.state === 'ready', failed: feed?.state === 'failed' || state.results[side] === 'failed',
        retrying: state.retrying[side], busy: state.busy, failure: state.feedFailures[side], waiting: state.waiting[side],
        notAiringCheckedAt: state.notAiringCheckedAt[side], route: bootstrap.routes?.view(state.selected[side]).pane }, Date.now());
      element(`message-${side}`).hidden = view.hidden;
      element(`message-${side}`).querySelector('span')!.textContent = view.text;
      const recovery = element<HTMLButtonElement>(`retry-${side}`);
      recovery.hidden = !view.action;
      recovery.textContent = view.action?.label ?? '';
      if (view.action) recovery.setAttribute('aria-label', `${side} · ${label} · ${view.action.label}`);
      else recovery.removeAttribute('aria-label');
      recovery.disabled = !view.action?.enabled;
      const muted = side === 'A' ? state.mix.muteA : state.mix.muteB;
      element(`mute-${side}`).textContent = `${muted ? 'Unmute' : 'Mute'} ${side}`;
      element(`mute-${side}`).setAttribute('aria-pressed', String(muted));
      for (const button of element(`advance-${side}`).querySelectorAll('button')) {
        button.disabled = state.busy || state.savingQuality || !SIDES.every((candidate) => state.feeds[candidate]?.state === 'ready');
      }
      for (const kind of ['video', 'audio'] as const) {
        const field = `quality-${side}-${kind}`, read = pair.readQuality(side, kind), control = feed?.quality[kind];
        const select = element<HTMLSelectElement>(field);
        const options = control?.options ?? [];
        const signature = JSON.stringify([read.streamDefault, options]);
        if (select.dataset.options !== signature) {
          select.replaceChildren(new Option(`Use stream default (${qualityTitle(read.streamDefault)})`, 'inherit'),
            new Option('Auto for this feed', 'auto'), ...options.map((option, index) => new Option(qualityTitle(option), String(index))));
          select.dataset.options = signature;
        }
        const index = read.feedOverride ? options.findIndex(option => sameRequest(option, read.feedOverride!)) : -1;
        if (read.feedOverride && index < 0) {
          let unavailable = select.querySelector('option[value="unavailable"]');
          if (!unavailable) { unavailable = new Option(`Unavailable request · ${qualityTitle(read.feedOverride)}`, 'unavailable'); select.append(unavailable); }
        } else select.querySelector('option[value="unavailable"]')?.remove();
        select.value = read.feedOverride === undefined ? 'inherit' : read.feedOverride === null ? 'auto' : index < 0 ? 'unavailable' : String(index);
        const title = kind === 'video' ? 'Video' : 'Audio';
        select.setAttribute('aria-label', `${side} · ${label} ${title} quality`);
        const observed = feed?.playheadFormats[kind];
        element(`${field}-readback`).textContent = `${read.scope} · requested: ${qualityTitle(read.effective)}\n` +
          `Observed ${title} (buffered at playhead): ${observedQualityTitle(observed)}`;
        const refused = state.qualityApplication[side] && state.qualityApplication[side] !== 'completed';
        element(`${field}-capability`).textContent = (control ? qualityExplanation(control) : 'Waiting for this feed’s supported tracks; no quality change confirmed') + '. ' +
          (options.length <= 1 ? 'No separate quality alternatives exposed; bundled tracks may be coupled.' :
            'Supported alternatives in the current content group; independent audio/video changes are not guaranteed.') +
          (control?.omitted ? ` ${control.omitted} additional options omitted.` : '') +
          (refused ? ' Quality request refused; actual playback is shown separately.' : '');
        const enabled = !state.busy && !state.savingQuality && state.qualityStore === 'ready';
        select.disabled = !enabled;
        element<HTMLButtonElement>(`${field}-save`).disabled = !enabled;
        element<HTMLButtonElement>(`${field}-reset`).disabled = !enabled;
      }
    }
    element('adjustment').textContent = `${state.adjustmentValid ? 'Requested adjustment' : 'Timing anchor invalid after recovery'}: ${state.requestedAdjustmentMs} ms · not measured synchronization.`;
    renderOffset(state);
    renderRoutes(state);
    element('observations').textContent = JSON.stringify(state, null, 2);
    element('pair-result').textContent = state.qualityStore === 'loading' ? 'Reading saved quality defaults…' :
      state.qualityStore === 'failed' ? 'Saved quality defaults could not be read. Nothing was replaced. Close and reopen to retry.' :
        state.mode === 'sources' && state.status === 'stopped' ? 'Timing core ready' : state.status;
    if (navigation?.unavailable && state.status !== 'cleanup-failed') {
      element('pair-result').textContent = 'Navigation could not be prepared. Reload this page to retry.';
    }
    element('quality-message').textContent = state.savingQuality ? 'Saving stream quality…' :
      state.qualityMessage === 'save-failed' ? 'Stream quality could not be saved. Saved preferences were not replaced.' :
        state.qualityMessage === 'read-failed' ? 'Saved quality defaults could not be read. Nothing was replaced.' : '';
    if (state.qualityMessage?.endsWith('-saved')) element('quality-message').textContent =
      `Stream ${state.qualityMessage.startsWith('video') ? 'video' : 'audio'} default saved. Feed overrides stay in this session.`;
    if (state.qualityMessage?.endsWith('-reset')) element('quality-message').textContent =
      `Stream ${state.qualityMessage.startsWith('video') ? 'video' : 'audio'} default reset to Auto. Feed overrides stay in this session.`;
    if (!controls || panel || menu || !state.desiredPlaying || state.mode !== 'viewer') clearIdle();
    else if (idle === undefined) idle = window.setTimeout(() => { idle = undefined; hide(); }, 4000);
    layout();
  };

  // Status's per-feed route lines and the viewer's brief route notice, in
  // elements added beside the viewer's own while routes are reported.
  const routeElement = (id: string, tag: string, parent: () => HTMLElement, before?: () => HTMLElement) => {
    let value = document.getElementById(id);
    if (!value) {
      value = document.createElement(tag); value.id = id; generated.push(value);
      if (before) parent().insertBefore(value, before()); else parent().append(value);
    }
    return value;
  };
  const routeLines = (state: ReturnType<PairFixture['observe']>) => !bootstrap.routes ? '' : routeStatusLines(SIDES
    .filter(side => state.selected[side] !== undefined).map(side => [side, bootstrap.routes!.view(state.selected[side]).status]));
  const renderRoutes = (state: ReturnType<PairFixture['observe']>) => {
    if (!bootstrap.routes) return;
    const lines = routeElement('route-status', 'pre', () => element('status-panel'), () => element('observations'));
    lines.textContent = routeLines(state); lines.hidden = !lines.textContent;
    const notice = routeElement('route-notice', 'p', () => element('stage'));
    notice.setAttribute('role', 'status'); notice.className = 'route-notice';
    notice.textContent = state.mode === 'viewer' ? bootstrap.routes.notice() ?? '' : ''; notice.hidden = !notice.textContent;
  };

  const render = () => {
    if (disposed) return;
    try {
      renderPresentation();
      const state = pair.observe();
      mediaKeys.sync(state);
      if (state.qualityStore === 'ready') readyResolve();
      else if (state.qualityStore === 'failed') readyReject(new Error('Quality defaults unavailable.'));
    } catch (error) {
      if (bootstrap.picker !== false) throw error;
      failed = true; void sources().catch(() => {});
    }
  };
  const reveal = () => { controls = true; clearIdle(); render(); };
  const hide = () => { stopRepeat(); clearIdle(); controls = false; panel = undefined; menu = false; render(); };
  const toggle = (name: typeof panel) => {
    if (name === 'timing' && !pair.paired) return;
    stopRepeat(); menu = false; panel = panel === name ? undefined : name;
    element('panel-body').scrollTop = 0; reveal();
  };
  const sources = (background = false): Promise<void> => {
    if (bootstrap.picker !== false) {
      stopRepeat(); clearIdle(); panel = undefined; menu = false; controls = true;
      return pair.stop(background);
    }
    if (!stopping) stopping = Promise.resolve().then(async () => {
      stopRepeat(); clearIdle(); panel = undefined; menu = false; controls = true;
      try {
        await pair.stop(background);
        if (!pair.cleanupConfirmed) throw new Error('Viewer cleanup unconfirmed.');
      } catch {
        failed = true; stopped = true; bootstrap.onStopped?.(false, true);
        throw new Error('Viewer cleanup unconfirmed.');
      }
      stopped = true; bootstrap.onStopped?.(true, failed);
    });
    return stopping;
  };
  const back = () => { stopRepeat(); navigation?.back(); };

  for (const side of SIDES) for (const kind of ['video', 'audio'] as const) {
    const id = `quality-${side}-${kind}`, field = document.createElement('fieldset'), legend = document.createElement('legend');
    legend.textContent = `${side} · ${kind === 'video' ? 'Video' : 'Audio'}`;
    const select = document.createElement('select'); select.id = id;
    select.onchange = () => {
      const option = pair.observe().feeds[side]?.quality[kind].options[Number(select.value)];
      if (select.value === 'inherit' || select.value === 'auto' || option) {
        pair.setQualityOverride(side, kind, select.value === 'inherit' ? undefined : select.value === 'auto' ? null : option);
      }
      reveal();
    };
    const readback = document.createElement('p'); readback.id = `${id}-readback`;
    const capability = document.createElement('p'); capability.id = `${id}-capability`;
    const save = document.createElement('button'); save.id = `${id}-save`; save.textContent = 'Save stream default';
    save.setAttribute('aria-label', `Save ${side} ${kind} preference as stream default`);
    save.onclick = () => { void pair.saveQualityDefault(side, kind); reveal(); };
    const reset = document.createElement('button'); reset.id = `${id}-reset`; reset.textContent = 'Reset stream default';
    reset.setAttribute('aria-label', `Reset ${side} stream ${kind} default to Auto; retain feed override`);
    reset.onclick = () => { void pair.saveQualityDefault(side, kind, true); reveal(); };
    generated.push(field); field.append(legend, select, readback, capability, save, reset); element('quality-fields').append(field);
  }
  // Remembered pair offset (#897): Android's Offset control and its readback.
  const offsetToggle = document.createElement('button'), offsetReadback = document.createElement('p');
  offsetToggle.id = 'pair-offset'; offsetReadback.id = 'pair-offset-readback'; offsetToggle.hidden = offsetReadback.hidden = true;
  offsetReadback.style.whiteSpace = 'pre-line';
  offsetToggle.onclick = () => {
    const value = pair.observe().pairOffset, enabled = value && pairOffsetAction(value);
    if (enabled !== undefined) void pair.setOffsetEnabled(enabled);
    reveal();
  };
  generated.push(offsetToggle, offsetReadback); element('timing-panel').append(offsetToggle, offsetReadback);
  const renderOffset = (state: ReturnType<PairFixture['observe']>) => {
    const value = state.pairOffset;
    offsetToggle.hidden = offsetReadback.hidden = !value;
    if (!value) return;
    const view = pairOffsetView(value), [a, b] = SIDES.map(side => fixtures.find(source => source.id === state.selected[side])?.label ?? side);
    offsetToggle.textContent = view.toggle;
    offsetToggle.setAttribute('aria-pressed', String(view.on));
    offsetToggle.setAttribute('aria-label', `Pair offset for ${a} and ${b}: ${view.toggle}`);
    offsetToggle.setAttribute('aria-description', view.stateDescription);
    offsetToggle.disabled = state.busy || pairOffsetAction(value) === undefined ||
      !SIDES.every(side => state.feeds[side]?.state === 'ready');
    offsetReadback.textContent = view.text;
  };
  pair = new PairFixture(core, { A: element('mount-A'), B: element('mount-B') }, fixtures, render,
    bootstrap.qualityStore, bootstrap.factory, bootstrap.lifecycle, bootstrap.pairOffsets);
  if (bootstrap.picker !== false) for (const source of fixtures) {
    const row = document.createElement('tr'), name = document.createElement('th');
    name.scope = 'row'; name.textContent = source.label; row.append(name);
    for (const side of SIDES) {
      const cell = document.createElement('td'), label = document.createElement('label');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox'; checkbox.id = `source-${side}-${source.id}`;
      checkbox.setAttribute('aria-label', `${source.label} as ${side}`);
      checkbox.onchange = () => { pair.assign(side, checkbox.checked ? source.id : ''); };
      label.append(checkbox); cell.append(label); row.append(cell);
    }
    generated.push(row); element('source-list').append(row);
  }
  for (const side of SIDES) {
    element(`retry-${side}`).onclick = () => { reveal(); void pair.recover(side); };
    element(`mute-${side}`).onclick = () => {
      const mix = pair.observe().mix;
      pair.setMix(side === 'A' ? { muteA: !mix.muteA } : { muteB: !mix.muteB }); reveal();
    };
    for (const step of TIMING_STEPS) {
      const button = document.createElement('button');
      button.textContent = `${step / 1000} s`;
      button.setAttribute('aria-label', `Advance ${side} by ${step / 1000} seconds relative to ${side === 'A' ? 'B' : 'A'}`);
      button.onclick = () => { reveal(); void pair.advance(side, step); };
      generated.push(button); element(`advance-${side}`).append(button);
    }
  }
  if (bootstrap.picker !== false) element('watch').onclick = () => { controls = true; panel = undefined; menu = false; void pair.watch(); };
  element('sources').onclick = () => { void navigation?.sources(); };
  if (bootstrap.picker !== false) element('back').onclick = () => { void back(); };
  element('transport').onclick = () => { if (pair.observe().desiredPlaying) pair.pause(); else void pair.play(); reveal(); };
  // Media keys use the same transport (viewer-media-keys.ts).
  const mediaKeys = viewerMediaKeys(pair);
  element('audio').onclick = () => toggle('audio');
  element('timing').onclick = () => toggle('timing');
  element('more').onclick = () => { stopRepeat(); menu = !menu; reveal(); };
  element('hide').onclick = hide;
  element('swap').onclick = () => { menu = false; pair.swap(); reveal(); };
  element('status').onclick = () => { menu = false; toggle('status'); };
  element('quality').onclick = () => { menu = false; toggle('quality'); };
  element('panel-back').onclick = () => { toggle(panel); };
  element('fit-video').onclick = () => { pair.toggleFitVideo(); reveal(); };
  // Copies exactly what the Status panel shows, which already excludes URLs
  // and tokens. TV implementations have no Copy button (#908).
  element('status-copy').onclick = () => {
    const lines = pair ? routeLines(pair.observe()) : '';
    void navigator.clipboard?.writeText((lines ? lines + '\n' : '') + (element('observations').textContent ?? '')).catch(() => {});
    reveal();
  };
  element('centre').onclick = () => { pair.setMix({ balance: 50 }); reveal(); };
  for (const key of ['overall', 'balance'] as const) {
    element<HTMLInputElement>(key).oninput = () => { pair.setMix({ [key]: Number(element<HTMLInputElement>(key).value) }); reveal(); };
  }
  for (const [id, delta] of [['toward-A', -1], ['toward-B', 1]] as const) {
    const button = element<HTMLButtonElement>(id);
    const nudge = () => { pair.setMix({ balance: Math.max(0, Math.min(100, pair.observe().mix.balance + delta)) }); reveal(); };
    button.onclick = (event) => {
      const suppressed = suppressedClicks.delete(button);
      if (!suppressed || event.detail === 0) nudge();
    };
    button.onpointerdown = (event) => {
      if (!event.isPrimary || event.button !== 0) return;
      stopRepeat(); suppressedClicks.delete(button);
      const owner = { button, pointerId: event.pointerId, repeated: false };
      repeatOwner = owner;
      held = window.setTimeout(() => {
        if (repeatOwner !== owner) return;
        owner.repeated = true; nudge(); repeat = window.setInterval(nudge, 150);
      }, 500);
    };
    button.onpointerup = (event) => stopRepeat(false, event.pointerId);
    for (const event of ['pointercancel', 'pointerleave', 'lostpointercapture']) {
      button.addEventListener(event, (event) => stopRepeat(true, (event as PointerEvent).pointerId), { signal: events.signal });
    }
  }

  for (const side of SIDES) {
    const pane = element(`pane-${side}`);
    let gesture: { pointerId: number; revision: number; a: unknown; b: unknown; primary: Side; landscape: boolean;
      x: number; y: number; left: number; top: number; moving: boolean } | undefined;
    const reset = () => {
      const old = gesture; gesture = undefined;
      if (old && pane.hasPointerCapture(old.pointerId)) pane.releasePointerCapture(old.pointerId);
    };
    resetGestures.add(reset);
    const current = (event: PointerEvent) => {
      if (!gesture || event.pointerId !== gesture.pointerId) return false;
      const state = pair.observe();
      if (state.mode !== 'viewer' || gesture.revision !== pair.revision || gesture.a !== pair.slots.A.current ||
          gesture.b !== pair.slots.B.current || gesture.primary !== state.primary || gesture.landscape !== landscape()) {
        reset(); return false;
      }
      return true;
    };
    pane.onpointerdown = (event) => {
      if (!event.isPrimary || event.button !== 0 || gesture || pair.observe().mode !== 'viewer' ||
          (event.target as HTMLElement).closest('button')) return;
      const box = pane.getBoundingClientRect(), area = stage.getBoundingClientRect();
      gesture = { pointerId: event.pointerId, revision: pair.revision, a: pair.slots.A.current, b: pair.slots.B.current,
        primary: pair.observe().primary, landscape: landscape(),
        x: event.clientX, y: event.clientY, left: box.left - area.left, top: box.top - area.top, moving: false };
      try { pane.setPointerCapture(event.pointerId); } catch { reset(); }
    };
    pane.onpointermove = (event) => {
      if (!current(event) || !gesture || !event.isPrimary) return;
      const dx = event.clientX - gesture.x, dy = event.clientY - gesture.y;
      if (Math.hypot(dx, dy) > 8) gesture.moving = true;
      if (!gesture.moving || !landscape() || !pair.paired || side === pair.observe().primary) return;
      const size = pane.getBoundingClientRect();
      const tx = (measuredLayout?.floatingRight ?? stage.clientWidth) - size.width;
      const ty = (measuredLayout?.floatingBottom ?? stage.clientHeight) - size.height;
      pair.moveFloating(tx > 0 ? (gesture.left + dx) / tx : 0, ty > 0 ? (gesture.top + dy) / ty : 0);
    };
    pane.onpointerup = (event) => {
      if (!current(event) || !gesture) return;
      const tap = !gesture.moving && event.isPrimary && event.button === 0;
      reset();
      if (tap) {
        if (landscape() && pair.paired && side !== pair.observe().primary) { pair.swap(); reveal(); }
        else if (controls) hide(); else reveal();
      }
    };
    pane.onpointercancel = pane.onlostpointercapture = (event) => {
      if (gesture?.pointerId === event.pointerId) reset();
    };
  }
  stage.onclick = (event) => { if (event.target === stage) { if (controls) hide(); else reveal(); } };
  window.addEventListener('keydown', (event) => { if (event.key === 'Escape') { event.preventDefault(); void back(); } }, { signal: events.signal });
  window.addEventListener('blur', resetPointers, { signal: events.signal });
  const retirePage = () => { resetPointers(); clearIdle(); navigation?.suspend(); };
  window.addEventListener('pagehide', retirePage, { signal: events.signal });
  window.addEventListener('pageshow', () => { navigation?.resume(); }, { signal: events.signal });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') retirePage();
    else { wakeRefused = false; navigation?.resume(); if (!disposed) keepAwake(pair.observe().mode === 'viewer'); }
  }, { signal: events.signal });
  const resize = new ResizeObserver(layout);
  resize.observe(element('viewer')); resize.observe(element('panel-body')); resize.observe(element('dock').querySelector('nav')!);
  resize.observe(document.querySelector('.diagnostic')!);
  window.addEventListener('resize', layout, { signal: events.signal });
  navigation = new ViewerHistory({
    apply: (layer) => {
      resetPointers(); clearIdle();
      if (panel !== layer.panel) element('panel-body').scrollTop = 0;
      controls = layer.controls; panel = layer.panel; menu = layer.menu;
      render();
    },
    stop: sources,
    changed: () => { if (navigation) render(); },
  });
  render();

  return {
    pair, ready,
    async watch(selection) {
      await ready;
      if (disposed || stopping) throw new Error('Viewer unavailable.');
      if (pair.assign('A', selection.A ?? '') !== 'completed' || pair.assign('B', selection.B ?? '') !== 'completed')
        throw new Error('Viewer selection unavailable.');
      const result = await pair.watch();
      if (result === 'unavailable' || result === 'invalid') throw new Error('Viewer unavailable.');
    },
    stop: sources,
    dispose() {
      if (disposed) return;
      if (!stopped) throw new Error('Viewer still owns playback.');
      disposed = true; keepAwake(false); resetPointers(); clearIdle(); events.abort(); resize.disconnect(); navigation?.dispose();
      pair.release();
      for (const [value, previous] of touched) for (const [key, handler] of previous) Reflect.set(value, key, handler);
      for (const value of generated) value.remove();
      mediaKeys.dispose();
      element('viewer').hidden = true;
    },
  };
}
