//! The web's Twitch account record (`tachiai-twitch-accounts` / `accounts` /
//! `<instance>`, `W/twitch-app-account-store.ts`), also stored by desktop
//! (PR #987) with the same shape.

use std::sync::Arc;

use tachiai_core::twitch_login_valid;

use crate::error::{MigrationError, ModelError, Reason};
use crate::export;
use crate::grant::twitch::{
    LegacyTwitchReady, TWITCH_CLIENT_ID, TWITCH_SCOPE, TwitchGrantRecord, TwitchGrantState,
    valid_access_token, valid_refresh_token, valid_user_id,
};
use crate::id::is_uuid;
use crate::json::{self, Json, ObjectReader};
use crate::limits::MAX_MS;
use crate::secret::Secret;

/// Present (possibly `null`), as the web's exact key sets require.
fn present(reader: &mut ObjectReader, name: &str) -> Result<Json, ModelError> {
    reader
        .take(name)
        .ok_or_else(|| reader.error(name, Reason::Missing))
}

/// The web record, as JSON text of its structured-clone value:
///
/// ```json
/// {"schema":1,"instanceId":"…","revision":"<uuid>","grant":null | {…}}
/// ```
///
/// The record's `revision` (a UUID) becomes the generation; `grant: null`
/// becomes `cleared` with `cleared_generation`. A grant with `refreshing: true`
/// becomes the refresh marker, keeping only the old access token, as
/// `retiringAccessToken` (Android's marker holds no usable credentials).
/// `validatedAtMs` and the former `retentionUntilMs` are dropped.
pub fn web_twitch_grant(
    record: &[u8],
    instance: &str,
    cleared_generation: &str,
) -> Result<TwitchGrantRecord, MigrationError> {
    let value = json::parse(record).ok_or(MigrationError::Malformed)?;
    let mut reader = ObjectReader::new(value, "").map_err(|_| MigrationError::Malformed)?;
    let schema = present(&mut reader, "schema")?;
    match schema {
        Json::Int(1) => {}
        Json::Int(version) => {
            return Err(MigrationError::UnknownVersion {
                version: i32::try_from(version).unwrap_or(i32::MAX),
            });
        }
        _ => return Err(MigrationError::Malformed),
    }
    if reader.string("instanceId")? != instance {
        return Err(ModelError::new("instance", Reason::NotFound).into());
    }
    let revision = reader.string("revision")?;
    if !is_uuid(&revision) {
        return Err(ModelError::new("revision", Reason::Pattern).into());
    }
    let grant = present(&mut reader, "grant")?;
    reader.finish_closed()?;
    if grant == Json::Null {
        return Ok(TwitchGrantRecord::cleared(instance, cleared_generation)?);
    }
    let mut grant = ObjectReader::new(grant, "grant")?;
    if grant.string("clientId")? != TWITCH_CLIENT_ID {
        return Err(grant.error("clientId", Reason::Pattern).into());
    }
    let user_id = grant.string("userId")?;
    if !valid_user_id(&user_id) {
        return Err(grant.error("userId", Reason::Pattern).into());
    }
    let login = match present(&mut grant, "login")? {
        Json::Null => None,
        Json::String(login) if twitch_login_valid(&login) => Some(login),
        _ => return Err(grant.error("login", Reason::Pattern).into()),
    };
    let scopes = grant.array("scopes")?;
    if !matches!(scopes.as_slice(), [Json::String(scope)] if scope == TWITCH_SCOPE) {
        return Err(grant.error("scopes", Reason::Pattern).into());
    }
    let access_token = Secret::from_string(grant.string("accessToken")?);
    if !valid_access_token(access_token.reveal()) {
        return Err(grant.error("accessToken", Reason::Pattern).into());
    }
    let refresh_token = Secret::from_string(grant.string("refreshToken")?);
    if !valid_refresh_token(refresh_token.reveal()) {
        return Err(grant.error("refreshToken", Reason::Pattern).into());
    }
    let retiring = match present(&mut grant, "retiringAccessToken")? {
        Json::Null => None,
        Json::String(token) => {
            let token = Secret::from_string(token);
            if !valid_access_token(token.reveal()) || token == access_token {
                return Err(grant.error("retiringAccessToken", Reason::Pattern).into());
            }
            Some(token)
        }
        _ => return Err(grant.error("retiringAccessToken", Reason::WrongType).into()),
    };
    let saved_at_ms = grant.ms("savedAtMs")?;
    let validated_at_ms = grant.ms("validatedAtMs")?;
    if validated_at_ms < saved_at_ms {
        return Err(grant.error("validatedAtMs", Reason::OutOfRange).into());
    }
    let provider_expires_at_ms = match present(&mut grant, "providerExpiresAtMs")? {
        Json::Null => None,
        value => {
            let expires = json::as_int(value, &grant.at("providerExpiresAtMs"), 0, MAX_MS)?;
            if expires <= saved_at_ms {
                return Err(grant
                    .error("providerExpiresAtMs", Reason::OutOfRange)
                    .into());
            }
            Some(expires)
        }
    };
    // The former local retention deadline and the refresh marker are each
    // optional, and never both present.
    let retention = grant.take("retentionUntilMs");
    let refreshing = grant.take("refreshing");
    match (&retention, &refreshing) {
        (Some(_), Some(_)) => return Err(MigrationError::Malformed),
        (Some(value), None) => {
            json::as_int(value.clone(), &grant.at("retentionUntilMs"), 0, MAX_MS)?;
        }
        (None, Some(Json::Bool(true))) | (None, None) => {}
        (None, Some(_)) => return Err(grant.error("refreshing", Reason::Pattern).into()),
    }
    grant.finish_closed()?;
    if refreshing.is_some() {
        return Ok(TwitchGrantRecord::from_legacy(
            instance,
            &revision,
            TwitchGrantState::Refreshing,
            None,
            Some(access_token),
        )?);
    }
    Ok(TwitchGrantRecord::from_legacy(
        instance,
        &revision,
        TwitchGrantState::Ready,
        Some(LegacyTwitchReady {
            user_id,
            login,
            saved_at_ms,
            provider_expires_at_ms,
            access_token,
            refresh_token,
        }),
        retiring,
    )?)
}

/// Migrates a web (or desktop, PR #987) Twitch account record for the store
/// keyed by `instance`; `cleared_generation` is a new UUID used only when the
/// record holds no grant.
#[export]
pub fn migrate_from_web_twitch_grant(
    record: Vec<u8>,
    instance: String,
    cleared_generation: String,
) -> Result<Arc<TwitchGrantRecord>, MigrationError> {
    let record = zeroize::Zeroizing::new(record);
    web_twitch_grant(&record, &instance, &cleared_generation).map(Arc::new)
}
