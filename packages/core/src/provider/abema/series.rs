//! A series' episodes from ABEMA's content-list chain (#622): the series
//! structure, an episode group's sections and one page of its contents, as
//! Android's metadata runtime reads them (`metadata-runtime.js`
//! `parseSeriesStructure`, `parseSeriesSections`, `parseSeriesContents`).
//!
//! Hosts request the URLs [`crate::abema_request_url`] builds and pass each
//! 200 body, in the order [`abema_series_chain_step`] gives. Only public
//! identities, titles, lengths and names come out.

use super::reply::{self, Reach};
use super::{AbemaResponseError, valid_id};
use crate::export;
use crate::provider::strict::Strict;

const INVALID: AbemaResponseError = AbemaResponseError::InvalidResponse;

/// The runtime's reach for the structure and contents.
const STRUCTURE: Reach = Reach {
    bytes: 256 * 1024,
    depth: 24,
    values: 50_000,
    items: 1000,
};
const SECTIONS: Reach = reply::reach(64 * 1024);
const CONTENTS: Reach = Reach {
    bytes: 512 * 1024,
    depth: 24,
    values: 50_000,
    items: 1000,
};
const MAX_SEASONS: usize = 64;
const MAX_GROUPS: usize = 16;
const MAX_SECTIONS: usize = 16;
const MAX_SECTION_TYPES: usize = 16;
const MAX_VIEWING_TYPES: usize = 4;
/// Rows on one provider page: a full page means there may be more.
const PAGE: usize = 20;
/// The longest listed length, in seconds (a week).
const MAX_SECONDS: i64 = 604_800;

/// A season or episode group ID: a series-like ID starting with its series'
/// ID and `_` (observed as `{seriesId}_s{n}` and `{seriesId}_eg{n}`).
pub(super) fn child(series_id: &str, value: &str) -> bool {
    valid_id(value, 128)
        && value.len() > series_id.len() + 1
        && value.starts_with(series_id)
        && value.as_bytes()[series_id.len()] == b'_'
}

/// An episode group of the chosen season.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaSeriesGroup {
    pub id: String,
    /// The group's name, trimmed: 1 to 64 UTF-16 units.
    pub name: String,
}

/// The season a series page lists, and its episode groups.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaSeriesStructure {
    /// `None` when the series has no season (and then no groups).
    pub season_id: Option<String>,
    /// The season's name, trimmed, when it has one.
    pub season_name: Option<String>,
    /// The season's groups in the provider's order.
    pub groups: Vec<AbemaSeriesGroup>,
    /// The requested group, else the season's first.
    pub group_id: Option<String>,
}

struct Season {
    id: String,
    name: Option<String>,
    groups: Vec<AbemaSeriesGroup>,
}

