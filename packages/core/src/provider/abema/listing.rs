//! How the app lists ABEMA's catalog, as Android's `AbemaSeriesChildrenCatalog`,
//! `AbemaSearchTransport` and `AbemaLocalImportCatalog` decide it: a saved
//! series' or season's episode pages, the runs that read listed broadcasts'
//! replay lengths, what a search hit is, where an Add by link lookup goes and
//! how much of each provider answer a host reads.
//!
//! Hosts keep their cursors (random tokens bound to a parent and a listing),
//! make the requests and pass what came back; these rules decide the rest.

use super::request::valid_viewing_types;
use super::series::child;
use super::{AbemaIntent, AbemaRequestOperation, valid_id};
use crate::catalog::{ABEMA_REPLAY_LENGTH_RUNS, MAX_DURATION_SECONDS, REPLAY_LENGTH_REQUEST_SIZE};
use crate::{CatalogPageFailure, CatalogResourceKey, export};

/// Rows on one series page: a full page means there may be more.
const SERIES_PAGE: i32 = 20;
/// The last offset a series page is read from; a full page there is refused.
const SERIES_MAX_OFFSET: i32 = 9980;
/// Episode groups one season lists.
const SERIES_MAX_GROUPS: i32 = 16;
/// Continuations a series listing keeps; the oldest goes first.
const SERIES_CURSORS: i32 = 16;
/// A series or episode ID: `[A-Za-z0-9][A-Za-z0-9_-]*`, at most 128.
const SERIES_ID: usize = 128;
/// A channel or slot ID, at most 64.
const SLOT_ID: usize = 64;

const ABEMA: &str = "abema";

/// The limits of a series listing.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaSeriesLimits {
    /// Rows on one provider page.
    pub page: i32,
    /// The last offset a page is read from.
    pub max_offset: i32,
    /// Episode groups one season lists.
    pub max_groups: i32,
    /// Continuations kept at once; the oldest is dropped first.
    pub cursors: i32,
}

/// The limits of a series listing (Android's `ABEMA_SERIES_*`).
#[export]
pub fn abema_series_limits() -> AbemaSeriesLimits {
    AbemaSeriesLimits {
        page: SERIES_PAGE,
        max_offset: SERIES_MAX_OFFSET,
        max_groups: SERIES_MAX_GROUPS,
        cursors: SERIES_CURSORS,
    }
}

/// Whether `id` is a season or episode group under series `series_id`
/// (Android's `boundAbemaSeriesChild`): a series identity that is the
/// series ID, `_` and at least one more character. Observed IDs are
/// `{seriesId}_s{n}` and `{seriesId}_eg{n}`; only this prefix is required.
#[export]
pub fn abema_series_child_valid(series_id: String, id: String) -> bool {
    child(&series_id, &id)
}

/// Whether `viewing_types` are a content list's viewing types (Android's
/// `validAbemaViewingTypes`): 1 to 4 distinct values from 1 to 99.
#[export]
pub fn abema_viewing_types_valid(viewing_types: Vec<i32>) -> bool {
    valid_viewing_types(&viewing_types)
}

/// The series, and for a season its ID, that a saved collection names.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaSeriesParent {
    pub series_id: String,
    pub season_id: Option<String>,
}

/// The parent a saved ABEMA collection names (Android's `abemaSeasonParent`
/// and `validAbemaSeriesId`): a `series` whose identity is a series ID, or a
/// `season` whose identity is `seriesId/seasonId`, each a series-like ID of
/// at most 128 characters; both with intent `COLLECTION`. `None` for
/// anything else. A season need not be bound to its series here; a listing
/// requires it ([`abema_series_request`]).
#[export]
pub fn abema_series_parent(resource: CatalogResourceKey) -> Option<AbemaSeriesParent> {
    if resource.provider != ABEMA || resource.intent != "COLLECTION" {
        return None;
    }
    match resource.kind.as_str() {
        "series" => valid_id(&resource.identity, SERIES_ID).then(|| AbemaSeriesParent {
            series_id: resource.identity.clone(),
            season_id: None,
        }),
        "season" => {
            let (series, season) = resource.identity.split_once('/')?;
            (valid_id(series, SERIES_ID) && valid_id(season, SERIES_ID)).then(|| {
                AbemaSeriesParent {
                    series_id: series.to_owned(),
                    season_id: Some(season.to_owned()),
                }
            })
        }
        _ => None,
    }
}

