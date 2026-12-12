//! Provider instances, their route pools, names and order.
//!
//! Follows Android (`A/presentation/{ProviderInstance,ProviderSetup,SourceSetup}.kt`,
//! `A/feature/connections/ProviderInstanceStore.kt`). List order is the
//! provider order.

use crate::document::DocumentType;
use crate::error::{DocumentError, ModelError, Reason, RecordError, field, index};
use crate::export;
use crate::id::{ABEMA_PROVIDER_ID, TWITCH_PROVIDER_ID, is_token, is_uuid};
use crate::json::{self, ExtraField, Json, ObjectReader, ObjectWriter};
use crate::limits::{
    MAX_PREVIOUS_ROUTES, MAX_PROVIDER_INSTANCES, MAX_PROVIDER_NAME, MAX_PROVIDER_ROUTES,
};
use crate::resource::{Service, read_service};
use crate::text;
use tachiai_core::{contains_ignoring_case, kotlin_space};

pub const PROVIDER_REGISTRY: DocumentType = DocumentType {
    format: "tachiai-provider-registry",
    major: 1,
    minor: 0,
    max_bytes: MAX_PROVIDER_REGISTRY_DOCUMENT_BYTES,
};
/// Sized by `tests::largest_documents` for a registry full to its counts.
pub const MAX_PROVIDER_REGISTRY_DOCUMENT_BYTES: usize = 256 * 1024;

/// A route an instance uses: the system network or a saved route profile.
///
/// Canonical JSON is `{"system": true}` or
/// `{"route": "<uuid>", "nameSnapshot": "Tokyo"}`; `nameSnapshot` is Android's
/// copy of the profile name, written only when present. Sync ignores it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RouteRef {
    System,
    Saved {
        route: String,
        name_snapshot: Option<String>,
    },
}

impl RouteRef {
    /// The identity a pool keeps distinct: system, or the route ID.
    pub fn key(&self) -> Option<&str> {
        match self {
            RouteRef::System => None,
            RouteRef::Saved { route, .. } => Some(route),
        }
    }

    pub fn check(&self, path: &str) -> Result<(), ModelError> {
        if let RouteRef::Saved {
            route,
            name_snapshot,
        } = self
        {
            if !is_uuid(route) {
                return Err(ModelError::new(field(path, "route"), Reason::Pattern));
            }
            if let Some(name) = name_snapshot {
                check_text(name, MAX_PROVIDER_NAME, &field(path, "nameSnapshot"))?;
            }
        }
        Ok(())
    }

    pub fn to_json(&self) -> Json {
        match self {
            RouteRef::System => ObjectWriter::new().bool("system", true).build(),
            RouteRef::Saved {
                route,
                name_snapshot,
            } => {
                let writer = ObjectWriter::new().string("route", route);
                match name_snapshot {
                    Some(name) => writer.string("nameSnapshot", name).build(),
                    None => writer.build(),
                }
            }
        }
    }

    /// Route references are closed objects, as in sync's wire format.
    pub fn read(value: Json, path: &str) -> Result<Self, ModelError> {
        let mut reader = ObjectReader::new(value, path)?;
        let result = match (reader.take("system"), reader.take("route")) {
            (Some(Json::Bool(true)), None) => RouteRef::System,
            (None, Some(route)) => {
                let route = json::as_string(route, &field(path, "route"))?;
                let name_snapshot = reader.optional_string("nameSnapshot")?;
                RouteRef::Saved {
                    route,
                    name_snapshot,
                }
            }
            _ => return Err(ModelError::new(path, Reason::Pattern)),
        };
        reader.finish_closed()?;
        result.check(path)?;
        Ok(result)
    }
}

pub(crate) fn check_text(value: &str, max: u32, path: &str) -> Result<(), ModelError> {
    text::check(value, max as usize).map_err(|reason| ModelError::new(path, reason))
}

/// Checks an ordered route pool: at most 8, distinct by system or route ID.
/// The first entry is the primary route. An empty pool is valid and means
/// "route choice required"; it never falls back to the system network.
pub fn check_route_pool(routes: &[RouteRef], path: &str) -> Result<(), ModelError> {
    if routes.len() > MAX_PROVIDER_ROUTES as usize {
        return Err(ModelError::new(
            path,
            Reason::TooMany {
                max: MAX_PROVIDER_ROUTES,
            },
        ));
    }
    for (position, route) in routes.iter().enumerate() {
        let at = index(path, position);
        route.check(&at)?;
        if routes[..position]
            .iter()
            .any(|earlier| earlier.key() == route.key())
        {
            return Err(ModelError::new(at, Reason::Duplicate));
        }
    }
    Ok(())
}

