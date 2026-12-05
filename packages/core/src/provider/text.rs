//! Character rules for provider text, as Android checks each UTF-16 unit.

/// BMP code points of general category Cf, Unicode 16.0, as inclusive ranges
/// (the same table as the model's text rule).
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

/// The value's length in UTF-16 code units, as Kotlin and JavaScript count.
pub(crate) fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

/// Supplementary-plane code points of general category Cf, Unicode 16.0.
const SUPPLEMENTARY_FORMAT: &[(u32, u32)] = &[
    (0x110BD, 0x110BD),
    (0x110CD, 0x110CD),
    (0x13430, 0x1343F),
    (0x1BCA0, 0x1BCA3),
    (0x1D173, 0x1D17A),
    (0xE0001, 0xE0001),
    (0xE0020, 0xE007F),
];

fn within(table: &[(u32, u32)], character: char) -> bool {
    let code = u32::from(character);
    table
        .iter()
        .any(|(first, last)| (*first..=*last).contains(&code))
}

/// Category Cc anywhere, or Cf in the BMP: what Android's per-unit checks
/// find (a supplementary character's surrogate units are neither).
fn forbidden(character: char) -> bool {
    character.is_control() || within(BMP_FORMAT, character)
}

/// General category Cf in any plane, as Android's per-code-point checks find.
pub(crate) fn is_format(character: char) -> bool {
    within(BMP_FORMAT, character) || within(SUPPLEMENTARY_FORMAT, character)
}

/// No control or format character.
pub(crate) fn plain(value: &str) -> bool {
    !value.chars().any(forbidden)
}

/// `1..=max` UTF-16 units, plain and without surrounding white space.
pub(crate) fn display(value: &str, max: usize) -> bool {
    (1..=max).contains(&utf16_len(value)) && plain(value) && value.trim() == value
}

/// Kotlin's `Char.isWhitespace`: Unicode white space without U+0085, and the
/// four separators U+001C to U+001F.
pub(crate) fn kotlin_space(character: char) -> bool {
    (character.is_whitespace() && character != '\u{85}')
        || ('\u{1c}'..='\u{1f}').contains(&character)
}
