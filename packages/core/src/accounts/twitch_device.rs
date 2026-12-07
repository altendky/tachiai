//! Twitch device authorization (RFC 8628): the challenge's lifetime and poll
//! interval, the poll pacing and deadlines, and what each poll answer means.
//!
//! Times are the host's monotonic milliseconds. The device code, user code
//! and tokens stay with the host; only their lifetimes and the answer's
//! status and error codes enter here.

use crate::export;

use super::twitch::{ACCEPTANCE_MS, TwitchAuthFailure, TwitchNumberField};

/// The poll interval when Twitch states none.
pub(super) const DEFAULT_INTERVAL_MS: i64 = 5_000;
/// The longest poll interval Twitch may state, in seconds.
pub(super) const MAXIMUM_INTERVAL_S: i64 = 300;
/// The longest device code lifetime Twitch may state, in seconds.
pub(super) const MAXIMUM_EXPIRES_S: i64 = 3_600;
/// `slow_down` lengthens the poll interval by this.
pub(super) const SLOW_DOWN_MS: i64 = 5_000;

/// A device challenge's lifetime and poll interval.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TwitchDeviceTiming {
    pub expires_ms: i64,
    pub interval_ms: i64,
}

fn seconds(field: TwitchNumberField, maximum: i64) -> Option<i64> {
    match field {
        TwitchNumberField::Integer { value } if (1..=maximum).contains(&value) => {
            Some(value * 1000)
        }
        _ => None,
    }
}

/// A device challenge's timing from its `expires_in` and `interval` fields:
/// 1 to 3,600 seconds, and 1 to 300 seconds or 5 seconds when absent. `None`:
/// the challenge is malformed.
#[export]
pub fn twitch_device_challenge(
    expires_in: TwitchNumberField,
    interval: TwitchNumberField,
) -> Option<TwitchDeviceTiming> {
    let expires_ms = seconds(expires_in, MAXIMUM_EXPIRES_S)?;
    let interval_ms = if interval == TwitchNumberField::Omitted {
        DEFAULT_INTERVAL_MS
    } else {
        seconds(interval, MAXIMUM_INTERVAL_S)?
    };
    Some(TwitchDeviceTiming {
        expires_ms,
        interval_ms,
    })
}

/// When a device challenge requested at `requested_at_ms` expires. `None`
/// when that is past the range.
#[export]
pub fn twitch_device_deadline_ms(requested_at_ms: i64, expires_ms: i64) -> Option<i64> {
    requested_at_ms.checked_add(expires_ms)
}

/// What a waiting device authorization does next.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchDeviceWait {
    /// The challenge expired: stop without polling.
    Expired,
    /// Wait this long, then poll.
    Wait { ms: i64 },
}

/// The next wait before a poll at `now_ms`: the interval, but never past the
/// challenge's deadline.
#[export]
pub fn twitch_device_wait(deadline_ms: i64, now_ms: i64, interval_ms: i64) -> TwitchDeviceWait {
    let remaining = deadline_ms.wrapping_sub(now_ms);
    if remaining <= 0 {
        TwitchDeviceWait::Expired
    } else {
        TwitchDeviceWait::Wait {
            ms: interval_ms.min(remaining),
        }
    }
}

/// Why the poll interval grows.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchDeviceBackoff {
    /// Twitch answered `slow_down`: 5 seconds more.
    SlowDown,
    /// A poll timed out while the app was paused: twice as long.
    Timeout,
}

/// The poll interval after a backoff, at most the challenge's lifetime.
#[export]
pub fn twitch_device_next_interval_ms(
    interval_ms: i64,
    expires_ms: i64,
    backoff: TwitchDeviceBackoff,
) -> i64 {
    let next = match backoff {
        TwitchDeviceBackoff::SlowDown => interval_ms.wrapping_add(SLOW_DOWN_MS),
        TwitchDeviceBackoff::Timeout => interval_ms.wrapping_mul(2),
    };
    next.min(expires_ms)
}

/// A poll answer's `error` or `message` field.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TwitchCodeField {
    Omitted,
    Text {
        value: String,
    },
    /// Present but `null` or not a string.
    Other,
}

/// What a device poll answer means.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchDevicePoll {
    /// 200: a token answer (`twitch_token_response`). The device code is
    /// spent and never polled again.
    Granted,
    /// Keep polling at the interval.
    Pending,
    /// Keep polling at a longer interval (`twitch_device_next_interval_ms`).
    SlowDown,
    Denied,
    Expired,
    InvalidCode,
    /// Another status, or an unrecognized error.
    Rejected,
    /// The `error` and `message` fields name different recognized errors.
    InvalidResponse,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Code {
    Pending,
    SlowDown,
    Denied,
    Expired,
    Invalid,
}

fn code(field: &TwitchCodeField) -> Option<Code> {
    let TwitchCodeField::Text { value } = field else {
        return None;
    };
    Some(match value.as_str() {
        "authorization_pending" => Code::Pending,
        "slow_down" => Code::SlowDown,
        "access_denied" => Code::Denied,
        "expired_token" => Code::Expired,
        "invalid device code" | "invalid_device_code" => Code::Invalid,
        _ => return None,
    })
}

