//! Display-only translation of provider-supplied text (#643, #765), and the
//! shared engine rules text in the video uses (#664): the Source language
//! choices, which text is sent to the on-device translator, what its answer
//! means, when a model that failed to download is tried again, and the
//! availability shown in a provider's settings. Ported from Android
//! (`ProviderTextTranslation.kt`), whose results are the shared rule.
//!
//! Search, matching, persistence and IDs always keep the original; Tachiai's
//! own strings never enter this layer. Provider text passes through here in
//! memory only.

use crate::provider::kotlin_space;
use crate::{Text, export};

use super::letters::kotlin_letter;
use super::text_may_be_in_language;

/// The Source language that detects each string's language.
const AUTO: &str = "auto";

/// The common Source language choices, in Android's order. Labels are
/// Tachiai's UI text, not provider text.
const SOURCE_LANGUAGES: &[(&str, &str)] = &[
    ("ja", "Japanese"),
    ("en", "English"),
    ("ko", "Korean"),
    ("zh", "Chinese"),
    ("es", "Spanish"),
    ("pt", "Portuguese"),
    ("fr", "French"),
    ("de", "German"),
    ("it", "Italian"),
    ("ru", "Russian"),
    ("th", "Thai"),
    ("vi", "Vietnamese"),
    ("id", "Indonesian"),
];

/// English names of the other languages the on-device translators offer,
/// as Android words them (`Locale.getDisplayLanguage(Locale.ENGLISH)`):
/// ML Kit's, and those the shared translator adds that its language
/// identification names (`az`, `ml`, `sr`).
const OTHER_LANGUAGES: &[(&str, &str)] = &[
    ("af", "Afrikaans"),
    ("ar", "Arabic"),
    ("az", "Azerbaijani"),
    ("be", "Belarusian"),
    ("bg", "Bulgarian"),
    ("bn", "Bangla"),
    ("ca", "Catalan"),
    ("cs", "Czech"),
    ("cy", "Welsh"),
    ("da", "Danish"),
    ("el", "Greek"),
    ("eo", "Esperanto"),
    ("et", "Estonian"),
    ("fa", "Persian"),
    ("fi", "Finnish"),
    ("ga", "Irish"),
    ("gl", "Galician"),
    ("gu", "Gujarati"),
    ("he", "Hebrew"),
    ("hi", "Hindi"),
    ("hr", "Croatian"),
    ("ht", "Haitian Creole"),
    ("hu", "Hungarian"),
    ("is", "Icelandic"),
    ("ka", "Georgian"),
    ("kn", "Kannada"),
    ("lt", "Lithuanian"),
    ("lv", "Latvian"),
    ("mk", "Macedonian"),
    ("ml", "Malayalam"),
    ("mr", "Marathi"),
    ("ms", "Malay"),
    ("mt", "Maltese"),
    ("nl", "Dutch"),
    ("no", "Norwegian"),
    ("pl", "Polish"),
    ("ro", "Romanian"),
    ("sk", "Slovak"),
    ("sl", "Slovenian"),
    ("sq", "Albanian"),
    ("sr", "Serbian"),
    ("sv", "Swedish"),
    ("sw", "Swahili"),
    ("ta", "Tamil"),
    ("te", "Telugu"),
    ("tl", "Tagalog"),
    ("tr", "Turkish"),
    ("uk", "Ukrainian"),
    ("ur", "Urdu"),
];

/// A Source language choice: its BCP-47 tag and its label.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranslationLanguage {
    pub tag: String,
    pub label: String,
}

/// The fixed Source language choices, in order (Auto comes first, apart).
#[export]
pub fn translation_source_languages() -> Vec<TranslationLanguage> {
    SOURCE_LANGUAGES
        .iter()
        .map(|(tag, label)| TranslationLanguage {
            tag: (*tag).to_owned(),
            label: (*label).to_owned(),
        })
        .collect()
}

/// Whether a tag is a Source language choice: Auto or a listed language.
#[export]
pub fn translation_source_language_valid(tag: String) -> bool {
    tag == AUTO || SOURCE_LANGUAGES.iter().any(|(known, _)| *known == tag)
}

