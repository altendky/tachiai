//! Remembered pair offsets: keys, records and the `tachiai-pair-offsets`
//! document.
//!
//! Follows Android (`A/presentation/PairOffsetPreference.kt`,
//! `A/feature/connections/PairOffsetStore.kt`) and the web
//! (`W/pair-offset.ts`, `W/pair-offset-record.ts`), which agree on the record
//! shape. Keys are byte-exact with both, so existing records stay reachable;
//! the playback kind follows Android (a `broadcast` feed is `REPLAY`). The
//! web derived `LIVE` for broadcasts (drift 18): [`pair_offset_legacy_web_identity`]
//! gives that key and [`pair_offsets_adopt_legacy_key`] moves a record found
//! only under it.
//!
//! Records are stored in canonical orientation; [`PairOffsetIdentity`]
//! orients them for the A/B assignment on lookup and put.

use crate::document::DocumentType;
use crate::error::{DocumentError, ModelError, Reason, RecordError, field, index};
use crate::export;
use crate::id::is_uuid;
use crate::json::{ExtraField, Json, ObjectReader, ObjectWriter};
use crate::keys::{fields, is_key, sha256_hex};
use crate::limits::{MAX_MS, MAX_PAIR_OFFSET_MS, MAX_PAIR_OFFSET_RECORDS};
use crate::resource::{Intent, PlaybackKind, Resource, is_kind, playback_kind_of};

/// Timeline samples kept per HLS timeline.
pub const MAX_PAIR_OFFSET_TIMELINE_SAMPLES: usize = 8;

pub const PAIR_OFFSETS: DocumentType = DocumentType {
    format: "tachiai-pair-offsets",
    major: 1,
    minor: 0,
    max_bytes: MAX_PAIR_OFFSETS_DOCUMENT_BYTES,
};
/// The next power of two above the largest valid document (64 records, each
/// with two full HLS timelines at the largest values), unknown fields aside.
pub const MAX_PAIR_OFFSETS_DOCUMENT_BYTES: usize = 256 * 1024;

const KEY_DOMAIN: &[u8] = b"tachiai:pair-offset:v1";

/// One feed of a pair, as its key identifies it: the provider instance and
/// the played resource (never titles, stream IDs, routes or accounts).
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetFeed {
    /// The provider instance ID.
    pub instance: String,
    /// The provider ID (the service token, for example `abema`).
    pub provider: String,
    /// The played resource: an episode or broadcast, not its collection.
    pub resource: Resource,
}

/// A pair's record key and whether the A/B assignment is reversed relative
/// to the stored orientation.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetIdentity {
    pub key: String,
    pub reversed: bool,
}

/// One HLS media-segment sample.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetHlsSample {
    pub sequence: i64,
    pub start_time_ms: i64,
    pub duration_ms: i64,
    pub discontinuity: i64,
}

/// Bounded manifest evidence for a marked event's timeline.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PairOffsetTimeline {
    Dash {
        availability_start_time_ms: i64,
        period_start_ms: i64,
    },
    Hls {
        samples: Vec<PairOffsetHlsSample>,
    },
    Replay {
        duration_ms: i64,
    },
}

/// A marked event's own clocks in each feed.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetCorrespondence {
    pub a_ms: i64,
    pub b_ms: i64,
    pub a_live: bool,
    pub b_live: bool,
    pub a_timeline: Option<PairOffsetTimeline>,
    pub b_timeline: Option<PairOffsetTimeline>,
    pub residual_ms: i64,
}

/// A saved offset, in the orientation of the pair it was looked up for.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetPreference {
    /// A relative to B, within ±86 400 000.
    pub offset_ms: i64,
    pub enabled: bool,
    pub correspondence: Option<PairOffsetCorrespondence>,
}

/// One stored record, in canonical orientation.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetRecord {
    pub key: String,
    pub offset_ms: i64,
    pub enabled: bool,
    pub correspondence: Option<PairOffsetCorrespondence>,
    pub extra: Vec<ExtraField>,
}

