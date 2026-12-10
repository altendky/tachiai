//! Twitch's playback access, as Android (`TwitchNativePlayback.kt`) and the
//! web (`twitch-app-source.ts`) ask for it: the GraphQL token request, its
//! answer and the usher playlist URI that carries the signed token.
//!
//! Independently implemented from observed protocol, not a public playback
//! API. No ad suppression, integrity identity or proxy. The signed value is
//! a secret: it leaves the core only in the URI [`reveal_twitch_playback_uri`]
//! returns, never inside a record.

use crate::export;
use crate::provider::strict::{self, Bounds, Strict};
use crate::provider::text;

/// Twitch's GraphQL endpoint.
const GQL_URL: &str = "https://gql.twitch.tv/gql";
/// Twitch's playlist service.
const USHER_ORIGIN: &str = "https://usher.ttvnw.net";
/// The longest signed value, in UTF-16 code units.
const MAX_VALUE_UNITS: usize = 12_000;
/// The longest signature.
const MAX_SIGNATURE: usize = 256;
/// Nesting read in an answer; deeper answers are malformed.
const MAX_DEPTH: usize = 64;
/// The longest playback access answer read, in bytes.
const ANSWER_BYTES: i32 = 16 * 1024;

/// The longest body a host reads for a playback access answer; a longer one
/// is refused.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TwitchPlaybackAccessLimits {
    pub answer_bytes: i32,
}

/// Twitch playback access limits (Android's `AccessProbeHttp`).
#[export]
pub fn twitch_playback_access_limits() -> TwitchPlaybackAccessLimits {
    TwitchPlaybackAccessLimits {
        answer_bytes: ANSWER_BYTES,
    }
}

/// What a playback access is for.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchPlaybackKind {
    /// A channel's live broadcast, named by its login.
    Live,
    /// A past broadcast, named by its video ID.
    Replay,
}

/// The GraphQL request for a playback access token. The account's token
/// goes in the native request's headers, not here.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TwitchPlaybackAccessRequest {
    pub url: String,
    /// The JSON body to POST.
    pub body: String,
}

/// How a playback access answer reads.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchPlaybackAccessOutcome {
    /// A signature and value for the requested kind; for a live broadcast,
    /// one Twitch does not forbid.
    Usable,
    /// Not a JSON object.
    Malformed,
    /// A JSON object without a usable signature and value, or with GraphQL
    /// errors.
    Unusable,
    /// A live answer whose authorization is not an explicit permission.
    Forbidden,
}

/// Whether Twitch permits a live broadcast, from the answer's
/// `authorization.isForbidden`.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchLivePermissionStatus {
    NotForbidden,
    Forbidden,
    /// Missing, malformed or contradictory.
    Unavailable,
}

/// The answer's `authorization.forbiddenReasonCode`.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchLiveReason {
    /// Twitch's `NONE`.
    NoRestriction,
    Unauthorized,
    UnauthorizedEntitlements,
    Geoblocked,
    ChannelRestrictedBannedUser,
    /// No reason, or `null`.
    Absent,
    /// Another value.
    Other,
}

/// A live answer's permission, closed values only.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TwitchLivePermission {
    pub status: TwitchLivePermissionStatus,
    pub reason: TwitchLiveReason,
}

/// A playback access answer without its secrets.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TwitchPlaybackAccessAnswer {
    pub outcome: TwitchPlaybackAccessOutcome,
    /// The object carried `error`, `message` or a non-empty `errors`.
    pub gql_errors: bool,
    /// Only for a forbidden answer.
    pub permission: Option<TwitchLivePermission>,
}

/// A live login (`[A-Za-z0-9_]{3,25}`) or a video ID (`[1-9][0-9]{0,31}`,
/// Twitch's decimal IDs as Helix gives them).
#[export]
pub fn twitch_playback_resource_valid(kind: TwitchPlaybackKind, resource: String) -> bool {
    resource_valid(kind, &resource)
}

fn resource_valid(kind: TwitchPlaybackKind, resource: &str) -> bool {
    let bytes = resource.as_bytes();
    match kind {
        TwitchPlaybackKind::Live => {
            (3..=25).contains(&bytes.len())
                && bytes
                    .iter()
                    .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
        }
        TwitchPlaybackKind::Replay => {
            (1..=32).contains(&bytes.len())
                && bytes[0] != b'0'
                && bytes.iter().all(u8::is_ascii_digit)
        }
    }
}

