//! The picker's live status for live channels (#1223): a Twitch channel
//! shows whether it is live now, never its saved availability.
//!
//! One rule decides when to check, the same on every platform (user
//! decision, 2026-12-06): hosts report what happened (the setup was read,
//! the picker came to the front or left it, Watch started or ended) and
//! the picker checks whenever it becomes visible: shown while Watch is
//! neither starting nor playing (paused included). It then checks every
//! channel without a current result. A setup read while it is visible
//! checks only channels it has not shown yet (its first read, or one just
//! added). Leaving the picker abandons the checks still running.
//!
//! Each live channel starts as `Checking` and becomes `Live` or `Offline`
//! from a fresh result, or `Unknown` when its check fails. A result counts
//! only for a running check that asked for it, so a late answer of an older
//! or abandoned check never replaces a newer one or the viewer's. Live and
//! offline results are current for a minute. The state is held for the app
//! session only and is never saved.
//!
//! Hosts read each instance's broadcasters with
//! [`crate::twitch_live_batches`] and [`crate::twitch_live_ids_step`],
//! resolving any login aliases with their exact user lookup first, and send
//! the answers back as events.

use crate::{CatalogPageFailure, CatalogResourceKey, export, twitch_id_valid, twitch_login_valid};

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

/// A check still running: its answers count.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PickerLiveCheck {
    pub instance: String,
    pub check: i64,
}

/// The picker's live statuses. A new state has none, no setup, and a picker
/// not shown and not watching.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash, Default)]
pub struct PickerLiveState {
    pub entries: Vec<PickerLiveEntry>,
    /// The last check or viewer result's number.
    pub sequence: i64,
    /// The configured streams last read.
    pub streams: Vec<PickerStream>,
    /// The picker is in front: its screen is current and the app or tab is
    /// in the foreground.
    pub shown: bool,
    /// Watch is starting or playing, paused included.
    pub watching: bool,
    pub running: Vec<PickerLiveCheck>,
}

impl PickerLiveState {
    fn visible(&self) -> bool {
        self.shown && !self.watching
    }
}

/// The picker is visible, so its checks may read: shown, and Watch neither
/// starting nor playing.
#[export]
pub fn picker_live_visible(state: PickerLiveState) -> bool {
    state.visible()
}

/// How the viewer's live lookup of a broadcaster ended.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PickerLiveLookup {
    /// It found the broadcaster's live stream.
    Found,
    Failed {
        failure: CatalogPageFailure,
    },
}

