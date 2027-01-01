//! ABEMA's TV sign-in session (#1989): whether an approved device-token
//! answer is a grant the TV keeps, the `user_session` cookie it keeps with
//! the saved account, and the bearer renewal that cookie allows, as ABEMA's
//! web client renews (`POST /api/auth/accessToken` with the bearer's device
//! ID and the cookie, without a bearer).
//!
//! Three runs on 2026-12-26 (#1989) showed the approved answer's fields
//! (`access_token`, `token_type`, `user_id`; no refresh token and no
//! `expires_in`), a bearer under a day long naming the guest's device, the
//! `user_session` cookie the answer sets and a renewal returning a new bearer
//! for the same account and device while setting `user_session` again.
//!
//! The host sends the requests and keeps the bearers, cookie and device ID in
//! protected storage (the user's 2026-12-26 decision: the cookie stays with
//! the saved account on that TV and is sent only on renewal). Only the
//! `reveal_*` functions return secrets; nothing here logs them.

use super::AbemaAccountError::{self, Expired, Refused};
use super::account::{
    abema_bearer_device_id, abema_bearer_expiry_ms, account_id, claims, object, printable,
};
use super::guest::AbemaDeviceTokenField;
use crate::AbemaAccountFailure;
use crate::export;
use crate::provider::strict::Strict;

/// ABEMA's bearer renewal.
pub(super) const RENEWAL_URL: &str = "https://abema.tv/api/auth/accessToken";
const RENEWAL_PATH: &str = "/api/auth/accessToken";
/// The default cookie path (RFC 6265 section 5.1.4) of the device-token
/// answer (`/api/auth/oauth/device/token`) and of the renewal's.
pub(super) const TOKEN_DEFAULT_PATH: &str = "/api/auth/oauth/device";
const RENEWAL_DEFAULT_PATH: &str = "/api/auth";
/// The default cookie path of the one-time password sign-in's answer
/// (`/api/auth/login/oneTimePassword`, #2040).
const ONE_TIME_PASSWORD_DEFAULT_PATH: &str = "/api/auth/login";
/// The most `Set-Cookie` headers and bytes of each that are read.
pub(super) const MAX_COOKIES: usize = 32;
pub(super) const COOKIE_BYTES: usize = 8192;
/// The session cookie's name and the longest value kept.
const SESSION_COOKIE: &str = "user_session";
const SESSION_VALUE_BYTES: usize = 2048;
/// The longest answer read.
const ANSWER_BYTES: usize = 65536;

/// RFC 6265 section 5.1.4's path-match of the renewal path.
pub(super) fn path_matches(path: &str) -> bool {
    RENEWAL_PATH == path
        || RENEWAL_PATH.starts_with(path)
            && (path.ends_with('/') || RENEWAL_PATH[path.len()..].starts_with('/'))
}

/// RFC 6265's `cookie-octet`: printable ASCII without `"`, `,`, `;` or `\`.
fn cookie_octet(byte: u8) -> bool {
    matches!(byte, 0x21 | 0x23..=0x2B | 0x2D..=0x3A | 0x3C..=0x5B | 0x5D..=0x7E)
}

/// Whether `value` is a `user_session` cookie value a saved account keeps:
/// 1 to 2048 RFC 6265 cookie-octets (printable ASCII without `"`, `,`, `;`,
/// `\` or space).
pub fn abema_session_cookie_value_valid(value: &str) -> bool {
    (1..=SESSION_VALUE_BYTES).contains(&value.len()) && value.bytes().all(cookie_octet)
}

/// Whether `cookie` is the `Cookie` pair a saved account keeps: exactly
/// `user_session=<value>` with a value [`abema_session_cookie_value_valid`]
/// accepts.
pub fn abema_session_cookie_valid(cookie: &str) -> bool {
    cookie
        .strip_prefix(SESSION_COOKIE)
        .and_then(|rest| rest.strip_prefix('='))
        .is_some_and(abema_session_cookie_value_valid)
}

/// Whether `value` is a device ID a saved account keeps: 1 to 256 printable
/// ASCII characters without `"` or `\`, so the renewal's JSON body needs no
/// escaping.
pub fn abema_session_device_id_valid(value: &str) -> bool {
    printable(value, 1, 256) && !value.contains(['"', '\\'])
}

/// Whether an approved device-token answer is a grant the TV keeps, and how
/// the sign-in fails otherwise.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaDeviceGrantCheck {
    pub accepted: bool,
    /// `None` exactly when accepted.
    pub failure: Option<AbemaAccountFailure>,
}