/// Reads an array of route references.
pub fn read_routes(value: Json, path: &str) -> Result<Vec<RouteRef>, ModelError> {
    json::as_array(value, path)?
        .into_iter()
        .enumerate()
        .map(|(position, item)| RouteRef::read(item, &index(path, position)))
        .collect()
}

fn routes_json(routes: &[RouteRef]) -> Json {
    Json::Array(routes.iter().map(RouteRef::to_json).collect())
}

/// One configured provider instance.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderInstance {
    pub id: String,
    pub service: Service,
    pub default_name: String,
    /// `None` shows `default_name`; the UI maps an empty entry to `None`.
    pub custom_name: Option<String>,
    /// The route pool: primary first, then fallbacks.
    pub routes: Vec<RouteRef>,
    /// Historical routes, never used for routing. Local: never synced.
    pub previous_routes: Vec<RouteRef>,
    pub extra: Vec<ExtraField>,
}

impl ProviderInstance {
    pub fn display_name(&self) -> &str {
        self.custom_name.as_deref().unwrap_or(&self.default_name)
    }

    pub fn check(&self, path: &str) -> Result<(), ModelError> {
        if !is_uuid(&self.id) {
            return Err(ModelError::new(field(path, "id"), Reason::Pattern));
        }
        check_service(&self.service, &field(path, "service"))?;
        let reserved = match self.id.as_str() {
            ABEMA_PROVIDER_ID => Some(Service::Abema),
            TWITCH_PROVIDER_ID => Some(Service::Twitch),
            _ => None,
        };
        if reserved.is_some_and(|service| service != self.service) {
            return Err(ModelError::new(field(path, "id"), Reason::ReservedId));
        }
        check_text(
            &self.default_name,
            MAX_PROVIDER_NAME,
            &field(path, "defaultName"),
        )?;
        if let Some(name) = &self.custom_name {
            check_text(name, MAX_PROVIDER_NAME, &field(path, "customName"))?;
        }
        check_route_pool(&self.routes, &field(path, "routes"))?;
        let previous = field(path, "previousRoutes");
        if self.previous_routes.len() > MAX_PREVIOUS_ROUTES as usize {
            return Err(ModelError::new(
                previous,
                Reason::TooMany {
                    max: MAX_PREVIOUS_ROUTES,
                },
            ));
        }
        for (position, route) in self.previous_routes.iter().enumerate() {
            route.check(&index(&previous, position))?;
        }
        json::check_extra_paths(&self.extra, &[""], path)
    }

    pub fn to_json(&self, path: &str) -> Result<Json, ModelError> {
        ObjectWriter::new()
            .string("id", &self.id)
            .string("service", self.service.token())
            .string("defaultName", &self.default_name)
            .optional_string("customName", self.custom_name.as_deref())
            .field("routes", routes_json(&self.routes))
            .field("previousRoutes", routes_json(&self.previous_routes))
            .finish(&self.extra, "", path)
    }

    pub fn read(value: Json, path: &str) -> Result<Self, ModelError> {
        let mut reader = ObjectReader::new(value, path)?;
        let id = reader.string("id")?;
        let service = read_service(reader.required("service")?, &reader.at("service"))?;
        let default_name = reader.string("defaultName")?;
        let custom_name = reader.optional_string("customName")?;
        let routes = read_routes(reader.required("routes")?, &reader.at("routes"))?;
        let previous_routes = match reader.optional("previousRoutes") {
            None => Vec::new(),
            Some(value) => read_routes(value, &reader.at("previousRoutes"))?,
        };
        let mut extra = Vec::new();
        reader.finish(&mut extra, "")?;
        let instance = Self {
            id,
            service,
            default_name,
            custom_name,
            routes,
            previous_routes,
            extra,
        };
        instance.check(path)?;
        Ok(instance)
    }
}

/// A service value must be a well-formed token, spelled canonically.
pub(crate) fn check_service(service: &Service, path: &str) -> Result<(), ModelError> {
    match service {
        Service::Unsupported { token }
            if !is_token(token) || Service::from_token(token).as_ref() != Some(service) =>
        {
            Err(ModelError::new(path, Reason::Pattern))
        }
        _ => Ok(()),
    }
}

