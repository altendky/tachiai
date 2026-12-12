//! Services, provider IDs and resource identity.
//!
//! Follows Android's `CatalogResource` (`A/provider/catalog/ProviderCatalog.kt`)
//! and `ConfiguredPrototypeSelection` for the playback kind. Equality is exact
//! and case-sensitive on every part.

use crate::error::{ModelError, Reason, field};
use crate::export;
use crate::id::is_token;
use crate::json::{Json, ObjectReader, ObjectWriter};
/// Live or replay playback of a feed: the core's type.
pub use tachiai_core::PlaybackKind;

/// A provider service. A well-formed unknown token is kept as `Unsupported`:
/// the record is shown as unsupported, never dropped or rewritten.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Service {
    Abema,
    Twitch,
    Unsupported { token: String },
}

impl Service {
    /// The lowercase token (`abema`, `twitch` or the unsupported token).
    pub fn token(&self) -> &str {
        match self {
            Service::Abema => "abema",
            Service::Twitch => "twitch",
            Service::Unsupported { token } => token,
        }
    }

    /// Parses a token; `None` when it is not a well-formed token.
    pub fn from_token(token: &str) -> Option<Self> {
        match token {
            "abema" => Some(Service::Abema),
            "twitch" => Some(Service::Twitch),
            _ if is_token(token) => Some(Service::Unsupported {
                token: token.to_owned(),
            }),
            _ => None,
        }
    }

    pub fn is_supported(&self) -> bool {
        !matches!(self, Service::Unsupported { .. })
    }

    /// The display title used for default instance names.
    pub fn title(&self) -> Option<&'static str> {
        match self {
            Service::Abema => Some("ABEMA"),
            Service::Twitch => Some("Twitch"),
            Service::Unsupported { .. } => None,
        }
    }
}

/// What a resource is for. Unknown well-formed tokens are kept.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum Intent {
    Channel,
    Broadcast,
    Video,
    Collection,
    Unsupported { token: String },
}

impl Intent {
    pub fn token(&self) -> &str {
        match self {
            Intent::Channel => "channel",
            Intent::Broadcast => "broadcast",
            Intent::Video => "video",
            Intent::Collection => "collection",
            Intent::Unsupported { token } => token,
        }
    }

    pub fn from_token(token: &str) -> Option<Self> {
        match token {
            "channel" => Some(Intent::Channel),
            "broadcast" => Some(Intent::Broadcast),
            "video" => Some(Intent::Video),
            "collection" => Some(Intent::Collection),
            _ if is_token(token) => Some(Intent::Unsupported {
                token: token.to_owned(),
            }),
            _ => None,
        }
    }

    /// Android's uppercase enum name, used only inside hash-key inputs.
    pub fn legacy_name(&self) -> Option<&'static str> {
        match self {
            Intent::Channel => Some("CHANNEL"),
            Intent::Broadcast => Some("BROADCAST"),
            Intent::Video => Some("VIDEO"),
            Intent::Collection => Some("COLLECTION"),
            Intent::Unsupported { .. } => None,
        }
    }
}

/// A resource: kind, identity and intent. The provider is implied by the
/// owning instance's service.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct Resource {
    /// `[a-z][a-z0-9_-]{0,31}`, for example `slot`, `episode`, `broadcaster`.
    pub kind: String,
    /// `[A-Za-z0-9][A-Za-z0-9._/-]{0,255}`.
    pub identity: String,
    pub intent: Intent,
}

/// `[a-z][a-z0-9_-]{0,31}`: a provider ID or resource kind.
pub fn is_kind(value: &str) -> bool {
    let bytes = value.as_bytes();
    (1..=32).contains(&bytes.len())
        && bytes[0].is_ascii_lowercase()
        && bytes[1..].iter().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'_' || *byte == b'-'
        })
}

/// `[A-Za-z0-9][A-Za-z0-9._/-]{0,255}`.
pub fn is_identity(value: &str) -> bool {
    let bytes = value.as_bytes();
    (1..=256).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'/' | b'-'))
}

impl Resource {
    pub fn new(kind: &str, identity: &str, intent: Intent) -> Self {
        Self {
            kind: kind.to_owned(),
            identity: identity.to_owned(),
            intent,
        }
    }

    /// Checks every part; `path` is the resource's path for errors.
    pub fn check(&self, path: &str) -> Result<(), ModelError> {
        if !is_kind(&self.kind) {
            return Err(ModelError::new(field(path, "kind"), Reason::Pattern));
        }
        if !is_identity(&self.identity) {
            return Err(ModelError::new(field(path, "identity"), Reason::Pattern));
        }
        if let Intent::Unsupported { token } = &self.intent
            && (!is_token(token) || Intent::from_token(token) != Some(self.intent.clone()))
        {
            return Err(ModelError::new(field(path, "intent"), Reason::Pattern));
        }
        Ok(())
    }

    /// The canonical JSON object.
    pub fn to_json(&self) -> Json {
        ObjectWriter::new()
            .string("kind", &self.kind)
            .string("identity", &self.identity)
            .string("intent", self.intent.token())
            .build()
    }

    /// Reads a canonical resource object at `path`; unknown fields go to
    /// `extra` at `relative`.
    pub fn read(
        value: Json,
        path: &str,
        extra: &mut Vec<crate::json::ExtraField>,
        relative: &str,
    ) -> Result<Self, ModelError> {
        let mut reader = ObjectReader::new(value, path)?;
        let kind = reader.string("kind")?;
        let identity = reader.string("identity")?;
        let intent_text = reader.string("intent")?;
        let intent = Intent::from_token(&intent_text)
            .ok_or_else(|| reader.error("intent", Reason::Pattern))?;
        reader.finish(extra, relative)?;
        let resource = Resource {
            kind,
            identity,
            intent,
        };
        resource.check(path)?;
        Ok(resource)
    }
}

/// Reads a service token at `path`.
pub fn read_service(value: Json, path: &str) -> Result<Service, ModelError> {
    let token = crate::json::as_string(value, path)?;
    Service::from_token(&token).ok_or_else(|| ModelError::new(path, Reason::Pattern))
}

/// The playback kind of a resource, following Android: `channel` is live,
/// `broadcast` and `video` are replays, `collection` and unsupported intents
/// have none.
pub fn playback_kind_of(resource: &Resource) -> Option<PlaybackKind> {
    match resource.intent {
        Intent::Channel => Some(PlaybackKind::Live),
        Intent::Broadcast | Intent::Video => Some(PlaybackKind::Replay),
        Intent::Collection | Intent::Unsupported { .. } => None,
    }
}

/// Why a resource is invalid, or `None` when it is valid.
#[export]
pub fn resource_problem(resource: Resource) -> Option<ModelError> {
    resource.check("").err()
}

/// The playback kind of a resource (Android's rule; the web mapped only
/// `video` to replay).
#[export]
pub fn playback_kind(resource: Resource) -> Option<PlaybackKind> {
    playback_kind_of(&resource)
}

/// Parses a service token; an unknown well-formed token is `Unsupported`.
#[export]
pub fn service_from_token(token: String) -> Option<Service> {
    Service::from_token(&token)
}

/// Whether `value` is a provider ID or resource kind,
/// `[a-z][a-z0-9_-]{0,31}`, as the model checks them (#1500).
#[export]
pub fn is_resource_kind(value: String) -> bool {
    is_kind(&value)
}

/// Whether `value` is a resource's public identity,
/// `[A-Za-z0-9][A-Za-z0-9._/-]{0,255}`, as the model checks it (#1500).
#[export]
pub fn is_resource_identity(value: String) -> bool {
    is_identity(&value)
}
