//! The form of a stored SHA-256 key. The pair-offset and replay-position key
//! derivations are the core's (`tachiai_core::pair_offset_identity`,
//! `tachiai_core::replay_position_key`).

/// 64 lowercase hex characters.
pub fn is_key(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}