/// The `tachiai-pair-offsets` document: at most 64 records, distinct keys,
/// written sorted by key.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsets {
    pub records: Vec<PairOffsetRecord>,
    /// The minor version read from storage (0 for a new document).
    pub schema_minor: u32,
    pub extra: Vec<ExtraField>,
}

/// Which playback kind a key derivation assigns a resource.
#[derive(Clone, Copy)]
enum KindRule {
    /// Android: channel live; broadcast and video replay.
    Android,
    /// The web before migration: video replay, everything else live.
    LegacyWeb,
}

fn feed_blob(feed: &PairOffsetFeed, rule: KindRule, path: &str) -> Result<Vec<u8>, ModelError> {
    if !is_uuid(&feed.instance) {
        return Err(ModelError::new(field(path, "instance"), Reason::Pattern));
    }
    if !is_kind(&feed.provider) {
        return Err(ModelError::new(field(path, "provider"), Reason::Pattern));
    }
    let resource_path = field(path, "resource");
    feed.resource.check(&resource_path)?;
    let unsupported = || ModelError::new(field(&resource_path, "intent"), Reason::Unsupported);
    let intent = feed.resource.intent.legacy_name().ok_or_else(unsupported)?;
    let kind = match rule {
        KindRule::Android => playback_kind_of(&feed.resource).ok_or_else(unsupported)?,
        KindRule::LegacyWeb if feed.resource.intent == Intent::Video => PlaybackKind::Replay,
        KindRule::LegacyWeb => PlaybackKind::Live,
    };
    Ok(fields(&[
        feed.instance.as_bytes(),
        feed.provider.as_bytes(),
        feed.resource.kind.as_bytes(),
        feed.resource.identity.as_bytes(),
        intent.as_bytes(),
        kind.legacy_name().as_bytes(),
    ]))
}

fn identity_for(
    a: &PairOffsetFeed,
    b: &PairOffsetFeed,
    rule: KindRule,
) -> Result<PairOffsetIdentity, ModelError> {
    let first = feed_blob(a, rule, "a")?;
    let second = feed_blob(b, rule, "b")?;
    // Unsigned byte order; identical feeds keep the A/B orientation.
    let reversed = first > second;
    let (low, high) = if reversed {
        (&second, &first)
    } else {
        (&first, &second)
    };
    let key = sha256_hex(&fields(&[KEY_DOMAIN, low, high]));
    Ok(PairOffsetIdentity { key, reversed })
}

/// The pair's key and orientation (Android's `PairOffsetIdentity`). Swapping
/// A and B gives the same key with `reversed` flipped.
#[export]
pub fn pair_offset_identity(
    a: PairOffsetFeed,
    b: PairOffsetFeed,
) -> Result<PairOffsetIdentity, RecordError> {
    Ok(identity_for(&a, &b, KindRule::Android)?)
}

/// The key the web derived before migration, which treated every feed but a
/// `video` as live. Used only to find records saved under it.
#[export]
pub fn pair_offset_legacy_web_identity(
    a: PairOffsetFeed,
    b: PairOffsetFeed,
) -> Result<PairOffsetIdentity, RecordError> {
    Ok(identity_for(&a, &b, KindRule::LegacyWeb)?)
}

fn check_offset(value: i64, path: &str) -> Result<(), ModelError> {
    if (-MAX_PAIR_OFFSET_MS..=MAX_PAIR_OFFSET_MS).contains(&value) {
        Ok(())
    } else {
        Err(ModelError::new(path, Reason::OutOfRange))
    }
}

fn check_range(value: i64, min: i64, path: &str) -> Result<(), ModelError> {
    if (min..=MAX_MS).contains(&value) {
        Ok(())
    } else {
        Err(ModelError::new(path, Reason::OutOfRange))
    }
}

