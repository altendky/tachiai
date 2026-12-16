//! A glossary of fixed English forms for source text (#1752).
//!
//! An entry is source text (for example a name in kanji), its optional kana
//! reading and its optional official English form. Where the source appears
//! in text, its English form is used instead of a translation: the official
//! form as given (user decision 2026-12-16, the JSA's romaji in all cases),
//! or without one the reading romanized with the core's rules (Hepburn with
//! macrons, as a printed reading is, #664). With both, the romanized reading
//! is a check: without its macrons it should equal the official form,
//! ignoring case, and an entry where it does not is reported as a mismatch.
//! The glossary knows nothing about where its entries come from.
//!
//! A glossary carries its own activation words and applies to a stream only
//! when one of the stream's names (its title or channel) contains one of them
//! (user decision 2026-12-16: the sumo glossary applies only on sumo
//! programmes; other programmes are translated as before).
//!
//! Recognized text passes through here in memory only, never logged, stored
//! or sent.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use crate::export;
use crate::provider::kotlin_space;

use super::frame::FrameTextHeld;
use super::{japanese_kana_only, romanize_kana, text_may_be_in_language};

/// One glossary entry. Entries are kept as given; they are read when the
/// glossary is built.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GlossaryEntry {
    /// The text as it is written, for example a name in kanji.
    pub source: String,
    /// Its kana reading: romanized by the core's rules, the form used
    /// without an official form and otherwise its check.
    pub reading: Option<String>,
    /// Its official English form, used as given when present.
    pub english: Option<String>,
}

/// An entry whose romanized reading, without macrons and ignoring case,
/// differs from its official English form. The official form is used, as
/// it always is.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GlossaryMismatch {
    pub source: String,
    /// The core's romanization of the reading.
    pub romaji: String,
    /// The official English form, which is used.
    pub english: String,
}

/// A glossary ready to apply: each source's English form, chosen once.
/// Build it with `glossary_new`.
#[export(opaque)]
#[derive(Debug, Clone)]
pub struct Glossary {
    /// By first character: (source, English form), longest source first.
    terms: BTreeMap<char, Vec<(String, String)>>,
    mismatches: Vec<GlossaryMismatch>,
    /// Activation words, folded; empty applies to every stream.
    words: Vec<String>,
}

/// An entry's source as it is matched: without surrounding white space.
fn source_key(source: &str) -> &str {
    source.trim_matches(kotlin_space)
}

/// Lower case, with full-width ASCII as ASCII, to match activation words.
fn folded_name(text: &str) -> String {
    text.chars()
        .map(|character| match character {
            '\u{FF01}'..='\u{FF5E}' => {
                char::from_u32(u32::from(character) - 0xFEE0).unwrap_or(character)
            }
            '\u{3000}' => ' ',
            other => other,
        })
        .flat_map(char::to_lowercase)
        .collect()
}

/// Lower case without macrons, to compare romaji with an official form.
fn folded(text: &str) -> String {
    text.chars()
        .map(|character| match character {
            'ā' | 'Ā' => 'a',
            'ē' | 'Ē' => 'e',
            'ī' | 'Ī' => 'i',
            'ō' | 'Ō' => 'o',
            'ū' | 'Ū' => 'u',
            other => other,
        })
        .flat_map(char::to_lowercase)
        .collect()
}

