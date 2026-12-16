//! Rikishi names from the Japan Sumo Association (JSA) for the sumo glossary
//! (#1752). This is the glossary's adapter for the JSA's lists; the glossary
//! itself knows nothing about sumo.
//!
//! The JSA's English banzuke gives each rikishi's id and official romaji;
//! the kanji shikona and its kana reading are only on the rikishi's profile
//! page. A names-only list keeps, per basho, each rikishi's id, kanji, kana
//! and romaji and nothing else (user decision 2026-12-16): no rank, stable,
//! profile, record, photo or page markup. Entries are ordered by id, not by
//! rank. The parsers here return only those fields.
//!
//! The app ships a copy (`providers/jsa/rikishi-names.json`, written by
//! `tools/jsa-names`), and the two most recent basho are used together, the
//! newer winning for a kanji both have (user decision 2026-12-15).

use std::collections::BTreeMap;
use std::sync::Arc;

use serde::Deserialize;
use serde_json::Value;

use crate::export;
use crate::provider::kotlin_space;

use super::glossary::{
    Glossary, GlossaryBatch, GlossaryEntry, GlossaryList, GlossaryListEntry, glossary_from_batches,
    glossary_lists_entries, glossary_lists_recent,
};
use super::japanese_kana_only;
use super::sumo_terms::{sumo_glossary_data, sumo_terms_glossary};

/// The shipped names-only lists.
const SHIPPED: &str = include_str!("../../../../providers/jsa/rikishi-names.json");

/// The JSA's English banzuke, one division per request.
const BANZUKE_URL: &str = "https://www.sumo.or.jp/EnHonbashoBanzuke/indexAjax/";
/// A rikishi's Japanese profile page, which has the kanji and kana.
const PROFILE_URL: &str = "https://www.sumo.or.jp/ResultRikishiData/profile/";
/// Makuuchi (1) to jonokuchi (6).
const DIVISIONS: std::ops::RangeInclusive<i32> = 1..=6;

#[derive(Deserialize)]
struct Shipped {
    lists: Vec<GlossaryList>,
}

/// The shipped lists, as written by `tools/jsa-names`.
pub(super) fn shipped_lists() -> Vec<GlossaryList> {
    serde_json::from_str::<Shipped>(SHIPPED)
        .expect("providers/jsa/rikishi-names.json is checked by the core's tests")
        .lists
}

/// One division's English banzuke request: a form POST.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsaBanzukeRequest {
    /// 1 (makuuchi) to 6 (jonokuchi).
    pub division: i32,
    pub url: String,
    /// The `application/x-www-form-urlencoded` body. The JSA answers with
    /// the current basho whatever `basho_id` says, so it is left empty.
    pub form: String,
}

/// The requests for the current English banzuke, all six divisions. Each
/// answers with the whole division on its first page.
#[export]
pub fn jsa_banzuke_requests() -> Vec<JsaBanzukeRequest> {
    DIVISIONS
        .map(|division| JsaBanzukeRequest {
            division,
            url: format!("{BANZUKE_URL}{division}/1/"),
            form: format!("kakuzuke_id={division}&basho_id=&page=1"),
        })
        .collect()
}

/// The profile page with a rikishi's kanji shikona and its reading.
#[export]
pub fn jsa_profile_url(rikishi_id: i64) -> String {
    format!("{PROFILE_URL}{rikishi_id}/")
}

/// A rikishi on the English banzuke: only the id and the official romaji.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsaBanzukeRikishi {
    pub rikishi_id: i64,
    /// The official romaji shikona, without the given name.
    pub shikona: String,
}

/// One division of the English banzuke, names only.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsaBanzuke {
    pub basho_id: i64,
    pub rikishi: Vec<JsaBanzukeRikishi>,
}

/// An integer written as a JSON number or a string of digits.
fn integer(value: Option<&Value>) -> Option<i64> {
    match value? {
        Value::Number(number) => number.as_i64(),
        Value::String(text) => text.trim().parse().ok(),
        _ => None,
    }
}

