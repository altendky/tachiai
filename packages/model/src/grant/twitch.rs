//! The Twitch catalog grant: one record per provider instance, and the
//! validation of Twitch's token and validate responses.
//!
//! Follows Android (`TwitchCatalogGrantStore`, `TwitchCatalogAuthorization`)
//! with the web's extra fields reconciled:
//!
//! - states `ready`, `refreshing`, `reconnect` and `cleared`; only `ready`
//!   holds a credential pair;
//! - the refresh marker (`refreshing`) holds no usable credentials, so the
//!   single-use refresh token is durably gone before its request; it keeps the
//!   old access token only as `retiringAccessToken`, so Reconnect or Forget
//!   after a lost or rejected refresh can revoke it; a successful refresh
//!   drops it without a revocation;
//! - the generation (a UUID) changes when the pair changes: connect, refresh,
//!   reconnect marker and forget. The core has no randomness, so callers pass
//!   each new generation;
//! - Forget writes `cleared`; the record is never deleted, so a stale
//!   writer's compare-and-set on `(generation, state)` fails;
//! - `retiringAccessToken` keeps a replaced access token only until its revoke
//!   attempt (decision Q4), never for requests. There is one: a transition
//!   that ends a pair replaces a token still awaiting its attempt;
//! - a record bound to another client decodes as a client mismatch without
//!   reading anything else.

use std::fmt;
use std::sync::Arc;

use crate::document::DocumentType;
use crate::error::{DocumentError, ModelError, Reason, RecordError};
use crate::export;
use crate::id::{ABEMA_PROVIDER_ID, is_token, is_uuid};
use crate::json::{self, ExtraField, Json, ObjectReader, ObjectWriter};
use crate::limits::MAX_MS;
use crate::secret::Secret;

pub const TWITCH_GRANT: DocumentType = DocumentType {
    format: "tachiai-twitch-grant",
    major: 1,
    minor: 0,
    max_bytes: MAX_TWITCH_GRANT_DOCUMENT_BYTES,
};
pub const MAX_TWITCH_GRANT_DOCUMENT_BYTES: usize = 16 * 1024;

/// Twitch's Smart TV client, the only client Tachiai's grants are bound to.
pub const TWITCH_CLIENT_ID: &str = "ue6666qo983tsx6so1t0vnawi233wa";
/// The one scope a catalog grant holds.
pub const TWITCH_SCOPE: &str = "user:read:follows";
pub const MAX_TWITCH_TOKEN: usize = 2048;
/// A provider-stated lifetime: at most `2^31 - 1` seconds.
pub const MAX_TWITCH_LIFETIME_MS: i64 = 2_147_483_647 * 1000;
/// The largest token or validate response body read, in bytes.
pub const MAX_TWITCH_RESPONSE_BYTES: usize = 16 * 1024;

/// `[A-Za-z0-9._~+/=-]{1,2048}`.
pub fn valid_access_token(value: &str) -> bool {
    (1..=MAX_TWITCH_TOKEN).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._~+/=-".contains(&byte))
}

/// Printable ASCII (0x21–0x7E), 1..=2048.
pub fn valid_refresh_token(value: &str) -> bool {
    (1..=MAX_TWITCH_TOKEN).contains(&value.len())
        && value.bytes().all(|byte| (0x21..=0x7E).contains(&byte))
}

/// `[A-Za-z0-9_-]{1,128}`.
pub fn valid_user_id(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// `[a-z0-9_]{1,64}`.
pub fn valid_login(value: &str) -> bool {
    (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_')
}

/// `[A-Za-z0-9]{10,64}`.
pub fn valid_client_id(value: &str) -> bool {
    (10..=64).contains(&value.len()) && value.bytes().all(|byte| byte.is_ascii_alphanumeric())
}

// ---------------------------------------------------------------------------
// Token and validate responses
// ---------------------------------------------------------------------------

/// Why a Twitch token or validate response was refused.
#[export(error)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TwitchResponseError {
    /// A status other than 200.
    Http,
    /// A malformed body, an error field, or a field of the wrong type or form.
    Invalid,
    /// The scopes are not exactly `user:read:follows`.
    ScopeMismatch,
    /// The token belongs to another client.
    ClientMismatch,
    /// The token belongs to another user than expected.
    UserMismatch,
}

/// A token response's credential pair. Opaque: it holds secrets.
#[export(opaque)]
#[derive(Clone, PartialEq, Eq)]
pub struct TwitchTokenGrant {
    access_token: Secret,
    refresh_token: Secret,
    expires_in_ms: Option<i64>,
}

impl fmt::Debug for TwitchTokenGrant {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TwitchTokenGrant")
            .field("expires_in_ms", &self.expires_in_ms)
            .finish_non_exhaustive()
    }
}

/// The public part of a token response.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TwitchTokenInfo {
    /// The provider-stated lifetime, or `None` when Twitch states none.
    pub expires_in_ms: Option<i64>,
}

/// A validated access token's account and provider-stated lifetime.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TwitchValidation {
    pub user_id: String,
    pub login: Option<String>,
    /// The provider-stated lifetime, or `None` when Twitch states none.
    pub expires_in_ms: Option<i64>,
}

impl TwitchValidation {
    fn check(&self, path: &str) -> Result<(), ModelError> {
        let at = |name: &str| crate::error::field(path, name);
        if !valid_user_id(&self.user_id) {
            return Err(ModelError::new(at("userId"), Reason::Pattern));
        }
        if self
            .login
            .as_deref()
            .is_some_and(|login| !valid_login(login))
        {
            return Err(ModelError::new(at("login"), Reason::Pattern));
        }
        if self
            .expires_in_ms
            .is_some_and(|lifetime| !(1..=MAX_TWITCH_LIFETIME_MS).contains(&lifetime))
        {
            return Err(ModelError::new(at("expiresInMs"), Reason::OutOfRange));
        }
        Ok(())
    }
}