/// A glossary from `entries`, applying to streams named with one of `words`
/// (`glossary_applies`). An earlier entry for the same source wins
/// (`glossary_merge` puts the newer list first). An entry is skipped
/// without a source, or without a usable English form: a kana-only reading
/// or an official form. Blank words are ignored.
#[export]
pub fn glossary_new(entries: Vec<GlossaryEntry>, words: Vec<String>) -> Arc<Glossary> {
    let mut seen = BTreeSet::new();
    let mut terms: BTreeMap<char, Vec<(String, String)>> = BTreeMap::new();
    let mut mismatches = Vec::new();
    for entry in entries {
        let source = source_key(&entry.source);
        let Some(first) = source.chars().next() else {
            continue;
        };
        if seen.contains(source) {
            continue;
        }
        let romaji = entry
            .reading
            .filter(|reading| japanese_kana_only(reading.clone()))
            .map(romanize_kana)
            .filter(|romaji| !romaji.is_empty());
        let english = entry
            .english
            .map(|english| english.trim_matches(kotlin_space).to_owned())
            .filter(|english| !english.is_empty());
        let form = match (romaji, english) {
            (Some(romaji), Some(english)) => {
                if folded(&romaji) != folded(&english) {
                    mismatches.push(GlossaryMismatch {
                        source: source.to_owned(),
                        romaji,
                        english: english.clone(),
                    });
                }
                english
            }
            (Some(romaji), None) => romaji,
            (None, Some(english)) => english,
            (None, None) => continue,
        };
        seen.insert(source.to_owned());
        terms
            .entry(first)
            .or_default()
            .push((source.to_owned(), form));
    }
    for candidates in terms.values_mut() {
        // Longest first; a stable sort keeps the entries' order otherwise.
        candidates.sort_by_key(|(source, _)| std::cmp::Reverse(source.len()));
    }
    let words = words
        .iter()
        .map(|word| folded_name(word.trim_matches(kotlin_space)))
        .filter(|word| !word.is_empty())
        .collect();
    Arc::new(Glossary {
        terms,
        mismatches,
        words,
    })
}

/// Whether the glossary applies to a stream with these names (its title,
/// channel or source name): one of them contains one of the glossary's
/// activation words, ignoring case (full-width Latin letters match as
/// Latin). A glossary without words applies to every stream.
#[export]
pub fn glossary_applies(glossary: &Glossary, names: Vec<String>) -> bool {
    glossary.words.is_empty()
        || names.iter().map(|name| folded_name(name)).any(|name| {
            glossary
                .words
                .iter()
                .any(|word| name.contains(word.as_str()))
        })
}

/// The entries whose romanized reading differs from their official English
/// form, in the entries' order. For tests and tooling; nothing is logged.
#[export]
pub fn glossary_mismatches(glossary: &Glossary) -> Vec<GlossaryMismatch> {
    glossary.mismatches.clone()
}

/// Two lists combined, as when the two most recent lists are used together:
/// every entry of `newer`, then the entries of `older` whose source `newer`
/// does not have. Where both have a source, the newer entry wins; within a
/// list, its first entry for a source does.
#[export]
pub fn glossary_merge(newer: Vec<GlossaryEntry>, older: Vec<GlossaryEntry>) -> Vec<GlossaryEntry> {
    let mut seen = BTreeSet::new();
    newer
        .into_iter()
        .chain(older)
        .filter(|entry| seen.insert(source_key(&entry.source).to_owned()))
        .collect()
}

/// One entry of a glossary list: an entry with the list source's own
/// identity for it, which stays the same when its text changes (for example
/// a rikishi's id across name changes).
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GlossaryListEntry {
    pub id: i64,
    pub source: String,
    pub reading: Option<String>,
    pub english: Option<String>,
}

/// One edition of a glossary list, such as one tournament's list of names.
/// A larger edition is newer.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GlossaryList {
    pub edition: i64,
    pub entries: Vec<GlossaryListEntry>,
}

/// How many of a source's most recent editions are used together (user
/// decision 2026-12-15: the two most recent, so replays of the previous
/// edition still find names that changed or left).
const RECENT_EDITIONS: usize = 2;

/// The two most recent editions among `lists`, newest first. Where an
/// edition is given more than once, the first given is kept.
#[export]
pub fn glossary_lists_recent(lists: Vec<GlossaryList>) -> Vec<GlossaryList> {
    let mut seen = BTreeSet::new();
    let mut lists: Vec<GlossaryList> = lists
        .into_iter()
        .filter(|list| seen.insert(list.edition))
        .collect();
    lists.sort_by_key(|list| std::cmp::Reverse(list.edition));
    lists.truncate(RECENT_EDITIONS);
    lists
}

