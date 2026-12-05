//! ABEMA's device authorization, as Android's account flow reads it
//! (`AbemaAccountAuthorization.kt`, `AbemaAccountValidationContext.kt`): the
//! metadata runtime's challenge and validation-context projections, the token
//! request body, the verification page's URI and the token endpoint's answer.
//!
//! As in `account.rs`, secrets come in as arguments and go out only as plain
//! strings returned by a function, one field per call, never inside a record.
//! Each call checks the whole projection or answer again.

use super::AbemaAccountError::{self, Expired, Refused};
use super::account::{abema_bearer_expiry_ms, account_id, object, printable};
use crate::export;
use crate::provider::strict::Strict;
use crate::provider::text;

/// The longest runtime projection read.
const PROJECTION_BYTES: usize = 24576;
/// The longest token request body read.
const TOKEN_BODY_BYTES: usize = 8192;
/// The longest token answer read.
const ANSWER_BYTES: usize = 65536;
/// The longest challenge lifetime, in seconds.
const MAX_CHALLENGE_SECONDS: i64 = 3600;
/// How far ahead a validation context's deadline may be, in milliseconds.
const MAX_VALIDATION_MS: i64 = 45_000;
const DEVICE_CODE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";

/// Exactly these keys, each once.
fn exact_keys(value: &Strict, names: &[&str]) -> bool {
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

/// `-_.!~*'()`, Java's URI marks.
fn mark(byte: u8) -> bool {
    matches!(
        byte,
        b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
    )
}

/// Every byte allowed or a `%` with two hex digits.
fn escaped_within(part: &str, allowed: impl Fn(u8) -> bool) -> bool {
    let bytes = part.as_bytes();
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let digits = bytes.get(at + 1..at + 3);
            if !digits.is_some_and(|digits| digits.iter().all(u8::is_ascii_hexdigit)) {
                return false;
            }
            at += 3;
        } else if allowed(bytes[at]) {
            at += 1;
        } else {
            return false;
        }
    }
    true
}

/// `%XX` decoded as bytes; other bytes kept.
fn percent_decoded(part: &str) -> Option<String> {
    let bytes = part.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let digits = part.get(at + 1..at + 3)?;
            out.push(u8::from_str_radix(digits, 16).ok()?);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok()
}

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

// The challenge.

/// A field of the runtime's device-authorization challenge.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaChallengeField {
    GuestId,
    /// Secret.
    GuestBearer,
    ClientId,
    /// Secret.
    DeviceCode,
    /// Secret: holds the device code.
    TokenBody,
    VerificationUri,
}

/// The challenge's deadline and the object holding its fields.
fn challenge(text: &str, began_ms: i64, now_ms: i64) -> Result<(i64, Strict), AbemaAccountError> {
    let value = object(text, PROJECTION_BYTES)?;
    let keys = [
        "guestId",
        "guestBearer",
        "clientId",
        "deviceCode",
        "tokenBody",
        "verificationUri",
        "expiresIn",
    ];
    if !exact_keys(&value, &keys) {
        return Err(Refused);
    }
    let expiry = value
        .get("expiresIn")
        .and_then(Strict::as_i64)
        .ok_or(Refused)?;
    if !(1..=MAX_CHALLENGE_SECONDS).contains(&expiry) || began_ms < 0 || now_ms < began_ms {
        return Err(Refused);
    }
    let deadline = began_ms.checked_add(expiry * 1000).ok_or(Refused)?;
    if now_ms >= deadline {
        return Err(Expired);
    }
    let guest = string(&value, "guestId")?;
    let bearer = string(&value, "guestBearer")?;
    let client = string(&value, "clientId")?;
    let code = string(&value, "deviceCode")?;
    let body = string(&value, "tokenBody")?;
    let uri = string(&value, "verificationUri")?;
    let valid = account_id(guest)
        && guest == client
        && guest_bearer(bearer)
        && printable(code, 1, 2048)
        && verification_uri(uri)
        && token_body(body, client, code);
    if !valid {
        return Err(Refused);
    }
    Ok((deadline, value))
}

/// The deadline (elapsed milliseconds) of the runtime's device-authorization
/// challenge, begun at `began_elapsed_ms` (Android's
/// `decodeAbemaAccountChallenge`). The challenge is an account JSON object of
/// at most 24 KiB with exactly `guestId`, `guestBearer`, `clientId`,
/// `deviceCode`, `tokenBody`, `verificationUri` and an integer `expiresIn` of
/// 1 to 3600 seconds. Expired at or after the deadline. Refused unless the
/// guest ID is an account ID equal to the client ID, the guest bearer is 1
/// to 8192 and the device code 1 to 2048 printable ASCII characters, the
/// verification URI is valid ([`abema_verification_uri_valid`]) and the token
/// body is this client's and code's ([`abema_token_body_valid`]).
#[export]
pub fn abema_account_challenge_deadline(
    text: String,
    began_elapsed_ms: i64,
    now_elapsed_ms: i64,
) -> Result<i64, AbemaAccountError> {
    challenge(&text, began_elapsed_ms, now_elapsed_ms).map(|(deadline, _)| deadline)
}

