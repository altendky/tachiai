//! Twitch's Continue watching shelf: the GQL request and its answer, as
//! Android's `TwitchContinueWatchingProjection.kt` read them.
//!
//! Hosts post [`twitch_continue_watching_request`] with the account's token
//! (the header stays native), read at most
//! [`TwitchContinueWatchingLimits::response_bytes`] of the body as UTF-8 and
//! pass it here. Only each video's ID, title and length come out: no
//! account, progress, viewed time, owner or URL.

use super::{TwitchPlaybackKind, twitch_login_valid, twitch_playback_resource_valid};
use crate::catalog::{CatalogPageFailure, MAX_DURATION_SECONDS};
use crate::export;
use crate::provider::strict::{self, Bounds, Strict, StrictRefusal};
use crate::provider::{text, time};

/// The longest body read, in bytes.
const RESPONSE_BYTES: usize = 64 * 1024;
/// Videos on the shelf; more refuses the answer.
const MAX_VIDEOS: usize = 20;
/// The strict check's bounds: nesting below the root, values, UTF-16 units
/// in one string and characters in one number.
const MAX_DEPTH: usize = 16;
const MAX_VALUES: usize = 2048;
const MAX_STRING_UNITS: usize = 4096;
const MAX_NUMBER_CHARS: usize = 64;
/// Titles, in UTF-16 units.
const MAX_TITLE_UNITS: usize = 160;
/// Positions and lengths, in seconds: a year.
const MAX_SECONDS: f64 = 31_536_000.0;
/// `updatedAt` text, in UTF-16 units.
const MAX_DATE_UNITS: usize = 64;
/// A video watched this recently stays on the shelf (inclusive).
const RECENT_MS: i64 = 14 * 24 * 60 * 60 * 1000;
/// A video watched further than this is finished.
const MAX_WATCHED_PERCENT: f64 = 95.0;

/// The fixed request: Twitch's first-party shelf query for 20 videos, with
/// only identity and progress fields. It carries no token, cursor or other
/// input.
const REQUEST: &str = concat!(
    r#"{"operationName":"FollowedStreamsContinueWatching","variables":{"limit":20},"query":""#,
    "query FollowedStreamsContinueWatching($limit: Int) { currentUser { id viewedVideos(first: $limit) { ",
    "edges { history { position updatedAt } node { id title lengthSeconds owner { id login } } } } } }",
    r#""}"#,
);

/// Continue watching's limits, for hosts reading the body.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TwitchContinueWatchingLimits {
    /// The longest body a host reads; a longer one is refused.
    pub response_bytes: i32,
    /// Videos on the shelf.
    pub max_videos: i32,
}

/// Continue watching's limits.
#[export]
pub fn twitch_continue_watching_limits() -> TwitchContinueWatchingLimits {
    TwitchContinueWatchingLimits {
        response_bytes: RESPONSE_BYTES as i32,
        max_videos: MAX_VIDEOS as i32,
    }
}

/// Continue watching's collection ID in the catalog.
const COLLECTION_ID: &str = "continue_watching";
/// The token the proof sends first, which Twitch must refuse.
const SENTINEL_TOKEN: &str = "tachiai-invalid-bearer";
/// A proof or a read ends this long after its account was admitted.
const DEADLINE_MS: i64 = 30_000;

/// How a host proves Continue watching's access before listing it
/// (Android's `TwitchContinueWatchingCatalog`): within `deadline_ms` of the
/// account's admission it posts the request with `sentinel_token` in place of
/// the account's token, then with the account's token, each step passing
/// [`twitch_continue_watching_proof`]. Only an observed HTTP refusal proves
/// the sentinel lacked access. Any other outcome leaves the shelf not
/// verified; it never affects the account's grant.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchContinueWatchingPolicy {
    pub collection_id: String,
    pub sentinel_token: String,
    pub deadline_ms: i64,
}