fn check_timeline(timeline: &PairOffsetTimeline, path: &str) -> Result<(), ModelError> {
    match timeline {
        PairOffsetTimeline::Dash {
            availability_start_time_ms,
            period_start_ms,
        } => {
            check_range(
                *availability_start_time_ms,
                0,
                &field(path, "availabilityStartTimeMs"),
            )?;
            check_range(*period_start_ms, 0, &field(path, "periodStartMs"))?;
            if availability_start_time_ms + period_start_ms > MAX_MS {
                return Err(ModelError::new(
                    field(path, "periodStartMs"),
                    Reason::OutOfRange,
                ));
            }
        }
        PairOffsetTimeline::Hls { samples } => {
            let samples_path = field(path, "samples");
            if samples.is_empty() {
                return Err(ModelError::new(samples_path, Reason::Empty));
            }
            if samples.len() > MAX_PAIR_OFFSET_TIMELINE_SAMPLES {
                return Err(ModelError::new(
                    samples_path,
                    Reason::TooMany {
                        max: MAX_PAIR_OFFSET_TIMELINE_SAMPLES as u32,
                    },
                ));
            }
            for (position, sample) in samples.iter().enumerate() {
                let sample_path = index(&samples_path, position);
                check_range(sample.sequence, 0, &field(&sample_path, "sequence"))?;
                check_range(sample.start_time_ms, 0, &field(&sample_path, "startTimeMs"))?;
                check_range(sample.duration_ms, 1, &field(&sample_path, "durationMs"))?;
                check_range(
                    sample.discontinuity,
                    0,
                    &field(&sample_path, "discontinuity"),
                )?;
                if sample.start_time_ms + sample.duration_ms > MAX_MS {
                    return Err(ModelError::new(
                        field(&sample_path, "durationMs"),
                        Reason::OutOfRange,
                    ));
                }
                if position > 0 && samples[position - 1].sequence >= sample.sequence {
                    return Err(ModelError::new(
                        field(&sample_path, "sequence"),
                        Reason::Pattern,
                    ));
                }
            }
        }
        PairOffsetTimeline::Replay { duration_ms } => {
            check_range(*duration_ms, 1, &field(path, "durationMs"))?;
        }
    }
    Ok(())
}

fn check_correspondence(value: &PairOffsetCorrespondence, path: &str) -> Result<(), ModelError> {
    check_range(value.a_ms, 0, &field(path, "aMs"))?;
    check_range(value.b_ms, 0, &field(path, "bMs"))?;
    if let Some(timeline) = &value.a_timeline {
        check_timeline(timeline, &field(path, "aTimeline"))?;
    }
    if let Some(timeline) = &value.b_timeline {
        check_timeline(timeline, &field(path, "bTimeline"))?;
    }
    check_offset(value.residual_ms, &field(path, "residualMs"))
}

fn check_preference(value: &PairOffsetPreference, path: &str) -> Result<(), ModelError> {
    check_offset(value.offset_ms, &field(path, "offsetMs"))?;
    if let Some(correspondence) = &value.correspondence {
        check_correspondence(correspondence, &field(path, "correspondence"))?;
    }
    Ok(())
}

fn check_record(record: &PairOffsetRecord, path: &str) -> Result<(), ModelError> {
    if !is_key(&record.key) {
        return Err(ModelError::new(field(path, "key"), Reason::Pattern));
    }
    check_preference(&record.preference(), path)
}

impl PairOffsetRecord {
    fn preference(&self) -> PairOffsetPreference {
        PairOffsetPreference {
            offset_ms: self.offset_ms,
            enabled: self.enabled,
            correspondence: self.correspondence.clone(),
        }
    }
}

/// The preference in the other orientation: offsets and residuals negated,
/// A and B correspondence fields swapped. Bounded values cannot overflow.
fn orient(value: PairOffsetPreference, reversed: bool) -> PairOffsetPreference {
    if !reversed {
        return value;
    }
    PairOffsetPreference {
        offset_ms: -value.offset_ms,
        enabled: value.enabled,
        correspondence: value.correspondence.map(|saved| PairOffsetCorrespondence {
            a_ms: saved.b_ms,
            b_ms: saved.a_ms,
            a_live: saved.b_live,
            b_live: saved.a_live,
            a_timeline: saved.b_timeline,
            b_timeline: saved.a_timeline,
            residual_ms: -saved.residual_ms,
        }),
    }
}

