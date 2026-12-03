//! Meanings of the record types this version knows, version compatibility and
//! the uniqueness rules a merge can break.
//!
//! Unknown record types, unknown fields and unknown enum values are never
//! errors: they are preserved for newer apps. Known fields with invalid values
//! are errors.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use serde_json::Value;
use tachiai_model::limits;
use tachiai_model::resource::{Intent, Service, is_identity, is_kind};

use crate::document::{Record, RecordKey, SchemaVersion, State};

/// The schema version this library reads and writes.
pub const CURRENT: SchemaVersion = SchemaVersion { major: 1, minor: 0 };

pub const PROVIDER: &str = "provider";
pub const STREAM: &str = "stream";
pub const PROVIDER_ORDER: &str = "providerOrder";
pub const STREAM_ORDER: &str = "streamOrder";
pub const ROUTE: &str = "route";
pub const DEVICE: &str = "device";
/// The ID of the single `providerOrder` record.
pub const PROVIDER_ORDER_ID: &str = "all";

pub const MAX_PROVIDER_ROUTES: usize = limits::MAX_PROVIDER_ROUTES as usize;
pub const MAX_ORDER: usize = 64;
/// Present providers a merged setup may hold before it needs review.
pub const MAX_PROVIDERS: usize = limits::MAX_PROVIDER_INSTANCES as usize;
/// Present streams one provider may hold before it needs review.
pub const MAX_STREAMS_PER_PROVIDER: usize = limits::MAX_STREAMS_PER_PROVIDER as usize;
const PROTOCOLS: &[&str] = &[
    "wireguard",
    "http-connect",
    "socks5",
    "openvpn",
    "openconnect",
];

/// The fields this version knows for a record type, or `None` for an unknown type.
pub fn known_fields(kind: &str) -> Option<&'static [&'static str]> {
    Some(match kind {
        PROVIDER => &[
            "service",
            "defaultName",
            "customName",
            "routes",
            "sourceLanguage",
        ],
        STREAM => &["provider", "resource", "title", "quality"],
        PROVIDER_ORDER | STREAM_ORDER => &["order"],
        ROUTE => &["name", "protocol", "lead"],
        DEVICE => &["name"],
        _ => return None,
    })
}

/// True when this version understands the field, so the user can merge it.
/// Conflicts on other fields can only be resolved with this or that.
pub fn is_known_field(kind: &str, field: &str) -> bool {
    known_fields(kind).is_some_and(|fields| fields.contains(&field))
}

/// How two apps' schema versions relate.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Compatibility {
    /// They can sync. Additive differences are preserved either way.
    Compatible,
    /// This app must be updated before it can sync with the other.
    UpdateLocal,
    /// The other app must be updated.
    UpdateRemote,
}

/// Each app supports its own `major` and the previous one (decision D2).
pub fn compatibility(local: SchemaVersion, remote: SchemaVersion) -> Compatibility {
    match local.major.abs_diff(remote.major) {
        0 | 1 => Compatibility::Compatible,
        _ if local.major < remote.major => Compatibility::UpdateLocal,
        _ => Compatibility::UpdateRemote,
    }
}

/// Whether this version can use a record.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Support {
    Supported,
    /// Known type with a value this version doesn't handle, such as a new
    /// service. Show it as unsupported on this version and keep it.
    Unsupported(String),
    /// A record type from a newer version. Carry it without showing it.
    UnknownType,
}

/// A known field holds a value its type doesn't allow.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SchemaError {
    pub record: RecordKey,
    pub field: String,
}

impl fmt::Display for SchemaError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "field {} of record {} has an invalid value",
            self.field, self.record
        )
    }
}

impl std::error::Error for SchemaError {}