/// The response's fields, after the status, size and error-field checks.
fn accepted(status: u16, body: &[u8]) -> Result<Vec<(String, Json)>, TwitchResponseError> {
    if status != 200 {
        return Err(TwitchResponseError::Http);
    }
    if body.len() > MAX_TWITCH_RESPONSE_BYTES {
        return Err(TwitchResponseError::Invalid);
    }
    let Some(Json::Object(fields)) = json::parse(body) else {
        return Err(TwitchResponseError::Invalid);
    };
    let present = |name: &str| {
        fields
            .iter()
            .any(|(key, value)| key == name && *value != Json::Null)
    };
    if present("error") || present("message") {
        return Err(TwitchResponseError::Invalid);
    }
    Ok(fields)
}

fn get<'a>(fields: &'a [(String, Json)], name: &str) -> Option<&'a Json> {
    fields
        .iter()
        .find(|(key, _)| key == name)
        .map(|(_, value)| value)
}

/// A string of `1..=max` UTF-16 units.
fn string<'a>(
    fields: &'a [(String, Json)],
    name: &str,
    max: usize,
) -> Result<&'a str, TwitchResponseError> {
    match get(fields, name) {
        Some(Json::String(text)) if (1..=max).contains(&crate::text::utf16_len(text)) => Ok(text),
        _ => Err(TwitchResponseError::Invalid),
    }
}

/// `expires_in`: an integer; zero means Twitch states no lifetime.
fn lifetime(value: Option<&Json>) -> Result<Option<i64>, TwitchResponseError> {
    match value {
        Some(Json::Int(0)) => Ok(None),
        Some(Json::Int(seconds)) if (1..=2_147_483_647).contains(seconds) => {
            Ok(Some(*seconds as i64 * 1000))
        }
        _ => Err(TwitchResponseError::Invalid),
    }
}

fn scopes(value: Option<&Json>) -> Result<(), TwitchResponseError> {
    let Some(Json::Array(items)) = value else {
        return Err(TwitchResponseError::Invalid);
    };
    if items.iter().any(|item| !matches!(item, Json::String(_))) {
        return Err(TwitchResponseError::Invalid);
    }
    match items.as_slice() {
        [Json::String(scope)] if scope == TWITCH_SCOPE => Ok(()),
        _ => Err(TwitchResponseError::ScopeMismatch),
    }
}

/// Validates a token (device-code or refresh) response.
///
/// Status 200; `error` and `message` absent or null; `token_type` `bearer`
/// ignoring ASCII case; `scope` exactly `["user:read:follows"]`; valid
/// `access_token` and `refresh_token`; `expires_in` optional, an integer, 0
/// for no lifetime, otherwise `1..=2^31-1` seconds (null, negative and
/// fractional values such as `3600.0` are refused).
pub fn token_response(status: u16, body: &[u8]) -> Result<TwitchTokenGrant, TwitchResponseError> {
    let mut fields = accepted(status, body)?;
    match get(&fields, "token_type") {
        Some(Json::String(kind)) if kind.eq_ignore_ascii_case("bearer") => {}
        _ => return Err(TwitchResponseError::Invalid),
    }
    scopes(get(&fields, "scope"))?;
    let access = string(&fields, "access_token", MAX_TWITCH_TOKEN)?;
    let refresh = string(&fields, "refresh_token", MAX_TWITCH_TOKEN)?;
    if !valid_access_token(access) || !valid_refresh_token(refresh) {
        return Err(TwitchResponseError::Invalid);
    }
    let access_token = Secret::new(access);
    let refresh_token = Secret::new(refresh);
    let expires_in_ms = match get(&fields, "expires_in") {
        None => None,
        present => lifetime(present)?,
    };
    for (_, value) in &mut fields {
        json::wipe(value);
    }
    Ok(TwitchTokenGrant {
        access_token,
        refresh_token,
        expires_in_ms,
    })
}

/// Validates a validate response for the Smart TV client.
///
/// `client_id` must be the Smart TV client (`ClientMismatch`); `user_id`
/// valid and, when `expected_user` is given, equal to it (`UserMismatch`);
/// `scopes` exactly the required set; `login` optional, JSON `null`
/// accepted; `expires_in` required, 0 for no lifetime.
pub fn validate_response(
    status: u16,
    body: &[u8],
    expected_user: Option<&str>,
) -> Result<TwitchValidation, TwitchResponseError> {
    let fields = accepted(status, body)?;
    if string(&fields, "client_id", 64)? != TWITCH_CLIENT_ID {
        return Err(TwitchResponseError::ClientMismatch);
    }
    let user = string(&fields, "user_id", 128)?;
    if !valid_user_id(user) {
        return Err(TwitchResponseError::Invalid);
    }
    if expected_user.is_some_and(|expected| expected != user) {
        return Err(TwitchResponseError::UserMismatch);
    }
    scopes(get(&fields, "scopes"))?;
    let login = match get(&fields, "login") {
        None | Some(Json::Null) => None,
        Some(Json::String(login)) if valid_login(login) => Some(login.clone()),
        Some(_) => return Err(TwitchResponseError::Invalid),
    };
    Ok(TwitchValidation {
        user_id: user.to_owned(),
        login,
        expires_in_ms: lifetime(get(&fields, "expires_in"))?,
    })
}

/// Validates a token response (see the design's token-response rules).
#[export]
pub fn parse_twitch_token_response(
    status: u16,
    body: Vec<u8>,
) -> Result<Arc<TwitchTokenGrant>, TwitchResponseError> {
    let body = zeroize::Zeroizing::new(body);
    token_response(status, &body).map(Arc::new)
}

