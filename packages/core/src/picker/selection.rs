//! Resolving the feeds to playable streams, episode resolution, the reason a
//! selection cannot play and whether Watch is allowed.

use crate::{CatalogResourceKey, PlaybackKind, export, twitch_id_valid};

use super::{PickerAssignments, PickerSlot, PickerStream, StreamAvailability};

/// A provider instance as the picker sees it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PickerInstance {
    pub id: String,
    /// Its service's provider id (`abema`, `twitch`).
    pub provider: String,
    /// Whether the instance has a route chosen for playback.
    pub route_chosen: bool,
}

/// What the host can play. A path the host lacks refuses its streams as
/// unsupported; collections offer episode choice only when the host can
/// list their episodes.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct PickerCapabilities {
    /// Choosing a collection's episodes (Android: API 28 and an episode
    /// lister).
    pub collection_episodes: bool,
    pub abema_episodes: bool,
    pub abema_channels: bool,
    pub abema_slots: bool,
}

/// How a playable stream plays: the provider path its identity selects.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PickerPlayback {
    /// An ABEMA episode (`episode`, video), a replay.
    AbemaEpisode,
    /// An ABEMA channel (`channel`, channel), live.
    AbemaChannel,
    /// An exact ABEMA broadcast (`slot`, `<channel>/<slot>`), a replay; a
    /// currently airing one may still open live.
    AbemaSlot,
    /// A Twitch video (`video`), a replay.
    TwitchVideo,
    /// A Twitch broadcaster (`broadcaster`, its numeric user id), live.
    TwitchBroadcaster,
}

impl PickerPlayback {
    fn provider(self) -> &'static str {
        match self {
            Self::AbemaEpisode | Self::AbemaChannel | Self::AbemaSlot => ABEMA,
            Self::TwitchVideo | Self::TwitchBroadcaster => TWITCH,
        }
    }

    fn kind(self) -> PlaybackKind {
        match self {
            Self::AbemaChannel | Self::TwitchBroadcaster => PlaybackKind::Live,
            Self::AbemaEpisode | Self::AbemaSlot | Self::TwitchVideo => PlaybackKind::Replay,
        }
    }
}

/// Whether a playback path plays live or a replay, as [`PickerFeed::kind`]:
/// a channel or broadcaster is live; an episode, an exact broadcast (slot)
/// and a video are replays (#1497). Hosts keep a feed's replay position and
/// its recovery's live flag by this kind, never by the resource's intent.
#[export]
pub fn picker_playback_kind(playback: PickerPlayback) -> PlaybackKind {
    playback.kind()
}

/// The provider a playback path plays through, as its service's provider id
/// (`abema`, `twitch`): hosts map a feed to their service by it.
#[export]
pub fn picker_playback_provider(playback: PickerPlayback) -> String {
    playback.provider().to_owned()
}

/// The playback path of a feed playing `resource`, or `None` when no feed
/// could: as [`picker_playback`], and for an episode chosen under
/// `collection`, only an ABEMA episode or broadcast under a collection that
/// lists episodes ([`picker_collection_episodes`]). Hosts check a feed they
/// rebuild (a saved selection, a recovery checkpoint) by it.
#[export]
pub fn picker_feed_playback(
    resource: CatalogResourceKey,
    collection: Option<CatalogResourceKey>,
) -> Option<PickerPlayback> {
    let playback = picker_playback(resource)?;
    match collection {
        None => Some(playback),
        Some(collection) => (episode_playback(playback) && picker_collection_episodes(collection))
            .then_some(playback),
    }
}

/// Whether a collection's chosen child plays: an ABEMA episode or broadcast.
fn episode_playback(playback: PickerPlayback) -> bool {
    matches!(
        playback,
        PickerPlayback::AbemaEpisode | PickerPlayback::AbemaSlot
    )
}

/// One playable feed.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PickerFeed {
    /// The index of its stream in the streams passed in.
    pub stream: i32,
    /// What plays: the stream's own identity, or a collection's chosen
    /// episode.
    pub resource: CatalogResourceKey,
    pub playback: PickerPlayback,
    pub kind: PlaybackKind,
    /// For a chosen episode, its collection (the stream's identity) and the
    /// episode's title.
    pub collection: Option<CatalogResourceKey>,
    pub episode_title: Option<String>,
}

/// Why a selection cannot play.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PickerSelectionFailure {
    /// Both feeds are empty.
    MissingChoice,
    /// A feed's stream was removed (or is no longer unique).
    StaleItem,
    /// A feed's provider instance was removed (or is no longer unique).
    StaleInstance,
    /// A stream does not belong to its instance's provider.
    ProviderMismatch,
    /// The instance has no route chosen.
    RouteRequired,
    /// The stream is known to be unavailable now (upcoming, expired,
    /// unavailable, or offline other than a Twitch broadcaster).
    Unavailable,
    /// A collection without episode choice.
    Collection,
    /// A collection with episode choice but no episode of it chosen.
    EpisodeRequired,
    /// The host cannot play this stream.
    Unsupported,
}

