//! The ABEMA account grant: one record per provider instance.
//!
//! Follows Android (`AbemaAccountGrantStore`, `AbemaAccountAuthorization`):
//! `account: null` is a forgotten or never-connected record (desktop deleted
//! its file instead); a replacement needs an unexpired bearer, a clock that
//! has not gone back past the previous acceptance, and the next generation.
//!
//! Version 1.1 adds the account's optional `deviceSession` (#1989): a TV's QR
//! sign-in keeps the bearer's device ID and ABEMA's `user_session` cookie to
//! renew the bearer without a browser. A 1.0 reader keeps it as an unknown
//! account field, and drops it with the account when it replaces the bearer.

use std::sync::Arc;

use crate::document::DocumentType;
use crate::encoding::from_base64_url;
use crate::error::{DocumentError, ModelError, Reason, RecordError};
use crate::export;
use crate::id::{TWITCH_PROVIDER_ID, is_uuid};
use crate::json::{self, ExtraField, Json, ObjectReader, ObjectWriter};
use crate::limits::MAX_MS;
use crate::secret::Secret;
use tachiai_core::{abema_session_cookie_valid, abema_session_device_id_valid};

pub const ABEMA_GRANT: DocumentType = DocumentType {
    format: "tachiai-abema-grant",
    major: 1,
    minor: 1,
    max_bytes: MAX_ABEMA_GRANT_DOCUMENT_BYTES,
};
pub const MAX_ABEMA_GRANT_DOCUMENT_BYTES: usize = 16 * 1024;

pub const MAX_ABEMA_BEARER: usize = 6144;
const MAX_CLAIMS_BYTES: usize = 8192;
const MAX_CLAIMS_DEPTH: usize = 16;
const MAX_CLAIMS_NODES: usize = 4096;
const MAX_CLAIMS_ARRAY: usize = 1000;
/// The largest `exp` (seconds) whose milliseconds JavaScript holds exactly.
const MAX_EXP_SECONDS: i64 = MAX_MS / 1000;

/// `[A-Za-z0-9_-]{1,256}`.
pub fn valid_user_id(value: &str) -> bool {
    (1..=256).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// Printable ASCII (0x21–0x7E), 1..=6144.
pub fn valid_bearer(value: &str) -> bool {
    (1..=MAX_ABEMA_BEARER).contains(&value.len())
        && value.bytes().all(|byte| (0x21..=0x7E).contains(&byte))
}

/// Why a bearer was refused.
#[export(error)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AbemaBearerError {
    /// Not a three-part token with a bounded JSON payload and integer `exp`.
    Malformed,
    /// The payload's `sub` is not the account's user ID.
    SubjectMismatch,
    /// `exp` is not after now, or is beyond the JavaScript-safe bound.
    Expired,
}

/// The bearer's expiry in epoch milliseconds, from its unverified `exp` claim.
///
/// The signature is not verified: acceptance relies on TLS issuance and
/// profile agreement. The payload is base64url without padding and strict
/// UTF-8 JSON of at most 8192 bytes, nesting depth 16, 4096 values and 1000
/// items per array, without duplicate keys.
pub fn bearer_expiry(bearer: &str, user_id: &str, now_ms: i64) -> Result<i64, AbemaBearerError> {
    bearer_claims(bearer, user_id, now_ms).map(|(expires_at_ms, _)| expires_at_ms)
}

