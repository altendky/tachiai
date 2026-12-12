//! The timing failure journal (#1380, Android's `TimingFailureJournal.kt`):
//! the newest few timing operations the viewer could not confirm, as closed
//! names and scalar numbers relative to their own windows. No absolute
//! source clock, provider identity, URL, account, exception text or free
//! text exists in it. Version 1 text, unchanged byte for byte.

use crate::export;

const HEADER: &str = "tachiai-timing-failures-v1";
const MAX_RECORDS: usize = 8;
const MAX_BYTES: usize = 16 * 1024;
const MAX_ELAPSED_MS: i64 = 60_000;
const TARGET_FIELDS: usize = 10;

/// The timing operation that went unconfirmed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TimingFailureKind {
    MarkAlignment,
    Relative,
    SavedOffset,
}

/// What became of it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TimingFailureOutcome {
    Unconfirmed,
}

/// The pair's side a target was on.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TimingFailureSide {
    A,
    B,
}

/// One side's player when the operation settled. Positions are relative to
/// their own window and may be negative.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TimingFailureTarget {
    pub side: TimingFailureSide,
    pub own_clock_error_ms: Option<i64>,
    /// 0 to 60,000.
    pub elapsed_ms: i64,
    /// A Media3 player state, 0 to 4.
    pub state: Option<i32>,
    pub position_ms: Option<i64>,
    /// Not negative.
    pub duration_ms: Option<i64>,
    pub buffered_ms: Option<i64>,
    pub playing: Option<bool>,
    pub play_when_ready: Option<bool>,
    pub playing_ad: Option<bool>,
}

/// One unconfirmed timing operation: at most one target per side.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TimingFailureEvidence {
    pub kind: TimingFailureKind,
    pub requested_delta_ms: i64,
    pub targets: Vec<TimingFailureTarget>,
    pub outcome: TimingFailureOutcome,
}

/// The journal's header line and bounds.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TimingFailureJournalLimits {
    pub header: String,
    pub records: i32,
    pub bytes: i32,
    /// The longest elapsed time a target records; a host clamps a longer
    /// wait to it.
    pub max_elapsed_ms: i64,
}

/// A record or journal text outside the version 1 format.
#[export(error)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TimingJournalError {
    Invalid,
}

/// The journal's header and bounds: 8 records in at most 16 KiB, each
/// target's elapsed time at most 60 s.
#[export]
pub fn timing_failure_journal_limits() -> TimingFailureJournalLimits {
    TimingFailureJournalLimits {
        header: HEADER.into(),
        records: MAX_RECORDS as i32,
        bytes: MAX_BYTES as i32,
        max_elapsed_ms: MAX_ELAPSED_MS,
    }
}

/// Whether a record can be kept: at most two targets on distinct sides, each
/// with an elapsed time of 0 to 60,000 ms, a player state of 0 to 4 and a
/// duration that is not negative.
#[export]
pub fn timing_failure_evidence_is_valid(evidence: TimingFailureEvidence) -> bool {
    valid(&evidence)
}

/// The records kept after `value` is added: the newest 8.
#[export]
pub fn timing_failure_journal_append(
    records: Vec<TimingFailureEvidence>,
    value: TimingFailureEvidence,
) -> Vec<TimingFailureEvidence> {
    let mut records = records;
    records.push(value);
    let excess = records.len().saturating_sub(MAX_RECORDS);
    records.split_off(excess)
}

/// The journal's text for at most 8 valid records.
#[export]
pub fn timing_failure_journal_encode(
    records: Vec<TimingFailureEvidence>,
) -> Result<String, TimingJournalError> {
    if records.len() > MAX_RECORDS || !records.iter().all(valid) {
        return Err(TimingJournalError::Invalid);
    }
    let mut text = format!("{HEADER}\n");
    for record in &records {
        let mut fields = vec![
            kind_name(record.kind).to_owned(),
            "UNCONFIRMED".to_owned(),
            record.requested_delta_ms.to_string(),
            record.targets.len().to_string(),
        ];
        for target in &record.targets {
            fields.extend([
                side_name(target.side).to_owned(),
                optional(target.own_clock_error_ms),
                target.elapsed_ms.to_string(),
                optional(target.state),
                optional(target.position_ms),
                optional(target.duration_ms),
                optional(target.buffered_ms),
                flag(target.playing),
                flag(target.play_when_ready),
                flag(target.playing_ad),
            ]);
        }
        text.push_str(&fields.join("\t"));
        text.push('\n');
    }
    if text.len() > MAX_BYTES {
        return Err(TimingJournalError::Invalid);
    }
    Ok(text)
}

/// The records in a journal's text, refusing anything outside the format:
/// bytes other than tab, newline and printable ASCII, a missing header or
/// final newline, more than 8 records, numbers with leading zeros or out of
/// range, unknown names and invalid records.
#[export]
pub fn timing_failure_journal_decode(
    text: String,
) -> Result<Vec<TimingFailureEvidence>, TimingJournalError> {
    decode(&text).ok_or(TimingJournalError::Invalid)
}