/// A selection: its playable feeds, or why it cannot play.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(clippy::large_enum_variant)]
pub enum PickerSelection {
    /// At least one feed is set, and every set feed plays.
    Ready {
        a: Option<PickerFeed>,
        b: Option<PickerFeed>,
    },
    /// The first failing feed's (A before B) first failing rule.
    Failed { reason: PickerSelectionFailure },
}

const ABEMA: &str = "abema";
const TWITCH: &str = "twitch";

/// `[A-Za-z0-9][A-Za-z0-9_-]{0,max-1}`.
fn abema_id(value: &str, max: usize) -> bool {
    let bytes = value.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= max
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_' || *byte == b'-')
}

fn abema_channel_id(value: &str) -> bool {
    abema_id(value, 64)
}

fn abema_series_id(value: &str) -> bool {
    abema_id(value, 128)
}

/// A canonical Twitch catalog id of at most `max` digits.
fn twitch_id(value: &str, max: usize) -> bool {
    value.len() <= max && twitch_id_valid(value)
}

fn two_parts(identity: &str, part: fn(&str) -> bool) -> bool {
    let mut parts = identity.split('/');
    matches!(
        (parts.next(), parts.next(), parts.next()),
        (Some(first), Some(second), None) if part(first) && part(second)
    )
}

fn is(resource: &CatalogResourceKey, provider: &str, kind: &str, intent: &str) -> bool {
    resource.provider == provider && resource.kind == kind && resource.intent == intent
}

/// The provider path a configured stream's identity plays through, or `None`
/// when no path plays it. Syntax only: the provider still checks the item.
#[export]
pub fn picker_playback(resource: CatalogResourceKey) -> Option<PickerPlayback> {
    let identity = resource.identity.as_str();
    if is(&resource, ABEMA, "episode", "VIDEO") && abema_series_id(identity) {
        Some(PickerPlayback::AbemaEpisode)
    } else if is(&resource, ABEMA, "channel", "CHANNEL") && abema_channel_id(identity) {
        Some(PickerPlayback::AbemaChannel)
    } else if is(&resource, ABEMA, "slot", "BROADCAST")
        && (3..=129).contains(&identity.len())
        && two_parts(identity, abema_channel_id)
    {
        Some(PickerPlayback::AbemaSlot)
    } else if is(&resource, TWITCH, "video", "VIDEO") && twitch_id(identity, 20) {
        Some(PickerPlayback::TwitchVideo)
    } else if is(&resource, TWITCH, "broadcaster", "CHANNEL") && twitch_id(identity, 32) {
        Some(PickerPlayback::TwitchBroadcaster)
    } else {
        None
    }
}

/// Whether a configured collection lists episodes to choose from: an ABEMA
/// series or exact season (`<series>/<season>`). The collection itself never
/// plays.
#[export]
pub fn picker_collection_episodes(resource: CatalogResourceKey) -> bool {
    resource.provider == ABEMA
        && resource.intent == "COLLECTION"
        && (resource.kind == "series" && abema_series_id(&resource.identity)
            || resource.kind == "season" && two_parts(&resource.identity, abema_series_id))
}

