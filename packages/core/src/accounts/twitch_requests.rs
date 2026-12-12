//! Twitch account rules that the web and Android used to keep separately
//! (#1372): the user ID a grant's validation names, and the time limits of
//! the Helix and GraphQL requests an account makes.

use crate::export;

/// Whether `value` is the user ID a Twitch token validation names, as a
/// saved grant keeps it: 1 to 128 of `A-Za-z0-9_-`.
#[export]
pub fn twitch_grant_user_valid(value: String) -> bool {
    (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// A request an account makes to Twitch's APIs.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchApiRequest {
    /// A Helix request (`api.twitch.tv/helix`).
    Helix,
    /// A GraphQL request (`gql.twitch.tv/gql`): playback access and the
    /// account's catalogue queries.
    Gql,
}

/// A request's time limits: to connect, for each read, and for the whole
/// request (`None`: no limit beyond the other two).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TwitchRequestLimits {
    pub connect_timeout_ms: i64,
    pub read_timeout_ms: i64,
    pub budget_ms: Option<i64>,
}

/// The time limits of an account's Twitch API request, as Android's Helix
/// and GraphQL transports keep them.
#[export]
pub fn twitch_request_limits(request: TwitchApiRequest) -> TwitchRequestLimits {
    match request {
        TwitchApiRequest::Helix => TwitchRequestLimits {
            connect_timeout_ms: 10_000,
            read_timeout_ms: 15_000,
            budget_ms: Some(30_000),
        },
        // Android's Continue watching budget (#1501), for every GraphQL
        // request.
        TwitchApiRequest::Gql => TwitchRequestLimits {
            connect_timeout_ms: 10_000,
            read_timeout_ms: 10_000,
            budget_ms: Some(30_000),
        },
    }
}
