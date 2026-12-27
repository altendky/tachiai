import type {
  FrameTextBlock, FrameTextChip, FrameTextHeld, FrameTextRecognizedLine, FrameTextRequests, FrameTextSize, SignInText, SignInTextEvent,
  SignInTextSchedule,
} from '../../../build/core/node/tachiai_core_web.js';
import type { TachiaiCore } from './core.js';
import type { TextEngineFrame, TextEngineLine } from './text-engine.js';

// Translating a provider's sign-in page on desktop (#1936; the iPhone's
// SignInTextReader): pictures of the page as it shows, its text read with
// the core's text recognizer in the text engine process and translated with
// the shared translator, and the chips drawn over the page. The core decides
// when to capture, what each capture's text is and which chips show.
// Pictures, recognized text and translations stay in memory: nothing here
// logs, stores or sends them, and they go when translation stops. A picture
// can show the email being typed. Nothing is injected into the page and its
// DOM is never read. Debug lines are the core's closed `TachiaiSignInText`
// lines only: fixed names and counts, never text, sizes or places.

export type SignInCore = Pick<TachiaiCore, 'signInTextCaptureSize' | 'signInTextScheduleStart' | 'signInTextScheduleEvent' |
  'signInTextScheduleDue' | 'signInTextScheduleCaptured' | 'signInTextStart' | 'signInTextRead' | 'signInTextStateLine' | 'signInTextReadLine' |
  'signInTextFailedLine' | 'signInTextTranslateLine' | 'signInTextResetLine' | 'frameTextSignature' | 'frameTextRecognizedBlocks' |
  'frameTextRequestsStart' | 'frameTextRequestsHold' | 'frameTextRequestsDone' | 'frameTextChips'>;

// A picture of the page: BGRA rows, top row first.
export interface SignInCapture { pixels: Uint8Array; width: number; height: number }

// A provider's sign-in page, as its translation captures it.
export interface SignInPageCapturing {
  // The page's size in its own (CSS at zoom 1) pixels, or undefined while it has none.
  pageSize(): { width: number; height: number } | undefined;
  // A picture of the page as it shows, `width` × `height` pixels, or
  // undefined when none could be taken. It is held in memory only.
  capture(width: number, height: number): Promise<SignInCapture | undefined>;
}

// Reads a picture's lines: the text engine's recognizer, fakes in tests.
export type SignInRecognize = (frame: TextEngineFrame) => Promise<TextEngineLine[]>;

// One start's translations and their cache: `cached` gives a ready one,
// `translate` asks for one (null keeps the original).
export interface SignInTranslator { cached(text: string): string | null; translate(text: string): Promise<string | null> }

// The chips to draw, in the capture's pixels, or undefined to remove them.
export interface SignInShown { chips: FrameTextChip[]; width: number; height: number }

type Timer = ReturnType<typeof setTimeout>;

// Translates a sign-in page while the header's Translate checkbox is
// checked. Each capture is taken once the page has settled after loading,
// scrolling or a change of size, and again every couple of seconds while
// nothing moves; an unchanged page is not read again.
export class SignInTextReader {
  private page?: SignInPageCapturing;
  private translator?: SignInTranslator;
  private schedule: SignInTextSchedule;
  private requests: FrameTextRequests;
  private state?: SignInText;
  private timer?: Timer;
  private reading = false;
  // Counts the starts, so work from an earlier one is dropped.
  private session = 0;
  // Counts the removals of the chips; a capture from before one is not shown.
  private generation = 0;
  private shownGeneration = -1;
  // The generation the last capture was read in: a later one means the page
  // moved since, and is read again.
  private readGeneration = -1;
  private size?: FrameTextSize;

  // `show` draws the chips over the page, or removes them with undefined;
  // `log` takes the core's debug lines.
  constructor(private readonly core: SignInCore, private readonly recognize: SignInRecognize,
    private readonly makeTranslator: () => SignInTranslator, private readonly show: (shown: SignInShown | undefined) => void,
    private readonly log: (line: string) => void = () => {}, private readonly clock: () => number = () => performance.now()) {
    this.schedule = core.signInTextScheduleStart();
    this.requests = core.frameTextRequestsStart();
  }

  // Whether the page is being translated.
  get running(): boolean { return this.page !== undefined; }

  // Starts translating `page`, unless it already is.
  start(page: SignInPageCapturing): void {
    if (this.page === page) return;
    this.stop();
    this.session++;
    this.page = page;
    this.translator = this.makeTranslator();
    this.state = this.core.signInTextStart();
    this.schedule = this.core.signInTextScheduleEvent(this.core.signInTextScheduleStart(), 'started', this.now()).schedule;
    this.log(this.core.signInTextStateLine(true));
    this.wake();
  }

  // Stops, removes the chips and drops every capture and text.
  stop(): void {
    if (!this.page) return;
    this.page = undefined;
    this.session++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.reading = false;
    this.state = undefined;
    this.translator = undefined;
    this.requests = this.core.frameTextRequestsStart();
    this.generation++;
    this.size = undefined;
    this.show(undefined);
    this.log(this.core.signInTextStateLine(false));
  }