fn feed(
    slot: &PickerSlot,
    streams: &[PickerStream],
    instances: &[PickerInstance],
    capabilities: PickerCapabilities,
) -> Result<PickerFeed, PickerSelectionFailure> {
    use PickerSelectionFailure as Failure;
    let (index, stream) = slot.choice.resolve(streams).ok_or(Failure::StaleItem)?;
    let mut owners = instances
        .iter()
        .filter(|instance| instance.id == slot.choice.instance);
    let instance = match (owners.next(), owners.next()) {
        (Some(instance), None) => instance,
        _ => return Err(Failure::StaleInstance),
    };
    let resource = &stream.resource;
    if resource.provider != instance.provider {
        return Err(Failure::ProviderMismatch);
    }
    let collection = resource.intent == "COLLECTION";
    if collection
        && !(capabilities.collection_episodes && picker_collection_episodes(resource.clone()))
    {
        return Err(Failure::Collection);
    }
    let playback = picker_playback(resource.clone());
    let unavailable = match stream.availability {
        StreamAvailability::Upcoming
        | StreamAvailability::Expired
        | StreamAvailability::Unavailable => true,
        StreamAvailability::Offline => playback != Some(PickerPlayback::TwitchBroadcaster),
        StreamAvailability::Unknown | StreamAvailability::Live | StreamAvailability::Available => {
            false
        }
    };
    if unavailable {
        return Err(Failure::Unavailable);
    }
    if !instance.route_chosen {
        return Err(Failure::RouteRequired);
    }
    let (resource, playback, episode) = if collection {
        if !capabilities.abema_episodes {
            return Err(Failure::Unsupported);
        }
        if instance.provider != ABEMA {
            return Err(Failure::ProviderMismatch);
        }
        // Episode resolution: only an ABEMA episode or broadcast chosen under
        // this very collection plays; the collection itself never does.
        let (episode, playback) = slot
            .episode
            .as_ref()
            .filter(|episode| episode.collection == *resource)
            .and_then(|episode| {
                let playback = picker_playback(episode.episode.clone())?;
                episode_playback(playback).then_some((episode, playback))
            })
            .ok_or(Failure::EpisodeRequired)?;
        if playback == PickerPlayback::AbemaSlot && !capabilities.abema_slots {
            return Err(Failure::Unsupported);
        }
        (episode.episode.clone(), playback, Some(episode))
    } else {
        let playback = playback.ok_or(Failure::Unsupported)?;
        let allowed = match playback {
            PickerPlayback::AbemaEpisode => capabilities.abema_episodes,
            PickerPlayback::AbemaChannel => capabilities.abema_channels,
            PickerPlayback::AbemaSlot => capabilities.abema_slots,
            PickerPlayback::TwitchVideo | PickerPlayback::TwitchBroadcaster => true,
        };
        if !allowed {
            return Err(Failure::Unsupported);
        }
        (resource.clone(), playback, None)
    };
    if playback.provider() != instance.provider {
        return Err(Failure::ProviderMismatch);
    }
    Ok(PickerFeed {
        stream: i32::try_from(index).unwrap_or(i32::MAX),
        resource,
        playback,
        kind: playback.kind(),
        collection: episode.map(|episode| episode.collection.clone()),
        episode_title: episode.map(|episode| episode.title.clone()),
    })
}

/// Resolve the feeds to playable streams, validating only the feeds that are
/// set. A selection never opens a route or session and never replaces a
/// missing or failing feed: one failing feed fails the selection.
///
/// Each feed's checks, in order: its stream exists once under its instance
/// (`StaleItem`); its instance exists once (`StaleInstance`); the stream
/// belongs to the instance's provider (`ProviderMismatch`); a collection
/// offers episode choice (`Collection`); the stream is not known to be
/// unavailable (`Unavailable`; an offline Twitch broadcaster may go live);
/// the instance has a route (`RouteRequired`); then the stream's identity
/// selects a provider path the host has (`Unsupported`). A collection plays
/// its chosen ABEMA episode or broadcast (`EpisodeRequired` without one).
#[export]
pub fn picker_selection(
    assignments: PickerAssignments,
    streams: Vec<PickerStream>,
    instances: Vec<PickerInstance>,
    capabilities: PickerCapabilities,
) -> PickerSelection {
    if assignments.a.is_none() && assignments.b.is_none() {
        return PickerSelection::Failed {
            reason: PickerSelectionFailure::MissingChoice,
        };
    }
    let resolve = |slot: &Option<PickerSlot>| {
        slot.as_ref()
            .map(|slot| feed(slot, &streams, &instances, capabilities))
            .transpose()
    };
    match (resolve(&assignments.a), resolve(&assignments.b)) {
        (Ok(a), Ok(b)) => PickerSelection::Ready { a, b },
        (Err(reason), _) | (_, Err(reason)) => PickerSelection::Failed { reason },
    }
}

/// What the picker shows below its feeds, and whether Watch is enabled.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct PickerStatus {
    /// Watch is enabled.
    pub watch: bool,
    /// The selection's failure, shown once the setup was first read.
    pub selection: Option<PickerSelectionFailure>,
    /// The setup could not be read: playback waits for it.
    pub setup_unread: bool,
}

/// The picker's status. `failure` is [`picker_selection`]'s (`None` when
/// ready); `setup_loaded` is false until the saved setup is first read;
/// `setup_ready` that it was read successfully; `playback_available` that
/// nothing else (such as a starting viewer) holds playback.
#[export]
pub fn picker_status(
    failure: Option<PickerSelectionFailure>,
    setup_loaded: bool,
    setup_ready: bool,
    playback_available: bool,
) -> PickerStatus {
    PickerStatus {
        watch: failure.is_none() && setup_ready && playback_available,
        selection: failure.filter(|_| setup_loaded),
        setup_unread: setup_loaded && !setup_ready,
    }
}