/// [`bearer_expiry`] and the bearer's `dev` claim, when it is a string.
fn bearer_claims(
    bearer: &str,
    user_id: &str,
    now_ms: i64,
) -> Result<(i64, Option<String>), AbemaBearerError> {
    use AbemaBearerError::*;
    if !valid_bearer(bearer) || !valid_user_id(user_id) || !(0..=MAX_MS).contains(&now_ms) {
        return Err(Malformed);
    }
    let parts: Vec<&str> = bearer.split('.').collect();
    let base64url = |part: &&str| {
        !part.is_empty()
            && part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    };
    if parts.len() != 3 || !parts.iter().all(base64url) {
        return Err(Malformed);
    }
    let payload = from_base64_url(parts[1]).ok_or(Malformed)?;
    if payload.len() > MAX_CLAIMS_BYTES {
        return Err(Malformed);
    }
    let claims = json::parse(&payload).ok_or(Malformed)?;
    let (depth, nodes) = json::shape(&claims);
    if depth > MAX_CLAIMS_DEPTH
        || nodes > MAX_CLAIMS_NODES
        || longest_array(&claims) > MAX_CLAIMS_ARRAY
    {
        return Err(Malformed);
    }
    let Json::Object(fields) = claims else {
        return Err(Malformed);
    };
    let claim = |name: &str| {
        fields
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value)
    };
    match claim("sub") {
        Some(Json::String(subject)) if subject == user_id => {}
        _ => return Err(SubjectMismatch),
    }
    let exp = match claim("exp") {
        Some(Json::Int(exp)) if i64::try_from(*exp).is_ok() => *exp as i64,
        _ => return Err(Malformed),
    };
    if exp <= 0 || exp > MAX_EXP_SECONDS || exp * 1000 <= now_ms {
        return Err(Expired);
    }
    let device = match claim("dev") {
        Some(Json::String(device)) => Some(device.clone()),
        _ => None,
    };
    Ok((exp * 1000, device))
}

fn longest_array(value: &Json) -> usize {
    match value {
        Json::Array(items) => items
            .iter()
            .map(longest_array)
            .fold(items.len(), usize::max),
        Json::Object(fields) => fields
            .iter()
            .map(|(_, item)| longest_array(item))
            .max()
            .unwrap_or(0),
        _ => 0,
    }
}

/// The bearer's expiry in epoch milliseconds (see [`bearer_expiry`]).
#[export]
pub fn decode_abema_bearer(
    bearer: String,
    user_id: String,
    now_ms: i64,
) -> Result<i64, AbemaBearerError> {
    let bearer = Secret::from_string(bearer);
    let user_id = Secret::from_string(user_id);
    bearer_expiry(bearer.reveal(), user_id.reveal(), now_ms)
}

/// The connected account in a grant record.
#[derive(Debug, Clone, PartialEq, Eq)]
struct AbemaAccount {
    /// Kept out of UI and diagnostics, as on Android.
    user_id: Secret,
    bearer: Secret,
    expires_at_ms: i64,
    accepted_at_ms: i64,
    generation: i64,
    device_session: Option<AbemaDeviceSession>,
    extra: Vec<ExtraField>,
}

/// A TV's device session (#1989): the device ID its bearers name and ABEMA's
/// `user_session` cookie, sent only on the bearer's renewal.
#[derive(Debug, Clone, PartialEq, Eq)]
struct AbemaDeviceSession {
    device_id: Secret,
    /// `user_session=<value>`.
    cookie: Secret,
    extra: Vec<ExtraField>,
}

/// A legacy store's decoded account, for [`AbemaGrantRecord::from_legacy`].
pub struct LegacyAbemaAccount {
    pub user_id: Secret,
    pub bearer: Secret,
    pub expires_at_ms: i64,
    pub accepted_at_ms: i64,
    pub generation: i64,
}

/// One instance's ABEMA grant record. Opaque: it holds secrets.
#[export(opaque)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AbemaGrantRecord {
    instance: String,
    account: Option<AbemaAccount>,
    stored_minor: u32,
    extra: Vec<ExtraField>,
}

/// The public part of an ABEMA grant record.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AbemaGrantInfo {
    pub instance: String,
    pub connected: bool,
    pub expires_at_ms: Option<i64>,
    pub accepted_at_ms: Option<i64>,
    pub generation: Option<i64>,
    /// The account has a device session: it renews without a browser.
    pub device_session: bool,
}

