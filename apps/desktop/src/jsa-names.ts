import { mkdir, open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { ClientRequestConstructorOptions, IncomingMessage } from 'electron';
import type { GlossaryList, JsaNamesAnswer, JsaNamesCheckOutcome, JsaNamesStore } from '../../../build/core/node/tachiai_core_web.js';
import type { TachiaiCore } from './core.js';
import { syncDirectory } from './durable-file.js';

// Checking for a new JSA names list while the app window is shown (#1906,
// as Android's JsaNamesUpdates.kt and the iPhone's JsaNamesUpdates.swift do,
// #1752, user decision 2026-12-16): about once a day, directly over the
// system network (no provider route), the JSA's English banzuke and then
// profile pages only for new or renamed rikishi, one request at a time. The
// shared core decides when a check is due, which requests to make, what each
// answer means, the list built from the answers, which lists to keep, how
// they are stored and the log line; this file makes the requests, stores the
// core's text in the local cache folder beside the translation models and
// tells the app page, whose sumo glossary uses the stored lists
// (app-provider-text.ts). Answers are read only by the core's parsers and
// never stored or logged; only the names-only lists (rikishi id, kanji, kana,
// official romaji, basho) are kept. A failed check is quiet: the shipped and
// stored lists stay, and the core's back-off decides when to try again.

type Core = Pick<TachiaiCore, 'jsaNamesUpdateLimits' | 'jsaNamesCheckStart' | 'jsaNamesCheckNext' | 'jsaNamesCheckAnswer' |
  'jsaNamesRequestWaitMs' | 'jsaNamesCheckDelayMs' | 'jsaNamesChecked' | 'jsaNamesCheckLine' | 'jsaNamesErrorLine' |
  'jsaNamesStoreEncode' | 'jsaNamesStoreDecode'>;

// One request of a check: its answer's text, the server's refusal or a
// network failure. `form` makes it a form POST, otherwise it is a GET.
export type JsaNamesFetch = (url: string, form: string | undefined, maxBytes: number) => Promise<JsaNamesAnswer>;

// The clocks a check uses: the wall clock for when checks are due, a clock
// that does not jump for the requests' spacing, and a wait that a stop ends.
export interface JsaNamesClock {
  wallMs(): number;
  monotonicMs(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

export const deviceClock: JsaNamesClock = {
  wallMs: () => Date.now(),
  monotonicMs: () => Math.trunc(performance.now()),
  sleep: (ms, signal) => new Promise((resolve, reject) => {
    if (signal.aborted) { reject(Error('Stopped')); return; }
    const stop = () => { clearTimeout(timer); reject(Error('Stopped')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
    signal.addEventListener('abort', stop, { once: true });
  }),
};

// One check: the core's requests (jsaNamesCheckNext: the six divisions of
// the English banzuke, then the profile pages it wants), one at a time and at
// least the core's interval apart, until it gives the outcome. Once `signal`
// is aborted no further request is made; one that has begun finishes, as on
// Android.
export async function jsaNamesCheck(core: Core, lists: GlossaryList[], fetch: JsaNamesFetch, clock: JsaNamesClock,
  signal: AbortSignal): Promise<JsaNamesCheckOutcome> {
  let check = core.jsaNamesCheckStart(lists), lastStartMs: number | null = null;
  for (;;) {
    const step = core.jsaNamesCheckNext(check);
    if (step.kind === 'done') return step.outcome;
    let answer: JsaNamesAnswer = { kind: 'stopped' };
    if (!signal.aborted) {
      const wait = core.jsaNamesRequestWaitMs(lastStartMs, clock.monotonicMs());
      const waited = wait <= 0 || await clock.sleep(wait, signal).then(() => true, () => false);
      if (waited && !signal.aborted) {
        lastStartMs = clock.monotonicMs();
        answer = await fetch(step.url, step.form ?? undefined, step.maxBytes).catch((): JsaNamesAnswer => ({ kind: 'unreached' }));
      }
    }
    check = core.jsaNamesCheckAnswer(check, answer);
  }
}

type Request = (options: ClientRequestConstructorOptions) => {
  on(event: 'response', listener: (response: IncomingMessage) => void): unknown;
  on(event: 'redirect' | 'error' | 'abort', listener: () => void): unknown;
  on(event: 'login', listener: (auth: unknown, callback: () => void) => void): unknown;
  setHeader(name: string, value: string): void;
  write(chunk: string): void;
  abort(): void;
  end(): void;
};

// One HTTPS request to the JSA through Electron's network stack on its own
// non-persistent session (no cookies, cache or credentials, the system
// proxy), never the app session, whose proxy is the route dispatcher: no
// provider route, as on Android and the iPhone. A redirect is refused and no
// proxy sign-in is answered. Electron cannot time connecting apart from
// waiting for the answer, so the longer of the core's two timeouts applies to
// each wait, as on the iPhone.
export function electronJsaNamesFetch(request: Request, session: ClientRequestConstructorOptions['session'],
  limits: { userAgent: string; connectTimeoutMs: number; readTimeoutMs: number }): JsaNamesFetch {
  const timeoutMs = Math.max(limits.connectTimeoutMs, limits.readTimeoutMs);
  return (url, form, maxBytes) => new Promise(resolve => {
    if (!url.startsWith('https://')) { resolve({ kind: 'refused' }); return; }
    const outgoing = request({ method: form === undefined ? 'GET' : 'POST', url, session, redirect: 'manual', useSessionCookies: false,
      cache: 'no-store', referrerPolicy: 'no-referrer', credentials: 'omit' });
    let settled = false, timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (answer: JsaNamesAnswer) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true; resolve(answer);
      try { outgoing.abort(); } catch { /* Done. */ }
    };
    const waiting = () => { clearTimeout(timer); timer = setTimeout(() => finish({ kind: 'unreached' }), timeoutMs); };
    outgoing.on('login', (_auth, callback) => callback());
    outgoing.on('redirect', () => finish({ kind: 'refused' }));
    outgoing.on('error', () => finish({ kind: 'unreached' }));
    outgoing.on('abort', () => finish({ kind: 'unreached' }));
    outgoing.on('response', response => {
      if (settled) return;
      const length = Number(response.headers['content-length']);
      if (response.statusCode !== 200 || length > maxBytes) { finish({ kind: 'refused' }); return; }
      const chunks: Buffer[] = [];
      let total = 0;
      waiting();
      response.on('data', (chunk: Buffer) => {
        if (settled) return;
        total += chunk.length;
        if (total > maxBytes) { finish({ kind: 'refused' }); return; }
        chunks.push(chunk); waiting();
      });
      response.on('end', () => finish({ kind: 'text', text: Buffer.concat(chunks, total).toString('utf8') }));
      response.on('error', () => finish({ kind: 'unreached' }));
    });
    outgoing.setHeader('User-Agent', limits.userAgent);
    if (form !== undefined) {
      outgoing.setHeader('Content-Type', 'application/x-www-form-urlencoded');
      outgoing.write(form);
    }
    waiting();
    outgoing.end();
  });
}

// The core's stored text in its own folder. The app's single-instance lock
// keeps one process, and JsaNamesUpdates one check at a time.
export class JsaNamesStorage {
  readonly file: string;
  constructor(private readonly core: Core, readonly directory: string) { this.file = join(directory, 'jsa-names.json'); }

  get empty(): JsaNamesStore { return { check: { checkedAtEpochMs: null, failures: 0 }, lists: [] }; }

  // What is stored, or nothing when there is none or it cannot be read.
  async read(): Promise<JsaNamesStore> {
    const limit = this.core.jsaNamesUpdateLimits().storeMaxBytes;
    try {
      const handle = await open(this.file, 'r');
      try {
        const buffer = Buffer.alloc(limit + 1), { bytesRead } = await handle.read(buffer, 0, limit + 1, 0);
        if (bytesRead > limit) return this.empty;
        return this.core.jsaNamesStoreDecode(buffer.subarray(0, bytesRead).toString('utf8')) ?? this.empty;
      } finally { await handle.close(); }
    } catch { return this.empty; }
  }

  // Replaces what is stored at once: the new text is written beside it,
  // flushed and renamed over it.
  async write(store: JsaNamesStore): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const temporary = `${this.file}.new`;
    try {
      const handle = await open(temporary, 'w', 0o600);
      try { await handle.writeFile(this.core.jsaNamesStoreEncode(store), 'utf8'); await handle.sync(); } finally { await handle.close(); }
      await rename(temporary, this.file);
    } finally { await rm(temporary, { force: true }).catch(() => {}); }
    await syncDirectory(this.directory);
  }
}

// The app's checks while its window is shown (Android's JsaNamesUpdates):
// one at once when due, also at launch, then about once a day. A stored list
// is given to `changed` at once, for the app page's glossary.
export class JsaNamesUpdates {
  private readonly limits;
  private running = false;
  private stop?: AbortController;
  private task: Promise<void> = Promise.resolve();
  private used: GlossaryList[] = [];

  // `log` takes the core's line for a development build's console.
  constructor(private readonly core: Core, readonly storage: JsaNamesStorage, private readonly fetch: JsaNamesFetch,
    private readonly changed: (lists: GlossaryList[]) => void, private readonly log: (line: string) => void = () => {},
    private readonly clock: JsaNamesClock = deviceClock) {
    this.limits = core.jsaNamesUpdateLimits();
  }

  // The stored lists in use: none until they are read.
  get lists(): GlossaryList[] { return this.used; }

  // The window is shown: checks now if one is due, otherwise when it is.
  resume(): void {
    if (this.running) return;
    this.running = true;
    const stop = this.stop = new AbortController();
    // A check stopped by pause ends first.
    this.task = this.task.then(() => this.run(stop.signal));
  }

  // The window is hidden or minimized, or the app quits: nothing more is
  // requested; a check stops before its next request.
  pause(): void {
    this.running = false;
    this.stop?.abort();
  }

  // Steps until stopped.
  private async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const delay = await this.step(signal);
      if (!await this.clock.sleep(delay, signal).then(() => true, () => false)) return;
    }
  }

  // The stored lists in use, and a check when one is due. The milliseconds
  // until the next step.
  async step(signal: AbortSignal = new AbortController().signal): Promise<number> {
    try {
      const stored = await this.storage.read();
      this.use(stored.lists);
      const delay = this.core.jsaNamesCheckDelayMs(stored.check, this.clock.wallMs());
      if (delay > 0) return delay;
      const started = this.clock.monotonicMs();
      const outcome = await jsaNamesCheck(this.core, stored.lists, this.fetch, this.clock, signal);
      const checked = this.core.jsaNamesChecked(stored, outcome, this.clock.wallMs());
      await this.storage.write(checked);
      this.report(this.core.jsaNamesCheckLine(outcome.result, outcome.requests, this.clock.monotonicMs() - started));
      this.use(checked.lists);
      return this.core.jsaNamesCheckDelayMs(checked.check, this.clock.wallMs());
    } catch {
      // Quiet: the lists already in use stay, and the next try is a back-off away.
      this.report(this.core.jsaNamesErrorLine());
      return this.limits.retryFirstMs;
    }
  }

  private use(lists: GlossaryList[]): void {
    if (JSON.stringify(lists) === JSON.stringify(this.used)) return;
    this.used = lists;
    this.changed(lists);
  }

  // The result's name, the number of requests and the time taken; never a
  // URL, a name or an answer.
  private report(line: string): void { try { this.log(line); } catch { /* Dropped. */ } }
}
