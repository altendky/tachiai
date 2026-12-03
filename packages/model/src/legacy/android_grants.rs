//! Android's account grant records (`DataOutputStream`, decrypted by the
//! platform): `twitch-catalog-instance-<id>-authorization` (versions 1–2) and
//! `abema-account-<id>` (version 1).

use std::sync::Arc;

use crate::error::{MigrationError, ModelError, Reason};
use crate::export;
use crate::grant::abema::{AbemaGrantRecord, LegacyAbemaAccount};
use crate::grant::twitch::{
    LegacyTwitchReady, MAX_TWITCH_LIFETIME_MS, TWITCH_CLIENT_ID, TWITCH_SCOPE, TwitchGrantRecord,
    TwitchGrantState, valid_access_token, valid_client_id, valid_refresh_token, valid_user_id,
};
use crate::legacy::java_data::JavaReader;
use crate::secret::Secret;

/// Android's `PRIVATE_SECRET_LIMIT`: one decrypted record.
const ANDROID_RECORD_LIMIT: usize = 8192;

fn invalid(path: &str, reason: Reason) -> MigrationError {
    ModelError::new(path, reason).into()
}

fn check_size(plain: &[u8]) -> Result<(), MigrationError> {
    if plain.len() > ANDROID_RECORD_LIMIT {
        return Err(invalid("", Reason::TooLarge));
    }
    Ok(())
}

/// Decodes `TwitchCatalogGrantStore`'s record (`TwitchCatalogGrantStore.kt`
/// `parseUnlocked`). The generation is kept exactly; version 2's former local
/// retention deadline is read and ignored. A record bound to another client
/// migrates as such (its info reports `clientMismatch`), without reading
/// anything after the client ID, as Android reads it.
pub fn android_twitch_grant(
    plain: &[u8],
    instance: &str,
) -> Result<TwitchGrantRecord, MigrationError> {
    check_size(plain)?;
    let mut input = JavaReader::new(plain);
    let version = input.i32()?;
    if !(1..=2).contains(&version) {
        return Err(MigrationError::UnknownVersion { version });
    }
    if input.utf()? != instance {
        return Err(invalid("instance", Reason::NotFound));
    }
    let client = input.utf()?;
    if !valid_client_id(&client) {
        return Err(invalid("clientId", Reason::Pattern));
    }
    if client != TWITCH_CLIENT_ID {
        return Ok(TwitchGrantRecord::other_client(instance, &client)?);
    }
    if input.utf()? != TWITCH_SCOPE {
        return Err(invalid("scopes", Reason::Pattern));
    }
    let generation = input.utf()?;
    let state = match input.utf()?.as_str() {
        "READY" => TwitchGrantState::Ready,
        "REFRESHING" => TwitchGrantState::Refreshing,
        "RECONNECT" => TwitchGrantState::Reconnect,
        "CLEARED" => TwitchGrantState::Cleared,
        _ => return Err(invalid("state", Reason::Pattern)),
    };
    let ready = if state == TwitchGrantState::Ready {
        let user_id = input.utf()?;
        if !valid_user_id(&user_id) {
            return Err(invalid("ready.userId", Reason::Pattern));
        }
        let saved_at_ms = input.i64()?;
        let provider = if version == 1 || input.bool()? {
            Some(input.i64()?)
        } else {
            None
        };
        // The former local retention deadline no longer bounds access.
        if version == 2 && input.bool()? {
            input.i64()?;
        }
        if saved_at_ms < 0 {
            return Err(invalid("ready.savedAtMs", Reason::OutOfRange));
        }
        if let Some(expires) = provider
            && (expires <= saved_at_ms || expires - saved_at_ms > MAX_TWITCH_LIFETIME_MS)
        {
            return Err(invalid("ready.providerExpiresAtMs", Reason::OutOfRange));
        }
        let access_token = Secret::from_string(input.utf()?);
        let refresh_token = Secret::from_string(input.utf()?);
        if !valid_access_token(access_token.reveal()) {
            return Err(invalid("ready.accessToken", Reason::Pattern));
        }
        if !valid_refresh_token(refresh_token.reveal()) {
            return Err(invalid("ready.refreshToken", Reason::Pattern));
        }
        Some(LegacyTwitchReady {
            user_id,
            login: None,
            saved_at_ms,
            provider_expires_at_ms: provider,
            access_token,
            refresh_token,
        })
    } else {
        None
    };
    input.finish()?;
    Ok(TwitchGrantRecord::from_legacy(
        instance,
        &generation,
        state,
        ready,
        None,
    )?)
}

/// Decodes `AbemaAccountGrantStore`'s record (`AbemaAccountGrantStore.kt`
/// `encode`/`readDisk`). The generation is kept exactly: the renewal ledger
/// refers to it.
pub fn android_abema_grant(
    plain: &[u8],
    instance: &str,
) -> Result<AbemaGrantRecord, MigrationError> {
    check_size(plain)?;
    let mut input = JavaReader::new(plain);
    let version = input.i32()?;
    if version != 1 {
        return Err(MigrationError::UnknownVersion { version });
    }
    if input.utf()? != instance {
        return Err(invalid("instance", Reason::NotFound));
    }
    let account = if input.bool()? {
        let user_id = Secret::from_string(input.utf()?);
        let bearer = Secret::from_string(input.utf()?);
        Some(LegacyAbemaAccount {
            user_id,
            bearer,
            expires_at_ms: input.i64()?,
            accepted_at_ms: input.i64()?,
            generation: input.i64()?,
        })
    } else {
        None
    };
    input.finish()?;
    Ok(AbemaGrantRecord::from_legacy(instance, account)?)
}

/// Migrates Android's Twitch grant record for the store keyed by `instance`.
/// A record bound to another client is its own outcome: the result's info
/// reports `clientMismatch`.
#[export]
pub fn migrate_from_android_twitch_grant(
    plain: Vec<u8>,
    instance: String,
) -> Result<Arc<TwitchGrantRecord>, MigrationError> {
    let plain = zeroize::Zeroizing::new(plain);
    android_twitch_grant(&plain, &instance).map(Arc::new)
}

/// Migrates Android's ABEMA account record for the store keyed by `instance`.
#[export]
pub fn migrate_from_android_abema_grant(
    plain: Vec<u8>,
    instance: String,
) -> Result<Arc<AbemaGrantRecord>, MigrationError> {
    let plain = zeroize::Zeroizing::new(plain);
    android_abema_grant(&plain, &instance).map(Arc::new)
}
