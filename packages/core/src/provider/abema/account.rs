//! ABEMA's account answers, as Android's account flow
//! (`AbemaAccountAuthorization.kt`, `AbemaAccountTransport.kt`) and the
//! desktop sign-in window (`abema-account-policy.ts`) read them: the
//! bearer's unverified claims, the profile's user ID and whether an email is
//! registered.
//!
//! Bearers and user IDs come in as arguments and only the values a host
//! already keeps come out: an expiry, the playback device ID or the profile's
//! user ID, returned as plain strings and never placed in a record. The email
//! itself never leaves. Hosts make the requests and own storage, encryption
//! and logging, which never includes these values.

use crate::AbemaAccountFailure;
use crate::export;
use crate::provider::strict::{self, Bounds, Strict};
use crate::provider::text::{self, kotlin_space};

/// Why an account answer or bearer was refused.
#[export(error)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AbemaAccountError {
    /// Malformed, inconsistent or not the expected account.
    Refused,
    /// The bearer's `exp` is not after now, or is beyond the bound.
    Expired,
}

use AbemaAccountError::{Expired, Refused};

/// The longest account answer read (Android's and desktop's 64 KiB).
const RESPONSE_BYTES: usize = 65536;
/// The longest decoded bearer payload read.
const CLAIMS_BYTES: usize = 8192;
/// The largest `exp` (seconds) whose milliseconds JavaScript holds exactly.
const MAX_EXP_SECONDS: i64 = 9_007_199_254_740_991 / 1000;

