//! Structured, value-free errors.
//!
//! No error holds a value from its input: only static field names, indices
//! and a [`Reason`]. `Display` text is fixed English for diagnostics; user
//! text comes from each platform's strings, keyed by the variant.

use std::fmt;

use crate::export;

/// Why a field is invalid.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reason {
    /// A required field is absent.
    Missing,
    /// The JSON type is wrong (for example a string where a number belongs).
    WrongType,
    /// Text or a list that must not be empty is.
    Empty,
    /// Text longer than `max` UTF-16 code units, or bytes longer than `max`.
    TooLong { max: u32 },
    /// Text with white space at either end.
    NotTrimmed,
    /// A control character (category Cc).
    Control,
    /// A format character (category Cf, in the BMP).
    Format,
    /// The value does not match the field's pattern.
    Pattern,
    /// A number outside the field's range.
    OutOfRange,
    /// A number with a fraction or exponent.
    NotInteger,
    /// A value that must be unique is repeated.
    Duplicate,
    /// More than `max` entries.
    TooMany { max: u32 },
    /// A reserved ID used by the wrong service.
    ReservedId,
    /// The value names a different service than its owner.
    ServiceMismatch,
    /// A well-formed value this version does not support, where one is required.
    Unsupported,
    /// Text that is not well-formed Unicode.
    Text,
    /// The value is not one this operation allows here, such as an unknown ID.
    NotFound,
    /// The record's state does not allow the operation.
    State,
    /// An encoded unknown field above its size limit.
    TooLarge,
}

/// An invalid field: where (`path`) and why (`reason`).
///
/// `path` is built from static field names and indices only, for example
/// `instances[2].customName`; the root is the empty string.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelError {
    pub path: String,
    pub reason: Reason,
}

impl ModelError {
    pub fn new(path: impl Into<String>, reason: Reason) -> Self {
        Self {
            path: path.into(),
            reason,
        }
    }
}

impl fmt::Display for ModelError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.path.is_empty() {
            write!(f, "invalid record: {:?}", self.reason)
        } else {
            write!(f, "invalid field {}: {:?}", self.path, self.reason)
        }
    }
}

impl std::error::Error for ModelError {}

/// `parent.field`, or `field` at the root.
pub fn field(parent: &str, name: &str) -> String {
    if parent.is_empty() {
        name.to_owned()
    } else {
        format!("{parent}.{name}")
    }
}

/// `parent[index]`.
pub fn index(parent: &str, index: usize) -> String {
    format!("{parent}[{index}]")
}

/// A record failed validation or an edit was refused.
#[export(error)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RecordError {
    Invalid { error: ModelError },
}

impl From<ModelError> for RecordError {
    fn from(error: ModelError) -> Self {
        RecordError::Invalid { error }
    }
}

/// A stored document could not be read.
#[export(error)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DocumentError {
    /// Above the document type's byte limit.
    TooLarge,
    /// Not strict UTF-8 JSON (including a byte-order mark or duplicate keys),
    /// or not an object.
    Malformed,
    /// A different document type, or no `format`.
    WrongFormat,
    /// A schema `major` this version cannot read; leave the stored bytes alone.
    UnsupportedVersion { major: u32 },
    /// A field is invalid.
    Invalid { error: ModelError },
}

impl From<ModelError> for DocumentError {
    fn from(error: ModelError) -> Self {
        DocumentError::Invalid { error }
    }
}

/// A legacy record could not be migrated. The legacy record must stay.
#[export(error)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MigrationError {
    /// The binary record ends early.
    Truncated,
    /// The binary record has bytes after its end.
    TrailingBytes,
    /// A record version this decoder does not know.
    UnknownVersion { version: i32 },
    /// A string is not valid (modified) UTF-8, or a boolean is not 0 or 1.
    Encoding,
    /// Android's obsolete four-entry legacy setup, refused as on Android.
    ObsoleteLegacy,
    /// The legacy JSON is malformed or has the wrong shape.
    Malformed,
    /// A decoded field is invalid under the shared rules.
    Invalid { error: ModelError },
}

impl From<ModelError> for MigrationError {
    fn from(error: ModelError) -> Self {
        MigrationError::Invalid { error }
    }
}
