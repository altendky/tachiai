//! What ABEMA's answers allow a source to play, read before any media or
//! license request: a configured live channel's advertised playlists, a
//! broadcast slot's plan, the public region page and a replay's free
//! window. Ported from Android's `native-bootstrap.js`
//! (`prepareChannelSource`, `prepareSlotSource`, `requireSlotRegion` and the
//! replay's eligibility), which the web app had copied.
//!
//! Hosts request the URLs [`crate::abema_request_url`] builds, pass each 200
//! body and the wall clock, and keep the selection, the account and the
//! later source, media and license checks. Results hold only the advertised
//! playlists, the provider's playback resource name and times; refusals
//! carry nothing from the body.

use super::reply::{self, Reach};
use super::{AbemaResponseError, abema_cdn_host, valid_id};
use crate::export;
use crate::provider::strict::Strict;

/// The runtime's reach for a program, channel list, slot or region object.
pub(super) const ANSWER: Reach = reply::reach(512 * 1024);
/// The region page, in bytes, and the region object within it, in UTF-16
/// units.
const REGION_PAGE_BYTES: usize = 512 * 1024;
const REGION_UNITS: usize = 8192;
const MAX_CHANNELS: usize = 500;
/// The longest advertised playlist, in UTF-16 units.
const MAX_PLAYLIST: usize = 2048;
/// Provider times are epoch seconds below this.
pub(super) const MAX_SECONDS: i64 = 100_000_000_000;
const MAX_TERMS: usize = 64;
const REGION_CDNS: [&str; 2] = [
    "https://ds-glb-linear-abematv.akamaized.net/region",
    "https://ds-linear-abematv.akamaized.net/region",
];
const REGION_ASSIGNMENT: &str = "window.__CLIENT_REGION__";

/// Why an ABEMA answer allows no source. It carries nothing from the body.
#[export(error)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaSourceRefusal {
    /// Malformed JSON, a missing or mistyped field, another content's
    /// answer, or an unusable playlist.
    InvalidResponse,
    /// Over a size, nesting or count limit.
    ResponseLimit,
    /// ABEMA is not opening the channel for viewing (Android's
    /// `CHANNEL_UNAVAILABLE`).
    ChannelClosed,
    /// The channel is DRM-protected or states its protection oddly
    /// (`CHANNEL_DRM_REFUSED`).
    ChannelDrm,
    /// The content is not free to this viewer, is paid, paused, region
    /// restricted or outside its window (Android's `REPLAY_*` and `SLOT_*`
    /// refusals).
    Ineligible,
}

impl From<AbemaResponseError> for AbemaSourceRefusal {
    fn from(error: AbemaResponseError) -> Self {
        match error {
            AbemaResponseError::InvalidResponse => AbemaSourceRefusal::InvalidResponse,
            AbemaResponseError::ResponseLimit => AbemaSourceRefusal::ResponseLimit,
        }
    }
}

const INVALID: AbemaSourceRefusal = AbemaSourceRefusal::InvalidResponse;
const INELIGIBLE: AbemaSourceRefusal = AbemaSourceRefusal::Ineligible;

/// An optional alternate playlist set.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaAlternatePlaylists {
    /// The alternate DASH playlist, when advertised.
    pub dash: Option<String>,
}

/// The playlists a channel or slot advertises, for the provider's selector.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaLivePlaylists {
    /// The content's own DASH playlist on the CDN family.
    pub dash: String,
    /// The advertised alternate (`yospace`), when present.
    pub yospace: Option<AbemaAlternatePlaylists>,
}

