//! Checking for a new JSA names list while the app runs (#1752).
//!
//! User decision 2026-12-16: the app checks the JSA's English banzuke about
//! once a day while it runs, directly over the device's normal network, and
//! reads profile pages only for new or renamed rikishi, one request at a
//! time. What it keeps is the names-only data already decided (rikishi id,
//! kanji, kana, official romaji, per basho) for the two most recent basho,
//! used together with the shipped copy.
//!
//! The rules are here: when a check is due, the requests' limits, order and
//! spacing, which profiles to read, what each answer means, the list built
//! from the answers, which lists to keep and how they are stored, and the
//! check's Debug log line. A platform only makes the requests, stores
//! the text and rebuilds its glossary with [`super::sumo_glossary`].

use std::collections::BTreeSet;

use serde_json::Value;

use crate::export;
use crate::provider::kotlin_space;
use crate::{
    DiagnosticField, DiagnosticKey, DiagnosticTag, DiagnosticValue, diagnostic_event_line,
};

use super::glossary::{GlossaryList, GlossaryListEntry, glossary_lists_recent};
use super::japanese_kana_only;
use super::sumo_names::{
    JsaBanzuke, JsaProfile, jsa_banzuke_parse, jsa_banzuke_requests, jsa_names_list,
    jsa_names_needed, jsa_profile_name_parse, jsa_profile_url, shipped_lists,
};

const HOUR_MS: i64 = 3_600_000;

/// When and how a platform checks for a new list.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsaNamesUpdateLimits {
    /// From one completed check to the next: about once a day.
    pub check_interval_ms: i64,
    /// After a check that did not complete; doubled after each further one.
    pub retry_first_ms: i64,
    /// The longest wait after checks that did not complete.
    pub retry_max_ms: i64,
    /// From the start of one request to the start of the next. Requests are
    /// made one at a time.
    pub request_interval_ms: i64,
    pub connect_timeout_ms: i32,
    pub read_timeout_ms: i32,
    /// The largest answer read for one banzuke division.
    pub banzuke_max_bytes: i32,
    /// The largest profile page read.
    pub profile_max_bytes: i32,
    /// The most profile pages read in one check; the rest wait for the next.
    pub profiles_per_check: i32,
    /// The largest stored text a platform reads; a longer one is not a
    /// store ([`jsa_names_store_decode`]).
    pub store_max_bytes: i32,
    /// The User-Agent sent: generic, with no app, device, account or
    /// personal details.
    pub user_agent: String,
}

/// The limits of a check for a new list.
#[export]
pub fn jsa_names_update_limits() -> JsaNamesUpdateLimits {
    JsaNamesUpdateLimits {
        check_interval_ms: 24 * HOUR_MS,
        retry_first_ms: HOUR_MS,
        retry_max_ms: 24 * HOUR_MS,
        request_interval_ms: 1500,
        connect_timeout_ms: 10_000,
        read_timeout_ms: 15_000,
        banzuke_max_bytes: 1 << 20,
        profile_max_bytes: 1 << 20,
        profiles_per_check: 120,
        store_max_bytes: STORE_MAX_BYTES as i32,
        user_agent:
            "rikishi-names-list/0.1 (names-only list; sequential requests at least 1 s apart)"
                .to_owned(),
    }
}

/// When the last check finished, and how it went.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsaNamesCheck {
    /// When the last check finished, completed or not; `None`: never.
    pub checked_at_epoch_ms: Option<i64>,
    /// Checks in a row that did not complete.
    pub failures: i32,
}

/// The milliseconds until the next check is due, 0 when it is due now: at
/// once if there was none, a day after a completed check, and after one
/// that did not complete 1 h, doubled for each further one up to a day.
/// A last check in the future (the clock moved back) makes one due now.
#[export]
pub fn jsa_names_check_delay_ms(check: JsaNamesCheck, now_epoch_ms: i64) -> i64 {
    let Some(checked_at) = check.checked_at_epoch_ms else {
        return 0;
    };
    if now_epoch_ms < checked_at {
        return 0;
    }
    let limits = jsa_names_update_limits();
    let wait = if check.failures <= 0 {
        limits.check_interval_ms
    } else {
        let doublings = (check.failures - 1).min(30) as u32;
        limits
            .retry_first_ms
            .saturating_mul(1 << doublings)
            .min(limits.retry_max_ms)
    };
    checked_at
        .saturating_add(wait)
        .saturating_sub(now_epoch_ms)
        .max(0)
}

