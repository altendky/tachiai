//! Twitch account maintenance: when a saved grant is validated again, what a
//! validation or token answer means, and which failures retire the grant.
//!
//! Times are the host's monotonic milliseconds unless named `wall`. Hosts
//! pass response metadata only: status codes, lifetimes, scope names and
//! whether identifiers and tokens are well formed and match. Token values
//! never enter these functions.

use crate::export;

use super::twitch_device::TwitchDeviceAcceptance;

/// A validated grant is validated again within this long.
const VALIDATION_INTERVAL_MS: i64 = 60 * 60 * 1000;
/// Hourly validation starts this long before the freshness deadline, bounded
/// by half the span.
const MAINTENANCE_LEAD_MS: i64 = 5 * 60_000;
/// Temporary maintenance failures retry at this spacing while still before the
/// deadline.
const MAINTENANCE_RETRY_MS: i64 = 60_000;
/// An authorization's or refresh's acceptance budget, and a maintenance
/// result's admission window.
pub(super) const ACCEPTANCE_MS: i64 = 30_000;
/// The scope a catalog grant must hold, exactly.
pub(crate) const CATALOG_SCOPE: &str = "user:read:follows";
/// The public client every Twitch connection uses: Twitch's Smart TV client,
/// observed in independent clients. Not Tachiai's registration or a secret.
pub(crate) const SMART_TV_CLIENT_ID: &str = "ue6666qo983tsx6so1t0vnawi233wa"; // gitleaks:allow public client identifier, not a token
/// The longest answer read from an authorization endpoint.
pub(super) const RESPONSE_LIMIT_BYTES: i64 = 16 * 1024;

/// Twitch's account schedule and request limits.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchAccountPolicy {
    /// A validated grant is validated again within this long.
    pub validation_interval_ms: i64,
    /// Scheduled validation leads the freshness deadline by this, at most half
    /// the validated span.
    pub maintenance_lead_ms: i64,
    /// A temporary failure of scheduled validation retries after this.
    pub maintenance_retry_ms: i64,
    /// Authorization and refresh must be accepted within this of their token
    /// request; a maintenance result is admitted within this of its request.
    pub acceptance_ms: i64,
    /// The public OAuth client every Twitch connection uses.
    pub client_id: String,
    /// The scope a catalog grant must hold, exactly.
    pub catalog_scope: String,
    /// HTTP connection timeout for Twitch's authorization endpoints.
    pub connect_timeout_ms: i64,
    /// HTTP read timeout for those endpoints.
    pub read_timeout_ms: i64,
    /// One request, from opening to its last byte, is abandoned after this.
    pub response_budget_ms: i64,
    /// The longest answer read from those endpoints, in bytes.
    pub response_limit_bytes: i64,
    /// A device authorization polls this often when Twitch states no interval.
    pub device_default_interval_ms: i64,
    /// The longest device poll interval Twitch may state.
    pub device_maximum_interval_ms: i64,
    /// The longest device code lifetime Twitch may state.
    pub device_maximum_expires_ms: i64,
    /// `slow_down` lengthens the device poll interval by this.
    pub device_slow_down_ms: i64,
}

/// Twitch's account schedule and request limits.
#[export]
pub fn twitch_account_policy() -> TwitchAccountPolicy {
    TwitchAccountPolicy {
        validation_interval_ms: VALIDATION_INTERVAL_MS,
        maintenance_lead_ms: MAINTENANCE_LEAD_MS,
        maintenance_retry_ms: MAINTENANCE_RETRY_MS,
        acceptance_ms: ACCEPTANCE_MS,
        client_id: SMART_TV_CLIENT_ID.to_owned(),
        catalog_scope: CATALOG_SCOPE.to_owned(),
        connect_timeout_ms: 10_000,
        read_timeout_ms: 15_000,
        response_budget_ms: 30_000,
        response_limit_bytes: RESPONSE_LIMIT_BYTES,
        device_default_interval_ms: super::twitch_device::DEFAULT_INTERVAL_MS,
        device_maximum_interval_ms: super::twitch_device::MAXIMUM_INTERVAL_S * 1000,
        device_maximum_expires_ms: super::twitch_device::MAXIMUM_EXPIRES_S * 1000,
        device_slow_down_ms: super::twitch_device::SLOW_DOWN_MS,
    }
}

