//! ABEMA's device authorization approved by the user, for Android's debug
//! trial (#196): when to ask for the token, what each answer shows and
//! whether the grant is one the email sign-in would accept.
//!
//! The host sends the requests and keeps the device code, bearers and IDs in
//! memory. Everything returned but `reveal_abema_device_link_value` is a
//! closed word, a flag or a count; provider text and field names never leave.

use super::AbemaAccountError::{self, Expired, Refused};
use super::account::{abema_bearer_device_id, abema_bearer_expiry_ms, account_id, object};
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

fn grant(value: &Strict, guest_id: &str, now_ms: i64) -> AbemaDeviceLinkGrant {
    use AbemaDeviceLinkLifetime as Lifetime;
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
        lifetime: match expiry.map(|expires| expires - now_ms) {
            Err(Expired) => Lifetime::Expired,
            Err(Refused) => Lifetime::Unreadable,
            Ok(left) if left < HOUR_MS => Lifetime::UnderHour,
            Ok(left) if left < 24 * HOUR_MS => Lifetime::UnderDay,
            Ok(left) if left < 30 * 24 * HOUR_MS => Lifetime::UnderMonth,
            Ok(_) => Lifetime::Longer,
        },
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