/// The `dev` claim of a bearer whose `sub` is `user_id`, its expiry unread.
fn named_device(bearer: &str, user_id: &str) -> Option<String> {
    if !printable(bearer, 1, 8192) || !account_id(user_id) {
        return None;
    }
    let claims = claims(bearer).ok()?;
    if claims.get("sub").and_then(Strict::as_str) != Some(user_id) {
        return None;
    }
    claims
        .get("dev")
        .and_then(Strict::as_str)
        .filter(|device| abema_session_device_id_valid(device))
        .map(str::to_owned)
}

/// An approved answer's user ID, bearer, expiry and the bearer's device ID:
/// read by [`super::reveal_abema_device_token_value`]'s rules, not the guest's
/// account, an expiry still ahead and a device ID a saved account keeps.
fn grant(
    body: &str,
    guest_id: &str,
    now_ms: i64,
) -> Result<(String, String, String), AbemaAccountError> {
    let field = |field| super::reveal_abema_device_token_value(body.to_owned(), field);
    let user = field(AbemaDeviceTokenField::UserId)?;
    let bearer = field(AbemaDeviceTokenField::AccessToken)?;
    if !account_id(guest_id) || user == guest_id {
        return Err(Refused);
    }
    let expires = abema_bearer_expiry_ms(bearer.clone(), user.clone(), now_ms)?;
    let device = abema_bearer_device_id(bearer.clone(), user.clone(), expires, now_ms)?;
    if !abema_session_device_id_valid(&device) {
        return Err(Refused);
    }
    Ok((user, bearer, device))
}

/// Whether a 200 device-token answer `body` for the guest `guest_id`, whose
/// bearer is `guest_bearer`, is a grant the TV keeps at wall time `now_ms`:
/// its fields as [`super::reveal_abema_device_token_value`] reads them, not
/// the guest's account, its bearer naming the account with an expiry still
/// ahead ([`super::abema_bearer_expiry_ms`]), and its `dev` claim a device ID
/// a saved account keeps and the same as the guest bearer's (whose `sub` must
/// be `guest_id`; its expiry is not read). An expired bearer fails as
/// expired; anything else as refused.
#[export]
pub fn abema_device_grant_check(
    body: String,
    guest_id: String,
    guest_bearer: String,
    now_ms: i64,
) -> AbemaDeviceGrantCheck {
    let failure = match grant(&body, &guest_id, now_ms) {
        Ok((_, _, device))
            if named_device(&guest_bearer, &guest_id).as_deref() == Some(device.as_str()) =>
        {
            None
        }
        Ok(_) | Err(Refused) => Some(AbemaAccountFailure::Refused),
        Err(Expired) => Some(AbemaAccountFailure::Expired),
    };
    AbemaDeviceGrantCheck {
        accepted: failure.is_none(),
        failure,
    }
}

/// Whether a TV sign-in keeps an approved device-token answer (#1989): the
/// grant as [`abema_device_grant_check`] accepts it, and a `user_session`
/// cookie its `Set-Cookie` headers set
/// ([`reveal_abema_device_session_cookie`] for the token answer, with no
/// previous cookie). Without that cookie the account could not be renewed,
/// so the sign-in is refused and nothing is saved. A refused or expired grant
/// fails as [`abema_device_grant_check`] says, whatever the cookies.
#[export]
pub fn abema_device_sign_in_grant_check(
    body: String,
    set_cookie: Vec<String>,
    guest_id: String,
    guest_bearer: String,
    now_ms: i64,
) -> AbemaDeviceGrantCheck {
    session_grant_check(
        AbemaDeviceSessionAnswer::Token,
        body,
        set_cookie,
        guest_id,
        guest_bearer,
        now_ms,
    )
}

/// [`abema_device_sign_in_grant_check`] for the sign-in answer `answer`,
/// whose request's path decides a cookie's default path: also the ID and
/// one-time password sign-in's (#2040), whose 200 answer has the device
/// token's fields.
pub(super) fn session_grant_check(
    answer: AbemaDeviceSessionAnswer,
    body: String,
    set_cookie: Vec<String>,
    guest_id: String,
    guest_bearer: String,
    now_ms: i64,
) -> AbemaDeviceGrantCheck {
    let check = abema_device_grant_check(body, guest_id, guest_bearer, now_ms);
    if !check.accepted {
        return check;
    }
    if reveal_abema_device_session_cookie(answer, set_cookie, None).is_none() {
        return AbemaDeviceGrantCheck {
            accepted: false,
            failure: Some(AbemaAccountFailure::Refused),
        };
    }
    check
}

/// The device ID (secret) the bearer of a 200 device-token answer names,
/// for the saved account's device session: the answer checked as
/// [`abema_device_grant_check`] checks it, without the guest's bearer.
#[export]
pub fn reveal_abema_device_grant_device_id(
    body: String,
    guest_id: String,
    now_ms: i64,
) -> Result<String, AbemaAccountError> {
    grant(&body, &guest_id, now_ms).map(|(_, _, device)| device)
}