/// The shikona alone, as the JSA's banzuke page shows it: the part before
/// an ideographic space when there are exactly two parts, otherwise the
/// part before an opening parenthesis.
fn banzuke_shikona(shikona: &str) -> &str {
    let parts: Vec<&str> = shikona.split('\u{3000}').collect();
    let shikona = if parts.len() == 2 {
        parts[0]
    } else {
        shikona.split('(').next().unwrap_or_default()
    };
    shikona.trim_matches(kotlin_space)
}

/// One division of the JSA's English banzuke from its JSON answer: the
/// basho id and each listed rikishi's id and romaji shikona, in the
/// answer's order. Empty slots are skipped. Nothing else is kept. `None`
/// when the answer is not a banzuke or lists no rikishi.
#[export]
pub fn jsa_banzuke_parse(body: String) -> Option<JsaBanzuke> {
    let value: Value = serde_json::from_str(&body).ok()?;
    let basho_id = integer(value.get("basho_id")).filter(|id| *id > 0)?;
    let rikishi: Vec<JsaBanzukeRikishi> = value
        .get("BanzukeTable")?
        .as_array()?
        .iter()
        .filter(|row| integer(row.get("banzuke_id")).is_some_and(|id| id != 0))
        .filter_map(|row| {
            let rikishi_id = integer(row.get("rikishi_id")).filter(|id| *id > 0)?;
            let shikona = banzuke_shikona(row.get("shikona")?.as_str()?);
            (!shikona.is_empty()).then(|| JsaBanzukeRikishi {
                rikishi_id,
                shikona: shikona.to_owned(),
            })
        })
        .collect();
    (!rikishi.is_empty()).then_some(JsaBanzuke { basho_id, rikishi })
}

/// A rikishi's kanji shikona and its kana reading, from the profile page.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsaProfileName {
    /// The shikona in kanji, without the given name.
    pub shikona: String,
    /// Its kana reading.
    pub reading: String,
}

/// `text` with the character references a name may contain decoded.
fn decoded(text: &str) -> String {
    let mut result = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('&') {
        result.push_str(&rest[..start]);
        rest = &rest[start..];
        let reference = rest
            .find(';')
            .filter(|end| *end <= 10)
            .map(|end| (&rest[1..end], end));
        let character = reference.and_then(|(name, _)| match name {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            "nbsp" | "ensp" | "emsp" | "thinsp" => Some(' '),
            _ => {
                let number = name.strip_prefix('#')?;
                let code = match number.strip_prefix(['x', 'X']) {
                    Some(hex) => u32::from_str_radix(hex, 16).ok()?,
                    None => number.parse().ok()?,
                };
                char::from_u32(code)
            }
        });
        match (character, reference) {
            (Some(character), Some((_, end))) => {
                result.push(character);
                rest = &rest[end + 1..];
            }
            _ => {
                result.push('&');
                rest = &rest[1..];
            }
        }
    }
    result.push_str(rest);
    result
}

/// The first word of `text`, split at white space.
fn first_word(text: &str) -> Option<&str> {
    text.split(kotlin_space).find(|word| !word.is_empty())
}

/// `text` without leading white space and line-break tags.
fn after_breaks(mut text: &str) -> &str {
    loop {
        let trimmed = text.trim_start_matches(kotlin_space);
        let Some(tag) = trimmed.strip_prefix("<br") else {
            return trimmed;
        };
        let Some(end) = tag.find('>') else {
            return trimmed;
        };
        if !tag[..end]
            .chars()
            .all(|character| character == '/' || kotlin_space(character))
        {
            return trimmed;
        }
        text = &tag[end + 1..];
    }
}

