//! The web's and desktop's remembered replay positions
//! (`W/replay-position-record.ts`): `{"schema":1,"records":[{"item",
//! "positionMs"}]}`, most recently saved first, the plaintext of IndexedDB
//! `tachiai-replay-positions` and desktop `replay-positions.bin`. Each `item`
//! is the core's replay-position key, so it becomes the entry's `key`
//! unchanged and the order is kept.

use crate::error::{MigrationError, ModelError, Reason, field, index};
use crate::export;
use crate::json::{self, Json, ObjectReader};
use crate::keys::is_key;
use crate::limits::{MAX_REPLAY_POSITION_MS, MAX_REPLAY_POSITIONS};
use crate::replay_position::{ReplayPositionEntry, ReplayPositions};

pub fn web_replay_positions(json_text: &str) -> Result<ReplayPositions, MigrationError> {
    let value = json::parse(json_text.as_bytes()).ok_or(MigrationError::Malformed)?;
    let mut reader = ObjectReader::new(value, "").map_err(|_| MigrationError::Malformed)?;
    match reader.take("schema") {
        Some(Json::Int(1)) => {}
        _ => return Err(MigrationError::Malformed),
    }
    let items = match reader.take("records") {
        Some(Json::Array(items)) => items,
        _ => return Err(MigrationError::Malformed),
    };
    reader
        .finish_closed()
        .map_err(|_| MigrationError::Malformed)?;
    if items.len() > MAX_REPLAY_POSITIONS as usize {
        return Err(ModelError::new(
            "records",
            Reason::TooMany {
                max: MAX_REPLAY_POSITIONS,
            },
        )
        .into());
    }
    let mut entries: Vec<ReplayPositionEntry> = Vec::with_capacity(items.len());
    for (position, item) in items.into_iter().enumerate() {
        let path = index("records", position);
        let mut record = ObjectReader::new(item, &path)?;
        let key = record.string("item")?;
        let position_ms = record.int("positionMs", 0, MAX_REPLAY_POSITION_MS)?;
        // The legacy shape admits no other fields.
        record.finish_closed()?;
        if !is_key(&key) {
            return Err(ModelError::new(field(&path, "item"), Reason::Pattern).into());
        }
        if entries.iter().any(|entry| entry.key == key) {
            return Err(ModelError::new(field(&path, "item"), Reason::Duplicate).into());
        }
        entries.push(ReplayPositionEntry {
            key,
            position_ms,
            extra: Vec::new(),
        });
    }
    let positions = ReplayPositions {
        entries,
        schema_minor: 0,
        extra: Vec::new(),
    };
    positions.check()?;
    Ok(positions)
}

/// Migrates the web's (and desktop's) schema-1 replay-position plaintext to
/// the canonical document, keeping its most-recent-first order. Keys are
/// unchanged. As for Android's record, the platform treats an error as no
/// positions.
#[export]
pub fn migrate_from_web_replay_positions(json: String) -> Result<ReplayPositions, MigrationError> {
    web_replay_positions(&json)
}
