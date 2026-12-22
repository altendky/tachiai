// The provider-text translator (#643, #765; Android's ProviderTextTranslator,
// the iPhone's ProviderTextTranslator.swift), shared by the app page and the
// desktop's main process, which translates a sign-in page's text with it
// (#1936). The shared core's translator state decides what is cached, asked
// and downloaded; this runs the engine and keeps the work it started. Text
// and translations stay in memory: nothing here logs, stores or sends them
// anywhere but the engine.
// The core's Node and browser builds declare the same functions; the Node
// build's declarations serve both.
import type { GlossaryList, TranslationAvailability, TranslationKey, TranslatorOperation, TranslatorOutcome, TranslatorState,
} from '../../../build/core/node/tachiai_core_web.js';

import type { ProviderTextSettings, SourceLanguage } from '../../../build/core/node/tachiai_model_web.js';
import type { TachiaiModel } from './app-model.js';

type Core = typeof import('../../../build/core/node/tachiai_core_web.js');
export type TranslationCore = Pick<Core, 'translatorStateNew' | 'translatorStateApply' | 'translatorPrepareSources' | 'translationLimits' |
  'translationIdentify' | 'translationSource' | 'translationTargetLanguage' | 'translationModelTarget' | 'providerTextTranslationKey' |
  'sumoGlossary' | 'translationSettingsText' | 'translationSourceLanguages' | 'catalogTitleIsTachiai'>;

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
  // Tells main the stored text settings, whose Source languages a provider's
  // sign-in page is translated from (#1936).
  textSettings?(settings: ProviderTextSettings): void;
}

export const keyId = (key: TranslationKey) => JSON.stringify([key.text, key.source, key.target, key.engineTarget, key.glossary, key.literal]);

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

type SourceModel = Pick<TachiaiModel, 'textSettingsLanguage' | 'sourceLanguageDefault' | 'sourceLanguageTag'>;
// The services whose text is translated.
type Service = 'abema' | 'twitch';

// The instance's Source language tag: its choice in `settings`, or its
// service's default (ABEMA text is Japanese; kanji-only strings would
// otherwise be detected as Chinese), else `auto`. A language from a newer
// version, which this one does not offer, counts as no choice.
export function sourceLanguageTag(model: SourceModel, settings: ProviderTextSettings, service: Service, instance: string | undefined): string {
  const offered = (language: SourceLanguage) => language.kind === 'unsupported' ? undefined : model.sourceLanguageTag(language);
  const chosen = instance !== undefined ? offered(model.textSettingsLanguage(settings, instance, { kind: service })) : undefined;
  return chosen ?? defaultSourceLanguageTag(model, service);
}

// The service's default Source language tag, or `auto`.
export function defaultSourceLanguageTag(model: SourceModel, service: Service): string {
  const language = model.sourceLanguageDefault({ kind: service });
  return (language.kind === 'unsupported' ? undefined : model.sourceLanguageTag(language)) ?? 'auto';
}