/// The check after one finishes at `now_epoch_ms`, completed (every rikishi
/// on the banzuke has a name) or not (a request failed, the app stopped it,
/// or names are still missing).
#[export]
pub fn jsa_names_check_record(
    check: JsaNamesCheck,
    now_epoch_ms: i64,
    completed: bool,
) -> JsaNamesCheck {
    JsaNamesCheck {
        checked_at_epoch_ms: Some(now_epoch_ms),
        failures: if completed {
            0
        } else {
            check.failures.max(0).saturating_add(1)
        },
    }
}

/// The profile pages to read in this check, in order: the rikishi whose
/// kanji and reading are not known from the shipped or stored lists
/// ([`jsa_names_needed`]: new rikishi and changed names), at most
/// `profiles_per_check` of them.
#[export]
pub fn jsa_names_profiles_wanted(lists: Vec<GlossaryList>, divisions: Vec<JsaBanzuke>) -> Vec<i64> {
    let mut wanted = jsa_names_needed(lists, divisions);
    wanted.truncate(jsa_names_update_limits().profiles_per_check.max(0) as usize);
    wanted
}

/// The result of a check: the lists to store and whether it completed.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsaNamesUpdate {
    /// The lists to store, kept as [`jsa_names_store_encode`] keeps them.
    pub lists: Vec<GlossaryList>,
    /// Whether every rikishi on the banzuke has a name.
    pub complete: bool,
}

/// The stored lists after a check that read all six `divisions` of the
/// banzuke and the `profiles` it could: the basho's names-only list
/// ([`jsa_names_list`]) beside the stored `lists`. A list for a basho that
/// is already stored replaces it. With divisions missing or from different
/// basho, the stored lists stay as they are and the check is not complete.
#[export]
pub fn jsa_names_update(
    lists: Vec<GlossaryList>,
    divisions: Vec<JsaBanzuke>,
    profiles: Vec<JsaProfile>,
) -> JsaNamesUpdate {
    let unchanged = |lists| JsaNamesUpdate {
        lists: kept(lists),
        complete: false,
    };
    if divisions.len() != jsa_banzuke_requests().len() {
        return unchanged(lists);
    }
    let ids: BTreeSet<i64> = divisions
        .iter()
        .flat_map(|division| division.rikishi.iter().map(|rikishi| rikishi.rikishi_id))
        .collect();
    let Some(mut list) = jsa_names_list(divisions, lists.clone(), profiles) else {
        return unchanged(lists);
    };
    list.entries.retain(valid_entry);
    let complete = list.entries.len() == ids.len();
    let mut all = lists;
    all.insert(0, list);
    JsaNamesUpdate {
        lists: kept(all),
        complete,
    }
}

/// How a check ended. Only this name and counts are logged.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum JsaNamesCheckResult {
    /// Every rikishi on the banzuke has a name.
    Complete,
    /// The banzuke was read, but names are still missing.
    Incomplete,
    /// A division could not be read, or the network failed.
    Failed,
    /// The app stopped it, for example when it left the foreground.
    Stopped,
}

/// What a platform got for one of a check's requests.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JsaNamesAnswer {
    /// The answer's text: status 200 and within the request's size.
    Text { text: String },
    /// The server refused it: another status, a redirect or too large.
    Refused,
    /// The network failed.
    Unreached,
    /// The app stopped the check instead of making the request.
    Stopped,
}

/// One check in progress: what it has read.
/// Start it with [`jsa_names_check_start`], then make each request
/// [`jsa_names_check_next`] gives and pass its answer to
/// [`jsa_names_check_answer`] until it gives the outcome.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsaNamesCheckState {
    /// The stored lists the check started from.
    pub lists: Vec<GlossaryList>,
    /// The banzuke's divisions read so far, in request order.
    pub divisions: Vec<JsaBanzuke>,
    /// The profiles still to read, once every division is read.
    pub wanted: Vec<i64>,
    /// The profiles read.
    pub profiles: Vec<JsaProfile>,
    /// The requests made.
    pub requests: i32,
    /// How it ended early: a failure or a stop.
    pub ended: Option<JsaNamesCheckResult>,
}

