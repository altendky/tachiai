//! Java `DataInputStream` data, as Android's legacy stores wrote it.
//!
//! Big-endian integers, one-byte booleans (0 or 1 only) and `writeUTF`
//! strings: a 16-bit byte length, then *modified* UTF-8 (`C0 80` for U+0000,
//! supplementary characters as two three-byte surrogates). A lone surrogate
//! or any other invalid sequence fails. Every decoder must call
//! [`JavaReader::finish`] to require the end of input.

use crate::error::MigrationError;

pub struct JavaReader<'a> {
    bytes: &'a [u8],
    at: usize,
}

impl<'a> JavaReader<'a> {
    pub fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, at: 0 }
    }

    pub fn take(&mut self, count: usize) -> Result<&'a [u8], MigrationError> {
        let end = self
            .at
            .checked_add(count)
            .ok_or(MigrationError::Truncated)?;
        let slice = self
            .bytes
            .get(self.at..end)
            .ok_or(MigrationError::Truncated)?;
        self.at = end;
        Ok(slice)
    }

    pub fn u8(&mut self) -> Result<u8, MigrationError> {
        Ok(self.take(1)?[0])
    }

    pub fn bool(&mut self) -> Result<bool, MigrationError> {
        match self.u8()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(MigrationError::Encoding),
        }
    }

    pub fn u16(&mut self) -> Result<u16, MigrationError> {
        let bytes = self.take(2)?;
        Ok(u16::from_be_bytes([bytes[0], bytes[1]]))
    }

    pub fn i32(&mut self) -> Result<i32, MigrationError> {
        let bytes = self.take(4)?;
        Ok(i32::from_be_bytes(bytes.try_into().expect("four bytes")))
    }

    pub fn i64(&mut self) -> Result<i64, MigrationError> {
        let bytes = self.take(8)?;
        Ok(i64::from_be_bytes(bytes.try_into().expect("eight bytes")))
    }

    /// A `writeUTF` string.
    pub fn utf(&mut self) -> Result<String, MigrationError> {
        let length = usize::from(self.u16()?);
        decode_modified_utf8(self.take(length)?)
    }

    pub fn remaining(&self) -> usize {
        self.bytes.len() - self.at
    }

    /// Requires the end of input.
    pub fn finish(self) -> Result<(), MigrationError> {
        if self.at == self.bytes.len() {
            Ok(())
        } else {
            Err(MigrationError::TrailingBytes)
        }
    }
}

/// Decodes modified UTF-8 into UTF-16 units, then into a string; a lone
/// surrogate fails.
pub fn decode_modified_utf8(bytes: &[u8]) -> Result<String, MigrationError> {
    let mut units = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let first = bytes[at];
        let continuation = |offset: usize| -> Result<u16, MigrationError> {
            match bytes.get(at + offset) {
                Some(byte) if byte & 0xC0 == 0x80 => Ok(u16::from(byte & 0x3F)),
                _ => Err(MigrationError::Encoding),
            }
        };
        if first & 0x80 == 0 {
            // Java writes U+0000 as two bytes; a raw zero byte is invalid.
            if first == 0 {
                return Err(MigrationError::Encoding);
            }
            units.push(u16::from(first));
            at += 1;
        } else if first & 0xE0 == 0xC0 {
            units.push((u16::from(first & 0x1F) << 6) | continuation(1)?);
            at += 2;
        } else if first & 0xF0 == 0xE0 {
            units
                .push((u16::from(first & 0x0F) << 12) | (continuation(1)? << 6) | continuation(2)?);
            at += 3;
        } else {
            return Err(MigrationError::Encoding);
        }
    }
    String::from_utf16(&units).map_err(|_| MigrationError::Encoding)
}

/// Encodes a string as `writeUTF` does, for tests and vector generation.
pub fn encode_utf(value: &str) -> Vec<u8> {
    let mut body = Vec::new();
    for unit in value.encode_utf16() {
        match unit {
            0x0001..=0x007F => body.push(unit as u8),
            0x0000 | 0x0080..=0x07FF => {
                body.push(0xC0 | (unit >> 6) as u8);
                body.push(0x80 | (unit & 0x3F) as u8);
            }
            _ => {
                body.push(0xE0 | (unit >> 12) as u8);
                body.push(0x80 | ((unit >> 6) & 0x3F) as u8);
                body.push(0x80 | (unit & 0x3F) as u8);
            }
        }
    }
    let mut out = (body.len() as u16).to_be_bytes().to_vec();
    out.extend(body);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn modified_utf8() {
        for text in ["", "abc", "a\u{0}b", "大相撲", "😀 flag 🏴\u{E0067}"] {
            let encoded = encode_utf(text);
            let mut reader = JavaReader::new(&encoded);
            assert_eq!(reader.utf().unwrap(), text);
            reader.finish().unwrap();
        }
        // A lone high surrogate.
        assert_eq!(
            decode_modified_utf8(&[0xED, 0xA0, 0x80]),
            Err(MigrationError::Encoding)
        );
        // Standard four-byte UTF-8 is not modified UTF-8.
        assert_eq!(
            decode_modified_utf8("😀".as_bytes()),
            Err(MigrationError::Encoding)
        );
        assert_eq!(decode_modified_utf8(&[0]), Err(MigrationError::Encoding));
        assert_eq!(
            JavaReader::new(&[0, 2, b'a']).utf(),
            Err(MigrationError::Truncated)
        );
        assert_eq!(JavaReader::new(&[2]).bool(), Err(MigrationError::Encoding));
    }
}