/// A Source language's label: "Auto", a listed language's name, or the tag
/// itself.
#[export]
pub fn translation_source_language_label(tag: String) -> String {
    if tag == AUTO {
        return "Auto".to_owned();
    }
    SOURCE_LANGUAGES
        .iter()
        .find(|(known, _)| *known == tag)
        .map_or(tag, |(_, label)| (*label).to_owned())
}

/// A language's English name for the availability text: the Source
/// language label, another translator language's name, or the tag.
fn language_name(tag: &str) -> String {
    SOURCE_LANGUAGES
        .iter()
        .chain(OTHER_LANGUAGES)
        .find(|(known, _)| *known == tag)
        .map_or_else(|| tag.to_owned(), |(_, label)| (*label).to_owned())
}

/// Android's translation limits.
#[export]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TranslationLimits {
    /// The longest text sent to the translator, in UTF-16 units.
    pub max_text_units: i32,
    /// Translations of provider text kept in memory (least recently used
    /// first out).
    pub cache_entries: i32,
    /// A model whose download failed is not tried again for this long.
    pub retry_after_ms: i64,
    /// Language identification's confidence threshold; below it the
    /// language is unclear and the original is kept.
    pub identification_confidence: f64,
}

const LIMITS: TranslationLimits = TranslationLimits {
    max_text_units: 2_000,
    cache_entries: 1_024,
    retry_after_ms: 5 * 60_000,
    identification_confidence: 0.5,
};

/// Android's translation limits.
#[export]
pub fn translation_limits() -> TranslationLimits {
    LIMITS
}

/// Whether text is sent to the translator, for a Source language (`auto`
/// or a fixed tag) and the device language as target. Without a target,
/// for text over the length limit or without a letter, the original is
/// shown. A fixed Source language never translates into itself, nor text
/// without a character of its script (`text_may_be_in_language`).
#[export]
pub fn translation_wanted(
    text: String,
    source_language: String,
    target_language: Option<String>,
) -> bool {
    let Some(target) = target_language else {
        return false;
    };
    if utf16_len(&text) > LIMITS.max_text_units as usize || !text.chars().any(kotlin_letter) {
        return false;
    }
    source_language == AUTO
        || (source_language != target && text_may_be_in_language(text, source_language))
}

/// Kotlin's `String.length`: UTF-16 units.
fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Kotlin's `lowercase(Locale.ROOT)` for language tags.
fn lower(tag: &str) -> String {
    tag.to_lowercase()
}

/// The device language as the translation target, from its locale's
/// BCP-47 tag: the language subtag in lower case, or None when it is not a
/// plain language.
#[export]
pub fn translation_target_language(locale_tag: String) -> Option<String> {
    let language = lower(locale_tag.split('-').next().unwrap_or_default());
    (matches!(utf16_len(&language), 2..=3) && language != "und").then_some(language)
}

/// The language to translate from: a fixed Source language, or the
/// detected language for Auto, as a plain language subtag (a script
/// subtag, such as romanized `ja-Latn`, or `und` means unsure). None keeps
/// the original: unsure, or already the target. The host still checks that
/// its translator supports the language.
#[export]
pub fn translation_source(
    source_language: String,
    detected: Option<String>,
    target_language: String,
) -> Option<String> {
    let source = if source_language == AUTO {
        detected
            .map(|tag| lower(&tag))
            .filter(|tag| tag != "und" && !tag.contains('-') && matches!(utf16_len(tag), 2..=3))?
    } else {
        source_language
    };
    (source != target_language).then_some(source)
}

/// Whether the translator's answer keeps the original: blank, or the text
/// unchanged.
#[export]
pub fn translation_keeps_original(text: String, translated: String) -> bool {
    translated.chars().all(kotlin_space) || translated == text
}

/// Whether a model whose download failed at `failed_at_ms` may be tried
/// again at `now_ms`.
#[export]
pub fn translation_model_retry_due(failed_at_ms: i64, now_ms: i64) -> bool {
    now_ms.wrapping_sub(failed_at_ms) >= LIMITS.retry_after_ms
}

