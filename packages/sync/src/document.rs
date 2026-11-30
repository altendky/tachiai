//! The sync envelope and its records, with structural validation.
//!
//! Structural rules apply to every record, known or not, so an older app can
//! safely carry data written by a newer one. Field meanings are checked
//! separately in [`crate::schema`].

use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::clock::VersionVector;

/// The `format` value every document carries.
pub const FORMAT: &str = "tachiai-setup-sync";
/// Largest accepted encoded document.
pub const MAX_DOCUMENT_BYTES: usize = 512 * 1024;
/// Most records in one document.
pub const MAX_RECORDS: usize = 4096;
/// Most fields in one record.
pub const MAX_FIELDS: usize = 64;
/// Most devices in one version vector.
pub const MAX_DEVICES: usize = 64;
/// Largest encoded field value.
pub const MAX_VALUE_BYTES: usize = 16 * 1024;

/// A schema version. `minor` changes are additive; `major` changes break.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SchemaVersion {
    pub major: u32,
    pub minor: u32,
}

/// A field value with the changes that produced it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Entry {
    pub value: Value,
    pub vv: VersionVector,
}

impl Entry {
    pub fn new(value: Value, vv: VersionVector) -> Self {
        Self { value, vv }
    }
}

/// Identifies one record: its type and ID.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct RecordKey {
    pub kind: String,
    pub id: String,
}

impl RecordKey {
    pub fn new(kind: &str, id: &str) -> Self {
        Self {
            kind: kind.to_owned(),
            id: id.to_owned(),
        }
    }
}

impl fmt::Display for RecordKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}/{}", self.kind, self.id)
    }
}

/// One synced record. Deletion is a change-tracked boolean, so deleting and
/// restoring merge with the same rules as any other field.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Record {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub fields: BTreeMap<String, Entry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted: Option<Entry>,
}

/// Whether a record is present for the user.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Liveness {
    Live,
    /// Deleted, and the deletion has seen every edit.
    Deleted,
    /// Deleted on one side while edited on another; kept until the user chooses.
    PendingDeletion,
}

impl Record {
    pub fn new(kind: &str, id: &str) -> Self {
        Self {
            kind: kind.to_owned(),
            id: id.to_owned(),
            fields: BTreeMap::new(),
            deleted: None,
        }
    }

    pub fn key(&self) -> RecordKey {
        RecordKey::new(&self.kind, &self.id)
    }

    pub fn value(&self, field: &str) -> Option<&Value> {
        self.fields.get(field).map(|entry| &entry.value)
    }

    pub fn liveness(&self) -> Liveness {
        match &self.deleted {
            Some(entry) if entry.value == Value::Bool(true) => {
                if self.fields.values().all(|field| entry.vv.covers(&field.vv)) {
                    Liveness::Deleted
                } else {
                    Liveness::PendingDeletion
                }
            }
            _ => Liveness::Live,
        }
    }

    /// Live records, including ones waiting on a delete-versus-edit choice.
    pub fn is_present(&self) -> bool {
        self.liveness() != Liveness::Deleted
    }
}

/// A set of records, keyed and ordered for deterministic results.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct State {
    records: BTreeMap<RecordKey, Record>,
}

impl State {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self, key: &RecordKey) -> Option<&Record> {
        self.records.get(key)
    }

    pub fn insert(&mut self, record: Record) {
        self.records.insert(record.key(), record);
    }

    pub fn remove(&mut self, key: &RecordKey) -> Option<Record> {
        self.records.remove(key)
    }

    pub fn records(&self) -> impl Iterator<Item = &Record> {
        self.records.values()
    }

    pub fn keys(&self) -> impl Iterator<Item = &RecordKey> {
        self.records.keys()
    }

    pub fn len(&self) -> usize {
        self.records.len()
    }

    pub fn is_empty(&self) -> bool {
        self.records.is_empty()
    }

    /// Present records of one type.
    pub fn present(&self, kind: &str) -> impl Iterator<Item = &Record> {
        let kind = kind.to_owned();
        self.records
            .values()
            .filter(move |record| record.kind == kind && record.is_present())
    }
}

/// The envelope exchanged between devices or written to storage.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Document {
    pub format: String,
    pub schema: SchemaVersion,
    pub device: String,
    pub records: Vec<Record>,
}