impl PairOffsets {
    pub fn empty() -> Self {
        Self {
            records: Vec::new(),
            schema_minor: 0,
            extra: Vec::new(),
        }
    }

    /// Every rule of the document.
    pub fn check(&self) -> Result<(), ModelError> {
        if self.records.len() > MAX_PAIR_OFFSET_RECORDS as usize {
            return Err(ModelError::new(
                "records",
                Reason::TooMany {
                    max: MAX_PAIR_OFFSET_RECORDS,
                },
            ));
        }
        for (position, record) in self.records.iter().enumerate() {
            let path = index("records", position);
            check_record(record, &path)?;
            if self.records[..position]
                .iter()
                .any(|other| other.key == record.key)
            {
                return Err(ModelError::new(field(&path, "key"), Reason::Duplicate));
            }
        }
        Ok(())
    }

    fn sorted(mut self) -> Self {
        self.records.sort_by(|a, b| a.key.cmp(&b.key));
        self
    }

    pub fn from_json(bytes: &[u8]) -> Result<Self, DocumentError> {
        let envelope = PAIR_OFFSETS.read(bytes)?;
        let mut reader = envelope.reader;
        let items = reader.array("records")?;
        if items.len() > MAX_PAIR_OFFSET_RECORDS as usize {
            return Err(ModelError::new(
                "records",
                Reason::TooMany {
                    max: MAX_PAIR_OFFSET_RECORDS,
                },
            )
            .into());
        }
        let mut records = Vec::with_capacity(items.len());
        for (position, item) in items.into_iter().enumerate() {
            records.push(read_record(item, &index("records", position))?);
        }
        let mut extra = Vec::new();
        reader.finish(&mut extra, "")?;
        let offsets = Self {
            records,
            schema_minor: envelope.stored_minor,
            extra,
        };
        offsets.check()?;
        Ok(offsets.sorted())
    }

    pub fn to_json(&self) -> Result<Vec<u8>, DocumentError> {
        self.check()?;
        let sorted = self.clone().sorted();
        let mut records = Vec::with_capacity(sorted.records.len());
        for (position, record) in sorted.records.iter().enumerate() {
            records.push(write_record(record, &index("records", position))?);
        }
        let writer = PAIR_OFFSETS
            .writer(self.schema_minor)
            .field("records", Json::Array(records));
        PAIR_OFFSETS.finish(writer, &self.extra)
    }

    pub fn lookup(&self, identity: &PairOffsetIdentity) -> Option<PairOffsetPreference> {
        self.records
            .iter()
            .find(|record| record.key == identity.key)
            .map(|record| orient(record.preference(), identity.reversed))
    }

    /// Saves `preference` (in the identity's orientation) under its key,
    /// replacing an existing record and keeping its unknown top-level fields.
    pub fn put(
        &self,
        identity: &PairOffsetIdentity,
        preference: PairOffsetPreference,
    ) -> Result<Self, ModelError> {
        self.check()?;
        if !is_key(&identity.key) {
            return Err(ModelError::new("identity.key", Reason::Pattern));
        }
        check_preference(&preference, "preference")?;
        let canonical = orient(preference, identity.reversed);
        let mut next = self.clone();
        let count = next.records.len();
        match next
            .records
            .iter_mut()
            .find(|record| record.key == identity.key)
        {
            Some(record) => {
                record.offset_ms = canonical.offset_ms;
                record.enabled = canonical.enabled;
                record.correspondence = canonical.correspondence;
                record.extra.retain(|field| field.path.is_empty());
            }
            None if count >= MAX_PAIR_OFFSET_RECORDS as usize => {
                return Err(ModelError::new(
                    "records",
                    Reason::TooMany {
                        max: MAX_PAIR_OFFSET_RECORDS,
                    },
                ));
            }
            None => next.records.push(PairOffsetRecord {
                key: identity.key.clone(),
                offset_ms: canonical.offset_ms,
                enabled: canonical.enabled,
                correspondence: canonical.correspondence,
                extra: Vec::new(),
            }),
        }
        Ok(next.sorted())
    }