/// Android's `AbemaAccountJson`: a strict JSON object of at most `limit`
/// UTF-8 bytes, nested at most 16 deep, with at most 4096 values, 1000
/// elements per array and every number within a double.
pub(super) fn object(text: &str, limit: usize) -> Result<Strict, AbemaAccountError> {
    if text.len() > limit {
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
    strict::parse_within(text, bounds)
        .ok()
        .filter(Strict::is_object)
        .ok_or(Refused)
}

/// `[A-Za-z0-9_-]{1,256}`.
pub(super) fn account_id(value: &str) -> bool {
    (1..=256).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// `min..=max` printable ASCII characters (0x21 to 0x7E).
pub(super) fn printable(value: &str, min: usize, max: usize) -> bool {
    (min..=max).contains(&value.len()) && value.bytes().all(|byte| (0x21..=0x7E).contains(&byte))
}

fn base64_url_digit(byte: u8) -> Option<u32> {
    match byte {
        b'A'..=b'Z' => Some(u32::from(byte - b'A')),
        b'a'..=b'z' => Some(u32::from(byte - b'a') + 26),
        b'0'..=b'9' => Some(u32::from(byte - b'0') + 52),
        b'-' => Some(62),
        b'_' => Some(63),
        _ => None,
    }
}

/// Unpadded base64url as Java's URL decoder reads it: a lone final
/// character is refused; unused low bits are ignored.
fn base64_url(part: &str) -> Option<Vec<u8>> {
    if part.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(part.len() * 3 / 4);
    for group in part.as_bytes().chunks(4) {
        let mut word = 0u32;
        for (position, byte) in group.iter().enumerate() {
            word |= base64_url_digit(*byte)? << (18 - 6 * position);
        }
        out.extend_from_slice(&word.to_be_bytes()[1..group.len()]);
    }
    Some(out)
}

/// The bearer's payload: three non-empty base64url parts, the middle one
/// strict UTF-8 JSON of at most 8192 bytes.
pub(super) fn claims(bearer: &str) -> Result<Strict, AbemaAccountError> {
    let parts: Vec<&str> = bearer.split('.').collect();
    let base64url = |part: &&str| {
        !part.is_empty()
            && part
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    };
    if parts.len() != 3 || !parts.iter().all(base64url) {
        return Err(Refused);
    }
    let payload = base64_url(parts[1]).ok_or(Refused)?;
    let text = String::from_utf8(payload).map_err(|_| Refused)?;
    object(&text, CLAIMS_BYTES)
}

/// The bearer's expiry in epoch milliseconds, from its unverified `exp`
/// claim, for the account `user_id` at wall time `now_ms` (Android's
/// `decodedAbemaGrant`). TLS issuance and an authenticated profile agreement
/// establish acceptance; the signature is not verified.
///
/// Refused: a bearer that is not 1 to 6144 printable ASCII characters in
/// three base64url parts, a malformed user ID, a negative clock, a payload
/// that is not a strict JSON object, a `sub` other than `user_id` or an
/// `exp` that is not an integer. Expired: `exp` is not positive, is beyond
/// what JavaScript holds exactly in milliseconds, or is not after now.
#[export]
pub fn abema_bearer_expiry_ms(
    bearer: String,
    user_id: String,
    now_ms: i64,
) -> Result<i64, AbemaAccountError> {
    if !printable(&bearer, 1, 6144) || !account_id(&user_id) || now_ms < 0 {
        return Err(Refused);
    }
    let claims = claims(&bearer)?;
    if claims.get("sub").and_then(Strict::as_str) != Some(user_id.as_str()) {
        return Err(Refused);
    }
    let exp = claims.get("exp").and_then(Strict::as_i64).ok_or(Refused)?;
    if exp <= 0 || exp > MAX_EXP_SECONDS || exp * 1000 <= now_ms {
        return Err(Expired);
    }
    Ok(exp * 1000)
}

/// The playback device ID ABEMA's web runtime takes from the bearer's `dev`
/// claim (Android's `abemaPlaybackDeviceId`): refused unless the bearer still
/// gives `expires_at_ms` (as [`abema_bearer_expiry_ms`]) and `dev` is 1 to
/// 256 printable ASCII characters.
#[export]
pub fn abema_bearer_device_id(
    bearer: String,
    user_id: String,
    expires_at_ms: i64,
    now_ms: i64,
) -> Result<String, AbemaAccountError> {
    let claims_of = bearer.clone();
    if abema_bearer_expiry_ms(bearer, user_id, now_ms)? != expires_at_ms {
        return Err(Refused);
    }
    let claims = claims(&claims_of)?;
    let device = claims.get("dev").and_then(Strict::as_str).ok_or(Refused)?;
    if !printable(device, 1, 256) {
        return Err(Refused);
    }
    Ok(device.to_owned())
}

/// Whether an account answer's `Content-Type` is JSON with at most a UTF-8
/// charset, as Android's account transport matches it:
/// `application/json(\s*;\s*charset\s*=\s*(UTF-8|"UTF-8"))?`, ASCII
/// case-insensitive, with Java's ASCII `\s`.
#[export]
pub fn abema_account_content_type(value: Option<String>) -> bool {
    fn space(rest: &str) -> &str {
        rest.trim_start_matches([' ', '\t', '\n', '\u{b}', '\u{c}', '\r'])
    }
    fn word<'a>(rest: &'a str, word: &str) -> Option<&'a str> {
        let head = rest.get(..word.len())?;
        head.eq_ignore_ascii_case(word).then(|| &rest[word.len()..])
    }
    let Some(value) = value else {
        return false;
    };
    let Some(rest) = word(&value, "application/json") else {
        return false;
    };
    if rest.is_empty() {
        return true;
    }
    let charset = (|| {
        let rest = space(rest).strip_prefix(';')?;
        let rest = word(space(rest), "charset")?;
        let rest = space(space(rest).strip_prefix('=')?);
        word(rest, "utf-8").or_else(|| word(rest, "\"utf-8\""))
    })();
    charset == Some("")
}

/// How the host reads a profile answer, by status: read the body only for
/// 200.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaProfileAnswer {
    Read,
    /// 401 or 403: the bearer is no longer accepted.
    Rejected,
    /// Any other status.
    Inconclusive,
}

/// A profile answer's status (Android's `AbemaAccountTransport.profile`).
#[export]
pub fn abema_profile_answer(status: i32) -> AbemaProfileAnswer {
    match status {
        200 => AbemaProfileAnswer::Read,
        401 | 403 => AbemaProfileAnswer::Rejected,
        _ => AbemaProfileAnswer::Inconclusive,
    }
}