fn field(kind: TwitchPlaybackKind) -> &'static str {
    match kind {
        TwitchPlaybackKind::Live => "streamPlaybackAccessToken",
        TwitchPlaybackKind::Replay => "videoPlaybackAccessToken",
    }
}

/// The GraphQL playback access request for a valid resource. Both kinds
/// declare the `mediaplayer` backend; only a live query asks for its
/// `authorization`.
#[export]
pub fn twitch_playback_access_request(
    kind: TwitchPlaybackKind,
    resource: String,
) -> Option<TwitchPlaybackAccessRequest> {
    if !resource_valid(kind, &resource) {
        return None;
    }
    let live = kind == TwitchPlaybackKind::Live;
    let (operation, variable, argument, kind_type) = if live {
        (
            "StreamPlaybackAccessToken",
            "login",
            "channelName",
            "String",
        )
    } else {
        ("VideoPlaybackAccessToken", "id", "id", "ID")
    };
    let authorization = if live {
        " authorization { isForbidden forbiddenReasonCode }"
    } else {
        ""
    };
    let field = field(kind);
    let query = format!(
        "query {operation}(${variable}: {kind_type}!, $platform: String!, $playerType: String!) \
         {{ {field}({argument}: ${variable}, params: {{ platform: $platform, playerBackend: \
         \"mediaplayer\", playerType: $playerType }}) {{ signature value{authorization} }} }}"
    );
    // A JSON string can always be written.
    let quoted = serde_json::to_string(&query).ok()?;
    // The resource is validated ASCII and needs no escaping.
    let body = format!(
        "{{\"operationName\":\"{operation}\",\"variables\":{{\"{variable}\":\"{resource}\",\
         \"platform\":\"web\",\"playerType\":\"site\"}},\"query\":{quoted}}}"
    );
    Some(TwitchPlaybackAccessRequest {
        url: GQL_URL.to_owned(),
        body,
    })
}

/// A present, non-null member.
fn present<'a>(value: &'a Strict, key: &str) -> Option<&'a Strict> {
    value.get(key).filter(|member| **member != Strict::Null)
}

fn gql_errors(answer: &Strict) -> bool {
    present(answer, "error").is_some()
        || present(answer, "message").is_some()
        || present(answer, "errors")
            .is_some_and(|errors| !errors.as_array().is_some_and(<[Strict]>::is_empty))
}

fn signature(access: &Strict) -> Option<&str> {
    access
        .get("signature")
        .and_then(Strict::as_str)
        .filter(|value| {
            (1..=MAX_SIGNATURE).contains(&value.len())
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        })
}

fn value(access: &Strict) -> Option<&str> {
    access
        .get("value")
        .and_then(Strict::as_str)
        .filter(|value| {
            (1..=MAX_VALUE_UNITS).contains(&text::utf16_len(value))
                && !value.chars().any(|character| u32::from(character) < 0x20)
        })
}

fn permission(authorization: Option<&Strict>) -> TwitchLivePermission {
    use TwitchLivePermissionStatus::{Forbidden, NotForbidden, Unavailable};
    let unavailable = |reason| TwitchLivePermission {
        status: Unavailable,
        reason,
    };
    let authorization = match authorization {
        None | Some(Strict::Null) => return unavailable(TwitchLiveReason::Absent),
        Some(value) if !value.is_object() => return unavailable(TwitchLiveReason::Other),
        Some(value) => value,
    };
    let reason = match authorization.get("forbiddenReasonCode") {
        None | Some(Strict::Null) => TwitchLiveReason::Absent,
        Some(Strict::String(code)) => match code.as_str() {
            "NONE" => TwitchLiveReason::NoRestriction,
            "UNAUTHORIZED" => TwitchLiveReason::Unauthorized,
            "UNAUTHORIZED_ENTITLEMENTS" => TwitchLiveReason::UnauthorizedEntitlements,
            "GEOBLOCKED" => TwitchLiveReason::Geoblocked,
            "CHANNEL_RESTRICTED_BANNED_USER" => TwitchLiveReason::ChannelRestrictedBannedUser,
            _ => TwitchLiveReason::Other,
        },
        Some(_) => TwitchLiveReason::Other,
    };
    let status = match authorization.get("isForbidden") {
        Some(Strict::Bool(true)) => Forbidden,
        Some(Strict::Bool(false))
            if matches!(
                reason,
                TwitchLiveReason::NoRestriction | TwitchLiveReason::Absent
            ) =>
        {
            NotForbidden
        }
        _ => Unavailable,
    };
    TwitchLivePermission { status, reason }
}