/// One series page to read: the parent, any season and group, the offset
/// (a multiple of 20 from 0 to 9,980) and, on a continuation, the viewing
/// types the first page found. Always newest first, as ABEMA's own series
/// page lists each episode group (#622).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaSeriesRequest {
    pub series_id: String,
    pub season_id: Option<String>,
    pub group_id: Option<String>,
    pub offset: i32,
    /// `None` on a first page, which reads the structure and sections.
    pub viewing_types: Option<Vec<i32>>,
}

/// The page a series listing reads (Android's `AbemaSeriesChildrenCatalog`
/// `browse`): `parent` must be an ABEMA series or season
/// ([`abema_series_parent`]) whose season is bound to its series, and a
/// chosen `group` must be bound to the series too. Without `saved` it is the
/// first page (offset 0) of that season and group; with the continuation a
/// cursor kept, that continuation, provided `group` is absent or its group.
/// `None` refuses the input (`INVALID_INPUT`). The host checks that a cursor
/// names a continuation of this same parent.
#[export]
pub fn abema_series_request(
    parent: CatalogResourceKey,
    group: Option<String>,
    saved: Option<AbemaSeriesRequest>,
) -> Option<AbemaSeriesRequest> {
    let parent = abema_series_parent(parent)?;
    let series = parent.series_id.as_str();
    if parent
        .season_id
        .as_deref()
        .is_some_and(|season| !child(series, season))
        || group.as_deref().is_some_and(|group| !child(series, group))
    {
        return None;
    }
    match saved {
        Some(saved) => (saved.series_id == series
            && group.is_none_or(|group| saved.group_id.as_deref() == Some(group.as_str())))
        .then_some(saved),
        None => Some(AbemaSeriesRequest {
            series_id: parent.series_id,
            season_id: parent.season_id,
            group_id: group,
            offset: 0,
            viewing_types: None,
        }),
    }
}

/// What one series page answered.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaSeriesAnswer {
    pub series_id: String,
    pub season_id: Option<String>,
    pub group_id: Option<String>,
    /// The page listed the season's groups (a first page does).
    pub has_groups: bool,
    /// The group's viewing types (empty when it has none).
    pub viewing_types: Vec<i32>,
    /// The page's rows in order.
    pub rows: Vec<CatalogResourceKey>,
    /// The provider's page was full.
    pub more: bool,
}

fn answers(request: &AbemaSeriesRequest, answer: &AbemaSeriesAnswer) -> bool {
    answer.series_id == request.series_id
        && request
            .season_id
            .as_ref()
            .is_none_or(|season| answer.season_id.as_ref() == Some(season))
        && request
            .group_id
            .as_ref()
            .is_none_or(|group| answer.group_id.as_ref() == Some(group))
        && match &request.viewing_types {
            None => answer.has_groups,
            Some(types) => !answer.has_groups && answer.viewing_types == *types,
        }
}

/// Whether a series page answers `request` (Android's `AbemaSeriesPage.answers`):
/// exactly the requested series, any requested season and group, and either
/// a first page's group list or a continuation's unchanged viewing types.
#[export]
pub fn abema_series_answers(request: AbemaSeriesRequest, answer: AbemaSeriesAnswer) -> bool {
    answers(&request, &answer)
}