/// Which content a playlist must belong to.
pub(super) enum Owner<'a> {
    Channel(&'a str),
    Slot(&'a str),
}

/// No control character, space or `\` (and, for a slot, no `#`).
fn plain_playlist(value: &str, slot: bool) -> bool {
    !value
        .chars()
        .any(|character| character <= ' ' || character == '\\' || (slot && character == '#'))
}

/// Android's `usableChannelPlaylist` and `usableSlotPlaylist`, read from the
/// text: 1 to 2,048 UTF-16 units without control characters, spaces or `\`
/// (or, for a slot, `#`); `https://` and a CDN family host, lowercase, with
/// no port or user information; a path of `[A-Za-z0-9_./~$-]` without `.` or
/// `..` segments, ending `.mpd` and in the channel's `/channel/{id}/` or
/// naming the slot as a segment; any query; for a channel, at most an empty
/// fragment.
fn usable_playlist(value: &str, owner: &Owner) -> bool {
    let slot = matches!(owner, Owner::Slot(_));
    if !(1..=MAX_PLAYLIST).contains(&value.encode_utf16().count()) || !plain_playlist(value, slot) {
        return false;
    }
    let raw = value.split('?').next().unwrap_or_default();
    if raw.contains('%') || raw.split('/').any(|part| part == "." || part == "..") {
        return false;
    }
    let Some(rest) = value.strip_prefix("https://") else {
        return false;
    };
    let (rest, fragment) = match rest.split_once('#') {
        Some((rest, fragment)) => (rest, Some(fragment)),
        None => (rest, None),
    };
    if fragment.is_some_and(|fragment| !fragment.is_empty()) {
        return false;
    }
    let target = rest.split('?').next().unwrap_or_default();
    let Some(at) = target.find('/') else {
        return false;
    };
    let (host, path) = target.split_at(at);
    abema_cdn_host(host.to_owned())
        && path.ends_with(".mpd")
        && path
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_./~$-".contains(&byte))
        && match owner {
            Owner::Channel(id) => path
                .strip_prefix("/channel/")
                .and_then(|rest| rest.strip_prefix(id))
                .is_some_and(|rest| rest.starts_with('/')),
            Owner::Slot(id) => path.split('/').any(|segment| segment == *id),
        }
}

/// The advertised playlists: an object whose `dash` is usable for `owner`,
/// and an optional `yospace` object whose optional `dash` is a string of at
/// most 2,048 units without control characters, spaces or `\`.
pub(super) fn playlists(value: Option<&Strict>, owner: &Owner) -> Option<AbemaLivePlaylists> {
    let playlists = reply::record(value)?;
    let dash = reply::string(playlists.get("dash")).filter(|dash| usable_playlist(dash, owner))?;
    let yospace = match playlists.get("yospace") {
        None => None,
        Some(alternate) => {
            let alternate = reply::record(Some(alternate))?;
            let dash = match alternate.get("dash") {
                None => None,
                Some(Strict::String(dash))
                    if dash.encode_utf16().count() <= MAX_PLAYLIST
                        && plain_playlist(dash, false) =>
                {
                    Some(dash.clone())
                }
                Some(_) => return None,
            };
            Some(AbemaAlternatePlaylists { dash })
        }
    };
    Some(AbemaLivePlaylists {
        dash: dash.to_owned(),
        yospace,
    })
}

/// `GET /v1/channels` for a configured channel on the guest's legacy path:
/// at most 500 channel objects with IDs, exactly one of them `channel_id`,
/// open for viewing (`viewingOpened: true`), not DRM-protected, and
/// advertising its own DASH playlist (`/channel/{id}/…mpd`) and optionally
/// an alternate. A channel that is not open is
/// [`AbemaSourceRefusal::ChannelClosed`]; one whose `status` is not an
/// object, or whose `status.drm` is `true` or not a boolean, is
/// [`AbemaSourceRefusal::ChannelDrm`].
#[export]
pub fn abema_live_channel(
    body_text: String,
    channel_id: String,
) -> Result<AbemaLivePlaylists, AbemaSourceRefusal> {
    let root = reply::parse(&body_text, ANSWER)?;
    let channels = root
        .get("channels")
        .and_then(Strict::as_array)
        .filter(|channels| root.is_object() && channels.len() <= MAX_CHANNELS)
        .ok_or(INVALID)?;
    if !valid_id(&channel_id, 64)
        || channels
            .iter()
            .any(|channel| !channel.is_object() || reply::id(channel.get("id"), 64).is_none())
    {
        return Err(INVALID);
    }
    let mut matching = channels
        .iter()
        .filter(|channel| reply::string(channel.get("id")) == Some(channel_id.as_str()));
    let channel = match (matching.next(), matching.next()) {
        (Some(channel), None) => channel,
        _ => return Err(INVALID),
    };
    if !reply::is_true(channel.get("viewingOpened")) {
        return Err(AbemaSourceRefusal::ChannelClosed);
    }
    let playback = channel.get("playback");
    if reply::string(reply::record(playback).and_then(|playback| playback.get("dash"))).is_none() {
        return Err(INVALID);
    }
    let status = channel.get("status");
    let drm = reply::record(status).and_then(|status| status.get("drm"));
    if drm.is_some_and(|drm| !matches!(drm, Strict::Bool(_))) {
        return Err(AbemaSourceRefusal::ChannelDrm);
    }
    if (reply::given(status) && reply::record(status).is_none()) || reply::is_true(drm) {
        return Err(AbemaSourceRefusal::ChannelDrm);
    }
    playlists(playback, &Owner::Channel(&channel_id)).ok_or(INVALID)
}

/// Where the region page puts the viewer.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaRegion {
    /// Whether the provider asks for its CDN check before playback.
    pub status: bool,
    /// The CDN check to make when `status` asks for it: one of the two
    /// region URLs ([`crate::AbemaRequest::RegionCheck`]).
    pub cdn_url: String,
}