fn valid(evidence: &TimingFailureEvidence) -> bool {
    let targets = &evidence.targets;
    let distinct = targets.len() < 2 || targets[0].side != targets[1].side;
    targets.len() <= 2
        && distinct
        && targets.iter().all(|target| {
            (0..=MAX_ELAPSED_MS).contains(&target.elapsed_ms)
                && target.state.is_none_or(|state| (0..=4).contains(&state))
                && target.duration_ms.is_none_or(|duration| duration >= 0)
        })
}

fn kind_name(kind: TimingFailureKind) -> &'static str {
    match kind {
        TimingFailureKind::MarkAlignment => "MARK_ALIGNMENT",
        TimingFailureKind::Relative => "RELATIVE",
        TimingFailureKind::SavedOffset => "SAVED_OFFSET",
    }
}

fn side_name(side: TimingFailureSide) -> &'static str {
    match side {
        TimingFailureSide::A => "A",
        TimingFailureSide::B => "B",
    }
}

fn optional<T: ToString>(value: Option<T>) -> String {
    value.map_or_else(|| "-".to_owned(), |value| value.to_string())
}

fn flag(value: Option<bool>) -> String {
    match value {
        None => "-",
        Some(false) => "0",
        Some(true) => "1",
    }
    .to_owned()
}

/// Kotlin's `0|-?[1-9][0-9]{0,18}` read as a 64-bit number.
fn number(value: &str) -> Option<i64> {
    let digits = value.strip_prefix('-').unwrap_or(value);
    let canonical = value == "0"
        || (!digits.is_empty()
            && digits.len() <= 19
            && !digits.starts_with('0')
            && digits.bytes().all(|byte| byte.is_ascii_digit()));
    canonical.then(|| value.parse().ok()).flatten()
}

fn optional_number(value: &str) -> Option<Option<i64>> {
    if value == "-" {
        Some(None)
    } else {
        number(value).map(Some)
    }
}

fn optional_flag(value: &str) -> Option<Option<bool>> {
    match value {
        "-" => Some(None),
        "0" => Some(Some(false)),
        "1" => Some(Some(true)),
        _ => None,
    }
}

fn decode(text: &str) -> Option<Vec<TimingFailureEvidence>> {
    let ascii = text.len() <= MAX_BYTES
        && text
            .bytes()
            .all(|byte| byte == b'\t' || byte == b'\n' || (b' '..=b'~').contains(&byte));
    if !ascii {
        return None;
    }
    let lines: Vec<&str> = text.split('\n').collect();
    if lines.len() < 2
        || lines.len() > MAX_RECORDS + 2
        || lines.first() != Some(&HEADER)
        || lines.last() != Some(&"")
    {
        return None;
    }
    lines[1..lines.len() - 1]
        .iter()
        .map(|line| record(line))
        .collect()
}

fn record(line: &str) -> Option<TimingFailureEvidence> {
    let fields: Vec<&str> = line.split('\t').collect();
    if fields.len() < 4 {
        return None;
    }
    let count = number(fields[3])?;
    if !(0..=2).contains(&count) || fields.len() != 4 + count as usize * TARGET_FIELDS {
        return None;
    }
    let targets = fields[4..]
        .chunks(TARGET_FIELDS)
        .map(target)
        .collect::<Option<Vec<_>>>()?;
    let kind = match fields[0] {
        "MARK_ALIGNMENT" => TimingFailureKind::MarkAlignment,
        "RELATIVE" => TimingFailureKind::Relative,
        "SAVED_OFFSET" => TimingFailureKind::SavedOffset,
        _ => return None,
    };
    if fields[1] != "UNCONFIRMED" {
        return None;
    }
    let evidence = TimingFailureEvidence {
        kind,
        requested_delta_ms: number(fields[2])?,
        targets,
        outcome: TimingFailureOutcome::Unconfirmed,
    };
    valid(&evidence).then_some(evidence)
}

fn target(fields: &[&str]) -> Option<TimingFailureTarget> {
    let side = match fields[0] {
        "A" => TimingFailureSide::A,
        "B" => TimingFailureSide::B,
        _ => return None,
    };
    let state = optional_number(fields[3])?;
    Some(TimingFailureTarget {
        side,
        own_clock_error_ms: optional_number(fields[1])?,
        elapsed_ms: number(fields[2])?,
        state: match state {
            None => None,
            Some(state) => Some(i32::try_from(state).ok()?),
        },
        position_ms: optional_number(fields[4])?,
        duration_ms: optional_number(fields[5])?,
        buffered_ms: optional_number(fields[6])?,
        playing: optional_flag(fields[7])?,
        play_when_ready: optional_flag(fields[8])?,
        playing_ad: optional_flag(fields[9])?,
    })
}