/// What a series page shows, or why it is refused.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum AbemaSeriesStep {
    /// `fresh`: indices into the answer's rows not shown before, in order.
    /// `next`: the continuation to keep under a new cursor, with `seen`, the
    /// rows it must not show again; `None` when the group ends here.
    Listed {
        fresh: Vec<i32>,
        next: Option<AbemaSeriesRequest>,
        seen: Vec<CatalogResourceKey>,
    },
    /// The host forgets its continuations and fails the page.
    Refused { failure: CatalogPageFailure },
}

/// A series page's outcome (Android's `AbemaSeriesChildrenCatalog`): the
/// answer must be the requested series, season and group, and either a first
/// page's group list or a continuation's unchanged viewing types
/// (`INVALID_INPUT` otherwise). A newest-first group can gain items between
/// pages, so rows in `seen` (those already shown) are dropped. A full page at
/// the last offset is `TEMPORARY`. A full page continues 20 rows later with
/// the page's season, group and viewing types.
#[export]
pub fn abema_series_step(
    request: AbemaSeriesRequest,
    answer: AbemaSeriesAnswer,
    seen: Vec<CatalogResourceKey>,
) -> AbemaSeriesStep {
    let refused = |failure| AbemaSeriesStep::Refused { failure };
    if !answers(&request, &answer) {
        return refused(CatalogPageFailure::InvalidInput);
    }
    let fresh: Vec<i32> = answer
        .rows
        .iter()
        .enumerate()
        .filter(|(_, row)| !seen.contains(row))
        .map(|(index, _)| index as i32)
        .collect();
    if answer.more && request.offset >= SERIES_MAX_OFFSET {
        return refused(CatalogPageFailure::Temporary);
    }
    let next = if answer.more {
        let (Some(season_id), Some(group_id)) = (answer.season_id, answer.group_id) else {
            return refused(CatalogPageFailure::Temporary);
        };
        if answer.viewing_types.is_empty() {
            return refused(CatalogPageFailure::Temporary);
        }
        Some(AbemaSeriesRequest {
            series_id: request.series_id,
            season_id: Some(season_id),
            group_id: Some(group_id),
            offset: request.offset + SERIES_PAGE,
            viewing_types: Some(answer.viewing_types),
        })
    } else {
        None
    };
    let seen = if next.is_some() {
        let mut seen = seen;
        seen.extend(
            fresh
                .iter()
                .map(|&index| answer.rows[index as usize].clone()),
        );
        seen
    } else {
        Vec::new()
    };
    AbemaSeriesStep::Listed { fresh, next, seen }
}

/// A listed broadcast of `resource` (Android's `AbemaSlotRequest.from`): an
/// ABEMA `slot` with intent `BROADCAST` whose identity is
/// `channelId/slotId`, each an ID of at most 64 characters.
fn slot(resource: &CatalogResourceKey) -> Option<(String, String)> {
    if resource.provider != ABEMA || resource.kind != "slot" || resource.intent != "BROADCAST" {
        return None;
    }
    let (channel, slot) = resource.identity.split_once('/')?;
    (valid_id(channel, SLOT_ID) && valid_id(slot, SLOT_ID))
        .then(|| (channel.to_owned(), slot.to_owned()))
}

/// A broadcast's replay length read in a run.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaReplayLengthRead {
    /// The broadcast's index in the listing's request.
    pub index: i32,
    pub seconds: i64,
}

/// How the replay-length runs ended.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum AbemaReplayLengthRunsResult {
    /// The lengths read, in request order (possibly none).
    Lengths { lengths: Vec<AbemaReplayLengthRead> },
    /// Nothing was read and a run failed.
    Failed { failure: CatalogPageFailure },
}

/// One listing page's replay-length runs.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaReplayLengthRuns {
    /// The requested broadcasts' channel and slot IDs, in request order.
    pub slots: Vec<super::AbemaSlotKey>,
    /// The next run's broadcasts, by request index: the unread suffix.
    pub pending: Vec<i32>,
    /// Lengths read so far.
    pub found: Vec<AbemaReplayLengthRead>,
    /// Runs made.
    pub runs: i32,
    /// `Some` once the runs have ended.
    pub result: Option<AbemaReplayLengthRunsResult>,
}