/// What a platform does next in a check.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JsaNamesCheckStep {
    /// Make this request, at least [`jsa_names_request_wait_ms`] after the
    /// last one began: a form POST when `form` is given, otherwise a GET.
    /// An answer over `max_bytes` is refused.
    Request {
        url: String,
        form: Option<String>,
        max_bytes: i32,
    },
    /// The check is over.
    Done { outcome: JsaNamesCheckOutcome },
}

/// How a check ended, with the lists it built.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsaNamesCheckOutcome {
    pub result: JsaNamesCheckResult,
    /// The lists to store, once every division of the banzuke was read.
    pub update: Option<JsaNamesUpdate>,
    /// The requests made.
    pub requests: i32,
}

/// A check that has read nothing yet, from the stored `lists`.
#[export]
pub fn jsa_names_check_start(lists: Vec<GlossaryList>) -> JsaNamesCheckState {
    JsaNamesCheckState {
        lists,
        divisions: Vec::new(),
        wanted: Vec::new(),
        profiles: Vec::new(),
        requests: 0,
        ended: None,
    }
}

/// The next request of a check, or its outcome: the six divisions of the
/// English banzuke in order, then the profile pages
/// [`jsa_names_profiles_wanted`] gives, one at a time.
#[export]
pub fn jsa_names_check_next(run: JsaNamesCheckState) -> JsaNamesCheckStep {
    let limits = jsa_names_update_limits();
    let requests = jsa_banzuke_requests();
    let read_all = run.divisions.len() == requests.len();
    if run.ended.is_none() {
        if let Some(division) = requests.into_iter().nth(run.divisions.len()) {
            return JsaNamesCheckStep::Request {
                url: division.url,
                form: Some(division.form),
                max_bytes: limits.banzuke_max_bytes,
            };
        }
        if let Some(rikishi_id) = run.wanted.first() {
            return JsaNamesCheckStep::Request {
                url: jsa_profile_url(*rikishi_id),
                form: None,
                max_bytes: limits.profile_max_bytes,
            };
        }
    }
    let update = read_all.then(|| jsa_names_update(run.lists, run.divisions, run.profiles));
    let result = run.ended.unwrap_or(match &update {
        Some(update) if update.complete => JsaNamesCheckResult::Complete,
        _ => JsaNamesCheckResult::Incomplete,
    });
    JsaNamesCheckStep::Done {
        outcome: JsaNamesCheckOutcome {
            result,
            update,
            requests: run.requests,
        },
    }
}

/// The check after the answer to its next request. A division that is
/// refused or not a banzuke, or a network failure, ends it as failed; a
/// refused or unreadable profile is skipped. A stop ends it before the
/// request; the profiles read so far are still kept.
#[export]
pub fn jsa_names_check_answer(
    mut run: JsaNamesCheckState,
    answer: JsaNamesAnswer,
) -> JsaNamesCheckState {
    if run.ended.is_some() {
        return run;
    }
    let divisions = jsa_banzuke_requests().len();
    let on_banzuke = run.divisions.len() < divisions;
    if !on_banzuke && run.wanted.is_empty() {
        return run;
    }
    if answer != JsaNamesAnswer::Stopped {
        run.requests = run.requests.saturating_add(1);
    }
    let text = match answer {
        JsaNamesAnswer::Stopped => {
            run.ended = Some(JsaNamesCheckResult::Stopped);
            return run;
        }
        JsaNamesAnswer::Unreached => {
            run.ended = Some(JsaNamesCheckResult::Failed);
            return run;
        }
        JsaNamesAnswer::Refused => None,
        JsaNamesAnswer::Text { text } => Some(text),
    };
    if on_banzuke {
        match text.and_then(jsa_banzuke_parse) {
            Some(division) => run.divisions.push(division),
            None => run.ended = Some(JsaNamesCheckResult::Failed),
        }
        if run.divisions.len() == divisions {
            run.wanted = jsa_names_profiles_wanted(run.lists.clone(), run.divisions.clone());
        }
    } else {
        let rikishi_id = run.wanted.remove(0);
        if let Some(name) = text.and_then(jsa_profile_name_parse) {
            run.profiles.push(JsaProfile { rikishi_id, name });
        }
    }
    run
}