/// Why a grant replacement was refused.
#[export(error)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AbemaGrantError {
    Malformed,
    SubjectMismatch,
    Expired,
    /// `now` is before the previous grant's acceptance.
    ClockRollback,
    /// The previous generation cannot be incremented.
    GenerationExhausted,
    /// The bearer's `dev` claim is not the device session's device ID.
    DeviceMismatch,
}

impl From<AbemaBearerError> for AbemaGrantError {
    fn from(error: AbemaBearerError) -> Self {
        match error {
            AbemaBearerError::Malformed => AbemaGrantError::Malformed,
            AbemaBearerError::SubjectMismatch => AbemaGrantError::SubjectMismatch,
            AbemaBearerError::Expired => AbemaGrantError::Expired,
        }
    }
}

fn check_instance(instance: &str, path: &str) -> Result<(), ModelError> {
    if !is_uuid(instance) {
        return Err(ModelError::new(path, Reason::Pattern));
    }
    if instance == TWITCH_PROVIDER_ID {
        return Err(ModelError::new(path, Reason::ReservedId));
    }
    Ok(())
}

impl AbemaGrantRecord {
    /// A record with no account (never connected or forgotten).
    pub fn empty(instance: &str) -> Result<Self, ModelError> {
        check_instance(instance, "instance")?;
        Ok(Self {
            instance: instance.to_owned(),
            account: None,
            stored_minor: 0,
            extra: Vec::new(),
        })
    }

    /// A record from a legacy store's decoded fields, under the shared rules
    /// (for migrations). The generation is kept exactly.
    pub fn from_legacy(
        instance: &str,
        account: Option<LegacyAbemaAccount>,
    ) -> Result<Self, ModelError> {
        check_instance(instance, "instance")?;
        let account = match account {
            None => None,
            Some(legacy) => {
                if !valid_user_id(legacy.user_id.reveal()) {
                    return Err(ModelError::new("account.userId", Reason::Pattern));
                }
                if !valid_bearer(legacy.bearer.reveal()) {
                    return Err(ModelError::new("account.bearer", Reason::Pattern));
                }
                let range = |value: i64, min: i64, name: &str| {
                    if (min..=MAX_MS).contains(&value) {
                        Ok(value)
                    } else {
                        Err(ModelError::new(
                            format!("account.{name}"),
                            Reason::OutOfRange,
                        ))
                    }
                };
                Some(AbemaAccount {
                    expires_at_ms: range(legacy.expires_at_ms, 1, "expiresAtMs")?,
                    accepted_at_ms: range(legacy.accepted_at_ms, 0, "acceptedAtMs")?,
                    generation: range(legacy.generation, 1, "generation")?,
                    user_id: legacy.user_id,
                    bearer: legacy.bearer,
                    device_session: None,
                    extra: Vec::new(),
                })
            }
        };
        Ok(Self {
            instance: instance.to_owned(),
            account,
            stored_minor: 0,
            extra: Vec::new(),
        })
    }

    pub fn info(&self) -> AbemaGrantInfo {
        let account = self.account.as_ref();
        AbemaGrantInfo {
            instance: self.instance.clone(),
            connected: account.is_some(),
            expires_at_ms: account.map(|account| account.expires_at_ms),
            accepted_at_ms: account.map(|account| account.accepted_at_ms),
            generation: account.map(|account| account.generation),
            device_session: account.is_some_and(|account| account.device_session.is_some()),
        }
    }

    /// The record with a newly accepted bearer, `now_ms` as its acceptance,
    /// and no device session.
    pub fn replace(
        &self,
        user_id: Secret,
        bearer: Secret,
        now_ms: i64,
    ) -> Result<Self, AbemaGrantError> {
        let expires_at_ms = bearer_expiry(bearer.reveal(), user_id.reveal(), now_ms)?;
        self.accepted(user_id, bearer, expires_at_ms, None, now_ms)
    }

