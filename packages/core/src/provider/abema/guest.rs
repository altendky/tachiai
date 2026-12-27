//! The answers Android's isolated ABEMA metadata runtime reads for a guest
//! and its device authorization (`metadata-runtime.js` before #1300): the
//! guest login, the guest's own profile, the device-authorization challenge
//! and a device-token refusal, with the request bodies the page builds from
//! ABEMA's own models.
//!
//! The page fetches each answer and Kotlin hands its body here (the user's
//! 2026-12-08 decision on #1300). The rules are the page's, which differ in
//! places from the account flow's in `account.rs` and `authorization.rs`:
//! the profile tolerates an unpaired surrogate escape as JavaScript's
//! `JSON.parse` does, and the verification page follows what Chromium's
//! `URL` keeps unchanged rather than `java.net.URI`.
//!
//! As in `account.rs`, secrets go out only as plain strings returned by a
//! `reveal_*` function, one field per call; each call checks the whole body
//! again. A device-token success body is opened only by the TV sign-in
//! (#1989, [`reveal_abema_device_token_value`]), never by the page.

use super::AbemaAccountError::{self, Refused};
use super::account::{account_id, object, printable};
use super::authorization::exact_keys;
use crate::export;
use crate::provider::strict::{self, Bounds, Strict};
use crate::provider::text;
use crate::provider::url::{escaped_within, percent_decoded};

/// The longest answer read: the page's 64 KiB.
const ANSWER_BYTES: usize = 65536;
/// The longest device-authorization request body.
const CHALLENGE_BODY_BYTES: usize = 1024;
/// The longest challenge lifetime, in seconds.
const MAX_CHALLENGE_SECONDS: f64 = 3600.0;
/// JavaScript's `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

fn string<'a>(value: &'a Strict, key: &str) -> Result<&'a str, AbemaAccountError> {
    value.get(key).and_then(Strict::as_str).ok_or(Refused)
}

/// A number JavaScript's `Number.isSafeInteger` accepts once `JSON.parse`
/// has read it (`3e2` and `300.0` are 300).
fn safe_integer(value: &Strict) -> Option<f64> {
    let Strict::Number(text) = value else {
        return None;
    };
    let number = text.parse::<f64>().ok()?;
    (number.is_finite() && number.fract() == 0.0 && number.abs() <= MAX_SAFE_INTEGER)
        .then_some(number)
}

// The guest login.

/// A field of the guest login's answer.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaGuestField {
    UserId,
    /// Secret: the guest's bearer.
    AccessToken,
}

/// The guest login's answer, checked.
fn guest(body: &str) -> Result<Strict, AbemaAccountError> {
    let value = object(body, ANSWER_BYTES)?;
    let Strict::Object(fields) = &value else {
        return Err(Refused);
    };
    let flat = fields.iter().all(|(key, item)| {
        matches!(key.as_str(), "user_id" | "access_token" | "refresh_token")
            && item.as_str().is_some()
    });
    let refresh = value.get("refresh_token").and_then(Strict::as_str);
    let valid = flat
        && account_id(string(&value, "user_id")?)
        && printable(string(&value, "access_token")?, 1, 8192)
        && refresh.is_none_or(|token| printable(token, 0, 8192));
    if !valid {
        return Err(Refused);
    }
    Ok(value)
}

/// One field of the guest login's answer (the page's `parseGuestText`): a
/// flat JSON object of at most 64 KiB whose fields are only `user_id` (an
/// account ID), `access_token` (1 to 8192 printable ASCII characters) and an
/// optional `refresh_token` (at most 8192 printable ASCII characters), each
/// a string and each once, also when a key is escaped. Anything else is
/// refused; the refresh token is checked and discarded.
#[export]
pub fn reveal_abema_guest_value(
    body: String,
    field: AbemaGuestField,
) -> Result<String, AbemaAccountError> {
    let value = guest(&body)?;
    let key = match field {
        AbemaGuestField::UserId => "user_id",
        AbemaGuestField::AccessToken => "access_token",
    };
    string(&value, key).map(str::to_owned)
}

// The guest's profile.