/// Validates a validate response; `expected_user` is the stored grant's user.
#[export]
pub fn parse_twitch_validate_response(
    status: u16,
    body: Vec<u8>,
    expected_user: Option<String>,
) -> Result<TwitchValidation, TwitchResponseError> {
    let body = zeroize::Zeroizing::new(body);
    validate_response(status, &body, expected_user.as_deref())
}

/// The public part of a parsed token response.
#[export]
pub fn twitch_token_info(token: &TwitchTokenGrant) -> TwitchTokenInfo {
    TwitchTokenInfo {
        expires_in_ms: token.expires_in_ms,
    }
}

/// The new access token, for the validate request that must accept it.
#[export]
pub fn reveal_twitch_token_access_token(token: &TwitchTokenGrant) -> String {
    token.access_token.reveal().to_owned()
}

/// A credential pair from a token response the platform checked itself
/// (Android classifies the response in the core and keeps its text native).
/// The tokens follow the token-response rules; `expires_in_ms` is the
/// provider-stated lifetime, `None` when Twitch stated none.
pub fn token_grant(
    access_token: &str,
    refresh_token: &str,
    expires_in_ms: Option<i64>,
) -> Result<TwitchTokenGrant, TwitchResponseError> {
    if !valid_access_token(access_token)
        || !valid_refresh_token(refresh_token)
        || expires_in_ms.is_some_and(|lifetime| !(1..=MAX_TWITCH_LIFETIME_MS).contains(&lifetime))
    {
        return Err(TwitchResponseError::Invalid);
    }
    Ok(TwitchTokenGrant {
        access_token: Secret::new(access_token),
        refresh_token: Secret::new(refresh_token),
        expires_in_ms,
    })
}

/// A credential pair the platform accepted from a token response it checked
/// itself; see [`token_grant`].
#[export]
pub fn twitch_token_grant(
    access_token: String,
    refresh_token: String,
    expires_in_ms: Option<i64>,
) -> Result<Arc<TwitchTokenGrant>, TwitchResponseError> {
    let access_token = zeroize::Zeroizing::new(access_token);
    let refresh_token = zeroize::Zeroizing::new(refresh_token);
    token_grant(&access_token, &refresh_token, expires_in_ms).map(Arc::new)
}

// ---------------------------------------------------------------------------
// The grant record
// ---------------------------------------------------------------------------

/// A Twitch grant record's state.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TwitchGrantState {
    /// Holds a usable credential pair.
    Ready,
    /// Written before a single-use refresh request; holds no credentials.
    Refreshing,
    /// Connection required: a connection attempt's marker, or a rejected grant.
    Reconnect,
    /// Forgotten.
    Cleared,
    /// A state from a newer version; the record is kept but not usable.
    Unsupported { token: String },
}

impl TwitchGrantState {
    fn token(&self) -> &str {
        match self {
            TwitchGrantState::Ready => "ready",
            TwitchGrantState::Refreshing => "refreshing",
            TwitchGrantState::Reconnect => "reconnect",
            TwitchGrantState::Cleared => "cleared",
            TwitchGrantState::Unsupported { token } => token,
        }
    }

    fn from_token(token: &str) -> Option<Self> {
        Some(match token {
            "ready" => TwitchGrantState::Ready,
            "refreshing" => TwitchGrantState::Refreshing,
            "reconnect" => TwitchGrantState::Reconnect,
            "cleared" => TwitchGrantState::Cleared,
            _ if is_token(token) => TwitchGrantState::Unsupported {
                token: token.to_owned(),
            },
            _ => return None,
        })
    }
}

/// A ready grant's account and credential pair.
#[derive(Clone, PartialEq, Eq)]
struct Ready {
    user_id: String,
    /// A display cache only.
    login: Option<String>,
    /// Wall time when the pair was accepted.
    saved_at_ms: i64,
    /// The provider-stated bound; `None` when Twitch stated no lifetime.
    provider_expires_at_ms: Option<i64>,
    access_token: Secret,
    refresh_token: Secret,
    extra: Vec<ExtraField>,
}

#[derive(Clone, PartialEq, Eq)]
struct Bound {
    generation: String,
    state: TwitchGrantState,
    ready: Option<Ready>,
    retiring_access_token: Option<Secret>,
}

#[derive(Clone, PartialEq, Eq)]
enum Body {
    /// Bound to the Smart TV client.
    Bound(Bound),
    /// Bound to another client: nothing else was read.
    OtherClient { client_id: String },
}

/// One instance's Twitch grant record. Opaque: it holds secrets.
#[export(opaque)]
#[derive(Clone, PartialEq, Eq)]
pub struct TwitchGrantRecord {
    instance: String,
    body: Body,
    stored_minor: u32,
    extra: Vec<ExtraField>,
}

/// Prints only the instance, state and generation; unknown fields may hold
/// secrets from a newer version, so they are not printed either.
impl fmt::Debug for TwitchGrantRecord {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut debug = f.debug_struct("TwitchGrantRecord");
        debug.field("instance", &self.instance);
        match &self.body {
            Body::Bound(bound) => debug
                .field("generation", &bound.generation)
                .field("state", &bound.state),
            Body::OtherClient { .. } => debug.field("client_mismatch", &true),
        };
        debug.finish_non_exhaustive()
    }
}

/// The public part of a Twitch grant record.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TwitchGrantInfo {
    pub instance: String,
    /// The record is bound to another client: it needs an explicit
    /// reconnection, and nothing else in it was read.
    pub client_mismatch: bool,
    pub generation: Option<String>,
    pub state: Option<TwitchGrantState>,
    pub user_id: Option<String>,
    pub login: Option<String>,
    pub saved_at_ms: Option<i64>,
    pub provider_expires_at_ms: Option<i64>,
    /// A replaced access token awaits its revoke attempt.
    pub retiring_access_token: bool,
}

