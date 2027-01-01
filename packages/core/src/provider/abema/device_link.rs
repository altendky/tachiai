//! ABEMA's device authorization approved by the user, for Android's debug
//! trial (#196): when to ask for the token, what each answer shows and
//! whether the grant is one the email sign-in would accept.
//!
//! The host sends the requests and keeps the device code, bearers, cookies
//! and IDs in memory. Everything returned but `reveal_abema_device_link_value`,
//! the renewal request's body and its `Cookie` header is a closed word, a
//! flag, a count or a cookie's name and attributes; provider text, field
//! names and cookie values never leave.
//!
//! After an approval the trial tries one renewal as ABEMA's web client does
//! it (#1989): `POST /api/auth/accessToken` with the bearer's device ID and
//! the cookies the approved answer set, without the bearer.

use super::AbemaAccountError::{self, Expired, Refused};
use super::account::{
    abema_bearer_device_id, abema_bearer_expiry_ms, account_id, object, printable,
};
use super::device_session::{
    AbemaDeviceSessionAnswer, COOKIE_BYTES, MAX_COOKIES, RENEWAL_URL, TOKEN_DEFAULT_PATH,
    default_path, path_matches,
};
use super::guest::{AbemaDeviceTokenRefusal, AbemaGuestField, abema_device_token_refusal};
use crate::export;
use crate::provider::strict::Strict;

/// The wait between token requests. ABEMA's challenge states no interval;
/// this is RFC 8628's default.
const INTERVAL_MS: i64 = 5_000;
/// Consecutive requests without a usable answer before giving up.
const MAX_UNANSWERED: i32 = 3;
/// The longest token answer read.
const ANSWER_BYTES: usize = 65536;
const HOUR_MS: i64 = 3_600_000;
/// The longest attribute value reported.
const ATTRIBUTE_CHARS: usize = 64;

/// What a waiting device authorization does next.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaDeviceLinkNext {
    /// Wait this long, ask again, and only then send the token request.
    Wait { ms: i64 },
    /// The challenge's lifetime is over.
    Expired,
    /// Too many requests in a row got no usable answer.
    Unanswered,
}

/// The next step at `now_ms` for a challenge requested at or after
/// `requested_ms` (both the host's monotonic clock) that lives `expires_in`
/// seconds: 5 seconds' wait, never past its deadline. It is expired at the
/// deadline, or when the clock or lifetime is out of range, and unanswered
/// after 3 requests in a row without a usable answer.
#[export]
pub fn abema_device_link_next(
    requested_ms: i64,
    expires_in: i64,
    now_ms: i64,
    unanswered: i32,
) -> AbemaDeviceLinkNext {
    let remaining = (1..=3600)
        .contains(&expires_in)
        .then(|| requested_ms.checked_add(expires_in * 1000))
        .flatten()
        .filter(|_| requested_ms >= 0 && now_ms >= requested_ms)
        .map_or(0, |deadline| deadline - now_ms);
    if remaining <= 0 {
        AbemaDeviceLinkNext::Expired
    } else if unanswered >= MAX_UNANSWERED {
        AbemaDeviceLinkNext::Unanswered
    } else {
        AbemaDeviceLinkNext::Wait {
            ms: INTERVAL_MS.min(remaining),
        }
    }
}

/// What a token answer means for the wait.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaDeviceLinkStep {
    /// 400 with the code `AUTHORIZATION_PENDING`: ask again.
    Pending,
    /// 429 or 5xx: no usable answer, ask again.
    Unanswered,
    /// 200: ABEMA answered as for an approved challenge.
    Approved,
    /// A 4xx whose code is `FORBIDDEN`.
    Refused,
    /// A 4xx whose code says the challenge or its flow expired.
    Expired,
    /// Any other answer. ABEMA's own page reads a 404 as a wrong or expired
    /// code, which this does not assume.
    Unrecognized,
}

/// How long the grant's bearer says it lasts, coarsely.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaDeviceLinkLifetime {
    /// No expiry for the answer's user ID could be read.
    Unreadable,
    Expired,
    UnderHour,
    UnderDay,
    /// Under 30 days.
    UnderMonth,
    Longer,
}