/// Checks every known field present in a record. Missing fields are allowed:
/// records can arrive partly from older apps.
pub fn check_record(record: &Record) -> Result<Support, SchemaError> {
    let Some(fields) = known_fields(&record.kind) else {
        return Ok(Support::UnknownType);
    };
    let mut support = Support::Supported;
    let id_ok = match record.kind.as_str() {
        PROVIDER_ORDER => record.id == PROVIDER_ORDER_ID,
        DEVICE => crate::document::valid_device(&record.id),
        _ => uuid(&record.id),
    };
    if !id_ok {
        return Err(SchemaError {
            record: record.key(),
            field: "id".to_owned(),
        });
    }
    for field in fields {
        let Some(value) = record.value(field) else {
            continue;
        };
        let outcome = check_field(&record.kind, field, value);
        match outcome {
            Check::Valid => {}
            Check::Unsupported(reason) => {
                if support == Support::Supported {
                    support = Support::Unsupported(reason);
                }
            }
            Check::Invalid => {
                return Err(SchemaError {
                    record: record.key(),
                    field: (*field).to_owned(),
                });
            }
        }
    }
    Ok(support)
}

/// Checks every record in a state.
pub fn check_state(state: &State) -> Result<BTreeMap<RecordKey, Support>, SchemaError> {
    state
        .records()
        .map(|record| check_record(record).map(|support| (record.key(), support)))
        .collect()
}

enum Check {
    Valid,
    Unsupported(String),
    Invalid,
}

impl From<bool> for Check {
    fn from(valid: bool) -> Self {
        if valid { Check::Valid } else { Check::Invalid }
    }
}

fn check_field(kind: &str, field: &str, value: &Value) -> Check {
    match (kind, field) {
        (PROVIDER, "service") => service(value),
        (PROVIDER, "defaultName") => text(value, 64).into(),
        (PROVIDER, "customName") => (value.is_null() || text(value, 64)).into(),
        (PROVIDER, "routes") => routes(value).into(),
        (PROVIDER, "sourceLanguage") => {
            (value.is_null() || value.as_str().is_some_and(language)).into()
        }
        (STREAM, "provider") => value.as_str().is_some_and(uuid).into(),
        (STREAM, "resource") => resource(value),
        (STREAM, "title") => text(value, 160).into(),
        (STREAM, "quality") => quality(value).into(),
        (PROVIDER_ORDER | STREAM_ORDER, "order") => order(value).into(),
        (ROUTE, "name") => text(value, 48).into(),
        (ROUTE, "protocol") => enumerated(value, PROTOCOLS, "route protocol"),
        (ROUTE, "lead") => (value.is_null() || lead(value)).into(),
        (DEVICE, "name") => text(value, 64).into(),
        _ => Check::Valid,
    }
}

/// The model's services. A well-formed unknown token, including the retired
/// `youtube`, is a newer addition this version carries without using.
fn service(value: &Value) -> Check {
    match value.as_str().and_then(Service::from_token) {
        Some(Service::Unsupported { token }) => Check::Unsupported(format!("service {token}")),
        Some(_) => Check::Valid,
        None => Check::Invalid,
    }
}

/// A known enumeration. Unknown but well-formed values are newer additions.
fn enumerated(value: &Value, known: &[&str], what: &str) -> Check {
    match value.as_str() {
        Some(name) if known.contains(&name) => Check::Valid,
        Some(name) if token(name) => Check::Unsupported(format!("{what} {name}")),
        _ => Check::Invalid,
    }
}

fn token(value: &str) -> bool {
    let mut chars = value.chars();
    value.len() <= 32
        && chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// Display text under the model's rule: 1 to `max` UTF-16 code units,
/// trimmed, no Cc and no BMP Cf characters.
fn text(value: &Value, max: usize) -> bool {
    value
        .as_str()
        .is_some_and(|text| tachiai_model::text::check(text, max).is_ok())
}

/// Canonical lowercase UUID text.
pub fn uuid(value: &str) -> bool {
    tachiai_model::id::is_uuid(value)
}

fn language(value: &str) -> bool {
    if value == "auto" {
        return true;
    }
    let mut parts = value.split('-');
    let primary = parts.next().unwrap_or_default();
    (2..=8).contains(&primary.len())
        && primary.chars().all(|c| c.is_ascii_alphabetic())
        && parts.all(|part| {
            (1..=8).contains(&part.len()) && part.chars().all(|c| c.is_ascii_alphanumeric())
        })
}

fn exact_object<'a>(
    value: &'a Value,
    allowed: &[&str],
) -> Option<&'a serde_json::Map<String, Value>> {
    let object = value.as_object()?;
    object
        .keys()
        .all(|key| allowed.contains(&key.as_str()))
        .then_some(object)
}

