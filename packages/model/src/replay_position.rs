//! Remembered replay positions and the `tachiai-replay-positions` document.
//!
//! Follows Android (`A/presentation/ReplayPositions.kt`,
//! `A/feature/connections/ReplayPositionStore.kt`): keys hash only the item's
//! public identity (no instance, so accounts share a position); at most 200
//! entries, most recently saved first. These are conveniences, not settings:
//! an unreadable document reads as empty ([`replay_positions_read`]) and the
//! next save replaces it. Only this document and provider data
//! ([`crate::provider_data`]) have that rule.

use crate::document::DocumentType;
use crate::error::{DocumentError, ModelError, Reason, RecordError, field, index};
use crate::export;
use crate::json::{ExtraField, Json, ObjectReader, ObjectWriter};
use crate::keys::is_key;
use crate::limits::{MAX_REPLAY_POSITION_MS, MAX_REPLAY_POSITIONS};
use crate::resource::{Resource, is_kind};
use tachiai_core::{CatalogIdentity, replay_position_key};

pub const REPLAY_POSITIONS: DocumentType = DocumentType {
    format: "tachiai-replay-positions",
    major: 1,
    minor: 0,
    max_bytes: MAX_REPLAY_POSITIONS_DOCUMENT_BYTES,
};
/// The next power of two above the largest valid document, unknown fields aside.
pub const MAX_REPLAY_POSITIONS_DOCUMENT_BYTES: usize = 32 * 1024;

/// One remembered position.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplayPositionEntry {
    pub key: String,
    /// `0..=604_800_000`.
    pub position_ms: i64,
    pub extra: Vec<ExtraField>,
}

/// A position to record.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplayPositionUpdate {
    pub key: String,
    pub position_ms: i64,
}

/// The `tachiai-replay-positions` document, most recently saved first.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReplayPositions {
    pub entries: Vec<ReplayPositionEntry>,
    pub schema_minor: u32,
    pub extra: Vec<ExtraField>,
}

/// The replay-position key of a provider's resource, after checking both:
/// the core's [`replay_position_key`].
pub fn key_of(provider: &str, resource: &Resource) -> Result<String, ModelError> {
    if !is_kind(provider) {
        return Err(ModelError::new("provider", Reason::Pattern));
    }
    resource.check("resource")?;
    let intent = resource
        .intent
        .legacy_name()
        .ok_or_else(|| ModelError::new("resource.intent", Reason::Unsupported))?;
    Ok(replay_position_key(CatalogIdentity {
        provider_id: provider.to_owned(),
        kind: resource.kind.clone(),
        identity: resource.identity.clone(),
        intent: intent.to_owned(),
    }))
}

fn check_position(value: i64, path: &str) -> Result<(), ModelError> {
    if (0..=MAX_REPLAY_POSITION_MS).contains(&value) {
        Ok(())
    } else {
        Err(ModelError::new(path, Reason::OutOfRange))
    }
}

impl ReplayPositions {
    pub fn empty() -> Self {
        Self {
            entries: Vec::new(),
            schema_minor: 0,
            extra: Vec::new(),
        }
    }

    pub fn check(&self) -> Result<(), ModelError> {
        if self.entries.len() > MAX_REPLAY_POSITIONS as usize {
            return Err(ModelError::new(
                "entries",
                Reason::TooMany {
                    max: MAX_REPLAY_POSITIONS,
                },
            ));
        }
        for (position, entry) in self.entries.iter().enumerate() {
            let path = index("entries", position);
            if !is_key(&entry.key) {
                return Err(ModelError::new(field(&path, "key"), Reason::Pattern));
            }
            check_position(entry.position_ms, &field(&path, "positionMs"))?;
            if self.entries[..position]
                .iter()
                .any(|other| other.key == entry.key)
            {
                return Err(ModelError::new(field(&path, "key"), Reason::Duplicate));
            }
        }
        Ok(())
    }

