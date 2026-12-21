// Display-only translation of provider-supplied text (#643, #765; Android's
// ProviderTextTranslation.kt and ProviderText.kt, the iPhone's
// ProviderText.swift and ProviderTextTranslator.swift), on desktop (#950).
// Search, matching, persistence and IDs always keep the original; Tachiai's
// own strings never enter this layer. The shared core decides what is
// translated (provider_text_translation_key), what an answer means and what
// is cached, asked and downloaded (translator_state_*), when a failed model
// is retried and what the settings say; the desktop's main process runs the
// shared Bergamot translator and its models (apps/desktop/src/
// translation-models.ts). Provider text and translations stay in memory:
// nothing here logs, stores or sends them anywhere but that engine.
//
// The web app in a browser has no translator, permanently (UX-044): without
// the desktop bridge there is no engine, its settings show no translation
// sections and every text shows its original.
import type { AppConfigStore, AppResource, AppService } from './app-config';
import type { TachiaiModel } from './app-model';
import { loadAppModel } from './app-model-loader';
import { renderText } from './core-text';
import type { CatalogResourceKey, Glossary, GlossaryList, TranslationAvailability, TranslationKey, TranslationSettingsLine, TranslatorOperation,
  TranslatorOutcome, TranslatorState } from '../../../build/core/web/tachiai_core_web.js';
import type { ProviderTextSettings, SourceLanguage } from '../../../build/core/node/tachiai_model_web.js';

type Core = typeof import('../../../build/core/web/tachiai_core_web.js');
export type TranslationCore = Pick<Core, 'translatorStateNew' | 'translatorStateApply' | 'translatorPrepareSources' | 'translationLimits' |
  'translationIdentify' | 'translationSource' | 'translationTargetLanguage' | 'translationModelTarget' | 'providerTextTranslationKey' |
  'sumoGlossary' | 'translationSettingsText' | 'translationSourceLanguages' | 'catalogTitleIsTachiai'>;
type Model = Pick<TachiaiModel, 'textSettingsLanguage' | 'sourceLanguageDefault' | 'sourceLanguageTag' | 'abemaLinkTitle'>;

// The engine's boundary: the desktop bridge to main's shared translator,
// fakes in tests. Undefined answers are not known yet (the models list was
// not read); a failed preparation or translation is false or null.
export interface TextTranslationEngine {
  supportsTarget(target: string, enabled: boolean): Promise<boolean | undefined>;
  supportsPair(source: string, target: string, enabled: boolean): Promise<boolean | undefined>;
  prepare(source: string, target: string, enabled: boolean): Promise<boolean>;
  translate(text: string, source: string, target: string): Promise<string | null>;
  // The sumo glossary's stored JSA names lists (#1906), which main checks
  // for, and their changes; without them the glossary has the shipped names.
  glossaryLists?(): Promise<GlossaryList[]>;
  onGlossaryChanged?(changed: () => void): () => void;
}

type Answer<T> = { ok: true; value: T } | { ok: false; category?: string };
interface DesktopTranslationBridge {
  supportsTarget(target: string, enabled: boolean): Promise<Answer<boolean | null>>;
  supportsPair(source: string, target: string, enabled: boolean): Promise<Answer<boolean | null>>;
  prepare(source: string, target: string, enabled: boolean): Promise<{ ok: boolean }>;
  translate(text: string, source: string, target: string): Promise<Answer<string>>;
  glossaryLists?(): Promise<Answer<GlossaryList[]>>;
  subscribeGlossary?(listener: () => void): () => void;
}

// The desktop app's translator (apps/desktop/src/preload.cts), or undefined
// in a browser.
export function desktopTextTranslation(): TextTranslationEngine | undefined {
  const bridge = (globalThis as { tachiaiDesktop?: { translation?: DesktopTranslationBridge } }).tachiaiDesktop?.translation;
  if (!bridge || (['supportsTarget', 'supportsPair', 'prepare', 'translate'] as const).some(name => typeof bridge[name] !== 'function')) return undefined;
  const known = (answer: Answer<boolean | null>) => answer.ok ? answer.value ?? undefined : undefined;
  return {
    supportsTarget: (target, enabled) => bridge.supportsTarget(target, enabled).then(known, () => undefined),
    supportsPair: (source, target, enabled) => bridge.supportsPair(source, target, enabled).then(known, () => undefined),
    prepare: (source, target, enabled) => bridge.prepare(source, target, enabled).then(answer => answer.ok === true, () => false),
    translate: (text, source, target) => bridge.translate(text, source, target).then(answer => answer.ok ? answer.value : null, () => null),
    ...(typeof bridge.glossaryLists === 'function' && typeof bridge.subscribeGlossary === 'function' ? {
      glossaryLists: () => bridge.glossaryLists!().then(answer => answer.ok && Array.isArray(answer.value) ? answer.value : [], () => []),
      onGlossaryChanged: (changed: () => void) => bridge.subscribeGlossary!(changed),
    } : {}),
  };
}