/// Whether translation can run, as a provider's settings show it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TranslationAvailability {
    Idle,
    /// Source languages whose model is downloading, sorted.
    Downloading {
        languages: Vec<String>,
    },
    Ready,
    /// The device language has no translator.
    TargetUnsupported {
        target: String,
    },
    /// Source languages whose model could not be downloaded, sorted.
    DownloadFailed {
        languages: Vec<String>,
    },
}

/// One language pair's model, as the host's translator tracks it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranslationModel {
    pub source: String,
    pub state: TranslationModelState,
}

#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TranslationModelState {
    Downloading,
    Ready,
    Failed,
}

/// The availability from the translator's state: an unsupported device
/// language first, then any download in progress, then any failed one,
/// then ready once any model was asked for.
#[export]
pub fn translation_availability(
    unsupported_target: Option<String>,
    models: Vec<TranslationModel>,
) -> TranslationAvailability {
    if let Some(target) = unsupported_target {
        return TranslationAvailability::TargetUnsupported { target };
    }
    let sources = |state: TranslationModelState| {
        let mut languages: Vec<String> = models
            .iter()
            .filter(|model| model.state == state)
            .map(|model| model.source.clone())
            .collect();
        languages.sort();
        languages.dedup();
        languages
    };
    let downloading = sources(TranslationModelState::Downloading);
    if !downloading.is_empty() {
        return TranslationAvailability::Downloading {
            languages: downloading,
        };
    }
    let failed = sources(TranslationModelState::Failed);
    if !failed.is_empty() {
        return TranslationAvailability::DownloadFailed { languages: failed };
    }
    if models.is_empty() {
        TranslationAvailability::Idle
    } else {
        TranslationAvailability::Ready
    }
}

// ---- Settings text ----

/// A line of a provider's translation settings (Android's
/// `ProviderTextTranslationSettings.kt`).
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TranslationSettingsLine {
    /// The Provider text section's heading.
    ProviderText,
    ProviderTextHelp,
    /// The Translate provider text switch.
    TranslateProviderText,
    /// The switch's status: `on`, whether the device language can be a
    /// target, and the translator's availability.
    ProviderTextStatus {
        on: bool,
        target_known: bool,
        availability: TranslationAvailability,
    },
    SaveFailed,
    /// The Source language section's heading.
    SourceLanguage,
    SourceLanguageHelp,
    /// The Source language section's status while neither switch is on.
    TranslationOff,
    /// A Source language choice: its label, marked when it is the
    /// provider's default.
    SourceLanguageChoice {
        tag: String,
        default: bool,
    },
    /// The Source language button's accessibility label.
    SourceLanguageButton {
        tag: String,
        default: bool,
    },
    /// The Text in video section's heading.
    TextInVideo,
    TextInVideoHelp,
    /// The Translate text in video switch.
    TranslateTextInVideo,
    /// The switch's status.
    TextInVideoStatus {
        on: bool,
        target_known: bool,
        availability: TranslationAvailability,
    },
}

fn language_names(languages: &[String]) -> String {
    let mut sorted = languages.to_vec();
    sorted.sort();
    sorted
        .iter()
        .map(|tag| language_name(tag))
        .collect::<Vec<_>>()
        .join(", ")
}

/// The availability as a provider's settings word it.
fn availability_text(availability: &TranslationAvailability) -> String {
    match availability {
        TranslationAvailability::Idle => "On. Text is translated as it appears.".to_owned(),
        TranslationAvailability::Downloading { languages } => format!(
            "Downloading {} translation model… Originals are shown until it is ready.",
            language_names(languages)
        ),
        TranslationAvailability::Ready => "On. Translated text replaces originals once ready.".to_owned(),
        TranslationAvailability::TargetUnsupported { .. } => {
            "Translation is unavailable: this device language is not supported. Originals are shown.".to_owned()
        }
        TranslationAvailability::DownloadFailed { languages } => format!(
            "Translation is unavailable: the {} model could not be downloaded. Originals are shown; it is retried later.",
            language_names(languages)
        ),
    }
}

