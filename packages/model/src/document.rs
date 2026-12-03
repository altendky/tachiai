//! The document envelope: `format`, `schema {major, minor}` and size limits.
//!
//! Every stored document is UTF-8 JSON without a byte-order mark:
//!
//! ```json
//! {"format":"tachiai-stream-list","schema":{"major":1,"minor":0}, …}
//! ```
//!
//! A reader accepts its own `major` and the previous one; a newer `major` is
//! [`DocumentError::UnsupportedVersion`] and the platform must leave the
//! stored bytes untouched. A writer keeps the larger of the stored and its own
//! `minor`, so a round trip through an older app loses nothing. Unknown
//! top-level fields are kept in the document's `extra` like any entity's.

use crate::error::{DocumentError, ModelError, Reason};
use zeroize::Zeroizing;

use crate::json::{self, ExtraField, Json, ObjectReader, ObjectWriter};

/// One document type's identity and limits.
pub struct DocumentType {
    pub format: &'static str,
    pub major: u32,
    pub minor: u32,
    /// The largest accepted document, in bytes.
    pub max_bytes: usize,
}

/// A parsed envelope: the remaining top-level fields and the stored minor.
pub struct Envelope {
    pub reader: ObjectReader,
    pub stored_minor: u32,
}

impl DocumentType {
    /// Parses the envelope; the caller reads the remaining fields from
    /// `reader` and passes its unknown fields to `finish(extra, "")`.
    pub fn read(&self, bytes: &[u8]) -> Result<Envelope, DocumentError> {
        if bytes.len() > self.max_bytes {
            return Err(DocumentError::TooLarge);
        }
        let value = json::parse(bytes).ok_or(DocumentError::Malformed)?;
        let mut reader = ObjectReader::new(value, "").map_err(|_| DocumentError::Malformed)?;
        match reader.take("format") {
            Some(Json::String(format)) if format == self.format => {}
            _ => return Err(DocumentError::WrongFormat),
        }
        let schema = reader.required("schema")?;
        let mut schema = ObjectReader::new(schema, "schema")?;
        let major = schema.int("major", 0, i64::from(u32::MAX))? as u32;
        let minor = schema.int("minor", 0, i64::from(u32::MAX))? as u32;
        schema.finish_closed()?;
        if major > self.major || major + 1 < self.major {
            return Err(DocumentError::UnsupportedVersion { major });
        }
        // A previous major would be converted here; schema 1 has none.
        let stored_minor = if major == self.major { minor } else { 0 };
        Ok(Envelope {
            reader,
            stored_minor,
        })
    }

    /// Starts a document with its envelope; `stored_minor` is the minor read
    /// from storage (0 for a new document).
    pub fn writer(&self, stored_minor: u32) -> ObjectWriter {
        let schema = ObjectWriter::new()
            .int("major", self.major.into())
            .int("minor", self.minor.max(stored_minor).into())
            .build();
        ObjectWriter::new()
            .string("format", self.format)
            .field("schema", schema)
    }

    /// Finishes a document: unknown top-level fields, then the size check.
    pub fn finish(
        &self,
        writer: ObjectWriter,
        extra: &[ExtraField],
    ) -> Result<Vec<u8>, DocumentError> {
        let value = writer.finish(extra, "", "")?;
        let bytes = json::to_bytes(&value);
        if bytes.len() > self.max_bytes {
            return Err(DocumentError::TooLarge);
        }
        Ok(bytes)
    }
}

impl DocumentType {
    /// [`Self::finish`] for documents holding secrets: the output buffer is
    /// reserved once (no reallocation copies) and zeroized on drop, and the
    /// intermediate tree's strings are wiped.
    pub fn finish_secret(
        &self,
        writer: ObjectWriter,
        extra: &[ExtraField],
    ) -> Result<Zeroizing<Vec<u8>>, DocumentError> {
        let mut value = writer.finish(extra, "", "")?;
        let mut bytes = Zeroizing::new(Vec::with_capacity(self.max_bytes * 2));
        json::write(&value, &mut bytes);
        json::wipe(&mut value);
        if bytes.len() > self.max_bytes {
            return Err(DocumentError::TooLarge);
        }
        Ok(bytes)
    }
}

/// A `ModelError` at the document root.
pub fn root_error(reason: Reason) -> DocumentError {
    DocumentError::Invalid {
        error: ModelError::new("", reason),
    }
}
