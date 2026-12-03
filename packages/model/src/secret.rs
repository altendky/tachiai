//! Secret values: redacted, never serialized, zeroized on drop.
//!
//! [`Secret`] has a `Debug` that prints only `Secret(<redacted>)` (decision
//! Q6), no `Display` and no serde implementation. Secret-bearing records
//! serialize only through their `to_storage_bytes` and are opaque handles in
//! the bindings, so a secret is never a field of a generated Kotlin data
//! class, Swift struct or JavaScript object. Reading the value requires
//! [`Secret::reveal`]; `tests/reveal.rs` lists every call site.

use std::fmt;

use zeroize::Zeroizing;

#[derive(Clone)]
pub struct Secret(Zeroizing<Box<str>>);

impl Secret {
    pub fn new(value: &str) -> Self {
        Secret(Zeroizing::new(Box::from(value)))
    }

    /// Takes ownership of `value`, zeroizing the original buffer.
    pub fn from_string(value: String) -> Self {
        let mut value = Zeroizing::new(value);
        Secret::new(value.as_mut_str())
    }

    /// The secret value. Every caller is listed in `tests/reveal.rs`.
    pub fn reveal(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Secret(<redacted>)")
    }
}

/// Compares in constant time over the byte length.
impl PartialEq for Secret {
    fn eq(&self, other: &Self) -> bool {
        let (a, b) = (self.0.as_bytes(), other.0.as_bytes());
        if a.len() != b.len() {
            return false;
        }
        let mut difference = 0u8;
        for (x, y) in a.iter().zip(b) {
            difference |= x ^ y;
        }
        // Keep the comparison from being turned into an early exit.
        std::hint::black_box(difference) == 0
    }
}

impl Eq for Secret {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn debug_is_redacted() {
        let secret = Secret::new("CANARY-debug");
        assert_eq!(format!("{secret:?}"), "Secret(<redacted>)");
        assert_eq!(
            format!("{:?}", Some(secret.clone())),
            "Some(Secret(<redacted>))"
        );
        assert_eq!(secret, Secret::new("CANARY-debug"));
        assert_ne!(secret, Secret::new("CANARY-debuh"));
        assert_ne!(secret, Secret::new("CANARY"));
    }
}
