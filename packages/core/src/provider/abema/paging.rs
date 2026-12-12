//! ABEMA's Schedule and Search listings, as Android's
//! `AbemaScheduleCatalog.kt` and `AbemaSearchCatalog.kt` page them.
//!
//! A schedule is one snapshot shown 100 slots a page. A search reads a
//! summary of every result group, then continues through the groups that
//! have more, 20 rows at a time. Hosts make the requests, keep the rows, the
//! snapshot and each continuation (with its position) for the listing that
//! received it, and call these rules.

use std::collections::HashSet;

use crate::catalog::CatalogResourceKey;
use crate::export;

use super::AbemaChannelPage;
use super::discovery::{
    MAX_EPOCH_SECONDS, MAX_TOTAL, SCHEDULE_PROJECTION_BYTES, SEARCH_PAGE_ROWS,
    SEARCH_PROJECTION_BYTES, SEARCH_SUMMARY_ROWS,
};
use super::request::SEARCH_MODULES;

/// Slots on one page of the schedule.
const SCHEDULE_PAGE: i32 = 100;
/// Slots one schedule snapshot holds.
const MAX_SCHEDULE_SLOTS: i32 = 501;
/// Rows a search continuation reads from one result group.
const SEARCH_PAGE: i32 = SEARCH_PAGE_ROWS as i32;
/// The furthest offset a result group is read from.
const MAX_SEARCH_OFFSET: i32 = 9980;
/// Rows a search lists in all; more fails it.
const MAX_SEARCH_ROWS: usize = 600;
/// Result-group requests after the summary.
const MAX_SEARCH_DETAIL_CALLS: i32 = 64;

/// The page of a schedule of `total` slots starting at `offset`: up to 100
/// slots, and whether more follow. `None` for an offset outside the
/// schedule or more than 501 slots.
#[export]
pub fn abema_schedule_page(offset: i32, total: i32) -> Option<AbemaChannelPage> {
    if !(0..=MAX_SCHEDULE_SLOTS).contains(&total) || !(0..=total).contains(&offset) {
        return None;
    }
    let end = (offset + SCHEDULE_PAGE).min(total);
    Some(AbemaChannelPage {
        end,
        more: end < total,
    })
}

/// Where a search continues: the result groups with more rows than the
/// summary showed, the group read next and its offset, the rows listed so
/// far and the group requests made.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AbemaSearchPosition {
    /// Result group IDs, in the summary's order.
    pub groups: Vec<String>,
    /// The group read next.
    pub index: i32,
    /// Its offset.
    pub offset: i32,
    /// Every row listed so far.
    pub seen: Vec<CatalogResourceKey>,
    /// Group requests made after the summary.
    pub calls: i32,
}

/// The request a search page makes.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum AbemaSearchRequestPlan {
    /// The summary of every result group: the first page.
    Summary,
    /// 20 rows of one result group from `offset`.
    Group { group_id: String, offset: i32 },
    /// The search went too far (64 group requests, or past offset 9,980):
    /// the page fails as temporary.
    Refused,
}

/// The request for the search page at `position` (`None` for the first
/// page).
#[export]
pub fn abema_search_request(position: Option<AbemaSearchPosition>) -> AbemaSearchRequestPlan {
    let Some(position) = position else {
        return AbemaSearchRequestPlan::Summary;
    };
    let group = usize::try_from(position.index)
        .ok()
        .and_then(|index| position.groups.get(index));
    match group {
        Some(group)
            if position.calls < MAX_SEARCH_DETAIL_CALLS
                && (0..=MAX_SEARCH_OFFSET).contains(&position.offset) =>
        {
            AbemaSearchRequestPlan::Group {
                group_id: group.clone(),
                offset: position.offset,
            }
        }
        _ => AbemaSearchRequestPlan::Refused,
    }
}

/// One result group of a search answer.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AbemaSearchGroup {
    pub id: String,
    /// The rows the group has in all, as ABEMA states it.
    pub total: i32,
    /// The rows answered, in order.
    pub rows: Vec<CatalogResourceKey>,
}

/// What a search answer lists.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AbemaSearchStep {
    /// The rows to list, by index into the answer's rows (its groups' rows
    /// in order), and where the search continues; `None` when it is done.
    Listed {
        rows: Vec<i32>,
        next: Option<AbemaSearchPosition>,
    },
    /// More than 600 rows in all, or an answer that is not one group's for
    /// a continued search: the page fails as temporary.
    Refused,
}

