//! The web's and desktop's pair-offset record (`W/pair-offset-record.ts`):
//! `{"schema":1,"records":[{"key", "offsetMs", "enabled", "correspondence"?}]}`,
//! the plaintext of IndexedDB `tachiai-pair-offsets` and desktop
//! `pair-offsets.bin`. The shape is canonical already; keys are unchanged
//! (records saved under the web's `LIVE` broadcast key are moved on lookup,
//! see `pair_offsets_adopt_legacy_key`).

use crate::error::{MigrationError, ModelError, Reason, index};
use crate::export;
use crate::json::{self, Json, ObjectReader};
use crate::limits::MAX_PAIR_OFFSET_RECORDS;
use crate::pair_offset::PairOffsets;

pub fn web_pair_offsets(json_text: &str) -> Result<PairOffsets, MigrationError> {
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
    if items.len() > MAX_PAIR_OFFSET_RECORDS as usize {
        return Err(ModelError::new(
            "records",
            Reason::TooMany {
                max: MAX_PAIR_OFFSET_RECORDS,
            },
        )
        .into());
    }
    // The canonical reader checks every field; the legacy shape admits no
    // other fields, so none may become unknown fields.
    let document = Json::Object(vec![
        (
            "format".to_owned(),
            Json::String("tachiai-pair-offsets".to_owned()),
        ),
        (
            "schema".to_owned(),
            Json::Object(vec![
                ("major".to_owned(), Json::Int(1)),
                ("minor".to_owned(), Json::Int(0)),
            ]),
        ),
        ("records".to_owned(), Json::Array(items)),
    ]);
    let offsets =
        PairOffsets::from_json(&json::to_bytes(&document)).map_err(|error| match error {
            crate::error::DocumentError::Invalid { error } => MigrationError::Invalid { error },
            _ => MigrationError::Malformed,
        })?;
    if let Some(position) = offsets
        .records
        .iter()
        .position(|record| !record.extra.is_empty())
    {
        return Err(ModelError::new(index("records", position), Reason::Pattern).into());
    }
    Ok(offsets)
}

/// Migrates the web's (and desktop's) schema-1 pair-offset plaintext to the
/// canonical document. Keys are unchanged.
#[export]
pub fn migrate_from_web_pair_offsets(json: String) -> Result<PairOffsets, MigrationError> {
    web_pair_offsets(&json)
}
