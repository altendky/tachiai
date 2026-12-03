//! The text rule for every user-visible stored name and title.
//!
//! - length `1..=max` in **UTF-16 code units**, as Kotlin `String.length` and
//!   JavaScript `length` count;
//! - trimmed: no Unicode `White_Space` at either end (the UI trims; the core
//!   never trims silently);
//! - no code point of general category Cc;
//! - no **BMP** code point of category Cf. Supplementary-plane Cf code points
//!   (such as the tag characters in subdivision flag emoji) are accepted, as
//!   Android checks each UTF-16 unit (decision Q1).
//!
//! The Cf table is Unicode 16.0's.

use crate::error::Reason;
use crate::export;

/// BMP code points of general category Cf, Unicode 16.0, as inclusive ranges.
const BMP_FORMAT: &[(u32, u32)] = &[
    (0x00AD, 0x00AD),
    (0x0600, 0x0605),
    (0x061C, 0x061C),
    (0x06DD, 0x06DD),
    (0x070F, 0x070F),
    (0x0890, 0x0891),
    (0x08E2, 0x08E2),
    (0x180E, 0x180E),
    (0x200B, 0x200F),
    (0x202A, 0x202E),
    (0x2060, 0x2064),
    (0x2066, 0x206F),
    (0xFEFF, 0xFEFF),
    (0xFFF9, 0xFFFB),
];

/// The value's length in UTF-16 code units.
pub fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

/// General category Cc.
pub fn is_control(character: char) -> bool {
    character.is_control()
}

/// General category Cf, in the BMP only.
pub fn is_bmp_format(character: char) -> bool {
    let code = u32::from(character);
    BMP_FORMAT
        .iter()
        .any(|(first, last)| (*first..=*last).contains(&code))
}

/// Cc anywhere, or Cf in the BMP.
pub fn is_forbidden(character: char) -> bool {
    is_control(character) || is_bmp_format(character)
}

/// Unicode `White_Space` removed from both ends.
pub fn trim(value: &str) -> &str {
    value.trim()
}

/// The text rule, without the length limit's upper bound when `max` is `None`.
pub fn check(value: &str, max: usize) -> Result<(), Reason> {
    if value.is_empty() {
        return Err(Reason::Empty);
    }
    if utf16_len(value) > max {
        return Err(Reason::TooLong { max: max as u32 });
    }
    if value.chars().any(is_control) {
        return Err(Reason::Control);
    }
    if value.chars().any(is_bmp_format) {
        return Err(Reason::Format);
    }
    if trim(value) != value {
        return Err(Reason::NotTrimmed);
    }
    Ok(())
}

/// The value's length in UTF-16 code units, as Kotlin and JavaScript count it.
#[export]
pub fn utf16_length(value: String) -> u32 {
    utf16_len(&value) as u32
}

/// Why `value` fails the text rule with limit `max`, or `None` when it passes.
///
/// Checks run in this order: empty, too long, control, format, not trimmed.
#[export]
pub fn text_problem(value: String, max: u32) -> Option<Reason> {
    check(&value, max as usize).err()
}
