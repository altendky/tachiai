//! Android's playback bootstrap (`native-bootstrap.js`, #1300): the page
//! only fetches and runs the provider's own modules; Kotlin reads each
//! answer here and hands the page what it needs to continue. The rules are
//! the shared ones in `source.rs` (the web reads the same answers with
//! [`crate::abema_live_channel`], [`crate::abema_region`],
//! [`crate::abema_slot_plan`] and [`crate::abema_replay_eligibility`]);
//! these reads keep Android's finer refusals, which name the page's closed
//! phases, and hand back the provider objects its modules take.
//!
//! A refusal carries nothing from the body. The objects returned are the
//! answer's own values, serialized so that the page's bounded JSON reader
//! gives back the same value.

use super::replay_length::{form_bytes, json, replay_manifest};
use super::reply::{self, Reach};
use super::source::{
    self, ANSWER, AbemaSlotAccess, Owner, SlotRead, configured_channel, usable_playlist,
};
use super::{AbemaReplayDelivery, AbemaTimelineKind, abema_timeline_prefix};
use crate::export;
use crate::provider::strict::Strict;

/// The media token answer, in bytes.
const TOKEN_ANSWER: Reach = reply::reach(64 * 1024);
/// The historical (unconfigured) channel list, in bytes.
const FIXED_CHANNELS: Reach = reply::reach(1024 * 1024);
/// The longest media token and selected source, in UTF-16 units.
const MAX_TOKEN_UNITS: usize = 8192;
const MAX_SOURCE_UNITS: usize = 2048;

/// Why Android's bootstrap refuses an answer: its failure category and the
/// phase the page reports. Nothing from the body.
#[export(error)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaBootstrapReadError {
    /// Not bounded strict JSON, or not the answer's envelope or identity:
    /// `RESPONSE_VALIDATION_REFUSED`, in the page's current phase.
    Validation,
    /// Refused by a rule without a phase of its own: `UNKNOWN`, in the
    /// page's current phase.
    Refused,
    /// `REPLAY_FREE`: not this program, not labelled free, or DRM status.
    ReplayFree,
    /// `REPLAY_WINDOW`: the free (or the sample's content) window closed.
    ReplayWindow,
    /// `REPLAY_RENTAL`.
    ReplayRental,
    /// `REPLAY_PRECEDENCE`.
    ReplayPrecedence,
    /// `REPLAY_DEVICE`.
    ReplayDevice,
    /// `REPLAY_TRIAL`.
    ReplayTrial,
    /// `REPLAY_PARTNER`.
    ReplayPartner,
    /// `REPLAY_EXTERNAL_CONTENT`.
    ReplayExternalContent,
    /// `REPLAY_EXTERNAL_PROVIDER`.
    ReplayExternalProvider,
    /// `REPLAY_AUTHORITIES`.
    ReplayAuthorities,
    /// `REPLAY_TERMS`.
    ReplayTerms,
    /// `SLOT_FREE`: no Chase, catch-up or Free catch-up flag for this viewer.
    SlotFree,
    /// `SLOT_RESTRICTIONS`: paused, DRM-marked, paid or region refused.
    SlotRestrictions,
    /// `SLOT_WINDOW`: no claimed Chase authority or the window closed.
    SlotWindow,
    /// `SOURCE`: the slot's advertised playlists are unusable.
    SlotSource,
    /// `TIMER_EXPIRED`: a continuous run's Premium lapsed before a slot
    /// that is not played live could use it.
    PremiumLapsed,
    /// `CHANNEL_ENVELOPE_REFUSED` (in the diagnostic channel mode).
    ChannelEnvelope,
    /// `CHANNEL_SELECTION_REFUSED` (in the diagnostic channel mode).
    ChannelSelection,
    /// `CHANNEL_UNAVAILABLE`, in every mode: ABEMA is not opening the
    /// channel for viewing.
    ChannelUnavailable,
    /// `CHANNEL_PLAYLIST_REFUSED` (in the diagnostic channel mode).
    ChannelPlaylist,
    /// `CHANNEL_DRM_REFUSED` (in the diagnostic channel mode).
    ChannelDrm,
    /// `CHANNEL_ALTERNATE_REFUSED` (in the diagnostic channel mode).
    ChannelAlternate,
}