    pub fn forget(&self, identity: &PairOffsetIdentity) -> Self {
        let mut next = self.clone();
        next.records.retain(|record| record.key != identity.key);
        next
    }

    /// Moves a record found only under the legacy web key to the current key.
    pub fn adopt_legacy(
        &self,
        identity: &PairOffsetIdentity,
        legacy: &PairOffsetIdentity,
    ) -> Result<Self, ModelError> {
        self.check()?;
        if self.lookup(identity).is_some() || identity.key == legacy.key {
            return Ok(self.clone());
        }
        let Some(position) = self
            .records
            .iter()
            .position(|record| record.key == legacy.key)
        else {
            return Ok(self.clone());
        };
        let mut next = self.clone();
        let record = next.records.remove(position);
        let display = orient(record.preference(), legacy.reversed);
        let canonical = orient(display, identity.reversed);
        next.records.push(PairOffsetRecord {
            key: identity.key.clone(),
            offset_ms: canonical.offset_ms,
            enabled: canonical.enabled,
            correspondence: canonical.correspondence,
            extra: record
                .extra
                .into_iter()
                .filter(|field| field.path.is_empty())
                .collect(),
        });
        Ok(next.sorted())
    }
}

fn read_timeline(
    value: Json,
    path: &str,
    extra: &mut Vec<ExtraField>,
    relative: &str,
) -> Result<PairOffsetTimeline, ModelError> {
    let mut reader = ObjectReader::new(value, path)?;
    let kind = reader.string("kind")?;
    let timeline = match kind.as_str() {
        "dash" => PairOffsetTimeline::Dash {
            availability_start_time_ms: reader.ms("availabilityStartTimeMs")?,
            period_start_ms: reader.ms("periodStartMs")?,
        },
        "hls" => {
            let items = reader.array("samples")?;
            let samples_path = reader.at("samples");
            if items.len() > MAX_PAIR_OFFSET_TIMELINE_SAMPLES {
                return Err(ModelError::new(
                    samples_path,
                    Reason::TooMany {
                        max: MAX_PAIR_OFFSET_TIMELINE_SAMPLES as u32,
                    },
                ));
            }
            let mut samples = Vec::with_capacity(items.len());
            for (position, item) in items.into_iter().enumerate() {
                let sample_path = index(&samples_path, position);
                let mut sample = ObjectReader::new(item, &sample_path)?;
                samples.push(PairOffsetHlsSample {
                    sequence: sample.ms("sequence")?,
                    start_time_ms: sample.ms("startTimeMs")?,
                    duration_ms: sample.ms("durationMs")?,
                    discontinuity: sample.ms("discontinuity")?,
                });
                sample.finish(extra, &index(&field(relative, "samples"), position))?;
            }
            PairOffsetTimeline::Hls { samples }
        }
        "replay" => PairOffsetTimeline::Replay {
            duration_ms: reader.ms("durationMs")?,
        },
        _ => return Err(reader.error("kind", Reason::Pattern)),
    };
    reader.finish(extra, relative)?;
    Ok(timeline)
}