/// The object assigned to `window.__CLIENT_REGION__`, from its `{` up to
/// the matching `}` within 8,192 UTF-16 units, followed by `;`.
fn region_object(page: &str) -> Option<&str> {
    let mut starts = page
        .match_indices(REGION_ASSIGNMENT)
        .filter_map(|(at, name)| {
            let rest = page[at + name.len()..].trim_start_matches(reply::js_space);
            let rest = rest.strip_prefix('=')?;
            Some(page.len() - rest.trim_start_matches(reply::js_space).len())
        });
    let (start, None) = (starts.next()?, starts.next()) else {
        return None;
    };
    let object = &page[start..];
    if !object.starts_with('{') {
        return None;
    }
    let (mut quoted, mut escaped, mut depth, mut units) = (false, false, 0usize, 0usize);
    for (at, character) in object.char_indices() {
        if units >= REGION_UNITS {
            return None;
        }
        units += character.len_utf16();
        if quoted {
            if escaped {
                escaped = false;
            } else if character == '\\' {
                escaped = true;
            } else if character == '"' {
                quoted = false;
            }
        } else if character == '"' {
            quoted = true;
        } else if character == '{' {
            depth += 1;
        } else if character == '}' {
            depth -= 1;
            if depth == 0 {
                let end = at + 1;
                let after = object[end..].trim_start_matches(reply::js_space);
                return after.starts_with(';').then(|| &object[..end]);
            }
        }
    }
    None
}

/// The public region page (`https://abema.tv/now-on-air/abema-news`, read
/// as text and never run): not ABEMA's sorry page, with exactly one
/// `window.__CLIENT_REGION__` assignment of an object that allows viewing
/// (`isAllowed: true`) in Japan (`isoCountryCode: "JP"`) with no division
/// (`divisionCode: 0`), states `status` as a boolean, names one of the two
/// region CDN checks and has at most a 64-unit `timezone`. A returned
/// playlist, saved route or CDN answer is no evidence of region; only this
/// is.
#[export]
pub fn abema_region(page_text: String) -> Result<AbemaRegion, AbemaSourceRefusal> {
    if page_text.len() > REGION_PAGE_BYTES {
        return Err(AbemaSourceRefusal::ResponseLimit);
    }
    if page_text.contains("com-application-SorryPage") {
        return Err(INVALID);
    }
    let object = region_object(&page_text).ok_or(INVALID)?;
    let region = reply::parse(object, ANSWER)?;
    let cdn_url = reply::string(region.get("cdnURL"))
        .filter(|url| REGION_CDNS.contains(url))
        .ok_or(INVALID)?;
    let status = match region.get("status") {
        Some(Strict::Bool(status)) => *status,
        _ => return Err(INVALID),
    };
    let timezone = match region.get("timezone") {
        None => true,
        Some(Strict::String(zone)) => zone.encode_utf16().count() <= 64,
        Some(_) => false,
    };
    if !reply::is_true(region.get("isAllowed"))
        || reply::string(region.get("isoCountryCode")) != Some("JP")
        || !reply::is_number(region.get("divisionCode"), 0.0)
        || !timezone
    {
        return Err(INVALID);
    }
    Ok(AbemaRegion {
        status,
        cdn_url: cdn_url.to_owned(),
    })
}

