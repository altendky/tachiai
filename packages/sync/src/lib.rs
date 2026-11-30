//! Canonical setup sync schema and merge engine for Tachiai applications.
//!
//! Platform adapters export local setup as canonical records, the engine
//! merges them with another device's records, and the adapter applies the
//! merged result through its own storage. See
//! `docs/src/project/setup-sync.md` for the design.
//!
//! - [`document`]: the envelope, records and structural validation.
//! - [`schema`]: known record types and fields, version compatibility and
//!   uniqueness rules.
//! - [`merge`]: field-level merging, conflicts, decisions, local edit
//!   detection, change summaries and tombstone pruning.

pub mod clock;
pub mod document;
pub mod merge;
pub mod schema;

pub use clock::{Causality, DeviceClock, MAX_COUNTER, VersionVector};
pub use document::{
    Document, DocumentError, Entry, Liveness, Record, RecordKey, SchemaVersion, State,
};
pub use merge::{
    Change, Decision, Export, Item, MergeInput, MergeOutcome, Resolution, ReviewItem, changes,
    detect_local_changes, merge, prune_tombstones,
};
pub use schema::{Compatibility, SchemaError, Support, Violation};