/// When scheduled validation is due for a grant validated at `validated_ms`
/// and fresh until `deadline_ms`: the lead before the deadline, but no more
/// than half the span (and at least 1 ms).
#[export]
pub fn twitch_maintenance_due_ms(validated_ms: i64, deadline_ms: i64) -> i64 {
    let half = (deadline_ms.wrapping_sub(validated_ms) / 2).max(1);
    deadline_ms.wrapping_sub(MAINTENANCE_LEAD_MS.min(half))
}

/// When scheduled validation retries after a temporary failure at `now_ms`
/// (the end of the range when that is past it).
#[export]
pub fn twitch_maintenance_retry_at_ms(now_ms: i64) -> i64 {
    now_ms.saturating_add(MAINTENANCE_RETRY_MS)
}

/// Whether the attempt a grant's schedule allows stays used after a validation
/// that keeps the grant until `deadline_ms`. `attempted`: it was used before
/// that validation, when the grant was kept until `previous_deadline_ms`, on
/// the same clock. A pair's own expiry does not move when it is validated, so
/// scheduling again for it would validate over and over until it passes.
/// `same_pair`: the grant still holds the pair validated before.
#[export]
pub fn twitch_maintenance_attempted(
    attempted: bool,
    same_pair: bool,
    previous_deadline_ms: i64,
    deadline_ms: i64,
) -> bool {
    attempted && same_pair && deadline_ms <= previous_deadline_ms
}

/// Whether a validation proof (validated at `validated_ms`, fresh until
/// `deadline_ms`) can be used at `now_ms`.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchValidationProof {
    /// Validated in the future or before zero, or a deadline not after the
    /// validation or more than the validation interval after it.
    Invalid,
    /// Well formed, but the deadline has passed.
    Expired,
    Current,
}

/// Judge a validation proof at `now_ms`.
#[export]
pub fn twitch_validation_proof(
    validated_ms: i64,
    deadline_ms: i64,
    now_ms: i64,
) -> TwitchValidationProof {
    if validated_ms < 0
        || validated_ms > now_ms
        || validated_ms > i64::MAX - VALIDATION_INTERVAL_MS
        || deadline_ms <= validated_ms
        || deadline_ms > validated_ms + VALIDATION_INTERVAL_MS
    {
        TwitchValidationProof::Invalid
    } else if deadline_ms <= now_ms {
        TwitchValidationProof::Expired
    } else {
        TwitchValidationProof::Current
    }
}

/// How long a validation started at `started_ms` keeps the grant fresh: the
/// validation interval, or the provider's own deadline if sooner. `None` when
/// the interval runs past the range.
#[export]
pub fn twitch_validation_deadline_ms(
    started_ms: i64,
    provider_deadline_ms: Option<i64>,
) -> Option<i64> {
    let interval = started_ms.checked_add(VALIDATION_INTERVAL_MS)?;
    Some(provider_deadline_ms.unwrap_or(i64::MAX).min(interval))
}

/// The end of the acceptance budget that starts at `began_ms`: a maintenance
/// result is admitted, and a refresh accepted, only before it. `None` for a
/// negative time or one whose budget runs past the range.
#[export]
pub fn twitch_admission_deadline_ms(began_ms: i64) -> Option<i64> {
    if began_ms < 0 {
        return None;
    }
    began_ms.checked_add(ACCEPTANCE_MS)
}

/// A refreshed token's deadlines, the refresh twin of
/// [`twitch_device_acceptance`](crate::twitch_device_acceptance): the token
/// requested at `requested_ms` with `token_lifetime_ms` (`None`: no stated
/// lifetime) must be validated before the refresh's acceptance budget, which
/// began at `began_ms`, ends, or before the token expires if sooner
/// (Android's `TwitchCatalogSession.refreshed`). `None` for a budget that
/// [`twitch_admission_deadline_ms`] refuses or a deadline past the range.
#[export]
pub fn twitch_refresh_acceptance(
    began_ms: i64,
    requested_ms: i64,
    token_lifetime_ms: Option<i64>,
) -> Option<TwitchDeviceAcceptance> {
    let budget = twitch_admission_deadline_ms(began_ms)?;
    let token_deadline_ms = match token_lifetime_ms {
        Some(lifetime) => Some(requested_ms.checked_add(lifetime)?),
        None => None,
    };
    Some(TwitchDeviceAcceptance {
        token_deadline_ms,
        acceptance_deadline_ms: token_deadline_ms.unwrap_or(i64::MAX).min(budget),
    })
}