let coreLoading: Promise<TranslationCore> | undefined;
function loadTranslationCore(): Promise<TranslationCore> {
  return coreLoading ??= (async () => {
    const core: Core = await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}core/tachiai_core_web.js`);
    await core.default(); return core;
  })().catch(error => { coreLoading = undefined; throw error; });
}

// Which provider supplied a text; the instance selects its Source language
// and switch. The names of the stream it belongs to (title, channel or source
// name) choose the glossary (#1771); they are never logged.
export interface ProviderTextSource { service: AppService; instance: string; streamNames: readonly string[] }

// This source for text of the stream with these names, beside any it already has.
export function forStream(source: ProviderTextSource, ...names: (string | undefined)[]): ProviderTextSource {
  const all = [...source.streamNames];
  for (const name of names) if (name !== undefined && !all.includes(name)) all.push(name);
  return { ...source, streamNames: all };
}

const keyId = (key: TranslationKey) => JSON.stringify([key.text, key.source, key.target, key.engineTarget, key.glossary, key.literal]);

// Lazily translates provider text (Android's ProviderTextTranslator). The
// original is always available first; a translation replaces it only when
// ready. The core's translator state decides what is cached, asked and
// downloaded; this runs the engine and keeps the work it started.
export class ProviderTextTranslator {
  private readonly state: TranslatorState;
  private readonly pending = new Map<string, Promise<string | null>>();
  private readonly downloads = new Map<string, Promise<boolean>>();
  constructor(private readonly core: TranslationCore, private readonly engine: TextTranslationEngine,
    private readonly enabled: () => boolean, private readonly publish: (availability: TranslationAvailability) => void,
    cacheEntries = core.translationLimits().cacheEntries, private readonly clock: () => number = Date.now) {
    this.state = core.translatorStateNew(cacheEntries);
  }

  // The cached display text, or null while the original shows. A literal is its own text.
  cached(key: TranslationKey): string | null {
    const outcome = this.step({ kind: 'cached', key });
    return outcome.kind === 'shown' ? outcome.translation : null;
  }

  // The translation, or null to keep showing the original. Engine failures never throw.
  async translate(key: TranslationKey): Promise<string | null> {
    const id = keyId(key), outcome = this.step({ kind: 'ask', key });
    if (outcome.kind === 'shown') return outcome.translation;
    if (outcome.kind === 'wait') return this.pending.get(id) ?? null;
    const work = this.resolve(key);
    this.pending.set(id, work);
    try { return await work; } finally { if (this.pending.get(id) === work) this.pending.delete(id); }
  }

  // Starts model downloads for fixed Source languages once translation is on.
  prepare(sources: readonly string[], target: string, modelTarget: string): void {
    void (async () => {
      if (!await this.checkTarget(modelTarget)) return;
      for (const source of this.core.translatorPrepareSources([...sources], target)) {
        if (await this.engine.supportsPair(source, modelTarget, this.enabled()) !== false) void this.model(source, modelTarget);
      }
    })().catch(() => {});
  }

  private async resolve(key: TranslationKey): Promise<string | null> {
    let answer: Extract<TranslatorOperation, { kind: 'answer' }>['answer'];
    try {
      if (!await this.checkTarget(key.engineTarget)) answer = { kind: 'unavailable' };
      else {
        const detected = key.source === 'auto' ? this.core.translationIdentify(key.text) : null;
        const source = this.core.translationSource(key.source, detected, key.target);
        if (source && await this.engine.supportsPair(source, key.engineTarget, this.enabled()) !== false) {
          if (!await this.model(source, key.engineTarget)) answer = { kind: 'unavailable' };
          else {
            const text = await this.engine.translate(key.text, source, key.engineTarget);
            answer = text === null ? { kind: 'unavailable' } : { kind: 'translation', text };
          }
        } else answer = { kind: 'keepOriginal' };
      }
    } catch { answer = { kind: 'unavailable' }; }
    const outcome = this.step({ kind: 'answer', key, answer });
    return outcome.kind === 'shown' ? outcome.translation : null;
  }

  // False once the models list says nothing translates into the device
  // language; unknown counts as supported until a download says otherwise.
  private async checkTarget(target: string): Promise<boolean> {
    const supported = await this.engine.supportsTarget(target, this.enabled()) !== false;
    this.step({ kind: 'target', target, supported });
    return supported;
  }

  private model(source: string, target: string): Promise<boolean> {
    const id = JSON.stringify([source, target]), outcome = this.step({ kind: 'model', source, target, nowMs: this.clock() });
    if (outcome.kind !== 'model') return Promise.resolve(false);
    switch (outcome.step) {
      case 'ready': return Promise.resolve(true);
      case 'unavailable': return Promise.resolve(false);
      case 'wait': { const running = this.downloads.get(id); if (running) return running; break; }
      case 'download': break;
    }
    const work = this.engine.prepare(source, target, this.enabled()).catch(() => false).then(ready => {
      this.downloads.delete(id);
      this.step({ kind: 'modelDone', source, target, ready, nowMs: this.clock() });
      return ready;
    });
    this.downloads.set(id, work);
    return work;
  }

  // Applies one operation and shows the availability it reports.
  private step(operation: TranslatorOperation): TranslatorOutcome {
    const [outcome] = this.core.translatorStateApply(this.state, [operation]);
    if (outcome!.kind === 'model' || outcome!.kind === 'availability') this.publish(outcome!.availability);
    return outcome!;
  }
}

const EMPTY: ProviderTextSettings = { languages: [], frameText: [], providerText: [], schemaMinor: 0, extra: [] };

// The app's text settings and the translator they use (Android's
// ProviderTextTranslation object): each provider's Translate provider text
// switch and Source language, read from and saved to the setup's text
// settings, and what a provider text shows. The translator starts only once
// a switch is on, and only with an engine.
export class ProviderTextTranslation {
  // Whether the settings show the translation sections: the desktop app only.
  readonly offered: boolean;
  settings = EMPTY;
  saveFailed = false;
  availability: TranslationAvailability = { kind: 'idle' };
  private core?: TranslationCore;
  private model?: Model;
  private loaded = false;
  private attempted = false;
  private reading?: Promise<void>;
  private translator?: ProviderTextTranslator;
  private glossary?: Glossary;
  // The stored JSA names lists the glossary was built with.
  private glossaryLists: GlossaryList[] = [];
  // Requests waiting for the translator, so a redraw asks only once.
  private readonly asked = new Set<string>();
  private changeQueued = false;

  // `changed` redraws what shows provider text; `locale` is the device
  // language as a BCP-47 tag.
  constructor(private readonly store: Pick<AppConfigStore, 'textSettings' | 'change'>, private readonly engine: TextTranslationEngine | undefined,
    private readonly changed: () => void, private readonly locale: () => string = () => navigator.language,
    private readonly loadCore: () => Promise<TranslationCore> = loadTranslationCore, private readonly loadModel: () => Promise<Model> = loadAppModel) {
    this.offered = engine !== undefined;
    // A newly stored list replaces the glossary at once, as on Android.
    engine?.onGlossaryChanged?.(() => { void this.readGlossary().then(() => this.notify()); });
  }

  // The device language as the translation target, or null when it is not a plain language.
  get target(): string | null { return this.core?.translationTargetLanguage(this.locale()) ?? null; }

  // Reads the stored settings again, as when a page opens or the setup
  // changed. An unreadable record keeps translation off: originals are always safe.
  refresh(): Promise<void> {
    if (!this.offered) return Promise.resolve();
    this.attempted = true;
    return this.reading ??= (async () => {
      try {
        [this.core, this.model] = await Promise.all([this.loadCore(), this.loadModel(), this.readGlossary()]);
        this.settings = await this.store.textSettings();
      } catch { /* Keeps the settings it had. */ }
      this.loaded = !!this.core && !!this.model;
      this.reading = undefined;
      this.notify();
    })();
  }

  // Reads the stored JSA names lists; changed ones rebuild the glossary when next needed.
  private async readGlossary(): Promise<void> {
    const lists = await this.engine?.glossaryLists?.().catch(() => undefined);
    if (!lists || JSON.stringify(lists) === JSON.stringify(this.glossaryLists)) return;
    this.glossaryLists = lists;
    this.glossary = undefined;
  }

  // Whether this instance's provider-supplied text is translated; off unless chosen.
  providerText(instance: string | undefined): boolean { return instance !== undefined && this.settings.providerText.includes(instance); }
  frameText(instance: string | undefined): boolean { return instance !== undefined && this.settings.frameText.includes(instance); }

  // The instance's Source language tag: its choice, or its service's default.
  sourceLanguage(service: AppService, instance: string | undefined): string {
    const chosen = instance !== undefined && this.model ? this.offeredTag(this.model.textSettingsLanguage(this.settings, instance, { kind: service })) : undefined;
    return chosen ?? this.defaultSourceLanguage(service);
  }

  // The model's default: ABEMA text is Japanese; kanji-only strings would
  // otherwise be detected as Chinese.
  defaultSourceLanguage(service: AppService): string {
    return (this.model && this.offeredTag(this.model.sourceLanguageDefault({ kind: service }))) ?? 'auto';
  }

  // Undefined for a language from a newer version, which this one does not offer.
  private offeredTag(language: SourceLanguage): string | undefined {
    return language.kind === 'unsupported' ? undefined : this.model!.sourceLanguageTag(language);
  }

  // The Source language choices: Auto, then the core's languages.
  choices(): string[] { return ['auto', ...this.core?.translationSourceLanguages().map(language => language.tag) ?? []]; }

  setProviderText(instance: string, on: boolean): void { this.update(edit => edit.setProviderText(instance, on)); }
  setSourceLanguage(instance: string, tag: string): void { this.update(edit => edit.setSourceLanguage(instance, tag)); }

  // Saves a change after the ones before it (the store serializes them),
  // then shows the stored settings.
  private update(change: Parameters<AppConfigStore['change']>[0]): void {
    void this.store.change(change).then(() => { this.saveFailed = false; }, () => { this.saveFailed = true; })
      .then(() => this.refresh());
  }

  // A provider's translation settings' English.
  text(line: TranslationSettingsLine): string { return this.core ? renderText(this.core.translationSettingsText(line)) : ''; }

  // The source for a catalog title, with the resource's identity among its
  // stream's names, or undefined when Tachiai made the title (never translated).
  catalogTitle(source: ProviderTextSource | undefined, resource: AppResource, title: string): ProviderTextSource | undefined {
    if (!source || !this.core || !this.model) return undefined;
    const key: CatalogResourceKey = { provider: source.service, kind: resource.kind, identity: resource.identity, intent: resource.intent };
    const link = source.service === 'abema' ? this.model.abemaLinkTitle({ kind: resource.kind, identity: resource.identity,
      intent: { kind: resource.intent.toLowerCase() } as Parameters<Model['abemaLinkTitle']>[0]['intent'] }) : null;
    return this.core.catalogTitleIsTachiai(key, title, link) ? undefined : forStream(source, resource.identity);
  }

  // The text to show now for a provider text: a ready translation, or the
  // original until one is; `changed` runs once a translation is ready, and
  // reading it again then gives the translation. Callers keep the original
  // for keys, search, matching and storage.
  display(text: string, source: ProviderTextSource | undefined): string {
    if (!source || !this.offered) return text;
    // A first read starts here; a failed one waits for the next page or change.
    if (!this.loaded) { if (!this.attempted) void this.refresh(); return text; }
    const key = this.request(text, source);
    if (!key) return text;
    const translator = this.translatorFor();
    const cached = translator.cached(key);
    if (cached !== null) return cached;
    const id = keyId(key);
    if (!this.asked.has(id)) {
      this.asked.add(id);
      void translator.translate(key).then(translation => {
        this.asked.delete(id);
        if (translation !== null) this.notify();
      });
    }
    return text;
  }

  // A catalog title as shown: provider text unless Tachiai made it.
  displayTitle(source: ProviderTextSource | undefined, resource: AppResource, title: string): string {
    return this.display(title, this.catalogTitle(source, resource, title));
  }

  // Undefined means show the original without the translator, also while
  // this provider's switch is off. On a sumo programme the glossary applies
  // first (#1771).
  private request(text: string, source: ProviderTextSource): TranslationKey | undefined {
    if (!this.providerText(source.instance) || !this.core) return undefined;
    this.glossary ??= this.sumoGlossary(this.core);
    return this.core.providerTextTranslationKey(this.glossary, text, this.sourceLanguage(source.service, source.instance), this.locale(),
      [...source.streamNames]) ?? undefined;
  }

  // The core's sumo glossary with the stored lists, or the shipped names when they cannot be used.
  private sumoGlossary(core: TranslationCore): Glossary {
    try { return core.sumoGlossary(this.glossaryLists); } catch { return core.sumoGlossary([]); }
  }

  // Starts the model download for a fixed Source language while the
  // instance's switch is on.
  prepare(language: string): void {
    const core = this.core, target = this.target, modelTarget = core?.translationModelTarget(this.locale());
    if (!core || !target || !modelTarget || language === 'auto') return;
    this.translatorFor().prepare([language], target, modelTarget);
  }

  // The translator, made on first use. Models download while a switch of
  // either kind is on.
  private translatorFor(): ProviderTextTranslator {
    return this.translator ??= new ProviderTextTranslator(this.core!, this.engine!,
      () => this.settings.providerText.length > 0 || this.settings.frameText.length > 0, availability => {
        if (JSON.stringify(availability) !== JSON.stringify(this.availability)) { this.availability = availability; this.notify(); }
      });
  }

  // One redraw for the changes of a turn.
  private notify(): void {
    if (this.changeQueued) return;
    this.changeQueued = true;
    queueMicrotask(() => { this.changeQueued = false; this.changed(); });
  }
}