/// What the viewer may use: Android's `continuousSlotPlayback` and its
/// Premium catch-up entitlement. A guest has continuous playback and no
/// Premium.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaSlotAccess {
    /// A slot airing now plays its live channel.
    pub continuous: bool,
    /// The viewer has Premium: catch-up beyond the Free window.
    pub premium: bool,
}

/// What a broadcast slot plays.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum AbemaSlotPlan {
    /// The slot has not started: wait for `start_ms`.
    NotStarted { start_ms: i64 },
    /// The slot is airing: play its live channel
    /// ([`abema_live_channel`]).
    Linear,
    /// Catch-up of the slot's own playlists until `expires_at_ms`.
    CatchUp {
        playlists: AbemaLivePlaylists,
        expires_at_ms: i64,
    },
    /// Chase play of the airing slot's own playlists until `expires_at_ms`
    /// (also bounded by the host's Chase authority).
    Chase {
        playlists: AbemaLivePlaylists,
        expires_at_ms: i64,
    },
}

/// Region policies a broadcast may be watched under.
fn region_allowed(value: Option<&Strict>) -> bool {
    match value {
        Some(Strict::String(policy)) => {
            policy == "BROADCAST_REGION_ALLOW_ALL" || policy == "BROADCAST_REGION_ALLOW_ONLY_JAPAN"
        }
        value => reply::is_number(value, 0.0) || reply::is_number(value, 1.0),
    }
}

/// Android's `boundedAuthorityIds`: 1 to 1,000 distinct IDs of 1 to 256
/// units, at most 65,536 in all.
fn authority_ids(value: Option<&Strict>) -> Option<Vec<&str>> {
    let items = value.and_then(Strict::as_array)?;
    let ids: Vec<&str> = items.iter().map(Strict::as_str).collect::<Option<_>>()?;
    let units: Vec<usize> = ids.iter().map(|id| id.encode_utf16().count()).collect();
    let distinct = ids
        .iter()
        .enumerate()
        .all(|(at, id)| !ids[..at].contains(id));
    ((1..=1000).contains(&ids.len())
        && units.iter().all(|units| (1..=256).contains(units))
        && units.iter().sum::<usize>() <= 65_536
        && distinct)
        .then_some(ids)
}