/// The guest profile's `profile.userId` (the page's `parseProfileText`):
/// refused unless the body is JSON of at most 64 KiB, nested at most 16
/// deep, with at most 4096 values, 1000 elements per array, finite numbers
/// and no repeated key, whose `profile` is an object with a `userId` of
/// `[A-Za-z0-9_-]{1,256}`. Unlike [`super::abema_profile_user_id`], an
/// unpaired surrogate escape elsewhere is read as `JSON.parse` reads it.
/// The host compares the ID with the guest's own.
#[export]
pub fn abema_guest_profile_user_id(body: String) -> Result<String, AbemaAccountError> {
    if body.len() > ANSWER_BYTES {
        return Err(Refused);
    }
    let bounds = Bounds {
        depth: 16,
        values: 4096,
        items: 1000,
        finite: true,
        string_units: usize::MAX,
        number_chars: usize::MAX,
    };
    let root = strict::parse_unpaired(&body, bounds).map_err(|_| Refused)?;
    let id = root
        .get("profile")
        .filter(|profile| profile.is_object())
        .and_then(|profile| profile.get("userId"))
        .and_then(Strict::as_str)
        .filter(|id| account_id(id))
        .ok_or(Refused)?;
    Ok(id.to_owned())
}

// The device-authorization request and challenge.

/// Whether the page's device-authorization request body, serialized from
/// ABEMA's own model, is exactly `{"client_id": client_id}`: a JSON object
/// of at most 1 KiB with that one string field.
#[export]
pub fn abema_challenge_body_valid(body: String, client_id: String) -> bool {
    object(&body, CHALLENGE_BODY_BYTES).is_ok_and(|value| {
        exact_keys(&value, &["client_id"])
            && value.get("client_id").and_then(Strict::as_str) == Some(client_id.as_str())
    })
}

/// Characters Chromium's `URL` escapes in a path.
fn path_escaped(byte: u8) -> bool {
    b"\"<>^`{|}".contains(&byte)
}

/// Characters Chromium's `URL` escapes in an `https` query.
fn query_escaped(byte: u8) -> bool {
    b"\"'<>".contains(&byte)
}

/// A `.` or `..` path segment as a URL parser reads one, `%2e` included.
fn dot_segment(segment: &str) -> bool {
    let lower = segment.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "." | ".." | "%2e" | ".%2e" | "%2e." | "%2e%2e"
    )
}

/// Whether a challenge's verification URI passes the page's rule
/// (`validChallengeUri`): 1 to 2048 printable ASCII characters without `#`
/// or `\`, every `%` escape valid and the whole text, decoded as
/// `decodeURIComponent` does, UTF-8 without control or format characters or
/// `\`; and Chromium's `URL` keeps it unchanged with the origin
/// `https://abema.tv`: `https://abema.tv/` exactly (no user, port or other
/// spelling), no `"<>^`{|}` in the path, no `.` or `..` segment (`%2e`
/// included), and no `"'<>` in the query. Repeated `/` stay. Nothing
/// fetches, opens or exports this URI.
#[export]
pub fn abema_challenge_uri_valid(text: String) -> bool {
    challenge_uri(&text)
}

fn challenge_uri(text: &str) -> bool {
    let printable = text
        .bytes()
        .all(|byte| (0x21..=0x7E).contains(&byte) && byte != b'#' && byte != b'\\');
    if !(1..=2048).contains(&text.len()) || !printable || !escaped_within(text, |_| true) {
        return false;
    }
    let Some(decoded) = percent_decoded(text) else {
        return false;
    };
    if decoded
        .chars()
        .any(|character| character.is_control() || text::is_format(character) || character == '\\')
    {
        return false;
    }
    let Some(rest) = text.strip_prefix("https://abema.tv/") else {
        return false;
    };
    let (path, query) = rest.split_once('?').unwrap_or((rest, ""));
    !path.bytes().any(path_escaped)
        && !query.bytes().any(query_escaped)
        && !path.split('/').any(dot_segment)
}

/// A field of a device-authorization challenge.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaDeviceChallengeField {
    /// Secret.
    DeviceCode,
    /// The complete verification URI, shown to the user.
    VerificationUri,
    /// The code shown beside the QR code, for the user to confirm in
    /// ABEMA's phone app.
    UserCode,
}

/// The challenge's lifetime in seconds and the object holding its fields.
fn challenge(body: &str) -> Result<(i64, Strict), AbemaAccountError> {
    let value = object(body, ANSWER_BYTES)?;
    let keys = [
        "device_code",
        "user_code",
        "verification_uri",
        "verification_uri_complete",
        "expires_in",
    ];
    if !exact_keys(&value, &keys) {
        return Err(Refused);
    }
    let expires = value
        .get("expires_in")
        .and_then(safe_integer)
        .filter(|seconds| (1.0..=MAX_CHALLENGE_SECONDS).contains(seconds))
        .ok_or(Refused)?;
    let valid = printable(string(&value, "device_code")?, 1, 2048)
        && printable(string(&value, "user_code")?, 1, 64)
        && challenge_uri(string(&value, "verification_uri")?)
        && challenge_uri(string(&value, "verification_uri_complete")?);
    if !valid {
        return Err(Refused);
    }
    // Within 1 to 3600 and whole, so exact.
    Ok((expires as i64, value))
}