/// A 200 profile body's `profile.userId` (Android's
/// `parseAbemaAccountProfile`); refused unless the body is a strict JSON
/// object of at most 64 KiB and the ID is `[A-Za-z0-9_-]{1,256}`. Other
/// fields are checked as JSON and ignored.
#[export]
pub fn abema_profile_user_id(body: String) -> Result<String, AbemaAccountError> {
    let root = object(&body, RESPONSE_BYTES)?;
    let profile = root.get("profile").filter(|value| value.is_object());
    let id = profile
        .and_then(|profile| profile.get("userId"))
        .and_then(Strict::as_str)
        .filter(|id| account_id(id))
        .ok_or(Refused)?;
    Ok(id.to_owned())
}

/// Whether the account has an email registered.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaEmailRegistration {
    Registered,
    Unregistered,
    /// 401 or 403.
    Rejected,
    Inconclusive,
}

/// An email registration answer (Android's
/// `AbemaAccountTransport.emailRegistration` and
/// `parseAbemaAccountEmailRegistration`). 401 or 403 is rejected, 404
/// unregistered and another status other than 200 inconclusive; a 200
/// without a body is refused. A 200 body must be a strict JSON object of at
/// most 64 KiB with an `email` field and only an optional boolean
/// `hasPassword` beside it: a `null` or empty email is unregistered; one of
/// at most 320 UTF-16 units without white space, control or format
/// characters is registered; anything else is inconclusive. The email itself
/// is not returned.
#[export]
pub fn abema_email_registration(
    status: i32,
    body: Option<String>,
) -> Result<AbemaEmailRegistration, AbemaAccountError> {
    use AbemaEmailRegistration::*;
    match status {
        200 => {}
        401 | 403 => return Ok(Rejected),
        404 => return Ok(Unregistered),
        _ => return Ok(Inconclusive),
    }
    let body = body.ok_or(Refused)?;
    let Ok(root) = object(&body, RESPONSE_BYTES) else {
        return Ok(Inconclusive);
    };
    let keys = root.keys();
    let has_password = root.get("hasPassword");
    if !keys.contains(&"email")
        || keys
            .iter()
            .any(|key| *key != "email" && *key != "hasPassword")
        || has_password.is_some_and(|value| !matches!(value, Strict::Bool(_)))
    {
        return Ok(Inconclusive);
    }
    Ok(match root.get("email") {
        Some(Strict::Null) => Unregistered,
        Some(Strict::String(email)) if email.is_empty() => Unregistered,
        Some(Strict::String(email))
            if text::utf16_len(email) <= 320
                && text::plain(email)
                && !email.chars().any(kotlin_space) =>
        {
            Registered
        }
        _ => Inconclusive,
    })
}

/// A value an ABEMA account flow holds, by kind.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaAccountValue {
    /// A user ID (the account's or the guest's): 1 to 256 of
    /// `[A-Za-z0-9_-]`.
    UserId,
    /// A saved account's bearer: 1 to 6144 printable ASCII characters.
    Bearer,
    /// A guest's bearer: 1 to 8192 printable ASCII characters.
    GuestBearer,
    /// A device authorization's device code: 1 to 2048 printable ASCII
    /// characters.
    DeviceCode,
}

/// Whether `value` is well formed as `kind` (Android's `accountId`,
/// `accountToken` and the guest-bearer and device-code checks in
/// `AbemaAccountAuthorization.kt` and `AbemaAccountTransport.kt`).
#[export]
pub fn abema_account_value_valid(kind: AbemaAccountValue, value: String) -> bool {
    match kind {
        AbemaAccountValue::UserId => account_id(&value),
        AbemaAccountValue::Bearer => printable(&value, 1, 6144),
        AbemaAccountValue::GuestBearer => printable(&value, 1, 8192),
        AbemaAccountValue::DeviceCode => printable(&value, 1, 2048),
    }
}