/// What an approved answer's body holds, without its values.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaDeviceLinkGrant {
    /// `access_token`, `token_type`, `refresh_token` and `user_id` are
    /// present as non-empty strings; `expires_in` is present at all.
    pub access_token: bool,
    pub token_type: bool,
    pub refresh_token: bool,
    pub user_id: bool,
    pub expires_in: bool,
    /// How many other fields there are.
    pub other_fields: i32,
    pub lifetime: AbemaDeviceLinkLifetime,
    /// The user ID is the guest's own.
    pub guest: bool,
    /// The email sign-in would take this bearer for this user ID: its claims
    /// name the user and an expiry still ahead, and it is not the guest's.
    pub accepted: bool,
    /// An accepted bearer also names the device ID playback needs.
    pub playback_device: bool,
}

/// A token answer: its meaning, a refusal body's closed words and an
/// approved body's shape.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaDeviceLinkAnswer {
    pub step: AbemaDeviceLinkStep,
    /// For another status than 200 whose body the host read.
    pub refusal: Option<AbemaDeviceTokenRefusal>,
    /// For a 200 whose body is a JSON object of at most 64 KiB.
    pub grant: Option<AbemaDeviceLinkGrant>,
}

fn filled<'a>(value: &'a Strict, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Strict::as_str)
        .filter(|text| !text.is_empty())
}

/// An approved body's user ID, bearer and the bearer's expiry, as the email
/// sign-in accepts them.
fn accepted<'a>(
    value: &'a Strict,
    guest_id: &str,
    now_ms: i64,
) -> Result<(&'a str, &'a str, i64), AbemaAccountError> {
    let user = filled(value, "user_id").ok_or(Refused)?;
    let bearer = filled(value, "access_token").ok_or(Refused)?;
    let expires = abema_bearer_expiry_ms(bearer.to_owned(), user.to_owned(), now_ms)?;
    if !account_id(guest_id) || user == guest_id {
        return Err(Refused);
    }
    Ok((user, bearer, expires))
}

fn lifetime(expiry: Result<i64, AbemaAccountError>, now_ms: i64) -> AbemaDeviceLinkLifetime {
    use AbemaDeviceLinkLifetime as Lifetime;
    match expiry.map(|expires| expires - now_ms) {
        Err(Expired) => Lifetime::Expired,
        Err(Refused) => Lifetime::Unreadable,
        Ok(left) if left <= 0 => Lifetime::Expired,
        Ok(left) if left < HOUR_MS => Lifetime::UnderHour,
        Ok(left) if left < 24 * HOUR_MS => Lifetime::UnderDay,
        Ok(left) if left < 30 * 24 * HOUR_MS => Lifetime::UnderMonth,
        Ok(_) => Lifetime::Longer,
    }
}

/// What a 200 answer's object holds, without its values: also the one-time
/// password sign-in's (#2040), whose answer has the same fields.
pub(super) fn grant(value: &Strict, guest_id: &str, now_ms: i64) -> AbemaDeviceLinkGrant {
    let user = filled(value, "user_id");
    let bearer = filled(value, "access_token");
    let expiry = match (user, bearer) {
        (Some(user), Some(bearer)) => {
            abema_bearer_expiry_ms(bearer.to_owned(), user.to_owned(), now_ms)
        }
        _ => Err(Refused),
    };
    let accepted = accepted(value, guest_id, now_ms);
    let known = [
        "access_token",
        "token_type",
        "refresh_token",
        "user_id",
        "expires_in",
    ];
    let others = value
        .keys()
        .iter()
        .filter(|key| !known.contains(key))
        .count();
    AbemaDeviceLinkGrant {
        access_token: bearer.is_some(),
        token_type: filled(value, "token_type").is_some(),
        refresh_token: filled(value, "refresh_token").is_some(),
        user_id: user.is_some(),
        expires_in: value.get("expires_in").is_some(),
        // At most 4096 values are read.
        other_fields: others as i32,
        lifetime: lifetime(expiry, now_ms),
        guest: user == Some(guest_id),
        accepted: accepted.is_ok(),
        playback_device: accepted.is_ok_and(|(user, bearer, expires)| {
            abema_bearer_device_id(bearer.to_owned(), user.to_owned(), expires, now_ms).is_ok()
        }),
    }
}