/// `GET contentlist/series/{seriesId}`: the season to list, chosen as the
/// requested one, else the one holding the requested group (exactly one
/// must), else the first with groups, else the first; and its groups.
///
/// The answer's `id` is the series. Seasons (at most 64) and each one's
/// groups (at most 16) are objects with unique IDs bound to the series;
/// absent lists are empty. Group names are 1 to 64 UTF-16 units and season
/// names, when not absent or empty, 1 to 160, each without a control or
/// format character and returned trimmed. A requested season or group that
/// is not there refuses the answer.
#[export]
pub fn abema_series_structure(
    body_text: String,
    series_id: String,
    season_id: Option<String>,
    group_id: Option<String>,
) -> Result<AbemaSeriesStructure, AbemaResponseError> {
    let root = reply::parse(&body_text, STRUCTURE)?;
    if !root.is_object() || reply::string(root.get("id")) != Some(series_id.as_str()) {
        return Err(INVALID);
    }
    let mut seasons: Vec<Season> = Vec::new();
    for season in reply::repeated(&root, "seasons", MAX_SEASONS)? {
        let id = reply::string(season.get("id"))
            .filter(|id| season.is_object() && child(&series_id, id))
            .ok_or(INVALID)?;
        if seasons.iter().any(|seen| seen.id == id) {
            return Err(INVALID);
        }
        let mut groups: Vec<AbemaSeriesGroup> = Vec::new();
        for group in reply::repeated(season, "episodeGroups", MAX_GROUPS)? {
            let group_id = reply::string(group.get("id"))
                .filter(|id| group.is_object() && child(&series_id, id))
                .ok_or(INVALID)?;
            if groups.iter().any(|seen| seen.id == group_id) {
                return Err(INVALID);
            }
            groups.push(AbemaSeriesGroup {
                id: group_id.to_owned(),
                name: reply::safe_text(group.get("name"), 64).ok_or(INVALID)?,
            });
        }
        let name = match season.get("name") {
            None => None,
            Some(Strict::String(name)) if name.is_empty() => None,
            name => Some(reply::safe_text(name, 160).ok_or(INVALID)?),
        };
        seasons.push(Season {
            id: id.to_owned(),
            name,
            groups,
        });
    }
    let holds = |season: &&Season, group: &str| season.groups.iter().any(|item| item.id == group);
    let chosen = match (&season_id, &group_id) {
        (Some(season_id), _) => seasons.iter().find(|season| season.id == *season_id),
        (None, Some(group)) => {
            let mut holding = seasons.iter().filter(|season| holds(season, group));
            match (holding.next(), holding.next()) {
                (Some(season), None) => Some(season),
                _ => None,
            }
        }
        (None, None) => seasons
            .iter()
            .find(|season| !season.groups.is_empty())
            .or(seasons.first()),
    };
    let Some(season) = chosen else {
        if season_id.is_some() || group_id.is_some() {
            return Err(INVALID);
        }
        return Ok(AbemaSeriesStructure {
            season_id: None,
            season_name: None,
            groups: Vec::new(),
            group_id: None,
        });
    };
    if group_id
        .as_deref()
        .is_some_and(|group| !holds(&season, group))
    {
        return Err(INVALID);
    }
    Ok(AbemaSeriesStructure {
        season_id: Some(season.id.clone()),
        season_name: season.name.clone(),
        groups: season.groups.clone(),
        group_id: group_id.or_else(|| season.groups.first().map(|group| group.id.clone())),
    })
}

/// `GET contentlist/episodeGroups/{groupId}/sections`: every section's
/// viewing types in first-seen order. At most 16 sections of at most 16
/// types each, every type a safe integer from 1 to 99, and at most four
/// distinct.
#[export]
pub fn abema_series_sections(body_text: String) -> Result<Vec<i32>, AbemaResponseError> {
    let root = reply::parse(&body_text, SECTIONS)?;
    if !root.is_object() {
        return Err(INVALID);
    }
    let mut types: Vec<i32> = Vec::new();
    for section in reply::repeated(&root, "sections", MAX_SECTIONS)? {
        if !section.is_object() {
            return Err(INVALID);
        }
        for kind in reply::repeated(section, "viewingTypes", MAX_SECTION_TYPES)? {
            let kind = reply::safe_integer(Some(kind))
                .filter(|kind| (1..=99).contains(kind))
                .ok_or(INVALID)? as i32;
            if !types.contains(&kind) {
                types.push(kind);
            }
        }
    }
    if types.len() > MAX_VIEWING_TYPES {
        return Err(INVALID);
    }
    Ok(types)
}

/// What a listed row is.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaSeriesContentKind {
    /// An on-demand episode (type 1).
    Episode,
    /// A broadcast slot (type 3).
    Slot,
}

/// One listed row.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaSeriesContent {
    pub kind: AbemaSeriesContentKind,
    /// The episode's ID (at most 128 characters) or the slot's (64).
    pub id: String,
    /// A slot's channel.
    pub channel_id: Option<String>,
    /// The episode's title, trimmed: 1 to 160 UTF-16 units.
    pub title: String,
    /// The length to show, in seconds: the stated duration, else a slot's
    /// span, when 1 second to a week.
    pub duration_seconds: Option<i64>,
}

/// One page of an episode group's contents.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaSeriesContents {
    pub items: Vec<AbemaSeriesContent>,
    /// The provider's page was full (20 rows), so another may follow.
    pub more: bool,
}