    /// The record with a newly accepted bearer and its device session, as
    /// [`Self::replace`], when the bearer's `dev` claim is `device_id`. A
    /// device ID or cookie that is not one a saved account keeps is
    /// malformed.
    pub fn replace_device(
        &self,
        user_id: Secret,
        bearer: Secret,
        device_id: Secret,
        cookie: Secret,
        now_ms: i64,
    ) -> Result<Self, AbemaGrantError> {
        let (expires_at_ms, device) = bearer_claims(bearer.reveal(), user_id.reveal(), now_ms)?;
        if !abema_session_device_id_valid(device_id.reveal())
            || !abema_session_cookie_valid(cookie.reveal())
        {
            return Err(AbemaGrantError::Malformed);
        }
        if device.map(Secret::from_string).as_ref() != Some(&device_id) {
            return Err(AbemaGrantError::DeviceMismatch);
        }
        let session = AbemaDeviceSession {
            device_id,
            cookie,
            extra: Vec::new(),
        };
        self.accepted(user_id, bearer, expires_at_ms, Some(session), now_ms)
    }

    /// The record with an accepted account: no clock rollback past the
    /// previous acceptance, and the next generation.
    fn accepted(
        &self,
        user_id: Secret,
        bearer: Secret,
        expires_at_ms: i64,
        device_session: Option<AbemaDeviceSession>,
        now_ms: i64,
    ) -> Result<Self, AbemaGrantError> {
        let generation = match &self.account {
            None => 1,
            Some(previous) if now_ms < previous.accepted_at_ms => {
                return Err(AbemaGrantError::ClockRollback);
            }
            Some(previous) if previous.generation >= MAX_MS => {
                return Err(AbemaGrantError::GenerationExhausted);
            }
            Some(previous) => previous.generation + 1,
        };
        Ok(Self {
            account: Some(AbemaAccount {
                user_id,
                bearer,
                expires_at_ms,
                accepted_at_ms: now_ms,
                generation,
                device_session,
                extra: Vec::new(),
            }),
            ..self.clone()
        })
    }

    /// Whether `next` renews `self`: same account, later expiry, next generation.
    pub fn is_successor(&self, next: &Self) -> bool {
        match (&self.account, &next.account) {
            (Some(previous), Some(next_account)) => {
                self.instance == next.instance
                    && previous.user_id == next_account.user_id
                    && next_account.expires_at_ms > previous.expires_at_ms
                    && next_account.generation == previous.generation + 1
            }
            _ => false,
        }
    }

    pub fn forgotten(&self) -> Self {
        Self {
            account: None,
            ..self.clone()
        }
    }

    pub fn bearer(&self) -> Option<&Secret> {
        self.account.as_ref().map(|account| &account.bearer)
    }

    pub fn user_id(&self) -> Option<&Secret> {
        self.account.as_ref().map(|account| &account.user_id)
    }

    fn device_session(&self) -> Option<&AbemaDeviceSession> {
        self.account.as_ref()?.device_session.as_ref()
    }

    pub fn device_id(&self) -> Option<&Secret> {
        self.device_session().map(|session| &session.device_id)
    }

    pub fn device_cookie(&self) -> Option<&Secret> {
        self.device_session().map(|session| &session.cookie)
    }

    /// Parses stored plaintext for the store keyed by `instance`.
    pub fn from_storage_bytes(bytes: &[u8], instance: &str) -> Result<Self, DocumentError> {
        let envelope = ABEMA_GRANT.read(bytes)?;
        let mut reader = envelope.reader;
        let stored = reader.string("instance")?;
        check_instance(&stored, "instance")?;
        if stored != instance {
            return Err(ModelError::new("instance", Reason::NotFound).into());
        }
        let account = match reader.optional("account") {
            None => None,
            Some(value) => Some(read_account(value)?),
        };
        let mut extra = Vec::new();
        reader.finish(&mut extra, "")?;
        Ok(Self {
            instance: stored,
            account,
            stored_minor: envelope.stored_minor,
            extra,
        })
    }