/// Reads one token answer for the challenge of the guest `guest_id` at wall
/// time `now_ms`. `body` is `None` when the host did not read it.
#[export]
pub fn abema_device_link_answer(
    status: i32,
    body: Option<String>,
    guest_id: String,
    now_ms: i64,
) -> AbemaDeviceLinkAnswer {
    use AbemaDeviceLinkStep as Step;
    if status == 200 {
        let value = body.and_then(|body| object(&body, ANSWER_BYTES).ok());
        return AbemaDeviceLinkAnswer {
            step: Step::Approved,
            refusal: None,
            grant: value.map(|value| grant(&value, &guest_id, now_ms)),
        };
    }
    let refusal = body.map(abema_device_token_refusal);
    let code = refusal.as_ref().map_or("", |refusal| refusal.code.as_str());
    let step = match (status, code) {
        (400, "AUTHORIZATION_PENDING") => Step::Pending,
        (429 | 500..=599, _) => Step::Unanswered,
        (400..=499, "FORBIDDEN") => Step::Refused,
        (400..=499, "EXPIRED" | "DEVICE_AUTHORIZATION_EXPIRED" | "SYNC_CODE_FLOW_EXPIRED") => {
            Step::Expired
        }
        _ => Step::Unrecognized,
    };
    AbemaDeviceLinkAnswer {
        step,
        refusal,
        grant: None,
    }
}

/// The user ID or bearer (secret) of a 200 answer whose grant is accepted
/// ([`AbemaDeviceLinkGrant::accepted`]); refused or expired otherwise.
#[export]
pub fn reveal_abema_device_link_value(
    body: String,
    guest_id: String,
    now_ms: i64,
    field: AbemaGuestField,
) -> Result<String, AbemaAccountError> {
    let value = object(&body, ANSWER_BYTES)?;
    let (user, bearer, _) = accepted(&value, &guest_id, now_ms)?;
    Ok(match field {
        AbemaGuestField::UserId => user,
        AbemaGuestField::AccessToken => bearer,
    }
    .to_owned())
}

/// The device ID an accepted approved body's bearer names.
fn approved_device(
    approved: &str,
    guest_id: &str,
    now_ms: i64,
) -> Option<(String, String, String)> {
    let value = object(approved, ANSWER_BYTES).ok()?;
    let (user, bearer, expires) = accepted(&value, guest_id, now_ms).ok()?;
    let device =
        abema_bearer_device_id(bearer.to_owned(), user.to_owned(), expires, now_ms).ok()?;
    Some((user.to_owned(), bearer.to_owned(), device))
}

/// Whether an accepted approved body's bearer names the same device as the
/// guest's bearer `guest_bearer` for `guest_id`; false when either is unreadable.
#[export]
pub fn abema_device_link_same_device(
    guest_bearer: String,
    guest_id: String,
    approved: String,
    now_ms: i64,
) -> bool {
    let guest = abema_bearer_expiry_ms(guest_bearer.clone(), guest_id.clone(), now_ms).and_then(
        |expires| abema_bearer_device_id(guest_bearer, guest_id.clone(), expires, now_ms),
    );
    match (guest, approved_device(&approved, &guest_id, now_ms)) {
        (Ok(guest), Some((_, _, device))) => guest == device,
        _ => false,
    }
}

/// The renewal request's URL.
#[export]
pub fn abema_device_link_renewal_url() -> String {
    RENEWAL_URL.to_owned()
}

