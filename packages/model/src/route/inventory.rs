//! The saved route inventory: at most eight profiles in saved order, stored
//! as one secret-bearing document (`tachiai-route-inventory`).
//!
//! Profiles are added and removed, never edited or renamed. Names are not
//! unique, and Android does not refuse a second profile with the same
//! configuration, so neither does the model. Every stored profile of a known
//! kind must restore; a profile of an unknown kind is preserved unparsed and
//! reported as unsupported. Writing re-emits each known profile's current
//! canonical text, as Android does on every mutation.

use std::sync::Arc;

use super::{ParsedRoute, RouteKind, restore};
use crate::document::DocumentType;
use crate::error::{DocumentError, ModelError, Reason, RecordError, field, index};
use crate::export;
use crate::id::is_uuid;
use crate::json::{ExtraField, Json, ObjectReader, ObjectWriter};
use crate::limits::{MAX_ROUTE_NAME, MAX_ROUTE_PROFILES, ROUTE_IMPORT_LIMIT};
use crate::secret::Secret;
use crate::text;

/// Eight profiles of 8 KiB configurations, each escaped to at most twice its
/// size, rounded up to a power of two by `largest_document_fits`.
pub const MAX_ROUTE_INVENTORY_DOCUMENT_BYTES: usize = 256 * 1024;

pub const ROUTE_INVENTORY: DocumentType = DocumentType {
    format: "tachiai-route-inventory",
    major: 1,
    minor: 0,
    max_bytes: MAX_ROUTE_INVENTORY_DOCUMENT_BYTES,
};

#[derive(Debug, Clone, PartialEq, Eq)]
enum StoredRoute {
    Known(ParsedRoute),
    /// A kind this version does not know, kept as stored.
    Unsupported {
        token: String,
        configuration: Secret,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Profile {
    id: String,
    name: String,
    route: StoredRoute,
    extra: Vec<ExtraField>,
}

/// The saved route profiles. Opaque in the bindings: configurations hold
/// credentials and keys.
#[export(opaque)]
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct RouteInventory {
    profiles: Vec<Profile>,
    stored_minor: u32,
    extra: Vec<ExtraField>,
}

/// One saved route without its configuration: the Routes screen's row and
/// the route shell that sync carries.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RouteSummary {
    pub id: String,
    pub name: String,
    pub kind: RouteKind,
    /// The display endpoint; `None` for an unsupported kind.
    pub endpoint: Option<String>,
    /// A WireGuard route's public key.
    pub public_key: Option<String>,
}

impl Profile {
    fn kind(&self) -> RouteKind {
        match &self.route {
            StoredRoute::Known(route) => route.kind(),
            StoredRoute::Unsupported { token, .. } => RouteKind::Unsupported {
                token: token.clone(),
            },
        }
    }

    fn summary(&self) -> RouteSummary {
        let route = match &self.route {
            StoredRoute::Known(route) => Some(route),
            StoredRoute::Unsupported { .. } => None,
        };
        RouteSummary {
            id: self.id.clone(),
            name: self.name.clone(),
            kind: self.kind(),
            endpoint: route.map(|route| route.endpoint().to_owned()),
            public_key: route.and_then(ParsedRoute::public_key),
        }
    }

    fn configuration(&self) -> &Secret {
        match &self.route {
            StoredRoute::Known(route) => route.configuration(),
            StoredRoute::Unsupported { configuration, .. } => configuration,
        }
    }
}

pub(crate) fn check_name(name: &str, path: &str) -> Result<(), ModelError> {
    text::check(name, MAX_ROUTE_NAME as usize).map_err(|reason| ModelError::new(path, reason))
}

/// Restores one stored configuration of `kind`; `path` names it for errors.
pub(crate) fn restore_stored(
    kind: &RouteKind,
    configuration: Secret,
    path: &str,
) -> Result<StoredRouteHandle, ModelError> {
    let bytes = configuration.reveal().as_bytes();
    if bytes.len() > ROUTE_IMPORT_LIMIT as usize {
        return Err(ModelError::new(
            path,
            Reason::TooLong {
                max: ROUTE_IMPORT_LIMIT,
            },
        ));
    }
    let route = match kind {
        RouteKind::Unsupported { token } => StoredRoute::Unsupported {
            token: token.clone(),
            configuration,
        },
        _ => StoredRoute::Known(
            restore(kind, bytes).map_err(|_| ModelError::new(path, Reason::Pattern))?,
        ),
    };
    Ok(StoredRouteHandle(route))
}

/// A restored profile configuration, for the legacy decoders.
pub(crate) struct StoredRouteHandle(StoredRoute);

impl RouteInventory {
    pub fn summaries(&self) -> Vec<RouteSummary> {
        self.profiles.iter().map(Profile::summary).collect()
    }