    /// Canonical storage plaintext, zeroized on drop.
    pub fn to_storage_bytes(&self) -> Result<zeroize::Zeroizing<Vec<u8>>, DocumentError> {
        check_instance(&self.instance, "instance")?;
        let account = match &self.account {
            None => Json::Null,
            Some(account) => {
                let mut writer = ObjectWriter::new()
                    .string("userId", account.user_id.reveal())
                    .string("bearer", account.bearer.reveal())
                    .int("expiresAtMs", account.expires_at_ms)
                    .int("acceptedAtMs", account.accepted_at_ms)
                    .int("generation", account.generation);
                if let Some(session) = &account.device_session {
                    let session = ObjectWriter::new()
                        .string("deviceId", session.device_id.reveal())
                        .string("cookie", session.cookie.reveal())
                        .finish(&session.extra, "", "account.deviceSession")?;
                    writer = writer.field("deviceSession", session);
                }
                writer.finish(&account.extra, "", "account")?
            }
        };
        let writer = ABEMA_GRANT
            .writer(self.stored_minor)
            .string("instance", &self.instance)
            .field("account", account);
        ABEMA_GRANT.finish_secret(writer, &self.extra)
    }
}

fn read_account(value: Json) -> Result<AbemaAccount, ModelError> {
    let mut reader = ObjectReader::new(value, "account")?;
    let user_id = Secret::from_string(reader.string("userId")?);
    if !valid_user_id(user_id.reveal()) {
        return Err(reader.error("userId", Reason::Pattern));
    }
    let bearer = Secret::from_string(reader.string("bearer")?);
    if !valid_bearer(bearer.reveal()) {
        return Err(reader.error("bearer", Reason::Pattern));
    }
    let expires_at_ms = reader.int("expiresAtMs", 1, MAX_MS)?;
    let accepted_at_ms = reader.ms("acceptedAtMs")?;
    let generation = reader.int("generation", 1, MAX_MS)?;
    let device_session = match reader.optional("deviceSession") {
        None => None,
        Some(value) => Some(read_device_session(value)?),
    };
    let mut extra = Vec::new();
    reader.finish(&mut extra, "")?;
    Ok(AbemaAccount {
        user_id,
        bearer,
        expires_at_ms,
        accepted_at_ms,
        generation,
        device_session,
        extra,
    })
}

fn read_device_session(value: Json) -> Result<AbemaDeviceSession, ModelError> {
    let mut reader = ObjectReader::new(value, "account.deviceSession")?;
    let device_id = Secret::from_string(reader.string("deviceId")?);
    if !abema_session_device_id_valid(device_id.reveal()) {
        return Err(reader.error("deviceId", Reason::Pattern));
    }
    let cookie = Secret::from_string(reader.string("cookie")?);
    if !abema_session_cookie_valid(cookie.reveal()) {
        return Err(reader.error("cookie", Reason::Pattern));
    }
    let mut extra = Vec::new();
    reader.finish(&mut extra, "")?;
    Ok(AbemaDeviceSession {
        device_id,
        cookie,
        extra,
    })
}

/// A record with no account for `instance`.
#[export]
pub fn abema_grant_empty(instance: String) -> Result<Arc<AbemaGrantRecord>, RecordError> {
    Ok(Arc::new(AbemaGrantRecord::empty(&instance)?))
}

/// Parses stored plaintext; `instance` is the store's key.
#[export]
pub fn abema_grant_from_storage_bytes(
    bytes: Vec<u8>,
    instance: String,
) -> Result<Arc<AbemaGrantRecord>, DocumentError> {
    let bytes = zeroize::Zeroizing::new(bytes);
    AbemaGrantRecord::from_storage_bytes(&bytes, &instance).map(Arc::new)
}

