//! The translator's state for provider text (#643, #765) and text in the
//! video (#664): its cache of answers, the texts being translated and each
//! language pair's model, from Android's `ProviderTextTranslator`, whose
//! results are the shared rule. The host runs the engine (ML Kit, the shared
//! Bergamot translator), keeps the work it started and tells the state what
//! happened; the state decides what is shown, what the engine is asked, when
//! a model is downloaded or tried again and what availability follows.
//!
//! Provider text and its translations pass through here in memory only;
//! nothing here logs or keeps them beyond the bounded cache.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};

use crate::export;

use super::{
    Glossary, GlossaryText, TranslationAvailability, TranslationModel, TranslationModelState,
    frame_text_romanizes, provider_text_glossary, translation_availability,
    translation_keeps_original, translation_model_retry_due, translation_model_target,
    translation_target_language, translation_wanted,
};

/// What is sent to the translator, and its cache key. No provider identity
/// is kept.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TranslationKey {
    /// The text sent: with `glossary`, the glossary's English forms are in
    /// place (#1771).
    pub text: String,
    /// The Source language: `auto` or a fixed tag.
    pub source: String,
    /// The device language as the rules name it
    /// (`translation_target_language`).
    pub target: String,
    /// The language the engine translates into: the target itself, or the
    /// models' name for it (`translation_model_target`: `zh-Hant`, `nb`).
    pub engine_target: String,
    /// The glossary applied, so a translation made without it is never
    /// reused.
    pub glossary: bool,
    /// Shown as it is, without the engine.
    pub literal: bool,
}

/// How a translation the host started ended.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TranslatorAnswer {
    /// The engine's answer; one that keeps the original
    /// (`translation_keeps_original`) counts as that.
    Translation { text: String },
    /// The original stays: the language is unclear, already the target, or
    /// has no translator.
    KeepOriginal,
    /// The device language, the engine or the model failed, or the work
    /// stopped. Nothing is kept, so the text is asked again next time.
    Unavailable,
}

/// One change to the translator's state, or one question about it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TranslatorOperation {
    /// The text to show now for `key`, without asking the engine.
    Cached { key: TranslationKey },
    /// A translation of `key` is wanted.
    Ask { key: TranslationKey },
    /// The translation the host started for `key` ended.
    Answer {
        key: TranslationKey,
        answer: TranslatorAnswer,
    },
    /// Whether the engine translates into `target` (an engine target).
    Target { target: String, supported: bool },
    /// The model for a pair (an engine target) is needed now.
    Model {
        source: String,
        target: String,
        now_ms: i64,
    },
    /// The pair's model download the state asked for ended.
    ModelDone {
        source: String,
        target: String,
        ready: bool,
        now_ms: i64,
    },
}

/// What the host does about a pair's model.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TranslatorModelStep {
    /// It is on the device.
    Ready,
    /// Its download is under way: wait for it.
    Wait,
    /// Its download failed recently (`translation_model_retry_due`): the
    /// original is shown.
    Unavailable,
    /// Download it now, then report `ModelDone`.
    Download,
}

/// The answer to one operation.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TranslatorOutcome {
    /// The text to show: a translation, or None to keep showing the
    /// original. A literal is its own text.
    Shown { translation: Option<String> },
    /// Neither cached nor being translated: the host translates it now and
    /// reports the `Answer`.
    Translate,
    /// Being translated: the host waits for that work's answer.
    Wait,
    /// What to do about the pair's model, and the availability to show.
    Model {
        step: TranslatorModelStep,
        availability: TranslationAvailability,
    },
    /// The availability to show after the change.
    Availability {
        availability: TranslationAvailability,
    },
}

/// One translator's state. Provider text and text in the video each have
/// their own, so frequent on-screen text never evicts titles.
#[export(opaque)]
#[derive(Debug)]
pub struct TranslatorState {
    state: Mutex<State>,
}

#[derive(Debug, Clone)]
struct Pair {
    source: String,
    target: String,
    state: TranslationModelState,
    failed_at_ms: i64,
}

#[derive(Debug, Clone)]
struct State {
    cache_entries: usize,
    /// Each answer kept (a translation, or None for the original) and its
    /// last use.
    cache: HashMap<TranslationKey, (Option<String>, u64)>,
    /// The cache's keys by last use, least recent first.
    order: BTreeMap<u64, TranslationKey>,
    uses: u64,
    /// Texts being translated.
    pending: HashSet<TranslationKey>,
    /// Each pair's model, in the order first needed.
    models: Vec<Pair>,
    /// The device language when the engine does not translate into it.
    unsupported_target: Option<String>,
}