/// Which answer set the cookies: its request's path decides a cookie's
/// default path.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaDeviceSessionAnswer {
    /// The approved device-token answer (`/api/auth/oauth/device/token`).
    Token,
    /// A renewal's answer (`/api/auth/accessToken`).
    Renewal,
    /// The one-time password sign-in's answer
    /// (`/api/auth/login/oneTimePassword`, #2040).
    OneTimePassword,
}

/// The default path (RFC 6265 section 5.1.4) of a cookie `answer` sets
/// without a `Path` of its own: the directory of its request's path.
pub(super) fn default_path(answer: AbemaDeviceSessionAnswer) -> &'static str {
    match answer {
        AbemaDeviceSessionAnswer::Token => TOKEN_DEFAULT_PATH,
        AbemaDeviceSessionAnswer::Renewal => RENEWAL_DEFAULT_PATH,
        AbemaDeviceSessionAnswer::OneTimePassword => ONE_TIME_PASSWORD_DEFAULT_PATH,
    }
}

/// What one `Set-Cookie` header does to the session cookie: `None` when it
/// is not a `user_session` cookie that applies to the renewal, else
/// `Some(None)` when it expires it and `Some(Some(pair))` when it sets it.
fn session_cookie(header: &str, default_path: &str) -> Option<Option<String>> {
    let mut parts = header.split(';');
    let (name, value) = parts.next()?.split_once('=')?;
    let (name, value) = (name.trim(), value.trim());
    // An empty value is how a server deletes a cookie; it expires the saved one.
    if name != SESSION_COOKIE || !value.is_empty() && !abema_session_cookie_value_valid(value) {
        return None;
    }
    let mut domain = None;
    let mut path = None;
    let mut expired = false;
    for part in parts {
        let (key, attribute) = part.split_once('=').unwrap_or((part, ""));
        let attribute = attribute.trim();
        match key.trim().to_ascii_lowercase().as_str() {
            // An empty `Domain` is ignored (RFC 6265 section 5.2.3).
            "domain" if !attribute.is_empty() => domain = Some(attribute),
            "path" => path = Some(attribute),
            // RFC 6265 section 5.2.2: a valid delta of zero or less expires
            // the cookie; anything else is ignored.
            "max-age" => {
                let digits = attribute.strip_prefix('-').unwrap_or(attribute);
                if !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit()) {
                    expired = attribute.starts_with('-') || digits.bytes().all(|byte| byte == b'0');
                }
            }
            _ => {}
        }
    }
    // Host-only, or a domain `abema.tv` matches (RFC 6265 section 5.1.3).
    let domain = domain.is_none_or(|domain| {
        domain
            .strip_prefix('.')
            .unwrap_or(domain)
            .eq_ignore_ascii_case("abema.tv")
    });
    let path = path
        .filter(|path| path.starts_with('/'))
        .unwrap_or(default_path);
    if !domain || !path_matches(path) {
        return None;
    }
    Some((!expired && !value.is_empty()).then(|| format!("{SESSION_COOKIE}={value}")))
}

/// The saved account's session cookie (secret) after an answer's `Set-Cookie`
/// headers: the last `user_session` cookie in them that applies to `abema.tv`
/// and the renewal path (RFC 6265 domain and path matching; a missing or
/// relative `Path` defaults to the directory of the `answer`'s request), as
/// `user_session=<value>`. `previous` stays when they set none; `None` when
/// the last one deletes it (an empty value, or `Max-Age` of zero or less;
/// `Expires` is not read). Any other value must be 1 to 2048 RFC 6265
/// cookie-octets; other headers are ignored, as are headers past the first 32 and any longer than 8 KiB.
/// A `previous` that is not such a cookie counts as none.
#[export]
pub fn reveal_abema_device_session_cookie(
    answer: AbemaDeviceSessionAnswer,
    set_cookie: Vec<String>,
    previous: Option<String>,
) -> Option<String> {
    let default_path = default_path(answer);
    set_cookie
        .iter()
        .take(MAX_COOKIES)
        .filter(|header| header.len() <= COOKIE_BYTES)
        .filter_map(|header| session_cookie(header, default_path))
        .fold(
            previous.filter(|cookie| abema_session_cookie_valid(cookie)),
            |_, next| next,
        )
}

/// RFC 7230's `tchar`: the characters of a cookie's name.
fn token_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&byte)
}

/// Whether `rest` begins another cookie: optional spaces, then a name of
/// token characters and `=`.
fn starts_cookie(rest: &str) -> bool {
    let rest = rest.trim_start_matches([' ', '\t']);
    let name = rest.bytes().take_while(|byte| token_byte(*byte)).count();
    name > 0 && rest.as_bytes().get(name) == Some(&b'=')
}

