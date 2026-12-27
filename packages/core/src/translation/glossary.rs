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
//! The same glossary applies to provider-supplied text on a sumo programme
//! (user decision 2026-12-16, #1771), before it is translated.
//!
//! Recognized and provider text pass through here in memory only, never
//! logged, stored or sent.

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
    /// Whether to match the source only where it stands alone: as the whole
    /// text, set off by white space or punctuation on both sides, or right
    /// after one of its batch's boundary terms and followed by white space,
    /// punctuation or the end. For a short source that also occurs inside
    /// ordinary words (a one-kanji name such as 天 in 天皇賜杯). Set by
    /// the entry's source: its data or its adapter.
    pub standalone: bool,
}

/// A batch of entries with its own rules: a glossary source such as a
/// fixed term list or one list of names. The rules are data, so the
/// glossary itself has no case-specific code.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GlossaryBatch {
    /// Title-match words: the batch applies to a stream when one of the
    /// stream's names contains one, ignoring case (`glossary_applies`).
    /// Without words it applies to every stream. Blank words are ignored.
    pub words: Vec<String>,
    /// Text after which the batch's standalone entries also stand alone,
    /// for example ranks before a name. Blank terms are ignored.
    pub boundaries: Vec<String>,
    pub entries: Vec<GlossaryEntry>,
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

/// A source ready to match.
#[derive(Debug, Clone)]
struct Term {
    source: String,
    english: String,
    standalone: bool,
    /// Its batch, by index.
    batch: usize,
}

/// A batch's rules, read.
#[derive(Debug, Clone)]
struct BatchRules {
    /// Title-match words, folded; none applies to every stream.
    words: Vec<String>,
    boundaries: Vec<String>,
}

impl BatchRules {
    fn applies(&self, names: &[String]) -> bool {
        self.words.is_empty()
            || names
                .iter()
                .any(|name| self.words.iter().any(|word| name.contains(word.as_str())))
    }
}

/// A glossary ready to apply: each source's English form, chosen once.
/// Build it with `glossary_new` or `glossary_from_batches`.
#[export(opaque)]
#[derive(Debug, Clone)]
pub struct Glossary {
    /// By first character, longest source first.
    terms: BTreeMap<char, Vec<Term>>,
    /// With their batch's index.
    mismatches: Vec<(usize, GlossaryMismatch)>,
    batches: Vec<BatchRules>,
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
/// (`glossary_applies`): one batch without boundary terms.
#[export]
pub fn glossary_new(entries: Vec<GlossaryEntry>, words: Vec<String>) -> Arc<Glossary> {
    glossary_from_batches(vec![GlossaryBatch {
        words,
        boundaries: Vec::new(),
        entries,
    }])
}

/// A glossary from batches, each with its own title-match words and
/// boundary terms. An earlier entry for the same source wins, in an
/// earlier batch or earlier in the same batch (`glossary_merge` puts the
/// newer list first). An entry is skipped without a source, or without a
/// usable English form: a kana-only reading or an official form.
#[export]
pub fn glossary_from_batches(batches: Vec<GlossaryBatch>) -> Arc<Glossary> {
    let mut seen = BTreeSet::new();
    let mut terms: BTreeMap<char, Vec<Term>> = BTreeMap::new();
    let mut mismatches = Vec::new();
    let mut rules = Vec::new();
    for (
        batch,
        GlossaryBatch {
            words,
            boundaries,
            entries,
        },
    ) in batches.into_iter().enumerate()
    {
        rules.push(BatchRules {
            words: words
                .iter()
                .map(|word| folded_name(word.trim_matches(kotlin_space)))
                .filter(|word| !word.is_empty())
                .collect(),
            boundaries: boundaries
                .iter()
                .map(|term| term.trim_matches(kotlin_space).to_owned())
                .filter(|term| !term.is_empty())
                .collect(),
        });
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
                        mismatches.push((
                            batch,
                            GlossaryMismatch {
                                source: source.to_owned(),
                                romaji,
                                english: english.clone(),
                            },
                        ));
                    }
                    english
                }
                (Some(romaji), None) => romaji,
                (None, Some(english)) => english,
                (None, None) => continue,
            };
            let standalone = entry.standalone;
            seen.insert(source.to_owned());
            terms.entry(first).or_default().push(Term {
                source: source.to_owned(),
                english: form,
                standalone,
                batch,
            });
        }
    }
    for candidates in terms.values_mut() {
        // Longest first; a stable sort keeps the entries' order otherwise.
        candidates.sort_by_key(|term| std::cmp::Reverse(term.source.len()));
    }
    Arc::new(Glossary {
        terms,
        mismatches,
        batches: rules,
    })
}

