//! The saved Twitch account's session (#1491): how each way a check, a
//! refresh or an accepted sign-in can end leaves the account, as Android's
//! `TwitchCatalogSession` reports it, and the token and validation answers
//! read from their bodies. Android's session and the web's account both
//! report these outcomes, so the account section shows the same state and
//! failure on both.
//!
//! Hosts make the requests and keep the saved record; `twitch_upkeep_apply`
//! orders them. The token answer's tokens are returned only by
//! [`reveal_twitch_token_answer`], and a device code only by
//! [`reveal_twitch_device_challenge`].

use serde_json::{Map, Value};

use crate::export;
use crate::provider::json::{object, string};
use crate::provider::{
    TwitchOauthEndpoint, twitch_access_token_valid, twitch_activation_link,
    twitch_device_code_valid, twitch_login_valid, twitch_oauth_reads_body,
    twitch_refresh_token_valid,
};

use super::twitch::{
    RESPONSE_LIMIT_BYTES, SMART_TV_CLIENT_ID, TwitchAuthFailure, TwitchFieldMatch,
    TwitchNumberField, TwitchResponseOutcome, TwitchTokenResponse, TwitchValidationResponse,
    twitch_auth_failure_reconnects, twitch_token_response, twitch_validation_response,
};
use super::twitch_device::{TwitchCodeField, TwitchDeviceTiming, twitch_device_challenge};
use super::twitch_requests::twitch_grant_user_valid;
use super::twitch_section::TwitchAccountState;

/// How an account operation ended without a usable grant.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchSessionEvent {
    /// The grant needs a refresh (`refused`: Twitch refused its token; else
    /// its stated expiry or the validation's deadline passed) where this
    /// check may not refresh. It stays saved.
    Unverified { refused: bool },
    /// The grant expired: its stated expiry passed, the clock went back
    /// before it was saved, or an acceptance ran out of time.
    Expired,
    /// Twitch could not be reached, or answered with a temporary status.
    Unanswered,
    /// Validating the saved grant failed.
    ValidationFailed { failure: TwitchAuthFailure },
    /// Replacing the saved grant (a refresh, or accepting a sign-in) failed
    /// after the old grant was given up: only reconnecting replaces it.
    ReplacementFailed { failure: TwitchAuthFailure },
    /// The saved record could not be read or written; `client_mismatch` when
    /// it belongs to another client.
    StorageFailed { client_mismatch: bool },
}

/// The account's state after an event, and the authorization failure behind
/// it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TwitchSessionOutcome {
    pub state: TwitchAccountState,
    pub failure: Option<TwitchAuthFailure>,
}

/// How an event leaves the saved account (Android's
/// `TwitchCatalogSession`): a check that may not refresh leaves it
/// unverified; an expiry, a refused or mismatched grant and a failed
/// replacement need reconnecting; no answer or an unusable one is
/// temporary; a record of another client needs reconnecting, and any other
/// storage failure is one.
#[export]
pub fn twitch_session_outcome(event: TwitchSessionEvent) -> TwitchSessionOutcome {
    use TwitchAccountState as S;
    use TwitchAuthFailure as F;
    let (state, failure) = match event {
        TwitchSessionEvent::Unverified { refused } => (
            S::Unverified,
            Some(if refused { F::Rejected } else { F::Expired }),
        ),
        TwitchSessionEvent::Expired => (S::ReconnectRequired, Some(F::Expired)),
        TwitchSessionEvent::Unanswered => (S::TemporaryFailure, Some(F::Network)),
        TwitchSessionEvent::ValidationFailed { failure }
            if twitch_auth_failure_reconnects(failure) =>
        {
            (S::ReconnectRequired, Some(failure))
        }
        TwitchSessionEvent::ValidationFailed { failure } => (S::TemporaryFailure, Some(failure)),
        TwitchSessionEvent::ReplacementFailed { failure } => (S::ReconnectRequired, Some(failure)),
        TwitchSessionEvent::StorageFailed {
            client_mismatch: true,
        } => (S::ReconnectRequired, Some(F::ClientMismatch)),
        TwitchSessionEvent::StorageFailed {
            client_mismatch: false,
        } => (S::StorageFailure, None),
    };
    TwitchSessionOutcome { state, failure }
}

/// A validation answer read from its body.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TwitchValidationAnswer {
    /// The grant's user and login (absent or `null`: none), and the lifetime
    /// Twitch stated (`None`: none).
    Accepted {
        user_id: String,
        login: Option<String>,
        lifetime_ms: Option<i64>,
    },
    Failed {
        failure: TwitchAuthFailure,
    },
}