/// A device-authorization challenge's lifetime in seconds (the page's
/// `parseChallengeText`). The answer is a JSON object of at most 64 KiB
/// (16 deep, 4096 values, 1000 elements per array, finite numbers, no
/// repeated key or unpaired surrogate escape) with exactly `device_code` (1
/// to 2048 printable ASCII characters), `user_code` (1 to 64),
/// `verification_uri` and `verification_uri_complete` (each passing
/// [`abema_challenge_uri_valid`]) and `expires_in`, a whole number of 1 to
/// 3600 as JavaScript reads one (`3e2` is 300). Anything else is refused.
#[export]
pub fn abema_device_challenge_expires_in(body: String) -> Result<i64, AbemaAccountError> {
    challenge(&body).map(|(seconds, _)| seconds)
}

/// One field of a challenge [`abema_device_challenge_expires_in`] accepts:
/// the device code, the complete verification URI or the user code.
#[export]
pub fn reveal_abema_device_challenge_value(
    body: String,
    field: AbemaDeviceChallengeField,
) -> Result<String, AbemaAccountError> {
    let (_, value) = challenge(&body)?;
    let key = match field {
        AbemaDeviceChallengeField::DeviceCode => "device_code",
        AbemaDeviceChallengeField::VerificationUri => "verification_uri_complete",
        AbemaDeviceChallengeField::UserCode => "user_code",
    };
    string(&value, key).map(str::to_owned)
}

// The device-token grant.

/// A field of a granted device token's answer.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaDeviceTokenField {
    /// Secret: the account's bearer.
    AccessToken,
    /// The account's user ID.
    UserId,
}

/// One field of a granted device token's answer (#1989). Read from ABEMA's
/// web bundles and unverified until a real sign-in: a JSON object of at most
/// 64 KiB (as the challenge) with `access_token` (1 to 6144 printable ASCII
/// characters) and `user_id` (an account ID), and optionally
/// `refresh_token` (1 to 8192 printable ASCII characters), `token_type`
/// (`Bearer` in any case) and `expires_in` (a whole number of seconds,
/// read as JavaScript reads one). Anything else is refused. The refresh
/// token is checked but never revealed.
#[export]
pub fn reveal_abema_device_token_value(
    body: String,
    field: AbemaDeviceTokenField,
) -> Result<String, AbemaAccountError> {
    let value = object(&body, ANSWER_BYTES)?;
    let optional = ["refresh_token", "token_type", "expires_in"];
    let known = value
        .keys()
        .iter()
        .all(|key| ["access_token", "user_id"].contains(key) || optional.contains(key));
    let access = string(&value, "access_token")?;
    let user = string(&value, "user_id")?;
    let refresh = value
        .get("refresh_token")
        .is_none_or(|item| item.as_str().is_some_and(|text| printable(text, 1, 8192)));
    let kind = value.get("token_type").is_none_or(|item| {
        item.as_str()
            .is_some_and(|text| text.eq_ignore_ascii_case("bearer"))
    });
    let lifetime = value
        .get("expires_in")
        .is_none_or(|item| safe_integer(item).is_some());
    if !(known && printable(access, 1, 6144) && account_id(user) && refresh && kind && lifetime) {
        return Err(Refused);
    }
    Ok(match field {
        AbemaDeviceTokenField::AccessToken => access,
        AbemaDeviceTokenField::UserId => user,
    }
    .to_owned())
}

// The device-token refusal.

/// What a device-token refusal body shows, in closed words only: its
/// `schema` (`MALFORMED`, `OVERSIZED`, `UNVERIFIED`, `EMPTY` or the `FLAT_`
/// field set), its `code` and its `reason` (a reviewed word, `ABSENT`,
/// `UNRECOGNIZED` or `UNVERIFIED`). No provider text is returned.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaDeviceTokenRefusal {
    pub schema: String,
    pub code: String,
    pub reason: String,
}