/// What one run reported, or why the host could not make it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum AbemaReplayLengthRunEvent {
    /// The run's lengths, by index into that run's `pending` (increasing),
    /// and how many broadcasts at its end it left unread.
    Read {
        lengths: Vec<AbemaReplayLengthRead>,
        unread: i32,
    },
    /// The run failed, or was not made: `TEMPORARY` when the caller cancelled,
    /// `ACCESS_REQUIRED` when the listing changed.
    Failed { failure: CatalogPageFailure },
}

/// The replay-length runs of listed broadcasts (Android's
/// `AbemaSeriesChildrenCatalog.replayLengths`, #672): 1 to 20 distinct ABEMA
/// broadcasts (`slot`, `BROADCAST`, `channelId/slotId`). `None` refuses the
/// input (`INVALID_INPUT`). The first run reads every broadcast.
#[export]
pub fn abema_replay_length_runs_start(
    resources: Vec<CatalogResourceKey>,
) -> Option<AbemaReplayLengthRuns> {
    if resources.is_empty() || resources.len() > REPLAY_LENGTH_REQUEST_SIZE {
        return None;
    }
    if resources
        .iter()
        .enumerate()
        .any(|(at, resource)| resources[..at].contains(resource))
    {
        return None;
    }
    let slots = resources
        .iter()
        .map(|resource| {
            slot(resource).map(|(channel_id, slot_id)| super::AbemaSlotKey {
                channel_id,
                slot_id,
            })
        })
        .collect::<Option<Vec<_>>>()?;
    Some(AbemaReplayLengthRuns {
        pending: (0..slots.len() as i32).collect(),
        slots,
        found: Vec::new(),
        runs: 0,
        result: None,
    })
}

/// The runs after one more: a run reads what its time limit allows and
/// leaves an unread suffix for the next, for at most three runs. Lengths
/// already read are kept even when a later run fails; only a failure with
/// nothing read fails the request. A run's answer naming a broadcast out of
/// order or in its unread suffix, a length outside 1 second to a week or an
/// unread count beyond the run is a `TEMPORARY` failure. Ended runs are
/// returned unchanged.
#[export]
pub fn abema_replay_length_runs_apply(
    runs: AbemaReplayLengthRuns,
    event: AbemaReplayLengthRunEvent,
) -> AbemaReplayLengthRuns {
    if runs.result.is_some() {
        return runs;
    }
    let mut runs = runs;
    let failure = match event {
        AbemaReplayLengthRunEvent::Failed { failure } => Some(failure),
        AbemaReplayLengthRunEvent::Read { lengths, unread } => {
            let asked = runs.pending.len() as i64;
            let read = asked - i64::from(unread);
            let ordered = lengths.iter().enumerate().all(|(at, length)| {
                (0..read).contains(&i64::from(length.index))
                    && (at == 0 || lengths[at - 1].index < length.index)
                    && (1..=MAX_DURATION_SECONDS).contains(&length.seconds)
            });
            if !(0..=asked).contains(&i64::from(unread)) || !ordered {
                Some(CatalogPageFailure::Temporary)
            } else {
                runs.found
                    .extend(lengths.iter().map(|length| AbemaReplayLengthRead {
                        index: runs.pending[length.index as usize],
                        seconds: length.seconds,
                    }));
                runs.found.sort_by_key(|length| length.index);
                runs.pending = runs.pending.split_off(read as usize);
                runs.runs += 1;
                None
            }
        }
    };
    let done =
        failure.is_some() || runs.pending.is_empty() || runs.runs >= ABEMA_REPLAY_LENGTH_RUNS;
    if done {
        runs.result = Some(match failure {
            Some(failure) if runs.found.is_empty() => {
                AbemaReplayLengthRunsResult::Failed { failure }
            }
            _ => AbemaReplayLengthRunsResult::Lengths {
                lengths: runs.found.clone(),
            },
        });
        runs.pending.clear();
    }
    runs
}