/// Continue watching's access policy.
#[export]
pub fn twitch_continue_watching_policy() -> TwitchContinueWatchingPolicy {
    TwitchContinueWatchingPolicy {
        collection_id: COLLECTION_ID.to_owned(),
        sentinel_token: SENTINEL_TOKEN.to_owned(),
        deadline_ms: DEADLINE_MS,
    }
}

/// A step of Continue watching's request.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchContinueWatchingStep {
    /// The proof's request with the sentinel token.
    Sentinel,
    /// A request with the account's token.
    Token,
}

/// Whether `status` lets Continue watching go on after `step`: Twitch must
/// refuse the sentinel (401 or 403) and answer the account's token (200).
#[export]
pub fn twitch_continue_watching_proof(step: TwitchContinueWatchingStep, status: i32) -> bool {
    match step {
        TwitchContinueWatchingStep::Sentinel => matches!(status, 401 | 403),
        TwitchContinueWatchingStep::Token => status == 200,
    }
}

/// Whether a Continue watching answer's body may be read, as Android's
/// transport accepts it: a `Content-Type` of JSON whose only parameter, if
/// any, is `charset=utf-8` (case and white space ignored, as Kotlin
/// compares); a `declared_length` that is unknown (`None`) or above zero;
/// and, once the body is read (`actual_length`), the declared length. A host
/// that cannot know the length its body decodes to passes `None` for it.
#[export]
pub fn twitch_answer_accepted(
    content_type: Option<String>,
    declared_length: Option<i64>,
    actual_length: Option<i64>,
) -> bool {
    let Some(content_type) = content_type else {
        return false;
    };
    let lowered = content_type.to_lowercase();
    let mut parts = lowered
        .split(';')
        .map(|part| part.trim_matches(text::kotlin_space));
    if parts.next() != Some("application/json") || !parts.all(|part| part == "charset=utf-8") {
        return false;
    }
    match declared_length {
        None => true,
        Some(length) => length > 0 && actual_length.is_none_or(|actual| actual == length),
    }
}

/// What Continue watching does after a request's answer.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchContinueWatchingNext {
    /// Send the next request with this token.
    Send { step: TwitchContinueWatchingStep },
    /// The answer is the shelf's page: read its body.
    Read,
    /// The shelf is not verified; the answer's body is not read.
    Refused,
}

/// The first request of a Continue watching read: the sentinel's when the
/// shelf's access must be `prove`d first (no proof holds), else the
/// account's token.
#[export]
pub fn twitch_continue_watching_first(prove: bool) -> TwitchContinueWatchingStep {
    if prove {
        TwitchContinueWatchingStep::Sentinel
    } else {
        TwitchContinueWatchingStep::Token
    }
}

/// What follows `status`, the answer to `step`'s request: after a refused
/// sentinel, the account's token; after an answered token, its page.
/// Anything else ([`twitch_continue_watching_proof`]) refuses the shelf.
#[export]
pub fn twitch_continue_watching_next(
    step: TwitchContinueWatchingStep,
    status: i32,
) -> TwitchContinueWatchingNext {
    if !twitch_continue_watching_proof(step, status) {
        return TwitchContinueWatchingNext::Refused;
    }
    match step {
        TwitchContinueWatchingStep::Sentinel => TwitchContinueWatchingNext::Send {
            step: TwitchContinueWatchingStep::Token,
        },
        TwitchContinueWatchingStep::Token => TwitchContinueWatchingNext::Read,
    }
}

/// How a failed Continue watching page fails its listing: temporary when the
/// request failed before Twitch answered (`network_failed`), otherwise not
/// verified. Either ends the proof.
#[export]
pub fn twitch_continue_watching_failure(network_failed: bool) -> CatalogPageFailure {
    if network_failed {
        CatalogPageFailure::Temporary
    } else {
        CatalogPageFailure::NotVerified
    }
}