/// The kanji shikona and its kana reading from a rikishi's Japanese profile
/// page: the first word of the large name heading (the shikona before the
/// given name) and the first word of the parenthesized reading that follows
/// it. Nothing else on the page is read. `None` when the page has no such
/// heading or the reading is not kana.
#[export]
pub fn jsa_profile_name_parse(body: String) -> Option<JsaProfileName> {
    let heading = &body[body.find("class=\"fntXL\"")?..];
    let heading = &heading[heading.find('>')? + 1..];
    let end = heading.find("</span>")?;
    let name = decoded(&heading[..end]);
    let shikona = first_word(&name)?;
    if shikona.contains(['<', '>']) {
        return None;
    }
    let rest = after_breaks(&heading[end + "</span>".len()..]);
    let rest = rest.strip_prefix(['(', '（'])?;
    let close = rest.find([')', '）'])?;
    let reading = decoded(&rest[..close]);
    let reading = first_word(&reading)?;
    japanese_kana_only(reading.to_owned()).then(|| JsaProfileName {
        shikona: shikona.to_owned(),
        reading: reading.to_owned(),
    })
}

/// A rikishi's name read from the profile page.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsaProfile {
    pub rikishi_id: i64,
    pub name: JsaProfileName,
}

/// Each rikishi's known kanji and reading by id and official romaji, from
/// the shipped lists and `lists`, the first found winning.
fn known_names(lists: Vec<GlossaryList>) -> BTreeMap<(i64, String), GlossaryListEntry> {
    let mut known = BTreeMap::new();
    for entry in lists
        .into_iter()
        .chain(shipped_lists())
        .flat_map(|list| list.entries)
    {
        let Some(english) = entry.english.clone() else {
            continue;
        };
        known.entry((entry.id, english)).or_insert(entry);
    }
    known
}

/// The rikishi on `divisions` whose kanji and reading are not known: no
/// list, shipped or in `lists`, has them under the same id and romaji (a
/// new rikishi, or a changed shikona). Their profile pages are what remains
/// to read, in the banzuke's order, each id once.
#[export]
pub fn jsa_names_needed(lists: Vec<GlossaryList>, divisions: Vec<JsaBanzuke>) -> Vec<i64> {
    let known = known_names(lists);
    let mut needed = Vec::new();
    for rikishi in divisions.into_iter().flat_map(|division| division.rikishi) {
        if !known.contains_key(&(rikishi.rikishi_id, rikishi.shikona))
            && !needed.contains(&rikishi.rikishi_id)
        {
            needed.push(rikishi.rikishi_id);
        }
    }
    needed
}

/// The names-only list for a basho from its divisions: each rikishi's id,
/// its kanji and reading (known from the shipped lists or `lists` under the
/// same id and romaji, otherwise from `profiles`) and its official romaji,
/// ordered by id. A rikishi with neither is left out. `None` when there are
/// no divisions or they are from different basho (the banzuke changed
/// between requests).
#[export]
pub fn jsa_names_list(
    divisions: Vec<JsaBanzuke>,
    lists: Vec<GlossaryList>,
    profiles: Vec<JsaProfile>,
) -> Option<GlossaryList> {
    let edition = divisions.first()?.basho_id;
    if divisions
        .iter()
        .any(|division| division.basho_id != edition)
    {
        return None;
    }
    let known = known_names(lists);
    let mut read = BTreeMap::new();
    for profile in profiles {
        read.entry(profile.rikishi_id).or_insert(profile.name);
    }
    let mut entries: BTreeMap<i64, GlossaryListEntry> = BTreeMap::new();
    for rikishi in divisions.into_iter().flat_map(|division| division.rikishi) {
        if entries.contains_key(&rikishi.rikishi_id) {
            continue;
        }
        let (source, reading) = match known.get(&(rikishi.rikishi_id, rikishi.shikona.clone())) {
            Some(entry) => (entry.source.clone(), entry.reading.clone()),
            None => match read.get(&rikishi.rikishi_id) {
                Some(name) => (name.shikona.clone(), Some(name.reading.clone())),
                None => continue,
            },
        };
        entries.insert(
            rikishi.rikishi_id,
            GlossaryListEntry {
                id: rikishi.rikishi_id,
                source,
                reading,
                english: Some(rikishi.shikona),
            },
        );
    }
    Some(GlossaryList {
        edition,
        entries: entries.into_values().collect(),
    })
}