impl Document {
    pub fn new(schema: SchemaVersion, device: &str, state: &State) -> Self {
        Self {
            format: FORMAT.to_owned(),
            schema,
            device: device.to_owned(),
            records: state.records().cloned().collect(),
        }
    }

    pub fn state(&self) -> State {
        let mut state = State::new();
        for record in &self.records {
            state.insert(record.clone());
        }
        state
    }

    /// Decodes and structurally validates a document.
    pub fn parse(bytes: &[u8]) -> Result<Self, DocumentError> {
        if bytes.len() > MAX_DOCUMENT_BYTES {
            return Err(DocumentError::TooLarge);
        }
        let document: Self = serde_json::from_slice(bytes).map_err(|_| DocumentError::Malformed)?;
        document.validate()?;
        Ok(document)
    }

    pub fn to_bytes(&self) -> Vec<u8> {
        serde_json::to_vec(self).expect("documents always encode")
    }

    /// Structural checks shared by every record type.
    pub fn validate(&self) -> Result<(), DocumentError> {
        if self.format != FORMAT {
            return Err(DocumentError::WrongFormat);
        }
        if !valid_device(&self.device) {
            return Err(DocumentError::InvalidDevice);
        }
        if self.records.len() > MAX_RECORDS {
            return Err(DocumentError::TooManyRecords);
        }
        let mut seen = std::collections::BTreeSet::new();
        for record in &self.records {
            let key = record.key();
            if !valid_name(&record.kind) || !valid_id(&record.id) {
                return Err(DocumentError::InvalidRecord(key));
            }
            if !seen.insert(key.clone()) {
                return Err(DocumentError::DuplicateRecord(key));
            }
            if record.fields.len() > MAX_FIELDS {
                return Err(DocumentError::InvalidRecord(key));
            }
            for (name, entry) in &record.fields {
                if !valid_name(name) || !valid_entry(entry) {
                    return Err(DocumentError::InvalidField(key, name.clone()));
                }
            }
            if let Some(entry) = &record.deleted
                && (!entry.value.is_boolean() || !valid_entry(entry))
            {
                return Err(DocumentError::InvalidField(key, "deleted".to_owned()));
            }
        }
        Ok(())
    }
}

fn valid_entry(entry: &Entry) -> bool {
    !entry.vv.is_empty()
        && entry.vv.len() <= MAX_DEVICES
        && entry.vv.counters().all(|(device, counter)| {
            counter > 0 && counter <= crate::clock::MAX_COUNTER && valid_device(device)
        })
        && serde_json::to_vec(&entry.value).is_ok_and(|bytes| bytes.len() <= MAX_VALUE_BYTES)
}

/// Record type and field names: a lowercase letter, then letters or digits.
pub(crate) fn valid_name(value: &str) -> bool {
    let mut chars = value.chars();
    value.len() <= 32
        && chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_alphanumeric())
}

/// Record IDs: ASCII letters, digits and `._:-`, starting with a letter or digit.
pub(crate) fn valid_id(value: &str) -> bool {
    let mut chars = value.chars();
    value.len() <= 128
        && chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-'))
}

/// Device IDs: lowercase letters, digits and `-`.
pub(crate) fn valid_device(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

/// Why a document was rejected. Nothing from a rejected document is applied.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DocumentError {
    TooLarge,
    Malformed,
    WrongFormat,
    InvalidDevice,
    TooManyRecords,
    DuplicateRecord(RecordKey),
    InvalidRecord(RecordKey),
    InvalidField(RecordKey, String),
}

impl fmt::Display for DocumentError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::TooLarge => write!(f, "document exceeds {MAX_DOCUMENT_BYTES} bytes"),
            Self::Malformed => write!(f, "document is not a valid sync envelope"),
            Self::WrongFormat => write!(f, "document is not a {FORMAT} document"),
            Self::InvalidDevice => write!(f, "document device ID is invalid"),
            Self::TooManyRecords => write!(f, "document has more than {MAX_RECORDS} records"),
            Self::DuplicateRecord(key) => write!(f, "record {key} appears more than once"),
            Self::InvalidRecord(key) => write!(f, "record {key} is invalid"),
            Self::InvalidField(key, field) => write!(f, "field {field} of record {key} is invalid"),
        }
    }
}

impl std::error::Error for DocumentError {}