/// Why a grant transition was refused.
#[export(error)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TwitchGrantError {
    /// The record is bound to another client.
    ClientMismatch,
    /// The record's state does not allow the transition.
    State,
    /// The clock is before the pair's acceptance, or at or after its bound.
    Expiry,
    /// An argument is invalid.
    Invalid { error: ModelError },
}

impl From<ModelError> for TwitchGrantError {
    fn from(error: ModelError) -> Self {
        TwitchGrantError::Invalid { error }
    }
}

fn check_instance(instance: &str, path: &str) -> Result<(), ModelError> {
    if !is_uuid(instance) {
        return Err(ModelError::new(path, Reason::Pattern));
    }
    if instance == ABEMA_PROVIDER_ID {
        return Err(ModelError::new(path, Reason::ReservedId));
    }
    Ok(())
}

fn check_generation(generation: &str, path: &str) -> Result<(), ModelError> {
    if is_uuid(generation) {
        Ok(())
    } else {
        Err(ModelError::new(path, Reason::Pattern))
    }
}

fn check_ready(ready: &Ready, path: &str) -> Result<(), ModelError> {
    let at = |name: &str| crate::error::field(path, name);
    if !valid_user_id(&ready.user_id) {
        return Err(ModelError::new(at("userId"), Reason::Pattern));
    }
    if ready
        .login
        .as_deref()
        .is_some_and(|login| !valid_login(login))
    {
        return Err(ModelError::new(at("login"), Reason::Pattern));
    }
    if !(0..=MAX_MS).contains(&ready.saved_at_ms) {
        return Err(ModelError::new(at("savedAtMs"), Reason::OutOfRange));
    }
    if let Some(expires) = ready.provider_expires_at_ms
        && (expires <= ready.saved_at_ms
            || expires > MAX_MS
            || expires - ready.saved_at_ms > MAX_TWITCH_LIFETIME_MS)
    {
        return Err(ModelError::new(
            at("providerExpiresAtMs"),
            Reason::OutOfRange,
        ));
    }
    if !valid_access_token(ready.access_token.reveal()) {
        return Err(ModelError::new(at("accessToken"), Reason::Pattern));
    }
    if !valid_refresh_token(ready.refresh_token.reveal()) {
        return Err(ModelError::new(at("refreshToken"), Reason::Pattern));
    }
    Ok(())
}

fn check_retiring(bound: &Bound) -> Result<(), ModelError> {
    if let Some(retiring) = &bound.retiring_access_token {
        if !valid_access_token(retiring.reveal()) {
            return Err(ModelError::new("retiringAccessToken", Reason::Pattern));
        }
        if bound
            .ready
            .as_ref()
            .is_some_and(|ready| ready.access_token == *retiring)
        {
            return Err(ModelError::new("retiringAccessToken", Reason::Duplicate));
        }
    }
    Ok(())
}

/// A legacy store's decoded ready pair, for [`TwitchGrantRecord::from_legacy`].
pub struct LegacyTwitchReady {
    pub user_id: String,
    pub login: Option<String>,
    pub saved_at_ms: i64,
    pub provider_expires_at_ms: Option<i64>,
    pub access_token: Secret,
    pub refresh_token: Secret,
}

impl TwitchGrantRecord {
    fn bound(&self) -> Result<&Bound, TwitchGrantError> {
        match &self.body {
            Body::Bound(bound) => Ok(bound),
            Body::OtherClient { .. } => Err(TwitchGrantError::ClientMismatch),
        }
    }

    fn with(&self, bound: Bound) -> Self {
        Self {
            body: Body::Bound(bound),
            ..self.clone()
        }
    }

    /// A marker for a new connection attempt, with no previous record.
    pub fn connecting(instance: &str, generation: &str) -> Result<Self, ModelError> {
        Self::marker(instance, generation, TwitchGrantState::Reconnect)
    }

    /// A forgotten record, with no previous record (or one that could not be
    /// read: explicit Forget may replace a corrupt record).
    pub fn cleared(instance: &str, generation: &str) -> Result<Self, ModelError> {
        Self::marker(instance, generation, TwitchGrantState::Cleared)
    }

    fn marker(
        instance: &str,
        generation: &str,
        state: TwitchGrantState,
    ) -> Result<Self, ModelError> {
        check_instance(instance, "instance")?;
        check_generation(generation, "generation")?;
        Ok(Self {
            instance: instance.to_owned(),
            body: Body::Bound(Bound {
                generation: generation.to_owned(),
                state,
                ready: None,
                retiring_access_token: None,
            }),
            stored_minor: 0,
            extra: Vec::new(),
        })
    }

    /// A record bound to another client, as a legacy store held it.
    pub fn other_client(instance: &str, client_id: &str) -> Result<Self, ModelError> {
        check_instance(instance, "instance")?;
        if !valid_client_id(client_id) || client_id == TWITCH_CLIENT_ID {
            return Err(ModelError::new("clientId", Reason::Pattern));
        }
        Ok(Self {
            instance: instance.to_owned(),
            body: Body::OtherClient {
                client_id: client_id.to_owned(),
            },
            stored_minor: 0,
            extra: Vec::new(),
        })
    }

