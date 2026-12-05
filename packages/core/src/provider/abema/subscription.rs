//! ABEMA's subscription profile, as Android's account flow reads it
//! (`AbemaSubscriptionEntitlement.kt`): one fresh profile's modern premium and
//! Chase authorities, not a cached entitlement or a claim about legacy,
//! partner or browser subscriptions.
//!
//! The Chase authority IDs, which the host passes to playback, come out only
//! as a list returned by their own function, never inside a record.

use super::account::{account_id, object};
use crate::export;
use crate::provider::strict::Strict;
use crate::provider::text;

const PROFILE_BYTES: usize = 65536;
/// The largest millisecond time JavaScript holds exactly.
const MAX_SAFE_MS: i64 = 9_007_199_254_740_991;
const MAX_CHASE_IDS: usize = 1000;
const MAX_CHASE_ID_UNITS: usize = 65536;
const FEATURE_TYPES: [&str; 7] = [
    "FEATURE_AUTHORITY_TYPE_UNSPECIFIED",
    "FEATURE_AUTHORITY_TYPE_SIMULTANEOUS_VIEWING",
    "FEATURE_AUTHORITY_TYPE_CHASE_PLAY",
    "FEATURE_AUTHORITY_TYPE_NO_ADS",
    "FEATURE_AUTHORITY_TYPE_DOWNLOAD",
    "FEATURE_AUTHORITY_TYPE_OPENING_SKIP",
    "FEATURE_AUTHORITY_TYPE_LIMITED_PPV",
];
const CHASE_PLAY: i64 = 2;

/// What `userSubscriptions` says about premium viewing.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaSubscriptionField {
    Absent,
    Empty,
    NoAffirmativeAuthority,
    /// An explicit `isPremium` authority of an unexpired subscription.
    Premium,
}

/// What `featureAuthorities` says about Chase play.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaChaseField {
    Absent,
    Empty,
    NoAffirmativeAuthority,
    /// At least one unexpired Chase authority.
    Verified,
    /// An authority could not be read, or there were too many.
    Unverified,
}

/// A fresh profile's authorities for the expected account.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaSubscriptionProfile {
    pub premium: AbemaSubscriptionField,
    /// The latest unexpired premium subscription's end, for `Premium`.
    pub premium_expires_at_ms: Option<i64>,
    pub chase: AbemaChaseField,
    /// Each Chase claim's subscription end, in claim order (parallel to
    /// [`reveal_abema_subscription_chase_ids`]); empty unless `Verified`.
    pub chase_expires_at_ms: Vec<i64>,
}

fn feature_type(value: Option<&Strict>) -> Option<i64> {
    match value? {
        Strict::String(name) => FEATURE_TYPES
            .iter()
            .position(|known| known == name)
            .and_then(|index| i64::try_from(index).ok()),
        number => number.as_i64().filter(|value| (0..=6).contains(value)),
    }
}

