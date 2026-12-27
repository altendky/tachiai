//! Which text a fixed source language may translate (#1357), readings of
//! Japanese names in the video, the rules of translating text in the
//! video (#664), the glossary of fixed English forms (#1752), the shared
//! translator's and text recognizer's models (#1751), language
//! identification for the translator, the translator's state: its
//! cache, texts in flight and models, the models' lifecycle on a device,
//! and the translation of a provider's sign-in page (#1936).

mod frame;
mod frame_models;
mod frame_sample;
mod glossary;
mod identify;
mod letters;
mod model_lifecycle;
mod models;
mod names;
mod provider;
mod reading;
mod sign_in;
mod sumo_names;
mod sumo_names_update;
mod sumo_terms;
mod translator;

pub use frame::*;
pub use frame_models::*;
pub use frame_sample::*;
pub use glossary::*;
pub use identify::*;
pub use model_lifecycle::*;
pub use models::*;
pub use names::*;
pub use provider::*;
pub use reading::*;
pub use sign_in::*;
pub use sumo_names::*;
pub use sumo_names_update::*;
pub use sumo_terms::*;
pub use translator::*;

use unicode_script::{Script, UnicodeScript};

use crate::export;

/// The scripts of the languages written in a distinctive one. A fixed
/// source language keeps text without any character of its script (for
/// example a Latin-only title under ABEMA's Japanese) as the original.
/// Latin-script languages are not checked.
fn language_scripts(language: &str) -> Option<&'static [Script]> {
    Some(match language {
        "ja" => &[Script::Hiragana, Script::Katakana, Script::Han],
        "zh" => &[Script::Han],
        "ko" => &[Script::Hangul],
        "ru" | "uk" | "be" | "bg" | "mk" => &[Script::Cyrillic],
        "ar" | "fa" | "ur" => &[Script::Arabic],
        "he" => &[Script::Hebrew],
        "th" => &[Script::Thai],
        "el" => &[Script::Greek],
        "hi" | "mr" | "ne" => &[Script::Devanagari],
        "bn" => &[Script::Bengali],
        "ta" => &[Script::Tamil],
        "te" => &[Script::Telugu],
        "kn" => &[Script::Kannada],
        "gu" => &[Script::Gujarati],
        "ka" => &[Script::Georgian],
        _ => return None,
    })
}

/// False when `language` (a source language's tag) is written in a
/// distinctive script and `text` has no character in it: each character's
/// Unicode Script property (Unicode 17.0), as Java's
/// `Character.UnicodeScript.of`, not its Script_Extensions.
#[export]
pub fn text_may_be_in_language(text: String, language: String) -> bool {
    let Some(scripts) = language_scripts(&language) else {
        return true;
    };
    text.chars()
        .any(|character| scripts.contains(&character.script()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_unicode_version_is_pinned() {
        // A newer table assigns more characters to these scripts; the
        // conformance vectors and the platforms' notes name this version.
        assert_eq!(unicode_script::UNICODE_VERSION, (17, 0, 0));
    }

    #[test]
    fn script_property_not_extensions() {
        // U+30FC (prolonged sound mark) is Common, used by Hiragana and
        // Katakana only through Script_Extensions; U+3001 likewise.
        assert!(!text_may_be_in_language("ー、".into(), "ja".into()));
        assert!(text_may_be_in_language("ア".into(), "ja".into()));
    }
}