/// Classify a device poll answer by its status and its RFC `error` and
/// Twitch `message` fields. A present `error` that is not recognized is
/// rejected even when `message` is recognized.
#[export]
pub fn twitch_device_poll(
    status: i32,
    error: TwitchCodeField,
    message: TwitchCodeField,
) -> TwitchDevicePoll {
    match status {
        200 => return TwitchDevicePoll::Granted,
        400 => {}
        _ => return TwitchDevicePoll::Rejected,
    }
    let rfc = code(&error);
    let twitch = code(&message);
    if let (Some(rfc), Some(twitch)) = (rfc, twitch)
        && rfc != twitch
    {
        return TwitchDevicePoll::InvalidResponse;
    }
    if error != TwitchCodeField::Omitted && rfc.is_none() {
        return TwitchDevicePoll::Rejected;
    }
    match rfc.or(twitch) {
        Some(Code::Pending) => TwitchDevicePoll::Pending,
        Some(Code::SlowDown) => TwitchDevicePoll::SlowDown,
        Some(Code::Denied) => TwitchDevicePoll::Denied,
        Some(Code::Expired) => TwitchDevicePoll::Expired,
        Some(Code::Invalid) => TwitchDevicePoll::InvalidCode,
        None => TwitchDevicePoll::Rejected,
    }
}

/// How a Twitch device sign-in (Connect or Reconnect) ended without a grant
/// (#1240): Android's failed `DeviceAuthPhase` with its
/// `TwitchCatalogAuthFailure`.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchSignInFailure {
    /// The user declined the activation.
    Denied,
    /// The activation code's lifetime, or the new token's acceptance budget,
    /// ran out.
    ActivationExpired,
    /// Twitch rejected the device code.
    InvalidCode,
    /// A request got no answer, or Twitch refused or garbled one: the device
    /// code request, a poll or the new token's validation.
    Auth { failure: TwitchAuthFailure },
}

/// The device code request's answer: any status but 200 is Twitch's refusal
/// (Android's `TwitchCatalogDeviceFlow`). A 200 answer still has to parse.
#[export]
pub fn twitch_device_code_failure(status: i32) -> Option<TwitchSignInFailure> {
    (status != 200).then_some(TwitchSignInFailure::Auth {
        failure: TwitchAuthFailure::Rejected,
    })
}

/// How a poll answer ends the sign-in; `None` keeps polling, or for
/// `Granted`, goes on to the token answer.
#[export]
pub fn twitch_device_poll_failure(poll: TwitchDevicePoll) -> Option<TwitchSignInFailure> {
    use TwitchDevicePoll as P;
    Some(match poll {
        P::Granted | P::Pending | P::SlowDown => return None,
        P::Denied => TwitchSignInFailure::Denied,
        P::Expired => TwitchSignInFailure::ActivationExpired,
        P::InvalidCode => TwitchSignInFailure::InvalidCode,
        P::Rejected => TwitchSignInFailure::Auth {
            failure: TwitchAuthFailure::Rejected,
        },
        P::InvalidResponse => TwitchSignInFailure::Auth {
            failure: TwitchAuthFailure::InvalidResponse,
        },
    })
}

/// A granted token's deadlines, from the poll that received it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TwitchDeviceAcceptance {
    /// The token's provider-stated expiry; `None` when Twitch states none.
    pub token_deadline_ms: Option<i64>,
    /// Validation must complete before this: the acceptance budget after the
    /// poll started, or the token's expiry if sooner.
    pub acceptance_deadline_ms: i64,
}

/// The deadlines of a token granted to a poll started at `poll_started_ms`
/// with `token_lifetime_ms` (`None`: no stated lifetime). `None` when a
/// deadline is past the range.
#[export]
pub fn twitch_device_acceptance(
    poll_started_ms: i64,
    token_lifetime_ms: Option<i64>,
) -> Option<TwitchDeviceAcceptance> {
    let token_deadline_ms = match token_lifetime_ms {
        Some(lifetime) => Some(poll_started_ms.checked_add(lifetime)?),
        None => None,
    };
    let budget = poll_started_ms.checked_add(ACCEPTANCE_MS)?;
    Some(TwitchDeviceAcceptance {
        token_deadline_ms,
        acceptance_deadline_ms: token_deadline_ms.unwrap_or(i64::MAX).min(budget),
    })
}

/// Whether a Connect that has ended asks Twitch to revoke the access token
/// its poll was issued (#1245): yes when one was issued and the saved account
/// does not hold it, because the sign-in was cancelled or failed before or
/// while saving it. The request is best effort: its answer is not shown, and
/// the sign-in ends with its own outcome (decision Q4 revokes what Reconnect
/// and Forget replace; this revokes what was never kept).
#[export]
pub fn twitch_sign_in_revokes(token_issued: bool, token_saved: bool) -> bool {
    token_issued && !token_saved
}
