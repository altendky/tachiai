//! The schema-independent merge engine.
//!
//! Records merge field by field using version vectors. Values one side has
//! already seen apply automatically. Concurrent, different values are
//! conflicts for the user. A resolution is a new change carrying the deciding
//! device's clock tick, so every device applying the same decisions gets the
//! same result.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use crate::clock::{Causality, DeviceClock, VersionVector};
use crate::document::{Entry, Liveness, Record, RecordKey, State};

/// One choice the user has to make.
#[derive(Clone, Debug, PartialEq)]
pub enum ReviewItem {
    /// Both devices changed this field to different values.
    Field {
        record: RecordKey,
        field: String,
        local: Value,
        remote: Value,
    },
    /// The record was deleted on some devices and changed (or restored) on
    /// others. Described the same way on every device, so each screen can
    /// name the devices involved.
    Deletion {
        record: RecordKey,
        /// Devices whose deletion is part of the conflict.
        deleted_by: BTreeSet<String>,
        /// Devices whose changes the deletion hasn't seen.
        changed_by: BTreeSet<String>,
        /// Fields with changes the deletion hasn't seen.
        changed_fields: Vec<String>,
    },
}

impl ReviewItem {
    pub fn item(&self) -> Item {
        match self {
            Self::Field { record, field, .. } => Item::Field {
                record: record.clone(),
                field: field.clone(),
            },
            Self::Deletion { record, .. } => Item::Deletion {
                record: record.clone(),
            },
        }
    }
}

/// What a decision answers.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Item {
    Field { record: RecordKey, field: String },
    Deletion { record: RecordKey },
}

/// The user's answer to one review item.
#[derive(Clone, Debug, PartialEq)]
pub enum Resolution {
    /// Use the named device's value: "this" or "that". Fields only.
    Device(String),
    /// Use a value the user built from both: "merge". Fields only.
    Value(Value),
    /// Keep the record, with its changes. Deletions only.
    Keep,
    /// Delete the record. Deletions only.
    Delete,
}

/// A resolution, the device where the user made it, and a counter from that
/// device's clock. Both devices apply exactly the same change.
#[derive(Clone, Debug, PartialEq)]
pub struct Decision {
    pub item: Item,
    pub resolution: Resolution,
    pub by: String,
    pub counter: u64,
}

impl Decision {
    /// A decision made on this device, taking a fresh counter from its clock.
    pub fn new(item: Item, resolution: Resolution, clock: &mut DeviceClock) -> Self {
        let counter = clock.tick();
        Self {
            item,
            resolution,
            by: clock.device().to_owned(),
            counter,
        }
    }
}

/// Both sides of a merge and the decisions made so far.
#[derive(Clone, Copy, Debug)]
pub struct MergeInput<'a> {
    pub local: &'a State,
    pub remote: &'a State,
    pub local_device: &'a str,
    pub remote_device: &'a str,
    pub decisions: &'a [Decision],
}

/// The merged state and what still needs the user.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct MergeOutcome {
    /// What this device should apply. Undecided conflicts keep this device's
    /// version, so they come back on the next sync.
    pub merged: State,
    pub review: Vec<ReviewItem>,
}

/// Merges two states. Without decisions, results differ only where conflicts
/// are still open; every decided or conflict-free value is identical whichever
/// device runs the merge.
pub fn merge(input: MergeInput<'_>) -> MergeOutcome {
    let decisions: BTreeMap<&Item, &Decision> = input
        .decisions
        .iter()
        .map(|decision| (&decision.item, decision))
        .collect();
    let keys: BTreeSet<&RecordKey> = input.local.keys().chain(input.remote.keys()).collect();
    let mut outcome = MergeOutcome::default();
    for key in keys {
        let record = match (input.local.get(key), input.remote.get(key)) {
            (Some(local), None) => local.clone(),
            (None, Some(remote)) => remote.clone(),
            (Some(local), Some(remote)) => {
                merge_record(&input, &decisions, local, remote, &mut outcome.review)
            }
            (None, None) => unreachable!("keys come from one of the states"),
        };
        outcome.merged.insert(record);
    }
    outcome
}

enum FieldMerge {
    Settled(Entry),
    Conflict,
}

fn merge_entry(local: &Entry, remote: &Entry) -> FieldMerge {
    match local.vv.compare(&remote.vv) {
        Causality::After => FieldMerge::Settled(local.clone()),
        Causality::Before => FieldMerge::Settled(remote.clone()),
        Causality::Equal | Causality::Concurrent if local.value == remote.value => {
            FieldMerge::Settled(Entry::new(local.value.clone(), local.vv.merged(&remote.vv)))
        }
        Causality::Equal | Causality::Concurrent => FieldMerge::Conflict,
    }
}

/// Everything either side of a record has seen.
fn everything_seen(records: &[&Record]) -> VersionVector {
    records
        .iter()
        .flat_map(|record| record.fields.values().chain(&record.deleted))
        .fold(VersionVector::new(), |vv, entry| vv.merged(&entry.vv))
}

