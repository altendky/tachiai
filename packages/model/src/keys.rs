//! Length-prefixed SHA-256 keys, as Android's `DataOutputStream` writes them.

use sha2::{Digest, Sha256};

/// `[u32 BE length][bytes]` for each value, as `writeInt(size); write(bytes)`.
pub fn fields(values: &[&[u8]]) -> Vec<u8> {
    let mut out = Vec::with_capacity(values.iter().map(|value| 4 + value.len()).sum());
    for value in values {
        out.extend_from_slice(&(value.len() as u32).to_be_bytes());
        out.extend_from_slice(value);
    }
    out
}

/// Lowercase hex SHA-256.
pub fn sha256_hex(bytes: &[u8]) -> String {
    crate::encoding::hex(&Sha256::digest(bytes))
}

/// 64 lowercase hex characters.
pub fn is_key(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}
