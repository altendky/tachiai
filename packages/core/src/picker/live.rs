//! The picker's live status for live channels (#1223): a Twitch channel
//! shows whether it is live now, checked when the picker opens, never its
//! saved availability.
//!
//! Each shown live channel starts as `Checking` and becomes `Live` or
//! `Offline` from a fresh result, or `Unknown` when its check fails. A
//! result counts only for the check that asked for it, so a late answer of
//! an older check never replaces a newer one or the viewer's. Results are
//! current for a minute: opening the picker again within that time keeps
//! them, and later checks them again. The state is held for the app
//! session only and is never saved.
//!
//! Hosts read each instance's broadcasters with
//! [`crate::twitch_live_batches`] and [`crate::twitch_live_ids_step`],
//! resolving any login aliases with their exact user lookup first, and send
//! the answers back as events.

use crate::{CatalogResourceKey, export};

use super::{PickerStream, StreamAvailability};

/// How long a live or offline result stays current.
const CURRENT_MS: i64 = 60_000;

/// A live channel's status as the picker shows it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PickerLiveStatus {
    /// Its check has not answered yet.
    Checking,
    Live,
    Offline,
    /// Its check failed, or it could not be checked.
    Unknown,
}

/// One configured stream's live status.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PickerLiveEntry {
    pub stream: String,
    /// Its provider instance's id.
    pub instance: String,
    pub resource: CatalogResourceKey,
    pub status: PickerLiveStatus,
    /// The broadcaster checked: a broadcaster's own ID, or the ID a login
    /// alias resolved to; `None` while a login is not resolved.
    pub broadcaster: Option<String>,
    /// The check (or viewer result) that set `status`: the state's
    /// `sequence` then.
    pub sequence: i64,
    /// When `status` was set, in wall-clock milliseconds.
    pub at_ms: i64,
}

/// The picker's live statuses. A new state has none.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash, Default)]
pub struct PickerLiveState {
    pub entries: Vec<PickerLiveEntry>,
    /// The last check or viewer result's number.
    pub sequence: i64,
}

/// One instance's check: read whether `ids` are live, after resolving
/// `logins` to IDs with the exact user lookup. Each answer names `check`.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PickerLiveRequest {
    pub instance: String,
    pub check: i64,
    pub ids: Vec<String>,
    pub logins: Vec<String>,
}

/// One change to the picker's live statuses.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PickerLiveEvent {
    /// The picker is shown with these configured streams at `now_ms`. Each
    /// Twitch channel (a broadcaster, or a login alias) that is not known to
    /// be unavailable takes a live status; other streams keep their saved
    /// label. A live or offline result less than a minute old, or a check
    /// started less than a minute ago, is kept; every other is checked
    /// again. Streams no longer listed are forgotten.
    Opened {
        streams: Vec<PickerStream>,
        now_ms: i64,
    },
    /// A login alias of `check` resolved to the broadcaster `id`, or could
    /// not be resolved (`None`: no such user, or the lookup failed), which
    /// is unknown.
    Resolved {
        instance: String,
        check: i64,
        login: String,
        id: Option<String>,
    },
    /// One live read of `check` for `ids` answered: `live` are the ones
    /// live, or `None` when the read failed.
    Batch {
        instance: String,
        check: i64,
        ids: Vec<String>,
        live: Option<Vec<String>>,
        now_ms: i64,
    },
    /// The instance's `check` ended: anything it left checking is unknown.
    Ended { instance: String, check: i64 },
    /// The viewer found the broadcaster `resource` of `instance` live or not
    /// live. It updates every stream checking that broadcaster and outranks
    /// any check still running.
    Viewer {
        instance: String,
        resource: CatalogResourceKey,
        live: bool,
        now_ms: i64,
    },
}

/// The statuses after events, and the checks the host should run.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PickerLiveApplied {
    pub state: PickerLiveState,
    pub requests: Vec<PickerLiveRequest>,
}

const TWITCH: &str = "twitch";

/// What a stream's live status is checked by.
enum Target {
    Broadcaster(String),
    Login(String),
}

fn twitch_id(value: &str) -> bool {
    let bytes = value.as_bytes();
    (1..=32).contains(&bytes.len())
        && (b'1'..=b'9').contains(&bytes[0])
        && bytes.iter().all(u8::is_ascii_digit)
}

fn twitch_login(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
}

fn target(stream: &PickerStream) -> Option<Target> {
    let resource = &stream.resource;
    if resource.provider != TWITCH
        || resource.intent != "CHANNEL"
        || stream.availability == StreamAvailability::Unavailable
    {
        return None;
    }
    match resource.kind.as_str() {
        "broadcaster" if twitch_id(&resource.identity) => {
            Some(Target::Broadcaster(resource.identity.clone()))
        }
        "channel" if twitch_login(&resource.identity) => {
            Some(Target::Login(resource.identity.clone()))
        }
        _ => None,
    }
}

fn current(entry: &PickerLiveEntry, now_ms: i64) -> bool {
    entry.status != PickerLiveStatus::Unknown
        && now_ms
            .checked_sub(entry.at_ms)
            .is_some_and(|age| (0..CURRENT_MS).contains(&age))
}

