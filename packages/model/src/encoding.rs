//! Strict hex and base64 codecs.

const STANDARD: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Lowercase or uppercase hex of even length.
pub fn from_hex(text: &str) -> Option<Vec<u8>> {
    if !text.len().is_multiple_of(2) || !text.is_ascii() {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|start| u8::from_str_radix(&text[start..start + 2], 16).ok())
        .collect()
}

fn decode(text: &str, alphabet: &[u8; 64], padded: bool) -> Option<Vec<u8>> {
    let bytes = text.as_bytes();
    let body = if padded {
        if !bytes.len().is_multiple_of(4) {
            return None;
        }
        let padding = bytes.iter().rev().take_while(|byte| **byte == b'=').count();
        if padding > 2 {
            return None;
        }
        &bytes[..bytes.len() - padding]
    } else {
        bytes
    };
    // A final group of one character cannot hold a byte.
    if body.len() % 4 == 1 {
        return None;
    }
    let mut values = Vec::with_capacity(body.len());
    for byte in body {
        values.push(alphabet.iter().position(|candidate| candidate == byte)? as u32);
    }
    let mut out = Vec::with_capacity(body.len() * 3 / 4);
    for group in values.chunks(4) {
        let mut word = 0u32;
        for (position, value) in group.iter().enumerate() {
            word |= value << (18 - 6 * position);
        }
        let produced = group.len() - 1;
        let bytes = word.to_be_bytes();
        // Unused low bits are ignored, as Java's decoder ignores them;
        // callers needing one spelling compare a re-encoding.
        out.extend_from_slice(&bytes[1..1 + produced]);
    }
    Some(out)
}

/// Standard base64 with padding.
pub fn from_base64(text: &str) -> Option<Vec<u8>> {
    decode(text, STANDARD, true)
}

pub fn to_base64(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for group in bytes.chunks(3) {
        let mut word = 0u32;
        for (position, byte) in group.iter().enumerate() {
            word |= u32::from(*byte) << (16 - 8 * position);
        }
        for position in 0..4 {
            if position <= group.len() {
                out.push(STANDARD[((word >> (18 - 6 * position)) & 0x3F) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// Base64url without padding.
pub fn from_base64_url(text: &str) -> Option<Vec<u8>> {
    decode(text, URL, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_round_trips() {
        for length in 0..40 {
            let bytes: Vec<u8> = (0..length).map(|value| (value * 37 + 11) as u8).collect();
            assert_eq!(from_base64(&to_base64(&bytes)).as_deref(), Some(&bytes[..]));
        }
        assert_eq!(from_base64("QQ=="), Some(b"A".to_vec()));
        assert_eq!(from_base64("QR=="), Some(b"A".to_vec()));
        assert_eq!(from_base64("QQ="), None);
        assert_eq!(from_base64_url("QQ"), Some(b"A".to_vec()));
        assert_eq!(from_base64_url("Q"), None);
        assert_eq!(from_base64_url("_-8"), Some(vec![0xFF, 0xEF]));
    }
}