/// A token answer read from its body. The tokens are secrets.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TwitchTokenAnswer {
    Accepted {
        access_token: String,
        refresh_token: String,
        lifetime_ms: Option<i64>,
    },
    Failed {
        failure: TwitchAuthFailure,
    },
}

/// A string field of 1 to `max` UTF-16 units, as Android and the browser
/// count them.
fn bounded<'a>(fields: &'a Map<String, Value>, key: &str, max: usize) -> Option<&'a str> {
    fields
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| (1..=max).contains(&value.encode_utf16().count()))
}

/// An `error` or `message` field that is present and not `null`.
fn error_fields(fields: &Map<String, Value>) -> bool {
    ["error", "message"]
        .iter()
        .any(|key| fields.get(*key).is_some_and(|value| !value.is_null()))
}

/// A list of strings, or `None` for anything else.
fn names(fields: &Map<String, Value>, key: &str) -> Option<Vec<String>> {
    fields
        .get(key)?
        .as_array()?
        .iter()
        .map(|value| value.as_str().map(str::to_owned))
        .collect()
}

/// A numeric field: omitted, `null`, a JSON integer that fits 64 bits, or
/// anything else.
fn number(fields: &Map<String, Value>, key: &str) -> TwitchNumberField {
    match fields.get(key) {
        None => TwitchNumberField::Omitted,
        Some(Value::Null) => TwitchNumberField::Null,
        Some(Value::Number(value)) => value.as_i64().map_or(TwitchNumberField::Other, |value| {
            TwitchNumberField::Integer { value }
        }),
        Some(_) => TwitchNumberField::Other,
    }
}

/// A 200 answer's object; another status reads none. `None` for a 200 body
/// that is not a JSON object within the answer limit.
fn answer(status: i32, body: Option<&str>) -> Option<Map<String, Value>> {
    if status != 200 {
        return Some(Map::new());
    }
    object(body?, RESPONSE_LIMIT_BYTES as usize)
}

/// Read a validation answer (`/oauth2/validate`): only a 200 body is read,
/// and it must name this app's client, `expected_user_id` when given, the
/// catalog scope alone, a well-formed login if any and a lifetime
/// ([`twitch_validation_response`]). A 200 body that is not a JSON object is
/// malformed.
#[export]
pub fn twitch_validation_answer(
    status: i32,
    body: Option<String>,
    expected_user_id: Option<String>,
) -> TwitchValidationAnswer {
    let Some(fields) = answer(status, body.as_deref()) else {
        return TwitchValidationAnswer::Failed {
            failure: TwitchAuthFailure::InvalidResponse,
        };
    };
    let client = match bounded(&fields, "client_id", 64) {
        None => TwitchFieldMatch::Invalid,
        Some(SMART_TV_CLIENT_ID) => TwitchFieldMatch::Match,
        Some(_) => TwitchFieldMatch::Mismatch,
    };
    let user_id =
        bounded(&fields, "user_id", 128).filter(|user| twitch_grant_user_valid((*user).to_owned()));
    let user = match (user_id, expected_user_id.as_deref()) {
        (None, _) => TwitchFieldMatch::Invalid,
        (Some(user), Some(expected)) if user != expected => TwitchFieldMatch::Mismatch,
        _ => TwitchFieldMatch::Match,
    };
    let login = match fields.get("login") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(login)) if twitch_login_valid(login) => Ok(Some(login.clone())),
        Some(_) => Err(()),
    };
    let outcome = twitch_validation_response(TwitchValidationResponse {
        status,
        error_fields: error_fields(&fields),
        client,
        user,
        scopes: names(&fields, "scopes"),
        login_valid: login.is_ok(),
        expires_in: number(&fields, "expires_in"),
    });
    match (outcome, user_id, login) {
        (TwitchResponseOutcome::Accepted { lifetime_ms }, Some(user_id), Ok(login)) => {
            TwitchValidationAnswer::Accepted {
                user_id: user_id.to_owned(),
                login,
                lifetime_ms,
            }
        }
        (TwitchResponseOutcome::Failed { failure }, _, _) => {
            TwitchValidationAnswer::Failed { failure }
        }
        _ => TwitchValidationAnswer::Failed {
            failure: TwitchAuthFailure::InvalidResponse,
        },
    }
}