/// The renewal request's JSON body (secret), naming the device of an
/// accepted approved body's bearer; refused otherwise.
#[export]
pub fn abema_device_link_renewal_body(
    approved: String,
    guest_id: String,
    now_ms: i64,
) -> Result<String, AbemaAccountError> {
    let (_, _, device) = approved_device(&approved, &guest_id, now_ms).ok_or(Refused)?;
    if !printable(&device, 1, 256) || device.contains(['"', '\\']) {
        return Err(Refused);
    }
    Ok(format!("{{\"device_id\":\"{device}\"}}"))
}

/// A cookie an answer set, without its value.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaDeviceLinkCookie {
    /// The name, when it is 1 to 64 printable characters without `=`.
    pub name: Option<String>,
    pub http_only: bool,
    pub secure: bool,
    /// `SameSite`, `Domain` and `Path`, when present with 1 to 64 printable
    /// characters.
    pub same_site: Option<String>,
    pub domain: Option<String>,
    pub path: Option<String>,
    /// `Max-Age` coarsely, when it is an integer.
    pub max_age: Option<AbemaDeviceLinkLifetime>,
    /// `Expires` is present; its date is not read.
    pub expires: bool,
    /// It would be sent with the renewal request.
    pub renewal: bool,
}

struct Cookie<'a> {
    summary: AbemaDeviceLinkCookie,
    pair: Option<&'a str>,
}

fn attribute(value: &str) -> Option<String> {
    printable(value, 1, ATTRIBUTE_CHARS).then(|| value.to_owned())
}

/// One `Set-Cookie` header; a cookie without its own `Path` gets
/// `default_path`.
fn cookie<'a>(header: &'a str, default_path: &str) -> Cookie<'a> {
    let mut parts = header.split(';');
    let pair = parts.next().unwrap_or("").trim();
    let (name, value) = pair.split_once('=').unwrap_or(("", ""));
    let (name, value) = (name.trim(), value.trim());
    let name = (printable(name, 1, ATTRIBUTE_CHARS) && !name.contains('=')).then_some(name);
    let mut summary = AbemaDeviceLinkCookie {
        name: name.map(str::to_owned),
        http_only: false,
        secure: false,
        same_site: None,
        domain: None,
        path: None,
        max_age: None,
        expires: false,
        renewal: false,
    };
    let mut path_attribute = None;
    let mut domain_attribute = None;
    for part in parts {
        let (key, value) = part.split_once('=').unwrap_or((part, ""));
        let (key, value) = (key.trim().to_ascii_lowercase(), value.trim());
        match key.as_str() {
            "httponly" => summary.http_only = true,
            "secure" => summary.secure = true,
            "samesite" => summary.same_site = attribute(value),
            "domain" => {
                summary.domain = attribute(value);
                domain_attribute = Some(value);
            }
            "path" => {
                summary.path = attribute(value);
                path_attribute = Some(value);
            }
            "max-age" => {
                summary.max_age = value
                    .parse::<i64>()
                    .ok()
                    .map(|seconds| lifetime(Ok(seconds.saturating_mul(1000)), 0));
            }
            "expires" => summary.expires = true,
            _ => {}
        }
    }
    let domain = domain_attribute.is_none_or(|domain| {
        let domain = domain.strip_prefix('.').unwrap_or(domain);
        domain.eq_ignore_ascii_case("abema.tv")
    });
    let path = match path_attribute.filter(|path| path.starts_with('/')) {
        Some(path) => path_matches(path),
        None => path_matches(default_path),
    };
    let live = summary.max_age != Some(AbemaDeviceLinkLifetime::Expired);
    let value_valid = value.len() <= COOKIE_BYTES
        && value
            .bytes()
            .all(|byte| (0x21..=0x7E).contains(&byte) && byte != b';');
    summary.renewal = name.is_some() && value_valid && domain && path && live;
    Cookie {
        pair: summary.renewal.then_some(pair),
        summary,
    }
}

fn cookies<'a>(
    set_cookie: &'a [String],
    default_path: &'a str,
) -> impl Iterator<Item = Cookie<'a>> {
    set_cookie
        .iter()
        .take(MAX_COOKIES)
        .filter(|header| header.len() <= COOKIE_BYTES)
        .map(move |header| cookie(header, default_path))
}

