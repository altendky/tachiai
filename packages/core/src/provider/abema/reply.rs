//! Reading ABEMA's answers as Android's embedded JavaScript reads them
//! (`metadata-runtime.js`, `native-bootstrap.js`): their bounded strict JSON
//! reader, and JavaScript's comparisons on the values it returns.

use super::{AbemaResponseError, valid_id};
use crate::provider::strict::{self, Bounds, Strict, StrictRefusal};
use crate::provider::text;

/// How far one answer may reach, as the runtime's `parseBoundedJsonText`
/// is called for it.
pub(super) struct Reach {
    /// The longest body, in bytes.
    pub(super) bytes: usize,
    /// Nesting below the root.
    pub(super) depth: usize,
    /// Values, keys excluded.
    pub(super) values: usize,
    /// Elements in one array.
    pub(super) items: usize,
}

/// The reader's default reach: 16 levels, 4,096 values and 1,000 elements
/// in one array.
pub(super) const fn reach(bytes: usize) -> Reach {
    Reach {
        bytes,
        depth: 16,
        values: 4096,
        items: 1000,
    }
}

/// The runtime's bounded JSON reader: RFC 8259 syntax with only space, tab,
/// CR and LF between tokens, no repeated key or unpaired surrogate and every
/// number within a double.
pub(super) fn parse(body: &str, reach: Reach) -> Result<Strict, AbemaResponseError> {
    if body.len() > reach.bytes {
        return Err(AbemaResponseError::ResponseLimit);
    }
    strict::parse_within(
        body,
        Bounds {
            depth: reach.depth,
            values: reach.values,
            items: reach.items,
            finite: true,
            string_units: usize::MAX,
            number_chars: usize::MAX,
        },
    )
    .map_err(|refusal| match refusal {
        StrictRefusal::Limit => AbemaResponseError::ResponseLimit,
        StrictRefusal::Invalid => AbemaResponseError::InvalidResponse,
    })
}

/// A number's value, as `JSON.parse` gives it.
pub(super) fn number(value: Option<&Strict>) -> Option<f64> {
    match value {
        Some(Strict::Number(text)) => text.parse().ok(),
        _ => None,
    }
}

/// The largest integer JavaScript holds exactly.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// `Number.isSafeInteger`: the value, when it is one.
pub(super) fn safe_integer(value: Option<&Strict>) -> Option<i64> {
    number(value)
        .filter(|value| value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER)
        .map(|value| value as i64)
}

/// `value === expected` for a number.
pub(super) fn is_number(value: Option<&Strict>, expected: f64) -> bool {
    number(value) == Some(expected)
}

/// `value === true`.
pub(super) fn is_true(value: Option<&Strict>) -> bool {
    matches!(value, Some(Strict::Bool(true)))
}

/// `value === false`.
pub(super) fn is_false(value: Option<&Strict>) -> bool {
    matches!(value, Some(Strict::Bool(false)))
}

/// `value != null`: present and not `null`.
pub(super) fn given(value: Option<&Strict>) -> bool {
    !matches!(value, None | Some(Strict::Null))
}

/// A string's text.
pub(super) fn string(value: Option<&Strict>) -> Option<&str> {
    value.and_then(Strict::as_str)
}

/// A plain object (not an array).
pub(super) fn record(value: Option<&Strict>) -> Option<&Strict> {
    value.filter(|value| value.is_object())
}

/// `[A-Za-z0-9][A-Za-z0-9_-]{0,max-1}` as a string.
pub(super) fn id(value: Option<&Strict>, max: usize) -> Option<&str> {
    string(value).filter(|text| valid_id(text, max))
}

/// First-party serializers omit an empty repeated field: absent is empty;
/// `null` or another type refuses, and more than `max` elements is over the
/// limit.
pub(super) fn repeated<'a>(
    object: &'a Strict,
    key: &str,
    max: usize,
) -> Result<&'a [Strict], AbemaResponseError> {
    match object.get(key) {
        None => Ok(&[]),
        Some(Strict::Array(items)) if items.len() <= max => Ok(items),
        Some(Strict::Array(_)) => Err(AbemaResponseError::ResponseLimit),
        Some(_) => Err(AbemaResponseError::InvalidResponse),
    }
}

/// The runtime's `safeText`: a string without a control, format or lone
/// surrogate character, 1 to `max` UTF-16 units once trimmed; returned
/// trimmed. (Its trim and JavaScript's differ only on characters already
/// refused.)
pub(super) fn safe_text(value: Option<&Strict>, max: usize) -> Option<String> {
    let value = string(value)?;
    if value
        .chars()
        .any(|character| character.is_control() || text::is_format(character))
    {
        return None;
    }
    let trimmed = value.trim();
    (1..=max)
        .contains(&text::utf16_len(trimmed))
        .then(|| trimmed.to_owned())
}

/// JavaScript's `\s`: white space and line terminators.
pub(super) fn js_space(character: char) -> bool {
    matches!(
        character,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn value(text: &str) -> Strict {
        parse(text, reach(1024)).unwrap()
    }

    #[test]
    fn safe_integers_follow_javascript() {
        for (text, expected) in [
            ("1", Some(1)),
            ("1.0", Some(1)),
            ("1e2", Some(100)),
            ("-0", Some(0)),
            ("1.5", None),
            ("9007199254740991", Some(9_007_199_254_740_991)),
            ("9007199254740992", None),
            ("\"1\"", None),
        ] {
            assert_eq!(safe_integer(Some(&value(text))), expected, "{text}");
        }
    }

    #[test]
    fn bounds_are_the_runtime_reader() {
        let deep = "[".repeat(18) + &"]".repeat(18);
        assert_eq!(
            parse(&deep, reach(1024)),
            Err(AbemaResponseError::ResponseLimit)
        );
        let long = format!("[{}0]", "0,".repeat(1000));
        assert_eq!(
            parse(&long, reach(4096)),
            Err(AbemaResponseError::ResponseLimit)
        );
        assert_eq!(
            parse("[1e400]", reach(64)),
            Err(AbemaResponseError::InvalidResponse)
        );
        assert_eq!(
            parse("{}", reach(1)),
            Err(AbemaResponseError::ResponseLimit)
        );
    }

    #[test]
    fn safe_text_refuses_before_trimming() {
        assert_eq!(safe_text(Some(&value("\" a \"")), 1), Some("a".to_owned()));
        assert_eq!(safe_text(Some(&value("\"a\\t\"")), 8), None);
        assert_eq!(safe_text(Some(&value("\"   \"")), 8), None);
        assert_eq!(safe_text(Some(&value("\"\\u200b\"")), 8), None);
    }
}
