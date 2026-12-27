import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ipcMain, session, WebContentsView, type BaseWindow, type IpcMainEvent, type Rectangle, type Session, type WebContents } from 'electron';
import type { FrameTextChip, FrameTextChipStyle, SignInTextEvent, ViewerRect } from '../../../build/core/node/tachiai_core_web.js';
import type { ProviderTextSettings } from '../../../build/core/node/tachiai_model_web.js';
import {
  defaultSourceLanguageTag, ProviderTextTranslator, sourceLanguageTag, type TextTranslationEngine, type TranslationCore,
} from '#shared/provider-text-translator';
import type { TachiaiCore, TachiaiModel } from './core.js';
import type { SignInSettingsStore } from './sign-in-settings-store.js';
import {
  SignInTextReader, type SignInCapture, type SignInCore, type SignInPageCapturing, type SignInShown, type SignInTranslator,
} from './sign-in-translation.js';
import type { TextEngineFrame, TextEngineLine } from './text-engine.js';
import type { TranslationModels } from './translation-models.js';

// A provider's sign-in page translated on desktop (#1936): the Translate
// checkbox's stored state, and for each sign-in window its pictures, its
// reader (sign-in-translation.ts) and the chips drawn over it. A picture is
// Electron's capture of what the page's view shows: nothing is injected
// into the page, no preload or bridge is given to it and its DOM is never
// read. The chips are Tachiai's own static page in a view above the
// provider's; it shows only while there are chips, and hands the pointer's
// input it receives to the provider's view, so a click on a chip is a click
// on the page. Pictures, recognized text and translations stay in memory
// and go when translation stops or the window closes.

const here = dirname(fileURLToPath(import.meta.url));
const CHANNELS = {
  measure: 'tachiai:sign-in-chips:measure', measured: 'tachiai:sign-in-chips:measured', place: 'tachiai:sign-in-chips:place',
  cursor: 'tachiai:sign-in-chips:cursor', input: 'tachiai:sign-in-chips:input',
} as const;
// The chips' own in-memory profile; it loads nothing from the network.
const CHIPS_PARTITION = 'sign-in-chips';

// The chips' page: no script of its own (the CSP allows none) and nothing
// for assistive technology, as text in the video's chips. Its preload
// (sign-in-chips.cts) draws them.
const CHIPS_PAGE = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html lang="en" aria-hidden="true"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: transparent; user-select: none; }
#chips > div { position: absolute; box-sizing: border-box; overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical;
  -webkit-box-pack: center;
  text-align: center; overflow-wrap: anywhere; line-height: 1.2; font-family: system-ui, sans-serif; text-overflow: ellipsis; }
</style></head><body><div id="chips"></div></body></html>`)}`;

export type SignInTranslationCore = SignInCore & TranslationCore & Pick<TachiaiCore, 'translationWanted' | 'frameTextTuning' |
  'frameTextChipStyle' | 'frameTextViewBox' | 'frameTextChipTextPx' | 'frameTextChipPlace' | 'frameTextClearArea' | 'signInTranslationText'>;
type Model = Pick<TachiaiModel, 'textSettingsLanguage' | 'sourceLanguageDefault' | 'sourceLanguageTag' | 'textSettingsToJson' |
  'documentByteLimits'>;
type Models = Pick<TranslationModels, 'supportsTarget' | 'supportsPair' | 'prepare' | 'translate'>;
type Service = 'abema' | 'twitch';

export interface SignInTranslationOptions {
  core: SignInTranslationCore;
  model: () => Model;
  store: SignInSettingsStore;
  // The translator's engine, undefined while the text engine is unavailable.
  models: () => Models | undefined;
  // Reads a picture's lines; `unload` frees the recognizer once no page is translated.
  recognize: (frame: TextEngineFrame) => Promise<TextEngineLine[]>;
  unload: () => void;
  // The device language (the app page's `navigator.language`).
  locale: () => string;
  // Debug builds' `TachiaiSignInText` lines.
  log?: (line: string) => void;
}