fn push_once(values: &mut Vec<String>, value: &str) {
    if !values.iter().any(|held| held == value) {
        values.push(value.to_owned());
    }
}

fn opened(
    state: &mut PickerLiveState,
    streams: Vec<PickerStream>,
    now_ms: i64,
    requests: &mut Vec<PickerLiveRequest>,
) {
    state.sequence += 1;
    let check = state.sequence;
    let mut entries = Vec::new();
    let mut asked: Vec<PickerLiveRequest> = Vec::new();
    for stream in streams {
        let Some(target) = target(&stream) else {
            continue;
        };
        let same = |entry: &&PickerLiveEntry| {
            entry.stream == stream.id
                && entry.instance == stream.instance
                && entry.resource == stream.resource
        };
        if entries.iter().any(|entry| same(&entry)) {
            continue;
        }
        if let Some(kept) = state
            .entries
            .iter()
            .find(same)
            .filter(|entry| current(entry, now_ms))
        {
            entries.push(kept.clone());
            continue;
        }
        let index = match asked
            .iter()
            .position(|request| request.instance == stream.instance)
        {
            Some(index) => index,
            None => {
                asked.push(PickerLiveRequest {
                    instance: stream.instance.clone(),
                    check,
                    ids: Vec::new(),
                    logins: Vec::new(),
                });
                asked.len() - 1
            }
        };
        let broadcaster = match target {
            Target::Broadcaster(id) => {
                push_once(&mut asked[index].ids, &id);
                Some(id)
            }
            Target::Login(login) => {
                push_once(&mut asked[index].logins, &login);
                None
            }
        };
        entries.push(PickerLiveEntry {
            stream: stream.id,
            instance: stream.instance,
            resource: stream.resource,
            status: PickerLiveStatus::Checking,
            broadcaster,
            sequence: check,
            at_ms: now_ms,
        });
    }
    state.entries = entries;
    requests.extend(asked);
}

/// The entries `check` of `instance` left checking.
fn checking<'a>(
    state: &'a mut PickerLiveState,
    instance: &'a str,
    check: i64,
) -> impl Iterator<Item = &'a mut PickerLiveEntry> + 'a {
    state.entries.iter_mut().filter(move |entry| {
        entry.instance == instance
            && entry.sequence == check
            && entry.status == PickerLiveStatus::Checking
    })
}

/// Apply events in order to the live statuses (`None`: none yet), and
/// return them with the checks to run.
#[export]
pub fn picker_live_apply(
    state: Option<PickerLiveState>,
    events: Vec<PickerLiveEvent>,
) -> PickerLiveApplied {
    let mut state = state.unwrap_or_default();
    let mut requests = Vec::new();
    for event in events {
        match event {
            PickerLiveEvent::Opened { streams, now_ms } => {
                opened(&mut state, streams, now_ms, &mut requests);
            }
            PickerLiveEvent::Resolved {
                instance,
                check,
                login,
                id,
            } => {
                let id = id.filter(|id| twitch_id(id));
                for entry in checking(&mut state, &instance, check) {
                    if entry.broadcaster.is_none()
                        && entry.resource.kind == "channel"
                        && entry.resource.identity == login
                    {
                        match &id {
                            Some(id) => entry.broadcaster = Some(id.clone()),
                            None => entry.status = PickerLiveStatus::Unknown,
                        }
                    }
                }
            }
            PickerLiveEvent::Batch {
                instance,
                check,
                ids,
                live,
                now_ms,
            } => {
                for entry in checking(&mut state, &instance, check) {
                    let Some(id) = entry.broadcaster.as_ref().filter(|id| ids.contains(id)) else {
                        continue;
                    };
                    entry.status = match &live {
                        None => PickerLiveStatus::Unknown,
                        Some(live) if live.contains(id) => PickerLiveStatus::Live,
                        Some(_) => PickerLiveStatus::Offline,
                    };
                    entry.at_ms = now_ms;
                }
            }
            PickerLiveEvent::Ended { instance, check } => {
                for entry in checking(&mut state, &instance, check) {
                    entry.status = PickerLiveStatus::Unknown;
                }
            }
            PickerLiveEvent::Viewer {
                instance,
                resource,
                live,
                now_ms,
            } => {
                if resource.provider != TWITCH
                    || resource.kind != "broadcaster"
                    || resource.intent != "CHANNEL"
                    || !twitch_id(&resource.identity)
                {
                    continue;
                }
                let mut updated = false;
                let sequence = state.sequence + 1;
                for entry in state.entries.iter_mut().filter(|entry| {
                    entry.instance == instance
                        && entry.broadcaster.as_deref() == Some(resource.identity.as_str())
                }) {
                    entry.status = if live {
                        PickerLiveStatus::Live
                    } else {
                        PickerLiveStatus::Offline
                    };
                    entry.sequence = sequence;
                    entry.at_ms = now_ms;
                    updated = true;
                }
                if updated {
                    state.sequence = sequence;
                }
            }
        }
    }
    PickerLiveApplied { state, requests }
}