/// One field of a challenge [`abema_account_challenge_deadline`] accepts.
#[export]
pub fn reveal_abema_account_challenge_value(
    text: String,
    began_elapsed_ms: i64,
    now_elapsed_ms: i64,
    field: AbemaChallengeField,
) -> Result<String, AbemaAccountError> {
    let (_, value) = challenge(&text, began_elapsed_ms, now_elapsed_ms)?;
    let key = match field {
        AbemaChallengeField::GuestId => "guestId",
        AbemaChallengeField::GuestBearer => "guestBearer",
        AbemaChallengeField::ClientId => "clientId",
        AbemaChallengeField::DeviceCode => "deviceCode",
        AbemaChallengeField::TokenBody => "tokenBody",
        AbemaChallengeField::VerificationUri => "verificationUri",
    };
    string(&value, key).map(str::to_owned)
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

// The token answer.

/// The token endpoint's answer to a device-code poll.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaTokenAnswer {
    /// Not yet approved: poll again.
    Pending,
    /// An account bearer, read with [`reveal_abema_token_bearer`] and
    /// [`reveal_abema_token_user_id`].
    Granted,
}

/// A 200 answer's bearer and user ID.
fn granted(body: &str, guest_id: &str) -> Result<(String, String), AbemaAccountError> {
    if !account_id(guest_id) {
        return Err(Refused);
    }
    let value = object(body, ANSWER_BYTES)?;
    if !exact_keys(
        &value,
        &["access_token", "token_type", "refresh_token", "user_id"],
    ) {
        return Err(Refused);
    }
    let token = string(&value, "access_token")?;
    let id = string(&value, "user_id")?;
    let bearer_type = string(&value, "token_type")?;
    let refresh = string(&value, "refresh_token")?;
    let valid = printable(token, 1, 6144)
        && account_id(id)
        && id != guest_id
        && bearer_type.eq_ignore_ascii_case("Bearer")
        && text::utf16_len(refresh) <= 8192;
    if !valid {
        return Err(Refused);
    }
    Ok((token.to_owned(), id.to_owned()))
}

/// A device-code poll's answer (Android's `parseAbemaAccountToken`), for the
/// guest `guest_id` at wall time `now_ms`. 400 with exactly a string
/// `message` and `code` 16 or `"AUTHORIZATION_PENDING"` is pending. 200 with
/// exactly `access_token` (1 to 6144 printable ASCII characters), a `Bearer`
/// `token_type` (ASCII case-insensitive), a string `refresh_token` of at most
/// 8192 UTF-16 units and `user_id` (an account ID other than the guest's) is
/// granted, when the bearer's claims give an expiry for that user
/// ([`super::abema_bearer_expiry_ms`]: refused or expired otherwise). Bodies
/// are account JSON objects of at most 64 KiB; anything else is refused. The
/// message and refresh token are checked and discarded.
#[export]
pub fn abema_token_answer(
    status: i32,
    body: Option<String>,
    guest_id: String,
    now_ms: i64,
) -> Result<AbemaTokenAnswer, AbemaAccountError> {
    if !account_id(&guest_id) {
        return Err(Refused);
    }
    match status {
        400 => {
            let value = object(&body.ok_or(Refused)?, ANSWER_BYTES)?;
            let code = value.get("code");
            let pending = exact_keys(&value, &["code", "message"])
                && value.get("message").and_then(Strict::as_str).is_some()
                && (code.and_then(Strict::as_i64) == Some(16)
                    || code.and_then(Strict::as_str) == Some("AUTHORIZATION_PENDING"));
            if pending {
                Ok(AbemaTokenAnswer::Pending)
            } else {
                Err(Refused)
            }
        }
        200 => {
            let (token, id) = granted(&body.ok_or(Refused)?, &guest_id)?;
            abema_bearer_expiry_ms(token, id, now_ms)?;
            Ok(AbemaTokenAnswer::Granted)
        }
        _ => Err(Refused),
    }
}

/// A granted answer's bearer (secret); refused unless the 200 body has the
/// shape [`abema_token_answer`] grants.
#[export]
pub fn reveal_abema_token_bearer(
    body: String,
    guest_id: String,
) -> Result<String, AbemaAccountError> {
    granted(&body, &guest_id).map(|(token, _)| token)
}

/// A granted answer's user ID; refused unless the 200 body has the shape
/// [`abema_token_answer`] grants.
#[export]
pub fn reveal_abema_token_user_id(
    body: String,
    guest_id: String,
) -> Result<String, AbemaAccountError> {
    granted(&body, &guest_id).map(|(_, id)| id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_deadline_beyond_the_clock_is_refused() {
        let text = r#"{"guestId":"guest","guestBearer":"b","clientId":"guest","deviceCode":"c","tokenBody":"{\"client_id\":\"guest\",\"device_code\":\"c\",\"grant_type\":\"urn:ietf:params:oauth:grant-type:device_code\",\"device_type\":3}","verificationUri":"https://abema.tv/a","expiresIn":300}"#;
        assert_eq!(
            abema_account_challenge_deadline(text.to_owned(), 1000, 2000),
            Ok(301_000)
        );
        let late = i64::MAX - 1000;
        assert_eq!(
            abema_account_challenge_deadline(text.to_owned(), late, late),
            Err(Refused)
        );
    }
}