// The checkbox's stored state and the windows' translations.
export class SignInTranslations {
  private settings?: ProviderTextSettings;
  private readonly pages = new Set<SignInPageTranslation>();
  private chipsSession?: Session;
  constructor(private readonly options: SignInTranslationOptions) {
    ipcMain.on(CHANNELS.measured, (event, ...args) => this.from(event)?.measured(args));
    ipcMain.on(CHANNELS.input, (event, ...args) => this.from(event)?.input(args));
  }

  // Whether a sign-in page can be translated: the text engine is there.
  get available(): boolean { return this.options.models() !== undefined; }

  // The checkbox: off the first time, then as this device last left it.
  checked(): Promise<boolean> { return this.options.store.translate(); }
  setChecked(on: boolean): Promise<void> { return this.options.store.setTranslate(on); }

  // The app page's stored text settings, whose Source languages the pages
  // are translated from. Refused unless the model can write them.
  textSettings(settings: unknown): void {
    try {
      const model = this.options.model();
      const json = model.textSettingsToJson(settings as ProviderTextSettings);
      if (json.byteLength <= model.documentByteLimits().textSettings) this.settings = settings as ProviderTextSettings;
    } catch {}
  }

  // The translation of one sign-in window's page, from `service`'s instance.
  attach(window: BaseWindow, page: WebContentsView, service: Service, instance: string): SignInPageTranslation {
    const made = new SignInPageTranslation(this, window, page, this.reader(service, instance));
    this.pages.add(made);
    return made;
  }

  closed(page: SignInPageTranslation): void {
    this.pages.delete(page);
    this.stopped();
  }

  // Frees the recognizer once no page is translated.
  stopped(): void {
    if (![...this.pages].some(page => page.running)) this.options.unload();
  }

  chips(): Session {
    if (this.chipsSession) return this.chipsSession;
    const target = this.chipsSession = session.fromPartition(CHIPS_PARTITION);
    target.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    target.setPermissionCheckHandler(() => false);
    target.on('will-download', event => event.preventDefault());
    target.setSpellCheckerEnabled(false);
    target.webRequest.onBeforeRequest((details, callback) =>
      callback({ cancel: details.url !== CHIPS_PAGE || details.resourceType !== 'mainFrame' }));
    return target;
  }

  get core(): SignInTranslationCore { return this.options.core; }

  private from(event: IpcMainEvent): SignInPageTranslation | undefined {
    if (!event.senderFrame || event.senderFrame.parent !== null) return undefined;
    return [...this.pages].find(page => page.chipsContents === event.sender);
  }

  // A reader with a translator and cache of its own for each start, from
  // the instance's Source language into the device's, as text in the video.
  private reader(service: Service, instance: string): (show: (shown: SignInShown | undefined) => void) => SignInTextReader {
    const { core, recognize, log } = this.options;
    return show => new SignInTextReader(core, recognize, () => this.translator(service, instance), show, log);
  }

  private translator(service: Service, instance: string): SignInTranslator {
    const { core, models, locale, model } = this.options;
    const engine: TextTranslationEngine = {
      supportsTarget: (target, enabled) => models()?.supportsTarget(target, enabled) ?? Promise.resolve(undefined),
      supportsPair: (source, target, enabled) => models()?.supportsPair(source, target, enabled) ?? Promise.resolve(undefined),
      prepare: async (source, target, enabled) => { const engine = models(); if (!engine) return false; await engine.prepare(source, target, enabled); return true; },
      translate: async (text, source, target) => { const engine = models(); return engine ? await engine.translate(text, source, target) : null; },
    };
    // Models may download: the checkbox is checked.
    const translator = new ProviderTextTranslator(core, engine, () => true, () => {}, core.frameTextTuning().cacheEntries);
    const key = (text: string) => {
      const tag = locale(), target = core.translationTargetLanguage(tag), engineTarget = core.translationModelTarget(tag);
      if (!target || !engineTarget) return undefined;
      let source: string;
      try {
        source = this.settings ? sourceLanguageTag(model(), this.settings, service, instance) : defaultSourceLanguageTag(model(), service);
      } catch { return undefined; }
      if (!core.translationWanted(text, source, target)) return undefined;
      return { text, source, target, engineTarget, glossary: false, literal: false };
    };
    return {
      cached: text => { const request = key(text); return request ? translator.cached(request) : null; },
      translate: async text => { const request = key(text); return request ? await translator.translate(request) : null; },
    };
  }
}