/// What a validation leaves of a grant's provider-stated expiry.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchValidatedExpiry {
    /// The earlier of the token's and the validation's stated expiries has
    /// passed.
    Expired,
    /// `provider_deadline_ms`: the earlier stated expiry on the host's clock,
    /// and `provider_expires_at_wall_ms` the same moment on the wall clock;
    /// both `None` when Twitch stated none, so the grant lasts until Twitch
    /// rejects it (user decision, 2026-12-02). `fresh_until_ms`: how long the
    /// validation keeps the grant fresh
    /// ([`twitch_validation_deadline_ms`]).
    Current {
        provider_deadline_ms: Option<i64>,
        provider_expires_at_wall_ms: Option<i64>,
        fresh_until_ms: i64,
    },
}

/// The provider-stated expiry a validation started at `validation_started_ms`
/// leaves, judged at `now_ms` (`now_wall_ms` on the wall clock): the earlier
/// of `token_deadline_ms` (the token's or the saved grant's stated expiry, on
/// the host's clock) and the validation's own `validation_lifetime_ms` from
/// its start; `None` for either is no stated expiry. Sign-in, refresh and a
/// saved grant's validation all apply it before saving. A host whose clock
/// is the wall clock passes the same time twice. `None` when a deadline is
/// past the range.
#[export]
pub fn twitch_validated_expiry(
    token_deadline_ms: Option<i64>,
    validation_started_ms: i64,
    validation_lifetime_ms: Option<i64>,
    now_ms: i64,
    now_wall_ms: i64,
) -> Option<TwitchValidatedExpiry> {
    let validation_deadline = match validation_lifetime_ms {
        Some(lifetime) => Some(validation_started_ms.checked_add(lifetime)?),
        None => None,
    };
    let provider_deadline_ms = [token_deadline_ms, validation_deadline]
        .into_iter()
        .flatten()
        .min();
    if provider_deadline_ms.is_some_and(|deadline| now_ms >= deadline) {
        return Some(TwitchValidatedExpiry::Expired);
    }
    let provider_expires_at_wall_ms = match provider_deadline_ms {
        Some(deadline) => Some(now_wall_ms.checked_add(deadline.checked_sub(now_ms)?)?),
        None => None,
    };
    Some(TwitchValidatedExpiry::Current {
        provider_deadline_ms,
        provider_expires_at_wall_ms,
        fresh_until_ms: twitch_validation_deadline_ms(validation_started_ms, provider_deadline_ms)?,
    })
}

/// The bound a saved grant is tightened to after a validation of its own
/// token: `validated_expires_at_wall_ms` when it is sooner than the saved
/// `saved_expires_at_wall_ms` (`None`: none saved), else `None`, and the
/// saved bound stays. A validation never lengthens a saved bound, and one
/// that states no expiry leaves it as it is.
#[export]
pub fn twitch_expiry_tightens(
    saved_expires_at_wall_ms: Option<i64>,
    validated_expires_at_wall_ms: Option<i64>,
) -> Option<i64> {
    validated_expires_at_wall_ms
        .filter(|validated| saved_expires_at_wall_ms.is_none_or(|saved| *validated < saved))
}

/// What to do with a saved, ready grant before validating it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchValidationPlan {
    /// The wall clock is before the grant was saved: reconnect (expired).
    ReconnectRequired,
    /// It needs refreshing, but this path may not refresh: report it
    /// unverified (expired) and requiring authorization, leaving it saved.
    AuthorizationRequired,
    Refresh,
    Validate,
}

/// Plan a saved grant's validation at `now_wall_ms`. A passed provider-stated
/// expiry, or a provider rejection (`unauthorized`), refreshes when
/// `allow_refresh`.
#[export]
pub fn twitch_validation_plan(
    saved_at_wall_ms: i64,
    expires_at_wall_ms: Option<i64>,
    now_wall_ms: i64,
    unauthorized: bool,
    allow_refresh: bool,
) -> TwitchValidationPlan {
    if now_wall_ms < saved_at_wall_ms {
        TwitchValidationPlan::ReconnectRequired
    } else if unauthorized || expires_at_wall_ms.is_some_and(|expires| now_wall_ms >= expires) {
        if allow_refresh {
            TwitchValidationPlan::Refresh
        } else {
            TwitchValidationPlan::AuthorizationRequired
        }
    } else {
        TwitchValidationPlan::Validate
    }
}

/// What a validation request's HTTP status means for the saved grant.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchValidationStatus {
    /// 401: refresh the grant.
    Refresh,
    /// 401 where this path may not refresh: report it unverified (rejected)
    /// and requiring authorization, leaving it saved.
    AuthorizationRequired,
    /// Rate limits, edge refusals, redirects and server errors never retire a
    /// saved grant: a temporary network failure.
    TemporaryFailure,
    /// 200 or 400: the answer describes the grant (`twitch_validation_response`).
    Answered,
}