fn merge_record(
    input: &MergeInput<'_>,
    decisions: &BTreeMap<&Item, &Decision>,
    local: &Record,
    remote: &Record,
    review: &mut Vec<ReviewItem>,
) -> Record {
    let key = local.key();
    let mut merged = Record::new(&key.kind, &key.id);
    let names: BTreeSet<&String> = local.fields.keys().chain(remote.fields.keys()).collect();
    for name in names {
        let entry = match (local.fields.get(name), remote.fields.get(name)) {
            (Some(entry), None) | (None, Some(entry)) => entry.clone(),
            (Some(l), Some(r)) => match merge_entry(l, r) {
                FieldMerge::Settled(entry) => entry,
                FieldMerge::Conflict => {
                    let item = Item::Field {
                        record: key.clone(),
                        field: name.clone(),
                    };
                    match decisions
                        .get(&item)
                        .and_then(|decision| resolve_field(input, decision, l, r))
                    {
                        Some(entry) => entry,
                        None => {
                            review.push(ReviewItem::Field {
                                record: key.clone(),
                                field: name.clone(),
                                local: l.value.clone(),
                                remote: r.value.clone(),
                            });
                            l.clone()
                        }
                    }
                }
            },
            (None, None) => unreachable!("names come from one of the records"),
        };
        merged.fields.insert(name.clone(), entry);
    }

    // Deletion is a field too. Concurrent delete and restore is one kind of
    // delete-versus-edit conflict.
    let (register, contested) = match (&local.deleted, &remote.deleted) {
        (None, None) => (None, None),
        (Some(entry), None) | (None, Some(entry)) => (Some(entry.clone()), None),
        (Some(l), Some(r)) => match merge_entry(l, r) {
            FieldMerge::Settled(entry) => (Some(entry), None),
            // Keep this device's register until decided; describe the conflict
            // from the deleting register, which is the same on both devices.
            FieldMerge::Conflict => {
                let deleting = if l.value == Value::Bool(true) { l } else { r };
                (Some(l.clone()), Some(deleting.clone()))
            }
        },
    };
    merged.deleted = register;
    let deleting = contested.or_else(|| {
        (merged.liveness() == Liveness::PendingDeletion)
            .then(|| merged.deleted.clone().expect("pending has a register"))
    });
    if let Some(deleting) = deleting {
        let item = Item::Deletion {
            record: key.clone(),
        };
        match decisions
            .get(&item)
            .and_then(|decision| resolve_deletion(decision).map(|delete| (decision, delete)))
        {
            Some((decision, delete)) => {
                let seen = everything_seen(&[local, remote]);
                merged.deleted = Some(Entry::new(
                    Value::Bool(delete),
                    seen.stamped(&decision.by, decision.counter),
                ));
            }
            None => review.push(deletion_item(&key, &deleting, &merged)),
        }
    }
    if merged.liveness() == Liveness::Deleted {
        // A settled deletion has seen every field; their values are no longer needed.
        merged.fields.clear();
    }
    merged
}

/// Describes a delete-versus-edit conflict symmetrically: from the deleting
/// register and the fields it hasn't seen, never from which side is local.
fn deletion_item(key: &RecordKey, deleting: &Entry, merged: &Record) -> ReviewItem {
    let unseen: Vec<(&String, &Entry)> = merged
        .fields
        .iter()
        .filter(|(_, entry)| !deleting.vv.covers(&entry.vv))
        .collect();
    let field_max = |device: &str| {
        merged
            .fields
            .values()
            .map(|entry| entry.vv.get(device))
            .max()
            .unwrap_or(0)
    };
    // The deleting device stamped the register past everything it had seen of
    // the fields; a changing device stamped a field past the register.
    let deleted_by = deleting
        .vv
        .devices()
        .filter(|device| deleting.vv.get(device) > field_max(device))
        .map(String::from)
        .collect();
    let changed_by = unseen
        .iter()
        .flat_map(|(_, entry)| {
            entry
                .vv
                .devices()
                .filter(|device| entry.vv.get(device) > deleting.vv.get(device))
        })
        .map(String::from)
        .collect();
    ReviewItem::Deletion {
        record: key.clone(),
        deleted_by,
        changed_by,
        changed_fields: unseen.into_iter().map(|(name, _)| name.clone()).collect(),
    }
}

fn resolve_field(
    input: &MergeInput<'_>,
    decision: &Decision,
    local: &Entry,
    remote: &Entry,
) -> Option<Entry> {
    let value = match &decision.resolution {
        Resolution::Device(device) if device == input.local_device => local.value.clone(),
        Resolution::Device(device) if device == input.remote_device => remote.value.clone(),
        Resolution::Value(value) => value.clone(),
        _ => return None,
    };
    Some(Entry::new(
        value,
        local
            .vv
            .merged(&remote.vv)
            .stamped(&decision.by, decision.counter),
    ))
}

/// `Some(true)` deletes, `Some(false)` keeps, `None` leaves it open. "This" and
/// "that" for a deletion are shown on screen but sent as Keep or Delete, which
/// mean the same thing on every device.
fn resolve_deletion(decision: &Decision) -> Option<bool> {
    match &decision.resolution {
        Resolution::Delete => Some(true),
        Resolution::Keep => Some(false),
        _ => None,
    }
}