/// The profile and its Chase claims (ID, end); `None` is inconclusive.
fn profile(
    body: &str,
    expected_user_id: &str,
    now_ms: i64,
) -> Option<(AbemaSubscriptionProfile, Vec<String>)> {
    use AbemaChaseField as Chase;
    use AbemaSubscriptionField as Premium;
    let identity = |premium, expires, chase| {
        Some((
            AbemaSubscriptionProfile {
                premium,
                premium_expires_at_ms: expires,
                chase,
                chase_expires_at_ms: Vec::new(),
            },
            Vec::new(),
        ))
    };
    if !account_id(expected_user_id) || !(0..=MAX_SAFE_MS).contains(&now_ms) {
        return None;
    }
    let root = object(body, PROFILE_BYTES).ok()?;
    let profile = root.get("profile").filter(|value| value.is_object())?;
    let id = profile
        .get("userId")
        .and_then(Strict::as_str)
        .filter(|id| account_id(id))?;
    if id != expected_user_id {
        return None;
    }
    let Some(subscriptions) = root.get("userSubscriptions") else {
        return identity(Premium::Absent, None, Chase::Absent);
    };
    let subscriptions = subscriptions.as_array()?;
    if subscriptions.is_empty() {
        return identity(Premium::Empty, None, Chase::Empty);
    }
    let mut premium_expiry: Option<i64> = None;
    let (mut feature_present, mut feature_nonempty, mut unverified) = (false, false, false);
    let mut claims: Vec<(String, i64)> = Vec::new();
    let mut active: Vec<&str> = Vec::new();
    let mut active_units = 0;
    for subscription in subscriptions {
        if !subscription.is_object() {
            return None;
        }
        let seconds = subscription.get("expire").and_then(Strict::as_i64)?;
        if seconds < 0 {
            return None;
        }
        let expires_at = seconds.checked_mul(1000).filter(|ms| *ms <= MAX_SAFE_MS)?;
        let authorities = match subscription.get("viewingAuthorities") {
            None => &[][..],
            Some(value) => value.as_array()?,
        };
        let mut explicit_premium = false;
        for authority in authorities {
            if !authority.is_object() {
                return None;
            }
            if let Some(value) = authority.get("isPremium") {
                let Strict::Bool(premium) = value else {
                    return None;
                };
                explicit_premium |= premium;
            }
        }
        if explicit_premium
            && expires_at > now_ms
            && premium_expiry.is_none_or(|latest| expires_at > latest)
        {
            premium_expiry = Some(expires_at);
        }
        let Some(features) = subscription.get("featureAuthorities") else {
            continue;
        };
        feature_present = true;
        let Some(features) = features.as_array() else {
            unverified = true;
            continue;
        };
        feature_nonempty |= !features.is_empty();
        for feature in features {
            let authority_id = feature.get("id").and_then(Strict::as_str);
            let kind = feature_type(feature.get("type"));
            let (Some(authority_id), Some(kind)) = (authority_id, kind) else {
                unverified = true;
                continue;
            };
            let units = text::utf16_len(authority_id);
            if !(1..=256).contains(&units) {
                unverified = true;
            } else if kind == CHASE_PLAY && expires_at > now_ms {
                if !active.contains(&authority_id) {
                    active.push(authority_id);
                    if active.len() > MAX_CHASE_IDS || active_units > MAX_CHASE_ID_UNITS - units {
                        unverified = true;
                    } else {
                        active_units += units;
                    }
                }
                if !unverified {
                    claims.push((authority_id.to_owned(), expires_at));
                }
            }
        }
    }
    let chase = if unverified {
        Chase::Unverified
    } else if !claims.is_empty() {
        Chase::Verified
    } else if !feature_present {
        Chase::Absent
    } else if !feature_nonempty {
        Chase::Empty
    } else {
        Chase::NoAffirmativeAuthority
    };
    if chase != Chase::Verified {
        claims.clear();
    }
    let premium = if premium_expiry.is_some() {
        Premium::Premium
    } else {
        Premium::NoAffirmativeAuthority
    };
    let (ids, expiries) = claims.into_iter().unzip();
    Some((
        AbemaSubscriptionProfile {
            premium,
            premium_expires_at_ms: premium_expiry,
            chase,
            chase_expires_at_ms: expiries,
        },
        ids,
    ))
}

/// A 200 profile answer's authorities for `expected_user_id` at wall time
/// `now_ms` (Android's `parseAbemaSubscriptionProfile`); `None` is
/// inconclusive.
///
/// Inconclusive: a malformed user ID or clock outside 0 to 2^53 − 1, a body
/// that is not an account JSON object of at most 64 KiB, a `profile.userId`
/// other than the expected account, a `userSubscriptions` that is not an
/// array of objects with an integer `expire` (seconds, 0 up to 2^53 − 1
/// milliseconds), a `viewingAuthorities` that is not an array of objects, or
/// an `isPremium` that is not a boolean.
///
/// Premium: the latest unexpired subscription with an `isPremium: true`
/// authority. Chase: each unexpired subscription's `featureAuthorities` of
/// type 2 or `FEATURE_AUTHORITY_TYPE_CHASE_PLAY` (types are 0 to 6 or their
/// names) with an `id` of 1 to 256 UTF-16 units; unverified when that field
/// is not an array, an authority lacks a valid `id` or type, or there are
/// more than 1000 IDs or 65,536 units of them.
#[export]
pub fn abema_subscription_profile(
    body: String,
    expected_user_id: String,
    now_ms: i64,
) -> Option<AbemaSubscriptionProfile> {
    profile(&body, &expected_user_id, now_ms).map(|(profile, _)| profile)
}

/// The Chase claims' authority IDs, parallel to
/// [`AbemaSubscriptionProfile::chase_expires_at_ms`] (an ID repeats for each
/// subscription that grants it); empty unless the Chase field is verified.
#[export]
pub fn reveal_abema_subscription_chase_ids(
    body: String,
    expected_user_id: String,
    now_ms: i64,
) -> Vec<String> {
    profile(&body, &expected_user_id, now_ms).map_or_else(Vec::new, |(_, ids)| ids)
}