// One sign-in window's translation.
export class SignInPageTranslation implements SignInPageCapturing {
  private readonly reader: SignInTextReader;
  private chips?: WebContentsView;
  private shown?: SignInShown;
  private bounds: Rectangle = { x: 0, y: 0, width: 0, height: 0 };
  private overlaid = false;
  private seq = 0;
  private closedAlready = false;
  private cursor = 'default';
  private readonly style: { background: string; text: string; radius: number; paddingX: number; paddingY: number; maxLines: number };

  constructor(private readonly host: SignInTranslations, private readonly window: BaseWindow, private readonly page: WebContentsView,
    reader: (show: (shown: SignInShown | undefined) => void) => SignInTextReader) {
    this.reader = reader(shown => this.show(shown));
    this.style = cssStyle(host.core.frameTextChipStyle());
    const contents = page.webContents;
    // Loading, scrolling, zooming and the keyboard move the page under the
    // chips. Nothing in the page reports them: these are the view's own
    // events (the iPhone observes its scroll view).
    contents.on('did-start-loading', () => this.event('loadStarted'));
    contents.on('did-stop-loading', () => this.event('loaded'));
    contents.on('zoom-changed', () => this.event('moved'));
    contents.on('input-event', (_event, input) => { if (moves(input)) this.event('moved'); });
    contents.on('cursor-changed', (_event, type) => {
      this.cursor = type;
      if (this.chips && !this.chips.webContents.isDestroyed()) this.chips.webContents.send(CHANNELS.cursor, type);
    });
  }

  get running(): boolean { return this.reader.running; }
  get chipsContents(): WebContents | undefined { return this.chips?.webContents; }

  // Translates the page while `on`.
  set(on: boolean): void {
    if (this.closedAlready) return;
    if (!on) { this.reader.stop(); this.host.stopped(); return; }
    if (this.reader.running) return;
    this.reader.start(this);
    if (this.page.webContents.isLoading()) this.reader.pageChanged('loadStarted');
  }

  // The page's view moved or changed size.
  layout(bounds: Rectangle): void {
    const resized = bounds.width !== this.bounds.width || bounds.height !== this.bounds.height;
    this.bounds = bounds;
    if (this.chips) this.chips.setBounds(bounds);
    if (resized) { this.event('moved'); this.measure(); }
  }

  close(): void {
    if (this.closedAlready) return;
    this.closedAlready = true;
    this.reader.stop();
    this.removeChips();
    const chips = this.chips;
    this.chips = undefined;
    if (chips && !chips.webContents.isDestroyed()) chips.webContents.close();
    this.host.closed(this);
  }

  // ---- SignInPageCapturing

  pageSize(): { width: number; height: number } | undefined {
    if (this.window.isDestroyed() || this.page.webContents.isDestroyed() || !this.window.isVisible()) return undefined;
    const { width, height } = this.page.getBounds();
    return width > 0 && height > 0 ? { width, height } : undefined;
  }

  async capture(width: number, height: number): Promise<SignInCapture | undefined> {
    if (this.page.webContents.isDestroyed()) return undefined;
    // The page's view only: never the chips above it.
    const image = await this.page.webContents.capturePage();
    if (image.isEmpty()) return undefined;
    const sized = image.resize({ width, height, quality: 'good' });
    const size = sized.getSize();
    if (size.width !== width || size.height !== height) return undefined;
    const pixels = new Uint8Array(sized.toBitmap());
    if (pixels.byteLength !== width * height * 4) return undefined;
    // Over white, as the iPhone draws its pictures.
    for (let index = 0; index < pixels.length; index += 4) {
      const alpha = pixels[index + 3]!;
      if (alpha === 255) continue;
      for (let channel = 0; channel < 3; channel++) pixels[index + channel] = Math.round(pixels[index + channel]! * alpha / 255 + 255 - alpha);
      pixels[index + 3] = 255;
    }
    return { pixels, width, height };
  }

  // ---- The chips

  private event(event: SignInTextEvent): void { if (!this.closedAlready) this.reader.pageChanged(event); }

