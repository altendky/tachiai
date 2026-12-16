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

/// A live channel's listed programme, from its schedule.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct GlossaryProgram {
    pub title: String,
    pub start_epoch_ms: i64,
    pub end_epoch_ms: i64,
}

/// The names that choose a live channel's glossary, and when to look up its
/// schedule.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct GlossaryAiring {
    /// The stream's names, then the title of the programme airing now, if
    /// any.
    pub names: Vec<String>,
    /// When to look up the channel's schedule; `None`: not again.
    pub look_up_at_epoch_ms: Option<i64>,
}

/// The names that choose a live channel's glossary at `now_epoch_ms`: its
/// stream's names and the title of the programme airing then (user decision
/// 2026-12-16: a channel whose name lacks the activation words still uses
/// the glossary while it airs a programme that has them).
///
/// - When the stream's names alone apply the glossary, the schedule is not
///   needed and never looked up.
/// - With no `schedule` (not looked up yet), it is looked up now.
/// - Otherwise the airing programme is the listed one covering now, from its
///   start until before its end (the latest-starting if several overlap, the
///   first listed of equals). The schedule is looked up again at its end,
///   or with none airing at the next listed start; with neither, not again.
///   A failed lookup passes the schedule known before it, or an empty one.
#[export]
pub fn glossary_airing(
    glossary: &Glossary,
    names: Vec<String>,
    schedule: Option<Vec<GlossaryProgram>>,
    now_epoch_ms: i64,
) -> GlossaryAiring {
    if glossary_applies(glossary, names.clone()) {
        return GlossaryAiring {
            names,
            look_up_at_epoch_ms: None,
        };
    }
    let Some(schedule) = schedule else {
        return GlossaryAiring {
            names,
            look_up_at_epoch_ms: Some(now_epoch_ms),
        };
    };
    let mut airing: Option<&GlossaryProgram> = None;
    for program in &schedule {
        if now_epoch_ms >= program.start_epoch_ms
            && now_epoch_ms < program.end_epoch_ms
            && airing.is_none_or(|best| program.start_epoch_ms > best.start_epoch_ms)
        {
            airing = Some(program);
        }
    }
    match airing {
        Some(program) => {
            let look_up_at_epoch_ms = Some(program.end_epoch_ms);
            let mut names = names;
            names.push(program.title.clone());
            GlossaryAiring {
                names,
                look_up_at_epoch_ms,
            }
        }
        None => GlossaryAiring {
            names,
            look_up_at_epoch_ms: schedule
                .iter()
                .map(|program| program.start_epoch_ms)
                .filter(|start| *start > now_epoch_ms)
                .min(),
        },
    }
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

    #[test]
    fn a_live_channel_counts_its_airing_programme() {
        let glossary = names();
        let channel = vec!["ABEMA SPORTS".to_owned()];
        let program = |title: &str, start: i64, end: i64| GlossaryProgram {
            title: title.to_owned(),
            start_epoch_ms: start,
            end_epoch_ms: end,
        };
        let schedule = vec![
            program("大相撲LIVE 十一月場所", 1_000, 2_000),
            program("サッカー", 2_000, 3_000),
        ];
        let at = |now: i64, schedule: Option<Vec<GlossaryProgram>>| {
            let airing = glossary_airing(&glossary, channel.clone(), schedule, now);
            (
                glossary_applies(&glossary, airing.names),
                airing.look_up_at_epoch_ms,
            )
        };
        assert_eq!(at(500, None), (false, Some(500)));
        assert_eq!(at(500, Some(schedule.clone())), (false, Some(1_000)));
        assert_eq!(at(1_500, Some(schedule.clone())), (true, Some(2_000)));
        assert_eq!(at(2_000, Some(schedule.clone())), (false, Some(3_000)));
        assert_eq!(at(3_000, Some(schedule)), (false, None));
        assert_eq!(at(1_500, Some(Vec::new())), (false, None));
        let sumo = glossary_airing(&glossary, vec!["大相撲LIVE".to_owned()], None, 500);
        assert_eq!(sumo.look_up_at_epoch_ms, None);
    }
}