/// Whether the viewer's lookup found the broadcaster live, for its
/// [`PickerLiveEvent::Viewer`] (Android's `PickerLiveStatusTracker.reporting`):
/// a found stream is live; not found is a channel that is not live, or no
/// such broadcaster; any other failure says nothing.
#[export]
pub fn picker_live_lookup(lookup: PickerLiveLookup) -> Option<bool> {
    match lookup {
        PickerLiveLookup::Found => Some(true),
        PickerLiveLookup::Failed {
            failure: CatalogPageFailure::NotFound,
        } => Some(false),
        PickerLiveLookup::Failed { .. } => None,
    }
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
    /// The configured streams were read. Each Twitch channel (a
    /// broadcaster, or a login alias) that is not known to be unavailable
    /// takes a live status; other streams keep their saved label. Streams
    /// no longer listed are forgotten. While the picker is visible, a
    /// channel it has not shown yet is checked now; otherwise it waits,
    /// checking, until the picker becomes visible.
    Setup {
        streams: Vec<PickerStream>,
        now_ms: i64,
    },
    /// The picker came to the front (its screen, with the app or tab in the
    /// foreground), or left it.
    Shown { shown: bool, now_ms: i64 },
    /// Watch started (starting or playing, paused included) or ended.
    Watch { active: bool, now_ms: i64 },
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

fn target(stream: &PickerStream) -> Option<Target> {
    let resource = &stream.resource;
    if resource.provider != TWITCH
        || resource.intent != "CHANNEL"
        || stream.availability == StreamAvailability::Unavailable
    {
        return None;
    }
    match resource.kind.as_str() {
        "broadcaster" if twitch_id_valid(&resource.identity) => {
            Some(Target::Broadcaster(resource.identity.clone()))
        }
        "channel" if twitch_login_valid(&resource.identity) => {
            Some(Target::Login(resource.identity.clone()))
        }
        _ => None,
    }
}

/// A check of its own is running, or a live or offline result is less than
/// a minute old.
fn current(state: &PickerLiveState, entry: &PickerLiveEntry, now_ms: i64) -> bool {
    match entry.status {
        PickerLiveStatus::Checking => running(state, &entry.instance, entry.sequence),
        PickerLiveStatus::Unknown => false,
        PickerLiveStatus::Live | PickerLiveStatus::Offline => now_ms
            .checked_sub(entry.at_ms)
            .is_some_and(|age| (0..CURRENT_MS).contains(&age)),
    }
}

fn running(state: &PickerLiveState, instance: &str, check: i64) -> bool {
    state
        .running
        .iter()
        .any(|held| held.instance == instance && held.check == check)
}

/// Which channels a pass over the streams checks again.
#[derive(PartialEq)]
enum Pass {
    /// The picker became visible: every one without a current result.
    Visible,
    /// The setup was read while visible: only ones not shown yet.
    Setup,
    /// The setup was read while not visible: none.
    Waiting,
}

fn push_once(values: &mut Vec<String>, value: &str) {
    if !values.iter().any(|held| held == value) {
        values.push(value.to_owned());
    }
}

fn pass(
    state: &mut PickerLiveState,
    pass: Pass,
    now_ms: i64,
    requests: &mut Vec<PickerLiveRequest>,
) {
    let check = state.sequence + 1;
    let mut entries = Vec::new();
    let mut asked: Vec<PickerLiveRequest> = Vec::new();
    for stream in state.streams.clone() {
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
            .filter(|entry| pass != Pass::Visible || current(state, entry, now_ms))
        {
            entries.push(kept.clone());
            continue;
        }
        if pass == Pass::Waiting {
            // Shown as checking until the picker is visible; no check owns it.
            let broadcaster = match target {
                Target::Broadcaster(id) => Some(id),
                Target::Login(_) => None,
            };
            entries.push(PickerLiveEntry {
                stream: stream.id,
                instance: stream.instance,
                resource: stream.resource,
                status: PickerLiveStatus::Checking,
                broadcaster,
                sequence: 0,
                at_ms: now_ms,
            });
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
    if !asked.is_empty() {
        state.sequence = check;
        state
            .running
            .extend(asked.iter().map(|request| PickerLiveCheck {
                instance: request.instance.clone(),
                check,
            }));
    }
    requests.extend(asked);
}

/// Sets whether the picker is shown or watching: becoming visible checks;
/// leaving it abandons the checks still running.
fn visibility(
    state: &mut PickerLiveState,
    change: impl FnOnce(&mut PickerLiveState),
    now_ms: i64,
    requests: &mut Vec<PickerLiveRequest>,
) {
    let before = state.visible();
    change(state);
    match (before, state.visible()) {
        (false, true) => pass(state, Pass::Visible, now_ms, requests),
        (true, false) => state.running.clear(),
        _ => {}
    }
}

/// The entries `check` of `instance` left checking; none once it is no
/// longer running.
fn checking<'a>(
    state: &'a mut PickerLiveState,
    instance: &'a str,
    check: i64,
) -> impl Iterator<Item = &'a mut PickerLiveEntry> + 'a {
    let live = running(state, instance, check);
    state.entries.iter_mut().filter(move |entry| {
        live && entry.instance == instance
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
            PickerLiveEvent::Setup { streams, now_ms } => {
                state.streams = streams;
                let kind = if state.visible() {
                    Pass::Setup
                } else {
                    Pass::Waiting
                };
                pass(&mut state, kind, now_ms, &mut requests);
            }
            PickerLiveEvent::Shown { shown, now_ms } => {
                visibility(
                    &mut state,
                    |state| state.shown = shown,
                    now_ms,
                    &mut requests,
                );
            }
            PickerLiveEvent::Watch { active, now_ms } => {
                visibility(
                    &mut state,
                    |state| state.watching = active,
                    now_ms,
                    &mut requests,
                );
            }
            PickerLiveEvent::Resolved {
                instance,
                check,
                login,
                id,
            } => {
                let id = id.filter(|id| twitch_id_valid(id));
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
                state
                    .running
                    .retain(|held| held.instance != instance || held.check != check);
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
                    || !twitch_id_valid(&resource.identity)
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