/// The GQL request body Continue watching posts, as UTF-8 text.
#[export]
pub fn twitch_continue_watching_request() -> String {
    REQUEST.to_owned()
}

/// A refused Continue watching answer. It carries nothing from the body.
#[export(error)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchContinueWatchingReplyError {
    /// Malformed JSON, a GQL error, or a missing, mistyped, repeated or
    /// out-of-range field.
    InvalidResponse,
    /// The answer is another account's.
    UserMismatch,
    /// Over the body, nesting, value, string, number or video limits.
    ResponseLimit,
}

/// A video to continue watching.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchContinueWatchingVideo {
    /// The video ID: digits without a leading zero.
    pub id: String,
    /// The title without surrounding white space.
    pub title: String,
    /// Its length rounded to seconds, when 1 second to 7 days.
    pub duration_seconds: Option<i64>,
}

use TwitchContinueWatchingReplyError::{InvalidResponse, ResponseLimit, UserMismatch};

/// `[A-Za-z0-9_-]{1,128}`, Android's catalog user ID.
fn valid_user_id(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// A video or user ID: digits without a leading zero, at most 32 (the
/// replay rule).
fn valid_id(value: &str) -> bool {
    twitch_playback_resource_valid(TwitchPlaybackKind::Replay, value.to_owned())
}

fn object(value: Option<&Strict>) -> Result<&Strict, TwitchContinueWatchingReplyError> {
    value
        .filter(|value| value.is_object())
        .ok_or(InvalidResponse)
}

fn string(value: Option<&Strict>) -> Result<&str, TwitchContinueWatchingReplyError> {
    value.and_then(Strict::as_str).ok_or(InvalidResponse)
}

/// A number of seconds from 0 to a year.
fn seconds(value: Option<&Strict>) -> Result<f64, TwitchContinueWatchingReplyError> {
    let Some(Strict::Number(text)) = value else {
        return Err(InvalidResponse);
    };
    text.parse::<f64>()
        .ok()
        .filter(|seconds| seconds.is_finite() && (0.0..=MAX_SECONDS).contains(seconds))
        .ok_or(InvalidResponse)
}

/// When the video was last watched: epoch milliseconds as an integer, or an
/// instant as Java's `Instant.parse` reads it, without surrounding white
/// space; within `0..=MAX_EPOCH_MS`.
fn updated(value: Option<&Strict>) -> Result<i64, TwitchContinueWatchingReplyError> {
    let epoch_ms = match value {
        Some(number @ Strict::Number(_)) => number.as_i64(),
        Some(Strict::String(text)) => {
            if !(1..=MAX_DATE_UNITS).contains(&text::utf16_len(text))
                || text.trim_matches(text::kotlin_space) != text
            {
                return Err(InvalidResponse);
            }
            time::iso_instant_epoch_ms(text)
        }
        _ => None,
    };
    epoch_ms
        .filter(|epoch_ms| (0..=time::MAX_EPOCH_MS).contains(epoch_ms))
        .ok_or(InvalidResponse)
}

/// One edge: its video, and whether the shelf keeps it.
fn video(
    edge: &Strict,
    cutoff_ms: i64,
) -> Result<(TwitchContinueWatchingVideo, bool), TwitchContinueWatchingReplyError> {
    let edge = object(Some(edge))?;
    let history = object(edge.get("history"))?;
    let node = object(edge.get("node"))?;
    let id = string(node.get("id"))?;
    if !valid_id(id) {
        return Err(InvalidResponse);
    }
    let owner = object(node.get("owner"))?;
    let owner_id = string(owner.get("id"))?;
    let login = string(owner.get("login"))?;
    if !valid_id(owner_id) || !twitch_login_valid(login) {
        return Err(InvalidResponse);
    }
    let title = string(node.get("title"))?;
    let trimmed = title.trim_matches(text::kotlin_space);
    if !(1..=MAX_TITLE_UNITS).contains(&text::utf16_len(title))
        || trimmed.is_empty()
        || !text::plain(trimmed)
    {
        return Err(InvalidResponse);
    }
    let position = seconds(history.get("position"))?;
    let length = seconds(node.get("lengthSeconds"))?;
    let rounded = length.round() as i64;
    let video = TwitchContinueWatchingVideo {
        id: id.to_owned(),
        title: trimmed.to_owned(),
        duration_seconds: (1..=MAX_DURATION_SECONDS)
            .contains(&rounded)
            .then_some(rounded),
    };
    let updated_ms = updated(history.get("updatedAt"))?;
    let kept = position > 0.0
        && length > 0.0
        && updated_ms >= cutoff_ms
        && position / length * 100.0 <= MAX_WATCHED_PERCENT;
    Ok((video, kept))
}

/// The videos to continue watching in `body`, the shelf's answer for the
/// account `expected_user_id` read at `now_epoch_ms`, in Twitch's order.
///
/// The body is at most 64 KiB and strict JSON (no repeated key or unpaired
/// surrogate escape), nested at most 16 deep with at most 2048 values,
/// strings of at most 4096 UTF-16 units and numbers of at most 64
/// characters within a double; over a limit is `ResponseLimit`. It has no
/// `error` or `message` but `null`, and `errors`, when present, is empty. Its
/// `data.currentUser.id` must be the account (`UserMismatch`), with at most
/// 20 `viewedVideos.edges`, each a unique video ID, the owner's ID and
/// login, a title of 1 to 160 units that is plain once trimmed, a position
/// and length of 0 to a year and when it was watched. The shelf keeps the
/// videos started, watched within 14 days (inclusive) and at most 95%
/// through.
#[export]
pub fn twitch_continue_watching(
    body: String,
    expected_user_id: String,
    now_epoch_ms: i64,
) -> Result<Vec<TwitchContinueWatchingVideo>, TwitchContinueWatchingReplyError> {
    if !valid_user_id(&expected_user_id) || now_epoch_ms < 0 {
        return Err(InvalidResponse);
    }
    if body.len() > RESPONSE_BYTES {
        return Err(ResponseLimit);
    }
    let bounds = Bounds {
        depth: MAX_DEPTH,
        values: MAX_VALUES,
        items: usize::MAX,
        finite: true,
        string_units: MAX_STRING_UNITS,
        number_chars: MAX_NUMBER_CHARS,
    };
    let root = strict::parse_within(&body, bounds).map_err(|refusal| match refusal {
        StrictRefusal::Limit => ResponseLimit,
        StrictRefusal::Invalid => InvalidResponse,
    })?;
    let root = object(Some(&root))?;
    if ["error", "message"]
        .iter()
        .any(|key| root.get(key).is_some_and(|value| *value != Strict::Null))
    {
        return Err(InvalidResponse);
    }
    if let Some(errors) = root.get("errors")
        && errors.as_array().is_none_or(|errors| !errors.is_empty())
    {
        return Err(InvalidResponse);
    }
    let user = object(object(root.get("data"))?.get("currentUser"))?;
    if user.get("id").and_then(Strict::as_str) != Some(expected_user_id.as_str()) {
        return Err(UserMismatch);
    }
    let edges = object(user.get("viewedVideos"))?
        .get("edges")
        .and_then(Strict::as_array)
        .ok_or(InvalidResponse)?;
    if edges.len() > MAX_VIDEOS {
        return Err(ResponseLimit);
    }
    let cutoff_ms = (now_epoch_ms - RECENT_MS).max(0);
    let mut seen = std::collections::HashSet::new();
    let mut videos = Vec::new();
    for edge in edges {
        let (video, kept) = video(edge, cutoff_ms)?;
        if !seen.insert(video.id.clone()) {
            return Err(InvalidResponse);
        }
        if kept {
            videos.push(video);
        }
    }
    Ok(videos)
}
