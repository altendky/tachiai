import shaka from 'shaka-player/dist/shaka-player.compiled';
import { type CommandResult, type TimingCore } from './player';
import { viewerMediaKeys } from './viewer-media-keys';
import { PairFixture, SIDES, pairBounds, type MarkView, type PairObservation, type Side } from './pair';
import { coreControl, coreRequest, coreTrack, type QualityKind } from './quality';
import { panelSpace, viewerNoticePlace, viewerOverlayPlan, viewerPaneInsets, viewerSheetCap, viewerSheetWidth, viewerSideSheet,
  type ViewerOverlayPlan } from './viewer-layout';
import { ViewerHistory, type ViewerHistoryPanel } from './viewer-history';
import type { PairBootstrap } from './pair-bootstrap';
import { pairOffsetView } from './pair-offset';
import { feedPane, type FeedPaneRoute } from './feed-pane';
import { MARK_HOLDING, TIMING_HOLDING, ViewerStatusNotices,
  markStatus, pauseStatus, playStatus, qualityDetails, statusText, timingStatus } from './viewer-status';
import { coreSide, mediaKey, moved, remoteKey, webSide } from './viewer-transport';
import { renderText, type Text as CoreText } from './core-text';
import type { PairMove, TransportTarget } from './pair';
import type { ScrubPreviewImage, ViewerScrubPreviews } from './scrub-previews';
import type { QualityMessage, SkipHoldRefusal, ViewerControl, ViewerControls, ViewerControlsFeed, ViewerLine, PickerLine, ViewerStatus, ViewerTapState,
  ViewerTransportAction, ViewerTransportEvent, ViewerTransportMode, ViewerTransportState,
  ViewerScrubEvent, ViewerScrubState, ViewerTransportBar, ViewerTransportTarget } from '../../../build/core/web/tachiai_core_web.js';
import './pair-style.css';