  private show(shown: SignInShown | undefined): void {
    this.shown = shown && shown.chips.length > 0 ? shown : undefined;
    if (!this.shown) { this.removeChips(); return; }
    this.measure();
  }

  // Asks the chips' page to measure each chip's text at its size.
  private measure(): void {
    const shown = this.shown;
    if (!shown || this.closedAlready || this.window.isDestroyed()) return;
    const chips = this.chipsView();
    const core = this.host.core, tuning = core.frameTextTuning();
    const place = { left: 0, top: 0, width: this.bounds.width, height: this.bounds.height };
    const clear = core.frameTextClearArea(this.bounds.width, this.bounds.height, { top: 0, right: 0, bottom: 0 });
    if (place.width <= 0 || place.height <= 0 || clear.width <= 0 || clear.height <= 0) { this.removeChips(); return; }
    const measuring = shown.chips.map(chip => ({ id: Number(chip.id), text: chip.text,
      fontPx: core.frameTextChipTextPx(chip.lineHeight, place.height, shown.height, tuning.chipMinSp, tuning.chipMaxSp) }));
    const seq = ++this.seq;
    this.pending = { seq, shown, place, clear };
    // Only the latest measuring counts.
    const send = () => {
      if (seq === this.seq && !chips.webContents.isDestroyed()) {
        chips.webContents.send(CHANNELS.measure, { seq, style: this.style, chips: measuring, maxWidth: clear.width });
      }
    };
    if (chips.webContents.isLoading()) chips.webContents.once('did-finish-load', send); else send();
  }
  private pending?: { seq: number; shown: SignInShown; place: ViewerRect; clear: ViewerRect };

  // The chips' sizes: each is placed by the core's rules, at least its source
  // block's size so it covers it, and shown above the page.
  measured(args: unknown[]): void {
    const pending = this.pending;
    if (!pending || args.length !== 2 || args[0] !== pending.seq || !Array.isArray(args[1]) || !this.chips) return;
    const core = this.host.core, { shown, place, clear } = pending;
    const sizes = new Map<number, { width: number; height: number }>();
    for (const size of args[1] as unknown[]) {
      const value = size as { id: unknown; width: unknown; height: unknown };
      if (value && Number.isSafeInteger(value.id) && typeof value.width === 'number' && Number.isFinite(value.width) &&
        typeof value.height === 'number' && Number.isFinite(value.height)) sizes.set(value.id as number, { width: value.width, height: value.height });
    }
    const places = shown.chips.flatMap((chip: FrameTextChip) => {
      const fits = sizes.get(Number(chip.id));
      const target = fits && core.frameTextViewBox(chip.bounds, shown.width, shown.height, place);
      if (!fits || !target) return [];
      const width = Math.min(Math.max(Math.ceil(fits.width), Math.min(target.width, clear.width)), clear.width);
      const height = Math.min(Math.max(Math.ceil(fits.height), Math.min(target.height, clear.height)), clear.height);
      const placed = core.frameTextChipPlace(target, width, height, clear);
      return placed ? [{ id: Number(chip.id), ...placed }] : [];
    });
    this.chips.webContents.send(CHANNELS.place, pending.seq, places);
    if (!this.overlaid && !this.window.isDestroyed()) {
      this.window.contentView.addChildView(this.chips);
      this.chips.setBounds(this.bounds);
      this.overlaid = true;
    }
  }

  // The pointer's input on the chips, handed to the page beneath them.
  input(args: unknown[]): void {
    if (args.length !== 1 || !this.overlaid || this.page.webContents.isDestroyed()) return;
    const event = pointerEvent(args[0]);
    if (!event) return;
    if (event.type === 'mouseDown') this.page.webContents.focus();
    this.page.webContents.sendInputEvent(event);
    if (event.type === 'mouseWheel') this.event('moved');
  }

