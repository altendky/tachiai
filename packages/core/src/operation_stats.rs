//! Process-local operation counters (#745, #1380, from Android's
//! `OperationStats.kt`): counts, peaks and millisecond timers under closed
//! names, summarised once per window into diagnostic lines. The host keeps
//! the running totals as plain storage and asks the core at each flush
//! whether a window is due and what its lines are. No value, URL, host or
//! identity is ever counted.

use crate::{DiagnosticField, DiagnosticKey, DiagnosticValue, export};

const INTERVAL_MS: i64 = 30_000;
const MAX_PEAK: i64 = 1_000_000_000;
const MAX_DURATION_MS: i64 = 86_400_000;
const MAX_NAME: usize = 32;

/// The counters' default window and the bounds a recorded value is clamped
/// to before it is added.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct OperationStatsLimits {
    pub interval_ms: i64,
    pub max_peak: i64,
    pub max_duration_ms: i64,
}

/// Which name a check is for.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum OperationStatsName {
    /// The group the counters belong to, such as `CHECK_STATS`: 1 to 32 of
    /// `A`–`Z` and `_`.
    Group,
    /// One counter, such as `replyHop`: a lowercase letter, then up to 31
    /// letters.
    Event,
}

/// A count under its event name.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct OperationStatCount {
    pub event: String,
    pub count: i64,
}

/// The largest sampled value under its event name, such as a queue depth.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct OperationStatPeak {
    pub event: String,
    pub value: i64,
}

/// A timer's count, total and largest duration.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct OperationStatTimer {
    pub event: String,
    pub count: i64,
    pub total_ms: i64,
    pub max_ms: i64,
}

/// What a group's counters hold at a flush. `since_ms` is when the first
/// event they cover was recorded, none when nothing was. Each list is in the
/// order its events were first recorded.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct OperationStatsWindow {
    pub group_key: DiagnosticKey,
    pub group: String,
    pub interval_ms: i64,
    pub since_ms: Option<i64>,
    pub counts: Vec<OperationStatCount>,
    pub peaks: Vec<OperationStatPeak>,
    pub timers: Vec<OperationStatTimer>,
}

/// The default window (30 s) and the clamps: a peak to 0 to 1,000,000,000,
/// a duration to 0 to 86,400,000 ms.
#[export]
pub fn operation_stats_limits() -> OperationStatsLimits {
    OperationStatsLimits {
        interval_ms: INTERVAL_MS,
        max_peak: MAX_PEAK,
        max_duration_ms: MAX_DURATION_MS,
    }
}

/// Whether `name` is a valid group or event name. Hosts check each distinct
/// name once and refuse an invalid one.
#[export]
pub fn operation_stats_name_valid(kind: OperationStatsName, name: String) -> bool {
    match kind {
        OperationStatsName::Group => {
            (1..=MAX_NAME).contains(&name.len())
                && name
                    .bytes()
                    .all(|byte| byte.is_ascii_uppercase() || byte == b'_')
        }
        OperationStatsName::Event => {
            let mut bytes = name.bytes();
            (1..=MAX_NAME).contains(&name.len())
                && bytes.next().is_some_and(|byte| byte.is_ascii_lowercase())
                && bytes.all(|byte| byte.is_ascii_alphabetic())
        }
    }
}

/// The lines for a window that is due, none when it is not: nothing was
/// recorded, or less than `interval_ms` has passed since its first event and
/// the flush is not forced. A due window's totals then restart. Each line is
/// led by the group field (such as `owner=CHECK_STATS`), the window's length
/// and the counter: `stat=… count=…` for a count, `stat=… peak=…` for a
/// peak and `stat=… count=… totalMs=… maxMs=…` for a timer, counts first,
/// then peaks, then timers.
#[export]
pub fn operation_stats_drain(
    window: OperationStatsWindow,
    now_ms: i64,
    force: bool,
) -> Option<Vec<Vec<DiagnosticField>>> {
    let since = window.since_ms?;
    let elapsed = now_ms.saturating_sub(since);
    if !force && elapsed < window.interval_ms {
        return None;
    }
    let name = |value: &str| DiagnosticValue::Name {
        value: value.to_owned(),
    };
    let number = |value: i64| DiagnosticValue::Number { value };
    let line = |event: &str, entries: Vec<(DiagnosticKey, DiagnosticValue)>| {
        [
            (window.group_key, name(&window.group)),
            (DiagnosticKey::WindowMs, number(elapsed)),
            (DiagnosticKey::Stat, name(event)),
        ]
        .into_iter()
        .chain(entries)
        .map(|(key, value)| DiagnosticField { key, value })
        .collect::<Vec<_>>()
    };
    let counts = window.counts.iter().map(|stat| {
        line(
            &stat.event,
            vec![(DiagnosticKey::Count, number(stat.count))],
        )
    });
    let peaks = window
        .peaks
        .iter()
        .map(|stat| line(&stat.event, vec![(DiagnosticKey::Peak, number(stat.value))]));
    let timers = window.timers.iter().map(|stat| {
        line(
            &stat.event,
            vec![
                (DiagnosticKey::Count, number(stat.count)),
                (DiagnosticKey::TotalMs, number(stat.total_ms)),
                (DiagnosticKey::MaxMs, number(stat.max_ms)),
            ],
        )
    });
    Some(counts.chain(peaks).chain(timers).collect())
}

/// The viewer's main-thread step line (#769): `viewer=MAIN_STEP step=… ms=…`
/// with the step's milliseconds clamped to 0 to 86,400,000. None for a step
/// name that is not an event name.
#[export]
pub fn viewer_main_step_fields(step: String, ms: i64) -> Option<Vec<DiagnosticField>> {
    if !operation_stats_name_valid(OperationStatsName::Event, step.clone()) {
        return None;
    }
    let name = |value: String| DiagnosticValue::Name { value };
    Some(vec![
        DiagnosticField {
            key: DiagnosticKey::Viewer,
            value: name("MAIN_STEP".to_owned()),
        },
        DiagnosticField {
            key: DiagnosticKey::Step,
            value: name(step),
        },
        DiagnosticField {
            key: DiagnosticKey::Ms,
            value: DiagnosticValue::Number {
                value: ms.clamp(0, MAX_DURATION_MS),
            },
        },
    ])
}