    /// A record from a legacy store's decoded fields (for migrations): the
    /// generation is kept exactly, and only `ready` carries a pair.
    pub fn from_legacy(
        instance: &str,
        generation: &str,
        state: TwitchGrantState,
        ready: Option<LegacyTwitchReady>,
        retiring_access_token: Option<Secret>,
    ) -> Result<Self, ModelError> {
        let mut record = Self::marker(instance, generation, state)?;
        let ready = ready.map(|legacy| Ready {
            user_id: legacy.user_id,
            login: legacy.login,
            saved_at_ms: legacy.saved_at_ms,
            provider_expires_at_ms: legacy.provider_expires_at_ms,
            access_token: legacy.access_token,
            refresh_token: legacy.refresh_token,
            extra: Vec::new(),
        });
        if let Body::Bound(bound) = &mut record.body {
            bound.ready = ready;
            bound.retiring_access_token = retiring_access_token;
            check_bound(bound)?;
        }
        Ok(record)
    }

    pub fn info(&self) -> TwitchGrantInfo {
        let mut info = TwitchGrantInfo {
            instance: self.instance.clone(),
            client_mismatch: false,
            generation: None,
            state: None,
            user_id: None,
            login: None,
            saved_at_ms: None,
            provider_expires_at_ms: None,
            retiring_access_token: false,
        };
        match &self.body {
            Body::OtherClient { .. } => info.client_mismatch = true,
            Body::Bound(bound) => {
                info.generation = Some(bound.generation.clone());
                info.state = Some(bound.state.clone());
                info.retiring_access_token = bound.retiring_access_token.is_some();
                if let Some(ready) = &bound.ready {
                    info.user_id = Some(ready.user_id.clone());
                    info.login = ready.login.clone();
                    info.saved_at_ms = Some(ready.saved_at_ms);
                    info.provider_expires_at_ms = ready.provider_expires_at_ms;
                }
            }
        }
        info
    }

    /// The ready pair, when the record is `ready`.
    fn ready(&self) -> Option<&Ready> {
        match &self.body {
            Body::Bound(Bound {
                state: TwitchGrantState::Ready,
                ready,
                ..
            }) => ready.as_ref(),
            _ => None,
        }
    }

    /// The access token an ending pair leaves for revocation: the ready
    /// access token, otherwise any token already awaiting revocation.
    fn retiring_after(&self) -> Option<Secret> {
        match &self.body {
            Body::Bound(bound) => self
                .ready()
                .map(|ready| ready.access_token.clone())
                .or_else(|| bound.retiring_access_token.clone()),
            Body::OtherClient { .. } => None,
        }
    }

    /// A reconnect marker with a new generation, replacing any record (a
    /// connection attempt, or a grant Twitch rejected). A ready access token
    /// is kept for revocation (decision Q4).
    pub fn reconnecting(&self, generation: &str) -> Result<Self, ModelError> {
        check_generation(generation, "generation")?;
        Ok(self.with(Bound {
            generation: generation.to_owned(),
            state: TwitchGrantState::Reconnect,
            ready: None,
            retiring_access_token: self.retiring_after(),
        }))
    }

    /// Forget: `cleared` with a new generation. A ready access token is kept
    /// for revocation (decision Q4).
    pub fn forgotten(&self, generation: &str) -> Result<Self, ModelError> {
        check_generation(generation, "generation")?;
        Ok(self.with(Bound {
            generation: generation.to_owned(),
            state: TwitchGrantState::Cleared,
            ready: None,
            retiring_access_token: self.retiring_after(),
        }))
    }

    /// The refresh marker, written before the single-use refresh request: the
    /// same generation and no credentials. The caller keeps the pair it read
    /// from the ready record in memory for the request. The old access token
    /// is kept for revocation by Reconnect or Forget if the refresh is lost or
    /// rejected (decision Q4); completing the refresh drops it.
    pub fn begin_refresh(&self) -> Result<Self, TwitchGrantError> {
        let bound = self.bound()?;
        if self.ready().is_none() {
            return Err(TwitchGrantError::State);
        }
        Ok(self.with(Bound {
            generation: bound.generation.clone(),
            state: TwitchGrantState::Refreshing,
            ready: None,
            retiring_access_token: self.retiring_after(),
        }))
    }

    /// A reconnect marker with the same generation in place of a ready pair
    /// that was written but could not be kept (its owner was superseded or its
    /// clock moved past it). Its access token is kept for revocation
    /// (decision Q4).
    pub fn abandoned(&self) -> Result<Self, TwitchGrantError> {
        let bound = self.bound()?;
        if self.ready().is_none() {
            return Err(TwitchGrantError::State);
        }
        Ok(self.with(Bound {
            generation: bound.generation.clone(),
            state: TwitchGrantState::Reconnect,
            ready: None,
            retiring_access_token: self.retiring_after(),
        }))
    }

    /// The ready record after a validated token response.
    ///
    /// `saved_at_ms` is the wall time of acceptance. `provider_expires_at_ms`
    /// is the provider-stated bound projected onto the wall clock: absent
    /// exactly when neither response stated a lifetime, otherwise after
    /// `saved_at_ms` and no later than the shorter stated lifetime from it.
    fn accept(
        &self,
        generation: String,
        token: &TwitchTokenGrant,
        validation: &TwitchValidation,
        saved_at_ms: i64,
        provider_expires_at_ms: Option<i64>,
    ) -> Result<Self, TwitchGrantError> {
        let bound = self.bound()?;
        validation.check("validation")?;
        if !(0..=MAX_MS).contains(&saved_at_ms) {
            return Err(ModelError::new("savedAtMs", Reason::OutOfRange).into());
        }
        let stated = [token.expires_in_ms, validation.expires_in_ms]
            .into_iter()
            .flatten()
            .min();
        match (stated, provider_expires_at_ms) {
            (None, None) => {}
            (Some(lifetime), Some(expires))
                if expires > saved_at_ms
                    && expires - saved_at_ms <= lifetime
                    && expires <= MAX_MS => {}
            (Some(_), Some(_)) => {
                return Err(ModelError::new("providerExpiresAtMs", Reason::OutOfRange).into());
            }
            _ => return Err(ModelError::new("providerExpiresAtMs", Reason::State).into()),
        }
        let ready = Ready {
            user_id: validation.user_id.clone(),
            login: validation.login.clone(),
            saved_at_ms,
            provider_expires_at_ms,
            access_token: token.access_token.clone(),
            refresh_token: token.refresh_token.clone(),
            extra: Vec::new(),
        };
        // A retiring token that is the new access token is no longer retiring.
        let retiring = bound
            .retiring_access_token
            .clone()
            .filter(|retiring| *retiring != ready.access_token);
        Ok(self.with(Bound {
            generation,
            state: TwitchGrantState::Ready,
            ready: Some(ready),
            retiring_access_token: retiring,
        }))
    }