/// The entries of the two most recent editions among `lists`, combined with
/// `glossary_merge`: the newer edition's entry wins for a source both have.
#[export]
pub fn glossary_lists_entries(lists: Vec<GlossaryList>) -> Vec<GlossaryEntry> {
    glossary_lists_recent(lists)
        .into_iter()
        .map(|list| {
            list.entries
                .into_iter()
                .map(|entry| GlossaryEntry {
                    source: entry.source,
                    reading: entry.reading,
                    english: entry.english,
                })
                .collect::<Vec<_>>()
        })
        .reduce(glossary_merge)
        .unwrap_or_default()
}

/// Text with the glossary applied.
pub(crate) struct Glossed {
    pub text: String,
    /// Sources replaced.
    pub hits: usize,
}

/// Whether a replacement and its neighbour need a space between them: the
/// neighbour is a letter or a digit, of any script.
fn joins(character: Option<char>) -> bool {
    character.is_some_and(char::is_alphanumeric)
}

impl Glossary {
    /// The longest source at the start of `text`, with its English form.
    fn longest(&self, text: &str) -> Option<&(String, String)> {
        let first = text.chars().next()?;
        self.terms
            .get(&first)?
            .iter()
            .find(|(source, _)| text.starts_with(source.as_str()))
    }

    /// `text` with each source replaced by its English form, longest match
    /// first, left to right. A replacement is separated by a space from a
    /// letter or digit beside it.
    pub(crate) fn apply(&self, text: &str) -> Glossed {
        let mut result = String::with_capacity(text.len());
        let mut hits = 0;
        let mut replaced = false;
        let mut rest = text;
        while let Some(character) = rest.chars().next() {
            if let Some((source, english)) = self.longest(rest) {
                if joins(result.chars().last()) {
                    result.push(' ');
                }
                result.push_str(english);
                rest = &rest[source.len()..];
                hits += 1;
                replaced = true;
                continue;
            }
            if replaced && joins(Some(character)) {
                result.push(' ');
            }
            replaced = false;
            result.push(character);
            rest = &rest[character.len_utf8()..];
        }
        Glossed { text: result, hits }
    }
}

