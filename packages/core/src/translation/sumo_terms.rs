//! Sumo terms, romanized rather than translated (#1752, user decision
//! 2026-12-15: 前頭 → maegashira, 場所 → basho). A short fixed list of
//! divisions, ranks and the words around a tournament and its bouts. They
//! follow the Japan Sumo Association's English site (user decision
//! 2026-12-16): its spelling and capitalization where it uses the term
//! (Maegashira and Juryo in its banzuke, Kimarite in its results,
//! Shukun-sho in its prizes, Oyakata in its members list; 部屋 is Stable, as
//! in its Sumo Stable Guide), and the same style otherwise: capitalized and
//! without macrons, with Kachi-koshi hyphenated as its Kesho-mawashi is. It
//! is one
//! glossary source; the glossary itself knows nothing about sumo. The sumo
//! glossary applies only on sumo programmes (user decision 2026-12-16), so
//! words with everyday meanings (場所, 初日, 中日, 部屋) are included.

use crate::export;

use super::glossary::GlossaryEntry;

/// Source and English form.
const TERMS: &[(&str, &str)] = &[
    // Divisions.
    ("幕内", "Makuuchi"),
    ("十両", "Juryo"),
    ("幕下", "Makushita"),
    ("三段目", "Sandanme"),
    ("序二段", "Jonidan"),
    ("序ノ口", "Jonokuchi"),
    // Ranks and wrestlers.
    ("横綱", "Yokozuna"),
    ("大関", "Ozeki"),
    ("関脇", "Sekiwake"),
    ("小結", "Komusubi"),
    ("前頭", "Maegashira"),
    ("三役", "Sanyaku"),
    ("関取", "Sekitori"),
    ("力士", "Rikishi"),
    ("親方", "Oyakata"),
    ("行司", "Gyoji"),
    ("呼出", "Yobidashi"),
    ("部屋", "Stable"),
    // The tournament.
    ("場所", "Basho"),
    ("本場所", "Honbasho"),
    ("番付", "Banzuke"),
    ("初日", "Shonichi"),
    ("中日", "Nakabi"),
    ("千秋楽", "Senshuraku"),
    ("取組", "Torikumi"),
    ("結びの一番", "Musubi no ichiban"),
    ("土俵", "Dohyo"),
    ("土俵入り", "Dohyo-iri"),
    ("決まり手", "Kimarite"),
    ("勝ち越し", "Kachi-koshi"),
    ("負け越し", "Make-koshi"),
    ("優勝", "Yusho"),
    ("懸賞", "Kensho"),
    ("金星", "Kinboshi"),
    ("殊勲賞", "Shukun-sho"),
    ("敢闘賞", "Kanto-sho"),
    ("技能賞", "Gino-sho"),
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
        assert_eq!(TERMS.len(), READINGS.len());
        for ((source, english), (reading_source, reading)) in TERMS.iter().zip(READINGS) {
            assert_eq!(source, reading_source);
            let romaji = plain(&romanize_kana((*reading).to_owned()));
            let expected = match *source {
                // まくうち is two words, maku and uchi: no long vowel.
                "幕内" => "makuchi".to_owned(),
                // The JSA translates 部屋 as Stable rather than romanizing it.
                "部屋" => "heya".to_owned(),
                _ => plain(english),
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
