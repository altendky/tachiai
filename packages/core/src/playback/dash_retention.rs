//! A live DASH manifest's rewind retention (#568, #618, #722), from
//! Android's `BoundedDashManifestParser.kt`. The host's DASH parser keeps
//! segment timelines and periods the provider dropped in the manifest it
//! gives its player while the rewind buffer holds their media; these are
//! the numbers it decides by. The host keeps the parsing, its player's
//! segment index and template evaluation.

use crate::export;
use crate::timing::live_rewind_span_ms;

/// The manifest window reaches this far beyond the rewind buffer's span,
/// so a retained segment straddling the eviction horizon stays inside it.
const RETAINED_WINDOW_SLACK_MS: i64 = 30_000;
/// Timeline entries remembered per period, adaptation set and timescale.
const TIMELINE_HISTORY: usize = 1024;
/// Entries beyond the listed and retained ones kept for the next refresh.
const TIMELINE_SPARE: usize = 64;
/// A cached segment matches a timeline entry within this much.
const CACHED_START_TOLERANCE_US: i64 = 1_000;
/// A live manifest declares the segments available up to this far ahead.
const FUTURE_US: i64 = 120_000_000;

/// A live manifest's fixed retention numbers.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct DashRetentionLimits {
    /// How far the manifest window reaches beyond the rewind buffer's span.
    pub retained_window_slack_ms: i64,
    /// How far ahead of now a live manifest declares segments.
    pub future_ms: i64,
}

/// A live manifest's fixed retention numbers.
#[export]
pub fn dash_retention_limits() -> DashRetentionLimits {
    DashRetentionLimits {
        retained_window_slack_ms: RETAINED_WINDOW_SLACK_MS,
        future_ms: FUTURE_US / 1000,
    }
}

/// How far a live manifest's time-shift window is widened past a provider
/// window of `window_ms`: as far as the rewind buffer keeps history beyond
/// it, plus 30 s of slack. A host widens each window it reads by the value
/// for the first one of each refresh; a nonpositive window stays as it is.
#[export]
pub fn dash_live_window_extension_ms(window_ms: i64, behind_live_ms: i64) -> i64 {
    live_rewind_span_ms(window_ms, behind_live_ms) - window_ms.max(0) + RETAINED_WINDOW_SLACK_MS
}

/// One `SegmentTimeline` entry, in the timeline's own timescale.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct DashTimelineEntry {
    pub time: i64,
    pub duration: i64,
}

/// One refresh of one segment template's timeline.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DashTimelineInput {
    /// The entries seen in earlier refreshes of this period, adaptation set,
    /// timescale and offset, by ascending time (from the last result).
    pub history: Vec<DashTimelineEntry>,
    /// This refresh's entries, in order; at least one.
    pub timeline: Vec<DashTimelineEntry>,
    /// Start times (µs within the period) of the cached media segments of
    /// the rendition in use for this adaptation set.
    pub cached_starts_us: Vec<i64>,
    pub timescale: i64,
    pub presentation_time_offset: i64,
    /// Whether segment URLs depend on `$Number$`.
    pub numbered: bool,
    pub start_number: i64,
}

/// The timeline to give the player.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DashTimelineRetention {
    /// The history to pass with the next refresh.
    pub history: Vec<DashTimelineEntry>,
    /// Entries to list ahead of this refresh's, oldest first.
    pub prepend: Vec<DashTimelineEntry>,
    /// The template's start number with them.
    pub start_number: i64,
}

/// Media3's `Util.scaleLargeTimestamp`: `value * multiplier / divisor`,
/// rounded toward zero and saturated.
fn scale(value: i64, multiplier: i64, divisor: i64) -> i64 {
    if value == 0 || multiplier == 0 {
        return 0;
    }
    let scaled = i128::from(value) * i128::from(multiplier) / i128::from(divisor);
    scaled.clamp(i128::from(i64::MIN), i128::from(i64::MAX)) as i64
}