/// The lists to keep: the two most recent basho among `lists` and the
/// shipped lists, newest first. A basho in `lists` replaces the shipped copy
/// of the same basho.
#[export]
pub fn sumo_names_recent(lists: Vec<GlossaryList>) -> Vec<GlossaryList> {
    glossary_lists_recent(lists.into_iter().chain(shipped_lists()).collect())
}

/// The rikishi names of the two most recent basho among the shipped lists
/// and `lists`, as glossary entries, the newer basho winning for a kanji
/// both have. A one-kanji shikona is standalone: it matches only where it
/// stands alone, so 天 is not replaced inside 天皇賜杯 (user decision
/// 2026-12-16, "Only when standalone").
fn sumo_name_entries(lists: Vec<GlossaryList>) -> Vec<GlossaryEntry> {
    glossary_lists_entries(sumo_names_recent(lists))
        .into_iter()
        .map(|entry| GlossaryEntry {
            standalone: entry.source.trim_matches(kotlin_space).chars().count() == 1,
            ..entry
        })
        .collect()
}

/// The sumo glossary, in two batches from `providers/jsa/sumo-glossary.json`
/// with their title-match words and boundary terms: the fixed sumo terms,
/// which win over a name with the same source, then the rikishi names of
/// the two most recent basho among the shipped lists and `lists` (those a
/// platform stored after checking for a new list,
/// [`super::jsa_names_update`]), one-kanji names standalone.
#[export]
pub fn sumo_glossary(lists: Vec<GlossaryList>) -> Arc<Glossary> {
    let data = sumo_glossary_data();
    glossary_from_batches(vec![
        GlossaryBatch {
            words: data.terms.words,
            boundaries: data.terms.boundaries,
            entries: sumo_terms_glossary(),
        },
        GlossaryBatch {
            words: data.names.words,
            boundaries: data.names.boundaries,
            entries: sumo_name_entries(lists),
        },
    ])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::glossary_mismatches;

    #[test]
    fn the_shipped_lists_are_names_only_and_well_formed() {
        let lists = shipped_lists();
        assert!(lists.len() <= 2);
        assert_eq!(glossary_lists_recent(lists.clone()), lists);
        for list in &lists {
            let ids: Vec<i64> = list.entries.iter().map(|entry| entry.id).collect();
            let mut sorted = ids.clone();
            sorted.sort_unstable();
            sorted.dedup();
            assert_eq!(ids, sorted, "edition {} is ordered by id", list.edition);
            for entry in &list.entries {
                assert!(entry.id > 0);
                assert!(!entry.source.trim().is_empty(), "{}", entry.id);
                assert!(
                    entry
                        .reading
                        .as_ref()
                        .is_some_and(|reading| japanese_kana_only(reading.clone())),
                    "{}",
                    entry.id
                );
                assert!(
                    entry
                        .english
                        .as_ref()
                        .is_some_and(|english| !english.trim().is_empty()),
                    "{}",
                    entry.id
                );
            }
        }
        // Every name is used; the glossary is built without panicking.
        let glossary = sumo_glossary(Vec::new());
        let _ = glossary_mismatches(&glossary);
    }

    #[test]
    fn banzuke_shikona_as_the_jsa_page_shows_it() {
        assert_eq!(banzuke_shikona("Onosato"), "Onosato");
        assert_eq!(banzuke_shikona("Onosato\u{3000}Daiki"), "Onosato");
        assert_eq!(banzuke_shikona("Hakuho (Retired)"), "Hakuho");
    }

    #[test]
    fn references_are_decoded() {
        assert_eq!(
            decoded("a&emsp;b&nbsp;c&amp;d&#12354;&#x3042;"),
            "a b c&dああ"
        );
        assert_eq!(decoded("&unknown; & &;"), "&unknown; & &;");
    }
}