/// The milliseconds to wait before a check's next request, whose last one
/// began at `last_start_ms` (`None`: there was none), on a clock that does
/// not jump: requests begin at least `request_interval_ms` apart.
#[export]
pub fn jsa_names_request_wait_ms(last_start_ms: Option<i64>, now_ms: i64) -> i64 {
    last_start_ms.map_or(0, |last| {
        last.saturating_add(jsa_names_update_limits().request_interval_ms)
            .saturating_sub(now_ms)
            .max(0)
    })
}

/// What to store after a check that ended at `now_epoch_ms`: its record,
/// counted as completed only when every name was read, and the lists it
/// built, or the stored ones when it built none.
#[export]
pub fn jsa_names_checked(
    store: JsaNamesStore,
    outcome: JsaNamesCheckOutcome,
    now_epoch_ms: i64,
) -> JsaNamesStore {
    JsaNamesStore {
        check: jsa_names_check_record(
            store.check,
            now_epoch_ms,
            outcome.result == JsaNamesCheckResult::Complete,
        ),
        lists: outcome.update.map_or(store.lists, |update| update.lists),
    }
}

/// The Debug log's line for a check: `TachiaiFrameText NAMES_UPDATE
/// result=COMPLETE count=7 elapsedMs=12034`, the result's name, the number
/// of requests and the time taken; never a URL, a name or an answer.
#[export]
pub fn jsa_names_check_line(result: JsaNamesCheckResult, requests: i32, elapsed_ms: i64) -> String {
    let name = match result {
        JsaNamesCheckResult::Complete => "COMPLETE",
        JsaNamesCheckResult::Incomplete => "INCOMPLETE",
        JsaNamesCheckResult::Failed => "FAILED",
        JsaNamesCheckResult::Stopped => "STOPPED",
    };
    names_update_line(vec![
        DiagnosticField {
            key: DiagnosticKey::Result,
            value: DiagnosticValue::Name {
                value: name.to_owned(),
            },
        },
        DiagnosticField {
            key: DiagnosticKey::Count,
            value: DiagnosticValue::Number {
                value: i64::from(requests),
            },
        },
        DiagnosticField {
            key: DiagnosticKey::ElapsedMs,
            value: DiagnosticValue::Number { value: elapsed_ms },
        },
    ])
}

/// The Debug log's line when the stored lists could not be read or written:
/// `TachiaiFrameText NAMES_UPDATE result=ERROR`.
#[export]
pub fn jsa_names_error_line() -> String {
    names_update_line(vec![DiagnosticField {
        key: DiagnosticKey::Result,
        value: DiagnosticValue::Name {
            value: "ERROR".to_owned(),
        },
    }])
}

fn names_update_line(fields: Vec<DiagnosticField>) -> String {
    diagnostic_event_line(DiagnosticTag::FrameText, "NAMES_UPDATE".to_owned(), fields)
}

/// What a platform stores: the last check and the fetched lists.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsaNamesStore {
    pub check: JsaNamesCheck,
    pub lists: Vec<GlossaryList>,
}

/// The largest stored text read.
const STORE_MAX_BYTES: usize = 1 << 20;
/// The most entries in one stored list (the banzuke has about 600).
const LIST_MAX_ENTRIES: usize = 2000;

/// The stored text: the canonical JSON of `store`, after keeping only valid
/// entries and the lists worth storing: the two most recent basho among the
/// shipped and given lists with entries, without those the shipped copy has.
#[export]
pub fn jsa_names_store_encode(store: JsaNamesStore) -> String {
    let store = JsaNamesStore {
        check: store.check,
        lists: kept(
            store
                .lists
                .into_iter()
                .map(|mut list| {
                    list.entries.retain(valid_entry);
                    list
                })
                .collect(),
        ),
    };
    serde_json::to_string(&store).expect("the store serializes")
}