/// An answer's `Set-Cookie` headers from the one value a host's HTTP client
/// joins them into with commas (Apple's `HTTPURLResponse`), for
/// [`reveal_abema_device_session_cookie`] and
/// [`abema_device_sign_in_grant_check`]: split at each comma that begins
/// another cookie (optional spaces, then a name of RFC 7230 token characters
/// and `=`), so the comma of an `Expires` date stays in its header. Each
/// header is trimmed of spaces and tabs, and an empty one is dropped.
#[export]
pub fn reveal_abema_set_cookie_headers(joined: String) -> Vec<String> {
    let mut headers = Vec::new();
    let mut start = 0;
    for (at, _) in joined.match_indices(',') {
        if starts_cookie(&joined[at + 1..]) {
            headers.push(&joined[start..at]);
            start = at + 1;
        }
    }
    headers.push(&joined[start..]);
    headers
        .into_iter()
        .map(|header| header.trim_matches([' ', '\t']))
        .filter(|header| !header.is_empty())
        .map(str::to_owned)
        .collect()
}

/// The renewal request's URL.
#[export]
pub fn abema_device_renewal_url() -> String {
    RENEWAL_URL.to_owned()
}

/// The renewal request's JSON body (secret), `{"device_id":"<device_id>"}`;
/// refused unless the device ID is one a saved account keeps (1 to 256
/// printable ASCII characters without `"` or `\`, so nothing needs escaping).
#[export]
pub fn reveal_abema_device_renewal_body(device_id: String) -> Result<String, AbemaAccountError> {
    if !abema_session_device_id_valid(&device_id) {
        return Err(Refused);
    }
    Ok(format!("{{\"device_id\":\"{device_id}\"}}"))
}

/// What a renewal answered.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaDeviceRenewal {
    /// 200 with a new bearer for the account and device, still unexpired
    /// ([`reveal_abema_device_renewal_bearer`]).
    Renewed,
    /// 401, whatever its body: the saved cookie is refused (ABEMA's
    /// `TOKEN_REVOKED`, or an expired or replaced cookie), and only a new
    /// sign-in brings it back.
    SignedOut,
    /// 429 or 5xx, or a body the host did not read: try again later.
    Temporary,
    /// Any other answer.
    Refused,
}

/// A 200 renewal body's new bearer: an object of at most 64 KiB whose
/// `access_token` names `user_id` and `device_id` with an expiry still ahead.
fn renewed(
    body: &str,
    user_id: &str,
    device_id: &str,
    now_ms: i64,
) -> Result<String, AbemaAccountError> {
    let value = object(body, ANSWER_BYTES)?;
    let bearer = value
        .get("access_token")
        .and_then(Strict::as_str)
        .ok_or(Refused)?;
    let expires = abema_bearer_expiry_ms(bearer.to_owned(), user_id.to_owned(), now_ms)?;
    let device = abema_bearer_device_id(bearer.to_owned(), user_id.to_owned(), expires, now_ms)?;
    if device != device_id {
        return Err(Refused);
    }
    Ok(bearer.to_owned())
}

/// Reads a renewal's answer for the saved account `user_id` and its device
/// session's `device_id` at wall time `now_ms`. `body` is `None` when the
/// host did not read it. A 200 is renewed when its body is an object of at
/// most 64 KiB whose `access_token` names the account (its `sub`) and the
/// device (its `dev`) with an expiry still ahead, and refused otherwise;
/// other fields are ignored. A 401 is signed out whatever its body, as the
/// renewal sends no bearer and only the saved cookie can be refused. 429,
/// 5xx and an unread body are temporary; anything else is refused.
#[export]
pub fn abema_device_renewal_answer(
    status: i32,
    body: Option<String>,
    user_id: String,
    device_id: String,
    now_ms: i64,
) -> AbemaDeviceRenewal {
    if matches!(status, 429 | 500..=599) {
        return AbemaDeviceRenewal::Temporary;
    }
    // ABEMA's renewal sends no bearer, so a 401 refuses the saved cookie
    // itself: `TOKEN_REVOKED`, or a cookie that expired or was replaced.
    if status == 401 {
        return AbemaDeviceRenewal::SignedOut;
    }
    let Some(body) = body else {
        return AbemaDeviceRenewal::Temporary;
    };
    if status == 200 {
        return match renewed(&body, &user_id, &device_id, now_ms) {
            Ok(_) => AbemaDeviceRenewal::Renewed,
            Err(_) => AbemaDeviceRenewal::Refused,
        };
    }
    AbemaDeviceRenewal::Refused
}

/// The new bearer (secret) of a 200 renewal body that
/// [`abema_device_renewal_answer`] reads as renewed; expired when its expiry
/// is not ahead, refused otherwise.
#[export]
pub fn reveal_abema_device_renewal_bearer(
    body: String,
    user_id: String,
    device_id: String,
    now_ms: i64,
) -> Result<String, AbemaAccountError> {
    renewed(&body, &user_id, &device_id, now_ms)
}