  // The chips' view, made on first use with its own static page.
  private chipsView(): WebContentsView {
    if (this.chips) return this.chips;
    const chips = this.chips = new WebContentsView({ webPreferences: {
      contextIsolation: true, sandbox: true, nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
      webSecurity: true, allowRunningInsecureContent: false, webviewTag: false, spellcheck: false, disableDialogs: true,
      navigateOnDragDrop: false, devTools: false, session: this.host.chips(), preload: join(here, 'sign-in-chips.cjs'),
    } });
    chips.setBackgroundColor('#00000000');
    const contents = chips.webContents;
    contents.on('will-navigate', event => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    // Keys go to the page: the chips never keep the focus.
    contents.on('focus', () => { if (!this.page.webContents.isDestroyed()) this.page.webContents.focus(); });
    contents.on('did-finish-load', () => { if (!contents.isDestroyed()) contents.send(CHANNELS.cursor, this.cursor); });
    void contents.loadURL(CHIPS_PAGE).catch(() => {});
    return chips;
  }

  private removeChips(): void {
    this.pending = undefined;
    if (this.chips && !this.chips.webContents.isDestroyed()) this.chips.webContents.send(CHANNELS.measure, { seq: ++this.seq, style: this.style, chips: [], maxWidth: 0 });
    if (this.overlaid && this.chips && !this.window.isDestroyed()) this.window.contentView.removeChildView(this.chips);
    this.overlaid = false;
  }
}

// Input that moves the page: scrolling and the keys that scroll or move focus.
const MOVING_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', ' ', 'Tab']);
function moves(input: Electron.InputEvent): boolean {
  const type = input.type as string;
  if (type === 'mouseWheel' || type.startsWith('gestureScroll') || type.startsWith('gesturePinch')) return true;
  if (type !== 'rawKeyDown' && type !== 'keyDown') return false;
  const key = (input as Electron.KeyboardInputEvent).keyCode;
  return typeof key === 'string' && MOVING_KEYS.has(key);
}

// The chips' page's report of the pointer, as Electron's input for the page.
const BUTTONS = new Set(['left', 'middle', 'right']);
const MODIFIERS = new Set(['shift', 'control', 'alt', 'meta', 'leftButtonDown', 'middleButtonDown', 'rightButtonDown']);
function pointerEvent(value: unknown): Electron.MouseInputEvent | Electron.MouseWheelInputEvent | undefined {
  const input = value as { type: unknown; x: unknown; y: unknown; button: unknown; clickCount: unknown; modifiers: unknown; deltaX?: unknown; deltaY?: unknown };
  if (!input || typeof input !== 'object') return undefined;
  const number = (item: unknown, limit: number) => typeof item === 'number' && Number.isFinite(item) && Math.abs(item) <= limit;
  if (!['mouseDown', 'mouseUp', 'mouseMove', 'mouseLeave', 'mouseWheel'].includes(input.type as string) || !number(input.x, 100_000) ||
    !number(input.y, 100_000) || !BUTTONS.has(input.button as string) || !Number.isInteger(input.clickCount) || !number(input.clickCount, 3) ||
    !Array.isArray(input.modifiers) || !input.modifiers.every(item => MODIFIERS.has(item as string))) return undefined;
  const base = { x: Math.round(input.x as number), y: Math.round(input.y as number), button: input.button as 'left' | 'middle' | 'right',
    clickCount: input.clickCount as number, modifiers: input.modifiers as Electron.MouseInputEvent['modifiers'] };
  if (input.type !== 'mouseWheel') return { type: input.type as 'mouseDown', ...base };
  if (!number(input.deltaX, 100_000) || !number(input.deltaY, 100_000)) return undefined;
  return { type: 'mouseWheel', ...base, deltaX: input.deltaX as number, deltaY: input.deltaY as number, canScroll: true };
}

// The core's chip style as CSS.
function cssStyle(style: FrameTextChipStyle) {
  const rgba = (argb: number | bigint) => {
    const value = Number(argb);
    return `rgba(${(value >>> 16) & 0xff}, ${(value >>> 8) & 0xff}, ${value & 0xff}, ${(((value >>> 24) & 0xff) / 255).toFixed(3)})`;
  };
  return { background: rgba(style.backgroundArgb), text: rgba(style.textArgb), radius: style.cornerRadiusDp, paddingX: style.paddingHorizontalDp,
    paddingY: style.paddingVerticalDp, maxLines: style.maxLines };
}