    /// Completes a connection: the reconnect marker's generation is kept.
    pub fn complete_connection(
        &self,
        token: &TwitchTokenGrant,
        validation: &TwitchValidation,
        saved_at_ms: i64,
        provider_expires_at_ms: Option<i64>,
    ) -> Result<Self, TwitchGrantError> {
        let bound = self.bound()?;
        if bound.state != TwitchGrantState::Reconnect {
            return Err(TwitchGrantError::State);
        }
        let generation = bound.generation.clone();
        self.accept(
            generation,
            token,
            validation,
            saved_at_ms,
            provider_expires_at_ms,
        )
    }

    /// Completes a refresh from the refresh marker, with a new generation.
    /// The old access token the marker kept is dropped without a revocation:
    /// decision Q4 revokes on Reconnect and Forget, not after a refresh.
    pub fn complete_refresh(
        &self,
        token: &TwitchTokenGrant,
        validation: &TwitchValidation,
        generation: &str,
        saved_at_ms: i64,
        provider_expires_at_ms: Option<i64>,
    ) -> Result<Self, TwitchGrantError> {
        let bound = self.bound()?;
        if bound.state != TwitchGrantState::Refreshing {
            return Err(TwitchGrantError::State);
        }
        check_generation(generation, "generation")?;
        if generation == bound.generation {
            return Err(ModelError::new("generation", Reason::Duplicate).into());
        }
        self.accept(
            generation.to_owned(),
            token,
            validation,
            saved_at_ms,
            provider_expires_at_ms,
        )
        .map(|ready| ready.retired())
    }

    /// Tightens the provider bound after a validation stated a lifetime:
    /// the earlier of the stored bound and `expires_at_ms`. The generation is
    /// unchanged. Refused when `now_ms` is before acceptance or at or after
    /// the resulting bound.
    pub fn tightened(&self, expires_at_ms: i64, now_ms: i64) -> Result<Self, TwitchGrantError> {
        let bound = self.bound()?;
        let Some(ready) = self.ready() else {
            return Err(TwitchGrantError::State);
        };
        if !(0..=MAX_MS).contains(&expires_at_ms) {
            return Err(ModelError::new("expiresAtMs", Reason::OutOfRange).into());
        }
        let provider = ready
            .provider_expires_at_ms
            .map_or(expires_at_ms, |stored| stored.min(expires_at_ms));
        if now_ms < ready.saved_at_ms || now_ms >= provider {
            return Err(TwitchGrantError::Expiry);
        }
        let mut ready = ready.clone();
        ready.provider_expires_at_ms = Some(provider);
        check_ready(&ready, "ready")?;
        Ok(self.with(Bound {
            ready: Some(ready),
            ..bound.clone()
        }))
    }

    /// The record after the retiring access token's revoke attempt, whether
    /// or not Twitch confirmed it.
    pub fn retired(&self) -> Self {
        match &self.body {
            Body::Bound(bound) => self.with(Bound {
                retiring_access_token: None,
                ..bound.clone()
            }),
            Body::OtherClient { .. } => self.clone(),
        }
    }

    /// The record after the revoke attempt for `token`, when it is still the
    /// retiring access token; otherwise unchanged (another transition has
    /// replaced it, and the replacement awaits its own attempt).
    pub fn retired_token(&self, token: &Secret) -> Self {
        match self.retiring_access_token() {
            Some(retiring) if retiring == token => self.retired(),
            _ => self.clone(),
        }
    }

    pub fn access_token(&self) -> Option<&Secret> {
        self.ready().map(|ready| &ready.access_token)
    }

    pub fn refresh_token(&self) -> Option<&Secret> {
        self.ready().map(|ready| &ready.refresh_token)
    }

    pub fn retiring_access_token(&self) -> Option<&Secret> {
        match &self.body {
            Body::Bound(bound) => bound.retiring_access_token.as_ref(),
            Body::OtherClient { .. } => None,
        }
    }

    /// Parses stored plaintext for the store keyed by `instance`.
    pub fn from_storage_bytes(bytes: &[u8], instance: &str) -> Result<Self, DocumentError> {
        let envelope = TWITCH_GRANT.read(bytes)?;
        let mut reader = envelope.reader;
        let stored = reader.string("instance")?;
        check_instance(&stored, "instance")?;
        if stored != instance {
            return Err(ModelError::new("instance", Reason::NotFound).into());
        }
        let client_id = reader.string("clientId")?;
        if !valid_client_id(&client_id) {
            return Err(reader.error("clientId", Reason::Pattern).into());
        }
        if client_id != TWITCH_CLIENT_ID {
            // Never interpret another client's record; nothing else is read.
            return Ok(Self {
                instance: stored,
                body: Body::OtherClient { client_id },
                stored_minor: envelope.stored_minor,
                extra: Vec::new(),
            });
        }
        let scopes = reader.array("scopes")?;
        if !matches!(scopes.as_slice(), [Json::String(scope)] if scope == TWITCH_SCOPE) {
            return Err(reader.error("scopes", Reason::Pattern).into());
        }
        let generation = reader.string("generation")?;
        check_generation(&generation, "generation")?;
        let state_text = reader.string("state")?;
        let state = TwitchGrantState::from_token(&state_text)
            .ok_or_else(|| reader.error("state", Reason::Pattern))?;
        let ready = match reader.optional("ready") {
            None => None,
            Some(value) => Some(read_ready(value)?),
        };
        let retiring_access_token = reader
            .optional_string("retiringAccessToken")?
            .map(Secret::from_string);
        let mut extra = Vec::new();
        reader.finish(&mut extra, "")?;
        let bound = Bound {
            generation,
            state,
            ready,
            retiring_access_token,
        };
        check_bound(&bound)?;
        Ok(Self {
            instance: stored,
            body: Body::Bound(bound),
            stored_minor: envelope.stored_minor,
            extra,
        })
    }

