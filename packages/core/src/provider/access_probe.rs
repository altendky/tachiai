//! The native access probe's request rules (Android's `AccessProbeHttp`,
//! #1560): the fixed provider endpoints it may ask, the headers and body a
//! request may carry, and which answers it reads. Production Twitch playback
//! access, Twitch seek previews and the diagnostic probes share it. The host
//! makes the request; nothing here keeps or reports a URL, token or body.

use crate::export;

/// Twitch's GraphQL endpoint, the only Twitch target.
const TWITCH_ACCESS_URL: &str = "https://gql.twitch.tv/gql";
/// ABEMA's public channel list, the only channel target.
const ABEMA_CHANNELS_URL: &str = "https://api.abema.io/v1/channels";
/// The one CDN host a probed ABEMA manifest may come from.
const ABEMA_MANIFEST_HOST: &str = "linear-abematv.akamaized.net";
/// The largest request body, a Twitch query.
const MAX_BODY_BYTES: i32 = 4096;
/// A Twitch Client-ID: 10 to 64 letters or digits.
const CLIENT_ID_LENGTH: std::ops::RangeInclusive<usize> = 10..=64;
/// A Twitch token: 1 to 4096 of `A-Za-z0-9._~+/=-`.
const TOKEN_LENGTH: std::ops::RangeInclusive<usize> = 1..=4096;

/// What an access probe asks.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AccessProbeEndpoint {
    /// ABEMA's public channel list.
    AbemaChannels,
    /// An ABEMA DASH manifest on the CDN, as the provider advertised it.
    AbemaDash,
    /// Twitch's playback access (or a seek preview's storyboard address).
    TwitchAccess,
    /// An ABEMA HLS playlist on the CDN, as the provider advertised it.
    AbemaHls,
}

/// Whether an access probe may ask `url` for `endpoint`: Twitch's GraphQL
/// endpoint and ABEMA's channel list exactly as written, or a manifest on
/// `linear-abematv.akamaized.net` over `https` (port 443 at most written
/// out) with no user information, query or fragment, whose path ends `.mpd`
/// for DASH or `.m3u8` for HLS.
#[export]
pub fn access_probe_target_allowed(endpoint: AccessProbeEndpoint, url: String) -> bool {
    match endpoint {
        AccessProbeEndpoint::TwitchAccess => url == TWITCH_ACCESS_URL,
        AccessProbeEndpoint::AbemaChannels => url == ABEMA_CHANNELS_URL,
        AccessProbeEndpoint::AbemaDash => manifest(&url, ".mpd"),
        AccessProbeEndpoint::AbemaHls => manifest(&url, ".m3u8"),
    }
}

/// A CDN manifest URL: the one host, an absolute path of URI path
/// characters (escapes well formed) ending in `extension`, and nothing else.
fn manifest(url: &str, extension: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    let Some(slash) = rest.find('/') else {
        return false;
    };
    let (authority, path) = rest.split_at(slash);
    (authority == ABEMA_MANIFEST_HOST || authority == format!("{ABEMA_MANIFEST_HOST}:443"))
        && path.ends_with(extension)
        && path_characters(path)
}

/// RFC 3986 path characters: unreserved, sub-delimiters, `:`, `@`, `/` and
/// well-formed `%` escapes. No `?`, `#`, space, control or non-ASCII.
fn path_characters(path: &str) -> bool {
    let bytes = path.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        let byte = bytes[index];
        if byte == b'%' {
            if !bytes
                .get(index + 1..index + 3)
                .is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit))
            {
                return false;
            }
            index += 3;
            continue;
        }
        if !(byte.is_ascii_alphanumeric() || b"-._~!$&'()*+,;=:@/".contains(&byte)) {
            return false;
        }
        index += 1;
    }
    true
}

/// Whether an access probe may make a request to `url` for `endpoint` with
/// a Client-ID header, an OAuth token and a body of `body_bytes`: an allowed
/// target; a Twitch request carries a Client-ID of 10 to 64 letters or
/// digits and may carry a token of 1 to 4096 of `A-Za-z0-9._~+/=-` and a
/// body of at most 4096 bytes; an ABEMA request carries none of them. Only a
/// Twitch request may read its 401 and 403 answers
/// (`inspect_twitch_errors`), and only a Twitch request that does, with a
/// token and a body, may send its Client-ID blank (an authenticated
/// comparison, `blank_twitch_client_header`).
#[export]
pub fn access_probe_request_allowed(
    endpoint: AccessProbeEndpoint,
    url: String,
    client_id: Option<String>,
    token: Option<String>,
    body_bytes: Option<i32>,
    inspect_twitch_errors: bool,
    blank_twitch_client_header: bool,
) -> bool {
    let twitch = endpoint == AccessProbeEndpoint::TwitchAccess;
    let client = match client_id.as_deref() {
        Some(value) => twitch && client_id_valid(value),
        None => !twitch,
    };
    let token_allowed = token
        .as_deref()
        .is_none_or(|value| twitch && token_valid(value));
    let body = body_bytes.is_none_or(|bytes| twitch && (0..=MAX_BODY_BYTES).contains(&bytes));
    let blank = !blank_twitch_client_header
        || (twitch && inspect_twitch_errors && token.is_some() && body_bytes.is_some());
    access_probe_target_allowed(endpoint, url)
        && (twitch || !inspect_twitch_errors)
        && blank
        && body
        && client
        && token_allowed
}

fn client_id_valid(value: &str) -> bool {
    CLIENT_ID_LENGTH.contains(&value.len())
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

fn token_valid(value: &str) -> bool {
    TOKEN_LENGTH.contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._~+/=-".contains(&byte))
}

/// Whether an access probe reads the body of an answer with `status`: a
/// 200; for Twitch also a 400, and a 401 or 403 when `inspect_twitch_errors`.
/// Any other answer is classified by its status alone.
#[export]
pub fn access_probe_readable_status(
    endpoint: AccessProbeEndpoint,
    status: i32,
    inspect_twitch_errors: bool,
) -> bool {
    status == 200
        || endpoint == AccessProbeEndpoint::TwitchAccess
            && (status == 400 || inspect_twitch_errors && matches!(status, 401 | 403))
}