/// `[{"system": true} | {"route": "<uuid>"}]`, at most eight, no repeats.
fn routes(value: &Value) -> bool {
    let Some(list) = value.as_array() else {
        return false;
    };
    let mut seen = BTreeSet::new();
    list.len() <= MAX_PROVIDER_ROUTES
        && list.iter().all(|choice| {
            let Some(object) = exact_object(choice, &["system", "route"]) else {
                return false;
            };
            let valid = match (object.get("system"), object.get("route")) {
                (Some(Value::Bool(true)), None) => true,
                (None, Some(Value::String(id))) => uuid(id),
                _ => false,
            };
            valid && seen.insert(choice.to_string())
        })
}

/// `{"kind", "identity", "intent"}` under the model's resource rules. A new
/// intent is an unsupported addition.
fn resource(value: &Value) -> Check {
    let Some(object) = exact_object(value, &["kind", "identity", "intent"]) else {
        return Check::Invalid;
    };
    let kind_ok = object
        .get("kind")
        .and_then(Value::as_str)
        .is_some_and(is_kind);
    let identity_ok = object
        .get("identity")
        .and_then(Value::as_str)
        .is_some_and(is_identity);
    if !kind_ok || !identity_ok {
        return Check::Invalid;
    }
    match object
        .get("intent")
        .and_then(Value::as_str)
        .and_then(Intent::from_token)
    {
        Some(Intent::Unsupported { token }) => Check::Unsupported(format!("intent {token}")),
        Some(_) => Check::Valid,
        None => Check::Invalid,
    }
}

/// `{"video": track|null, "audio": track|null}`; null means automatic.
fn quality(value: &Value) -> bool {
    let Some(object) = exact_object(value, &["video", "audio"]) else {
        return false;
    };
    object.len() == 2
        && object
            .values()
            .all(|track| track.is_null() || quality_track(track))
}

fn quality_track(value: &Value) -> bool {
    const NUMBERS: [&str; 5] = [
        "bitrateBps",
        "width",
        "height",
        "channelCount",
        "sampleRateHz",
    ];
    let mut allowed = vec!["codec"];
    allowed.extend(NUMBERS);
    let Some(object) = exact_object(value, &allowed) else {
        return false;
    };
    object
        .get("codec")
        .and_then(Value::as_str)
        .is_some_and(token)
        && NUMBERS.iter().all(|name| match object.get(*name) {
            None | Some(Value::Null) => true,
            Some(number) => number
                .as_u64()
                .is_some_and(|n| n > 0 && n <= u64::from(u32::MAX)),
        })
}

/// A list of distinct UUIDs.
fn order(value: &Value) -> bool {
    let Some(list) = value.as_array() else {
        return false;
    };
    let mut seen = BTreeSet::new();
    list.len() <= MAX_ORDER
        && list
            .iter()
            .all(|id| id.as_str().is_some_and(|id| uuid(id) && seen.insert(id)))
}

/// `{"note": "<text>"}`. Decision D5: no server-host lead for now.
fn lead(value: &Value) -> bool {
    exact_object(value, &["note"])
        .is_some_and(|object| object.get("note").is_none_or(|note| text(note, 80)))
}

/// A local uniqueness rule that two separately valid devices broke together.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Violation {
    /// Providers of one service share a display name, ignoring case.
    DuplicateProviderName {
        service: String,
        name: String,
        providers: Vec<String>,
    },
    /// One provider saved the same resource more than once.
    DuplicateStream {
        provider: String,
        resource: String,
        streams: Vec<String>,
    },
    /// More providers are present than one setup may hold.
    TooManyProviders { providers: Vec<String> },
    /// One provider holds more streams than it may.
    TooManyStreams {
        provider: String,
        streams: Vec<String>,
    },
}