    /// Canonical storage plaintext, zeroized on drop.
    pub fn to_storage_bytes(&self) -> Result<zeroize::Zeroizing<Vec<u8>>, DocumentError> {
        check_instance(&self.instance, "instance")?;
        let writer = TWITCH_GRANT
            .writer(self.stored_minor)
            .string("instance", &self.instance);
        let writer = match &self.body {
            Body::OtherClient { client_id } => writer.string("clientId", client_id),
            Body::Bound(bound) => {
                check_bound(bound)?;
                let ready = match &bound.ready {
                    None => Json::Null,
                    Some(ready) => ObjectWriter::new()
                        .string("userId", &ready.user_id)
                        .optional_string("login", ready.login.as_deref())
                        .int("savedAtMs", ready.saved_at_ms)
                        .optional_int("providerExpiresAtMs", ready.provider_expires_at_ms)
                        .string("accessToken", ready.access_token.reveal())
                        .string("refreshToken", ready.refresh_token.reveal())
                        .finish(&ready.extra, "", "ready")?,
                };
                writer
                    .string("clientId", TWITCH_CLIENT_ID)
                    .field(
                        "scopes",
                        Json::Array(vec![Json::String(TWITCH_SCOPE.to_owned())]),
                    )
                    .string("generation", &bound.generation)
                    .string("state", bound.state.token())
                    .field("ready", ready)
                    .optional_string(
                        "retiringAccessToken",
                        bound
                            .retiring_access_token
                            .as_ref()
                            .map(|secret| secret.reveal()),
                    )
            }
        };
        let extra: &[ExtraField] = match self.body {
            Body::Bound(_) => &self.extra,
            Body::OtherClient { .. } => &[],
        };
        TWITCH_GRANT.finish_secret(writer, extra)
    }
}

fn check_bound(bound: &Bound) -> Result<(), ModelError> {
    check_generation(&bound.generation, "generation")?;
    match (&bound.state, &bound.ready) {
        (TwitchGrantState::Ready, None) => return Err(ModelError::new("ready", Reason::Missing)),
        (TwitchGrantState::Ready | TwitchGrantState::Unsupported { .. }, Some(ready)) => {
            check_ready(ready, "ready")?
        }
        (TwitchGrantState::Unsupported { .. }, None) => {}
        (_, Some(_)) => return Err(ModelError::new("ready", Reason::State)),
        (_, None) => {}
    }
    if let TwitchGrantState::Unsupported { token } = &bound.state
        && TwitchGrantState::from_token(token) != Some(bound.state.clone())
    {
        return Err(ModelError::new("state", Reason::Pattern));
    }
    check_retiring(bound)
}