/// What the answer `groups` to the request at `position` (`None` for the
/// summary) lists, and where the search continues.
///
/// A row is listed once, at its first place, unless an earlier page listed
/// it. The summary continues through its groups with more rows than it
/// answered, from offset 0. A group continues 20 rows on while rows remain
/// beyond them (its `total` as answered), then the next group; past the
/// last group the search is done. Over 600 rows listed in all refuses the
/// page.
#[export]
pub fn abema_search_step(
    position: Option<AbemaSearchPosition>,
    groups: Vec<AbemaSearchGroup>,
) -> AbemaSearchStep {
    let mut seen = position
        .as_ref()
        .map(|position| position.seen.clone())
        .unwrap_or_default();
    let mut known: HashSet<CatalogResourceKey> = seen.iter().cloned().collect();
    let earlier = known.clone();
    let mut answered = HashSet::new();
    let mut rows = Vec::new();
    for (index, key) in groups.iter().flat_map(|group| &group.rows).enumerate() {
        if !answered.insert(key) {
            continue;
        }
        if !earlier.contains(key) {
            rows.push(index as i32);
        }
        if known.insert(key.clone()) {
            seen.push(key.clone());
        }
    }
    if seen.len() > MAX_SEARCH_ROWS {
        return AbemaSearchStep::Refused;
    }
    let (names, index, offset, calls) = match position {
        None => {
            let names = groups
                .iter()
                .filter(|group| {
                    usize::try_from(group.total).is_ok_and(|total| total > group.rows.len())
                })
                .map(|group| group.id.clone())
                .collect();
            (names, 0, 0, 0)
        }
        Some(position) => {
            let [group] = groups.as_slice() else {
                return AbemaSearchStep::Refused;
            };
            if usize::try_from(position.index)
                .ok()
                .and_then(|index| position.groups.get(index))
                != Some(&group.id)
            {
                return AbemaSearchStep::Refused;
            }
            let (index, offset) = if position.offset + SEARCH_PAGE < group.total {
                (position.index, position.offset + SEARCH_PAGE)
            } else {
                (position.index + 1, 0)
            };
            (position.groups, index, offset, position.calls + 1)
        }
    };
    let more = usize::try_from(index).is_ok_and(|index| index < names.len());
    AbemaSearchStep::Listed {
        rows,
        next: more.then_some(AbemaSearchPosition {
            groups: names,
            index,
            offset,
            seen,
            calls,
        }),
    }
}

/// The Schedule and Search listings' limits (Android's
/// `AbemaScheduleTransport.kt` and `AbemaSearchTransport.kt`, #1374).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaDiscoveryLimits {
    /// Slots one schedule snapshot holds.
    pub schedule_slots: i32,
    /// Slots on one schedule page.
    pub schedule_page: i32,
    /// A schedule projection's largest JSON text, in bytes.
    pub schedule_projection_bytes: i32,
    /// The latest scheduled time, in epoch seconds.
    pub max_epoch_seconds: i64,
    /// A search projection's largest JSON text, in bytes.
    pub search_projection_bytes: i32,
    /// Rows of one result group on a search page; its offsets are
    /// multiples of this.
    pub search_page: i32,
    /// Rows of one result group the search summary shows.
    pub search_summary_rows: i32,
    /// The furthest offset a result group is read from.
    pub search_max_offset: i32,
    /// The largest stated result count.
    pub search_max_total: i64,
    /// Result-group requests after the summary.
    pub search_detail_calls: i32,
    /// The result groups a search continues through.
    pub search_modules: Vec<String>,
}

/// The Schedule and Search listings' limits.
#[export]
pub fn abema_discovery_limits() -> AbemaDiscoveryLimits {
    AbemaDiscoveryLimits {
        schedule_slots: MAX_SCHEDULE_SLOTS,
        schedule_page: SCHEDULE_PAGE,
        schedule_projection_bytes: SCHEDULE_PROJECTION_BYTES as i32,
        max_epoch_seconds: MAX_EPOCH_SECONDS,
        search_projection_bytes: SEARCH_PROJECTION_BYTES as i32,
        search_page: SEARCH_PAGE,
        search_summary_rows: SEARCH_SUMMARY_ROWS as i32,
        search_max_offset: MAX_SEARCH_OFFSET,
        search_max_total: MAX_TOTAL,
        search_detail_calls: MAX_SEARCH_DETAIL_CALLS,
        search_modules: SEARCH_MODULES
            .iter()
            .map(|module| (*module).to_owned())
            .collect(),
    }
}

/// A listed slot's scheduled span, in epoch seconds.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaSlotSpan {
    pub start_epoch_seconds: i64,
    pub end_epoch_seconds: i64,
}

/// A channel's current and next programs, as indices into its listed slots.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaChannelAiring {
    pub current: Option<i32>,
    pub next: Option<i32>,
}

/// Android's `abemaChannelAiring`: of a channel's listed slots (`None` for
/// one without times), the one covering `now_epoch_ms` (the latest-starting
/// if several overlap, the first listed of equals) and the earliest one
/// starting after it (the first listed of equals). A channel absent from the
/// timetable has neither.
#[export]
pub fn abema_channel_airing(
    slots: Vec<Option<AbemaSlotSpan>>,
    now_epoch_ms: i64,
) -> AbemaChannelAiring {
    let mut current: Option<(usize, i64)> = None;
    let mut next: Option<(usize, i64)> = None;
    for (at, span) in slots.iter().enumerate() {
        let Some(span) = span else { continue };
        let start = span.start_epoch_seconds.saturating_mul(1000);
        let end = span.end_epoch_seconds.saturating_mul(1000);
        if now_epoch_ms >= start
            && now_epoch_ms < end
            && current.is_none_or(|(_, best)| start > best)
        {
            current = Some((at, start));
        }
        if start > now_epoch_ms && next.is_none_or(|(_, best)| start < best) {
            next = Some((at, start));
        }
    }
    AbemaChannelAiring {
        current: current.map(|(at, _)| at as i32),
        next: next.map(|(at, _)| at as i32),
    }
}