/// Finds broken uniqueness and count rules among present records.
///
/// Like uniqueness, the model's count limits (16 providers, 32 streams per
/// provider) can be broken together by two separately valid devices, so they
/// are review items rather than schema errors.
pub fn violations(state: &State) -> Vec<Violation> {
    let mut names: BTreeMap<(String, String), Vec<String>> = BTreeMap::new();
    for record in state.present(PROVIDER) {
        let service = record
            .value("service")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let name = record
            .value("customName")
            .and_then(Value::as_str)
            .or_else(|| record.value("defaultName").and_then(Value::as_str));
        if let Some(name) = name {
            names
                .entry((service.to_owned(), name.to_lowercase()))
                .or_default()
                .push(record.id.clone());
        }
    }
    let mut resources: BTreeMap<(String, String), Vec<String>> = BTreeMap::new();
    let mut streams: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for record in state.present(STREAM) {
        let provider = record.value("provider").and_then(Value::as_str);
        if let (Some(provider), Some(resource)) = (provider, record.value("resource")) {
            resources
                .entry((provider.to_owned(), resource.to_string()))
                .or_default()
                .push(record.id.clone());
        }
        if let Some(provider) = provider {
            streams
                .entry(provider.to_owned())
                .or_default()
                .push(record.id.clone());
        }
    }
    let providers: Vec<String> = state
        .present(PROVIDER)
        .map(|record| record.id.clone())
        .collect();
    let duplicates = |entries: Vec<String>| (entries.len() > 1).then_some(entries);
    names
        .into_iter()
        .filter_map(|((service, name), providers)| {
            duplicates(providers).map(|providers| Violation::DuplicateProviderName {
                service,
                name,
                providers,
            })
        })
        .chain(
            resources
                .into_iter()
                .filter_map(|((provider, resource), streams)| {
                    duplicates(streams).map(|streams| Violation::DuplicateStream {
                        provider,
                        resource,
                        streams,
                    })
                }),
        )
        .chain(
            (providers.len() > MAX_PROVIDERS).then(|| Violation::TooManyProviders {
                providers: providers.clone(),
            }),
        )
        .chain(
            streams
                .into_iter()
                .filter(|(_, streams)| streams.len() > MAX_STREAMS_PER_PROVIDER)
                .map(|(provider, streams)| Violation::TooManyStreams { provider, streams }),
        )
        .collect()
}

/// The order to show: the chosen order filtered to present IDs, then any
/// present IDs it lacks, sorted so every device gets the same result.
pub fn normalized_order(order: Option<&Value>, present: &BTreeSet<String>) -> Vec<String> {
    let mut result = Vec::new();
    let mut seen = BTreeSet::new();
    for id in order
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if present.contains(id) && seen.insert(id.to_owned()) {
            result.push(id.to_owned());
        }
    }
    result.extend(present.iter().filter(|id| !seen.contains(*id)).cloned());
    result
}

/// Records this version can carry but not store locally: unknown record types,
/// records with unsupported values (such as a newer service), and streams and
/// stream orders that belong to such a provider. A platform export lacks
/// them, and that absence must never be read as a local deletion.
pub fn carried_only(state: &State) -> BTreeSet<RecordKey> {
    let mut carried: BTreeSet<RecordKey> = state
        .records()
        .filter(|record| !matches!(check_record(record), Ok(Support::Supported)))
        .map(Record::key)
        .collect();
    let providers: BTreeSet<String> = carried
        .iter()
        .filter(|key| key.kind == PROVIDER)
        .map(|key| key.id.clone())
        .collect();
    for record in state.records() {
        let owner = match record.kind.as_str() {
            STREAM => record
                .value("provider")
                .and_then(Value::as_str)
                .map(str::to_owned),
            STREAM_ORDER => Some(record.id.clone()),
            _ => None,
        };
        if owner.is_some_and(|provider| providers.contains(&provider)) {
            carried.insert(record.key());
        }
    }
    carried
}