/// The store from its text, or `None` when the text is not one: over
/// 1 MiB, not canonical JSON of a store (unknown or missing fields), or a
/// list with an invalid entry, entries not ordered by id or too many of
/// them. Lists no longer worth storing (an app update ships their basho, or
/// two newer ones) are left out.
#[export]
pub fn jsa_names_store_decode(text: String) -> Option<JsaNamesStore> {
    if text.len() > STORE_MAX_BYTES {
        return None;
    }
    let value: Value = serde_json::from_str(&text).ok()?;
    let store: JsaNamesStore = serde_json::from_value(value.clone()).ok()?;
    if serde_json::to_value(&store).ok()? != value {
        return None;
    }
    let valid = store.lists.iter().all(|list| {
        list.edition > 0
            && list.entries.len() <= LIST_MAX_ENTRIES
            && list.entries.iter().all(valid_entry)
            && list.entries.windows(2).all(|pair| pair[0].id < pair[1].id)
    });
    valid.then(|| JsaNamesStore {
        check: store.check,
        lists: kept(store.lists),
    })
}

/// The lists worth storing: of the two most recent basho among the shipped
/// lists and `lists` with entries, those the shipped copy does not have. The
/// shipped copy wins for a basho it has, so a basho is never stored twice.
fn kept(lists: Vec<GlossaryList>) -> Vec<GlossaryList> {
    let shipped = shipped_lists();
    let shipped_editions: BTreeSet<i64> = shipped.iter().map(|list| list.edition).collect();
    let lists = lists.into_iter().filter(|list| !list.entries.is_empty());
    glossary_lists_recent(shipped.into_iter().chain(lists).collect())
        .into_iter()
        .filter(|list| !shipped_editions.contains(&list.edition))
        .collect()
}

/// Text of at most `maximum` characters, not blank, without control
/// characters.
fn valid_text(text: &str, maximum: usize) -> bool {
    !text.trim_matches(kotlin_space).is_empty()
        && text.chars().count() <= maximum
        && !text.chars().any(char::is_control)
}

