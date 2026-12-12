//! The review of an ABEMA playback CDN origin and its journal (#1553),
//! ported from Android's `AbemaCdnReview.kt`. The review is a user-approved
//! debug-prototype boundary, not a claim of CDN ownership or provider
//! permission: an origin outside the approved family is pending until an
//! exact approval is recorded in `docs/src/project/media-origin-approvals.md`
//! and compiled in here. The journal is bounded evidence of what was seen;
//! it never grants access.
//!
//! Only the origin is kept: the path, query, fragment and user info never
//! leave the review.

use crate::export;
use crate::provider::url::dns_label;

use super::abema_cdn_host;

/// Exact origins approved besides the family. Add one only after recording
/// the user's decision in `docs/src/project/media-origin-approvals.md`.
const APPROVED_EXACT: [&str; 0] = [];
/// Exact origins refused even within the family.
const REJECTED_EXACT: [&str; 0] = [];
/// The journal's first line.
const HEADER: &str = "tachiai-abema-cdn-review-v1";
/// The longest journal, in bytes.
const MAX_BYTES: i32 = 64 * 1024;
/// Records in one journal.
const MAX_RECORDS: i32 = 128;
/// A first-seen time is at most 13 digits.
const MAX_FIRST_SEEN_MS: i64 = 9_999_999_999_999;
/// What replaces an origin's path in a record.
const REDACTED_PATH: &str = "/<redacted-path>";

/// Whether an origin may serve playback.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaCdnDecision {
    Approved,
    Pending,
    Rejected,
}

/// The rule that decided an origin.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaCdnRule {
    /// The approved family ([`crate::abema_cdn_host`]).
    AbematvAkamaiFamily,
    ApprovedExact,
    RejectedExact,
    UnknownOrigin,
}

/// Where playback met the origin.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaCdnStage {
    /// The source the provider runtime selected.
    SelectedManifest,
    /// A file that source's manifest declares.
    DeclaredMedia,
}

/// One reviewed origin.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaCdnReviewRecord {
    /// When the origin was first seen, in epoch milliseconds.
    pub first_seen_ms: i64,
    pub decision: AbemaCdnDecision,
    pub stage: AbemaCdnStage,
    pub rule: AbemaCdnRule,
    /// `https://` and the lowercase host, then `/<redacted-path>`.
    pub pattern: String,
}

/// The journal's bounds.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaCdnReviewLimits {
    /// The longest journal, in bytes.
    pub max_bytes: i32,
    /// Records in one journal.
    pub max_records: i32,
}

/// The journal's bounds: 64 KiB and 128 records.
#[export]
pub fn abema_cdn_review_limits() -> AbemaCdnReviewLimits {
    AbemaCdnReviewLimits {
        max_bytes: MAX_BYTES,
        max_records: MAX_RECORDS,
    }
}

/// A reviewable host: 1 to 253 characters of at least two DNS labels.
fn reviewable_host(host: &str) -> bool {
    (1..=253).contains(&host.len())
        && host.split('.').count() >= 2
        && host.split('.').all(dns_label)
}

/// The origin's host, lowercased, as Java's `URI` reads it: an `https` URL
/// with a server authority, no user info, and no port but 443.
fn origin_host(url: &str) -> Option<String> {
    let rest = url.strip_prefix("https://")?;
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..end];
    if !authority.is_ascii() || authority.contains('@') {
        return None;
    }
    let host = match authority.rsplit_once(':') {
        Some((host, "")) => host,
        Some((host, port))
            if port.bytes().all(|byte| byte.is_ascii_digit())
                && port.parse::<u32>().is_ok_and(|port| port == 443) =>
        {
            host
        }
        Some(_) => return None,
        None => authority,
    };
    let host = host.to_ascii_lowercase();
    reviewable_host(&host).then_some(host)
}

/// The review of a playback URL's origin at `stage`, first seen at
/// `now_ms`: an exactly refused origin is rejected, the approved family and
/// exactly approved origins are approved, and anything else is pending.
/// `None` for a URL whose origin cannot be reviewed (not `https`, user info,
/// a port other than 443, or a host that is not at least two DNS labels).
#[export]
pub fn abema_cdn_review(
    url: String,
    stage: AbemaCdnStage,
    now_ms: i64,
) -> Option<AbemaCdnReviewRecord> {
    let host = origin_host(&url)?;
    let origin = format!("https://{host}");
    let (decision, rule) = if REJECTED_EXACT.contains(&origin.as_str()) {
        (AbemaCdnDecision::Rejected, AbemaCdnRule::RejectedExact)
    } else if abema_cdn_host(host) {
        (
            AbemaCdnDecision::Approved,
            AbemaCdnRule::AbematvAkamaiFamily,
        )
    } else if APPROVED_EXACT.contains(&origin.as_str()) {
        (AbemaCdnDecision::Approved, AbemaCdnRule::ApprovedExact)
    } else {
        (AbemaCdnDecision::Pending, AbemaCdnRule::UnknownOrigin)
    };
    Some(AbemaCdnReviewRecord {
        first_seen_ms: now_ms,
        decision,
        stage,
        rule,
        pattern: format!("{origin}{REDACTED_PATH}"),
    })
}

fn decision_name(value: AbemaCdnDecision) -> &'static str {
    match value {
        AbemaCdnDecision::Approved => "APPROVED",
        AbemaCdnDecision::Pending => "PENDING",
        AbemaCdnDecision::Rejected => "REJECTED",
    }
}

fn stage_name(value: AbemaCdnStage) -> &'static str {
    match value {
        AbemaCdnStage::SelectedManifest => "SELECTED_MANIFEST",
        AbemaCdnStage::DeclaredMedia => "DECLARED_MEDIA",
    }
}