/// `GET /v1/media/token` (secret): the answer's `token`, 1 to 8,192
/// printable ASCII characters (`!` to `~`), the rule the replay-length read
/// (`reveal_abema_media_token`) and the
/// browser's player packet apply to the same token (#1373). Not bounded JSON is
/// [`AbemaBootstrapReadError::Validation`]; anything else
/// [`AbemaBootstrapReadError::Refused`].
#[export]
pub fn reveal_abema_bootstrap_media_token(
    body_text: String,
) -> Result<String, AbemaBootstrapReadError> {
    let root =
        reply::parse(&body_text, TOKEN_ANSWER).map_err(|_| AbemaBootstrapReadError::Validation)?;
    reply::string(reply::record(Some(&root)).and_then(|root| root.get("token")))
        .filter(|token| {
            (1..=MAX_TOKEN_UNITS).contains(&token.len())
                && token.bytes().all(|byte| (0x21..=0x7e).contains(&byte))
        })
        .map(str::to_owned)
        .ok_or(AbemaBootstrapReadError::Refused)
}

/// The region page as Android's bootstrap reads it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaBootstrapRegion {
    /// Whether the provider asks for its CDN check before playback.
    pub status: bool,
    /// The CDN check to make when `status` asks for it.
    pub cdn_url: String,
    /// The region object, re-serialized, for the modern channel context's
    /// `window.__CLIENT_REGION__`.
    pub object_json: String,
}

/// The public region page, by [`crate::abema_region`]'s rules. A page
/// without exactly one readable region object is
/// [`AbemaBootstrapReadError::Validation`]; ABEMA's sorry page or a region
/// that does not allow playback [`AbemaBootstrapReadError::Refused`].
#[export]
pub fn abema_bootstrap_region(
    page_text: String,
) -> Result<AbemaBootstrapRegion, AbemaBootstrapReadError> {
    let region = source::region(&page_text).map_err(|refusal| refusal.bootstrap)?;
    Ok(AbemaBootstrapRegion {
        status: region.status,
        cdn_url: region.cdn_url.to_owned(),
        object_json: region.object.to_owned(),
    })
}

/// `GET /v1/channels`, returning the selected channel's object for the
/// provider's selector (and, in the modern context, its channel model).
///
/// A configured channel follows [`crate::abema_live_channel`]'s rules, each
/// refusal naming its diagnostic phase; `open` asks for
/// `viewingOpened: true` (the modern channel context does not). The
/// historical sample (`configured` false, a list of up to 1 MiB) needs only
/// one object with the ID among the listed items, open for viewing, with a
/// string DASH playlist and, if its `status` states `drm`, a boolean.
#[export]
pub fn abema_bootstrap_channel(
    body_text: String,
    channel_id: String,
    configured: bool,
    open: bool,
) -> Result<String, AbemaBootstrapReadError> {
    let reach = if configured { ANSWER } else { FIXED_CHANNELS };
    let root = reply::parse(&body_text, reach).map_err(|_| AbemaBootstrapReadError::Validation)?;
    let channel = if configured {
        configured_channel(&root, &channel_id, open).map_err(|refusal| refusal.bootstrap)?
    } else {
        fixed_channel(&root, &channel_id, open)?
    };
    Ok(text(channel))
}

/// The historical sample's channel, as the page's
/// `metadata.channels?.filter(channel => channel.id === channelId)` and its
/// following checks read it.
fn fixed_channel<'a>(
    root: &'a Strict,
    channel_id: &str,
    open: bool,
) -> Result<&'a Strict, AbemaBootstrapReadError> {
    let refused = AbemaBootstrapReadError::Refused;
    let channels = root
        .get("channels")
        .and_then(Strict::as_array)
        .ok_or(refused)?;
    if channels
        .iter()
        .any(|channel| matches!(channel, Strict::Null))
    {
        return Err(refused);
    }
    let mut matching = channels.iter().filter(|channel| {
        channel.is_object() && reply::string(channel.get("id")) == Some(channel_id)
    });
    let channel = match (matching.next(), matching.next()) {
        (Some(channel), None) => channel,
        _ => return Err(refused),
    };
    if open && !reply::is_true(channel.get("viewingOpened")) {
        return Err(AbemaBootstrapReadError::ChannelUnavailable);
    }
    let playback = reply::record(channel.get("playback"));
    let drm = reply::record(channel.get("status")).and_then(|status| status.get("drm"));
    if reply::string(playback.and_then(|playback| playback.get("dash"))).is_none()
        || drm.is_some_and(|drm| !matches!(drm, Strict::Bool(_)))
    {
        return Err(refused);
    }
    Ok(channel)
}

