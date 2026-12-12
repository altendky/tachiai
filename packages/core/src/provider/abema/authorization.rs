//! ABEMA's device authorization, as Android's account flow reads it
//! (`AbemaAccountAuthorization.kt`, `AbemaAccountValidationContext.kt`): the
//! metadata runtime's validation-context projection, the token request body
//! and the verification page's URI.
//!
//! As in `account.rs`, secrets come in as arguments and go out only as plain
//! strings returned by a function, one field per call, never inside a record.
//! Each call checks the whole projection or answer again.

use super::AbemaAccountError::{self, Expired, Refused};
use super::account::{account_id, object, printable};
use crate::export;
use crate::provider::strict::Strict;
use crate::provider::text;
use crate::provider::url::{escaped_within, mark, percent_decoded};

/// The longest runtime projection read.
const PROJECTION_BYTES: usize = 24576;
/// The longest token request body read.
const TOKEN_BODY_BYTES: usize = 8192;
/// How far ahead a validation context's deadline may be, in milliseconds.
const MAX_VALIDATION_MS: i64 = 45_000;
const DEVICE_CODE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";

/// Exactly these keys, each once.
pub(super) fn exact_keys(value: &Strict, names: &[&str]) -> bool {
    let keys = value.keys();
    keys.len() == names.len() && names.iter().all(|name| keys.contains(name))
}

fn string<'a>(value: &'a Strict, key: &str) -> Result<&'a str, AbemaAccountError> {
    value.get(key).and_then(Strict::as_str).ok_or(Refused)
}

fn guest_bearer(value: &str) -> bool {
    printable(value, 1, 8192)
}

// The verification page.

/// Android's `validAbemaVerificationUri`: the device-authorization page ABEMA
/// names, shown to the user. 1 to 2048 printable ASCII characters without
/// `\` or `#`, `https://abema.tv` (an empty port allowed, none other) and a
/// path, then an optional query, in Java's URI character classes with valid
/// `%XX` escapes. The path has no repeated `/` and no `.` or `..` segment,
/// also once decoded. Decoded, the whole URI is UTF-8
/// without control or format characters, `\` or U+FFFD.
#[export]
pub fn abema_verification_uri_valid(text: String) -> bool {
    verification_uri(&text)
}

pub(super) fn verification_uri(text: &str) -> bool {
    let printable = text
        .bytes()
        .all(|byte| (33..=126).contains(&byte) && byte != b'\\' && byte != b'#');
    if !(1..=2048).contains(&text.len()) || !printable {
        return false;
    }
    let Some(rest) = text.strip_prefix("https://abema.tv") else {
        return false;
    };
    let rest = rest.strip_prefix(':').unwrap_or(rest);
    if !rest.starts_with('/') {
        return false;
    }
    let (path, query) = match rest.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (rest, None),
    };
    let path_byte =
        |byte: u8| byte.is_ascii_alphanumeric() || mark(byte) || b":@&=+$,;/".contains(&byte);
    let query_byte =
        |byte: u8| byte.is_ascii_alphanumeric() || mark(byte) || b";/?:@&=+$,[]".contains(&byte);
    if !escaped_within(path, path_byte)
        || !query.is_none_or(|query| escaped_within(query, query_byte))
    {
        return false;
    }
    let dots = |segment: &str| segment == "." || segment == "..";
    if path.contains("//") || path.split('/').any(dots) {
        return false;
    }
    let Some(decoded_path) = percent_decoded(path) else {
        return false;
    };
    let Some(decoded) = percent_decoded(text) else {
        return false;
    };
    !decoded_path.split('/').any(dots)
        && !decoded.chars().any(|character| {
            character.is_control()
                || text::is_format(character)
                || character == '\\'
                || character == '\u{fffd}'
        })
}

// The token request.

/// Android's `validAbemaTokenBody`: the runtime's token request body is an
/// account JSON object of at most 8 KiB with exactly `client_id` and
/// `device_code` (these values), the device-code `grant_type` and
/// `device_type` 3.
#[export]
pub fn abema_token_body_valid(body: String, client_id: String, device_code: String) -> bool {
    token_body(&body, &client_id, &device_code)
}

fn token_body(body: &str, client_id: &str, device_code: &str) -> bool {
    let Ok(value) = object(body, TOKEN_BODY_BYTES) else {
        return false;
    };
    exact_keys(
        &value,
        &["client_id", "device_code", "grant_type", "device_type"],
    ) && value.get("client_id").and_then(Strict::as_str) == Some(client_id)
        && value.get("device_code").and_then(Strict::as_str) == Some(device_code)
        && value.get("grant_type").and_then(Strict::as_str) == Some(DEVICE_CODE_GRANT)
        && value.get("device_type").and_then(Strict::as_i64) == Some(3)
}

// The validation context.

/// A field of the runtime's fresh guest proof for an account validation.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaValidationField {
    GuestId,
    /// Secret.
    GuestBearer,
}

/// One field of the runtime's validation context (Android's
/// `decodeAbemaAccountValidationContext`): an account JSON object of at most
/// 24 KiB with exactly `guestId` (an account ID) and `guestBearer` (1 to 8192
/// printable ASCII characters). Expired unless `now_elapsed_ms` is not
/// negative and the validation's deadline is after it by at most 45 seconds.
#[export]
pub fn reveal_abema_validation_context_value(
    text: String,
    deadline_elapsed_ms: i64,
    now_elapsed_ms: i64,
    field: AbemaValidationField,
) -> Result<String, AbemaAccountError> {
    let value = object(&text, PROJECTION_BYTES)?;
    if !exact_keys(&value, &["guestId", "guestBearer"]) {
        return Err(Refused);
    }
    if now_elapsed_ms < 0
        || deadline_elapsed_ms <= now_elapsed_ms
        || deadline_elapsed_ms - now_elapsed_ms > MAX_VALIDATION_MS
    {
        return Err(Expired);
    }
    let guest = string(&value, "guestId")?;
    let bearer = string(&value, "guestBearer")?;
    if !account_id(guest) || !guest_bearer(bearer) {
        return Err(Refused);
    }
    Ok(match field {
        AbemaValidationField::GuestId => guest,
        AbemaValidationField::GuestBearer => bearer,
    }
    .to_owned())
}
