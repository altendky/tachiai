//! Sumo terms, romanized rather than translated (#1752, user decision
//! 2026-12-15: 前頭 → maegashira, 場所 → basho). A short fixed list of
//! divisions, ranks and the words around a tournament and its bouts, in
//! lower case, Hepburn with macrons as the core romanizes names. It is one
//! glossary source; the glossary itself knows nothing about sumo. The sumo
//! glossary applies only on sumo programmes (user decision 2026-12-16), so
//! words with everyday meanings (場所, 初日, 中日, 部屋) are included.

use crate::export;

use super::glossary::GlossaryEntry;

/// Source and English form.
const TERMS: &[(&str, &str)] = &[
    // Divisions.
    ("幕内", "makuuchi"),
    ("十両", "jūryō"),
    ("幕下", "makushita"),
    ("三段目", "sandanme"),
    ("序二段", "jonidan"),
    ("序ノ口", "jonokuchi"),
    // Ranks and wrestlers.
    ("横綱", "yokozuna"),
    ("大関", "ōzeki"),
    ("関脇", "sekiwake"),
    ("小結", "komusubi"),
    ("前頭", "maegashira"),
    ("三役", "san'yaku"),
    ("関取", "sekitori"),
    ("力士", "rikishi"),
    ("親方", "oyakata"),
    ("行司", "gyōji"),
    ("呼出", "yobidashi"),
    ("部屋", "heya"),
    // The tournament.
    ("場所", "basho"),
    ("本場所", "honbasho"),
    ("番付", "banzuke"),
    ("初日", "shonichi"),
    ("中日", "nakabi"),
    ("千秋楽", "senshūraku"),
    ("取組", "torikumi"),
    ("結びの一番", "musubi no ichiban"),
    ("土俵", "dohyō"),
    ("土俵入り", "dohyō-iri"),
    ("決まり手", "kimarite"),
    ("勝ち越し", "kachikoshi"),
    ("負け越し", "makekoshi"),
    ("優勝", "yūshō"),
    ("懸賞", "kenshō"),
    ("金星", "kinboshi"),
    ("殊勲賞", "shukunshō"),
    ("敢闘賞", "kantōshō"),
    ("技能賞", "ginōshō"),
];

/// The sumo glossary's activation words (user decision 2026-12-16): it
/// applies to a stream whose title or channel names sumo.
#[export]
pub fn sumo_glossary_words() -> Vec<String> {
    vec!["相撲".to_owned(), "sumo".to_owned()]
}

/// The fixed sumo terms as glossary entries, each with its English form
/// and no reading.
#[export]
pub fn sumo_terms_glossary() -> Vec<GlossaryEntry> {
    TERMS
        .iter()
        .map(|(source, english)| GlossaryEntry {
            source: (*source).to_owned(),
            reading: None,
            english: Some((*english).to_owned()),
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

    #[test]
    fn spellings_follow_the_core_romanization() {
        assert_eq!(TERMS.len(), READINGS.len());
        for ((source, english), (reading_source, reading)) in TERMS.iter().zip(READINGS) {
            assert_eq!(source, reading_source);
            let romaji = romanize_kana((*reading).to_owned()).to_lowercase();
            // まくうち is two words, maku and uchi: no long vowel.
            let expected = if *source == "幕内" {
                "makūchi".to_owned()
            } else {
                english.replace('-', "")
            };
            assert_eq!(romaji, expected, "{source}");
        }
    }

    #[test]
    fn sources_are_unique() {
        let sources: std::collections::BTreeSet<&str> =
            TERMS.iter().map(|(source, _)| *source).collect();
        assert_eq!(sources.len(), TERMS.len());
    }
}