/// The cookies an answer's `Set-Cookie` headers set: at most 32 headers of
/// at most 8 KiB each are read.
#[export]
pub fn abema_device_link_cookies(set_cookie: Vec<String>) -> Vec<AbemaDeviceLinkCookie> {
    cookies(&set_cookie, TOKEN_DEFAULT_PATH)
        .map(|cookie| cookie.summary)
        .collect()
}

/// The cookies `answer`'s `Set-Cookie` headers set, as
/// [`abema_device_link_cookies`] reads them, except that a cookie without its
/// own `Path` defaults to the directory of `answer`'s request: for the
/// one-time password trial (#2040), whose sign-in and renewal answers are not
/// the device token's.
#[export]
pub fn abema_session_answer_cookies(
    answer: AbemaDeviceSessionAnswer,
    set_cookie: Vec<String>,
) -> Vec<AbemaDeviceLinkCookie> {
    cookies(&set_cookie, default_path(answer))
        .map(|cookie| cookie.summary)
        .collect()
}

/// The renewal request's `Cookie` header (secret): the name and value of
/// each cookie set by `set_cookie` that applies to `abema.tv` and the
/// renewal path, in order; `None` when there is none.
#[export]
pub fn reveal_abema_device_link_cookie_header(set_cookie: Vec<String>) -> Option<String> {
    let pairs: Vec<_> = cookies(&set_cookie, TOKEN_DEFAULT_PATH)
        .filter_map(|cookie| cookie.pair)
        .collect();
    (!pairs.is_empty()).then(|| pairs.join("; "))
}

/// What the renewal answered, without its values.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaDeviceLinkRenewal {
    /// For another status than 200 whose body the host read.
    pub refusal: Option<AbemaDeviceTokenRefusal>,
    /// A 200 whose body is an object with a non-empty `access_token`.
    pub access_token: bool,
    /// How many other fields that body has.
    pub other_fields: i32,
    /// The new bearer names the approved account, with an expiry ahead.
    pub same_account: bool,
    /// It names the approved bearer's device.
    pub same_device: bool,
    /// It is not the approved bearer.
    pub fresh: bool,
    pub lifetime: AbemaDeviceLinkLifetime,
}

/// Reads the renewal's answer for the approved body `approved` of the guest
/// `guest_id` at wall time `now_ms`. `body` is `None` when the host did not
/// read it.
#[export]
pub fn abema_device_link_renewal(
    status: i32,
    body: Option<String>,
    approved: String,
    guest_id: String,
    now_ms: i64,
) -> AbemaDeviceLinkRenewal {
    let mut renewal = AbemaDeviceLinkRenewal {
        refusal: None,
        access_token: false,
        other_fields: 0,
        same_account: false,
        same_device: false,
        fresh: false,
        lifetime: AbemaDeviceLinkLifetime::Unreadable,
    };
    if status != 200 {
        renewal.refusal = body.map(abema_device_token_refusal);
        return renewal;
    }
    let Some(value) = body.and_then(|body| object(&body, ANSWER_BYTES).ok()) else {
        return renewal;
    };
    renewal.other_fields = value
        .keys()
        .iter()
        .filter(|key| **key != "access_token")
        .count() as i32;
    let Some(bearer) = filled(&value, "access_token") else {
        return renewal;
    };
    renewal.access_token = true;
    let Some((user, approved_bearer, device)) = approved_device(&approved, &guest_id, now_ms)
    else {
        return renewal;
    };
    let expiry = abema_bearer_expiry_ms(bearer.to_owned(), user.clone(), now_ms);
    renewal.lifetime = lifetime(expiry, now_ms);
    renewal.same_account = expiry.is_ok();
    renewal.same_device = expiry.is_ok_and(|expires| {
        abema_bearer_device_id(bearer.to_owned(), user, expires, now_ms)
            .is_ok_and(|named| named == device)
    });
    renewal.fresh = bearer != approved_bearer;
    renewal
}