/// What a broadcast slot plays, as Android's bootstrap reads it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum AbemaBootstrapSlot {
    /// The slot has not started: the page reports `SLOT_NOT_STARTED` with
    /// its start.
    NotStarted { start_ms: i64 },
    /// The slot is airing and plays its live channel.
    Linear,
    /// Catch-up of the slot's own advertised playlist object until
    /// `expires_at_ms`, with its timeline thumbnails when it names them.
    CatchUp {
        playlists_json: String,
        expires_at_ms: i64,
        timeline_prefix: Option<String>,
    },
    /// Chase play of the airing slot's advertised playlist object until
    /// `expires_at_ms` (also bounded by the account's Chase authority).
    Chase {
        playlists_json: String,
        expires_at_ms: i64,
    },
    /// The slot's playback resource until `expires_at_ms` (its end, while
    /// `airing` as its channel), for a host that plays the provider
    /// gateway's streams and not the advertised playlists (#1563).
    Resource {
        arin: String,
        airing: bool,
        expires_at_ms: i64,
        timeline_prefix: Option<String>,
    },
}

/// `GET /v1/media/slots/{slotId}?include=payperview`, by
/// [`crate::abema_slot_plan`]'s rules (`chase_authority_ids` are the
/// account's unexpired Chase authorities, `None` without one;
/// `premium_lapsed` that a continuous run's Premium has expired, which
/// refuses only a slot not played live), each refusal naming its phase:
/// another slot's answer is
/// [`AbemaBootstrapReadError::Validation`] and malformed times
/// [`AbemaBootstrapReadError::Refused`].
#[export]
pub fn abema_bootstrap_slot(
    body_text: String,
    channel_id: String,
    slot_id: String,
    access: AbemaSlotAccess,
    chase_authority_ids: Option<Vec<String>>,
    premium_lapsed: bool,
    now_ms: i64,
) -> Result<AbemaBootstrapSlot, AbemaBootstrapReadError> {
    abema_bootstrap_delivery_slot(
        vec![AbemaReplayDelivery::DashCustomClearKey],
        body_text,
        format!("{channel_id}/{slot_id}"),
        access,
        chase_authority_ids,
        premium_lapsed,
        now_ms,
    )
}

/// [`abema_bootstrap_slot`] of `slot_identity` (`channel/slot`) for a host's
/// `playable` deliveries (#1563): the same rules in the same order, and only
/// the source depends on them. A host that plays DASH gets the advertised
/// playlists (or the live channel); one that plays only raw-key HLS gets
/// [`AbemaBootstrapSlot::Resource`], or
/// [`AbemaBootstrapReadError::SlotSource`] without a usable `arin`.
#[export]
pub fn abema_bootstrap_delivery_slot(
    playable: Vec<AbemaReplayDelivery>,
    body_text: String,
    slot_identity: String,
    access: AbemaSlotAccess,
    chase_authority_ids: Option<Vec<String>>,
    premium_lapsed: bool,
    now_ms: i64,
) -> Result<AbemaBootstrapSlot, AbemaBootstrapReadError> {
    let root = reply::parse(&body_text, ANSWER).map_err(|_| AbemaBootstrapReadError::Validation)?;
    let (channel_id, slot_id) = slot_identity
        .split_once('/')
        .ok_or(AbemaBootstrapReadError::Validation)?;
    let read = source::slot_plan(
        &root,
        channel_id,
        slot_id,
        access,
        chase_authority_ids.as_deref(),
        premium_lapsed,
        now_ms,
        &playable,
    )
    .map_err(|refusal| refusal.bootstrap)?;
    Ok(match read {
        SlotRead::NotStarted { start_ms } => AbemaBootstrapSlot::NotStarted { start_ms },
        SlotRead::Linear => AbemaBootstrapSlot::Linear,
        SlotRead::CatchUp {
            slot,
            advertised,
            expires_at_ms,
            ..
        } => AbemaBootstrapSlot::CatchUp {
            playlists_json: text(advertised),
            expires_at_ms,
            timeline_prefix: timeline(slot, AbemaTimelineKind::Slot, slot_id),
        },
        SlotRead::Chase {
            advertised,
            expires_at_ms,
            ..
        } => AbemaBootstrapSlot::Chase {
            playlists_json: text(advertised),
            expires_at_ms,
        },
        SlotRead::Resource {
            slot,
            arin,
            airing,
            expires_at_ms,
        } => AbemaBootstrapSlot::Resource {
            arin: arin.to_owned(),
            airing,
            expires_at_ms,
            timeline_prefix: if airing {
                None
            } else {
                timeline(slot, AbemaTimelineKind::Slot, slot_id)
            },
        },
    })
}