/// Read a token answer (a device grant or a refresh) and reveal its tokens:
/// only a 200 body is read, and it must be a bearer answer for the catalog
/// scope alone with well-formed tokens and lifetime
/// ([`twitch_token_response`]). A 200 body that is not a JSON object is
/// malformed.
#[export]
pub fn reveal_twitch_token_answer(status: i32, body: Option<String>) -> TwitchTokenAnswer {
    let Some(fields) = answer(status, body.as_deref()) else {
        return TwitchTokenAnswer::Failed {
            failure: TwitchAuthFailure::InvalidResponse,
        };
    };
    let token = |key| fields.get(key).and_then(Value::as_str).map(str::to_owned);
    let access = token("access_token").filter(|value| twitch_access_token_valid(value.clone()));
    let refresh = token("refresh_token").filter(|value| twitch_refresh_token_valid(value.clone()));
    let outcome = twitch_token_response(TwitchTokenResponse {
        status,
        error_fields: error_fields(&fields),
        token_type: token("token_type"),
        scope: names(&fields, "scope"),
        credentials_valid: access.is_some() && refresh.is_some(),
        expires_in: number(&fields, "expires_in"),
    });
    match (outcome, access, refresh) {
        (
            TwitchResponseOutcome::Accepted { lifetime_ms },
            Some(access_token),
            Some(refresh_token),
        ) => TwitchTokenAnswer::Accepted {
            access_token,
            refresh_token,
            lifetime_ms,
        },
        (TwitchResponseOutcome::Failed { failure }, _, _) => TwitchTokenAnswer::Failed { failure },
        _ => TwitchTokenAnswer::Failed {
            failure: TwitchAuthFailure::InvalidResponse,
        },
    }
}

/// A device challenge: what Twitch answered a device code request with. The
/// device code is a secret; the user code and link are shown.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchDeviceChallenge {
    pub device_code: String,
    pub user_code: String,
    /// The link and QR code that open Twitch's activation page with the code
    /// filled in ([`twitch_activation_link`]).
    pub activation_link: String,
    pub timing: TwitchDeviceTiming,
}

/// Read a device code answer (Android's `parseDeviceChallenge`): only a 200
/// body is read, and it must be a JSON object with a device code, a user
/// code, Twitch's activation page for it and a timing the core accepts
/// ([`twitch_device_challenge`]). `None` for any other answer, whose status
/// `TwitchSignInEvent::DeviceCode` reads first.
#[export]
pub fn reveal_twitch_device_challenge(
    status: i32,
    body: Option<String>,
) -> Option<TwitchDeviceChallenge> {
    if status != 200 {
        return None;
    }
    let fields = answer(status, body.as_deref())?;
    let device_code = string(&fields, "device_code")?.to_owned();
    let user_code = string(&fields, "user_code")?.to_owned();
    let verification_uri = string(&fields, "verification_uri")?.to_owned();
    if !twitch_device_code_valid(device_code.clone()) {
        return None;
    }
    Some(TwitchDeviceChallenge {
        activation_link: twitch_activation_link(verification_uri, user_code.clone())?,
        timing: twitch_device_challenge(
            number(&fields, "expires_in"),
            number(&fields, "interval"),
        )?,
        device_code,
        user_code,
    })
}

/// A device poll answer's `error` and `message` fields, for
/// `TwitchSignInEvent::PollAnswer`.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchDevicePollFields {
    pub error: TwitchCodeField,
    pub message: TwitchCodeField,
}

/// Read a device poll answer's error codes. A 200 answer's are read too, and
/// its tokens by [`reveal_twitch_token_answer`]; a status whose body is not
/// read ([`twitch_oauth_reads_body`]) has none. `None` when a body that is
/// read is not a JSON object within the answer limit: the sign-in has failed
/// with an invalid response.
#[export]
pub fn twitch_device_poll_fields(
    status: i32,
    body: Option<String>,
) -> Option<TwitchDevicePollFields> {
    let fields = if twitch_oauth_reads_body(TwitchOauthEndpoint::Token, status) {
        object(body.as_deref()?, RESPONSE_LIMIT_BYTES as usize)?
    } else {
        Map::new()
    };
    let code = |key| match fields.get(key) {
        None => TwitchCodeField::Omitted,
        Some(Value::String(value)) => TwitchCodeField::Text {
            value: value.clone(),
        },
        Some(_) => TwitchCodeField::Other,
    };
    Some(TwitchDevicePollFields {
        error: code("error"),
        message: code("message"),
    })
}