/// A names-only entry: a positive id, a kanji shikona, its kana reading and
/// the official romaji, each of a name's length.
fn valid_entry(entry: &GlossaryListEntry) -> bool {
    entry.id > 0
        && valid_text(&entry.source, 16)
        && entry
            .reading
            .as_ref()
            .is_some_and(|reading| valid_text(reading, 32) && japanese_kana_only(reading.clone()))
        && entry
            .english
            .as_ref()
            .is_some_and(|english| valid_text(english, 48))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{JsaBanzukeRikishi, JsaProfileName};

    fn entry(id: i64, source: &str, reading: &str, english: &str) -> GlossaryListEntry {
        GlossaryListEntry {
            id,
            source: source.to_owned(),
            reading: Some(reading.to_owned()),
            english: Some(english.to_owned()),
        }
    }

    #[test]
    fn a_basho_the_shipped_copy_has_is_not_stored() {
        let shipped = shipped_lists();
        let newest = shipped.first().expect("a shipped list").clone();
        // A fetched copy of a shipped basho is dropped; a newer one is kept.
        let newer = GlossaryList {
            edition: newest.edition + 1,
            entries: vec![entry(900_001, "甲山", "こうやま", "Koyama")],
        };
        let store = JsaNamesStore {
            check: JsaNamesCheck {
                checked_at_epoch_ms: Some(1),
                failures: 0,
            },
            lists: vec![newest.clone(), newer.clone()],
        };
        let text = jsa_names_store_encode(store);
        let decoded = jsa_names_store_decode(text).expect("decodes");
        assert_eq!(decoded.lists, vec![newer]);
    }

    #[test]
    fn a_stored_basho_is_dropped_once_the_app_ships_it() {
        let newest = shipped_lists().first().expect("a shipped list").clone();
        let text = format!(
            r#"{{"check":{{"checkedAtEpochMs":null,"failures":0}},"lists":[{{"edition":{},"entries":[{{"id":900001,"source":"甲山","reading":"こうやま","english":"Koyama"}}]}}]}}"#,
            newest.edition
        );
        let decoded = jsa_names_store_decode(text).expect("decodes");
        assert!(decoded.lists.is_empty());
    }

    #[test]
    fn an_update_of_the_shipped_basho_stores_nothing_and_completes() {
        let newest = shipped_lists().first().expect("a shipped list").clone();
        // The shipped basho's banzuke, split over six divisions as the JSA
        // answers: every name is known, so nothing is read or stored.
        let rikishi: Vec<JsaBanzukeRikishi> = newest
            .entries
            .iter()
            .map(|entry| JsaBanzukeRikishi {
                rikishi_id: entry.id,
                shikona: entry.english.clone().expect("romaji"),
            })
            .collect();
        let size = rikishi.len().div_ceil(6);
        let divisions: Vec<JsaBanzuke> = rikishi
            .chunks(size)
            .map(|chunk| JsaBanzuke {
                basho_id: newest.edition,
                rikishi: chunk.to_vec(),
            })
            .collect();
        assert_eq!(divisions.len(), 6);
        assert!(jsa_names_profiles_wanted(Vec::new(), divisions.clone()).is_empty());
        let update = jsa_names_update(Vec::new(), divisions, Vec::new());
        assert!(update.complete);
        assert!(update.lists.is_empty());
    }

    #[test]
    fn an_invalid_name_is_not_stored() {
        let division = |id: i64, shikona: &str| JsaBanzuke {
            basho_id: 100_001,
            rikishi: vec![JsaBanzukeRikishi {
                rikishi_id: id,
                shikona: shikona.to_owned(),
            }],
        };
        let divisions = (0..6)
            .map(|index| division(900_001 + index, &format!("Name{index}")))
            .collect();
        let profiles = (0..6)
            .map(|index| JsaProfile {
                rikishi_id: 900_001 + index,
                name: JsaProfileName {
                    shikona: if index == 0 {
                        "甲".repeat(17)
                    } else {
                        "甲山".to_owned()
                    },
                    reading: "こうやま".to_owned(),
                },
            })
            .collect();
        let update = jsa_names_update(Vec::new(), divisions, profiles);
        assert!(!update.complete);
        assert_eq!(update.lists.len(), 1);
        assert_eq!(update.lists[0].entries.len(), 5);
    }

    /// A whole check against made-up answers by URL, as a platform runs it:
    /// the URLs asked, in order, and the outcome. A URL without an answer is
    /// refused; `stop_after` stops the check after that many requests.
    fn checked(
        answers: &[(String, JsaNamesAnswer)],
        stop_after: Option<usize>,
    ) -> (Vec<String>, JsaNamesCheckOutcome) {
        let stored = vec![GlossaryList {
            edition: 100_000,
            entries: vec![entry(900_001, "甲山", "こうやま", "Koyama")],
        }];
        let mut run = jsa_names_check_start(stored);
        let mut asked = Vec::new();
        loop {
            match jsa_names_check_next(run.clone()) {
                JsaNamesCheckStep::Done { outcome } => return (asked, outcome),
                JsaNamesCheckStep::Request { url, .. } => {
                    let answer = if stop_after.is_some_and(|stop| asked.len() >= stop) {
                        JsaNamesAnswer::Stopped
                    } else {
                        asked.push(url.clone());
                        answers
                            .iter()
                            .find(|(known, _)| *known == url)
                            .map_or(JsaNamesAnswer::Refused, |(_, answer)| answer.clone())
                    };
                    run = jsa_names_check_answer(run, answer);
                }
            }
        }
    }

    fn banzuke(rikishi: &[(i64, &str)]) -> JsaNamesAnswer {
        let table: Vec<String> = rikishi
            .iter()
            .map(|(id, shikona)| {
                format!(r#"{{"banzuke_id":1,"rikishi_id":{id},"shikona":"{shikona}"}}"#)
            })
            .collect();
        JsaNamesAnswer::Text {
            text: format!(
                r#"{{"basho_id":100001,"BanzukeTable":[{}]}}"#,
                table.join(",")
            ),
        }
    }

    fn profile(shikona: &str, reading: &str) -> JsaNamesAnswer {
        JsaNamesAnswer::Text {
            text: format!(
                r#"<html><body><span class="fntXL">{shikona} 太郎</span><br>({reading} たろう)</body></html>"#
            ),
        }
    }

    /// The banzuke: `first` as the first division, and every other one
    /// listing a rikishi the stored list knows.
    fn divisions(first: &[(i64, &str)]) -> Vec<(String, JsaNamesAnswer)> {
        jsa_banzuke_requests()
            .into_iter()
            .enumerate()
            .map(|(index, request)| {
                let answer = if index == 0 {
                    banzuke(first)
                } else {
                    banzuke(&[(900_001, "Koyama")])
                };
                (request.url, answer)
            })
            .collect()
    }

    fn banzuke_urls() -> Vec<String> {
        jsa_banzuke_requests()
            .into_iter()
            .map(|request| request.url)
            .collect()
    }

    #[test]
    fn a_new_rikishi_is_read_from_its_profile() {
        let mut answers = divisions(&[(900_001, "Koyama"), (900_002, "Otsuyama")]);
        answers.push((jsa_profile_url(900_002), profile("乙山", "おつやま")));
        let (asked, outcome) = checked(&answers, None);
        let mut expected = banzuke_urls();
        expected.push(jsa_profile_url(900_002));
        assert_eq!(asked, expected);
        assert_eq!(outcome.result, JsaNamesCheckResult::Complete);
        assert_eq!(outcome.requests, 7);
        let lists = outcome.update.expect("an update").lists;
        assert_eq!(
            lists.iter().map(|list| list.edition).collect::<Vec<_>>(),
            [100_001, 100_000]
        );
        assert_eq!(
            lists[0].entries,
            [
                entry(900_001, "甲山", "こうやま", "Koyama"),
                entry(900_002, "乙山", "おつやま", "Otsuyama")
            ]
        );
    }

    #[test]
    fn a_refused_division_ends_the_check_without_a_list() {
        let mut answers = divisions(&[(900_001, "Koyama")]);
        answers.remove(2);
        let (asked, outcome) = checked(&answers, None);
        assert_eq!(asked.len(), 3);
        assert_eq!(outcome.result, JsaNamesCheckResult::Failed);
        assert_eq!(outcome.update, None);
    }

    #[test]
    fn a_network_failure_stops_reading_profiles_and_keeps_what_was_read() {
        let mut answers = divisions(&[
            (900_002, "Otsuyama"),
            (900_003, "Heiyama"),
            (900_004, "Teiyama"),
        ]);
        answers.push((jsa_profile_url(900_002), profile("乙山", "おつやま")));
        answers.push((jsa_profile_url(900_003), JsaNamesAnswer::Unreached));
        let (asked, outcome) = checked(&answers, None);
        assert_eq!(asked.len(), 8);
        assert_eq!(outcome.result, JsaNamesCheckResult::Failed);
        let lists = outcome.update.expect("an update").lists;
        assert_eq!(
            lists[0]
                .entries
                .iter()
                .map(|entry| entry.id)
                .collect::<Vec<_>>(),
            [900_001, 900_002]
        );
    }

    #[test]
    fn a_refused_profile_is_skipped() {
        let mut answers = divisions(&[(900_002, "Otsuyama"), (900_003, "Heiyama")]);
        answers.push((jsa_profile_url(900_003), profile("丙山", "へいやま")));
        let (asked, outcome) = checked(&answers, None);
        assert_eq!(asked.len(), 8);
        assert_eq!(outcome.result, JsaNamesCheckResult::Incomplete);
        let lists = outcome.update.expect("an update").lists;
        assert_eq!(
            lists[0]
                .entries
                .iter()
                .map(|entry| entry.id)
                .collect::<Vec<_>>(),
            [900_001, 900_003]
        );
    }

    #[test]
    fn a_stopped_check_makes_no_further_request() {
        let answers = divisions(&[(900_002, "Otsuyama")]);
        let (asked, outcome) = checked(&answers, Some(2));
        assert_eq!(asked.len(), 2);
        assert_eq!(outcome.result, JsaNamesCheckResult::Stopped);
        assert_eq!(outcome.requests, 2);
        assert_eq!(outcome.update, None);
    }
}
