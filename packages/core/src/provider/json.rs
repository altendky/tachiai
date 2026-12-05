//! Reading a provider's JSON body.

use serde_json::{Map, Value};

/// The body's top-level object, or `None` for a body over `limit` UTF-8
/// bytes, malformed JSON or another top-level value. A leading byte-order
/// mark is skipped, as Android's and the browser's decoders do.
pub(crate) fn object(body: &str, limit: usize) -> Option<Map<String, Value>> {
    if body.len() > limit {
        return None;
    }
    let body = body.strip_prefix('\u{feff}').unwrap_or(body);
    match serde_json::from_str(body) {
        Ok(Value::Object(fields)) => Some(fields),
        _ => None,
    }
}

/// A string field, when present and a string.
pub(crate) fn string<'a>(fields: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    fields.get(key).and_then(Value::as_str)
}