/// Canonical storage plaintext. The caller encrypts it and then zero-fills it.
#[export]
pub fn abema_grant_to_storage_bytes(grant: &AbemaGrantRecord) -> Result<Vec<u8>, DocumentError> {
    grant
        .to_storage_bytes()
        .map(|mut bytes| std::mem::take(&mut *bytes))
}

/// The record's public fields.
#[export]
pub fn abema_grant_info(grant: &AbemaGrantRecord) -> AbemaGrantInfo {
    grant.info()
}

/// The record with a newly accepted bearer for `user_id`, accepted at
/// `now_ms`, without a device session (the email sign-in and the browser's
/// renewal).
#[export]
pub fn abema_grant_replace(
    grant: &AbemaGrantRecord,
    user_id: String,
    bearer: String,
    now_ms: i64,
) -> Result<Arc<AbemaGrantRecord>, AbemaGrantError> {
    grant
        .replace(
            Secret::from_string(user_id),
            Secret::from_string(bearer),
            now_ms,
        )
        .map(Arc::new)
}

/// The record with a newly accepted bearer for `user_id` and its device
/// session, accepted at `now_ms` (a TV's QR sign-in and its renewals,
/// #1989): the rules of [`abema_grant_replace`], a `device_id` of 1 to 256
/// printable ASCII characters without `"` or `\` that the bearer's `dev`
/// claim names, and a `cookie` that is exactly `user_session=<value>` with a
/// value of 1 to 2048 RFC 6265 cookie-octets.
#[export]
pub fn abema_grant_replace_device(
    grant: &AbemaGrantRecord,
    user_id: String,
    bearer: String,
    device_id: String,
    cookie: String,
    now_ms: i64,
) -> Result<Arc<AbemaGrantRecord>, AbemaGrantError> {
    grant
        .replace_device(
            Secret::from_string(user_id),
            Secret::from_string(bearer),
            Secret::from_string(device_id),
            Secret::from_string(cookie),
            now_ms,
        )
        .map(Arc::new)
}

/// Whether `next` is a renewal of `previous` (same account, later expiry,
/// next generation).
#[export]
pub fn abema_grant_is_successor(previous: &AbemaGrantRecord, next: &AbemaGrantRecord) -> bool {
    previous.is_successor(next)
}

/// The record without its account.
#[export]
pub fn abema_grant_forget(grant: &AbemaGrantRecord) -> Arc<AbemaGrantRecord> {
    Arc::new(grant.forgotten())
}

/// The bearer, for the `Authorization` header of an ABEMA request.
#[export]
pub fn reveal_abema_bearer(grant: &AbemaGrantRecord) -> Option<String> {
    grant.bearer().map(|secret| secret.reveal().to_owned())
}

/// The account's user ID, for ABEMA requests that name it.
#[export]
pub fn reveal_abema_user_id(grant: &AbemaGrantRecord) -> Option<String> {
    grant.user_id().map(|secret| secret.reveal().to_owned())
}

/// The device session's device ID, for the renewal request's body.
#[export]
pub fn reveal_abema_device_id(grant: &AbemaGrantRecord) -> Option<String> {
    grant.device_id().map(|secret| secret.reveal().to_owned())
}