/// `GET /v1/media/slots/{slotId}?include=payperview` for `channel_id`'s
/// `slot_id` at wall time `now_ms`, as Android's `prepareSlotSource`:
///
/// - A slot (`startAt` before `endAt`, epoch seconds) that has not started
///   is [`AbemaSlotPlan::NotStarted`].
/// - An airing slot with continuous playback plays its channel, unless it is
///   paused, paid or its `linear` region policy refuses.
/// - Otherwise, an airing slot needs `chasePlay` and one of
///   `chase_authority_ids` (the account's unexpired Chase authorities; `None`
///   without one) among its own, and its Free (or, with Premium, full)
///   catch-up window still open; an ended slot needs `timeshift`, and
///   `timeshiftFree` without Premium, and its open window: the catch-up end,
///   and without Premium also the Free end when stated. Either refuses a
///   paused, DRM-marked or paid slot and a `timeshift` (and, for Chase,
///   `linear`) region policy that refuses.
/// - The plan's playlists are the slot's own (`playback`, or
///   `chasePlayback` for Chase): their DASH playlist names the slot.
///
/// Refusals by these rules are [`AbemaSourceRefusal::Ineligible`]; another
/// slot's answer, bad times or an unusable playlist are
/// [`AbemaSourceRefusal::InvalidResponse`].
#[export]
pub fn abema_slot_plan(
    body_text: String,
    channel_id: String,
    slot_id: String,
    access: AbemaSlotAccess,
    chase_authority_ids: Option<Vec<String>>,
    now_ms: i64,
) -> Result<AbemaSlotPlan, AbemaSourceRefusal> {
    let root = reply::parse(&body_text, ANSWER)?;
    if !valid_id(&channel_id, 64) || !valid_id(&slot_id, 64) || !root.is_object() {
        return Err(INVALID);
    }
    let slot = reply::record(root.get("slot")).ok_or(INVALID)?;
    if reply::string(slot.get("id")) != Some(slot_id.as_str())
        || reply::string(slot.get("channelId")) != Some(channel_id.as_str())
    {
        return Err(INVALID);
    }
    let seconds = |value: Option<&Strict>| {
        reply::safe_integer(value).filter(|seconds| (1..MAX_SECONDS).contains(seconds))
    };
    let future =
        |value: Option<&Strict>| seconds(value).is_some_and(|seconds| seconds * 1000 > now_ms);
    let (Some(start), Some(end)) = (seconds(slot.get("startAt")), seconds(slot.get("endAt")))
    else {
        return Err(INVALID);
    };
    if start >= end {
        return Err(INVALID);
    }
    if start * 1000 > now_ms {
        return Ok(AbemaSlotPlan::NotStarted {
            start_ms: start * 1000,
        });
    }
    let chase = now_ms < end * 1000;
    let flags = slot.get("flags");
    let paused = |flags: &Strict| {
        flags
            .get("paused")
            .is_some_and(|paused| !matches!(paused, Strict::Bool(false)))
    };
    let paid = reply::given(slot.get("payperview"))
        || reply::given(root.get("payperview"))
        || reply::given(root.get("payPerView"));
    let policies = reply::record(slot.get("broadcastRegionPolicies"));
    let policy = |name: &str| region_allowed(policies.and_then(|policies| policies.get(name)));
    if chase && access.continuous {
        let flags_refuse = flags.is_some_and(|flags| !flags.is_object() || paused(flags));
        if flags_refuse || paid || !policy("linear") {
            return Err(INELIGIBLE);
        }
        return Ok(AbemaSlotPlan::Linear);
    }
    let flags = reply::record(flags).ok_or(INELIGIBLE)?;
    let entitled = if chase {
        reply::is_true(flags.get("chasePlay"))
    } else {
        reply::is_true(flags.get("timeshift"))
            && (access.premium || reply::is_true(flags.get("timeshiftFree")))
    };
    if !entitled {
        return Err(INELIGIBLE);
    }
    let mark = slot.get("mark");
    let marked = mark.is_some_and(|mark| {
        !mark.is_object()
            || mark
                .get("drm")
                .is_some_and(|drm| !matches!(drm, Strict::Bool(false)))
    });
    if paused(flags) || marked || paid || !policy("timeshift") || (chase && !policy("linear")) {
        return Err(INELIGIBLE);
    }
    let timeshift_end = slot.get("timeshiftEndAt");
    let free_end = slot.get("timeshiftFreeEndAt");
    let expires_at_ms = if chase {
        let held = chase_authority_ids.as_deref().unwrap_or_default();
        let window = if access.premium {
            timeshift_end
        } else {
            free_end
        };
        let claimed = authority_ids(slot.get("chasePlayFeatureAuthorityIds"))
            .is_some_and(|ids| ids.iter().any(|id| held.iter().any(|held| held == id)));
        if !claimed || !future(window) {
            return Err(INELIGIBLE);
        }
        seconds(window).ok_or(INELIGIBLE)? * 1000
    } else {
        let free = !access.premium && free_end.is_some() && !reply::is_number(free_end, 0.0);
        if !future(timeshift_end) || (free && !future(free_end)) {
            return Err(INELIGIBLE);
        }
        let mut expiry = seconds(timeshift_end).ok_or(INELIGIBLE)?;
        if free {
            expiry = expiry.min(seconds(free_end).ok_or(INELIGIBLE)?);
        }
        expiry * 1000
    };
    let owner = Owner::Slot(&slot_id);
    let advertised = slot.get(if chase { "chasePlayback" } else { "playback" });
    let playlists = playlists(advertised, &owner).ok_or(INVALID)?;
    Ok(if chase {
        AbemaSlotPlan::Chase {
            playlists,
            expires_at_ms,
        }
    } else {
        AbemaSlotPlan::CatchUp {
            playlists,
            expires_at_ms,
        }
    })
}

