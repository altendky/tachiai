//! Twitch grant records and token/validate responses.

use tachiai_model::grant::twitch::*;

crate::functions! {
    parse_twitch_token_response(plain status, bytes body) -> opaque or error;
    parse_twitch_validate_response(plain status, bytes body, plain expected_user) -> plain or error;
    twitch_token_info(opaque token) -> plain;
    reveal_twitch_token_access_token(opaque token) -> plain;
    twitch_token_grant(plain access_token, plain refresh_token, plain expires_in_ms) -> opaque or error;
    twitch_grant_connecting(plain instance, plain generation) -> opaque or error;
    twitch_grant_cleared(plain instance, plain generation) -> opaque or error;
    twitch_grant_from_storage_bytes(bytes bytes, plain instance) -> opaque or error;
    twitch_grant_to_storage_bytes(opaque grant) -> bytes or error;
    twitch_grant_info(opaque grant) -> plain;
    twitch_grant_reconnecting(opaque grant, plain generation) -> opaque or error;
    twitch_grant_forget(opaque grant, plain generation) -> opaque or error;
    twitch_grant_begin_refresh(opaque grant) -> opaque or error;
    twitch_grant_abandon(opaque grant) -> opaque or error;
    twitch_grant_complete_connection(opaque grant, opaque token, plain validation, plain saved_at_ms, plain provider_expires_at_ms) -> opaque or error;
    twitch_grant_complete_refresh(opaque grant, opaque token, plain validation, plain generation, plain saved_at_ms, plain provider_expires_at_ms) -> opaque or error;
    twitch_grant_tighten(opaque grant, plain expires_at_ms, plain now_ms) -> opaque or error;
    twitch_grant_retired(opaque grant) -> opaque;
    twitch_grant_retired_token(opaque grant, plain token) -> opaque;
    reveal_twitch_access_token(opaque grant) -> plain;
    reveal_twitch_refresh_token(opaque grant) -> plain;
    reveal_twitch_retiring_access_token(opaque grant) -> plain;
}
