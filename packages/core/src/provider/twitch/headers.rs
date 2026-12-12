//! The headers of an account's Helix and GraphQL requests, as Android's
//! transports set them (`TwitchHelixTransport.kt`,
//! `TwitchContinueWatchingTransport.kt`, `AccessProbeHttp.kt`). The token
//! comes in as an argument and leaves only in the `Authorization` header a
//! `reveal_` function returns, as
//! [`reveal_twitch_validate_authorization`](super::reveal_twitch_validate_authorization)
//! does for the validate request.

use crate::accounts::SMART_TV_CLIENT_ID;
use crate::export;

use super::twitch_access_token_valid;

/// One request header.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchHeader {
    pub name: String,
    pub value: String,
}

fn header(name: &str, value: &str) -> TwitchHeader {
    TwitchHeader {
        name: name.to_owned(),
        value: value.to_owned(),
    }
}

/// A GraphQL request (`gql.twitch.tv/gql`).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchGqlRequest {
    /// Playback access, with the account's token and a blank `Client-ID`.
    PlaybackAccess,
    /// Seek previews' storyboard address, without a token.
    SeekPreviews,
    /// Continue watching, with the account's token or the proof's sentinel
    /// token.
    ContinueWatching,
}

/// A Helix request's headers with `access_token`: JSON, the public client
/// and the token as a bearer. `None` for an invalid token.
#[export]
pub fn reveal_twitch_helix_headers(access_token: String) -> Option<Vec<TwitchHeader>> {
    twitch_access_token_valid(access_token.clone()).then(|| {
        vec![
            header("Accept", "application/json"),
            header("Client-Id", SMART_TV_CLIENT_ID),
            header("Authorization", &format!("Bearer {access_token}")),
        ]
    })
}

/// A GraphQL request's headers: JSON both ways, the public client (blank
/// for playback access) and, with `access_token`, the token as Twitch's
/// `OAuth` scheme. `None` for an invalid token.
#[export]
pub fn reveal_twitch_gql_headers(
    request: TwitchGqlRequest,
    access_token: Option<String>,
) -> Option<Vec<TwitchHeader>> {
    let (client, content_type) = match request {
        TwitchGqlRequest::PlaybackAccess => ("", "application/json"),
        TwitchGqlRequest::SeekPreviews => (SMART_TV_CLIENT_ID, "application/json"),
        TwitchGqlRequest::ContinueWatching => {
            (SMART_TV_CLIENT_ID, "application/json; charset=UTF-8")
        }
    };
    let mut headers = vec![
        header("Accept", "application/json"),
        header("Content-Type", content_type),
        header("Client-ID", client),
    ];
    if let Some(token) = access_token {
        if !twitch_access_token_valid(token.clone()) {
            return None;
        }
        headers.push(header("Authorization", &format!("OAuth {token}")));
    }
    Some(headers)
}