fn read_record(value: Json, path: &str) -> Result<PairOffsetRecord, ModelError> {
    let mut reader = ObjectReader::new(value, path)?;
    let key = reader.string("key")?;
    let offset_ms = reader.int("offsetMs", -MAX_PAIR_OFFSET_MS, MAX_PAIR_OFFSET_MS)?;
    let enabled = reader.bool("enabled")?;
    let mut extra = Vec::new();
    let correspondence = match reader.optional("correspondence") {
        None => None,
        Some(value) => {
            let corr_path = reader.at("correspondence");
            let mut corr = ObjectReader::new(value, &corr_path)?;
            let a_ms = corr.ms("aMs")?;
            let b_ms = corr.ms("bMs")?;
            let a_live = corr.bool("aLive")?;
            let b_live = corr.bool("bLive")?;
            let a_timeline = match corr.optional("aTimeline") {
                None => None,
                Some(value) => Some(read_timeline(
                    value,
                    &corr.at("aTimeline"),
                    &mut extra,
                    "correspondence.aTimeline",
                )?),
            };
            let b_timeline = match corr.optional("bTimeline") {
                None => None,
                Some(value) => Some(read_timeline(
                    value,
                    &corr.at("bTimeline"),
                    &mut extra,
                    "correspondence.bTimeline",
                )?),
            };
            let residual_ms = corr.int("residualMs", -MAX_PAIR_OFFSET_MS, MAX_PAIR_OFFSET_MS)?;
            corr.finish(&mut extra, "correspondence")?;
            Some(PairOffsetCorrespondence {
                a_ms,
                b_ms,
                a_live,
                b_live,
                a_timeline,
                b_timeline,
                residual_ms,
            })
        }
    };
    reader.finish(&mut extra, "")?;
    let record = PairOffsetRecord {
        key,
        offset_ms,
        enabled,
        correspondence,
        extra,
    };
    check_record(&record, path)?;
    Ok(record)
}

fn write_timeline(
    timeline: &PairOffsetTimeline,
    extra: &[ExtraField],
    relative: &str,
    path: &str,
) -> Result<Json, ModelError> {
    let writer = match timeline {
        PairOffsetTimeline::Dash {
            availability_start_time_ms,
            period_start_ms,
        } => ObjectWriter::new()
            .string("kind", "dash")
            .int("availabilityStartTimeMs", *availability_start_time_ms)
            .int("periodStartMs", *period_start_ms),
        PairOffsetTimeline::Hls { samples } => {
            let mut items = Vec::with_capacity(samples.len());
            for (position, sample) in samples.iter().enumerate() {
                items.push(
                    ObjectWriter::new()
                        .int("sequence", sample.sequence)
                        .int("startTimeMs", sample.start_time_ms)
                        .int("durationMs", sample.duration_ms)
                        .int("discontinuity", sample.discontinuity)
                        .finish(
                            extra,
                            &index(&field(relative, "samples"), position),
                            &index(&field(path, "samples"), position),
                        )?,
                );
            }
            ObjectWriter::new()
                .string("kind", "hls")
                .field("samples", Json::Array(items))
        }
        PairOffsetTimeline::Replay { duration_ms } => ObjectWriter::new()
            .string("kind", "replay")
            .int("durationMs", *duration_ms),
    };
    writer.finish(extra, relative, path)
}

fn write_record(record: &PairOffsetRecord, path: &str) -> Result<Json, ModelError> {
    let extra = &record.extra;
    let correspondence = match &record.correspondence {
        None => Json::Null,
        Some(value) => {
            let corr_path = field(path, "correspondence");
            let timeline =
                |timeline: &Option<PairOffsetTimeline>, name: &str| -> Result<Json, ModelError> {
                    match timeline {
                        None => Ok(Json::Null),
                        Some(timeline) => write_timeline(
                            timeline,
                            extra,
                            &field("correspondence", name),
                            &field(&corr_path, name),
                        ),
                    }
                };
            ObjectWriter::new()
                .int("aMs", value.a_ms)
                .int("bMs", value.b_ms)
                .bool("aLive", value.a_live)
                .bool("bLive", value.b_live)
                .field("aTimeline", timeline(&value.a_timeline, "aTimeline")?)
                .field("bTimeline", timeline(&value.b_timeline, "bTimeline")?)
                .int("residualMs", value.residual_ms)
                .finish(extra, "correspondence", &corr_path)?
        }
    };
    ObjectWriter::new()
        .string("key", &record.key)
        .int("offsetMs", record.offset_ms)
        .bool("enabled", record.enabled)
        .field("correspondence", correspondence)
        .finish(extra, "", path)
}