fn read_ready(value: Json) -> Result<Ready, ModelError> {
    let mut reader = ObjectReader::new(value, "ready")?;
    let user_id = reader.string("userId")?;
    let login = reader.optional_string("login")?;
    let saved_at_ms = reader.ms("savedAtMs")?;
    let provider_expires_at_ms = reader.optional_int("providerExpiresAtMs", 0, MAX_MS)?;
    let access_token = Secret::from_string(reader.string("accessToken")?);
    let refresh_token = Secret::from_string(reader.string("refreshToken")?);
    let mut extra = Vec::new();
    reader.finish(&mut extra, "")?;
    let ready = Ready {
        user_id,
        login,
        saved_at_ms,
        provider_expires_at_ms,
        access_token,
        refresh_token,
        extra,
    };
    check_ready(&ready, "ready")?;
    Ok(ready)
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

/// A reconnect marker for a new connection attempt with no previous record.
#[export]
pub fn twitch_grant_connecting(
    instance: String,
    generation: String,
) -> Result<Arc<TwitchGrantRecord>, RecordError> {
    Ok(Arc::new(TwitchGrantRecord::connecting(
        &instance,
        &generation,
    )?))
}

/// A cleared record with no readable previous record (absent or corrupt).
#[export]
pub fn twitch_grant_cleared(
    instance: String,
    generation: String,
) -> Result<Arc<TwitchGrantRecord>, RecordError> {
    Ok(Arc::new(TwitchGrantRecord::cleared(
        &instance,
        &generation,
    )?))
}

/// Parses stored plaintext; `instance` is the store's key.
#[export]
pub fn twitch_grant_from_storage_bytes(
    bytes: Vec<u8>,
    instance: String,
) -> Result<Arc<TwitchGrantRecord>, DocumentError> {
    let bytes = zeroize::Zeroizing::new(bytes);
    TwitchGrantRecord::from_storage_bytes(&bytes, &instance).map(Arc::new)
}

/// Canonical storage plaintext. The caller encrypts it and then zero-fills it.
#[export]
pub fn twitch_grant_to_storage_bytes(grant: &TwitchGrantRecord) -> Result<Vec<u8>, DocumentError> {
    grant
        .to_storage_bytes()
        .map(|mut bytes| std::mem::take(&mut *bytes))
}

/// The record's public fields.
#[export]
pub fn twitch_grant_info(grant: &TwitchGrantRecord) -> TwitchGrantInfo {
    grant.info()
}

/// A reconnect marker with a new generation in place of `grant`.
#[export]
pub fn twitch_grant_reconnecting(
    grant: &TwitchGrantRecord,
    generation: String,
) -> Result<Arc<TwitchGrantRecord>, RecordError> {
    Ok(Arc::new(grant.reconnecting(&generation)?))
}

/// Forget: `cleared` with a new generation in place of `grant`.
#[export]
pub fn twitch_grant_forget(
    grant: &TwitchGrantRecord,
    generation: String,
) -> Result<Arc<TwitchGrantRecord>, RecordError> {
    Ok(Arc::new(grant.forgotten(&generation)?))
}

/// The refresh marker for a ready grant (same generation, no credentials); the
/// old access token awaits revocation by Reconnect or Forget.
#[export]
pub fn twitch_grant_begin_refresh(
    grant: &TwitchGrantRecord,
) -> Result<Arc<TwitchGrantRecord>, TwitchGrantError> {
    grant.begin_refresh().map(Arc::new)
}

/// A reconnect marker with the same generation in place of a ready pair that
/// could not be kept; its access token awaits revocation.
#[export]
pub fn twitch_grant_abandon(
    grant: &TwitchGrantRecord,
) -> Result<Arc<TwitchGrantRecord>, TwitchGrantError> {
    grant.abandoned().map(Arc::new)
}

/// The ready record completing a connection from its reconnect marker.
#[export]
pub fn twitch_grant_complete_connection(
    grant: &TwitchGrantRecord,
    token: &TwitchTokenGrant,
    validation: TwitchValidation,
    saved_at_ms: i64,
    provider_expires_at_ms: Option<i64>,
) -> Result<Arc<TwitchGrantRecord>, TwitchGrantError> {
    grant
        .complete_connection(token, &validation, saved_at_ms, provider_expires_at_ms)
        .map(Arc::new)
}

/// The ready record completing a refresh from its marker, with a new generation.
#[export]
pub fn twitch_grant_complete_refresh(
    grant: &TwitchGrantRecord,
    token: &TwitchTokenGrant,
    validation: TwitchValidation,
    generation: String,
    saved_at_ms: i64,
    provider_expires_at_ms: Option<i64>,
) -> Result<Arc<TwitchGrantRecord>, TwitchGrantError> {
    grant
        .complete_refresh(
            token,
            &validation,
            &generation,
            saved_at_ms,
            provider_expires_at_ms,
        )
        .map(Arc::new)
}

/// The ready record with its provider bound tightened to `expires_at_ms`.
#[export]
pub fn twitch_grant_tighten(
    grant: &TwitchGrantRecord,
    expires_at_ms: i64,
    now_ms: i64,
) -> Result<Arc<TwitchGrantRecord>, TwitchGrantError> {
    grant.tightened(expires_at_ms, now_ms).map(Arc::new)
}

/// The record without its retiring access token, after the revoke attempt.
#[export]
pub fn twitch_grant_retired(grant: &TwitchGrantRecord) -> Arc<TwitchGrantRecord> {
    Arc::new(grant.retired())
}

/// The record without its retiring access token when that is still `token`,
/// after its revoke attempt; otherwise unchanged.
#[export]
pub fn twitch_grant_retired_token(
    grant: &TwitchGrantRecord,
    token: String,
) -> Arc<TwitchGrantRecord> {
    Arc::new(grant.retired_token(&Secret::from_string(token)))
}

/// The ready access token, for the `Authorization` header of Twitch requests.
#[export]
pub fn reveal_twitch_access_token(grant: &TwitchGrantRecord) -> Option<String> {
    grant
        .access_token()
        .map(|secret| secret.reveal().to_owned())
}

/// The ready refresh token, for the single refresh request.
#[export]
pub fn reveal_twitch_refresh_token(grant: &TwitchGrantRecord) -> Option<String> {
    grant
        .refresh_token()
        .map(|secret| secret.reveal().to_owned())
}

/// The access token awaiting revocation, for the revoke request.
#[export]
pub fn reveal_twitch_retiring_access_token(grant: &TwitchGrantRecord) -> Option<String> {
    grant
        .retiring_access_token()
        .map(|secret| secret.reveal().to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The largest valid record (extras excluded) fits the byte limit, which
    /// is the next power of two above it.
    #[test]
    fn document_limit_fits_the_largest_record() {
        let record = TwitchGrantRecord::from_legacy(
            "3f9c2b7e-1d2a-4c5b-8e6f-0a1b2c3d4e5f",
            "4f9c2b7e-1d2a-4c5b-8e6f-0a1b2c3d4e5f",
            TwitchGrantState::Ready,
            Some(LegacyTwitchReady {
                user_id: "u".repeat(128),
                login: Some("l".repeat(64)),
                saved_at_ms: 1,
                provider_expires_at_ms: Some(MAX_TWITCH_LIFETIME_MS),
                access_token: Secret::new(&"a".repeat(MAX_TWITCH_TOKEN)),
                // Every byte escaped in JSON.
                refresh_token: Secret::new(&"\"".repeat(MAX_TWITCH_TOKEN)),
            }),
            Some(Secret::new(&"b".repeat(MAX_TWITCH_TOKEN))),
        )
        .unwrap();
        let length = record.to_storage_bytes().unwrap().len();
        assert_eq!(length.next_power_of_two(), MAX_TWITCH_GRANT_DOCUMENT_BYTES);
    }
}