// A feed's route run (by its source id): its pane notice during a route
// switch, the switch moving it and its automatic retry burst. Its Status line
// comes through routeName, and its brief notice ("Now using Tokyo 2")
// through announce.
export interface SharedViewerRoutes {
  pane(id: string | undefined): FeedPaneRoute | undefined;
}
export interface SharedViewerOptions extends PairBootstrap {
  picker?: boolean;
  // A selected feed's current route for Status (#732): its name, or the route
  // engine's line while it is tried or switched; none omits its line.
  routeName?(sourceId: string): string | undefined;
  routes?: SharedViewerRoutes;
  // The feeds' scrub previews (#673); none shows no preview.
  scrubPreviews?: ViewerScrubPreviews;
  onStopped?(cleanupConfirmed: boolean, failed: boolean): void;
}
export interface SharedViewer {
  readonly pair: PairFixture;
  readonly ready: Promise<void>;
  watch(selection: Readonly<Record<Side, string | undefined>>): Promise<void>;
  stop(background?: boolean): Promise<void>;
  // An owner announcement (Android's announce), such as "Now using Tokyo 2":
  // a brief notice that stays first while it is shown.
  announce(message: string): void;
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

// The Status panel shows plain text. Tests read the mounted viewer's closed
// observation here instead; no control or page shows it.
let mounted: PairFixture | undefined;
export const mountedViewerObservation = (): PairObservation | undefined => mounted?.observe();

// Keys that reveal the hidden overlay without acting, as Android's remote
// keys: the arrows and Select (Enter). The first press is consumed.
const REVEAL_KEYS = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Enter']);

export async function mountSharedViewer(bootstrap: SharedViewerOptions): Promise<SharedViewer> {
  const core = await loadCore(), fixtures = bootstrap.sources;
  // The viewer's timings and distances (#1376). The hold, double tap and
  // slop stand in for Android's system long-press, double-tap and touch slop.
  const interaction = core.viewerInteraction();
  const events = new AbortController(), generated: HTMLElement[] = [];
  const handlers = ['onclick', 'onchange', 'oninput', 'onpointerdown', 'onpointermove', 'onpointerup', 'onpointercancel', 'onlostpointercapture', 'oncancel', 'onclose'] as const;
  const touched = new Map<HTMLElement, Map<string, unknown>>();
  const element = <T extends HTMLElement>(id: string): T => {
    const value = document.getElementById(id) as T;
    if (!value) throw new Error('Viewer controls unavailable.');
    if (!touched.has(value)) touched.set(value, new Map(handlers.map(key => [key, value[key as keyof HTMLElement]])));
    return value;
  };
  let disposed = false, failed = false, stopped = false, stopping: Promise<void> | undefined;
  let readyResolve!: () => void, readyReject!: (reason: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  void ready.catch(() => {});
  let controls = true;
  let panel: ViewerHistoryPanel | undefined;
  let menu = false;
  // "Stop playback?" is open (#617).
  let confirming = false;
  // ⋯ More's layout choice for this viewer session. The viewer opens in the
  // landscape / PiP layout whatever the window's shape, as Android's phone
  // viewer does (user decision, 2026-12-03).
  let layoutOverride: boolean | undefined;
  let idle: number | undefined;
  let repeat: number | undefined;
  let held: number | undefined;
  let repeatOwner: { button: HTMLButtonElement; pointerId: number; repeated: boolean } | undefined;
  const suppressedClicks = new WeakSet<HTMLButtonElement>();
  const resetGestures = new Set<() => void>();
  let renderedRevision: number | undefined;
  let renderedPlaying = false;
  // The Watch whose viewer is shown; a new one starts its own status and notices.
  let openedRevision: number | undefined;
  let pair: PairFixture;
  let navigation: ViewerHistory | undefined;
  const stage = element('stage'), dock = element('dock'), dialog = element<HTMLDialogElement>('stop-dialog');
  const transport = element<HTMLButtonElement>('transport');
  let measuredLayout: ViewerOverlayPlan | undefined;
  // Bar heights while the overlay is hidden, where it would appear.
  let barHeights = { top: 0, bottom: 0 };
  // The pair's status in Android's words, for Status and its notices. It
  // follows the transport's controller (the core's mode, UX-027): a change
  // of mode, as a feed becomes ready or unavailable, and Play the viewer ran
  // itself as a feed joined each set it, as on Android.
  let playbackStatus: ViewerStatus = { kind: 'noPlayableFeeds' };
  let statusMode: ViewerTransportMode | undefined, statusAutoPlay = 0, statusMove = 0;
  const notices = new ViewerStatusNotices(core);
  let noticeTimer: number | undefined, fadeTimer: number | undefined;
  // Keyboard focus (#617, #656): the last focused bar control to restore on a
  // reveal, never Stop; a focused control that became disabled, restored once
  // it is enabled again; Play/Pause when the viewer first opens.
  let overlayFocus: string | undefined, pendingFocus: string | undefined, startFocusPending = false;
  // A reveal key press, consumed with its repeats until it is released.
  let revealKey: string | undefined;
  // Replay and live navigation (#655, #660): the shown target, a pending
  // scrub, this viewer's settling skip, presses queued behind it, and the
  // video tap gesture.
  let shownTarget: TransportTarget | undefined;
  let scrubbingMs: number | undefined, scrubTouch = false, scrubTimer: number | undefined, scrubKeyAt: number | undefined;
  // The shared transport controller (core viewerTransportNext): queued skips
  // and Live while this viewer's own move settles.
  let transportState: ViewerTransportState | undefined;
  // The controller's next action; its notice is shown here.
  const transportNext = (event: ViewerTransportEvent): ViewerTransportAction | undefined => {
    const update = core.viewerTransportNext(transportState ?? null, event);
    transportState = update.state;
    if (update.notice) showNotice(renderText(core.viewerTransportNoticeText(update.notice)));
    return update.action ?? undefined;
  };
  const coreTarget = (target: TransportTarget | undefined): ViewerTransportTarget | null =>
    target ? { positionMs: Math.round(target.positionMs), durationMs: Math.round(target.durationMs), live: target.live, anyLive: target.anyLive } : null;
  // Whether this viewer's own move still settles, and whether the pair is held.
  const settling = (state: PairObservation) => transportState?.skipInFlight === true && state.skipping;
  const pairHeld = (state: PairObservation) => state.busy || state.holding;
  // While a delay builds (#618) the pair is busy, but Pause, Back to live,
  // Live or a skip cancels the build instead of waiting, and a Timing step
  // adjusts it (Android's adjustmentBusy).
  const adjustmentHeld = (state: PairObservation) => pairHeld(state) && !state.delayBuild;
  let tapState: ViewerTapState = { windowMs: interaction.doubleTapMs, pendingTapMs: null, lastSkipMs: null };
  let tapTimer: number | undefined;
  const landscape = () => layoutOverride ?? true;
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
  // The viewer's own words are the shared core's (#1376), as on Android.
  const say = (line: ViewerLine) => renderText(core.viewerText(line));
  // Android's feed label, by the core's rule (#1381).
  const label = (state: PairObservation, side: Side) =>
    core.viewerFeedLabel(side, fixtures.find((source) => source.id === state.selected[side])?.label ?? null);
  const shown = (value: HTMLElement) => value.getClientRects().length > 0;
  const keyboardFocus = () => {
    const focused = document.activeElement;
    return focused instanceof HTMLElement && dock.contains(focused) && focused.matches(':focus-visible') ? focused : undefined;
  };
  // A control with keyboard focus, or one waiting to get it back, keeps the overlay.
  const focusHeld = () => pendingFocus !== undefined || keyboardFocus() !== undefined;

  // Android's brief notice: shown for 3 s, then a 300 ms fade. None while
  // Status is open, which already shows it.
  const clearNotice = () => {
    clearTimeout(noticeTimer); clearTimeout(fadeTimer); noticeTimer = fadeTimer = undefined;
    const notice = element('viewer-notice'); notice.textContent = ''; delete notice.dataset.state;
  };
  const showNotice = (message: string) => {
    if (panel === 'status') return;
    clearNotice();
    const notice = element('viewer-notice');
    notice.textContent = message; notice.dataset.state = 'shown';
    noticeTimer = window.setTimeout(() => {
      notice.dataset.state = 'fading';
      fadeTimer = window.setTimeout(() => { notice.textContent = ''; delete notice.dataset.state; }, notices.timing.fadeMs);
    }, notices.timing.shownMs);
  };
  const setStatus = (value: ViewerStatus | undefined) => { if (value === undefined || disposed) return; playbackStatus = value; render(); };

  const layout = () => {
    if (!pair) return;
    const state = pair.observe();
    if (state.mode !== 'viewer' || renderedRevision !== pair.revision) resetPointers();
    renderedRevision = pair.revision;
    if (state.mode !== 'viewer') return;
    const viewer = element('viewer'), body = element('panel-body');
    const usableTop = viewer.getBoundingClientRect().top + window.scrollY;
    viewer.style.height = `${Math.max(0, window.innerHeight - usableTop)}px`;
    const { width, height } = viewer.getBoundingClientRect();
    if (!dock.hidden) barHeights = { top: element('top-bar').getBoundingClientRect().height, bottom: element('bottom-bar').getBoundingClientRect().height };
    const open = panel !== undefined, side = viewerSideSheet(core, width, landscape(), open);
    const padding = parseFloat(getComputedStyle(body).paddingLeft) + parseFloat(getComputedStyle(body).paddingRight);
    const sheetWidth = viewerSheetWidth(core, width, landscape(), open, padding);
    // Measuring lifts the fitted height. The panel's scroll is kept, so a
    // reader further down a panel such as Status is not thrown back to the top.
    const scrollTop = body.scrollTop;
    body.style.width = `${sheetWidth}px`; body.style.height = '';
    body.style.maxHeight = `${viewerSheetCap(core, height, barHeights.top, barHeights.bottom)}px`;
    const sheetHeight = open && !body.hidden ? body.getBoundingClientRect().height : 0;
    const next = viewerOverlayPlan(core, width, height, landscape(), controls, panelSpace(core, panel), state.fitVideo,
      barHeights.top, barHeights.bottom, sheetWidth, sheetHeight, side);
    if (next.sheet) Object.assign(body.style, { left: `${next.sheet.left}px`, top: `${next.sheet.top}px`,
      width: `${next.sheet.width}px`, height: `${next.sheet.height}px` });
    body.scrollTop = scrollTop;
    const geometry = (plan: ViewerOverlayPlan) => [plan.stage.width, plan.stage.height, plan.floatingTop, plan.floatingRight, plan.floatingBottom];
    if (measuredLayout && geometry(next).some((value, i) => value !== geometry(measuredLayout!)[i])) resetPointers();
    measuredLayout = next;
    stage.style.width = `${next.stage.width}px`; stage.style.height = `${next.stage.height}px`;
    dock.dataset.position = next.sheet && side ? 'side' : 'bottom';
    dock.style.setProperty('--top-bar-height', `${barHeights.top}px`);
    const aspect = (side: Side) => {
      const feed = state.feeds[side];
      // Unknown (0) is the core's 16:9.
      return feed && feed.width > 0 && feed.height > 0 ? feed.width / feed.height : 0;
    };
    const bounds = pairBounds(core, next.stage.width, next.stage.height, landscape(), state.primary,
      state.floating, aspect('A'), aspect('B'), next.floatingRight, next.floatingBottom, next.floatingTop);
    // A single feed fills the stage in every orientation; its empty slot has no pane.
    if (!pair.paired) for (const side of SIDES) bounds[side] = { left: 0, top: 0, width: next.stage.width, height: next.stage.height };
    for (const side of SIDES) {
      const pane = element(`pane-${side}`), rect = bounds[side];
      Object.assign(pane.style, { left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`,
        height: `${rect.height}px`, zIndex: landscape() && side !== state.primary ? '1' : '0' });
      // The pane's message and recovery stay clear of visible bars and panels.
      const insets = viewerPaneInsets(core, rect, next.floatingTop, next.floatingRight, next.floatingBottom);
      element(`message-${side}`).style.padding = `${insets.top}px ${insets.right}px ${insets.bottom}px 0`;
    }
    // Notices are centred over the video, below where the top bar appears.
    const notice = element('viewer-notice'), place = viewerNoticePlace(core, next.stage.width, barHeights.top);
    Object.assign(notice.style, { top: `${place.top}px`, left: `${next.stage.width / 2}px`, maxWidth: `${place.maxWidth}px` });
    placePreview();
  };

  const restoreFocus = (target: HTMLElement | undefined) => {
    for (const candidate of [target, transport, ...element('top-bar').querySelectorAll<HTMLButtonElement>('button:not(#stop)')]) {
      if (candidate && shown(candidate) && !(candidate as HTMLButtonElement).disabled) { candidate.focus(); return; }
    }
  };

  const renderPresentation = () => {
    const state = pair.observe();
    const viewing = state.mode === 'viewer';
    if (viewing && openedRevision !== pair.revision) {
      // A fresh Watch: its opening status is not announced (#656).
      openedRevision = pair.revision; notices.reset(); clearNotice();
      statusMode = undefined; statusAutoPlay = 0; statusMove = 0;
      overlayFocus = pendingFocus = undefined; startFocusPending = true;
    } else if (!viewing && openedRevision !== undefined) {
      openedRevision = undefined; layoutOverride = undefined; confirming = false;
      notices.reset(); clearNotice(); overlayFocus = pendingFocus = undefined; startFocusPending = false;
    }
    if (viewing) {
      const mode = state.transportMode;
      if (statusMode === undefined || JSON.stringify(statusMode) !== JSON.stringify(mode)) {
        statusMode = mode; playbackStatus = core.viewerTransportModeStatus(mode, state.transportPlaying);
      }
      const auto = state.autoPlay;
      if (auto && auto.count !== statusAutoPlay) {
        statusAutoPlay = auto.count;
        playbackStatus = (auto.rejoin ? { kind: 'feedRejoined' } : auto.status ?? playStatus(core, auto.result, mode)) ?? playbackStatus;
      }
      // A skip, Live or Start over sets the status as Android's pair does.
      const move = state.moveStatus;
      if (move && move.count !== statusMove) { statusMove = move.count; playbackStatus = move.status; }
    }
    const offer = core.viewerTransportOffer(state.transportMode);
    if (renderedPlaying && !state.desiredPlaying) controls = true;
    renderedPlaying = state.desiredPlaying;
    navigation?.update({ mode: state.mode, presentation: pair.revision, controls, panel, menu, confirm: confirming });
    keepAwake(viewing);
    element('picker').hidden = bootstrap.picker === false || state.mode !== 'sources';
    element('viewer').hidden = !viewing;
    if (bootstrap.picker !== false) {
      element<HTMLButtonElement>('watch').disabled = !state.watchAllowed || navigation?.pending === true;
      for (const source of fixtures) for (const side of SIDES) {
        element<HTMLInputElement>(`source-${side}-${source.id}`).checked = state.selected[side] === source.id;
      }
    }
    const focused = keyboardFocus();
    dock.hidden = !controls;
    element('audio-panel').hidden = panel !== 'audio';
    element('timing-panel').hidden = panel !== 'timing';
    element('status-panel').hidden = panel !== 'status';
    element('quality-panel').hidden = panel !== 'quality';
    element('panel-body').hidden = panel === undefined;
    element('panel-title').textContent = panel ? say({ kind: 'panelTitle', panel }) : '';
    // Fit applies only to a panel that keeps its own space.
    element('fit-video').hidden = panelSpace(core, panel) !== 'reserve';
    element('fit-video').textContent = say({ kind: 'fitVideo', on: state.fitVideo });
    element('fit-video').setAttribute('aria-pressed', String(state.fitVideo));
    element('more-menu').hidden = !menu;
    element('more').setAttribute('aria-expanded', String(menu));
    // Pair-only controls are absent for a single feed, as in NativePairViewer:
    // Timing, the A ↔ B mix, Centre mix, the other slot's mute and Swap.
    const paired = !viewing || pair.paired;
    element('timing').hidden = !paired;
    for (const id of ['toward-A', 'centre', 'toward-B', 'mix-row']) element(id).hidden = !paired;
    element('mix-label').hidden = !paired;
    // What each control shows is the shared core's (#1304), as on Android.
    const marks = pair.markView(), shownControls = viewerControls(state, marks);
    renderControl(element('status'), shownControls.playbackStatus);
    renderControl(element('quality'), shownControls.quality);
    renderControl(element('layout-toggle'), shownControls.layout);
    renderControl(element('swap'), shownControls.swap);
    renderControl(element('stop-menu'), shownControls.stop);
    // Play/Pause waits for an attached feed.
    renderControl(transport, shownControls.play);
    renderTransport(state, shownControls);
    element<HTMLInputElement>('overall').value = String(state.mix.overall);
    element<HTMLInputElement>('balance').value = String(state.mix.balance);
    // Android's Audio readouts and its labels, which name the feeds.
    element('overall-label').textContent = say({ kind: 'overall', percent: state.mix.overall });
    element('mix-label').textContent = say({ kind: 'mix', balance: state.mix.balance });
    const labels = { A: label(state, 'A'), B: label(state, 'B') };
    element('mark-result').textContent = renderText(core.eventMarkNoticeText(marks.notice));
    element('mark-result').setAttribute('aria-label', say({ kind: 'eventMarksDescription', a: labels.A, b: labels.B,
      marks: element('mark-result').textContent ?? '' }));
    element('balance').setAttribute('aria-label', say({ kind: 'mixDescription', a: labels.A, b: labels.B }));
    element('toward-A').setAttribute('aria-label', say({ kind: 'nudge', label: labels.A }));
    element('toward-B').setAttribute('aria-label', say({ kind: 'nudge', label: labels.B }));
    const feedsAvailable: Array<[string, boolean]> = [];
    for (const side of SIDES) {
      const feed = state.feeds[side], selected = paired || state.selected[side] !== undefined, other: Side = side === 'A' ? 'B' : 'A';
      element(`pane-${side}`).hidden = !selected;
      element(`mute-${side}`).hidden = !selected;
      for (const kind of ['video', 'audio'] as const) element(`quality-${side}-${kind}`).closest('fieldset')!.hidden = !selected;
      // Android's feed message and recovery action (#971); both name their feed.
      const route = bootstrap.routes?.pane(state.selected[side]);
      const view = feedPane(core, { ready: feed?.state === 'ready', failed: feed?.state === 'failed' || state.results[side] === 'failed',
        retrying: state.retrying[side], canRetry: state.retryAvailable[side], failure: state.feedFailures[side], waiting: state.waiting[side],
        notAiringCheckedAt: state.notAiringCheckedAt[side], ...(route ? { route } : {}),
        ...(state.resuming[side] === undefined ? {} : { resumingMs: state.resuming[side] }) }, Date.now());
      if (viewing && state.selected[side] !== undefined) feedsAvailable.push([side, view.hidden]);
      element(`message-${side}`).hidden = view.hidden;
      const message = element(`message-${side}`).querySelector('span')!;
      message.textContent = view.text;
      message.setAttribute('aria-label', say({ kind: 'feedLine', label: labels[side], text: view.text }));
      const recovery = element<HTMLButtonElement>(`retry-${side}`);
      recovery.hidden = !view.action;
      recovery.textContent = view.action?.label ?? '';
      if (view.action) recovery.setAttribute('aria-label', say({ kind: 'feedAction', label: labels[side], action: view.action.label }));
      else recovery.removeAttribute('aria-label');
      recovery.disabled = !view.action?.enabled;
      // A building delay's countdown, centred in its held feed's pane while
      // the pane shows no feed message, as Android's (#618).
      const build = state.delayBuild, building = document.getElementById(`building-${side}`);
      if (building) {
        building.hidden = build?.side !== side || state.selected[side] === undefined || !view.hidden;
        if (build && !building.hidden) {
          building.textContent = renderText(core.delayBuildPaneText(build.remainingMs));
          building.setAttribute('aria-label', say({ kind: 'feedLine', label: labels[side], text: building.textContent }));
        }
      }
      const muted = side === 'A' ? state.mix.muteA : state.mix.muteB;
      element(`mute-${side}`).textContent = say({ kind: 'mute', side: coreSide(side), muted });
      element(`mute-${side}`).setAttribute('aria-label', say({ kind: 'muteDescription', label: labels[side], muted }));
      element(`mute-${side}`).setAttribute('aria-pressed', String(muted));
      // Android's rows: "Advance <feed>", its steps and Mark (#973). A busy
      // step stays focusable but dimmed, and ignores presses (#617).
      element(`advance-${side}-label`).textContent = say({ kind: 'advance', label: labels[side] });
      const steps = side === 'A' ? shownControls.advanceA : shownControls.advanceB;
      for (const button of element(`advance-${side}`).querySelectorAll<HTMLButtonElement>('button[data-step]')) {
        button.disabled = !steps.enabled;
        button.classList.toggle('dimmed', steps.dimmed);
        describe(button, steps.state);
        button.setAttribute('aria-label', say({ kind: 'advanceStepDescription', label: labels[side], stepMs: Number(button.dataset.step),
          other: labels[other] }));
      }
      const mark = element<HTMLButtonElement>(`mark-${side}`);
      renderControl(mark, side === 'A' ? shownControls.markA : shownControls.markB);
      mark.setAttribute('aria-label', say({ kind: 'markDescription', label: labels[side] }));
      mark.setAttribute('aria-pressed', String(marks.marked[side]));
      // The Quality panel's message, as Android's (#991), under each field.
      const refused = SIDES.some(side => state.qualityApplication[side] !== undefined && state.qualityApplication[side] !== 'completed');
      const saved = state.qualityMessage?.match(/^(video|audio)-(saved|reset)$/);
      const qualityMessage: QualityMessage | null = state.savingQuality ? { kind: 'saving' } :
        state.qualityMessage === 'save-failed' ? { kind: 'saveFailed' } :
          saved ? { kind: saved[2] === 'saved' ? 'saved' : 'reset', media: saved[1] as QualityKind, refused } :
            refused ? { kind: 'refused' } : null;
      for (const kind of ['video', 'audio'] as const) {
        const field = `quality-${side}-${kind}`, read = pair.readQuality(side, kind), control = feed?.quality[kind];
        const select = element<HTMLSelectElement>(field);
        // The shared core lists and words the choices and the field (#991).
        const readback = core.qualityReadback(kind, coreRequest(read.streamDefault),
          read.feedOverride === undefined ? null : coreRequest(read.feedOverride));
        const choices = core.qualityChoices(readback, control ? coreControl(kind, control) : null);
        const titles = core.qualityChoicesText(choices).map(text => renderText(text));
        const signature = JSON.stringify(titles);
        if (select.dataset.options !== signature) {
          select.replaceChildren(...choices.map((choice, index) => new Option(titles[index],
            choice.choice.kind === 'streamDefault' ? 'inherit' : choice.choice.kind === 'auto' ? 'auto' : String(index - 2))));
          select.dataset.options = signature;
        }
        // The core's checked choice; as Android's, an override that is not
        // among the choices checks none (#1495).
        select.selectedIndex = choices.findIndex(choice => choice.checked);
        select.setAttribute('aria-label', say({ kind: 'qualityChooseDescription', label: labels[side], media: kind, scope: readback.scope,
          requested: readback.effective }));
        element(`${field}-save`).setAttribute('aria-label', say({ kind: 'saveStreamDefaultDescription', label: labels[side], media: kind }));
        element(`${field}-reset`).setAttribute('aria-label', say({ kind: 'resetStreamDefaultDescription', label: labels[side], media: kind }));
        const observed = feed?.playheadFormats[kind];
        const view = core.qualityField({ kind, readback, actual: observed ? coreTrack(observed) : null,
          control: control && !control.selectionPolicy ? coreControl(kind, control) : null, message: qualityMessage,
          busy: state.busy || state.savingQuality || state.qualityStore !== 'ready' });
        element(`${field}-readback`).textContent = renderText(core.qualityFieldReadbackText(view));
        element(`${field}-capability`).textContent = renderText(control?.selectionPolicy === 'sdk-default-only' ?
          core.qualitySdkDefaultText(coreRequest(control.requested), qualityMessage ?? null) : core.qualityFieldCapabilityText(view));
        const enabled = view.enabled;
        select.disabled = !enabled;
        element<HTMLButtonElement>(`${field}-save`).disabled = !enabled;
        element<HTMLButtonElement>(`${field}-reset`).disabled = !enabled;
      }
    }
    const requested = core.pairAdjustment(offer.timing, state.adjustmentValid, state.requestedAdjustmentMs);
    const adjustment = renderText(core.pairAdjustmentText(requested));
    element('adjustment').textContent = adjustment;
    element('adjustment').setAttribute('aria-label', say({ kind: 'adjustmentDescription', a: labels.A, b: labels.B, adjustment }));
    renderOffset(state);
    // Status (#732): the play status, the requested adjustment, each selected
    // feed's route and its quality, as plain text.
    const selectedSides = SIDES.filter(side => state.selected[side] !== undefined);
    const status = renderText(core.viewerStatusLineText(playbackStatus, false));
    const feedText = (side: Side, text: string | undefined) => text === undefined ? [] : [{ side: coreSide(side), text }];
    element('observations').textContent = renderText(core.viewerStatusDetailsText({ volumeFailed: false, status: playbackStatus,
      adjustment: requested, routes: selectedSides.flatMap(side => feedText(side, bootstrap.routeName?.(state.selected[side]!))),
      quality: selectedSides.flatMap(side => feedText(side, state.feeds[side] && qualityDetails(core, state.feeds[side]!))) }));
    element('observations').setAttribute('aria-label', say({ kind: 'statusDescription', details: element('observations').textContent ?? '' }));
    // A status change or a feed becoming unavailable or ready shows briefly.
    if (viewing) {
      // Resumed positions and moves refused after they were sought.
      for (const message of pair.takeAnnouncements()) showNotice(notices.hold(message, performance.now()));
      const notice = notices.observe(status, feedsAvailable, performance.now());
      if (notice !== undefined) showNotice(notice);
    }
    element('pair-result').textContent = state.qualityStore === 'loading' ? say({ kind: 'qualityDefaultsReading' }) :
      state.qualityStore === 'failed' ? say({ kind: 'qualityDefaultsUnreadable', reopen: true }) :
        state.mode === 'sources' && state.status === 'stopped' ? say({ kind: 'timingCoreReady' }) : state.status;
    if (navigation?.unavailable && state.status !== 'cleanup-failed') {
      element('pair-result').textContent = say({ kind: 'navigationUnavailable' });
    }
    // Reading saved defaults failed: the web's line (Android reads them with
    // the stream list).
    element('quality-message').textContent = state.qualityMessage === 'read-failed' ? say({ kind: 'qualityDefaultsUnreadable', reopen: false }) : '';
    // "Stop playback?" with Keep watching focused (#617).
    if (!viewing) confirming = false;
    if (confirming && !dialog.open) { dialog.showModal(); element('keep-watching').focus(); }
    else if (!confirming && dialog.open) dialog.close();
    // A focused control that became disabled gets its focus back once enabled (#617).
    if (focused && (focused as HTMLButtonElement).disabled) pendingFocus = focused.id;
    if (pendingFocus !== undefined && viewing && !confirming) {
      const target = document.getElementById(pendingFocus) as HTMLButtonElement | null;
      if (!target || !dock.contains(target) || !shown(target) && controls) pendingFocus = undefined;
      else if (!target.disabled && shown(target)) { pendingFocus = undefined; if (document.activeElement !== target) target.focus(); }
    }
    // Focus starts on Play/Pause once it can take it, until focus moves (#656).
    if (startFocusPending && viewing && controls && !panel && !menu && !confirming && !transport.disabled) {
      startFocusPending = false; if (!keyboardFocus()) transport.focus();
    }
    if (!core.viewerControlsAutoHide({ shown: controls && viewing, covered: Boolean(panel) || menu || confirming,
      playing: state.desiredPlaying, focusHeld: focusHeld(), scrubbing: scrubbingMs !== undefined })) clearIdle();
    else if (idle === undefined) idle = window.setTimeout(() => { idle = undefined; if (!focusHeld()) hide(); }, interaction.controlsHideMs);
    layout();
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
  const hide = () => {
    if (scrubbingMs !== undefined) return;
    const focused = keyboardFocus();
    if (focused && focused.id !== 'stop' && focused.closest('#top-bar, #bottom-bar')) overlayFocus = focused.id;
    stopRepeat(); clearIdle(); controls = false; panel = undefined; menu = false; render();
  };
  const toggle = (name: typeof panel) => {
    if (name === 'timing' && !pair.paired) return;
    stopRepeat(); menu = false; panel = panel === name ? undefined : name;
    element('panel-body').scrollTop = 0; reveal();
  };
  // Back, Escape, ‹ Stop and ⋯ Stop ask first; stops the app makes itself don't.
  const askStop = () => {
    if (pair.observe().mode !== 'viewer') return;
    stopRepeat(); menu = false; confirming = true; render();
  };
  const keepWatching = () => { if (!confirming) return; confirming = false; render(); };
  const sources = (background = false): Promise<void> => {
    if (bootstrap.picker !== false) {
      stopRepeat(); clearIdle(); clearPreviews(); panel = undefined; menu = false; confirming = false; controls = true;
      return pair.stop(background);
    }
    if (!stopping) stopping = Promise.resolve().then(async () => {
      stopRepeat(); clearIdle(); clearPreviews(); panel = undefined; menu = false; confirming = false; controls = true;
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
  // The viewer's own transport and timing commands report in Android's words.
  // A Play that resumed a feed at its oldest recorded point says so (#618).
  const play = async () => {
    const result = await pair.play();
    setStatus(result === 'cancelled' ? undefined : pair.lastPlayStatus ?? playStatus(core, result, pair.observe().transportMode));
    return result;
  };
  // A Pause that canceled a building delay says so (#618).
  const pause = () => {
    const result = pair.pause();
    setStatus(pair.lastPauseStatus ?? pauseStatus(core, result, pair.observe().transportMode));
    return result;
  };
  const timing = (result: Promise<CommandResult>, stepMs: number) => {
    // A step that dispatched holds both until its target settles.
    if (pair.observe().busy) setStatus(TIMING_HOLDING);
    void result.then(value => setStatus(timingStatus(core, value, stepMs, pair.lastTiming)));
  };
  // Mark: a second mark that requested an alignment reports it as Android's.
  const markEvent = (side: Side) => {
    const result = pair.mark(side);
    if (pair.observe().busy) setStatus(MARK_HOLDING);
    void result.then(value => { const attempt = pair.lastTiming; if (attempt?.kind === 'align') setStatus(markStatus(core, value, attempt)); });
  };

  for (const side of SIDES) for (const kind of ['video', 'audio'] as const) {
    const id = `quality-${side}-${kind}`, field = document.createElement('fieldset'), legend = document.createElement('legend');
    legend.textContent = say({ kind: 'qualityLegend', side: coreSide(side), media: kind });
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
    const save = document.createElement('button'); save.id = `${id}-save`; save.textContent = say({ kind: 'saveStreamDefault' });
    save.onclick = () => { void pair.saveQualityDefault(side, kind); reveal(); };
    const reset = document.createElement('button'); reset.id = `${id}-reset`; reset.textContent = say({ kind: 'resetStreamDefault' });
    reset.onclick = () => { void pair.saveQualityDefault(side, kind, true); reveal(); };
    generated.push(field); field.append(legend, select, readback, capability, save, reset); element('quality-fields').append(field);
  }
  // Remembered pair offset (#897): Android's Offset control and its readback.
  const offsetToggle = document.createElement('button'), offsetReadback = document.createElement('p');
  offsetToggle.id = 'pair-offset'; offsetReadback.id = 'pair-offset-readback'; offsetToggle.hidden = offsetReadback.hidden = true;
  offsetReadback.style.whiteSpace = 'pre-line';
  offsetToggle.onclick = () => {
    const value = pair.observe().pairOffset, enabled = value && pairOffsetView(core, value).action;
    if (enabled !== undefined) void pair.setOffsetEnabled(enabled);
    reveal();
  };
  generated.push(offsetToggle, offsetReadback); element('timing-panel').append(offsetToggle, offsetReadback);
  const renderOffset = (state: ReturnType<PairFixture['observe']>) => {
    const value = state.pairOffset;
    offsetToggle.hidden = offsetReadback.hidden = !value;
    if (!value) return;
    const view = pairOffsetView(core, value), [a, b] = SIDES.map(side => fixtures.find(source => source.id === state.selected[side])?.label ?? side);
    offsetToggle.textContent = view.toggle;
    offsetToggle.setAttribute('aria-pressed', String(view.on));
    offsetToggle.setAttribute('aria-label', say({ kind: 'pairOffsetDescription', a, b, toggle: view.toggle }));
    offsetToggle.setAttribute('aria-description', view.stateDescription);
    offsetToggle.disabled = state.busy || state.skipping || view.action === undefined ||
      !SIDES.every(side => state.feeds[side]?.state === 'ready');
    offsetReadback.textContent = view.text;
    offsetReadback.setAttribute('aria-label', say({ kind: 'pairOffsetReadbackDescription', a, b, readback: view.text }));
  };

  // Replay and live navigation (#655, #660): the position row (the target
  // feed's title, its time and the scrub bar) above ⏪ 1 min, ⏪ 10 s,
  // Play/Pause, 10 s ⏩, 1 min ⏩ and Live in the bottom band, as Android's.
  const constants = core.timingConstants();
  const positionRow = document.createElement('div'), positionLine = document.createElement('div');
  const positionTitle = document.createElement('span'), positionTime = document.createElement('span');
  const scrub = document.createElement('input'), transportRow = document.createElement('div');
  positionRow.id = 'position-row'; positionTitle.id = 'position-title'; positionTime.id = 'position-time';
  scrub.id = 'scrub'; scrub.type = 'range'; scrub.min = '0'; scrub.max = '1'; scrub.step = '1';
  transportRow.id = 'transport-row'; positionRow.hidden = true;
  positionLine.append(positionTitle, positionTime); positionRow.append(positionLine, scrub);
  const skipButtons = [-constants.skipLongMs, -constants.skipShortMs, constants.skipShortMs, constants.skipLongMs].map(delta => {
    const button = document.createElement('button'), long = Math.abs(delta) >= 60_000, amount = say({ kind: 'skipButton', deltaMs: delta });
    button.id = `skip-${delta < 0 ? 'back' : 'forward'}-${long ? 'long' : 'short'}`; button.className = 'skip'; button.hidden = true;
    // The arrows stand in for Android's transport icons.
    button.textContent = delta < 0 ? `⏪ ${amount}` : `${amount} ⏩`;
    button.setAttribute('aria-label', say({ kind: 'skipDescription', deltaMs: delta }));
    button.onclick = () => { requestSkip(delta, false); reveal(); };
    return button;
  });
  const liveButton = document.createElement('button');
  liveButton.id = 'live'; liveButton.textContent = say({ kind: 'live' }); liveButton.setAttribute('aria-label', say({ kind: 'live' }));
  liveButton.hidden = true;
  liveButton.onclick = () => { reveal(); goLive(); };
  transportRow.append(skipButtons[0], skipButtons[1], transport, skipButtons[2], skipButtons[3], liveButton);
  element('bottom-bar').append(positionRow, transportRow);
  // Scrub preview (#673): the target tile, above the scrub bar at the
  // pending position. Hidden when there is none; scrubbing is unchanged.
  const scrubPreview = document.createElement('canvas');
  scrubPreview.id = 'scrub-preview'; scrubPreview.hidden = true; scrubPreview.setAttribute('aria-hidden', 'true');
  dock.append(scrubPreview);
  // ⋯ More: Start over first; each live feed's own Back to live before Stop.
  const startOverItem = document.createElement('button');
  startOverItem.id = 'start-over'; startOverItem.setAttribute('role', 'menuitem'); startOverItem.hidden = true;
  startOverItem.onclick = () => { menu = false; reveal(); startOver(); };
  element('more-menu').prepend(startOverItem);
  const backToLiveItems = {} as Record<Side, HTMLButtonElement>;
  for (const side of SIDES) {
    const item = backToLiveItems[side] = document.createElement('button');
    item.id = `back-to-live-${side}`; item.setAttribute('role', 'menuitem'); item.hidden = true;
    item.onclick = () => { menu = false; reveal(); requestBackToLive(side); };
    element('more-menu').insertBefore(item, element('stop-menu'));
  }
  generated.push(positionRow, transportRow, scrubPreview, startOverItem, ...Object.values(backToLiveItems));

  const sourceLabel = (state: PairObservation, side: Side) => fixtures.find(source => source.id === state.selected[side])?.label ?? side;
  // What each control shows (the shared core's rules, Android's): Play stays
  // enabled while a feed is attached and reads Pause while the pair is held;
  // a held pair's Advance steps stay focusable but dimmed.
  const viewerControls = (state: PairObservation, marks: MarkView = pair.markView()): ViewerControls => {
    const feed = (side: Side): ViewerControlsFeed => ({ ready: state.attached[side],
      label: pair.paired ? label(state, side) : sourceLabel(state, side), marked: marks.marked[side],
      backToLiveShown: state.backToLive[side] !== undefined, backToLiveEnabled: state.backToLive[side] === true });
    return core.viewerControls({ paired: state.mode !== 'viewer' || pair.paired, a: feed('A'), b: feed('B'),
      requestedPlaying: state.desiredPlaying, busy: pairHeld(state),
      // The web's pair also refuses a Timing step or Mark while a quality save runs.
      pairBusy: pairHeld(state) || state.savingQuality,
      skipHold: transportState?.skipInFlight === true && pairHeld(state),
      delayBuilding: state.delayBuild ? coreSide(state.delayBuild.side) : null, canMark: marks.canMark, landscape: landscape(), television: false,
      startOver: state.startOver !== undefined, quality: true });
  };
  const describe = (control: HTMLElement, state: CoreText | null) => {
    if (state) control.setAttribute('aria-description', renderText(state)); else control.removeAttribute('aria-description');
  };
  const renderControl = (control: HTMLElement, shown: ViewerControl) => {
    control.hidden = !shown.visible;
    if (control instanceof HTMLButtonElement) control.disabled = !shown.enabled;
    control.textContent = renderText(shown.label);
    describe(control, shown.state);
  };
  const positionText = (ms: number, target: TransportTarget) =>
    renderText(core.transportPositionText(core.transportPosition(ms, target.durationMs, target.live)));
  const positionDescription = (ms: number, target: TransportTarget) =>
    renderText(core.transportPositionDescription(core.transportPosition(ms, target.durationMs, target.live)));
  const flashPosition = (deltaMs: number, positionMs: number, target: TransportTarget) =>
    showNotice(renderText(core.skipFlashText(core.skipAmount(deltaMs), core.transportPosition(positionMs, target.durationMs, target.live))));
  const scrubTarget = (ms: number, target: TransportTarget) =>
    renderText(core.scrubTargetText(core.transportPosition(ms, target.durationMs, target.live)));
  // Why a move moved nothing; a pair that refused after holding names its reason.
  const unmoved = (reason: SkipHoldRefusal) =>
    statusText(core, { kind: 'skipUnmoved', reason, canceledBuild: false, resumed: true });
  const refusal = (result: PairMove, forward: boolean, live = false): string | undefined => {
    if (!moved(result.plan) && result.reason) return unmoved(result.reason);
    const value = core.skipRefusal(result.plan, forward, pair.paired, live);
    return value ? renderText(core.skipRefusalText(value)) : undefined;
  };
  const skipDispatched = (positionMs: number | undefined) => {
    transportNext({ kind: 'moved', positionMs: positionMs === undefined ? null : Math.round(positionMs) });
  };
  // Keys, taps, buttons and the scrub bar all skip here. While this viewer's
  // own skip settles, further presses add up and run next.
  const requestSkip = (deltaMs: number, flash: boolean) => {
    const state = pair.observe(), target = state.transport;
    if (state.mode !== 'viewer' || !target) return;
    const action = transportNext({ kind: 'skip', deltaMs, flash, target: coreTarget(target), settling: settling(state), busy: adjustmentHeld(state) });
    if (action?.kind === 'flash') flashPosition(action.flash.deltaMs, action.flash.positionMs, target);
    else if (action?.kind === 'skip') dispatchSkip(action.deltaMs, action.flash, target);
  };
  const dispatchSkip = (deltaMs: number, flash: boolean, target: TransportTarget) => {
    const result = pair.skip(deltaMs);
    if (moved(result.plan)) {
      const position = result.plan.targets.find(value => value.side === (target.side === 'A' ? 'a' : 'b'))?.targetMs ??
        target.positionMs + result.plan.movementMs;
      skipDispatched(position);
      if (flash) flashPosition(result.plan.movementMs, position, target);
    } else { const text = refusal(result, deltaMs > 0); if (text) showNotice(text); }
    render();
  };
  // Live: to the right end, so a pair moves together until the nearer feed
  // is live; pressed while a skip settles, it runs next.
  const goLive = () => {
    const state = pair.observe(), target = state.transport;
    if (state.mode !== 'viewer') return;
    // A single live feed without a transport target (no stable live point)
    // uses Back to live, as on Android.
    const shown = SIDES.filter(side => state.backToLive[side] !== undefined);
    const side = !pair.paired && shown.length === 1 ? shown[0] : undefined;
    const action = transportNext({ kind: 'live', target: coreTarget(target), atLive: state.atLive && !state.delayBuild, settling: settling(state),
      busy: adjustmentHeld(state), backToLive: side ? coreSide(side) : null });
    if (action?.kind === 'live' && target) dispatchLive(target);
    else if (action?.kind === 'backToLive') requestBackToLive(webSide(action.side));
    else if (action?.kind === 'refresh') render();
  };
  // Back to live runs while it is enabled; its Status line reports it.
  const requestBackToLive = (side: Side) => {
    if (pair.observe().backToLive[side] === true) void pair.backToLive(side).then(render);
    render();
  };
  const dispatchLive = (target: TransportTarget) => {
    const result = pair.goLive();
    if (moved(result.plan)) {
      skipDispatched(result.plan.targets.find(value => value.side === (target.side === 'A' ? 'a' : 'b'))?.targetMs ?? target.positionMs);
      const notice = core.liveNotice(result.plan, pair.paired);
      if (notice) showNotice(renderText(core.liveNoticeText(notice)));
    } else { const text = refusal(result, true, true); if (text) showNotice(text); }
    render();
  };
  // Start over (⋯ More): back to the start, or only the replay beside a live
  // feed; it forgets the remembered positions.
  const startOver = () => {
    const state = pair.observe(), target = state.startOver;
    if (state.mode !== 'viewer') return;
    if (transportNext({ kind: 'startOver', available: target !== undefined, busy: pairHeld(state) })?.kind !== 'startOver' || !target) return;
    cancelScrub();
    const shownSide = state.transport?.side === 'B' ? 'b' : 'a';
    const result = pair.startOver(), targetSide = target.side === 'A' ? 'a' : 'b';
    if (moved(result.plan)) skipDispatched(result.plan.targets.find(value => value.side === shownSide)?.targetMs);
    const text = !moved(result.plan) && result.reason ? unmoved(result.reason) : (() => {
      const notice = core.startOverNotice(result.plan, result.plan.targets.find(value => value.side === targetSide)?.targetMs ?? null,
        target.durationMs, pair.paired);
      return notice ? renderText(core.startOverNoticeText(notice)) : undefined;
    })();
    if (text) showNotice(text);
    render();
  };
  // A hidden overlay's Left/Right and the media keys skip with a position flash.
  const hiddenSkip = (deltaMs: number) => requestSkip(deltaMs, !controls);

  // The scrub bar: drags commit on release; Left/Right (hold to speed up)
  // commit on Enter or after a second without a change; Escape abandons.
  // The shared core's scrub (viewer_scrub_next), as Android's: a press shows
  // its pending choice at once and commits on release, even when the platform
  // cancels the press. A live bar's pending choice keeps its distance behind
  // live as the window moves. The viewer keeps the commit timer it asks for.
  let scrubState: ViewerScrubState = { pendingMs: null, touch: false };
  const coreBar = (target: TransportTarget | undefined): ViewerTransportBar | null =>
    target ? { side: coreSide(target.side), target: coreTarget(target)! } : null;
  const scrubNext = (event: ViewerScrubEvent, bar: TransportTarget | undefined = shownTarget): number | undefined => {
    const update = core.viewerScrubNext(scrubState, coreBar(bar), event);
    scrubState = update.state; scrubbingMs = update.state.pendingMs ?? undefined; scrubTouch = update.state.touch;
    if (update.idle !== 'keep') { clearTimeout(scrubTimer); scrubTimer = undefined; }
    if (update.idle === 'restart') scrubTimer = window.setTimeout(commitScrub, constants.scrubCommitIdleMs);
    return update.skipMs ?? undefined;
  };
  const showScrub = () => {
    const target = shownTarget;
    if (!target || scrubbingMs === undefined) return;
    positionTime.textContent = scrubTarget(scrubbingMs, target);
    clearIdle();
    requestPreview(target, scrubbingMs);
  };
  // The scrub preview, as Android's: the shown target's tile, or none; a
  // delivery for an older request or after the scrub ended is dropped.
  const previews = bootstrap.scrubPreviews;
  let previewTicket = 0;
  function requestPreview(target: TransportTarget, positionMs: number) {
    if (!previews) return;
    const ticket = ++previewTicket;
    previews.request(target.side, positionMs, target.durationMs, image => {
      if (ticket !== previewTicket || scrubbingMs === undefined || disposed) return;
      if (image) drawPreview(image); else hidePreview();
    });
    placePreview();
  }
  function drawPreview({ sheet, bounds }: ScrubPreviewImage) {
    const context = scrubPreview.getContext('2d');
    if (!context) { hidePreview(); return; }
    scrubPreview.width = bounds.width; scrubPreview.height = bounds.height;
    context.drawImage(sheet, bounds.left, bounds.top, bounds.width, bounds.height, 0, 0, bounds.width, bounds.height);
    scrubPreview.hidden = false;
    placePreview();
  }
  function hidePreview() {
    if (scrubPreview.hidden) return;
    scrubPreview.hidden = true; scrubPreview.width = 0; scrubPreview.height = 0;
  }
  // The scrub ended: no more for it. The viewer ended: forget everything.
  function endPreview() { previewTicket++; hidePreview(); previews?.stop(); }
  function clearPreviews() { endPreview(); previews?.clear(); }
  // 16:9 above the position row, centred on the pending position within the
  // bottom bar (the core's scrub_preview_size and scrub_preview_place).
  function placePreview() {
    if (scrubPreview.hidden || positionRow.hidden) return;
    const origin = dock.getBoundingClientRect(), bar = element('bottom-bar').getBoundingClientRect();
    const row = positionRow.getBoundingClientRect(), track = scrub.getBoundingClientRect(), style = getComputedStyle(scrub);
    // Its border stands in Android's padding, on which its stroke is drawn.
    const inset = 2 * (parseFloat(getComputedStyle(scrubPreview).borderLeftWidth) || 0);
    const size = core.scrubPreviewSize(Math.round(origin.width), 1, Math.round(inset), Math.round(inset));
    const left = parseFloat(style.paddingLeft) || 0, right = parseFloat(style.paddingRight) || 0;
    const max = Number(scrub.max), fraction = max > 0 ? Number(scrub.value) / max : 0;
    const thumb = Math.round(track.left - origin.left + left + Math.max(0, track.width - left - right) * fraction);
    const at = core.scrubPreviewPlace(size, { left: Math.round(bar.left - origin.left), top: Math.round(bar.top - origin.top),
      width: Math.round(bar.width), height: Math.round(bar.height) }, Math.round(row.top - origin.top), thumb, 1);
    Object.assign(scrubPreview.style, { left: `${at.left}px`, top: `${at.top}px`, width: `${at.width}px`, height: `${at.height}px` });
  }
  const updateScrub = () => {
    const target = shownTarget;
    if (!target || scrubbingMs === undefined) return;
    showScrub();
    scrub.value = String(Math.floor(scrubbingMs / 1000));
    scrub.setAttribute('aria-valuetext', positionDescription(scrubbingMs, target));
  };
  function cancelScrub() { scrubNext({ kind: 'cancel' }); scrubKeyAt = undefined; endPreview(); }
  // A scrub is a skip by the distance from the target feed's current position.
  function commitScrub(touchEnd = false) {
    const chosen = scrubbingMs, current = coreBar(pair.observe().transport);
    const skip = scrubNext(touchEnd ? { kind: 'touchEnd', current } : { kind: 'commit', current });
    if (chosen === undefined) return;
    scrubKeyAt = undefined; endPreview();
    if (skip !== undefined) requestSkip(skip, false);
    if (controls) reveal(); else render();
  }
  scrub.oninput = () => {
    const valueMs = Number(scrub.value) * 1000;
    if (scrubTouch) { scrubNext({ kind: 'touchMove', valueMs }); showScrub(); } else { scrubNext({ kind: 'set', valueMs }); updateScrub(); }
  };
  scrub.onpointerdown = () => { scrubNext({ kind: 'touchStart', valueMs: Number(scrub.value) * 1000 }); showScrub(); };
  scrub.onchange = () => { if (scrubTouch) commitScrub(true); };
  scrub.onpointerup = () => { if (scrubTouch) commitScrub(true); };
  scrub.onpointercancel = () => { if (scrubTouch) commitScrub(true); };
  scrub.addEventListener('blur', () => { if (scrubbingMs !== undefined && !scrubTouch) commitScrub(); });
  scrub.addEventListener('keydown', (event) => {
    const target = shownTarget;
    if (!target || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat || scrubKeyAt === undefined) scrubKeyAt = performance.now();
      scrubNext({ kind: 'step', forward: event.key === 'ArrowRight', heldMs: Math.max(0, Math.round(performance.now() - scrubKeyAt)) });
      updateScrub();
    } else if (event.key === 'Enter' && scrubbingMs !== undefined) {
      event.preventDefault(); event.stopPropagation();
      if (!event.repeat) commitScrub();
    } else if (event.key === 'Escape' && scrubbingMs !== undefined) {
      // Back abandons an uncommitted scrub without moving the feeds.
      event.preventDefault(); event.stopPropagation(); cancelScrub(); reveal();
    } else if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) {
      // Up/Down leave the bar's choice as it is and commit a pending one.
      event.preventDefault();
      if (scrubbingMs !== undefined) commitScrub();
    }
  });
  scrub.addEventListener('keyup', (event) => { if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') scrubKeyAt = undefined; });

  const renderTransport = (state: PairObservation, shown: ViewerControls) => {
    const target = state.mode === 'viewer' ? state.transport : undefined, previous = shownTarget;
    shownTarget = target;
    positionRow.hidden = !target;
    for (const button of skipButtons) button.hidden = !target;
    transportRow.classList.toggle('navigable', !!target || state.liveView);
    // Live shows on live views; once at live it stays focusable, only dimmed.
    liveButton.hidden = !state.liveView;
    liveButton.classList.toggle('at-live', state.atLive);
    if (state.atLive) liveButton.setAttribute('aria-description', say({ kind: 'atLive' })); else liveButton.removeAttribute('aria-description');
    renderControl(startOverItem, shown.startOver);
    for (const side of SIDES) renderControl(backToLiveItems[side], side === 'A' ? shown.backToLiveA : shown.backToLiveB);
    if (!target) { if (scrubbingMs !== undefined) cancelScrub(); }
    else {
      const title = pair.paired ? label(state, target.side) : sourceLabel(state, target.side);
      positionTitle.textContent = title;
      scrubNext({ kind: 'retarget', to: coreBar(target) }, previous);
      const shown = transportState ? core.viewerTransportShownMs(transportState, settling(state), scrubbingMs === undefined ? null : Math.round(scrubbingMs),
          Math.round(target.positionMs))
        : scrubbingMs ?? target.positionMs;
      positionTime.textContent = scrubbingMs !== undefined ? scrubTarget(scrubbingMs, target) : positionText(shown, target);
      positionTime.setAttribute('aria-label', positionDescription(shown, target));
      scrub.max = String(Math.max(1, Math.floor(target.durationMs / 1000)));
      if (scrubbingMs === undefined || !scrubTouch) scrub.value = String(Math.floor(shown / 1000));
      scrub.setAttribute('aria-label', say({ kind: 'positionIn', title }));
      scrub.setAttribute('aria-valuetext', positionDescription(shown, target));
    }
    // Presses made while the last skip settled run as one skip; a queued Live
    // runs first and later skips stay queued behind it.
    const queued = transportNext({ kind: 'observed', holding: settling(state) });
    if (queued?.kind === 'runQueuedLive' || queued?.kind === 'runQueuedSkip') queueMicrotask(() => {
      const next = pair.observe();
      if (disposed || next.mode !== 'viewer' || pairHeld(next) || !next.transport) return;
      if (queued.kind === 'runQueuedLive') { if (next.transport.anyLive) dispatchLive(next.transport); }
      else dispatchSkip(queued.deltaMs, false, next.transport);
    });
  };
  pair = new PairFixture(core, { A: element('mount-A'), B: element('mount-B') }, fixtures, render,
    bootstrap.qualityStore, bootstrap.factory, bootstrap.lifecycle, bootstrap.pairOffsets, bootstrap.replayPositions);
  mounted = pair;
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
    const building = document.createElement('p');
    building.id = `building-${side}`; building.className = 'building'; building.hidden = true;
    generated.push(building); element(`pane-${side}`).append(building);
    element(`retry-${side}`).onclick = () => { reveal(); void pair.recover(side); };
    element(`mute-${side}`).onclick = () => {
      const mix = pair.observe().mix;
      pair.setMix(side === 'A' ? { muteA: !mix.muteA } : { muteB: !mix.muteB }); reveal();
    };
    for (const step of core.viewerTimingStepsMs()) {
      const button = document.createElement('button');
      button.textContent = say({ kind: 'timingStep', stepMs: step }); button.dataset.step = String(step);
      button.onclick = () => {
        reveal();
        // A busy step ignores presses, as on Android (#617), rather than
        // reporting the pair's refusal.
        const state = pair.observe(), steps = viewerControls(state);
        if ((side === 'A' ? steps.advanceA : steps.advanceB).dimmed) return;
        // While a delay builds, a step adds to or reduces it; the build
        // words its own Status line (#618).
        if (state.delayBuild) { void pair.advance(side, step); return; }
        timing(pair.advance(side, step), step);
      };
      generated.push(button); element(`advance-${side}`).append(button);
    }
    const mark = document.createElement('button');
    mark.id = `mark-${side}`;
    mark.onclick = () => { reveal(); markEvent(side); };
    generated.push(mark); element(`advance-${side}`).append(mark);
  }
  if (bootstrap.picker !== false) element('watch').onclick = () => { controls = true; panel = undefined; menu = false; void pair.watch(); };
  if (bootstrap.picker !== false) element('back').onclick = () => { void back(); };
  element('stop').onclick = askStop;
  element('stop-menu').onclick = askStop;
  element('keep-watching').onclick = keepWatching;
  element('confirm-stop').onclick = () => {
    confirming = false;
    void (navigation ? navigation.sources() : sources()).catch(() => {});
  };
  // Escape on the dialog, like Back on Android's, keeps watching.
  dialog.oncancel = (event) => { event.preventDefault(); keepWatching(); };
  // A close event is queued; when Back asks again first, it belongs to the
  // dialog already reopened and must not dismiss it.
  dialog.onclose = () => { if (!dialog.open) keepWatching(); };
  transport.onclick = () => {
    transportNext({ kind: 'reset' });
    // While the pair is held, Play/Pause pauses, as on Android.
    if (viewerControls(pair.observe()).playPauses) pause(); else void play();
    reveal();
  };
  // Media keys use the same transport (viewer-media-keys.ts).
  const mediaKeys = viewerMediaKeys({ play, pause, skip: forward => {
    const delta = core.viewerMediaSkipMs(forward ? 'fastForward' : 'rewind');
    if (delta !== null) hiddenSkip(delta);
  } });
  element('audio').onclick = () => toggle('audio');
  element('timing').onclick = () => toggle('timing');
  element('more').onclick = () => { stopRepeat(); menu = !menu; reveal(); };
  element('swap').onclick = () => { menu = false; pair.swap(); reveal(); };
  element('status').onclick = () => { menu = false; toggle('status'); };
  element('quality').onclick = () => { menu = false; toggle('quality'); };
  element('layout-toggle').onclick = () => { menu = false; layoutOverride = !landscape(); reveal(); };
  element('panel-back').onclick = () => { toggle(panel); };
  element('fit-video').onclick = () => { pair.toggleFitVideo(); reveal(); };
  // Copies exactly what the Status panel shows, which already excludes URLs
  // and tokens. TV implementations have no Copy button (#908).
  element('status-copy').onclick = () => {
    void navigator.clipboard?.writeText(`${element('observations').textContent ?? ''}\n${element('status-note').textContent ?? ''}`)
      .catch(() => {});
    reveal();
  };
  // The bars', panels' and dialog's fixed words (#1376); the page leaves them blank.
  element('status-note').textContent = say({ kind: 'statusNote' });
  const fixed: Array<[string, ViewerLine]> = [['audio', { kind: 'audio' }], ['timing', { kind: 'timing' }],
    ['status-copy', { kind: 'copy' }], ['centre', { kind: 'centreMix' }]];
  for (const [id, line] of fixed) element(id).textContent = say(line);
  const named: Array<[string, ViewerLine]> = [['stop', { kind: 'stopDescription' }], ['more', { kind: 'more' }],
    ['panel-back', { kind: 'backToControls' }], ['fit-video', { kind: 'fitVideoDescription' }],
    ['overall', { kind: 'overallDescription' }], ['status-copy', { kind: 'copyStatus' }], ['scrub', { kind: 'playbackPosition' }]];
  for (const [id, line] of named) element(id).setAttribute('aria-label', say(line));
  element('stop-label').textContent = say({ kind: 'stop' });
  // Android's Quality note; a diagnostic page may word its own.
  const qualityNote = document.getElementById('quality-note');
  if (qualityNote) qualityNote.textContent = say({ kind: 'qualityNote' });
  // "Stop playback?" in the picker's words, as Android's dialog.
  const picker = (line: PickerLine) => renderText(core.pickerText(line));
  element('stop-dialog-title').textContent = picker({ kind: 'stopPlayback' });
  element('stop-dialog-message').textContent = picker({ kind: 'stopPlaybackDetail' });
  element('keep-watching').textContent = picker({ kind: 'keepWatching' });
  element('confirm-stop').textContent = picker({ kind: 'stop' });
  element('centre').onclick = () => { pair.setMix({ balance: core.viewerMixCentre(pair.observe().mix).balance }); reveal(); };
  for (const key of ['overall', 'balance'] as const) {
    element<HTMLInputElement>(key).oninput = () => { pair.setMix({ [key]: Number(element<HTMLInputElement>(key).value) }); reveal(); };
  }
  for (const [id, delta] of [['toward-A', -1], ['toward-B', 1]] as const) {
    const button = element<HTMLButtonElement>(id);
    const nudge = () => { pair.setMix({ balance: core.viewerMixNudge(pair.observe().mix, delta).balance }); reveal(); };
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
        owner.repeated = true; nudge(); repeat = window.setInterval(nudge, interaction.nudgeRepeatMs);
      }, interaction.nudgeHoldMs);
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
      // As Android, only the floating feed drags, after the per-axis touch
      // slop test; a move on the main pane still taps (#1495).
      if (core.feedTapAction(landscape(), pair.paired, side === pair.observe().primary) !== 'swap') return;
      if (core.feedDragStarted(dx, dy, interaction.dragSlopDp)) gesture.moving = true;
      if (!gesture.moving) return;
      const size = pane.getBoundingClientRect(), top = measuredLayout?.floatingTop ?? 0;
      const tx = (measuredLayout?.floatingRight ?? stage.clientWidth) - size.width;
      const ty = (measuredLayout?.floatingBottom ?? stage.clientHeight) - top - size.height;
      // As Android, the core takes whole pixels of travel.
      const position = core.floatingFromDrag(gesture.left + dx, gesture.top + dy - top, Math.round(tx), Math.round(ty));
      pair.moveFloating(position.x, position.y);
    };
    pane.onpointerup = (event) => {
      if (!current(event) || !gesture) return;
      const tap = !gesture.moving && event.isPrimary && event.button === 0;
      reset();
      if (tap) {
        if (core.feedTapAction(landscape(), pair.paired, side === pair.observe().primary) === 'swap') { pair.swap(); reveal(); }
        else videoTap(event);
      }
    };
    pane.onpointercancel = pane.onlostpointercapture = (event) => {
      if (gesture?.pointerId === event.pointerId) reset();
    };
  }
  // A double tap or mouse double click on the left or right half skips 10 s,
  // and each further quick tap or click skips again; a single one then toggles
  // the overlay after the double-tap interval while skipping is available
  // (#655, the phone gesture; mouse since the user decision of 2026-12-03).
  function videoTap(event: PointerEvent) {
    const box = stage.getBoundingClientRect();
    const update = core.viewerTapApply(tapState, [{ kind: 'tap', nowMs: Math.round(performance.now()),
      leftHalf: event.clientX - box.left < box.width / 2, skippable: pair.observe().transport !== undefined }]);
    tapState = update.state;
    clearTimeout(tapTimer); tapTimer = undefined;
    switch (update.outcomes[0]) {
      case 'deferToggle':
        tapTimer = window.setTimeout(() => {
          tapTimer = undefined; tapState = core.viewerTapApply(tapState, [{ kind: 'deferredDone' }]).state;
          if (controls) hide(); else reveal();
        }, interaction.doubleTapMs);
        break;
      case 'skipBack': hiddenSkip(-constants.skipShortMs); break;
      case 'skipForward': hiddenSkip(constants.skipShortMs); break;
      default: if (controls) hide(); else reveal();
    }
  }
  stage.onclick = (event) => { if (event.target === stage) { if (controls) hide(); else reveal(); } };
  window.addEventListener('keydown', (event) => {
    if (dialog.open) return;
    // Escape is Back: the core orders the layers (viewer_back_step), as on
    // Android; a pending scrub is abandoned here and the others unwind
    // through the history entries.
    if (event.key === 'Escape') {
      event.preventDefault();
      if (core.viewerBackStep({ menu, scrubbing: scrubbingMs !== undefined, panel: panel !== undefined, controls }) === 'cancelScrub') {
        cancelScrub(); reveal(); return;
      }
      revealKey = undefined; void back(); return;
    }
    if (pair.observe().mode !== 'viewer') return;
    // Media fast-forward and rewind skip 10 s, once per press.
    const media = core.viewerMediaSkipMs(mediaKey(event));
    if (media !== null) { event.preventDefault(); if (!event.repeat) hiddenSkip(media); return; }
    // The press that revealed the overlay is consumed until it is released.
    if (revealKey === event.key) { event.preventDefault(); return; }
    if (['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) { pendingFocus = undefined; startFocusPending = false; }
    if (controls || !REVEAL_KEYS.has(event.key) || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
    // A feed pane's shown Retry or Go live acts on Select, as a tap does (#559).
    const focused = document.activeElement;
    if (event.key === 'Enter' && focused instanceof HTMLButtonElement && /^retry-[AB]$/.test(focused.id) && shown(focused)) return;
    event.preventDefault(); revealKey = event.key;
    // While skipping is available Left/Right skip 10 s and keep the overlay
    // hidden, flashing the position; a held key skips once (#655, #660).
    const action = core.viewerHiddenKey(remoteKey(event), pair.observe().transport !== undefined);
    if (action === 'skipBack' || action === 'skipForward') { hiddenSkip(action === 'skipBack' ? -constants.skipShortMs : constants.skipShortMs); return; }
    reveal();
    // Select reveals on Play/Pause; other keys on the last focused control.
    restoreFocus(action === 'revealOnPlay' ? transport : overlayFocus === undefined ? undefined : document.getElementById(overlayFocus) ?? undefined);
  }, { signal: events.signal });
  window.addEventListener('keyup', (event) => { if (revealKey === event.key) { event.preventDefault(); revealKey = undefined; } }, { signal: events.signal });
  window.addEventListener('pointerdown', () => { pendingFocus = undefined; startFocusPending = false; }, { capture: true, signal: events.signal });
  // Keyboard focus entering or leaving the controls decides whether they may hide.
  dock.addEventListener('focusin', (event) => {
    const target = event.target as HTMLElement;
    if (target.id && target.id !== 'stop' && target.closest('#top-bar, #bottom-bar') && target.matches(':focus-visible')) overlayFocus = target.id;
    render();
  }, { signal: events.signal });
  dock.addEventListener('focusout', () => { queueMicrotask(render); }, { signal: events.signal });
  window.addEventListener('blur', () => { resetPointers(); revealKey = undefined; }, { signal: events.signal });
  const retirePage = () => { resetPointers(); clearIdle(); navigation?.suspend(); };
  window.addEventListener('pagehide', retirePage, { signal: events.signal });
  window.addEventListener('pageshow', () => { navigation?.resume(); }, { signal: events.signal });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') retirePage();
    else { wakeRefused = false; navigation?.resume(); if (!disposed) keepAwake(pair.observe().mode === 'viewer'); }
  }, { signal: events.signal });
  const resize = new ResizeObserver(layout);
  resize.observe(element('viewer')); resize.observe(element('panel-body'));
  resize.observe(element('top-bar')); resize.observe(element('bottom-bar'));
  resize.observe(document.querySelector('.diagnostic')!);
  window.addEventListener('resize', layout, { signal: events.signal });
  navigation = new ViewerHistory({
    apply: (layer) => {
      resetPointers(); clearIdle();
      if (panel !== layer.panel) element('panel-body').scrollTop = 0;
      controls = layer.controls; panel = layer.panel; menu = layer.menu; confirming = layer.confirm;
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
    announce(message) {
      if (!disposed && pair.observe().mode === 'viewer') showNotice(notices.hold(message, performance.now()));
    },
    dispose() {
      if (disposed) return;
      if (!stopped) throw new Error('Viewer still owns playback.');
      disposed = true; keepAwake(false); resetPointers(); clearIdle(); clearNotice(); clearPreviews(); events.abort(); resize.disconnect(); navigation?.dispose();
      if (dialog.open) dialog.close();
      pair.release();
      if (mounted === pair) mounted = undefined;
      for (const [value, previous] of touched) for (const [key, handler] of previous) Reflect.set(value, key, handler);
      clearTimeout(scrubTimer); clearTimeout(tapTimer);
      element('bottom-bar').prepend(transport);
      for (const value of generated) value.remove();
      mediaKeys.dispose();
      element('viewer').hidden = true;
    },
  };
}