/// Retain the timeline entries the provider dropped while their media is
/// cached (#568): the earlier entries contiguous with this refresh's first,
/// newest first, back to the first that is not cached. A numbered template's
/// start number moves back with them, never below zero. None refuses the
/// manifest (a timeline that overflows).
#[export]
pub fn dash_timeline_retention(input: DashTimelineInput) -> Option<DashTimelineRetention> {
    let first = *input.timeline.first()?;
    if input.timescale <= 0 {
        return None;
    }
    let mut history: std::collections::BTreeMap<i64, i64> = input
        .history
        .iter()
        .map(|entry| (entry.time, entry.duration))
        .collect();
    for entry in &input.timeline {
        history.insert(entry.time, entry.duration);
    }
    let mut prepend: Vec<DashTimelineEntry> = Vec::new();
    let mut expect = first.time;
    for (&time, &duration) in history.range(..first.time).rev() {
        if time.checked_add(duration)? != expect {
            break;
        }
        // Android's arithmetic: the offset and the gap wrap rather than refuse.
        let us = scale(
            time.wrapping_sub(input.presentation_time_offset),
            1_000_000,
            input.timescale,
        );
        let cached = input
            .cached_starts_us
            .iter()
            .any(|start| start.wrapping_sub(us).wrapping_abs() <= CACHED_START_TOLERANCE_US);
        if !cached {
            break;
        }
        prepend.push(DashTimelineEntry { time, duration });
        expect = time;
    }
    prepend.reverse();
    // Keep the history bounded to what can still be retained.
    while let Some((&oldest, _)) = history.first_key_value() {
        let over = history.len() > TIMELINE_HISTORY
            || (oldest < expect
                && history.len() > input.timeline.len() + prepend.len() + TIMELINE_SPARE);
        if !over {
            break;
        }
        history.pop_first();
    }
    // Renumber only when segment URLs depend on $Number$.
    let count = if input.numbered {
        (prepend.len() as i64).min(input.start_number.max(0)) as usize
    } else {
        prepend.len()
    };
    let prepend = prepend.split_off(prepend.len() - count);
    let start_number = if input.numbered {
        input.start_number - count as i64
    } else {
        input.start_number
    };
    Some(DashTimelineRetention {
        history: history
            .into_iter()
            .map(|(time, duration)| DashTimelineEntry { time, duration })
            .collect(),
        prepend,
        start_number,
    })
}

/// One period of a live manifest: its id, if any, and its start.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DashPeriodRef {
    pub id: Option<String>,
    pub start_ms: i64,
}

/// How many of the previous refresh's periods a live manifest keeps after
/// the provider dropped them (#722): the newest ones before the provider's
/// first, back to the first that is not retainable. Media3 matches periods
/// by position and refuses a refresh that lost a period after its first
/// one, so a retained period may only leave from the front. A gap (an ad
/// period with a missed recording between two cached ones) ends retention
/// there, as a gap in a timeline does. `retainable` names the period ids
/// whose needed media the buffer holds entirely. The kept periods are the
/// last this many of `previous` that start before the provider's first.
#[export]
pub fn dash_retained_periods(
    previous: Vec<DashPeriodRef>,
    server: Vec<DashPeriodRef>,
    retainable: Vec<String>,
) -> i32 {
    let Some(first) = server.first() else {
        return 0;
    };
    let mut kept = 0;
    for period in previous
        .iter()
        .filter(|period| period.start_ms < first.start_ms)
        .rev()
    {
        let Some(id) = &period.id else {
            break;
        };
        let listed = server.iter().any(|other| other.id.as_ref() == Some(id));
        if listed || !retainable.contains(id) {
            break;
        }
        kept += 1;
    }
    kept
}

/// Whether a live refresh is out of sync with the previous one (#722): after
/// the periods that ended before its first one, the previous refresh had
/// more periods than it has. Media3's own rule, which with no reloads left
/// fails the feed (2000); the host refuses such a refresh as retryable.
#[export]
pub fn dash_periods_out_of_sync(
    previous_starts_ms: Vec<i64>,
    first_start_ms: i64,
    count: i32,
) -> bool {
    let removed = previous_starts_ms
        .iter()
        .take_while(|start| **start < first_start_ms)
        .count();
    (previous_starts_ms.len() - removed) as i64 > i64::from(count)
}