/// The device session's `user_session=<value>` cookie, for the renewal
/// request's `Cookie` header only.
#[export]
pub fn reveal_abema_device_cookie(grant: &AbemaGrantRecord) -> Option<String> {
    grant
        .device_cookie()
        .map(|secret| secret.reveal().to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    const INSTANCE: &str = "3f9c2b7e-1d2a-4c5b-8e6f-0a1b2c3d4e5f";

    /// A bearer with these claims.
    fn bearer(claims: &str) -> String {
        let payload = crate::encoding::to_base64(claims.as_bytes())
            .replace('+', "-")
            .replace('/', "_");
        format!("header.{}.CANARY-signature", payload.trim_end_matches('='))
    }

    /// The largest valid record (extras excluded), with a device session,
    /// fits the byte limit, which is the next power of two above it.
    #[test]
    fn document_limit_fits_the_largest_record() {
        let mut record = AbemaGrantRecord::from_legacy(
            INSTANCE,
            Some(LegacyAbemaAccount {
                user_id: Secret::new(&"u".repeat(256)),
                // Every byte escaped in JSON.
                bearer: Secret::new(&"\"".repeat(MAX_ABEMA_BEARER)),
                expires_at_ms: MAX_MS,
                accepted_at_ms: MAX_MS,
                generation: MAX_MS,
            }),
        )
        .unwrap();
        // Neither needs escaping: the longest of each.
        let device_id = "d".repeat(256);
        let cookie = format!("user_session={}", "c".repeat(2048));
        assert!(abema_session_device_id_valid(&device_id) && abema_session_cookie_valid(&cookie));
        record.account.as_mut().unwrap().device_session = Some(AbemaDeviceSession {
            device_id: Secret::new(&device_id),
            cookie: Secret::new(&cookie),
            extra: Vec::new(),
        });
        let length = record.to_storage_bytes().unwrap().len();
        assert_eq!(length.next_power_of_two(), MAX_ABEMA_GRANT_DOCUMENT_BYTES);
    }

    /// A 1.0 reader keeps a device session as an unknown account field, so a
    /// record it reads and writes back still has it.
    #[test]
    fn a_version_1_0_reader_keeps_the_device_session() {
        let record = AbemaGrantRecord::empty(INSTANCE)
            .unwrap()
            .replace_device(
                Secret::new("CANARY-user-1"),
                Secret::new(&bearer(
                    r#"{"sub":"CANARY-user-1","exp":1900000000,"dev":"CANARY-device"}"#,
                )),
                Secret::new("CANARY-device"),
                Secret::new("user_session=CANARY-cookie"),
                1_800_000_000_000,
            )
            .unwrap();
        let stored = record.to_storage_bytes().unwrap();

        // The 1.0 reader and writer: five account fields and unknown fields.
        let version_1_0 = DocumentType {
            minor: 0,
            ..ABEMA_GRANT
        };
        let mut envelope = version_1_0.read(&stored).unwrap();
        let instance = envelope.reader.string("instance").unwrap();
        let mut account =
            ObjectReader::new(envelope.reader.required("account").unwrap(), "account").unwrap();
        let user_id = account.string("userId").unwrap();
        let bearer = account.string("bearer").unwrap();
        let expires_at_ms = account.int("expiresAtMs", 1, MAX_MS).unwrap();
        let accepted_at_ms = account.ms("acceptedAtMs").unwrap();
        let generation = account.int("generation", 1, MAX_MS).unwrap();
        let mut account_extra = Vec::new();
        account.finish(&mut account_extra, "").unwrap();
        assert_eq!(account_extra.len(), 1);
        assert_eq!(account_extra[0].name, "deviceSession");
        let mut extra = Vec::new();
        envelope.reader.finish(&mut extra, "").unwrap();
        let account = ObjectWriter::new()
            .string("userId", &user_id)
            .string("bearer", &bearer)
            .int("expiresAtMs", expires_at_ms)
            .int("acceptedAtMs", accepted_at_ms)
            .int("generation", generation)
            .finish(&account_extra, "", "account")
            .unwrap();
        let writer = version_1_0
            .writer(envelope.stored_minor)
            .string("instance", &instance)
            .field("account", account);
        let written = version_1_0.finish(writer, &extra).unwrap();

        let again = AbemaGrantRecord::from_storage_bytes(&written, INSTANCE).unwrap();
        assert!(again.info().device_session);
        assert_eq!(again.device_id(), record.device_id());
        assert_eq!(again.device_cookie(), record.device_cookie());
        assert_eq!(again.to_storage_bytes().unwrap(), stored);
    }
}
