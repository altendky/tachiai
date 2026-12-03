//! Android's `connection-profiles` record, versions 1 and 2
//! (`A/platform/network/ConnectionProfileStore.kt`).
//!
//! `int version; int count (0..=8); count × { UTF id; UTF name;
//! [v2: UTF kind]; UTF configuration }`, at most 8192 bytes. Version 1 has no
//! kind: it is inferred by recognition, as Android's read does. Every
//! profile must restore.

use std::sync::Arc;

use super::java_data::JavaReader;
use crate::error::{MigrationError, ModelError, Reason, field, index};
use crate::export;
use crate::route::inventory::{RouteInventory, restore_stored};
use crate::route::{RouteKind, parse_any};
use crate::secret::Secret;

/// Android's plaintext limit for one protected record.
const ANDROID_RECORD_LIMIT: usize = 8192;

pub fn decode(plain: &[u8]) -> Result<RouteInventory, MigrationError> {
    if plain.len() > ANDROID_RECORD_LIMIT {
        return Err(ModelError::new("", Reason::TooLarge).into());
    }
    let mut input = JavaReader::new(plain);
    let version = input.i32()?;
    if !(1..=2).contains(&version) {
        return Err(MigrationError::UnknownVersion { version });
    }
    let count = input.i32()?;
    if !(0..=8).contains(&count) {
        return Err(ModelError::new("profiles", Reason::TooMany { max: 8 }).into());
    }
    let mut profiles = Vec::new();
    for position in 0..count as usize {
        let at = index("profiles", position);
        let id = input.utf()?;
        let name = input.utf()?;
        let token = if version == 2 {
            Some(input.utf()?)
        } else {
            None
        };
        let configuration = Secret::from_string(input.utf()?);
        let path = field(&at, "configuration");
        let route = match token {
            None => {
                // Version 1: the kind the text is recognized as.
                let parsed = parse_any(configuration.reveal().as_bytes())
                    .map_err(|_| ModelError::new(path.clone(), Reason::Pattern))?;
                restore_stored(&parsed.kind(), configuration, &path)?
            }
            Some(token) => {
                let kind = match RouteKind::from_token(&token) {
                    Some(RouteKind::Unsupported { .. }) | None => {
                        return Err(ModelError::new(field(&at, "kind"), Reason::Unsupported).into());
                    }
                    Some(kind) => kind,
                };
                restore_stored(&kind, configuration, &path)?
            }
        };
        profiles.push((id, name, route));
    }
    input.finish()?;
    Ok(RouteInventory::from_restored(profiles, "profiles")?)
}

/// Migrates Android's decrypted `connection-profiles` plaintext.
#[export]
pub fn migrate_from_android_route_inventory(
    plain: Vec<u8>,
) -> Result<Arc<RouteInventory>, MigrationError> {
    let plain = zeroize::Zeroizing::new(plain);
    decode(&plain).map(Arc::new)
}