/// The ordered provider instances; list order is the provider order.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderRegistry {
    pub instances: Vec<ProviderInstance>,
    /// The schema minor read from storage (0 for a new document); the writer
    /// keeps the larger of it and its own.
    pub schema_minor: u32,
    pub extra: Vec<ExtraField>,
}

/// A record that belongs to a provider instance and must be deleted with it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InstanceRecord {
    /// The instance's configured stream list.
    StreamList,
    /// Its ABEMA grant record (ABEMA instances).
    AbemaGrant,
    /// Its Twitch grant record (Twitch instances).
    TwitchGrant,
    /// Its entries in the provider text settings (`text_settings_without_instance`).
    TextSettings,
}

/// The registry after removing an instance, and the records to delete.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderRemoval {
    pub registry: ProviderRegistry,
    pub records: Vec<InstanceRecord>,
}

/// The full order for a reorder of the shown items: `order` must name every
/// shown ID (`ids` marks which are shown) exactly once; the hidden IDs follow
/// in their current order.
pub(crate) fn shown_order(
    ids: &[(&str, bool)],
    order: &[String],
) -> Result<Vec<String>, ModelError> {
    let shown = ids.iter().filter(|(_, shown)| *shown).count();
    if order.len() != shown {
        return Err(ModelError::new("order", Reason::NotFound));
    }
    for (position, id) in order.iter().enumerate() {
        if order[..position].contains(id) {
            return Err(ModelError::new(index("order", position), Reason::Duplicate));
        }
        if !ids.iter().any(|(item, shown)| *shown && item == id) {
            return Err(ModelError::new(index("order", position), Reason::NotFound));
        }
    }
    Ok(order
        .iter()
        .cloned()
        .chain(
            ids.iter()
                .filter(|(_, shown)| !*shown)
                .map(|(id, _)| (*id).to_owned()),
        )
        .collect())
}

fn same_name(first: &str, second: &str) -> bool {
    first.to_lowercase() == second.to_lowercase()
}

/// Whether two provider instance names clash: equal ignoring case (Android's
/// `lowercase(Locale.ROOT)` comparison). Two instances of one service may not
/// share a display name.
#[export]
pub fn provider_names_match(first: String, second: String) -> bool {
    same_name(&first, &second)
}

/// The reserved instance ID of a service's original instance, which keeps the
/// original provider settings and local grant; `None` for an unsupported
/// service.
#[export]
pub fn provider_reserved_instance_id(service: Service) -> Option<String> {
    match service {
        Service::Abema => Some(ABEMA_PROVIDER_ID.to_owned()),
        Service::Twitch => Some(TWITCH_PROVIDER_ID.to_owned()),
        Service::Unsupported { .. } => None,
    }
}

/// Whether an instance is its service's original one, still under its
/// default name (#1496). The picker's Assign names only the stream and feed
/// for it, and names any other instance too ("Assign … using …").
#[export]
pub fn provider_is_service_default(
    id: String,
    service: Service,
    custom_name: Option<String>,
) -> bool {
    custom_name.is_none()
        && provider_reserved_instance_id(service).is_some_and(|reserved| reserved == id)
}

/// Whether an instance ID may hold Twitch catalog state (its account and
/// catalog connection): a canonical instance ID other than ABEMA's original
/// instance, which is always ABEMA.
#[export]
pub fn provider_may_hold_twitch_catalog(id: String) -> bool {
    is_uuid(&id) && id != ABEMA_PROVIDER_ID
}

/// A service's title, "ABEMA" or "Twitch"; `None` when unsupported (#1496).
#[export]
pub fn service_title(service: Service) -> Option<String> {
    service.title().map(str::to_owned)
}

/// How a provider instance is named in lists and headings: its name, and the
/// service title beside it unless the name already says it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderDisplayNames {
    pub primary: String,
    /// The service title, shown after the name; `None` when the name already
    /// contains it (ignoring case) or stands in for it.
    pub service: Option<String>,
}

/// A name being typed for an instance, read as the provider settings read it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderNameDraft {
    /// The draft trimmed (as Kotlin trims), or `None` when that is empty: the
    /// instance then shows its default name.
    pub custom_name: Option<String>,
    /// Whether the name shown would pass the text rule and differ (ignoring
    /// case) from every other instance of the service in `registry`.
    pub valid: bool,
}