    pub fn from_json(bytes: &[u8]) -> Result<Self, DocumentError> {
        let envelope = REPLAY_POSITIONS.read(bytes)?;
        let mut reader = envelope.reader;
        let items = reader.array("entries")?;
        if items.len() > MAX_REPLAY_POSITIONS as usize {
            return Err(ModelError::new(
                "entries",
                Reason::TooMany {
                    max: MAX_REPLAY_POSITIONS,
                },
            )
            .into());
        }
        let mut entries = Vec::with_capacity(items.len());
        for (position, item) in items.into_iter().enumerate() {
            let mut entry = ObjectReader::new(item, &index("entries", position))?;
            let key = entry.string("key")?;
            let position_ms = entry.int("positionMs", 0, MAX_REPLAY_POSITION_MS)?;
            let mut extra = Vec::new();
            entry.finish(&mut extra, "")?;
            entries.push(ReplayPositionEntry {
                key,
                position_ms,
                extra,
            });
        }
        let mut extra = Vec::new();
        reader.finish(&mut extra, "")?;
        let positions = Self {
            entries,
            schema_minor: envelope.stored_minor,
            extra,
        };
        positions.check()?;
        Ok(positions)
    }

    pub fn to_json(&self) -> Result<Vec<u8>, DocumentError> {
        self.check()?;
        let mut entries = Vec::with_capacity(self.entries.len());
        for (position, entry) in self.entries.iter().enumerate() {
            entries.push(
                ObjectWriter::new()
                    .string("key", &entry.key)
                    .int("positionMs", entry.position_ms)
                    .finish(&entry.extra, "", &index("entries", position))?,
            );
        }
        let writer = REPLAY_POSITIONS
            .writer(self.schema_minor)
            .field("entries", Json::Array(entries));
        REPLAY_POSITIONS.finish(writer, &self.extra)
    }

    /// The given positions become the most recent, in order; the least recent
    /// beyond 200 are dropped. Nothing changes for an empty update.
    pub fn record(&self, updates: &[ReplayPositionUpdate]) -> Result<Self, ModelError> {
        self.check()?;
        for (position, update) in updates.iter().enumerate() {
            let path = index("updates", position);
            if !is_key(&update.key) {
                return Err(ModelError::new(field(&path, "key"), Reason::Pattern));
            }
            check_position(update.position_ms, &field(&path, "positionMs"))?;
            if updates[..position]
                .iter()
                .any(|other| other.key == update.key)
            {
                return Err(ModelError::new(field(&path, "key"), Reason::Duplicate));
            }
        }
        if updates.is_empty() {
            return Ok(self.clone());
        }
        let mut entries: Vec<ReplayPositionEntry> = updates
            .iter()
            .take(MAX_REPLAY_POSITIONS as usize)
            .map(|update| ReplayPositionEntry {
                key: update.key.clone(),
                position_ms: update.position_ms,
                // An entry keeps its unknown fields when it moves to the front.
                extra: self
                    .entries
                    .iter()
                    .find(|entry| entry.key == update.key)
                    .map(|entry| entry.extra.clone())
                    .unwrap_or_default(),
            })
            .collect();
        for entry in &self.entries {
            if entries.len() >= MAX_REPLAY_POSITIONS as usize {
                break;
            }
            if !updates.iter().any(|update| update.key == entry.key) {
                entries.push(entry.clone());
            }
        }
        Ok(Self {
            entries,
            ..self.clone()
        })
    }

    pub fn forget(&self, keys: &[String]) -> Result<Self, ModelError> {
        for (position, key) in keys.iter().enumerate() {
            if !is_key(key) {
                return Err(ModelError::new(index("keys", position), Reason::Pattern));
            }
        }
        let mut next = self.clone();
        next.entries.retain(|entry| !keys.contains(&entry.key));
        Ok(next)
    }
}

/// The replay-position key of `provider`'s `resource`, after checking both:
/// the core's `replay_position_key` (SHA-256 over
/// `tachiai:replay-position:v1`, provider, kind, identity and the intent's
/// uppercase legacy name, each length-prefixed).
#[export]
pub fn replay_position_resource_key(
    provider: String,
    resource: Resource,
) -> Result<String, RecordError> {
    Ok(key_of(&provider, &resource)?)
}

/// Parses a stored `tachiai-replay-positions` document strictly.
#[export]
pub fn replay_positions_from_json(json: String) -> Result<ReplayPositions, DocumentError> {
    ReplayPositions::from_json(json.as_bytes())
}

/// The stored positions for use: an absent or unreadable document reads as
/// empty, and the next save replaces it.
#[export]
pub fn replay_positions_read(json: Option<String>) -> ReplayPositions {
    json.and_then(|json| ReplayPositions::from_json(json.as_bytes()).ok())
        .unwrap_or_else(ReplayPositions::empty)
}