    /// Builds an inventory from restored profiles (`id`, `name`, route),
    /// checking ids, names and the count; `path` names the legacy list.
    pub(crate) fn from_restored(
        profiles: Vec<(String, String, StoredRouteHandle)>,
        path: &str,
    ) -> Result<Self, ModelError> {
        if profiles.len() > MAX_ROUTE_PROFILES as usize {
            return Err(ModelError::new(
                path,
                Reason::TooMany {
                    max: MAX_ROUTE_PROFILES,
                },
            ));
        }
        let mut inventory = RouteInventory::default();
        for (position, (id, name, route)) in profiles.into_iter().enumerate() {
            let at = index(path, position);
            if !is_uuid(&id) {
                return Err(ModelError::new(field(&at, "id"), Reason::Pattern));
            }
            if inventory.profiles.iter().any(|profile| profile.id == id) {
                return Err(ModelError::new(field(&at, "id"), Reason::Duplicate));
            }
            check_name(&name, &field(&at, "name"))?;
            inventory.profiles.push(Profile {
                id,
                name,
                route: route.0,
                extra: Vec::new(),
            });
        }
        Ok(inventory)
    }

    pub fn add(&self, id: &str, name: &str, route: &ParsedRoute) -> Result<Self, ModelError> {
        if !is_uuid(id) {
            return Err(ModelError::new("id", Reason::Pattern));
        }
        if self.profiles.iter().any(|profile| profile.id == id) {
            return Err(ModelError::new("id", Reason::Duplicate));
        }
        check_name(name, "name")?;
        if self.profiles.len() >= MAX_ROUTE_PROFILES as usize {
            return Err(ModelError::new(
                "profiles",
                Reason::TooMany {
                    max: MAX_ROUTE_PROFILES,
                },
            ));
        }
        let mut next = self.clone();
        next.profiles.push(Profile {
            id: id.to_owned(),
            name: name.to_owned(),
            route: StoredRoute::Known(route.clone()),
            extra: Vec::new(),
        });
        Ok(next)
    }

    pub fn remove(&self, id: &str) -> Result<Self, ModelError> {
        let position = self
            .profiles
            .iter()
            .position(|profile| profile.id == id)
            .ok_or_else(|| ModelError::new("id", Reason::NotFound))?;
        let mut next = self.clone();
        next.profiles.remove(position);
        Ok(next)
    }

    /// The parsed route of one profile, for the route process.
    pub fn route(&self, id: &str) -> Result<ParsedRoute, ModelError> {
        let profile = self
            .profiles
            .iter()
            .find(|profile| profile.id == id)
            .ok_or_else(|| ModelError::new("id", Reason::NotFound))?;
        match &profile.route {
            StoredRoute::Known(route) => Ok(route.clone()),
            StoredRoute::Unsupported { .. } => Err(ModelError::new("id", Reason::Unsupported)),
        }
    }

    pub fn from_storage_bytes(bytes: &[u8]) -> Result<Self, DocumentError> {
        let envelope = ROUTE_INVENTORY.read(bytes)?;
        let mut reader = envelope.reader;
        let items = reader.array("profiles")?;
        if items.len() > MAX_ROUTE_PROFILES as usize {
            return Err(ModelError::new(
                "profiles",
                Reason::TooMany {
                    max: MAX_ROUTE_PROFILES,
                },
            )
            .into());
        }
        let mut profiles: Vec<Profile> = Vec::new();
        for (position, item) in items.into_iter().enumerate() {
            let path = index("profiles", position);
            let mut item = ObjectReader::new(item, &path)?;
            let id = item.string("id")?;
            if !is_uuid(&id) {
                return Err(item.error("id", Reason::Pattern).into());
            }
            if profiles.iter().any(|profile| profile.id == id) {
                return Err(item.error("id", Reason::Duplicate).into());
            }
            let name = item.string("name")?;
            check_name(&name, &item.at("name"))?;
            let token = item.string("kind")?;
            let kind =
                RouteKind::from_token(&token).ok_or_else(|| item.error("kind", Reason::Pattern))?;
            let configuration = Secret::from_string(item.string("configuration")?);
            let route = restore_stored(&kind, configuration, &item.at("configuration"))?.0;
            let mut extra = Vec::new();
            item.finish(&mut extra, "")?;
            profiles.push(Profile {
                id,
                name,
                route,
                extra,
            });
        }
        let mut extra = Vec::new();
        reader.finish(&mut extra, "")?;
        Ok(Self {
            profiles,
            stored_minor: envelope.stored_minor,
            extra,
        })
    }