fn rule_name(value: AbemaCdnRule) -> &'static str {
    match value {
        AbemaCdnRule::AbematvAkamaiFamily => "ABEMATV_AKAMAI_FAMILY",
        AbemaCdnRule::ApprovedExact => "APPROVED_EXACT",
        AbemaCdnRule::RejectedExact => "REJECTED_EXACT",
        AbemaCdnRule::UnknownOrigin => "UNKNOWN_ORIGIN",
    }
}

fn decision_of(name: &str) -> Option<AbemaCdnDecision> {
    [
        AbemaCdnDecision::Approved,
        AbemaCdnDecision::Pending,
        AbemaCdnDecision::Rejected,
    ]
    .into_iter()
    .find(|value| decision_name(*value) == name)
}

fn stage_of(name: &str) -> Option<AbemaCdnStage> {
    [
        AbemaCdnStage::SelectedManifest,
        AbemaCdnStage::DeclaredMedia,
    ]
    .into_iter()
    .find(|value| stage_name(*value) == name)
}

fn rule_of(name: &str) -> Option<AbemaCdnRule> {
    [
        AbemaCdnRule::AbematvAkamaiFamily,
        AbemaCdnRule::ApprovedExact,
        AbemaCdnRule::RejectedExact,
        AbemaCdnRule::UnknownOrigin,
    ]
    .into_iter()
    .find(|value| rule_name(*value) == name)
}

/// A record's fields but its time, which make it the same observation.
fn identity(
    record: &AbemaCdnReviewRecord,
) -> (AbemaCdnDecision, AbemaCdnStage, AbemaCdnRule, &str) {
    (record.decision, record.stage, record.rule, &record.pattern)
}

fn pattern_valid(pattern: &str) -> bool {
    pattern
        .strip_prefix("https://")
        .and_then(|rest| rest.strip_suffix(REDACTED_PATH))
        .is_some_and(reviewable_host)
}

fn unique(records: &[AbemaCdnReviewRecord]) -> bool {
    records.iter().enumerate().all(|(index, record)| {
        !records[..index]
            .iter()
            .any(|earlier| identity(earlier) == identity(record))
    })
}

/// The journal (`tachiai-abema-cdn-review-v1`): its header line, then one
/// line per record, the first-seen time and the decision, stage, rule and
/// pattern by name, separated by tabs. `None` when the records cannot be
/// kept: more than 128, a repeated observation, a time outside 0 to 13
/// digits, an invalid pattern, or over 64 KiB in all.
#[export]
pub fn abema_cdn_review_journal_encode(records: Vec<AbemaCdnReviewRecord>) -> Option<String> {
    if records.len() > MAX_RECORDS as usize || !unique(&records) {
        return None;
    }
    let mut text = format!("{HEADER}\n");
    for record in &records {
        if !(0..=MAX_FIRST_SEEN_MS).contains(&record.first_seen_ms)
            || !pattern_valid(&record.pattern)
        {
            return None;
        }
        text.push_str(&format!(
            "{}\t{}\t{}\t{}\t{}\n",
            record.first_seen_ms,
            decision_name(record.decision),
            stage_name(record.stage),
            rule_name(record.rule),
            record.pattern
        ));
    }
    (text.len() <= MAX_BYTES as usize).then_some(text)
}

/// A journal's records, or `None` when it is not exactly a journal this
/// encoding writes: over 64 KiB, a character outside tab to `~`, the wrong
/// header, a missing final newline, more than 128 records, a malformed
/// record or a repeated observation.
#[export]
pub fn abema_cdn_review_journal_decode(text: String) -> Option<Vec<AbemaCdnReviewRecord>> {
    if text.len() > MAX_BYTES as usize || !text.bytes().all(|byte| (9..=126).contains(&byte)) {
        return None;
    }
    let lines: Vec<&str> = text.split('\n').collect();
    if lines.first() != Some(&HEADER)
        || lines.last() != Some(&"")
        || lines.len() > MAX_RECORDS as usize + 2
    {
        return None;
    }
    let records = lines[1..lines.len() - 1]
        .iter()
        .map(|row| {
            let fields: Vec<&str> = row.split('\t').collect();
            let [time, decision, stage, rule, pattern] = fields[..] else {
                return None;
            };
            if !(1..=13).contains(&time.len()) || !time.bytes().all(|byte| byte.is_ascii_digit()) {
                return None;
            }
            pattern_valid(pattern).then_some(())?;
            Some(AbemaCdnReviewRecord {
                first_seen_ms: time.parse().ok()?,
                decision: decision_of(decision)?,
                stage: stage_of(stage)?,
                rule: rule_of(rule)?,
                pattern: pattern.to_owned(),
            })
        })
        .collect::<Option<Vec<_>>>()?;
    unique(&records).then_some(records)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_journal_round_trips() {
        let records: Vec<_> = (0..MAX_RECORDS)
            .map(|index| {
                abema_cdn_review(
                    format!("https://fixture-{index}.example/path"),
                    AbemaCdnStage::DeclaredMedia,
                    index.into(),
                )
                .unwrap()
            })
            .collect();
        let text = abema_cdn_review_journal_encode(records.clone()).unwrap();
        assert_eq!(abema_cdn_review_journal_decode(text), Some(records));
    }

    #[test]
    fn a_port_is_read_as_a_number() {
        let review = |url: &str| abema_cdn_review(url.to_owned(), AbemaCdnStage::DeclaredMedia, 1);
        assert!(review("https://fixture.example:0443/x").is_some());
        assert!(review("https://fixture.example:/x").is_some());
        assert!(review("https://fixture.example:444/x").is_none());
        assert!(review("https://fixture.example:44x/x").is_none());
    }
}
