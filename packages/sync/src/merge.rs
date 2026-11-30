//! The schema-independent merge engine.
//!
//! Records merge field by field using version vectors. Values one side has
//! already seen apply automatically. Concurrent, different values are
//! conflicts for the user. A resolution is a new change by the device that
//! made it, so every device applying the same decisions gets the same result.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use crate::clock::{Causality, VersionVector};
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
    /// One device deleted the record while the other changed it.
    Deletion { record: RecordKey, deleted_on: Side },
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

/// Which side of a merge.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Side {
    Local,
    Remote,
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
    /// Use the named device's version: "this" or "that".
    Device(String),
    /// Use a value the user built from both: "merge". Fields only.
    Value(Value),
    /// Keep the record, with its edits. Deletions only.
    Keep,
    /// Delete the record. Deletions only.
    Delete,
}

/// A resolution and the device where the user made it.
#[derive(Clone, Debug, PartialEq)]
pub struct Decision {
    pub item: Item,
    pub resolution: Resolution,
    pub by: String,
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
    let (register, register_conflict) = match (&local.deleted, &remote.deleted) {
        (None, None) => (None, false),
        (Some(entry), None) | (None, Some(entry)) => (Some(entry.clone()), false),
        (Some(l), Some(r)) => match merge_entry(l, r) {
            FieldMerge::Settled(entry) => (Some(entry), false),
            FieldMerge::Conflict => (Some(l.clone()), true),
        },
    };
    merged.deleted = register;
    let pending = register_conflict || merged.liveness() == Liveness::PendingDeletion;
    if pending {
        let item = Item::Deletion {
            record: key.clone(),
        };
        let deleted_on = if local.liveness() != Liveness::Live {
            Side::Local
        } else {
            Side::Remote
        };
        match decisions
            .get(&item)
            .and_then(|decision| resolve_deletion(input, decision, deleted_on))
        {
            Some(delete) => {
                let mut seen = local
                    .deleted
                    .iter()
                    .chain(&remote.deleted)
                    .fold(VersionVector::new(), |vv, e| vv.merged(&e.vv));
                for entry in merged.fields.values() {
                    seen = seen.merged(&entry.vv);
                }
                merged.deleted = Some(Entry::new(
                    Value::Bool(delete),
                    seen.bumped(&decisions[&item].by),
                ));
            }
            None => review.push(ReviewItem::Deletion {
                record: key.clone(),
                deleted_on,
            }),
        }
    }
    if merged.liveness() == Liveness::Deleted {
        // A settled deletion has seen every field; their values are no longer needed.
        merged.fields.clear();
    }
    merged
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
        local.vv.merged(&remote.vv).bumped(&decision.by),
    ))
}

/// `Some(true)` deletes, `Some(false)` keeps, `None` leaves it open.
fn resolve_deletion(input: &MergeInput<'_>, decision: &Decision, deleted_on: Side) -> Option<bool> {
    match &decision.resolution {
        Resolution::Delete => Some(true),
        Resolution::Keep => Some(false),
        Resolution::Device(device) if device == input.local_device => {
            Some(deleted_on == Side::Local)
        }
        Resolution::Device(device) if device == input.remote_device => {
            Some(deleted_on == Side::Remote)
        }
        _ => None,
    }
}

/// This device's current setup, exported by its platform adapter.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Export {
    /// Present records and the values of the fields this app stores locally.
    pub records: BTreeMap<RecordKey, BTreeMap<String, Value>>,
    /// For each record type the adapter handles, the fields it stores. Other
    /// types and fields are left exactly as last synced.
    pub covered: BTreeMap<String, BTreeSet<String>>,
}

/// Turns local edits since the last sync into changes by `device`, by
/// comparing the export with the state as last synced.
pub fn detect_local_changes(previous: &State, export: &Export, device: &str) -> State {
    let mut state = previous.clone();
    for (kind, fields) in &export.covered {
        let existing: Vec<RecordKey> = previous
            .keys()
            .filter(|key| &key.kind == kind)
            .cloned()
            .collect();
        for key in existing {
            let record = previous.get(&key).expect("key comes from this state");
            if record.is_present() && !export.records.contains_key(&key) {
                let mut updated = record.clone();
                let seen = record
                    .fields
                    .values()
                    .chain(&record.deleted)
                    .fold(VersionVector::new(), |vv, entry| vv.merged(&entry.vv));
                updated.deleted = Some(Entry::new(Value::Bool(true), seen.bumped(device)));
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
            // which is a change too. A pending deletion is kept locally on
            // purpose while the user decides, so its presence is not a restore.
            if record.liveness() == Liveness::Deleted {
                let vv = record
                    .deleted
                    .as_ref()
                    .map(|entry| entry.vv.clone())
                    .unwrap_or_default();
                record.deleted = Some(Entry::new(Value::Bool(false), vv.bumped(device)));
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
                        .map(|entry| entry.vv.clone())
                        .unwrap_or_default();
                    record
                        .fields
                        .insert(field.clone(), Entry::new(value.clone(), vv.bumped(device)));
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