/// `GET contentlist/episodeGroups/{groupId}/contents`: on-demand episodes
/// (type 1) and broadcast slots (type 3) in the provider's order; live
/// events and other types are skipped. At most 20 rows, each an object with
/// its ID, an `episode` object with the title and, for a slot, a `slot`
/// object naming its channel. A row repeated (same kind and identity)
/// refuses the page.
#[export]
pub fn abema_series_contents(body_text: String) -> Result<AbemaSeriesContents, AbemaResponseError> {
    let root = reply::parse(&body_text, CONTENTS)?;
    if !root.is_object() {
        return Err(INVALID);
    }
    let rows = reply::repeated(&root, "episodeGroupContents", PAGE)?;
    let mut items: Vec<AbemaSeriesContent> = Vec::new();
    for row in rows {
        if !row.is_object() {
            return Err(INVALID);
        }
        let kind = if reply::is_number(row.get("type"), 1.0) {
            AbemaSeriesContentKind::Episode
        } else if reply::is_number(row.get("type"), 3.0) {
            AbemaSeriesContentKind::Slot
        } else {
            continue;
        };
        let slot_row = kind == AbemaSeriesContentKind::Slot;
        let id = reply::id(row.get("id"), if slot_row { 64 } else { 128 }).ok_or(INVALID)?;
        let episode = reply::record(row.get("episode")).ok_or(INVALID)?;
        let slot = if slot_row {
            Some(reply::record(row.get("slot")).ok_or(INVALID)?)
        } else {
            None
        };
        let channel_id = match slot {
            Some(slot) => Some(reply::id(slot.get("channelId"), 64).ok_or(INVALID)?),
            None => None,
        };
        if items.iter().any(|item| {
            item.kind == kind && item.id == id && item.channel_id.as_deref() == channel_id
        }) {
            return Err(INVALID);
        }
        let within = |seconds: &i64| (1..=MAX_SECONDS).contains(seconds);
        let duration = reply::record(row.get("info"))
            .and_then(|info| reply::safe_integer(info.get("duration")))
            .filter(within);
        let span = slot
            .and_then(|slot| {
                let start = reply::safe_integer(slot.get("startAt"))?;
                let end = reply::safe_integer(slot.get("endAt"))?;
                Some(end - start)
            })
            .filter(within);
        items.push(AbemaSeriesContent {
            kind,
            id: id.to_owned(),
            channel_id: channel_id.map(str::to_owned),
            title: reply::safe_text(episode.get("title"), 160).ok_or(INVALID)?,
            duration_seconds: duration.or(span),
        });
    }
    Ok(AbemaSeriesContents {
        items,
        more: rows.len() == PAGE,
    })
}

/// A series page's reads so far: the season and group (the request's, or the
/// structure's once read), the viewing types (a continuation's, or the
/// sections' once read; `None` until known) and whether the structure has
/// been read.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaSeriesChain {
    pub season_id: Option<String>,
    pub group_id: Option<String>,
    pub viewing_types: Option<Vec<i32>>,
    pub structure_read: bool,
}

/// The series chain's next read.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum AbemaSeriesChainStep {
    /// Read the series structure.
    Structure,
    /// Read the group's sections for its viewing types.
    Sections { season_id: String, group_id: String },
    /// Read one page of the group's contents.
    Contents {
        season_id: String,
        group_id: String,
        viewing_types: Vec<i32>,
    },
    /// Nothing more to read: the page has no contents.
    Page,
}

/// The next read in Android's series chain (`AbemaMetadataRuntimeCoordinator`
/// FETCH_SERIES): known viewing types go straight to the contents; otherwise
/// the structure, then the sections when it names a season and group. The
/// contents are read only with a season, a group and some viewing types.
#[export]
pub fn abema_series_chain_step(chain: AbemaSeriesChain) -> AbemaSeriesChainStep {
    let AbemaSeriesChain {
        season_id,
        group_id,
        viewing_types,
        structure_read,
    } = chain;
    let (Some(season_id), Some(group_id)) = (season_id, group_id) else {
        return match viewing_types {
            None if !structure_read => AbemaSeriesChainStep::Structure,
            _ => AbemaSeriesChainStep::Page,
        };
    };
    match viewing_types {
        None if !structure_read => AbemaSeriesChainStep::Structure,
        None => AbemaSeriesChainStep::Sections {
            season_id,
            group_id,
        },
        Some(types) if types.is_empty() => AbemaSeriesChainStep::Page,
        Some(viewing_types) => AbemaSeriesChainStep::Contents {
            season_id,
            group_id,
            viewing_types,
        },
    }
}