  // The page started or finished loading, scrolled, zoomed or changed size.
  pageChanged(event: SignInTextEvent): void {
    if (!this.page) return;
    const update = this.core.signInTextScheduleEvent(this.schedule, event, this.now());
    this.schedule = update.schedule;
    if (update.clear) {
      this.generation++;
      if (this.size) {
        this.size = undefined;
        this.show(undefined);
        this.log(this.core.signInTextResetLine(event));
      }
    }
    this.wake();
  }

  // ---- Capturing

  // Waits until the schedule's next capture, unless one is being read.
  private wake(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.page || this.reading) return;
    const session = this.session;
    const wait = Number(this.core.signInTextScheduleDue(this.schedule, this.now()));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.session !== session || !this.page) return;
      if (Number(this.core.signInTextScheduleDue(this.schedule, this.now())) > 0) { this.wake(); return; }
      this.reading = true;
      void this.read(this.page, session).finally(() => {
        if (this.session !== session) return;
        this.reading = false;
        this.wake();
      });
    }, Math.max(0, wait));
    this.timer.unref?.();
  }

  private async read(page: SignInPageCapturing, session: number): Promise<void> {
    this.schedule = this.core.signInTextScheduleCaptured(this.schedule, this.now());
    const points = page.pageSize();
    const size = points && this.core.signInTextCaptureSize(Math.round(points.width), Math.round(points.height));
    if (!size) return;
    const generation = this.generation;
    let capture: SignInCapture | undefined;
    try { capture = await page.capture(size.width, size.height); } catch { capture = undefined; }
    if (this.session !== session) return;
    if (!capture || capture.width !== size.width || capture.height !== size.height) {
      this.log(this.core.signInTextFailedLine('capture'));
      return;
    }
    let read: { held: FrameTextHeld[]; blocks: number; unchanged: boolean };
    try {
      read = await this.readCapture(capture, generation !== this.readGeneration, session);
    } catch {
      if (this.session !== session) return;
      // No error text: it could describe the page.
      this.log(this.core.signInTextFailedLine('recognize'));
      return;
    }
    if (this.session !== session) return;
    const current = generation === this.generation;
    if (current) this.readGeneration = generation;
    this.hold(read, size, current);
  }

  // The core's steps for one capture (`sign_in_text_read`), recognizing
  // only a changed page.
  private async readCapture(capture: SignInCapture, moved: boolean, session: number) {
    const signature = this.core.frameTextSignature(capture.pixels, capture.width, capture.height, capture.width * 4, 'bgra');
    if (!signature) throw Error('frame');
    const before = this.state ?? this.core.signInTextStart();
    let recognized: FrameTextBlock[] | null = null;
    for (;;) {
      const step = this.core.signInTextRead(before, { signature, recognized, moved });
      if (step.kind === 'recognize') {
        const lines = await this.recognize({ pixels: capture.pixels, width: capture.width, height: capture.height,
          bytesPerRow: capture.width * 4, format: 'bgra' });
        if (this.session !== session) throw Error('stopped');
        recognized = this.core.frameTextRecognizedBlocks(lines.map(recognizedLine));
        continue;
      }
      this.state = step.state;
      return { held: step.held, blocks: step.blocks, unchanged: step.unchanged };
    }
  }

  // Asks for the held texts' translations and shows the chips, unless the
  // page moved since the capture.
  private hold(read: { held: FrameTextHeld[]; blocks: number; unchanged: boolean }, size: FrameTextSize, current: boolean): void {
    let shown = 0;
    const translator = this.translator;
    if (current && translator) {
      const cached = read.held.filter(entry => translator.cached(entry.text) !== null).map(entry => entry.text);
      const hold = this.core.frameTextRequestsHold(this.requests, read.held, cached);
      this.requests = hold.state;
      for (const text of hold.translate) this.request(text);
      const chips = this.chips();
      this.size = size;
      this.shownGeneration = this.generation;
      this.show({ chips, width: size.width, height: size.height });
      shown = chips.length;
    }
    this.log(this.core.signInTextReadLine(read.unchanged, read.blocks, read.held.length, shown));
  }

  // The held blocks whose translation is ready.
  private chips(): FrameTextChip[] {
    const translator = this.translator;
    if (!translator) return [];
    const translations = this.requests.held.flatMap(entry => {
      const translation = translator.cached(entry.text);
      return translation === null ? [] : [{ text: entry.text, translation }];
    });
    return this.core.frameTextChips(this.requests.held, translations);
  }

  private request(text: string): void {
    const translator = this.translator;
    if (!translator) return;
    const session = this.session;
    void translator.translate(text).catch(() => null).then(translated => {
      if (this.session !== session || !this.page) return;
      this.log(this.core.signInTextTranslateLine(translated !== null));
      const done = this.core.frameTextRequestsDone(this.requests, text, translated !== null);
      this.requests = done.state;
      // Not over a page that moved since: the next capture shows them.
      if (done.changed && this.shownGeneration === this.generation && this.size) {
        this.show({ chips: this.chips(), width: this.size.width, height: this.size.height });
      }
    });
  }

  private now(): number { return Math.floor(this.clock()); }
}

// A recognized line as the core's frame-text rules read it.
function recognizedLine(line: TextEngineLine): FrameTextRecognizedLine {
  return { text: line.text, bounds: line.bounds, vertical: line.vertical,
    characters: line.characters.map(character => ({ text: character.text, bounds: character.bounds })) };
}