/// A replay's free window and playback resource.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaReplayEligibility {
    /// The provider's playback resource name, for its playback resources
    /// request ([`crate::AbemaRequest::PlaybackResources`]).
    pub arin: String,
    /// When the earliest stated window closes.
    pub expires_at_ms: i64,
}

/// Every key one of `allowed`.
fn keys_within(object: &Strict, allowed: &[&str]) -> bool {
    object.keys().iter().all(|key| allowed.contains(key))
}

/// Android's `emptyStrings`: an object of only `fields` and `extras` whose
/// `fields` are absent or empty strings.
fn empty_strings(value: &Strict, fields: &[&str], extras: &[&str]) -> bool {
    value.is_object()
        && value
            .keys()
            .iter()
            .all(|key| fields.contains(key) || extras.contains(key))
        && fields.iter().all(|field| match value.get(field) {
            None => true,
            Some(Strict::String(text)) => text.is_empty(),
            Some(_) => false,
        })
}

/// `GET /v1/video/programs/{episodeId}` at wall time `now_ms`, as Android's
/// replay eligibility: deliberately narrower than the provider's own model.
///
/// The program is `episode_id`, labelled free (`label.free: true`), not
/// download-only DRM, with a free window (`freeEndAt`) still open and no
/// rental, precedence term, device restriction, enabled trial, partner
/// service or external provider identity, partner viewing authority, or
/// gambling mark; an external content link and texts are bounded. Every
/// stated term is an advertising on-demand term (type 3) still open. A
/// configured episode needs 1 to 64 terms of exactly `onDemandType` and
/// `endAt`; the fixed diagnostic sample (`configured` false) instead needs
/// its `endAt` still open. The window closes at the earliest of these ends.
/// Its `playback.arin` is 1 to 256 of `[A-Za-z0-9_:.~-]`, not `.` or `..`.
///
/// Times are epoch seconds. Refusals by these rules are
/// [`AbemaSourceRefusal::Ineligible`]; a malformed answer or `arin` is
/// [`AbemaSourceRefusal::InvalidResponse`].
#[export]
pub fn abema_replay_eligibility(
    body_text: String,
    episode_id: String,
    configured: bool,
    now_ms: i64,
) -> Result<AbemaReplayEligibility, AbemaSourceRefusal> {
    let program = reply::parse(&body_text, ANSWER)?;
    if !program.is_object() || !valid_id(&episode_id, 128) {
        return Err(INVALID);
    }
    let future = |value: Option<&Strict>| {
        reply::safe_integer(value)
            .filter(|seconds| *seconds < MAX_SECONDS && seconds * 1000 > now_ms)
    };
    let get = |key: &str| program.get(key);
    let label = reply::record(get("label")).and_then(|label| label.get("free"));
    let status = get("mediaStatus");
    let status_refused = reply::given(status)
        && reply::record(status).is_none_or(|status| {
            status
                .get("drm")
                .is_some_and(|drm| !matches!(drm, Strict::Bool(_)))
                || status
                    .get("downloadOnlyDrm")
                    .is_some_and(|drm| !reply::is_false(Some(drm)))
        });
    if reply::string(get("id")) != Some(episode_id.as_str())
        || !reply::is_true(label)
        || status_refused
    {
        return Err(INELIGIBLE);
    }
    let free_end = future(get("freeEndAt")).ok_or(INELIGIBLE)?;
    let end = if configured {
        None
    } else {
        Some(future(get("endAt")).ok_or(INELIGIBLE)?)
    };
    if ["rentalInfo", "precedenceTerm", "deviceRestriction"]
        .iter()
        .any(|key| reply::given(get(key)))
    {
        return Err(INELIGIBLE);
    }
    let trial = get("trialWatching");
    if reply::given(trial)
        && reply::record(trial).is_none_or(|trial| {
            !keys_within(trial, &["enabled"])
                || trial
                    .get("enabled")
                    .is_some_and(|enabled| !reply::is_false(Some(enabled)))
        })
    {
        return Err(INELIGIBLE);
    }
    let partner = get("partnerService");
    if reply::given(partner)
        && !partner.is_some_and(|partner| empty_strings(partner, &["id", "name", "logoUrl"], &[]))
    {
        return Err(INELIGIBLE);
    }
    let external = get("externalContent");
    if reply::given(external) && !external.is_some_and(external_content_allowed) {
        return Err(INELIGIBLE);
    }
    let provider = get("externalProvider");
    let provider_allowed = |provider: &Strict| {
        let fields = [
            "originalId",
            "originalSeriesId",
            "originalSeasonId",
            "originalProgramId",
        ];
        empty_strings(provider, &fields, &["type"])
            && match provider.get("type") {
                None => true,
                Some(Strict::String(kind)) => kind == "EXTERNAL_PROVIDER_TYPE_UNKNOWN",
                kind => reply::is_number(kind, 0.0),
            }
    };
    if reply::given(provider) && !provider.is_some_and(provider_allowed) {
        return Err(INELIGIBLE);
    }
    if get("partnerContentViewingAuthorities")
        .is_some_and(|authorities| authorities.as_array().is_none_or(|items| !items.is_empty()))
    {
        return Err(INELIGIBLE);
    }
    let terms = get("terms");
    if configured {
        let exact = |term: &Strict| {
            term.is_object()
                && term.keys().len() == 2
                && term.get("onDemandType").is_some()
                && term.get("endAt").is_some()
        };
        let stated = terms
            .and_then(Strict::as_array)
            .is_some_and(|items| (1..=MAX_TERMS).contains(&items.len()) && items.iter().all(exact));
        if !stated {
            return Err(INELIGIBLE);
        }
    }
    let mut expiry = free_end;
    if let Some(end) = end {
        expiry = expiry.min(end);
    }
    if let Some(terms) = terms {
        let items = terms.as_array().ok_or(INELIGIBLE)?;
        for term in items {
            let kind = term.get("onDemandType");
            let advertising = reply::is_number(kind, 3.0)
                || reply::string(kind) == Some("VIDEO_ON_DEMAND_TYPE_ADVERTISING");
            let term_end = future(term.get("endAt"))
                .filter(|_| advertising)
                .ok_or(INELIGIBLE)?;
            expiry = expiry.min(term_end);
        }
    }
    let arin = reply::record(get("playback"))
        .and_then(|playback| reply::string(playback.get("arin")))
        .filter(|arin| {
            (1..=256).contains(&arin.len())
                && *arin != "."
                && *arin != ".."
                && arin
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"_:.~-".contains(&byte))
        })
        .ok_or(INVALID)?;
    Ok(AbemaReplayEligibility {
        arin: arin.to_owned(),
        expires_at_ms: expiry * 1000,
    })
}

/// Android's external content rule: an object of only `link` (at most
/// 2,048 units), `linkText` and `buttonText` (512 each) as strings, and
/// `marks`, an object whose only `gambling` is `false`.
fn external_content_allowed(external: &Strict) -> bool {
    if !external.is_object() || !keys_within(external, &["link", "linkText", "buttonText", "marks"])
    {
        return false;
    }
    let texts = [("link", 2048), ("linkText", 512), ("buttonText", 512)]
        .iter()
        .all(|(key, maximum)| match external.get(key) {
            None => true,
            Some(Strict::String(text)) => text.encode_utf16().count() <= *maximum,
            Some(_) => false,
        });
    texts
        && external.get("marks").is_none_or(|marks| {
            marks.is_object()
                && keys_within(marks, &["gambling"])
                && marks
                    .get("gambling")
                    .is_none_or(|gambling| matches!(gambling, Strict::Bool(false)))
        })
}
