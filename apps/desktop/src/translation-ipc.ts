import type { ClientRequestConstructorOptions, IncomingMessage, IpcMain, WebContents } from 'electron';
import { fromAppFrame } from './route-ipc.js';
import type { GlossaryList } from '../../../build/core/node/tachiai_core_web.js';
import type { RecognitionModelFetch } from './text-recognition.js';
import type { ModelFetch, TranslationModels } from './translation-models.js';

// The translation bridge's channels (#950). The preload (preload.cts) uses
// the same names. The app page keeps the translator's state (its cache,
// texts in flight and models' availability) through the shared core, as the
// iPhone's ProviderTextTranslator does; main runs the engine and its models
// (translation-models.ts). Text and translations cross this bridge in memory
// only and are never logged; failures carry no text, language or address.
export const TRANSLATION_CHANNELS = {
  supportsTarget: 'tachiai:translation:supports-target',
  supportsPair: 'tachiai:translation:supports-pair',
  prepare: 'tachiai:translation:prepare',
  translate: 'tachiai:translation:translate',
  // The sumo glossary's stored JSA names lists (jsa-names.ts, #1906).
  glossaryLists: 'tachiai:translation:glossary-lists',
  // The app page's stored text settings, whose Source languages a
  // provider's sign-in page is translated from (#1936).
  textSettings: 'tachiai:translation:text-settings',
} as const;
// Main's notice to the app page that those lists changed.
export const TRANSLATION_GLOSSARY_CHANGED = 'tachiai:translation:glossary-changed';

// A language as the models name it: `ja`, `nb`, `zh-Hant`.
const LANGUAGE = /^[a-z]{2,3}(-[A-Z][a-z]{3})?$/;
const language = (value: unknown): value is string => typeof value === 'string' && LANGUAGE.test(value);
// The longest text the rules send is 2,000 UTF-16 units; a glossary's English
// forms may lengthen it.
const TEXT_MAX = 8_000;

type Models = Pick<TranslationModels, 'supportsTarget' | 'supportsPair' | 'prepare' | 'translate'>;

// Registers the bridge's handlers. As every bridge, a call is refused unless
// it comes from the app's top frame with exactly the expected arguments.
// `glossaryLists` gives the stored JSA names lists, names only;
// `textSettings` takes the app page's text settings, which it checks.
export function installTranslationIpc(ipc: IpcMain, appWindows: ReadonlySet<WebContents>, models: () => Models | undefined,
  glossaryLists: () => GlossaryList[] = () => [], textSettings: (settings: unknown) => void = () => {}): void {
  const handle = (channel: string, check: (args: unknown[]) => boolean, run: (models: Models, args: unknown[]) => Promise<object>) => {
    ipc.handle(channel, async (event, ...args: unknown[]) => {
      if (!fromAppFrame(event, appWindows) || !check(args)) throw Error('Refused');
      const engine = models();
      if (!engine) return { ok: false, category: 'unavailable' };
      try { return await run(engine, args); } catch { return { ok: false, category: 'unavailable' }; }
    });
  };
  handle(TRANSLATION_CHANNELS.supportsTarget, args => args.length === 2 && language(args[0]) && typeof args[1] === 'boolean',
    async (engine, [target, enabled]) => ({ ok: true, value: await engine.supportsTarget(target as string, enabled as boolean) ?? null }));
  handle(TRANSLATION_CHANNELS.supportsPair,
    args => args.length === 3 && language(args[0]) && language(args[1]) && typeof args[2] === 'boolean',
    async (engine, [source, target, enabled]) =>
      ({ ok: true, value: await engine.supportsPair(source as string, target as string, enabled as boolean) ?? null }));
  handle(TRANSLATION_CHANNELS.prepare,
    args => args.length === 3 && language(args[0]) && language(args[1]) && typeof args[2] === 'boolean',
    async (engine, [source, target, enabled]) => { await engine.prepare(source as string, target as string, enabled as boolean); return { ok: true }; });
  handle(TRANSLATION_CHANNELS.translate,
    args => args.length === 3 && typeof args[0] === 'string' && args[0].length <= TEXT_MAX && language(args[1]) && language(args[2]),
    async (engine, [text, source, target]) => ({ ok: true, value: await engine.translate(text as string, source as string, target as string) }));
  // Needs no engine: the glossary applies before any translation.
  ipc.handle(TRANSLATION_CHANNELS.glossaryLists, async (event, ...args: unknown[]) => {
    if (!fromAppFrame(event, appWindows) || args.length !== 0) throw Error('Refused');
    return { ok: true, value: glossaryLists() };
  });
  ipc.on(TRANSLATION_CHANNELS.textSettings, (event, ...args: unknown[]) => {
    if (fromAppFrame(event, appWindows) && args.length === 1) textSettings(args[0]);
  });
}

type Request = (options: ClientRequestConstructorOptions) => {
  on(event: 'response', listener: (response: IncomingMessage) => void): unknown;
  on(event: 'redirect', listener: (statusCode: number, method: string, redirectUrl: string) => void): unknown;
  on(event: 'error' | 'abort', listener: () => void): unknown;
  on(event: 'login', listener: (auth: unknown, callback: () => void) => void): unknown;
  setHeader(name: string, value: string): void;
  followRedirect(): void;
  abort(): void;
  end(): void;
};

// Model downloads through Electron's network stack on their own
// non-persistent session (no cookies, no cache, the system proxy), never the
// app session, whose proxy is the route dispatcher: like Android's and the
// iPhone's model downloads, they never take a provider's route. Every
// redirect is refused, so only the addresses the core names are fetched,
// unless `redirect` accepts its target (the text recognizer's models, whose
// address redirects once to its download CDN, #950); that address is never
// logged or kept. No proxy sign-in is answered. `userAgent` is the core's
// (`translationModelLimits().userAgent`): Electron's default names Chrome,
// which Mozilla's attachments CDN refuses with 406 (#1951).
export function electronModelFetch(request: Request, session: ClientRequestConstructorOptions['session'], userAgent: string): ModelFetch & RecognitionModelFetch {
  return (url: string, signal: AbortSignal, redirect?: (to: string) => boolean) => new Promise((resolve, reject) => {
    const outgoing = request({ method: 'GET', url, session, redirect: redirect ? 'manual' : 'error', useSessionCookies: false, cache: 'no-store',
      referrerPolicy: 'no-referrer', credentials: 'omit' });
    outgoing.setHeader('User-Agent', userAgent);
    let settled = false;
    const fail = () => { if (!settled) { settled = true; reject(Error('unavailable')); } try { outgoing.abort(); } catch { /* Done. */ } };
    if (signal.aborted) { fail(); return; }
    signal.addEventListener('abort', fail, { once: true });
    outgoing.on('login', (_auth, callback) => callback());
    let redirected = false;
    outgoing.on('redirect', (_status, _method, to) => {
      // One redirect at most, to a target the caller accepts.
      if (settled || redirected || !redirect || typeof to !== 'string' || !redirect(to)) { fail(); return; }
      redirected = true;
      try { outgoing.followRedirect(); } catch { fail(); }
    });
    outgoing.on('error', fail);
    outgoing.on('abort', fail);
    outgoing.on('response', response => {
      if (settled) return;
      settled = true;
      resolve({ status: response.statusCode, body: response as unknown as AsyncIterable<Uint8Array> });
    });
    outgoing.end();
  });
}