/// The observed recovery codes, by number. An allowlist for observation
/// only: it does not establish device-token pending or terminal semantics.
const TOKEN_CODES: &[&str] = &[
    "UNSPECIFIED",
    "NOT_FOUND",
    "CONFLICT",
    "INVALID_ARGUMENT",
    "DATABASE",
    "UNEXPECTED",
    "EXPIRED",
    "ALREADY_EXIST",
    "FORBIDDEN",
    "ALREADY_HAS_AUTHORITY",
    "UNAUTHORIZED",
    "INTERNAL",
    "DEVICE_AUTHORIZATION_EXPIRED",
    "SYNC_CODE_FLOW_EXPIRED",
    "RESOURCE_EXHAUSTED",
    "TOKEN_REVOKED",
    "AUTHORIZATION_PENDING",
];
/// The observed error reasons, by number.
const TOKEN_REASONS: &[&str] = &[
    "ERROR_REASON_UNSPECIFIED",
    "ERROR_REASON_ACCOUNT_DELETED",
    "ERROR_REASON_LOGGED_OUT",
];

fn refusal(schema: &str, code: &str, reason: &str) -> AbemaDeviceTokenRefusal {
    AbemaDeviceTokenRefusal {
        schema: schema.to_owned(),
        code: code.to_owned(),
        reason: reason.to_owned(),
    }
}

/// A code or reason: a listed word exactly, or a safe integer naming one.
fn vocabulary(value: &Strict, words: &[&str]) -> String {
    let word = match value {
        Strict::String(word) => words.iter().find(|listed| *listed == word),
        _ => safe_integer(value)
            .filter(|number| *number >= 0.0)
            .and_then(|number| words.get(number as usize)),
    };
    word.map_or("UNRECOGNIZED", |word| word).to_owned()
}

/// A device-token refusal body read (the page's `observeTokenRefusal`):
/// malformed unless strict JSON of at most 64 KiB (16 deep, 4096 values,
/// 1000 elements per array, finite numbers, no repeated key or unpaired
/// surrogate escape; a longer body is oversized). Unverified unless an
/// object whose fields are only `code` and `reason` (each a string or a
/// safe integer) and `message` (a string). Otherwise its schema names the
/// fields present (`EMPTY` for none) and each of `code` and `reason` is
/// `ABSENT`, the listed word it names exactly or by index, or
/// `UNRECOGNIZED`. The message is never interpreted.
#[export]
pub fn abema_device_token_refusal(body: String) -> AbemaDeviceTokenRefusal {
    const UNVERIFIED: &str = "UNVERIFIED";
    if body.len() > ANSWER_BYTES {
        return refusal("OVERSIZED", UNVERIFIED, UNVERIFIED);
    }
    let bounds = Bounds {
        depth: 16,
        values: 4096,
        items: 1000,
        finite: true,
        string_units: usize::MAX,
        number_chars: usize::MAX,
    };
    let Ok(value) = strict::parse_within(&body, bounds) else {
        return refusal("MALFORMED", UNVERIFIED, UNVERIFIED);
    };
    let Strict::Object(fields) = &value else {
        return refusal(UNVERIFIED, UNVERIFIED, UNVERIFIED);
    };
    let typed = fields.iter().all(|(key, item)| match key.as_str() {
        "message" => item.as_str().is_some(),
        "code" | "reason" => item.as_str().is_some() || safe_integer(item).is_some(),
        _ => false,
    });
    if !typed {
        return refusal(UNVERIFIED, UNVERIFIED, UNVERIFIED);
    }
    let present: Vec<&str> = ["code", "message", "reason"]
        .into_iter()
        .filter(|key| value.get(key).is_some())
        .collect();
    let schema = if present.is_empty() {
        "EMPTY".to_owned()
    } else {
        format!("FLAT_{}", present.join("_").to_ascii_uppercase())
    };
    let word = |key: &str, words: &[&str]| {
        value
            .get(key)
            .map_or_else(|| "ABSENT".to_owned(), |item| vocabulary(item, words))
    };
    AbemaDeviceTokenRefusal {
        schema,
        code: word("code", TOKEN_CODES),
        reason: word("reason", TOKEN_REASONS),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_whole_number_reads_as_javascript_reads_it() {
        let number = |text: &str| safe_integer(&Strict::Number(text.to_owned()));
        assert_eq!(number("300"), Some(300.0));
        assert_eq!(number("3e2"), Some(300.0));
        assert_eq!(number("300.0"), Some(300.0));
        assert_eq!(number("-0"), Some(0.0));
        assert_eq!(number("1.5"), None);
        assert_eq!(number("9007199254740992"), None);
    }
}
