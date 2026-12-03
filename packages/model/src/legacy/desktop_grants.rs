//! Desktop's ABEMA account file (`userData/abema-accounts/<id>.bin`,
//! `D/abema-account-store.ts`), decrypted by the main process.

use std::sync::Arc;

use crate::error::{MigrationError, ModelError, Reason};
use crate::export;
use crate::grant::abema::{AbemaGrantRecord, LegacyAbemaAccount};
use crate::json::{self, Json, ObjectReader};
use crate::limits::MAX_MS;
use crate::secret::Secret;

/// Desktop's plaintext limit.
const DESKTOP_PLAINTEXT_LIMIT: usize = 8192;

/// The desktop record:
///
/// ```json
/// {"schema":1,"instanceId":"…","userId":"…","bearer":"…","expiresAtMs":…,"acceptedAtMs":…,"generation":…}
/// ```
///
/// `acceptedAtMs` and the generation keep their values. A missing file is
/// simply an empty record; desktop deleted the file on Forget.
pub fn desktop_abema_grant(
    plain: &[u8],
    instance: &str,
) -> Result<AbemaGrantRecord, MigrationError> {
    if plain.len() > DESKTOP_PLAINTEXT_LIMIT {
        return Err(ModelError::new("", Reason::TooLarge).into());
    }
    let value = json::parse(plain).ok_or(MigrationError::Malformed)?;
    let mut reader = ObjectReader::new(value, "").map_err(|_| MigrationError::Malformed)?;
    match reader.take("schema") {
        Some(Json::Int(1)) => {}
        Some(Json::Int(version)) => {
            return Err(MigrationError::UnknownVersion {
                version: i32::try_from(version).unwrap_or(i32::MAX),
            });
        }
        _ => return Err(MigrationError::Malformed),
    }
    if reader.string("instanceId")? != instance {
        return Err(ModelError::new("instance", Reason::NotFound).into());
    }
    let user_id = Secret::from_string(reader.string("userId")?);
    let bearer = Secret::from_string(reader.string("bearer")?);
    let expires_at_ms = reader.int("expiresAtMs", 1, MAX_MS)?;
    let accepted_at_ms = reader.int("acceptedAtMs", 1, MAX_MS)?;
    let generation = reader.int("generation", 1, MAX_MS)?;
    reader.finish_closed()?;
    Ok(AbemaGrantRecord::from_legacy(
        instance,
        Some(LegacyAbemaAccount {
            user_id,
            bearer,
            expires_at_ms,
            accepted_at_ms,
            generation,
        }),
    )?)
}

/// Migrates desktop's ABEMA account file for the store keyed by `instance`.
#[export]
pub fn migrate_from_desktop_abema_grant(
    plain: Vec<u8>,
    instance: String,
) -> Result<Arc<AbemaGrantRecord>, MigrationError> {
    let plain = zeroize::Zeroizing::new(plain);
    desktop_abema_grant(&plain, &instance).map(Arc::new)
}