/// The glossary applied to one sample's held blocks, after the stability
/// filter. It comes before a printed reading (#664) and needs none. A block
/// left with no Japanese (no kana or kanji) shows its glossary forms instead
/// of a translation; otherwise a block with a glossary source is translated
/// with its English forms in place, and other blocks pass unchanged. With
/// `romanize` false (the translation target is Japanese) every block passes
/// unchanged.
#[export]
pub fn frame_text_glossary(
    glossary: &Glossary,
    held: Vec<FrameTextHeld>,
    romanize: bool,
) -> Vec<FrameTextHeld> {
    if !romanize {
        return held;
    }
    held.into_iter()
        .map(|entry| {
            let glossed = glossary.apply(&entry.text);
            if glossed.hits == 0 {
                entry
            } else if !text_may_be_in_language(glossed.text.clone(), "ja".to_owned()) {
                FrameTextHeld {
                    literal: Some(glossed.text),
                    ..entry
                }
            } else if entry.literal.is_some() {
                entry
            } else {
                FrameTextHeld {
                    text: glossed.text,
                    ..entry
                }
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::viewer::ViewerRect;

    fn entry(source: &str, reading: Option<&str>, english: Option<&str>) -> GlossaryEntry {
        GlossaryEntry {
            source: source.to_owned(),
            reading: reading.map(str::to_owned),
            english: english.map(str::to_owned),
        }
    }

    fn applied(glossary: &Glossary, text: &str) -> String {
        glossary.apply(text).text
    }

    fn names() -> Arc<Glossary> {
        glossary_new(
            vec![
                entry("大の里", Some("おおのさと"), Some("Onosato")),
                entry("前頭", None, Some("Maegashira")),
                entry("場所", None, Some("Basho")),
                entry("本場所", None, Some("Honbasho")),
            ],
            vec!["相撲".to_owned(), "sumo".to_owned()],
        )
    }

    #[test]
    fn the_official_form_is_used_as_given() {
        let glossary = names();
        assert_eq!(applied(&glossary, "大の里"), "Onosato");
        assert!(glossary_mismatches(&glossary).is_empty());
        let unofficial = glossary_new(vec![entry("大の里", Some("おおのさと"), None)], Vec::new());
        assert_eq!(applied(&unofficial, "大の里"), "Ōnosato");
    }

    #[test]
    fn a_differing_reading_is_reported() {
        let glossary = glossary_new(
            vec![entry(
                "湘南乃海",
                Some("しょうなんのうみ"),
                Some("Shonannoumi"),
            )],
            Vec::new(),
        );
        assert_eq!(applied(&glossary, "湘南乃海"), "Shonannoumi");
        assert_eq!(
            glossary_mismatches(&glossary),
            vec![GlossaryMismatch {
                source: "湘南乃海".to_owned(),
                romaji: "Shōnannōmi".to_owned(),
                english: "Shonannoumi".to_owned(),
            }]
        );
    }

    #[test]
    fn longest_match_with_spaces_beside_letters() {
        let glossary = names();
        assert_eq!(
            applied(&glossary, "東前頭三枚目大の里"),
            "東 Maegashira 三枚目 Onosato"
        );
        assert_eq!(applied(&glossary, "本場所"), "Honbasho");
        assert_eq!(applied(&glossary, "前頭大の里"), "Maegashira Onosato");
        assert_eq!(applied(&glossary, "「大の里」"), "「Onosato」");
    }

    #[test]
    fn entries_without_a_form_or_source_are_skipped() {
        let glossary = glossary_new(
            vec![
                entry("", None, Some("nothing")),
                entry("  ", Some("あ"), None),
                entry("名", Some("name"), None),
                entry("里", None, Some("  ")),
            ],
            vec![" ".to_owned()],
        );
        assert!(glossary.terms.is_empty());
        assert!(glossary.words.is_empty());
    }

    #[test]
    fn activation_words_in_a_stream_name() {
        let glossary = names();
        let applies = |names: &[&str]| {
            glossary_applies(
                &glossary,
                names.iter().map(|name| (*name).to_owned()).collect(),
            )
        };
        assert!(applies(&["大相撲LIVE 十一月場所"]));
        assert!(applies(&["News", "midnightsumo"]));
        assert!(applies(&["ＳＵＭＯ"]));
        assert!(!applies(&["ABEMA NEWSチャンネル", "居場所"]));
        assert!(!applies(&[]));
        assert!(glossary_applies(
            &glossary_new(Vec::new(), Vec::new()),
            Vec::new()
        ));
    }

    #[test]
    fn merge_keeps_the_newer_entry() {
        let merged = glossary_merge(
            vec![entry("甲", Some("こう"), None)],
            vec![
                entry("甲", Some("きのえ"), None),
                entry("乙", None, Some("b")),
            ],
        );
        assert_eq!(
            merged,
            vec![
                entry("甲", Some("こう"), None),
                entry("乙", None, Some("b"))
            ]
        );
    }

    fn held(text: &str, literal: Option<&str>) -> FrameTextHeld {
        FrameTextHeld {
            id: 1,
            text: text.to_owned(),
            bounds: ViewerRect {
                left: 0,
                top: 0,
                width: 10,
                height: 10,
            },
            line_height: 10,
            literal: literal.map(str::to_owned),
            misses: 0,
        }
    }

    #[test]
    fn frame_text_blocks() {
        let glossary = names();
        let result = frame_text_glossary(
            &glossary,
            vec![
                held("大の里", Some("Ōnosato")),
                held("前頭 大の里", None),
                held("今日の場所", None),
                held("ニュース", None),
            ],
            true,
        );
        assert_eq!(
            result,
            vec![
                held("大の里", Some("Onosato")),
                FrameTextHeld {
                    literal: Some("Maegashira Onosato".to_owned()),
                    ..held("前頭 大の里", None)
                },
                held("今日の Basho", None),
                held("ニュース", None),
            ]
        );
        let unchanged = vec![held("前頭", None)];
        assert_eq!(
            frame_text_glossary(&glossary, unchanged.clone(), false),
            unchanged
        );
    }
}