/// A translator's empty state, keeping the last `cache_entries` answers
/// used (`translation_limits().cache_entries` for provider text,
/// `frame_text_tuning().cache_entries` for text in the video).
#[export]
pub fn translator_state_new(cache_entries: i32) -> Arc<TranslatorState> {
    Arc::new(TranslatorState {
        state: Mutex::new(State {
            cache_entries: usize::try_from(cache_entries).unwrap_or(0),
            cache: HashMap::new(),
            order: BTreeMap::new(),
            uses: 0,
            pending: HashSet::new(),
            models: Vec::new(),
            unsupported_target: None,
        }),
    })
}

/// Applies operations in order, answering each.
#[export]
pub fn translator_state_apply(
    state: &TranslatorState,
    operations: Vec<TranslatorOperation>,
) -> Vec<TranslatorOutcome> {
    let mut state = state.lock();
    operations
        .into_iter()
        .map(|operation| state.apply(operation))
        .collect()
}

/// The availability a provider's settings show: an unsupported device
/// language, then models downloading, then failed, then ready once any was
/// needed (`translation_availability`).
#[export]
pub fn translator_state_availability(state: &TranslatorState) -> TranslationAvailability {
    state.lock().availability()
}

/// The Source languages whose models to fetch ahead, for the device
/// language as `target`: each once, in order, never the target itself. The
/// host then keeps those its engine translates from.
#[export]
pub fn translator_prepare_sources(sources: Vec<String>, target: String) -> Vec<String> {
    let mut wanted: Vec<String> = Vec::new();
    for source in sources {
        if source != target && !wanted.contains(&source) {
            wanted.push(source);
        }
    }
    wanted
}

/// What the shared translator is asked for one provider-supplied text (a
/// title, channel name, tab or description) while its provider's Translate
/// provider text is on (#643, #765), or None to show the original without
/// it: the iPhone's `ProviderTextTranslation.request` and Android's
/// `ProviderTextTranslationSettings.request`, in one rule (#950).
/// `source_language` is the provider's Source language (`auto` or a fixed
/// tag) and `locale_tag` the device language's BCP-47 tag; the key names
/// the models' tag for it as `engine_target`. Text the rules do not send
/// (`translation_wanted`) keeps its original. On a sumo programme the
/// glossary applies first (`provider_text_glossary` with the stream's
/// `names`, #1771): its English forms are in place, and a text left with
/// no Japanese is shown as it is (`literal`).
#[export]
pub fn provider_text_translation_key(
    glossary: &Glossary,
    text: String,
    source_language: String,
    locale_tag: String,
    names: Vec<String>,
) -> Option<TranslationKey> {
    let target = translation_target_language(locale_tag.clone())?;
    let engine_target = translation_model_target(locale_tag)?;
    if !translation_wanted(text.clone(), source_language.clone(), Some(target.clone())) {
        return None;
    }
    let romanize = frame_text_romanizes(Some(target.clone()));
    let (text, glossary, literal) =
        match provider_text_glossary(glossary, text.clone(), names, romanize) {
            GlossaryText::Unchanged => (text, false, false),
            GlossaryText::Translate { text } => (text, true, false),
            GlossaryText::Literal { text } => (text, true, true),
        };
    Some(TranslationKey {
        text,
        source: source_language,
        target,
        engine_target,
        glossary,
        literal,
    })
}

/// A copy with the same contents (a binding hands a new handle over by
/// value).
impl Clone for TranslatorState {
    fn clone(&self) -> Self {
        Self {
            state: Mutex::new(self.lock().clone()),
        }
    }
}