/// Parses a stored `tachiai-pair-offsets` document.
#[export]
pub fn pair_offsets_from_json(json: String) -> Result<PairOffsets, DocumentError> {
    PairOffsets::from_json(json.as_bytes())
}

/// The canonical document: records sorted by key, the larger minor.
#[export]
pub fn pair_offsets_to_json(offsets: PairOffsets) -> Result<String, DocumentError> {
    offsets
        .to_json()
        .map(|bytes| String::from_utf8(bytes).expect("canonical JSON is UTF-8"))
}

/// The saved preference for a pair, oriented for its A/B assignment.
#[export]
pub fn pair_offsets_lookup(
    offsets: PairOffsets,
    identity: PairOffsetIdentity,
) -> Option<PairOffsetPreference> {
    offsets.lookup(&identity)
}

/// Saves a preference given in the pair's A/B orientation. A new key beyond
/// 64 records is refused (`TooMany`).
#[export]
pub fn pair_offsets_put(
    offsets: PairOffsets,
    identity: PairOffsetIdentity,
    preference: PairOffsetPreference,
) -> Result<PairOffsets, RecordError> {
    Ok(offsets.put(&identity, preference)?)
}

/// Removes a pair's record, if any.
#[export]
pub fn pair_offsets_forget(offsets: PairOffsets, identity: PairOffsetIdentity) -> PairOffsets {
    offsets.forget(&identity)
}

/// When no record exists under `identity` but one exists under the web's
/// legacy key (`legacy`), moves it to `identity`, re-oriented. Otherwise the
/// records are unchanged. The platform writes the result.
#[export]
pub fn pair_offsets_adopt_legacy_key(
    offsets: PairOffsets,
    identity: PairOffsetIdentity,
    legacy: PairOffsetIdentity,
) -> Result<PairOffsets, RecordError> {
    Ok(offsets.adopt_legacy(&identity, &legacy)?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::json;

    fn largest() -> PairOffsets {
        let timeline = PairOffsetTimeline::Hls {
            samples: (0..8)
                .map(|position| PairOffsetHlsSample {
                    sequence: MAX_MS - 8 + position,
                    start_time_ms: MAX_MS / 2,
                    duration_ms: MAX_MS / 2,
                    discontinuity: MAX_MS,
                })
                .collect(),
        };
        let records = (0..MAX_PAIR_OFFSET_RECORDS)
            .map(|position| PairOffsetRecord {
                key: format!("{position:064x}"),
                offset_ms: -MAX_PAIR_OFFSET_MS,
                enabled: false,
                correspondence: Some(PairOffsetCorrespondence {
                    a_ms: MAX_MS,
                    b_ms: MAX_MS,
                    a_live: false,
                    b_live: false,
                    a_timeline: Some(timeline.clone()),
                    b_timeline: Some(timeline.clone()),
                    residual_ms: -MAX_PAIR_OFFSET_MS,
                }),
                extra: Vec::new(),
            })
            .collect();
        PairOffsets {
            records,
            schema_minor: u32::MAX,
            extra: Vec::new(),
        }
    }

    #[test]
    fn document_limit_is_the_next_power_of_two_above_the_largest_document() {
        let size = PairOffsets { ..largest() };
        let mut writer = PAIR_OFFSETS.writer(size.schema_minor);
        let records = size
            .records
            .iter()
            .enumerate()
            .map(|(position, record)| write_record(record, &index("records", position)).unwrap())
            .collect();
        writer = writer.field("records", Json::Array(records));
        let bytes = json::to_bytes(&writer.build()).len();
        assert_eq!(
            MAX_PAIR_OFFSETS_DOCUMENT_BYTES,
            bytes.next_power_of_two(),
            "{bytes}"
        );
        assert!(largest().to_json().is_ok());
    }
}