    pub fn to_storage_bytes(&self) -> Result<zeroize::Zeroizing<Vec<u8>>, DocumentError> {
        let mut items = Vec::with_capacity(self.profiles.len());
        for (position, profile) in self.profiles.iter().enumerate() {
            let path = index("profiles", position);
            items.push(
                ObjectWriter::new()
                    .string("id", &profile.id)
                    .string("name", &profile.name)
                    .string("kind", profile.kind().token())
                    .string("configuration", profile.configuration().reveal())
                    .finish(&profile.extra, "", &path)?,
            );
        }
        let writer = ROUTE_INVENTORY
            .writer(self.stored_minor)
            .field("profiles", Json::Array(items));
        ROUTE_INVENTORY.finish_secret(writer, &self.extra)
    }
}

/// An inventory without profiles.
#[export]
pub fn route_inventory_empty() -> Arc<RouteInventory> {
    Arc::new(RouteInventory::default())
}

/// Parses stored plaintext; every profile of a known kind must restore.
#[export]
pub fn route_inventory_from_storage_bytes(
    bytes: Vec<u8>,
) -> Result<Arc<RouteInventory>, DocumentError> {
    let bytes = zeroize::Zeroizing::new(bytes);
    RouteInventory::from_storage_bytes(&bytes).map(Arc::new)
}

/// Canonical storage plaintext. The caller encrypts it and then zero-fills it.
#[export]
pub fn route_inventory_to_storage_bytes(
    inventory: &RouteInventory,
) -> Result<Vec<u8>, DocumentError> {
    inventory
        .to_storage_bytes()
        .map(|mut bytes| std::mem::take(&mut *bytes))
}

/// Every profile without its configuration, in saved order.
#[export]
pub fn route_inventory_summaries(inventory: &RouteInventory) -> Vec<RouteSummary> {
    inventory.summaries()
}

/// The inventory with `route` saved as a new profile `id` named `name`.
#[export]
pub fn route_inventory_add(
    inventory: &RouteInventory,
    id: String,
    name: String,
    route: &ParsedRoute,
) -> Result<Arc<RouteInventory>, RecordError> {
    Ok(Arc::new(inventory.add(&id, &name, route)?))
}

/// The inventory without profile `id`.
#[export]
pub fn route_inventory_remove(
    inventory: &RouteInventory,
    id: String,
) -> Result<Arc<RouteInventory>, RecordError> {
    Ok(Arc::new(inventory.remove(&id)?))
}

/// The parsed route of profile `id` (`NotFound`, or `Unsupported` for a kind
/// this version cannot run).
#[export]
pub fn route_inventory_route(
    inventory: &RouteInventory,
    id: String,
) -> Result<Arc<ParsedRoute>, RecordError> {
    Ok(Arc::new(inventory.route(&id)?))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The largest valid document: eight profiles of an unsupported kind
    /// (stored unparsed) whose 8 KiB configurations all need escaping, with
    /// the longest names and kind tokens.
    #[test]
    fn largest_document_fits() {
        let profile = |position: usize| Profile {
            id: format!("00000000-0000-4000-8000-{position:012}"),
            name: "あ".repeat(MAX_ROUTE_NAME as usize),
            route: StoredRoute::Unsupported {
                token: "k".repeat(32),
                configuration: Secret::new(&"\"".repeat(ROUTE_IMPORT_LIMIT as usize)),
            },
            extra: Vec::new(),
        };
        let inventory = RouteInventory {
            profiles: (0..MAX_ROUTE_PROFILES as usize).map(profile).collect(),
            stored_minor: u32::MAX,
            extra: Vec::new(),
        };
        let size = inventory.to_storage_bytes().expect("fits").len();
        assert_eq!(MAX_ROUTE_INVENTORY_DOCUMENT_BYTES, size.next_power_of_two());
    }
}