/// What an ABEMA search hit of `kind` with `identity` is listed as (Android's
/// `abemaSearchResource`): an episode is a `VIDEO`, a series or season a
/// `COLLECTION`, a slot or live event a `BROADCAST`. A slot's identity is
/// `channelId/slotId` (each at most 64 characters), a season's
/// `seriesId/seasonId` and any other a series-like ID (each at most 128).
/// `None` refuses the hit.
#[export]
pub fn abema_search_intent(kind: String, identity: String) -> Option<AbemaIntent> {
    let key = |kind: &str, intent: &str| CatalogResourceKey {
        provider: ABEMA.to_owned(),
        kind: kind.to_owned(),
        identity: identity.clone(),
        intent: intent.to_owned(),
    };
    match kind.as_str() {
        "episode" | "series" => valid_id(&identity, SERIES_ID).then_some(if kind == "episode" {
            AbemaIntent::Video
        } else {
            AbemaIntent::Collection
        }),
        "season" => {
            abema_series_parent(key("season", "COLLECTION")).map(|_| AbemaIntent::Collection)
        }
        "slot" => slot(&key("slot", "BROADCAST")).map(|_| AbemaIntent::Broadcast),
        "live_event" => valid_id(&identity, SERIES_ID).then_some(AbemaIntent::Broadcast),
        _ => None,
    }
}

/// Where an Add by link lookup goes.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaLookupRoute {
    /// The public link's own entry, without a metadata request.
    Local,
    /// The channel catalog's lookup.
    Metadata,
    /// Neither a public link nor a channel ID.
    Invalid,
}

/// Where an ABEMA Add by link lookup of `input` goes (Android's
/// `AbemaLocalImportCatalog.lookup`). `imported_channel` is whether the
/// public link read from `input` names a channel, `None` when `input` is not
/// a public link. A link that is not a channel's, or any link while the
/// channel lookup is unavailable, is the link's own entry; a channel link
/// or a bare channel ID ([`crate::abema_channel_lookup_id`]) asks the channel
/// catalog; anything else is invalid.
#[export]
pub fn abema_lookup_route(
    input: String,
    imported_channel: Option<bool>,
    metadata_available: bool,
) -> AbemaLookupRoute {
    match imported_channel {
        Some(false) => AbemaLookupRoute::Local,
        Some(true) if !metadata_available => AbemaLookupRoute::Local,
        Some(true) => AbemaLookupRoute::Metadata,
        None if super::abema_channel_lookup_id(input, None).is_some() => AbemaLookupRoute::Metadata,
        None => AbemaLookupRoute::Invalid,
    }
}

/// The most of an answer to `operation` a host reads, in bytes, as
/// Android's metadata runtime and the app's guest read them: the timetable
/// 16 MiB (#1981); a series structure 256 KiB; an episode group's sections, the
/// guest, its profile and the media token 64 KiB; the region check 4 KiB;
/// any other metadata or setup answer 512 KiB. `None` for the account's
/// email, device authorization and one-time password requests, which the
/// account limits bound (`abema_account_bytes`).
#[export]
pub fn abema_response_bytes(operation: AbemaRequestOperation) -> Option<i32> {
    use AbemaRequestOperation as Operation;
    const KIB: i32 = 1024;
    match operation {
        Operation::Timetable => Some(16 * KIB * KIB),
        Operation::SeriesStructure => Some(256 * KIB),
        Operation::SeriesSections
        | Operation::Guest
        | Operation::Profile
        | Operation::MediaToken => Some(64 * KIB),
        Operation::RegionCheck => Some(4 * KIB),
        Operation::Program
        | Operation::PlaybackResources
        | Operation::Channels
        | Operation::Slot
        | Operation::SeriesContents
        | Operation::RegionPage
        | Operation::Search => Some(512 * KIB),
        Operation::Email
        | Operation::DeviceAuthorization
        | Operation::DeviceToken
        | Operation::OneTimePasswordLogin => None,
    }
}