/// The canonical document.
#[export]
pub fn replay_positions_to_json(positions: ReplayPositions) -> Result<String, DocumentError> {
    positions
        .to_json()
        .map(|bytes| String::from_utf8(bytes).expect("canonical JSON is UTF-8"))
}

/// Records positions: they become the most recent, in the given order.
#[export]
pub fn replay_positions_record(
    positions: ReplayPositions,
    updates: Vec<ReplayPositionUpdate>,
) -> Result<ReplayPositions, RecordError> {
    Ok(positions.record(&updates)?)
}

/// Removes the positions of `keys` (Start over, Play again).
#[export]
pub fn replay_positions_forget(
    positions: ReplayPositions,
    keys: Vec<String>,
) -> Result<ReplayPositions, RecordError> {
    Ok(positions.forget(&keys)?)
}

/// The checks of keys a host passes between processes: at most 200 stored
/// keys, each once unless `duplicates`.
fn check_keys<'a>(
    keys: impl ExactSizeIterator<Item = &'a String>,
    duplicates: bool,
    path: &str,
    key_path: impl Fn(usize) -> String,
) -> Result<(), ModelError> {
    if keys.len() > MAX_REPLAY_POSITIONS as usize {
        return Err(ModelError::new(
            path,
            Reason::TooMany {
                max: MAX_REPLAY_POSITIONS,
            },
        ));
    }
    let mut seen: Vec<&String> = Vec::new();
    for (position, key) in keys.enumerate() {
        if !is_key(key) {
            return Err(ModelError::new(key_path(position), Reason::Pattern));
        }
        if !duplicates && seen.contains(&key) {
            return Err(ModelError::new(key_path(position), Reason::Duplicate));
        }
        seen.push(key);
    }
    Ok(())
}

/// Why items to read or forget are invalid, or `None`: at most 200 stored
/// keys, each once. A read (`duplicates`) may name an item twice, for two
/// slots playing one replay.
#[export]
pub fn replay_position_keys_problem(keys: Vec<String>, duplicates: bool) -> Option<ModelError> {
    check_keys(keys.iter(), duplicates, "keys", |position| {
        index("keys", position)
    })
    .err()
}

/// Why positions to record are invalid, or `None`: at most 200, each a
/// stored key named once with a position of 0 to 7 days.
#[export]
pub fn replay_position_updates_problem(updates: Vec<ReplayPositionUpdate>) -> Option<ModelError> {
    check_keys(
        updates.iter().map(|update| &update.key),
        false,
        "updates",
        |position| field(&index("updates", position), "key"),
    )
    .and_then(|()| {
        updates
            .iter()
            .enumerate()
            .try_for_each(|(position, update)| {
                check_position(
                    update.position_ms,
                    &field(&index("updates", position), "positionMs"),
                )
            })
    })
    .err()
}

/// The saved position for a key, if any.
#[export]
pub fn replay_positions_lookup(positions: ReplayPositions, key: String) -> Option<i64> {
    positions
        .entries
        .iter()
        .find(|entry| entry.key == key)
        .map(|entry| entry.position_ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn document_limit_is_the_next_power_of_two_above_the_largest_document() {
        let largest = ReplayPositions {
            entries: (0..MAX_REPLAY_POSITIONS)
                .map(|position| ReplayPositionEntry {
                    key: format!("{position:064x}"),
                    position_ms: MAX_REPLAY_POSITION_MS,
                    extra: Vec::new(),
                })
                .collect(),
            schema_minor: u32::MAX,
            extra: Vec::new(),
        };
        let mut writer = REPLAY_POSITIONS.writer(largest.schema_minor);
        let entries = largest
            .entries
            .iter()
            .map(|entry| {
                ObjectWriter::new()
                    .string("key", &entry.key)
                    .int("positionMs", entry.position_ms)
                    .build()
            })
            .collect();
        writer = writer.field("entries", Json::Array(entries));
        let bytes = crate::json::to_bytes(&writer.build()).len();
        assert_eq!(
            MAX_REPLAY_POSITIONS_DOCUMENT_BYTES,
            bytes.next_power_of_two(),
            "{bytes}"
        );
        assert!(largest.to_json().is_ok());
    }
}