/// Classify a validation request's HTTP status.
#[export]
pub fn twitch_validation_status(status: i32, allow_refresh: bool) -> TwitchValidationStatus {
    match status {
        401 if allow_refresh => TwitchValidationStatus::Refresh,
        401 => TwitchValidationStatus::AuthorizationRequired,
        200 | 400 => TwitchValidationStatus::Answered,
        _ => TwitchValidationStatus::TemporaryFailure,
    }
}

/// Why a Twitch authorization, validation or refresh failed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchAuthFailure {
    InvalidResponse,
    Rejected,
    ClientMismatch,
    UserMismatch,
    ScopeMismatch,
    Expired,
    Network,
}

/// Whether a validation failure retires the saved grant (reconnect required)
/// rather than being temporary: the provider rejected it, it expired, or it
/// belongs to another client, user or scope. Malformed answers and network
/// failures are temporary.
#[export]
pub fn twitch_auth_failure_reconnects(failure: TwitchAuthFailure) -> bool {
    use TwitchAuthFailure as F;
    matches!(
        failure,
        F::ClientMismatch | F::UserMismatch | F::ScopeMismatch | F::Rejected | F::Expired
    )
}

/// A numeric response field as the host read it: absent, `null`, an integer
/// (any JSON integer that fits 64 bits), or anything else.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchNumberField {
    Omitted,
    Null,
    Integer { value: i64 },
    Other,
}

/// The shape of an `expires_in` field, for diagnostics.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchLifetimeShape {
    Omitted,
    Null,
    Zero,
    Positive,
    Negative,
    /// More seconds than a 32-bit signed integer holds.
    OutOfRange,
    Other,
}

/// The shape of an `expires_in` field. Zero is not labelled as permanent
/// validity.
#[export]
pub fn twitch_lifetime_shape(field: TwitchNumberField) -> TwitchLifetimeShape {
    match field {
        TwitchNumberField::Omitted => TwitchLifetimeShape::Omitted,
        TwitchNumberField::Null => TwitchLifetimeShape::Null,
        TwitchNumberField::Other => TwitchLifetimeShape::Other,
        TwitchNumberField::Integer { value: 0 } => TwitchLifetimeShape::Zero,
        TwitchNumberField::Integer { value } if value < 0 => TwitchLifetimeShape::Negative,
        TwitchNumberField::Integer { value } if value > i64::from(i32::MAX) => {
            TwitchLifetimeShape::OutOfRange
        }
        TwitchNumberField::Integer { .. } => TwitchLifetimeShape::Positive,
    }
}

/// A token endpoint answer (a device grant or a refresh) as metadata.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchTokenResponse {
    pub status: i32,
    /// An `error` or `message` field is present and not `null`.
    pub error_fields: bool,
    /// The `token_type` field, if it is a string.
    pub token_type: Option<String>,
    /// The `scope` field, if it is a list of strings.
    pub scope: Option<Vec<String>>,
    /// The access and refresh tokens are both present and well formed.
    pub credentials_valid: bool,
    pub expires_in: TwitchNumberField,
}

/// A validation endpoint answer as metadata.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchValidationResponse {
    pub status: i32,
    /// An `error` or `message` field is present and not `null`.
    pub error_fields: bool,
    /// `client_id` against the client this app registered.
    pub client: TwitchFieldMatch,
    /// `user_id` against the grant's user, when one is expected.
    pub user: TwitchFieldMatch,
    /// The `scopes` field, if it is a list of strings.
    pub scopes: Option<Vec<String>>,
    /// The `login` field is absent, `null` or a well-formed login.
    pub login_valid: bool,
    pub expires_in: TwitchNumberField,
}

/// An identifier field compared with the expected value.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchFieldMatch {
    /// Absent, not a string, or not a well-formed identifier.
    Invalid,
    Mismatch,
    Match,
}

/// What a token or validation answer means.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchResponseOutcome {
    /// Accepted. `lifetime_ms`: the provider-stated lifetime; `None` when
    /// Twitch states none (literal zero, or no field on a token answer).
    Accepted {
        lifetime_ms: Option<i64>,
    },
    Failed {
        failure: TwitchAuthFailure,
    },
}

fn failed(failure: TwitchAuthFailure) -> TwitchResponseOutcome {
    TwitchResponseOutcome::Failed { failure }
}