/// The answer's object, or `None` when it is not one.
fn parsed(body: &str) -> Option<Strict> {
    strict::parse_within(
        body,
        Bounds {
            depth: MAX_DEPTH,
            values: usize::MAX,
            items: usize::MAX,
            finite: false,
            string_units: usize::MAX,
            number_chars: usize::MAX,
        },
    )
    .ok()
    .filter(Strict::is_object)
}

/// The signature and value of a usable answer.
fn usable(
    kind: TwitchPlaybackKind,
    answer: &Strict,
) -> Result<(&str, &str), TwitchPlaybackAccessAnswer> {
    let errors = gql_errors(answer);
    let unusable = TwitchPlaybackAccessAnswer {
        outcome: TwitchPlaybackAccessOutcome::Unusable,
        gql_errors: errors,
        permission: None,
    };
    let access = answer
        .get("data")
        .and_then(|data| data.get(field(kind)))
        .filter(|access| access.is_object());
    let signed = access.and_then(|access| Some((signature(access)?, value(access)?)));
    let (Some(access), Some(signed), false) = (access, signed, errors) else {
        return Err(unusable);
    };
    if kind == TwitchPlaybackKind::Live {
        let permission = permission(access.get("authorization"));
        if permission.status != TwitchLivePermissionStatus::NotForbidden {
            return Err(TwitchPlaybackAccessAnswer {
                outcome: TwitchPlaybackAccessOutcome::Forbidden,
                gql_errors: false,
                permission: Some(permission),
            });
        }
    }
    Ok(signed)
}

/// How a 200 answer to [`twitch_playback_access_request`] reads. The native
/// side checks the HTTP status and bounds the body first.
#[export]
pub fn twitch_playback_access_answer(
    kind: TwitchPlaybackKind,
    body: String,
) -> TwitchPlaybackAccessAnswer {
    let Some(answer) = parsed(&body) else {
        return TwitchPlaybackAccessAnswer {
            outcome: TwitchPlaybackAccessOutcome::Malformed,
            gql_errors: false,
            permission: None,
        };
    };
    match usable(kind, &answer) {
        Ok(_) => TwitchPlaybackAccessAnswer {
            outcome: TwitchPlaybackAccessOutcome::Usable,
            gql_errors: false,
            permission: None,
        },
        Err(answer) => answer,
    }
}

/// `application/x-www-form-urlencoded`, as Java's `URLEncoder` and the
/// URL standard's `URLSearchParams` both write it.
fn form_encoded(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'*' | b'-' | b'.' | b'_' => {
                encoded.push(char::from(byte));
            }
            b' ' => encoded.push('+'),
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    encoded
}

/// The usher playlist URI for a usable answer to the access request for
/// `resource`; `None` otherwise. It carries the signed token: never log it.
///
/// Both kinds declare the `mediaplayer` backend, as the token request does.
/// A live URI also asks for Twitch's low-latency playlists (`fast_bread`,
/// user approval 2026-11-22), as Twitch's web player does.
#[export]
pub fn reveal_twitch_playback_uri(
    kind: TwitchPlaybackKind,
    resource: String,
    body: String,
) -> Option<String> {
    if !resource_valid(kind, &resource) {
        return None;
    }
    let answer = parsed(&body)?;
    let (signature, value) = usable(kind, &answer).ok()?;
    let (path, low_latency) = match kind {
        TwitchPlaybackKind::Live => (
            format!("/api/v2/channel/hls/{resource}.m3u8"),
            "&fast_bread=true",
        ),
        TwitchPlaybackKind::Replay => (format!("/vod/v2/{resource}.m3u8"), ""),
    };
    Some(format!(
        "{USHER_ORIGIN}{path}?sig={}&token={}&platform=web&allow_source=true\
         &allow_audio_only=true&player_backend=mediaplayer{low_latency}",
        form_encoded(signature),
        form_encoded(value),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn form_encoding_follows_url_encoder() {
        assert_eq!(
            form_encoded("a b+c/&=?*-._~é"),
            "a+b%2Bc%2F%26%3D%3F*-._%7E%C3%A9"
        );
    }
}
