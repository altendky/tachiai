//! The sumo glossary's data (#1752): its terms, romanized rather than
//! translated (user decision 2026-12-15: 前頭 → maegashira, 場所 → basho),
//! and each batch's rules, read from `providers/jsa/sumo-glossary.json`
//! (user request 2026-12-16: special cases are data, not code). The terms
//! follow the Japan Sumo Association's English site (user decision
//! 2026-12-16): its spelling and capitalization where it uses the term
//! (Maegashira and Juryo in its banzuke, Kimarite in its results,
//! Shukun-sho in its prizes, Oyakata in its members list; 部屋 is Stable, as
//! in its Sumo Stable Guide), and the same style otherwise: capitalized and
//! without macrons, with Kachi-koshi hyphenated as its Kesho-mawashi is.
//!
//! Each batch carries its title-match words (the sumo glossary applies only
//! on sumo programmes, user decision 2026-12-16, so words with everyday
//! meanings such as 場所, 初日, 中日 and 部屋 are included) and its boundary
//! terms (the ranks, after which a one-kanji name stands alone). The
//! glossary knows nothing about sumo.

use serde::Deserialize;

use crate::export;

use super::glossary::GlossaryEntry;

/// The hand-edited data.
const DATA: &str = include_str!("../../../../providers/jsa/sumo-glossary.json");

#[derive(Deserialize)]
pub(crate) struct SumoGlossaryData {
    pub terms: TermsBatch,
    pub names: NamesBatch,
}

#[derive(Deserialize)]
pub(crate) struct TermsBatch {
    pub words: Vec<String>,
    pub boundaries: Vec<String>,
    pub entries: Vec<Term>,
}

#[derive(Deserialize)]
pub(crate) struct Term {
    pub source: String,
    pub english: String,
    #[serde(default)]
    pub standalone: bool,
}

#[derive(Deserialize)]
pub(crate) struct NamesBatch {
    pub words: Vec<String>,
    pub boundaries: Vec<String>,
}

/// The sumo glossary's data, checked by the core's tests.
pub(crate) fn sumo_glossary_data() -> SumoGlossaryData {
    serde_json::from_str(DATA)
        .expect("providers/jsa/sumo-glossary.json is checked by the core's tests")
}

/// The sumo glossary's title-match words (user decision 2026-12-16): it
/// applies to a stream whose title or channel names sumo. Every batch's
/// words, each once.
#[export]
pub fn sumo_glossary_words() -> Vec<String> {
    let data = sumo_glossary_data();
    let mut words: Vec<String> = Vec::new();
    for word in data.terms.words.into_iter().chain(data.names.words) {
        if !words.contains(&word) {
            words.push(word);
        }
    }
    words
}

/// The sumo terms as glossary entries, each with its English form and
/// options and no reading.
#[export]
pub fn sumo_terms_glossary() -> Vec<GlossaryEntry> {
    sumo_glossary_data()
        .terms
        .entries
        .into_iter()
        .map(|term| GlossaryEntry {
            source: term.source,
            reading: None,
            english: Some(term.english),
            standalone: term.standalone,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::romanize_kana;

    /// Each term's kana, to check its spelling against the core's Hepburn.
    const READINGS: &[(&str, &str)] = &[
        ("幕内", "まくうち"),
        ("十両", "じゅうりょう"),
        ("幕下", "まくした"),
        ("三段目", "さんだんめ"),
        ("序二段", "じょにだん"),
        ("序ノ口", "じょのくち"),
        ("横綱", "よこづな"),
        ("大関", "おおぜき"),
        ("関脇", "せきわけ"),
        ("小結", "こむすび"),
        ("前頭", "まえがしら"),
        ("三役", "さんやく"),
        ("関取", "せきとり"),
        ("力士", "りきし"),
        ("親方", "おやかた"),
        ("行司", "ぎょうじ"),
        ("呼出", "よびだし"),
        ("部屋", "へや"),
        ("場所", "ばしょ"),
        ("本場所", "ほんばしょ"),
        ("番付", "ばんづけ"),
        ("初日", "しょにち"),
        ("中日", "なかび"),
        ("千秋楽", "せんしゅうらく"),
        ("取組", "とりくみ"),
        ("結びの一番", "むすび の いちばん"),
        ("土俵", "どひょう"),
        ("土俵入り", "どひょういり"),
        ("決まり手", "きまりて"),
        ("勝ち越し", "かちこし"),
        ("負け越し", "まけこし"),
        ("優勝", "ゆうしょう"),
        ("懸賞", "けんしょう"),
        ("金星", "きんぼし"),
        ("殊勲賞", "しゅくんしょう"),
        ("敢闘賞", "かんとうしょう"),
        ("技能賞", "ぎのうしょう"),
    ];

    /// Each term's spelling against the core's Hepburn for its kana, ignoring
    /// case, macrons, hyphens, spaces and apostrophes. Two terms are exempt:
    /// まくうち is two words, maku and uchi, with no long vowel (Makuuchi);
    /// and the JSA translates 部屋 as Stable rather than romanizing it.
    #[test]
    fn spellings_follow_the_core_romanization() {
        // Lower case, without macrons, hyphens, spaces or apostrophes.
        fn plain(text: &str) -> String {
            text.chars()
                .flat_map(char::to_lowercase)
                .filter(|character| !matches!(character, '-' | ' ' | '\''))
                .map(|character| match character {
                    'ā' => 'a',
                    'ē' => 'e',
                    'ī' => 'i',
                    'ō' => 'o',
                    'ū' => 'u',
                    other => other,
                })
                .collect()
        }
        let terms = sumo_terms_glossary();
        assert_eq!(terms.len(), READINGS.len());
        for term in &terms {
            let source = term.source.as_str();
            let reading = READINGS
                .iter()
                .find(|(reading_source, _)| *reading_source == source)
                .map(|(_, reading)| *reading)
                .unwrap_or_else(|| panic!("{source} has no reading to check"));
            let romaji = plain(&romanize_kana(reading.to_owned()));
            let expected = match source {
                "幕内" => "makuchi".to_owned(),
                "部屋" => "heya".to_owned(),
                _ => plain(term.english.as_deref().unwrap_or_default()),
            };
            assert_eq!(romaji, expected, "{source}");
        }
    }

    #[test]
    fn the_data_is_well_formed() {
        let data = sumo_glossary_data();
        let sources: std::collections::BTreeSet<&str> = data
            .terms
            .entries
            .iter()
            .map(|term| term.source.as_str())
            .collect();
        assert_eq!(sources.len(), data.terms.entries.len(), "unique sources");
        for term in &data.terms.entries {
            assert!(!term.source.trim().is_empty() && !term.english.trim().is_empty());
        }
        for words in [&data.terms.words, &data.names.words] {
            assert!(!words.is_empty() && words.iter().all(|word| !word.trim().is_empty()));
        }
        // The boundary terms are ranks, each a term.
        for boundary in data.terms.boundaries.iter().chain(&data.names.boundaries) {
            assert!(sources.contains(boundary.as_str()), "{boundary}");
        }
    }
}