/// Literal zero is no stated expiry; a positive 32-bit count of seconds is a
/// lifetime; anything else is malformed (`Err`).
fn lifetime(field: TwitchNumberField) -> Result<Option<i64>, ()> {
    match field {
        TwitchNumberField::Integer { value: 0 } => Ok(None),
        TwitchNumberField::Integer { value } if (1..=i64::from(i32::MAX)).contains(&value) => {
            Ok(Some(value * 1000))
        }
        _ => Err(()),
    }
}

/// Exactly the catalog scope, else a mismatch; not a list is malformed.
fn scopes(value: Option<&Vec<String>>) -> Result<(), TwitchAuthFailure> {
    let value = value.ok_or(TwitchAuthFailure::InvalidResponse)?;
    if value.len() == 1 && value[0] == CATALOG_SCOPE {
        Ok(())
    } else {
        Err(TwitchAuthFailure::ScopeMismatch)
    }
}

/// Classify a catalog token answer. A status other than 200 is rejected; an
/// error field, a token type other than bearer, malformed scopes, tokens or
/// lifetime are malformed; any scope set other than the catalog scope alone is
/// a scope mismatch. A missing lifetime states none.
#[export]
pub fn twitch_token_response(response: TwitchTokenResponse) -> TwitchResponseOutcome {
    use TwitchAuthFailure as F;
    if response.status != 200 {
        return failed(F::Rejected);
    }
    if response.error_fields
        || !response
            .token_type
            .as_deref()
            .is_some_and(|value| value.eq_ignore_ascii_case("bearer"))
    {
        return failed(F::InvalidResponse);
    }
    if let Err(failure) = scopes(response.scope.as_ref()) {
        return failed(failure);
    }
    if !response.credentials_valid {
        return failed(F::InvalidResponse);
    }
    if response.expires_in == TwitchNumberField::Omitted {
        return TwitchResponseOutcome::Accepted { lifetime_ms: None };
    }
    match lifetime(response.expires_in) {
        Ok(lifetime_ms) => TwitchResponseOutcome::Accepted { lifetime_ms },
        Err(()) => failed(F::InvalidResponse),
    }
}

/// Classify a catalog validation answer. A status other than 200 is
/// rejected; then, in order: an error field or malformed client is malformed,
/// another client is a client mismatch, a malformed user is malformed, another
/// user is a user mismatch, then the scopes as for a token, a malformed login
/// and a missing or malformed lifetime are malformed.
#[export]
pub fn twitch_validation_response(response: TwitchValidationResponse) -> TwitchResponseOutcome {
    use TwitchAuthFailure as F;
    if response.status != 200 {
        return failed(F::Rejected);
    }
    if response.error_fields {
        return failed(F::InvalidResponse);
    }
    for (field, mismatch) in [
        (response.client, F::ClientMismatch),
        (response.user, F::UserMismatch),
    ] {
        match field {
            TwitchFieldMatch::Invalid => return failed(F::InvalidResponse),
            TwitchFieldMatch::Mismatch => return failed(mismatch),
            TwitchFieldMatch::Match => {}
        }
    }
    if let Err(failure) = scopes(response.scopes.as_ref()) {
        return failed(failure);
    }
    if !response.login_valid {
        return failed(F::InvalidResponse);
    }
    match lifetime(response.expires_in) {
        Ok(lifetime_ms) => TwitchResponseOutcome::Accepted { lifetime_ms },
        Err(()) => failed(F::InvalidResponse),
    }
}

/// What Forget tells the user (decision Q4; user decision 2026-12-05, "Show
/// it on both"): the saved account was cleared, and whether Twitch confirmed
/// every revocation it was asked for.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchForgetNotice {
    /// Cleared, and every revocation was confirmed or none was needed.
    Forgotten,
    /// Cleared, but Twitch did not confirm a revocation; the token is gone
    /// from this device either way.
    RevocationUnconfirmed,
    /// The saved account could not be cleared.
    NotCleared,
}

/// Forget's notice: `cleared` when the saved account was replaced by the
/// cleared record, `revocation_confirmed` when Twitch confirmed every
/// revocation Forget asked for, or none was needed.
#[export]
pub fn twitch_forget_notice(cleared: bool, revocation_confirmed: bool) -> TwitchForgetNotice {
    match (cleared, revocation_confirmed) {
        (false, _) => TwitchForgetNotice::NotCleared,
        (true, true) => TwitchForgetNotice::Forgotten,
        (true, false) => TwitchForgetNotice::RevocationUnconfirmed,
    }
}