/// Reads `draft` as instance `id`'s new name (Android's provider settings):
/// trimmed, empty meaning the default name, and valid when renaming `id` to
/// it keeps `registry` valid.
#[export]
pub fn provider_name_draft(
    registry: ProviderRegistry,
    id: String,
    draft: String,
) -> ProviderNameDraft {
    let trimmed = draft.trim_matches(kotlin_space);
    let custom_name = (!trimmed.is_empty()).then(|| trimmed.to_owned());
    let valid = registry.rename(&id, custom_name.clone()).is_ok();
    ProviderNameDraft { custom_name, valid }
}

/// An instance's display names (Android's `providerDisplayNames`): a blank
/// `name` shows the service title alone; a name containing the title
/// (ignoring case) shows alone; any other name shows with the title. An
/// unsupported service is titled by its token.
#[export]
pub fn provider_display_names(name: String, service: Service) -> ProviderDisplayNames {
    let title = service.title().unwrap_or(service.token()).to_owned();
    if name.chars().all(kotlin_space) {
        ProviderDisplayNames {
            primary: title,
            service: None,
        }
    } else if contains_ignoring_case(&name, &title) {
        ProviderDisplayNames {
            primary: name,
            service: None,
        }
    } else {
        ProviderDisplayNames {
            primary: name,
            service: Some(title),
        }
    }
}

impl ProviderRegistry {
    /// Android's uncommitted view without legacy settings: the two default
    /// instances, named `ABEMA` and `Twitch`, each with `[system]`.
    pub fn uncommitted_default() -> Self {
        let instance = |id: &str, service: Service, name: &str| ProviderInstance {
            id: id.to_owned(),
            service,
            default_name: name.to_owned(),
            custom_name: None,
            routes: vec![RouteRef::System],
            previous_routes: Vec::new(),
            extra: Vec::new(),
        };
        Self {
            instances: vec![
                instance(ABEMA_PROVIDER_ID, Service::Abema, "ABEMA"),
                instance(TWITCH_PROVIDER_ID, Service::Twitch, "Twitch"),
            ],
            schema_minor: 0,
            extra: Vec::new(),
        }
    }

    pub fn check(&self) -> Result<(), ModelError> {
        if self.instances.len() > MAX_PROVIDER_INSTANCES as usize {
            return Err(ModelError::new(
                "instances",
                Reason::TooMany {
                    max: MAX_PROVIDER_INSTANCES,
                },
            ));
        }
        for (position, instance) in self.instances.iter().enumerate() {
            let path = index("instances", position);
            instance.check(&path)?;
            let earlier = &self.instances[..position];
            if earlier.iter().any(|other| other.id == instance.id) {
                return Err(ModelError::new(field(&path, "id"), Reason::Duplicate));
            }
            if earlier.iter().any(|other| {
                other.service == instance.service
                    && same_name(other.display_name(), instance.display_name())
            }) {
                let name = if instance.custom_name.is_some() {
                    "customName"
                } else {
                    "defaultName"
                };
                return Err(ModelError::new(field(&path, name), Reason::Duplicate));
            }
        }
        json::check_extra_paths(&self.extra, &[""], "")
    }

    pub fn instance(&self, id: &str) -> Option<&ProviderInstance> {
        self.instances.iter().find(|instance| instance.id == id)
    }

    fn position(&self, id: &str) -> Result<usize, ModelError> {
        self.instances
            .iter()
            .position(|instance| instance.id == id)
            .ok_or_else(|| ModelError::new("id", Reason::NotFound))
    }

    /// `"<Title>"`, then `"<Title> 2"`, `"<Title> 3"`, skipping a name another
    /// instance of the service has as its default name or (ignoring case) its
    /// display name. `None` for an unsupported service.
    pub fn next_default_name(&self, service: &Service) -> Option<String> {
        let title = service.title()?;
        let mut ordinal = 1u32;
        loop {
            let name = if ordinal == 1 {
                title.to_owned()
            } else {
                format!("{title} {ordinal}")
            };
            let taken = self.instances.iter().any(|instance| {
                instance.service == *service
                    && (instance.default_name == name || same_name(instance.display_name(), &name))
            });
            if !taken {
                return Some(name);
            }
            ordinal += 1;
        }
    }

