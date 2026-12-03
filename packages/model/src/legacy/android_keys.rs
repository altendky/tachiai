//! Android's `pair-offsets` (versions 1–2) and `replay-positions` (version 1)
//! records (`A/feature/connections/PairOffsetStore.kt`,
//! `A/feature/connections/ReplayPositionStore.kt`). Keys are kept unchanged.

use crate::encoding::hex;
use crate::error::{MigrationError, ModelError, Reason, field, index};
use crate::export;
use crate::keys::is_key;
use crate::legacy::java_data::JavaReader;
use crate::limits::{MAX_PAIR_OFFSET_RECORDS, MAX_REPLAY_POSITIONS};
use crate::pair_offset::{
    MAX_PAIR_OFFSET_TIMELINE_SAMPLES, PairOffsetCorrespondence, PairOffsetHlsSample,
    PairOffsetRecord, PairOffsetTimeline, PairOffsets,
};
use crate::replay_position::{ReplayPositionEntry, ReplayPositions};

fn flag(reader: &mut JavaReader<'_>) -> Result<bool, MigrationError> {
    reader.bool()
}

fn timeline(
    reader: &mut JavaReader<'_>,
    path: &str,
) -> Result<Option<PairOffsetTimeline>, MigrationError> {
    Ok(match reader.u8()? {
        0 => None,
        1 => Some(PairOffsetTimeline::Dash {
            availability_start_time_ms: reader.i64()?,
            period_start_ms: reader.i64()?,
        }),
        2 => {
            let count = usize::from(reader.u8()?);
            if !(1..=MAX_PAIR_OFFSET_TIMELINE_SAMPLES).contains(&count) {
                return Err(ModelError::new(field(path, "samples"), Reason::OutOfRange).into());
            }
            let mut samples = Vec::with_capacity(count);
            for _ in 0..count {
                samples.push(PairOffsetHlsSample {
                    sequence: reader.i64()?,
                    start_time_ms: reader.i64()?,
                    duration_ms: reader.i64()?,
                    discontinuity: reader.i64()?,
                });
            }
            Some(PairOffsetTimeline::Hls { samples })
        }
        3 => Some(PairOffsetTimeline::Replay {
            duration_ms: reader.i64()?,
        }),
        _ => return Err(MigrationError::Encoding),
    })
}

/// Decodes Android's `pair-offsets` plaintext into the canonical document.
/// Values outside the shared bounds (for example clocks beyond 2^53-1) fail.
pub fn android_pair_offsets(plain: &[u8]) -> Result<PairOffsets, MigrationError> {
    if plain.len() < 8 {
        return Err(MigrationError::Truncated);
    }
    let mut reader = JavaReader::new(plain);
    let version = reader.i32()?;
    if !(1..=2).contains(&version) {
        return Err(MigrationError::UnknownVersion { version });
    }
    let count = reader.i32()?;
    if !(0..=MAX_PAIR_OFFSET_RECORDS as i32).contains(&count) {
        return Err(ModelError::new(
            "records",
            Reason::TooMany {
                max: MAX_PAIR_OFFSET_RECORDS,
            },
        )
        .into());
    }
    let mut records = Vec::with_capacity(count as usize);
    for position in 0..count as usize {
        let path = index("records", position);
        let key = reader.utf()?;
        if !is_key(&key) {
            return Err(ModelError::new(field(&path, "key"), Reason::Pattern).into());
        }
        let offset_ms = reader.i64()?;
        let enabled = flag(&mut reader)?;
        let correspondence = if version == 1 {
            None
        } else {
            match reader.u8()? {
                0 => None,
                1 => {
                    let corr_path = field(&path, "correspondence");
                    let a_ms = reader.i64()?;
                    let b_ms = reader.i64()?;
                    let a_live = flag(&mut reader)?;
                    let b_live = flag(&mut reader)?;
                    let a_timeline = timeline(&mut reader, &field(&corr_path, "aTimeline"))?;
                    let b_timeline = timeline(&mut reader, &field(&corr_path, "bTimeline"))?;
                    Some(PairOffsetCorrespondence {
                        a_ms,
                        b_ms,
                        a_live,
                        b_live,
                        a_timeline,
                        b_timeline,
                        residual_ms: reader.i64()?,
                    })
                }
                _ => return Err(MigrationError::Encoding),
            }
        };
        records.push(PairOffsetRecord {
            key,
            offset_ms,
            enabled,
            correspondence,
            extra: Vec::new(),
        });
    }
    reader.finish()?;
    let offsets = PairOffsets {
        records,
        schema_minor: 0,
        extra: Vec::new(),
    };
    offsets.check()?;
    let mut offsets = offsets;
    offsets.records.sort_by(|a, b| a.key.cmp(&b.key));
    Ok(offsets)
}

/// Decodes Android's `replay-positions` plaintext; raw 32-byte keys become hex.
pub fn android_replay_positions(plain: &[u8]) -> Result<ReplayPositions, MigrationError> {
    if plain.len() < 8 {
        return Err(MigrationError::Truncated);
    }
    let mut reader = JavaReader::new(plain);
    let version = reader.i32()?;
    if version != 1 {
        return Err(MigrationError::UnknownVersion { version });
    }
    let count = reader.i32()?;
    if !(0..=MAX_REPLAY_POSITIONS as i32).contains(&count) {
        return Err(ModelError::new(
            "entries",
            Reason::TooMany {
                max: MAX_REPLAY_POSITIONS,
            },
        )
        .into());
    }
    let mut entries = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let key = hex(reader.take(32)?);
        let position_ms = reader.i64()?;
        entries.push(ReplayPositionEntry {
            key,
            position_ms,
            extra: Vec::new(),
        });
    }
    reader.finish()?;
    let positions = ReplayPositions {
        entries,
        schema_minor: 0,
        extra: Vec::new(),
    };
    positions.check()?;
    Ok(positions)
}

/// Migrates Android's `pair-offsets` record (versions 1–2) to the canonical
/// document. Keys are unchanged; records are sorted by key.
#[export]
pub fn migrate_from_android_pair_offsets(plain: Vec<u8>) -> Result<PairOffsets, MigrationError> {
    android_pair_offsets(&plain)
}

/// Migrates Android's `replay-positions` record (version 1), keeping its
/// most-recent-first order. Android reads an undecodable record as empty;
/// the platform keeps that rule by treating an error as no positions.
#[export]
pub fn migrate_from_android_replay_positions(
    plain: Vec<u8>,
) -> Result<ReplayPositions, MigrationError> {
    android_replay_positions(&plain)
}