/// A replay program, as Android's bootstrap reads it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaBootstrapProgram {
    /// The provider's playback resource name.
    pub arin: String,
    /// When the earliest stated window closes.
    pub expires_at_ms: i64,
    /// The program's timeline thumbnails, when it names them.
    pub timeline_prefix: Option<String>,
}

/// `GET /v1/video/programs/{episodeId}`, by
/// [`crate::abema_replay_eligibility`]'s rules, each refusal naming its
/// `REPLAY_*` phase; a malformed `arin` is
/// [`AbemaBootstrapReadError::Refused`].
#[export]
pub fn abema_bootstrap_program(
    body_text: String,
    episode_id: String,
    configured: bool,
    now_ms: i64,
) -> Result<AbemaBootstrapProgram, AbemaBootstrapReadError> {
    let program =
        reply::parse(&body_text, ANSWER).map_err(|_| AbemaBootstrapReadError::Validation)?;
    let eligibility = source::replay_eligibility(&program, &episode_id, configured, now_ms)
        .map_err(|refusal| refusal.bootstrap)?;
    Ok(AbemaBootstrapProgram {
        arin: eligibility.arin,
        expires_at_ms: eligibility.expires_at_ms,
        timeline_prefix: timeline(&program, AbemaTimelineKind::Program, &episode_id),
    })
}

/// The item's `timelineThumbComponent`: a PNG component whose `urlPrefix`
/// passes [`abema_timeline_prefix`]. Anything else is no thumbnails.
fn timeline(item: &Strict, kind: AbemaTimelineKind, id: &str) -> Option<String> {
    let component = reply::record(item.get("timelineThumbComponent"))?;
    if reply::string(component.get("extension")) != Some("png") {
        return None;
    }
    let prefix = reply::string(component.get("urlPrefix"))?;
    abema_timeline_prefix(Some(prefix.to_owned()), kind, id.to_owned())
}

fn text(value: &Strict) -> String {
    let mut out = String::new();
    json(value, &mut out);
    out
}

/// A configured replay's selected source, as the bootstrap checks it
/// before its license: at most 2,048 UTF-16 units, `https://` on a host
/// without port or user information, no fragment, a path without escapes
/// or dot segments that ends `.mpd` and names `episode_id` as a segment or
/// a segment's start before `.`, and exactly one `t`, the media token once
/// decoded as `URLSearchParams` decodes it. The host is the later media
/// policy's. Only the form a WHATWG URL keeps unchanged passes.
#[export]
pub fn abema_bootstrap_episode_source(
    url: String,
    episode_id: String,
    media_token: String,
) -> bool {
    abema_bootstrap_delivery_episode_source(
        AbemaReplayDelivery::DashCustomClearKey,
        url,
        episode_id,
        media_token,
    )
}

/// [`abema_bootstrap_episode_source`] for a `delivery`: the path ends in
/// its manifest file, `.mpd` for DASH or `.m3u8` for HLS (#1563).
#[export]
pub fn abema_bootstrap_delivery_episode_source(
    delivery: AbemaReplayDelivery,
    url: String,
    episode_id: String,
    media_token: String,
) -> bool {
    let manifest = delivery.manifest();
    let Some(parts) = whatwg_stable(&url) else {
        return false;
    };
    let path = parts.path;
    let named = path.match_indices(episode_id.as_str()).any(|(at, _)| {
        (at == 0 || path.as_bytes()[at - 1] == b'/')
            && matches!(
                path.as_bytes().get(at + episode_id.len()),
                None | Some(b'/' | b'.')
            )
    });
    let tokens: Vec<String> = search_params(parts.query)
        .into_iter()
        .filter(|(name, _)| name == "t")
        .map(|(_, value)| value)
        .collect();
    !episode_id.is_empty()
        && path.ends_with(manifest)
        && named
        && !path.contains('%')
        && tokens.len() == 1
        && tokens[0] == media_token
}