/// Whether the glossary applies to a stream with these names (its title,
/// channel or source name): one of its batches does, because one of the
/// names contains one of the batch's title-match words, ignoring case
/// (full-width Latin letters match as Latin), or because the batch has no
/// words.
#[export]
pub fn glossary_applies(glossary: &Glossary, names: Vec<String>) -> bool {
    let names: Vec<String> = names.iter().map(|name| folded_name(name)).collect();
    glossary.batches.iter().any(|batch| batch.applies(&names))
}

/// The glossary for a stream with these names: only the batches that apply
/// to it (`glossary_applies`), each keeping its rules. Without any, nothing
/// is replaced.
#[export]
pub fn glossary_select(glossary: &Glossary, names: Vec<String>) -> Arc<Glossary> {
    let applying = glossary.applying(&names);
    let terms = glossary
        .terms
        .iter()
        .map(|(first, candidates)| {
            let kept: Vec<Term> = candidates
                .iter()
                .filter(|term| applying[term.batch])
                .cloned()
                .collect();
            (*first, kept)
        })
        .filter(|(_, kept)| !kept.is_empty())
        .collect();
    Arc::new(Glossary {
        terms,
        mismatches: glossary
            .mismatches
            .iter()
            .filter(|(batch, _)| applying[*batch])
            .cloned()
            .collect(),
        batches: glossary.batches.clone(),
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
    glossary
        .mismatches
        .iter()
        .map(|(_, mismatch)| mismatch.clone())
        .collect()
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
/// The entries have no options; a list's adapter may set them.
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
                    standalone: false,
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
    /// Whether each batch applies to a stream with these names
    /// (`glossary_applies`), by index.
    fn applying(&self, names: &[String]) -> Vec<bool> {
        let names: Vec<String> = names.iter().map(|name| folded_name(name)).collect();
        self.batches
            .iter()
            .map(|batch| batch.applies(&names))
            .collect()
    }

    /// Whether a standalone term of `batch` stands alone between `before`
    /// and `after`: nothing joins it after, and nothing joins it before or
    /// `before` ends with one of the batch's boundary terms.
    fn stands_alone(&self, batch: usize, before: &str, after: &str) -> bool {
        !joins(after.chars().next())
            && (!joins(before.chars().last())
                || self.batches[batch]
                    .boundaries
                    .iter()
                    .any(|term| before.ends_with(term.as_str())))
    }

    /// The longest source of a batch it `uses` at the start of `rest`,
    /// after `before`.
    fn longest(&self, before: &str, rest: &str, uses: &impl Fn(usize) -> bool) -> Option<&Term> {
        let first = rest.chars().next()?;
        self.terms.get(&first)?.iter().find(|term| {
            uses(term.batch)
                && rest.starts_with(term.source.as_str())
                && (!term.standalone
                    || self.stands_alone(term.batch, before, &rest[term.source.len()..]))
        })
    }

    /// `text` with each source replaced by its English form, longest match
    /// first, left to right. A replacement is separated by a space from a
    /// letter or digit beside it.
    pub(crate) fn apply(&self, text: &str) -> Glossed {
        self.apply_where(text, |_| true)
    }

    /// `apply` with only the batches it `uses`, by index.
    fn apply_where(&self, text: &str, uses: impl Fn(usize) -> bool) -> Glossed {
        let mut result = String::with_capacity(text.len());
        let mut hits = 0;
        let mut replaced = false;
        let mut rest = text;
        while let Some(character) = rest.chars().next() {
            let before = &text[..text.len() - rest.len()];
            if let Some(term) = self.longest(before, rest, &uses) {
                if joins(result.chars().last()) {
                    result.push(' ');
                }
                result.push_str(&term.english);
                rest = &rest[term.source.len()..];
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

/// What the glossary makes of one text.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GlossaryText {
    /// No source was replaced: the text is translated as before.
    Unchanged,
    /// Translated with the English forms in place of their sources.
    Translate { text: String },
    /// No Japanese (kana or kanji) is left: shown as it is, instead of a
    /// translation.
    Literal { text: String },
}

impl From<Glossed> for GlossaryText {
    fn from(glossed: Glossed) -> Self {
        if glossed.hits == 0 {
            Self::Unchanged
        } else if !text_may_be_in_language(glossed.text.clone(), "ja".to_owned()) {
            Self::Literal { text: glossed.text }
        } else {
            Self::Translate { text: glossed.text }
        }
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
        .map(
            |entry| match GlossaryText::from(glossary.apply(&entry.text)) {
                GlossaryText::Unchanged => entry,
                GlossaryText::Literal { text } => FrameTextHeld {
                    literal: Some(text),
                    ..entry
                },
                GlossaryText::Translate { .. } if entry.literal.is_some() => entry,
                GlossaryText::Translate { text } => FrameTextHeld { text, ..entry },
            },
        )
        .collect()
}

/// The glossary applied to one provider-supplied text (a title, channel
/// name, tab or description), before it is translated (user decision
/// 2026-12-16, #1771). Only the batches that apply to the text itself or to
/// its stream's `names` (title, channel or source name) are used, as
/// `glossary_select` keeps them, each with its own standalone entries and
/// boundary terms. Replacement is as for text in the video
/// (`frame_text_glossary`): text left with no Japanese shows its forms
/// instead of a translation; other text with a source is translated with
/// the forms in place. With `romanize` false (the translation target is
/// Japanese) the text is unchanged. Display only: the original stays for
/// search, matching and storage.
#[export]
pub fn provider_text_glossary(
    glossary: &Glossary,
    text: String,
    names: Vec<String>,
    romanize: bool,
) -> GlossaryText {
    if !romanize {
        return GlossaryText::Unchanged;
    }
    let mut names = names;
    names.push(text.clone());
    let applying = glossary.applying(&names);
    if !applying.contains(&true) {
        return GlossaryText::Unchanged;
    }
    glossary.apply_where(&text, |batch| applying[batch]).into()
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
            standalone: false,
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
    fn a_standalone_entry_matches_only_where_it_stands_alone() {
        let glossary = glossary_from_batches(vec![GlossaryBatch {
            words: Vec::new(),
            boundaries: vec!["前頭".to_owned()],
            entries: vec![
                GlossaryEntry {
                    standalone: true,
                    ..entry("天", None, Some("Amane"))
                },
                entry("前頭", None, Some("Maegashira")),
                entry("輝", None, Some("Kagayaki")),
            ],
        }]);
        for (text, expected) in [
            ("天", "Amane"),
            ("「天」", "「Amane」"),
            ("前頭 天", "Maegashira Amane"),
            ("前頭天", "Maegashira Amane"),
            ("天皇賜杯", "天皇賜杯"),
            ("天気", "天気"),
            ("前頭天気", "Maegashira 天気"),
            // Not standalone: it matches anywhere.
            ("輝く", "Kagayaki く"),
        ] {
            assert_eq!(applied(&glossary, text), expected, "{text}");
        }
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
        assert!(glossary.batches[0].words.is_empty());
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
    fn provider_text_on_a_sumo_programme() {
        let glossary = glossary_from_batches(vec![
            GlossaryBatch {
                words: vec!["相撲".to_owned(), "sumo".to_owned()],
                boundaries: vec!["前頭".to_owned()],
                entries: vec![
                    entry("幕内", None, Some("Makuuchi")),
                    entry("場所", None, Some("Basho")),
                    entry("前頭", None, Some("Maegashira")),
                    GlossaryEntry {
                        standalone: true,
                        ..entry("天", None, Some("Amane"))
                    },
                ],
            },
            GlossaryBatch {
                words: vec!["news".to_owned()],
                boundaries: Vec::new(),
                entries: vec![entry("速報", None, Some("Flash"))],
            },
        ]);
        let glossed = |text: &str, names: &[&str]| {
            provider_text_glossary(
                &glossary,
                text.to_owned(),
                names.iter().map(|name| (*name).to_owned()).collect(),
                true,
            )
        };
        let translate = |text: &str| GlossaryText::Translate {
            text: text.to_owned(),
        };
        // The text itself names a sumo programme.
        assert_eq!(
            glossed("大相撲LIVE 十一月場所（幕内）", &[]),
            translate("大相撲LIVE 十一月 Basho（Makuuchi）")
        );
        // Its stream's title or channel does.
        assert_eq!(
            glossed("生中継・見逃し 幕内", &["midnightsumo"]),
            translate("生中継・見逃し Makuuchi")
        );
        assert_eq!(
            glossed("前頭天", &["大相撲"]),
            GlossaryText::Literal {
                text: "Maegashira Amane".to_owned()
            }
        );
        // Another programme: unchanged, as is a batch that does not apply.
        assert_eq!(glossed("居場所", &["ABEMA NEWS"]), GlossaryText::Unchanged);
        assert_eq!(glossed("速報 幕内", &["news"]), translate("Flash 幕内"));
        assert_eq!(glossed("天皇賜杯", &["sumo"]), GlossaryText::Unchanged);
        assert_eq!(
            provider_text_glossary(&glossary, "幕内".to_owned(), vec!["sumo".to_owned()], false),
            GlossaryText::Unchanged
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