fn choice_label(tag: String, default: bool) -> String {
    let label = translation_source_language_label(tag);
    if default {
        format!("{label} (default)")
    } else {
        label
    }
}

/// A provider's translation settings' English.
#[export]
pub fn translation_settings_text(line: TranslationSettingsLine) -> Text {
    use TranslationSettingsLine as L;
    Text::from(match line {
        L::ProviderText => "Provider text".to_owned(),
        L::ProviderTextHelp => "Shows this provider's titles, tab and group names, channel names and schedule \
            titles in this device's language. The original stays until a translation is ready and whenever \
            translation is unavailable. Tachiai's own labels are not translated. Search, saved streams and \
            matching keep the original text. Other providers keep their own setting.\n\nTranslation runs on \
            this device; provider text is not sent to a translation service. Turning it on downloads a \
            translation model once for each source language, tens of MB each. The translator may report \
            diagnostics, such as the language pair and timing, but never the text.\n\nIt uses the \
            Source language below. Auto detects each text's language and keeps text that is already in your \
            language or whose language is unclear."
            .to_owned(),
        L::TranslateProviderText => "Translate provider text".to_owned(),
        L::ProviderTextStatus { on, target_known, availability } => {
            if !on {
                "Off. Provider text is shown as supplied.".to_owned()
            } else if !target_known {
                "Translation is unavailable: this device language is not supported. Originals are shown.".to_owned()
            } else {
                availability_text(&availability)
            }
        }
        L::SaveFailed => "The translation setting could not be saved. Try again.".to_owned(),
        L::SourceLanguage => "Source language".to_owned(),
        L::SourceLanguageHelp => "The language of this provider's titles, used when Translate provider text is \
            on, and of text in its video when Translate text in video is on. Auto detects each text's language \
            and keeps the original when unsure; a fixed language treats all of this provider's text as that \
            language, which avoids misdetecting short titles such as kanji-only Japanese."
            .to_owned(),
        L::TranslationOff => "Translation is off".to_owned(),
        L::SourceLanguageChoice { tag, default } => choice_label(tag, default),
        L::SourceLanguageButton { tag, default } => format!("Source language: {}", choice_label(tag, default)),
        L::TextInVideo => "Text in video".to_owned(),
        L::TextInVideoHelp => "Recognizes text that appears in the picture of this provider's video, such as \
            name, result and score cards, and shows a translation over it in this device's language. It runs on \
            the main (full-size) video only, never the floating feed. Only text that stays put is translated; \
            moving text such as tickers is skipped, and each translation stays until its text changes or \
            disappears.\n\nThis is the default for this provider. While watching, More → Translate text in \
            video turns it on or off for that stream only; the next stream starts from this default.\n\n\
            Recognition and translation run on this device. Video frames and recognized text are kept in memory \
            only: they are not saved or sent off this device, but the translator may write recognized text and \
            its translation to this device's system log. It uses the Source language above and the same \
            translation models as Translate provider text, downloaded once for each source language, tens of MB \
            each; the text recognizer may download its own models once too. The recognizer and translator may \
            report diagnostics, such as timing, image size and the language pair, but never the images or text."
            .to_owned(),
        L::TranslateTextInVideo => "Translate text in video".to_owned(),
        L::TextInVideoStatus { on, target_known, availability } => {
            if !on {
                "Off. Text in the video is shown as broadcast.".to_owned()
            } else if !target_known {
                "Translation is unavailable: this device language is not supported.".to_owned()
            } else {
                match availability {
                    TranslationAvailability::Downloading { .. }
                    | TranslationAvailability::DownloadFailed { .. }
                    | TranslationAvailability::TargetUnsupported { .. } => availability_text(&availability),
                    TranslationAvailability::Idle | TranslationAvailability::Ready => {
                        "On. Steady text in the main video is translated in place.".to_owned()
                    }
                }
            }
        }
    })
}