/// A configured channel's (or an airing slot's) selected source, as the
/// bootstrap checks it before its license: the channel's own usable
/// playlist form (as [`crate::abema_live_channel`] reads one) whose query
/// is only `t` (the media token once decoded), `enc=clear`, `dt` (`pc_chrome`
/// or `pc_unknown`), `ut=1`, optionally `sw=0` and, in the modern context
/// with a device type ID, `dtid` equal to `device_type_id`; each pair once,
/// with a value.
#[export]
pub fn abema_bootstrap_channel_source(
    url: String,
    channel_id: String,
    media_token: String,
    modern: bool,
    device_type_id: Option<String>,
) -> bool {
    if !usable_playlist(&url, &Owner::Channel(&channel_id)) {
        return false;
    }
    let Some(parts) = whatwg_stable(&url) else {
        return false;
    };
    let device = if modern { device_type_id } else { None };
    let mut allowed = vec!["t", "enc", "dt", "ut", "sw"];
    if device.is_some() {
        allowed.push("dtid");
    }
    let raw = parts.query.unwrap_or("");
    // A query the URL parser would escape is longer once serialized.
    if !raw
        .bytes()
        .all(|byte| byte.is_ascii_graphic() && !b"\"<>'".contains(&byte))
    {
        return false;
    }
    let pairs_fine = raw.split('&').all(|pair| {
        pair.split_once('=')
            .is_some_and(|(name, value)| allowed.contains(&name) && !value.is_empty())
    });
    let params = search_params(parts.query);
    let get = |name: &str| {
        params
            .iter()
            .find(|(seen, _)| seen == name)
            .map(|(_, value)| value.as_str())
    };
    let distinct = params
        .iter()
        .enumerate()
        .all(|(at, (name, _))| params[..at].iter().all(|(seen, _)| seen != name));
    pairs_fine
        && distinct
        && params
            .iter()
            .all(|(name, _)| allowed.contains(&name.as_str()))
        && get("t") == Some(media_token.as_str())
        && get("enc") == Some("clear")
        && get("ut") == Some("1")
        && matches!(get("dt"), Some("pc_chrome" | "pc_unknown"))
        && (!modern || get("dtid") == device.as_deref())
        && get("sw").is_none_or(|sw| sw == "0")
}

/// A broadcast slot's selected catch-up or Chase source, as the bootstrap
/// checks it before its license: the slot's usable playlist form with only
/// `t` (the media token), `enc=clear`, `dt`, `ut=1`, `ccf=0` and optionally
/// `sw=0`, as [`crate::abema_replay_length_manifest`] reads a slot's
/// selected manifest.
#[export]
pub fn abema_bootstrap_slot_source(url: String, slot_id: String, media_token: String) -> bool {
    replay_manifest(&url, &slot_id, Some(&media_token))
}

/// A URL's parts, in a form a WHATWG `URL` keeps unchanged.
struct Parts<'a> {
    path: &'a str,
    query: Option<&'a str>,
}

/// `https://`, a lowercase host of letters, digits, `.` and `-` (no port or
/// user information), a path of printable ASCII the URL parser does not
/// escape (no `"#<>?\`{}` or `\`) without `.` or `..` segments, an
/// optional query and at most an empty fragment; at most 2,048 UTF-16
/// units without control characters or spaces.
fn whatwg_stable(url: &str) -> Option<Parts<'_>> {
    if !(1..=MAX_SOURCE_UNITS).contains(&url.encode_utf16().count())
        || url
            .chars()
            .any(|character| character <= ' ' || character == '\\' || character == '\u{7f}')
    {
        return None;
    }
    let rest = url.strip_prefix("https://")?;
    let rest = match rest.split_once('#') {
        Some((rest, "")) => rest,
        Some(_) => return None,
        None => rest,
    };
    let (target, query) = match rest.split_once('?') {
        Some((target, query)) => (target, Some(query)),
        None => (rest, None),
    };
    let at = target.find('/')?;
    let (host, path) = target.split_at(at);
    let host_fine = !host.is_empty()
        && host.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || b".-".contains(&byte)
        });
    let path_fine = path
        .bytes()
        .all(|byte| byte.is_ascii_graphic() && !b"\"#<>?`{}".contains(&byte))
        && !path
            .split('/')
            .any(|segment| segment == "." || segment == "..");
    (host_fine && path_fine).then_some(Parts { path, query })
}

/// `URLSearchParams`' pairs: empty sequences skipped, each split at its
/// first `=`, `+` a space, escapes decoded and the bytes read as UTF-8 with
/// replacement.
fn search_params(query: Option<&str>) -> Vec<(String, String)> {
    let decode = |text: &str| String::from_utf8_lossy(&form_bytes(text)).into_owned();
    query
        .unwrap_or("")
        .split('&')
        .filter(|pair| !pair.is_empty())
        .map(|pair| {
            let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
            (decode(name), decode(value))
        })
        .collect()
}
