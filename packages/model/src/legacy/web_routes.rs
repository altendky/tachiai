//! The web and desktop route inventory plaintext, schema 1
//! (`W/app-route-store.ts`, `D/route-store.ts`):
//! `{"schema":1,"entries":[{"id","name","kind","configuration"}]}`, at most
//! 8192 bytes. The web and desktop required each stored configuration to
//! equal its canonical re-parse; the shared rule is Android's restore, so a
//! configuration only has to restore as its kind.

use std::sync::Arc;

use crate::error::{MigrationError, ModelError, Reason, field, index};
use crate::export;
use crate::json::{self, Json};
use crate::route::RouteKind;
use crate::route::inventory::{RouteInventory, restore_stored};
use crate::secret::Secret;

const WEB_ROUTE_LIMIT: usize = 8192;
const KEYS: [&str; 4] = ["id", "name", "kind", "configuration"];

fn object(value: Json, keys: &[&str]) -> Result<Vec<(String, Json)>, MigrationError> {
    match value {
        Json::Object(fields)
            if fields.len() == keys.len()
                && fields.iter().all(|(key, _)| keys.contains(&key.as_str())) =>
        {
            Ok(fields)
        }
        _ => Err(MigrationError::Malformed),
    }
}

fn take(fields: &mut Vec<(String, Json)>, name: &str) -> Json {
    let position = fields
        .iter()
        .position(|(key, _)| key == name)
        .expect("exact keys");
    fields.remove(position).1
}

pub fn decode(plain: &[u8]) -> Result<RouteInventory, MigrationError> {
    if plain.len() > WEB_ROUTE_LIMIT {
        return Err(ModelError::new("", Reason::TooLarge).into());
    }
    let mut root = object(
        json::parse(plain).ok_or(MigrationError::Malformed)?,
        &["schema", "entries"],
    )?;
    match take(&mut root, "schema") {
        Json::Int(1) => {}
        Json::Int(version) => {
            return Err(MigrationError::UnknownVersion {
                version: i32::try_from(version).unwrap_or(i32::MAX),
            });
        }
        _ => return Err(MigrationError::Malformed),
    }
    let Json::Array(entries) = take(&mut root, "entries") else {
        return Err(MigrationError::Malformed);
    };
    if entries.len() > 8 {
        return Err(ModelError::new("entries", Reason::TooMany { max: 8 }).into());
    }
    let mut profiles = Vec::new();
    for (position, entry) in entries.into_iter().enumerate() {
        let at = index("entries", position);
        let mut entry = object(entry, &KEYS)?;
        let mut text = |name: &str| match take(&mut entry, name) {
            Json::String(value) => Ok(value),
            _ => Err(MigrationError::Malformed),
        };
        let (id, name, token) = (text("id")?, text("name")?, text("kind")?);
        let configuration = Secret::from_string(text("configuration")?);
        let kind = match RouteKind::from_token(&token) {
            Some(RouteKind::Unsupported { .. }) | None => {
                return Err(ModelError::new(field(&at, "kind"), Reason::Unsupported).into());
            }
            Some(kind) => kind,
        };
        let route = restore_stored(&kind, configuration, &field(&at, "configuration"))?;
        profiles.push((id, name, route));
    }
    Ok(RouteInventory::from_restored(profiles, "entries")?)
}

/// Migrates the web's or desktop's decrypted route inventory plaintext.
#[export]
pub fn migrate_from_web_route_inventory(
    plain: Vec<u8>,
) -> Result<Arc<RouteInventory>, MigrationError> {
    let plain = zeroize::Zeroizing::new(plain);
    decode(&plain).map(Arc::new)
}