/// This device's current setup, exported by its platform adapter.
///
/// For each present record of a covered type, export every covered field,
/// using `null` for an empty value. A covered field left out of a record is
/// treated as unchanged, not cleared.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Export {
    /// Present records and the values of the fields this app stores locally.
    pub records: BTreeMap<RecordKey, BTreeMap<String, Value>>,
    /// For each record type the adapter handles, the fields it stores. Other
    /// types and fields are left exactly as last synced.
    pub covered: BTreeMap<String, BTreeSet<String>>,
}

/// Turns local edits since the last sync into changes, by comparing the
/// export with the state as last synced. Every change takes a fresh tick from
/// this device's clock. Records this version can't store locally (see
/// [`crate::schema::carried_only`]) are left as last synced even though the
/// export lacks them.
pub fn detect_local_changes(previous: &State, export: &Export, clock: &mut DeviceClock) -> State {
    clock.observe(previous);
    let device = clock.device().to_owned();
    let carried = crate::schema::carried_only(previous);
    let mut state = previous.clone();
    for (kind, fields) in &export.covered {
        let existing: Vec<RecordKey> = previous
            .keys()
            .filter(|key| &key.kind == kind)
            .cloned()
            .collect();
        for key in existing {
            let record = previous.get(&key).expect("key comes from this state");
            if record.is_present() && !export.records.contains_key(&key) && !carried.contains(&key)
            {
                let mut updated = record.clone();
                let seen = everything_seen(&[record]);
                updated.deleted = Some(Entry::new(
                    Value::Bool(true),
                    seen.stamped(&device, clock.tick()),
                ));
                updated.fields.clear();
                state.insert(updated);
            }
        }
        for (key, values) in export.records.iter().filter(|(key, _)| &key.kind == kind) {
            let mut record = previous
                .get(key)
                .cloned()
                .unwrap_or_else(|| Record::new(&key.kind, &key.id));
            // A settled deletion that is present locally again was restored,
            // which is a change too. Restored fields start from the deletion's
            // history, which covers the values it replaced. A pending deletion
            // is kept locally on purpose while the user decides, so its
            // presence is not a restore.
            let mut base = VersionVector::new();
            if record.liveness() == Liveness::Deleted {
                base = record
                    .deleted
                    .as_ref()
                    .map(|entry| entry.vv.clone())
                    .unwrap_or_default();
                record.deleted = Some(Entry::new(
                    Value::Bool(false),
                    base.stamped(&device, clock.tick()),
                ));
            }
            for field in fields {
                let Some(value) = values.get(field) else {
                    continue;
                };
                let changed = record
                    .fields
                    .get(field)
                    .is_none_or(|entry| &entry.value != value);
                if changed {
                    let vv = record
                        .fields
                        .get(field)
                        .map_or_else(|| base.clone(), |entry| entry.vv.clone());
                    record.fields.insert(
                        field.clone(),
                        Entry::new(value.clone(), vv.stamped(&device, clock.tick())),
                    );
                }
            }
            state.insert(record);
        }
    }
    state
}

/// One record's change, for the summary shown before applying.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Change {
    Added,
    Changed(Vec<String>),
    Removed,
}

/// What applying `after` would change compared with `before`, for present records.
pub fn changes(before: &State, after: &State) -> Vec<(RecordKey, Change)> {
    let keys: BTreeSet<&RecordKey> = before.keys().chain(after.keys()).collect();
    keys.into_iter()
        .filter_map(|key| {
            let old = before.get(key).filter(|record| record.is_present());
            let new = after.get(key).filter(|record| record.is_present());
            let change = match (old, new) {
                (None, Some(_)) => Change::Added,
                (Some(_), None) => Change::Removed,
                (Some(old), Some(new)) => {
                    let names: BTreeSet<&String> =
                        old.fields.keys().chain(new.fields.keys()).collect();
                    let fields: Vec<String> = names
                        .into_iter()
                        .filter(|name| old.value(name) != new.value(name))
                        .cloned()
                        .collect();
                    if fields.is_empty() {
                        return None;
                    }
                    Change::Changed(fields)
                }
                (None, None) => return None,
            };
            Some((key.clone(), change))
        })
        .collect()
}

/// Drops settled deletions that every paired device has already seen.
/// `peers` holds each paired device's state as last synced with it. Returns
/// how many records were dropped.
pub fn prune_tombstones(state: &mut State, peers: &[&State]) -> usize {
    let prunable: Vec<RecordKey> = state
        .records()
        .filter(|record| record.liveness() == Liveness::Deleted)
        .filter(|record| {
            let register = record
                .deleted
                .as_ref()
                .expect("deleted records have a register");
            peers.iter().all(|peer| {
                peer.get(&record.key()).is_some_and(|theirs| {
                    theirs.liveness() == Liveness::Deleted
                        && theirs
                            .deleted
                            .as_ref()
                            .is_some_and(|entry| entry.vv.covers(&register.vv))
                })
            })
        })
        .map(Record::key)
        .collect();
    for key in &prunable {
        state.remove(key);
    }
    prunable.len()
}