impl TranslatorState {
    fn lock(&self) -> MutexGuard<'_, State> {
        // A panic while held leaves no partial rule to protect; keep serving.
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl State {
    fn apply(&mut self, operation: TranslatorOperation) -> TranslatorOutcome {
        use TranslatorOperation as O;
        match operation {
            O::Cached { key } => {
                if key.literal {
                    return shown(Some(key.text));
                }
                shown(self.cached(&key).flatten())
            }
            O::Ask { key } => {
                if key.literal {
                    return shown(Some(key.text));
                }
                if let Some(translation) = self.cached(&key) {
                    return shown(translation);
                }
                if self.pending.contains(&key) {
                    return TranslatorOutcome::Wait;
                }
                self.pending.insert(key);
                TranslatorOutcome::Translate
            }
            O::Answer { key, answer } => {
                self.pending.remove(&key);
                let kept = match answer {
                    TranslatorAnswer::Translation { text } => {
                        if translation_keeps_original(key.text.clone(), text.clone()) {
                            None
                        } else {
                            Some(text)
                        }
                    }
                    TranslatorAnswer::KeepOriginal => None,
                    TranslatorAnswer::Unavailable => return shown(None),
                };
                self.store(key, kept.clone());
                shown(kept)
            }
            O::Target { target, supported } => {
                if supported {
                    if self.unsupported_target.as_ref() == Some(&target) {
                        self.unsupported_target = None;
                    }
                } else {
                    self.unsupported_target = Some(target);
                }
                TranslatorOutcome::Availability {
                    availability: self.availability(),
                }
            }
            O::Model {
                source,
                target,
                now_ms,
            } => {
                let step = self.model(source, target, now_ms);
                TranslatorOutcome::Model {
                    step,
                    availability: self.availability(),
                }
            }
            O::ModelDone {
                source,
                target,
                ready,
                now_ms,
            } => {
                let pair = self.pair(source, target);
                if ready {
                    pair.state = TranslationModelState::Ready;
                } else {
                    pair.state = TranslationModelState::Failed;
                    pair.failed_at_ms = now_ms;
                }
                TranslatorOutcome::Availability {
                    availability: self.availability(),
                }
            }
        }
    }

    /// The kept answer, marked as just used; None when not kept.
    fn cached(&mut self, key: &TranslationKey) -> Option<Option<String>> {
        self.uses += 1;
        let uses = self.uses;
        let (translation, used) = self.cache.get_mut(key)?;
        self.order.remove(used);
        *used = uses;
        self.order.insert(uses, key.clone());
        Some(translation.clone())
    }

    /// Keeps an answer as the most recently used, then drops the least
    /// recently used past the limit.
    fn store(&mut self, key: TranslationKey, translation: Option<String>) {
        self.uses += 1;
        let uses = self.uses;
        if let Some((_, used)) = self.cache.insert(key.clone(), (translation, uses)) {
            self.order.remove(&used);
        }
        self.order.insert(uses, key);
        while self.cache.len() > self.cache_entries {
            let Some((_, oldest)) = self.order.pop_first() else {
                break;
            };
            self.cache.remove(&oldest);
        }
    }

    fn pair(&mut self, source: String, target: String) -> &mut Pair {
        let index = match self
            .models
            .iter()
            .position(|pair| pair.source == source && pair.target == target)
        {
            Some(index) => index,
            None => {
                self.models.push(Pair {
                    source,
                    target,
                    state: TranslationModelState::Downloading,
                    failed_at_ms: 0,
                });
                self.models.len() - 1
            }
        };
        &mut self.models[index]
    }

    fn model(&mut self, source: String, target: String, now_ms: i64) -> TranslatorModelStep {
        let known = self
            .models
            .iter()
            .any(|pair| pair.source == source && pair.target == target);
        let pair = self.pair(source, target);
        if known {
            match pair.state {
                TranslationModelState::Ready => return TranslatorModelStep::Ready,
                TranslationModelState::Downloading => return TranslatorModelStep::Wait,
                TranslationModelState::Failed => {
                    if !translation_model_retry_due(pair.failed_at_ms, now_ms) {
                        return TranslatorModelStep::Unavailable;
                    }
                }
            }
        }
        pair.state = TranslationModelState::Downloading;
        TranslatorModelStep::Download
    }

    fn availability(&self) -> TranslationAvailability {
        translation_availability(
            self.unsupported_target.clone(),
            self.models
                .iter()
                .map(|pair| TranslationModel {
                    source: pair.source.clone(),
                    state: pair.state,
                })
                .collect(),
        )
    }
}

fn shown(translation: Option<String>) -> TranslatorOutcome {
    TranslatorOutcome::Shown { translation }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(text: &str) -> TranslationKey {
        TranslationKey {
            text: text.to_owned(),
            source: "ja".to_owned(),
            target: "en".to_owned(),
            engine_target: "en".to_owned(),
            glossary: false,
            literal: false,
        }
    }

    fn apply(state: &TranslatorState, operation: TranslatorOperation) -> TranslatorOutcome {
        translator_state_apply(state, vec![operation]).remove(0)
    }

    fn answer(state: &TranslatorState, text: &str, translation: &str) {
        apply(state, TranslatorOperation::Ask { key: key(text) });
        apply(
            state,
            TranslatorOperation::Answer {
                key: key(text),
                answer: TranslatorAnswer::Translation {
                    text: translation.to_owned(),
                },
            },
        );
    }

    fn cached(state: &TranslatorState, text: &str) -> Option<String> {
        match apply(state, TranslatorOperation::Cached { key: key(text) }) {
            TranslatorOutcome::Shown { translation } => translation,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn least_recently_used_answer_leaves_first() {
        let state = translator_state_new(2);
        answer(&state, "一", "one");
        answer(&state, "二", "two");
        // Reading "一" makes "二" the least recently used.
        assert_eq!(cached(&state, "一").as_deref(), Some("one"));
        answer(&state, "三", "three");
        assert_eq!(cached(&state, "二"), None);
        assert_eq!(cached(&state, "一").as_deref(), Some("one"));
        assert_eq!(cached(&state, "三").as_deref(), Some("three"));
    }

    #[test]
    fn a_zero_sized_cache_keeps_nothing() {
        let state = translator_state_new(0);
        answer(&state, "一", "one");
        assert_eq!(cached(&state, "一"), None);
    }

    fn sumo() -> Arc<Glossary> {
        crate::glossary_new(
            vec![
                crate::GlossaryEntry {
                    source: "場所".to_owned(),
                    reading: None,
                    english: Some("Basho".to_owned()),
                    standalone: false,
                },
                crate::GlossaryEntry {
                    source: "大の里".to_owned(),
                    reading: Some("おおのさと".to_owned()),
                    english: Some("Onosato".to_owned()),
                    standalone: false,
                },
            ],
            vec!["相撲".to_owned()],
        )
    }

    fn provider_key(
        text: &str,
        source: &str,
        locale: &str,
        names: &[&str],
    ) -> Option<TranslationKey> {
        provider_text_translation_key(
            &sumo(),
            text.to_owned(),
            source.to_owned(),
            locale.to_owned(),
            names.iter().map(|name| (*name).to_owned()).collect(),
        )
    }

    #[test]
    fn a_provider_text_key_names_the_models_target() {
        assert_eq!(
            provider_key("十一月場所", "ja", "zh-TW", &[]),
            Some(TranslationKey {
                text: "十一月場所".to_owned(),
                source: "ja".to_owned(),
                target: "zh".to_owned(),
                engine_target: "zh-Hant".to_owned(),
                glossary: false,
                literal: false,
            })
        );
        // Auto sends any text with a letter; the engine identifies it.
        assert_eq!(
            provider_key("London", "auto", "en-US", &[]).map(|key| key.source),
            Some("auto".to_owned())
        );
    }

    #[test]
    fn a_provider_text_the_rules_keep_has_no_key() {
        // Without a Japanese character under Japanese, in the target
        // language itself, without a letter, or without a plain device
        // language.
        assert_eq!(provider_key("ABEMA", "ja", "en", &[]), None);
        assert_eq!(provider_key("Sumo", "en", "en-GB", &[]), None);
        assert_eq!(provider_key("123", "auto", "en", &[]), None);
        assert_eq!(provider_key("十一月場所", "ja", "und", &[]), None);
    }

    #[test]
    fn a_sumo_programme_applies_the_glossary_first() {
        let key = provider_key("十一月場所", "ja", "en", &["大相撲"]).unwrap();
        assert_eq!(
            (key.text.as_str(), key.glossary, key.literal),
            ("十一月 Basho", true, false)
        );
        let key = provider_key("大の里", "ja", "en", &["大相撲"]).unwrap();
        assert_eq!(
            (key.text.as_str(), key.glossary, key.literal),
            ("Onosato", true, true)
        );
        // Not a sumo programme, or a Japanese target: unchanged.
        assert!(
            !provider_key("十一月場所", "ja", "en", &["ニュース"])
                .unwrap()
                .glossary
        );
        assert_eq!(
            provider_key("十一月場所", "auto", "ja-JP", &["大相撲"]).map(|key| key.glossary),
            Some(false)
        );
    }

    #[test]
    fn a_clone_has_the_same_contents() {
        let state = translator_state_new(4);
        answer(&state, "一", "one");
        let copy = state.clone();
        assert_eq!(cached(&copy, "一").as_deref(), Some("one"));
    }
}