    fn checked(self) -> Result<Self, ModelError> {
        self.check()?;
        Ok(self)
    }

    /// Appends a new instance of `service` with the next default name and
    /// `[system]` routes. `id` is a new random UUID from the platform.
    pub fn create(&self, service: &Service, id: &str) -> Result<Self, ModelError> {
        if self.instances.len() >= MAX_PROVIDER_INSTANCES as usize {
            return Err(ModelError::new(
                "instances",
                Reason::TooMany {
                    max: MAX_PROVIDER_INSTANCES,
                },
            ));
        }
        let name = self
            .next_default_name(service)
            .ok_or_else(|| ModelError::new("service", Reason::Unsupported))?;
        self.add(ProviderInstance {
            id: id.to_owned(),
            service: service.clone(),
            default_name: name,
            custom_name: None,
            routes: vec![RouteRef::System],
            previous_routes: Vec::new(),
            extra: Vec::new(),
        })
    }

    pub fn add(&self, instance: ProviderInstance) -> Result<Self, ModelError> {
        let mut next = self.clone();
        next.instances.push(instance);
        next.checked()
    }

    pub fn rename(&self, id: &str, custom_name: Option<String>) -> Result<Self, ModelError> {
        let position = self.position(id)?;
        let mut next = self.clone();
        next.instances[position].custom_name = custom_name;
        next.checked()
    }

    /// Replaces the complete ordered route pool.
    pub fn set_routes(&self, id: &str, routes: Vec<RouteRef>) -> Result<Self, ModelError> {
        let position = self.position(id)?;
        let mut next = self.clone();
        next.instances[position].routes = routes;
        next.checked()
    }

    pub fn remove(&self, id: &str) -> Result<ProviderRemoval, ModelError> {
        let position = self.position(id)?;
        let mut next = self.clone();
        let removed = next.instances.remove(position);
        let mut records = vec![InstanceRecord::StreamList];
        match removed.service {
            Service::Abema => records.push(InstanceRecord::AbemaGrant),
            Service::Twitch => records.push(InstanceRecord::TwitchGrant),
            Service::Unsupported { .. } => {}
        }
        records.push(InstanceRecord::TextSettings);
        Ok(ProviderRemoval {
            registry: next.checked()?,
            records,
        })
    }

    /// Reorders to exactly `order`, which must name every instance once.
    pub fn reorder(&self, order: &[String]) -> Result<Self, ModelError> {
        if order.len() != self.instances.len() {
            return Err(ModelError::new("order", Reason::NotFound));
        }
        let mut instances = Vec::with_capacity(order.len());
        for (position, id) in order.iter().enumerate() {
            if order[..position].contains(id) {
                return Err(ModelError::new(index("order", position), Reason::Duplicate));
            }
            let instance = self
                .instance(id)
                .ok_or_else(|| ModelError::new(index("order", position), Reason::NotFound))?;
            instances.push(instance.clone());
        }
        Self {
            instances,
            ..self.clone()
        }
        .checked()
    }

    /// Reorders the instances this version shows (a supported service) to
    /// `order`, which names each exactly once; any it cannot show keep their
    /// places, in order, at the end.
    pub fn reorder_shown(&self, order: &[String]) -> Result<Self, ModelError> {
        let ids: Vec<(&str, bool)> = self
            .instances
            .iter()
            .map(|instance| {
                (
                    instance.id.as_str(),
                    !matches!(instance.service, Service::Unsupported { .. }),
                )
            })
            .collect();
        self.reorder(&shown_order(&ids, order)?)
    }

    /// The body without an envelope (also used inside the setup bundle).
    pub fn body(&self, writer: ObjectWriter, path: &str) -> Result<ObjectWriter, ModelError> {
        let instances = self
            .instances
            .iter()
            .enumerate()
            .map(|(position, instance)| {
                instance.to_json(&index(&field(path, "instances"), position))
            })
            .collect::<Result<_, _>>()?;
        Ok(writer.field("instances", Json::Array(instances)))
    }

    pub fn read_body(reader: &mut ObjectReader) -> Result<Vec<ProviderInstance>, ModelError> {
        let path = reader.at("instances");
        let items = reader.array("instances")?;
        if items.len() > MAX_PROVIDER_INSTANCES as usize {
            return Err(ModelError::new(
                path,
                Reason::TooMany {
                    max: MAX_PROVIDER_INSTANCES,
                },
            ));
        }
        items
            .into_iter()
            .enumerate()
            .map(|(position, item)| ProviderInstance::read(item, &index(&path, position)))
            .collect()
    }