/// The byte limits on an ABEMA account request and its answer.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaAccountBytes {
    /// The longest answer body read.
    pub response_bytes: i32,
    /// The longest request body sent (the device token's).
    pub request_bytes: i32,
}

/// The byte limits on an ABEMA account request and its answer: 64 KiB read,
/// 8 KiB sent (Android's `AbemaAccountTransport.kt`).
#[export]
pub fn abema_account_bytes() -> AbemaAccountBytes {
    AbemaAccountBytes {
        response_bytes: RESPONSE_BYTES as i32,
        request_bytes: 8192,
    }
}

/// A profile answer as the host read it: the profile's user ID for a 200
/// ([`abema_profile_user_id`]), or what its status means
/// ([`abema_profile_answer`]).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum AbemaAccountProfile {
    Identity { user_id: String },
    Rejected,
    Inconclusive,
}

/// How one step of an account check ended: the profile, then the email
/// registration.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaAccountCheck {
    /// The step passed.
    Verified,
    /// The profile answered 401 or 403.
    ProfileRejected,
    /// The profile answered another status.
    ProfileInconclusive,
    /// The profile names another account, or the guest's own.
    IdentityMismatch,
    EmailUnregistered,
    /// The email registration answered 401 or 403.
    EmailRejected,
    EmailInconclusive,
}

/// The profile step: it must name `user_id`, and not `guest_id` when the
/// check also holds a guest (Android's `AbemaAccountConnectionController`,
/// `AbemaAccountAccessOwner`, `AbemaAccountRenewalOperation` and
/// `AbemaCollectionAccountBinding`).
#[export]
pub fn abema_account_profile_check(
    profile: AbemaAccountProfile,
    user_id: String,
    guest_id: Option<String>,
) -> AbemaAccountCheck {
    match profile {
        AbemaAccountProfile::Rejected => AbemaAccountCheck::ProfileRejected,
        AbemaAccountProfile::Inconclusive => AbemaAccountCheck::ProfileInconclusive,
        AbemaAccountProfile::Identity { user_id: named }
            if named == user_id && guest_id.as_deref() != Some(named.as_str()) =>
        {
            AbemaAccountCheck::Verified
        }
        AbemaAccountProfile::Identity { .. } => AbemaAccountCheck::IdentityMismatch,
    }
}

/// The email step: the account must have an email registered.
#[export]
pub fn abema_account_email_check(registration: AbemaEmailRegistration) -> AbemaAccountCheck {
    match registration {
        AbemaEmailRegistration::Registered => AbemaAccountCheck::Verified,
        AbemaEmailRegistration::Unregistered => AbemaAccountCheck::EmailUnregistered,
        AbemaEmailRegistration::Rejected => AbemaAccountCheck::EmailRejected,
        AbemaEmailRegistration::Inconclusive => AbemaAccountCheck::EmailInconclusive,
    }
}

/// How a failed check step fails the account action, or `None` when it
/// passed: an inconclusive answer is temporary when `inconclusive_temporary`
/// (checking a saved account, or a sign-in that renews it), otherwise
/// refused, as every other failed step is (a sign-in of a new grant).
#[export]
pub fn abema_account_check_failure(
    check: AbemaAccountCheck,
    inconclusive_temporary: bool,
) -> Option<AbemaAccountFailure> {
    use AbemaAccountCheck::*;
    match check {
        Verified => None,
        ProfileInconclusive | EmailInconclusive if inconclusive_temporary => {
            Some(AbemaAccountFailure::Temporary)
        }
        _ => Some(AbemaAccountFailure::Refused),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_url_reads_like_java() {
        assert_eq!(base64_url("QQ"), Some(b"A".to_vec()));
        assert_eq!(base64_url("QR"), Some(b"A".to_vec()));
        assert_eq!(base64_url("QUI"), Some(b"AB".to_vec()));
        assert_eq!(base64_url("QUJD"), Some(b"ABC".to_vec()));
        assert_eq!(base64_url("Q"), None);
        assert_eq!(base64_url("QQ=="), None);
    }
}