/// The live (dynamic) window of a period whose segments a manifest declares.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct DashSegmentWindowInput {
    pub dynamic: bool,
    /// The index's segment count; negative when unbounded.
    pub segment_count: i64,
    /// None when the manifest has none (negative).
    pub availability_start_ms: Option<i64>,
    pub period_start_ms: i64,
    pub time_shift_buffer_depth_ms: i64,
    /// The period's duration; none when unset.
    pub period_duration_us: Option<i64>,
    /// The device's UTC clock.
    pub now_ms: i64,
}

/// Which of a period's segments a manifest declares.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DashSegmentWindow {
    /// The index's available segments from now to two minutes ahead, as the
    /// player's own index reports them.
    Available { now_us: i64, end_us: i64 },
    /// None.
    Empty,
    /// The segments overlapping `[lower_us, upper_us)` of the period's time:
    /// a finite live index returns its whole history, and a closed long live
    /// period must not turn a short live-window admission into thousands of
    /// URLs.
    Live { lower_us: i64, upper_us: i64 },
}

/// The window of a period's segments a manifest declares. None refuses the
/// manifest (a negative period duration, or times that overflow).
#[export]
pub fn dash_segment_window(input: DashSegmentWindowInput) -> Option<DashSegmentWindow> {
    if input
        .period_duration_us
        .is_some_and(|duration| duration < 0)
    {
        return None;
    }
    let now_us = input.now_ms.checked_mul(1000)?;
    let end_us = now_us.checked_add(FUTURE_US)?;
    let available = DashSegmentWindow::Available { now_us, end_us };
    let Some(availability) = input.availability_start_ms else {
        return Some(available);
    };
    if !input.dynamic || input.segment_count < 0 || input.time_shift_buffer_depth_ms <= 0 {
        return Some(available);
    }
    let origin = availability
        .checked_add(input.period_start_ms)?
        .checked_mul(1000)?;
    let depth_us = input.time_shift_buffer_depth_ms.checked_mul(1000)?;
    let lower = now_us.checked_sub(origin)?.checked_sub(depth_us)?.max(0);
    let upper = end_us.checked_sub(origin)?;
    let past_end = input
        .period_duration_us
        .is_some_and(|duration| lower >= duration);
    if input.segment_count == 0 || upper <= lower || past_end {
        return Some(DashSegmentWindow::Empty);
    }
    Some(DashSegmentWindow::Live {
        lower_us: lower,
        upper_us: upper,
    })
}

/// The index's answers for a live window's candidate range: the segment
/// numbers it gave for the window's ends (clamped at an explicit
/// timeline's ends), and the times of the range's first and last segments.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct DashSegmentRangeInput {
    pub lower_us: i64,
    pub upper_us: i64,
    /// The first segment number at or after the window's lower end.
    pub first: i64,
    /// One past the last segment number before its upper end.
    pub end_exclusive: i64,
    /// The first segment's start and duration (µs within the period).
    pub first_time_us: i64,
    pub first_duration_us: i64,
    /// The start of segment `end_exclusive - 1`.
    pub last_time_us: i64,
}

/// A range of segment numbers.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct DashSegmentRange {
    pub first: i64,
    pub count: i64,
}

/// Trim a live window's candidate range to the segments that overlap it:
/// the index clamps at an explicit timeline's ends even when that whole
/// timeline lies outside the window. None refuses the manifest (a segment
/// without a positive duration, or overflow).
#[export]
pub fn dash_segment_range(input: DashSegmentRangeInput) -> Option<DashSegmentRange> {
    let mut first = input.first;
    let mut end = input.end_exclusive;
    if first < end {
        if input.first_duration_us <= 0 {
            return None;
        }
        if input.first_time_us.checked_add(input.first_duration_us)? <= input.lower_us {
            first = first.checked_add(1)?;
        }
        if first < end && input.last_time_us >= input.upper_us {
            end -= 1;
        }
    }
    Some(DashSegmentRange {
        first,
        count: end.checked_sub(first)?.max(0),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scaling_rounds_toward_zero() {
        assert_eq!(scale(3, 1_000_000, 90_000), 33);
        assert_eq!(scale(-3, 1_000_000, 90_000), -33);
        assert_eq!(scale(i64::MAX, 1_000_000, 1), i64::MAX);
    }
}