    pub fn from_json(bytes: &[u8]) -> Result<Self, DocumentError> {
        let envelope = PROVIDER_REGISTRY.read(bytes)?;
        let mut reader = envelope.reader;
        let instances = Self::read_body(&mut reader)?;
        let mut extra = Vec::new();
        reader.finish(&mut extra, "")?;
        let registry = Self {
            instances,
            schema_minor: envelope.stored_minor,
            extra,
        };
        registry.check()?;
        Ok(registry)
    }

    pub fn to_json(&self) -> Result<Vec<u8>, DocumentError> {
        self.check()?;
        let writer = self.body(PROVIDER_REGISTRY.writer(self.schema_minor), "")?;
        PROVIDER_REGISTRY.finish(writer, &self.extra)
    }
}

/// Parses a stored provider registry document.
#[export]
pub fn provider_registry_from_json(json: Vec<u8>) -> Result<ProviderRegistry, DocumentError> {
    ProviderRegistry::from_json(&json)
}

/// The canonical document; refuses an invalid registry.
#[export]
pub fn provider_registry_to_json(registry: ProviderRegistry) -> Result<Vec<u8>, DocumentError> {
    registry.to_json()
}

/// Why a registry is invalid, or `None`.
#[export]
pub fn provider_registry_problem(registry: ProviderRegistry) -> Option<ModelError> {
    registry.check().err()
}

/// The view shown while no registry is stored: the two default instances
/// with `[system]` routes. It is written only on the first change.
#[export]
pub fn provider_registry_uncommitted_default() -> ProviderRegistry {
    ProviderRegistry::uncommitted_default()
}

/// The default name a new instance of `service` gets; `None` when unsupported.
#[export]
pub fn provider_registry_next_default_name(
    registry: ProviderRegistry,
    service: Service,
) -> Option<String> {
    registry.next_default_name(&service)
}

/// Appends a new instance of `service` with ID `id` (a new random UUID), the
/// next default name and `[system]` routes.
#[export]
pub fn provider_registry_create(
    registry: ProviderRegistry,
    service: Service,
    id: String,
) -> Result<ProviderRegistry, RecordError> {
    Ok(registry.create(&service, &id)?)
}

/// Appends an instance.
#[export]
pub fn provider_registry_add(
    registry: ProviderRegistry,
    instance: ProviderInstance,
) -> Result<ProviderRegistry, RecordError> {
    Ok(registry.add(instance)?)
}

/// Sets or clears (`None`) an instance's custom name.
#[export]
pub fn provider_registry_rename(
    registry: ProviderRegistry,
    id: String,
    custom_name: Option<String>,
) -> Result<ProviderRegistry, RecordError> {
    Ok(registry.rename(&id, custom_name)?)
}

/// Replaces an instance's complete ordered route pool.
#[export]
pub fn provider_registry_set_routes(
    registry: ProviderRegistry,
    id: String,
    routes: Vec<RouteRef>,
) -> Result<ProviderRegistry, RecordError> {
    Ok(registry.set_routes(&id, routes)?)
}

/// Removes an instance; the platform then deletes the listed records.
#[export]
pub fn provider_registry_remove(
    registry: ProviderRegistry,
    id: String,
) -> Result<ProviderRemoval, RecordError> {
    Ok(registry.remove(&id)?)
}

/// Reorders the instances to `order`, which names each exactly once.
#[export]
pub fn provider_registry_reorder(
    registry: ProviderRegistry,
    order: Vec<String>,
) -> Result<ProviderRegistry, RecordError> {
    Ok(registry.reorder(&order)?)
}

/// Reorders the instances this version shows to `order`, which names each
/// exactly once; instances of a service it does not offer keep their places,
/// in order, at the end (the setup screens' reorder).
#[export]
pub fn provider_registry_reorder_shown(
    registry: ProviderRegistry,
    order: Vec<String>,
) -> Result<ProviderRegistry, RecordError> {
    Ok(registry.reorder_shown(&order)?)
}

/// Why a route pool is invalid, or `None`.
#[export]
pub fn route_pool_problem(routes: Vec<RouteRef>) -> Option<ModelError> {
    check_route_pool(&routes, "").err()
}
