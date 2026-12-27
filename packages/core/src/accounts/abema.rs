//! ABEMA renewal: when a saved grant is renewed before it expires, how a
//! renewal job's attempts are counted and retried, which results the
//! foreground retry loop and the in-process timer try again, and what a
//! renewal result means for the job's plan.
//!
//! Wall-clock values are epoch milliseconds; the retry loop's are the host's
//! monotonic milliseconds. Arithmetic wraps like Android's `Long`, except
//! where a rule says otherwise.

use crate::AbemaAccountCheck;
use crate::AbemaAccountFailure;
use crate::AbemaAccountReadiness;
use crate::AbemaDeviceRenewal;
use crate::AbemaReadinessStatus;
use crate::export;

/// The renewal lead: the first attempt is due this long before natural
/// expiry, so the replacement is in place before the grant stops authorizing
/// playback.
const LEAD_MS: i64 = 15 * 60_000;
/// Early attempts before natural expiry, earliest first. Natural expiry is the
/// last scheduled attempt.
const EARLY_STEPS_MS: [i64; 3] = [LEAD_MS, 10 * 60_000, 5 * 60_000];
/// Early attempts a plan may make.
const EARLY_ATTEMPTS: i32 = EARLY_STEPS_MS.len() as i32;
/// Attempts at or after natural expiry before the plan is exhausted.
const EXPIRED_ATTEMPTS: i32 = 3;
/// The wait after the first expired attempt failed retryably.
const FIRST_EXPIRED_RETRY_MS: i64 = 2 * 60_000;
/// The wait after a later (or an unnumbered) expired attempt failed retryably.
const EXPIRED_RETRY_MS: i64 = 10 * 60_000;

/// The waits and limits of foreground retries (`abema_renewal_retry_apply`).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaRenewalRetryConfig {
    /// The wait before each relaunch, in order; their count is the limit.
    pub backoff_ms: Vec<i64>,
    /// A relaunch starts only if at least this much of the caller's deadline
    /// remains after its wait.
    pub minimum_attempt_ms: i64,
    /// A failure older than this is forgotten rather than retried.
    pub window_ms: i64,
}

/// The in-process renewal timer's waits.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaRenewalTimerConfig {
    /// A waiting timer looks at the wall clock again at least this often, so a
    /// long sleep or a wall-clock change cannot leave it far from its due time.
    pub maximum_wait_ms: i64,
    /// While a manual approval holds the approval browser, the timer looks
    /// again after this.
    pub manual_recheck_ms: i64,
    /// After an attempt ended without a result, the timer tries again after
    /// these waits, at most once each per grant generation.
    pub retry_ms: Vec<i64>,
}

/// ABEMA's renewal schedule.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaRenewalPolicy {
    /// The first attempt's lead before natural expiry.
    pub lead_ms: i64,
    /// Early attempts' leads before natural expiry, earliest first. None is
    /// due before half the grant's accepted lifetime.
    pub early_steps_ms: Vec<i64>,
    /// Attempts at or after natural expiry before the plan is exhausted.
    pub expired_attempts: i32,
    /// The wait after the first expired attempt failed retryably.
    pub first_expired_retry_ms: i64,
    /// The wait after a later expired attempt failed retryably.
    pub expired_retry_ms: i64,
    pub retry: AbemaRenewalRetryConfig,
    pub timer: AbemaRenewalTimerConfig,
}

/// ABEMA's renewal schedule.
#[export]
pub fn abema_renewal_policy() -> AbemaRenewalPolicy {
    AbemaRenewalPolicy {
        lead_ms: LEAD_MS,
        early_steps_ms: EARLY_STEPS_MS.to_vec(),
        expired_attempts: EXPIRED_ATTEMPTS,
        first_expired_retry_ms: FIRST_EXPIRED_RETRY_MS,
        expired_retry_ms: EXPIRED_RETRY_MS,
        retry: AbemaRenewalRetryConfig {
            backoff_ms: vec![2_000, 5_000, 15_000],
            minimum_attempt_ms: 20_000,
            // A readiness request's own limit.
            window_ms: 90_000,
        },
        timer: AbemaRenewalTimerConfig {
            maximum_wait_ms: 5 * 60_000,
            manual_recheck_ms: 30_000,
            retry_ms: vec![30_000, 2 * 60_000],
        },
    }
}

/// How a saved grant is renewed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaRenewalMethod {
    /// ABEMA's sign-in page in the approval browser, with the account's
    /// own session there.
    Browser,
    /// ABEMA's bearer renewal with the account's device session (#1989,
    /// `abema_device_renewal_answer`), without a browser.
    DeviceSession,
}

/// How a saved grant is renewed: with its device session when it has one
/// (`AbemaGrantInfo::device_session`, a TV's QR sign-in), otherwise in the
/// approval browser.
#[export]
pub fn abema_renewal_method(device_session: bool) -> AbemaRenewalMethod {
    if device_session {
        AbemaRenewalMethod::DeviceSession
    } else {
        AbemaRenewalMethod::Browser
    }
}

/// Whether a device renewal's answer shows ABEMA temporarily unavailable
/// (429, 5xx or an unread body), so a temporary failure is safe to retry:
/// a host passes it, or its own transport evidence, as
/// `abema_renewal_verdict`'s `transport_retryable`.
#[export]
pub fn abema_device_renewal_retryable(renewal: AbemaDeviceRenewal) -> bool {
    renewal == AbemaDeviceRenewal::Temporary
}

/// A device renewal's answer once the TV has read its `Set-Cookie` headers
/// (`reveal_abema_device_session_cookie`, `session_kept` when a session
/// cookie is left to save): a renewed bearer whose answer deleted the
/// session cookie is signed out, as nothing could renew it again, so the TV
/// saves none of it and the user signs in again. Any other answer stays.
#[export]
pub fn abema_device_renewal_session(
    renewal: AbemaDeviceRenewal,
    session_kept: bool,
) -> AbemaDeviceRenewal {
    if renewal == AbemaDeviceRenewal::Renewed && !session_kept {
        AbemaDeviceRenewal::SignedOut
    } else {
        renewal
    }
}

/// Whether a device session's renewal, saved as soon as ABEMA answered (its
/// newest cookie may be the only one that still works), is undone when a
/// later step of verifying it ends the renewal
/// (`abema_renewal_candidate_verdict`): only when ABEMA refused the renewed
/// bearer for the account, its profile rejected or naming another account,
/// or its email unregistered or rejected. An inconclusive check, a failed
/// request and a step that goes on keep it.
#[export]
pub fn abema_device_renewal_undone(step: AbemaRenewalCandidateStep) -> bool {
    use AbemaAccountCheck as C;
    use AbemaRenewalCandidateStep as S;
    matches!(
        step,
        S::Profile {
            check: C::ProfileRejected | C::IdentityMismatch,
        } | S::Email {
            check: C::EmailUnregistered | C::EmailRejected,
        }
    )
}

/// One accepted grant: its generation number and when it was accepted and
/// naturally expires (epoch milliseconds). Public scheduling metadata only.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaGrantGeneration {
    pub generation: i64,
    pub accepted_wall_ms: i64,
    pub expires_wall_ms: i64,
}

/// Early attempt times before natural expiry, earliest first and without
/// repeats: the policy's leads before expiry, but none before half the
/// accepted lifetime, so a short-lived grant cannot chain renewals.
#[export]
pub fn abema_renewal_due_times(generation: AbemaGrantGeneration) -> Vec<i64> {
    let half = generation.accepted_wall_ms.wrapping_add(
        generation
            .expires_wall_ms
            .wrapping_sub(generation.accepted_wall_ms)
            / 2,
    );
    let mut times = Vec::with_capacity(EARLY_STEPS_MS.len());
    for step in EARLY_STEPS_MS {
        let time = half.max(generation.expires_wall_ms.wrapping_sub(step));
        if !times.contains(&time) {
            times.push(time);
        }
    }
    times
}

/// When a new plan's first attempt is due: the earliest early attempt time.
#[export]
pub fn abema_renewal_due_wall_ms(generation: AbemaGrantGeneration) -> i64 {
    abema_renewal_due_times(generation)[0]
}

/// Whether a grant expiring at `expires_wall_ms` is within `lead_ms` (at most
/// the policy's lead, at least zero) of expiry, or past it, at `now_wall_ms`.
#[export]
pub fn abema_renewal_lead_reached(expires_wall_ms: i64, now_wall_ms: i64, lead_ms: i64) -> bool {
    now_wall_ms >= expires_wall_ms.wrapping_sub(lead_ms.clamp(0, LEAD_MS))
}

/// Where a renewal plan stands.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaRenewalDisposition {
    /// Waiting for its first attempt.
    Due,
    /// Waiting for a later attempt.
    Retry,
    /// An attempt is running.
    Running,
    /// The grant was renewed.
    Completed,
    /// An attempt was interrupted (for example the process died).
    DeferredInterrupted,
    DeferredStop,
    DeferredInteraction,
    DeferredStorage,
    DeferredFailure,
    DeferredCleanup,
    /// Every expired attempt failed retryably.
    Exhausted,
}

impl AbemaRenewalDisposition {
    fn pending(self) -> bool {
        matches!(self, Self::Due | Self::Retry)
    }
}

/// One saved grant's renewal plan, which a host persists (Android keeps it in
/// a renewal job ledger). `attempts` counts provider attempts at or after
/// natural expiry; `early_attempts` those made while the grant was unexpired.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaRenewalPlan {
    pub generation: AbemaGrantGeneration,
    pub due_wall_ms: i64,
    pub attempts: i32,
    pub early_attempts: i32,
    pub disposition: AbemaRenewalDisposition,
}

/// What reconciling a plan with the current grant does.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaRenewalReconciled {
    /// There is no grant: the instance has no plan.
    Removed,
    /// The plan stays as it is.
    Kept,
    /// The plan moves to `plan`'s due time; it needs a new schedule.
    Rescheduled { plan: AbemaRenewalPlan },
    /// A new grant generation: `plan` replaces any earlier plan and needs a
    /// new schedule.
    Started { plan: AbemaRenewalPlan },
}

/// Reconcile an instance's plan (`None`: it has none) with its current grant
/// generation (`None`: no grant). A repeated reconcile keeps the plan; an
/// untouched plan due later than the early due time (one saved before early
/// renewal) moves to it.
#[export]
pub fn abema_renewal_reconcile(
    plan: Option<AbemaRenewalPlan>,
    generation: Option<AbemaGrantGeneration>,
) -> AbemaRenewalReconciled {
    let Some(generation) = generation else {
        return AbemaRenewalReconciled::Removed;
    };
    let due = abema_renewal_due_wall_ms(generation);
    match plan {
        Some(prior) if prior.generation == generation => {
            if prior.disposition != AbemaRenewalDisposition::Due
                || prior.attempts != 0
                || prior.due_wall_ms <= due
            {
                AbemaRenewalReconciled::Kept
            } else {
                AbemaRenewalReconciled::Rescheduled {
                    plan: AbemaRenewalPlan {
                        due_wall_ms: due,
                        ..prior
                    },
                }
            }
        }
        _ => AbemaRenewalReconciled::Started {
            plan: AbemaRenewalPlan {
                generation,
                due_wall_ms: due,
                attempts: 0,
                early_attempts: 0,
                disposition: AbemaRenewalDisposition::Due,
            },
        },
    }
}

/// Whether a stored plan is one the rules could have produced (Android's
/// `AbemaRenewalJobEntry` checks): a positive generation accepted at or
/// after the epoch and expiring after it, due no earlier than the lead
/// before expiry, attempt counts within their limits, a waiting first
/// attempt with no attempts, a running or retrying plan with at least one,
/// and a retry with an expired attempt left.
#[export]
pub fn abema_renewal_plan_valid(plan: AbemaRenewalPlan) -> bool {
    use AbemaRenewalDisposition as D;
    let AbemaRenewalPlan {
        generation,
        due_wall_ms,
        attempts,
        early_attempts,
        disposition,
    } = plan;
    let used = attempts.saturating_add(early_attempts);
    generation.generation > 0
        && generation.accepted_wall_ms >= 0
        && generation.expires_wall_ms > generation.accepted_wall_ms
        && due_wall_ms >= generation.expires_wall_ms - LEAD_MS
        && (0..=EXPIRED_ATTEMPTS).contains(&attempts)
        && (0..=EARLY_ATTEMPTS).contains(&early_attempts)
        && (disposition != D::Due || used == 0)
        && (disposition != D::Running || used > 0)
        && (disposition != D::Retry || attempts < EXPIRED_ATTEMPTS && used > 0)
}

/// A stored plan as a new process finds it: an attempt that was running when
/// the last one stopped was interrupted.
#[export]
pub fn abema_renewal_recovered(plan: AbemaRenewalPlan) -> AbemaRenewalPlan {
    if plan.disposition == AbemaRenewalDisposition::Running {
        AbemaRenewalPlan {
            disposition: AbemaRenewalDisposition::DeferredInterrupted,
            ..plan
        }
    } else {
        plan
    }
}

/// Defer a waiting or running plan that can no longer run (for example its
/// attempt was refused), or `None`: the plan is settled, or `disposition`
/// is not a deferral.
#[export]
pub fn abema_renewal_defer(
    plan: AbemaRenewalPlan,
    disposition: AbemaRenewalDisposition,
) -> Option<AbemaRenewalPlan> {
    use AbemaRenewalDisposition as D;
    let deferral = matches!(
        disposition,
        D::DeferredInterrupted
            | D::DeferredStop
            | D::DeferredInteraction
            | D::DeferredStorage
            | D::DeferredFailure
            | D::DeferredCleanup
    );
    (deferral && (plan.disposition.pending() || plan.disposition == D::Running)).then_some(
        AbemaRenewalPlan {
            disposition,
            ..plan
        },
    )
}

/// A provider attempt a plan admitted: its number among the plan's early or
/// expired attempts.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaRenewalAttempt {
    pub number: i32,
    pub early: bool,
}

/// An admitted attempt and the plan to persist before starting it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaRenewalConsumed {
    pub plan: AbemaRenewalPlan,
    pub attempt: AbemaRenewalAttempt,
}

/// Admit one provider attempt for `generation` at `wall_ms`, or `None`: the
/// plan is not waiting, belongs to another generation, is not due yet, or
/// has used its early (before natural expiry) or expired attempts.
#[export]
pub fn abema_renewal_consume(
    plan: AbemaRenewalPlan,
    generation: AbemaGrantGeneration,
    wall_ms: i64,
) -> Option<AbemaRenewalConsumed> {
    if !plan.disposition.pending() || plan.generation != generation || wall_ms < plan.due_wall_ms {
        return None;
    }
    let early = wall_ms < generation.expires_wall_ms;
    let next = if early {
        if plan.early_attempts >= EARLY_ATTEMPTS {
            return None;
        }
        AbemaRenewalPlan {
            early_attempts: plan.early_attempts + 1,
            disposition: AbemaRenewalDisposition::Running,
            ..plan
        }
    } else {
        if plan.attempts >= EXPIRED_ATTEMPTS {
            return None;
        }
        AbemaRenewalPlan {
            attempts: plan.attempts + 1,
            disposition: AbemaRenewalDisposition::Running,
            ..plan
        }
    };
    Some(AbemaRenewalConsumed {
        plan: next,
        attempt: AbemaRenewalAttempt {
            number: if early {
                next.early_attempts
            } else {
                next.attempts
            },
            early,
        },
    })
}

/// A settled plan. `reschedule`: it waits for a new due time and needs a new
/// schedule.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaRenewalSettled {
    pub plan: AbemaRenewalPlan,
    pub reschedule: bool,
}

/// Settle a running attempt with the disposition its result means
/// (`abema_renewal_verdict`), at `wall_ms`. `None`: the attempt is not this
/// plan's running one, or the disposition is not a settlement (only
/// `Completed`, `Exhausted` and the deferrals are, and only a
/// `DeferredFailure` may be `retry_safe`).
///
/// An early attempt that did not renew while the grant is unexpired tries the
/// next early time still ahead, then natural expiry, unless it completed,
/// left its cleanup unconfirmed or failed in storage. At or after expiry a
/// retry-safe failure waits 2 minutes after the first attempt and 10 minutes
/// otherwise, until the third is exhausted; a wall clock before the grant's
/// acceptance, or a due time past the range, defers it as a failure instead.
#[export]
pub fn abema_renewal_settle(
    plan: AbemaRenewalPlan,
    attempt: AbemaRenewalAttempt,
    disposition: AbemaRenewalDisposition,
    wall_ms: i64,
    retry_safe: bool,
) -> Option<AbemaRenewalSettled> {
    use AbemaRenewalDisposition as D;
    if matches!(disposition, D::Due | D::Running | D::Retry)
        || retry_safe && disposition != D::DeferredFailure
    {
        return None;
    }
    let count = if attempt.early {
        plan.early_attempts
    } else {
        plan.attempts
    };
    if count != attempt.number || plan.disposition != D::Running {
        return None;
    }
    let generation = plan.generation;
    let fallback = attempt.early
        && wall_ms < generation.expires_wall_ms
        && !matches!(
            disposition,
            D::Completed | D::DeferredCleanup | D::DeferredStorage
        );
    let settled = |plan, reschedule| Some(AbemaRenewalSettled { plan, reschedule });
    if fallback {
        let later = if plan.early_attempts >= EARLY_ATTEMPTS {
            None
        } else {
            abema_renewal_due_times(generation)
                .into_iter()
                .find(|time| *time > wall_ms && *time > plan.due_wall_ms)
        };
        return settled(
            AbemaRenewalPlan {
                due_wall_ms: later.unwrap_or(generation.expires_wall_ms),
                disposition: D::Retry,
                ..plan
            },
            true,
        );
    }
    if !retry_safe {
        return settled(
            AbemaRenewalPlan {
                disposition,
                ..plan
            },
            false,
        );
    }
    if plan.attempts >= EXPIRED_ATTEMPTS {
        return settled(
            AbemaRenewalPlan {
                disposition: D::Exhausted,
                ..plan
            },
            false,
        );
    }
    let wait = if plan.attempts == 1 {
        FIRST_EXPIRED_RETRY_MS
    } else {
        EXPIRED_RETRY_MS
    };
    let from = wall_ms.max(plan.due_wall_ms);
    if wall_ms < generation.accepted_wall_ms || from > i64::MAX - wait {
        return settled(
            AbemaRenewalPlan {
                disposition: D::DeferredFailure,
                ..plan
            },
            false,
        );
    }
    settled(
        AbemaRenewalPlan {
            due_wall_ms: from + wait,
            disposition: D::Retry,
            ..plan
        },
        true,
    )
}

/// How a renewal attempt ended.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaRenewalResult {
    Success,
    InteractionRequired,
    Cancelled,
    TemporaryFailure,
    StorageFailure,
}

/// The result a renewal joined to a failed sign-in ends with, by the
/// sign-in's failure (Android's `AbemaAccountConnectionController`): storage
/// and cancellation as they are; a refusal, an unverified or expired grant
/// or the time limit needs the user; anything else is temporary.
#[export]
pub fn abema_renewal_failure_result(failure: AbemaAccountFailure) -> AbemaRenewalResult {
    use AbemaAccountFailure as F;
    match failure {
        F::StorageFailed => AbemaRenewalResult::StorageFailure,
        F::Cancelled => AbemaRenewalResult::Cancelled,
        F::Refused | F::NotVerified | F::Expired | F::TimeLimitReached => {
            AbemaRenewalResult::InteractionRequired
        }
        F::Temporary | F::CleanupFailed => AbemaRenewalResult::TemporaryFailure,
    }
}

/// One step of verifying an automatic renewal's candidate grant, in order.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaRenewalCandidateStep {
    /// The renewal browser closed, with a candidate grant or without.
    Delivered { present: bool },
    /// A device session's renewal answered (`abema_device_renewal_answer`),
    /// in place of the browser; a renewed bearer is the candidate.
    DeviceAnswer { renewal: AbemaDeviceRenewal },
    /// Whether the candidate's bearer decodes to its stated expiry.
    Decoded { consistent: bool },
    /// The candidate's profile check.
    Profile { check: AbemaAccountCheck },
    /// The candidate's email registration check.
    Email { check: AbemaAccountCheck },
    /// Whether the candidate is the saved account's user, still `eligible`
    /// (the renewal current and the candidate before its own expiry), and
    /// expires later than the saved grant (`extends`).
    Adoption {
        same_user: bool,
        eligible: bool,
        extends: bool,
    },
    /// An account step failed.
    Failed { failure: AbemaAccountFailure },
}

/// How a candidate step ends the renewal, or `None` to go on (after
/// [`AbemaRenewalCandidateStep::Adoption`], to replace the saved grant).
/// A device session that ABEMA signed out needs the user to sign in again;
/// any other device answer but a renewed bearer fails temporarily (whether
/// that is safe to retry is `abema_device_renewal_retryable`).
/// No candidate, a failed profile or email check, a renewal no longer
/// eligible and a candidate that does not extend the saved grant fail
/// temporarily; one that does not decode as stated is cancelled. A different
/// registered account needs the user to choose it while still eligible, and
/// is cancelled otherwise. A failed account step is a storage failure or a
/// cancellation as it was, and temporary otherwise (Android's
/// `AbemaAccountRenewalOperation`).
#[export]
pub fn abema_renewal_candidate_verdict(
    step: AbemaRenewalCandidateStep,
) -> Option<AbemaRenewalResult> {
    use AbemaRenewalCandidateStep as S;
    use AbemaRenewalResult as R;
    match step {
        S::Delivered { present: false } => Some(R::TemporaryFailure),
        S::DeviceAnswer { renewal } => match renewal {
            AbemaDeviceRenewal::Renewed => None,
            AbemaDeviceRenewal::SignedOut => Some(R::InteractionRequired),
            AbemaDeviceRenewal::Temporary | AbemaDeviceRenewal::Refused => {
                Some(R::TemporaryFailure)
            }
        },
        S::Decoded { consistent: false } => Some(R::Cancelled),
        S::Profile { check } | S::Email { check } if check != AbemaAccountCheck::Verified => {
            Some(R::TemporaryFailure)
        }
        S::Adoption {
            same_user: false,
            eligible,
            ..
        } => Some(if eligible {
            R::InteractionRequired
        } else {
            R::Cancelled
        }),
        S::Adoption {
            eligible: false, ..
        }
        | S::Adoption { extends: false, .. } => Some(R::TemporaryFailure),
        S::Failed { failure } => Some(match failure {
            AbemaAccountFailure::StorageFailed => R::StorageFailure,
            AbemaAccountFailure::Cancelled => R::Cancelled,
            _ => R::TemporaryFailure,
        }),
        _ => None,
    }
}

/// A renewal attempt's result and whether its cleanup was confirmed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaRenewalOutcome {
    pub result: AbemaRenewalResult,
    pub cleanup_confirmed: bool,
}

/// What an attempt's outcome means for its plan.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaRenewalVerdict {
    pub disposition: AbemaRenewalDisposition,
    /// The failure may be retried after a wait (`abema_renewal_settle`).
    pub retry_safe: bool,
}

/// What a job's attempt outcome means. An unconfirmed cleanup defers it
/// whatever the result. Only a temporary failure with confirmed cleanup, while
/// the attempt is still current (not stopped, its grant unchanged), whose
/// transport failure showed the provider temporarily unavailable
/// (`transport_retryable`), is safe to retry.
#[export]
pub fn abema_renewal_verdict(
    outcome: AbemaRenewalOutcome,
    attempt_current: bool,
    transport_retryable: bool,
) -> AbemaRenewalVerdict {
    use AbemaRenewalDisposition as D;
    use AbemaRenewalResult as R;
    let disposition = if !outcome.cleanup_confirmed {
        D::DeferredCleanup
    } else {
        match outcome.result {
            R::Success => D::Completed,
            R::InteractionRequired => D::DeferredInteraction,
            R::StorageFailure => D::DeferredStorage,
            R::Cancelled => D::DeferredStop,
            R::TemporaryFailure => D::DeferredFailure,
        }
    };
    AbemaRenewalVerdict {
        disposition,
        retry_safe: attempt_current
            && outcome.cleanup_confirmed
            && outcome.result == R::TemporaryFailure
            && transport_retryable,
    }
}

/// How another caller's renewal that a job joined stands.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaRenewalCompletion {
    /// Retired without a result (for example its owner cancelled it).
    Absent,
    Pending,
    CleanupUnconfirmed,
    Ready,
    /// A final failure.
    Failure,
    TemporaryFailure,
    InteractionRequired,
    StorageFailure,
}

/// A joined renewal's result as the job's own outcome.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaJoinedRenewal {
    pub outcome: AbemaRenewalOutcome,
    /// The outcome carries the joined renewal's diagnostic (and so its
    /// transport evidence); otherwise it has none.
    pub diagnostic: bool,
}

/// Adopt a joined renewal's published result (`None`: unreadable) as the
/// job's own outcome; `None` while it is still in flight. A job that stopped
/// observing, or whose joined renewal retired without a result, settles as
/// cancelled with confirmed cleanup. A final failure reads as a temporary one
/// without evidence, so only the job's own plan decides any retry.
#[export]
pub fn abema_joined_renewal_outcome(
    completion: Option<AbemaRenewalCompletion>,
) -> Option<AbemaJoinedRenewal> {
    use AbemaRenewalCompletion as C;
    use AbemaRenewalResult as R;
    let (result, cleanup_confirmed, diagnostic) = match completion.unwrap_or(C::Absent) {
        C::Pending => return None,
        C::Ready => (R::Success, true, false),
        C::TemporaryFailure => (R::TemporaryFailure, true, true),
        C::InteractionRequired => (R::InteractionRequired, true, true),
        C::StorageFailure => (R::StorageFailure, true, true),
        C::CleanupUnconfirmed => (R::TemporaryFailure, false, true),
        C::Failure => (R::TemporaryFailure, true, false),
        C::Absent => (R::Cancelled, true, false),
    };
    Some(AbemaJoinedRenewal {
        outcome: AbemaRenewalOutcome {
            result,
            cleanup_confirmed,
        },
        diagnostic,
    })
}

/// Why a foreground renewal is relaunched.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaRenewalRetryReason {
    TemporaryFailure,
    Cancelled,
}

/// Whether a foreground renewal's outcome is retried, and why. Retried: a
/// temporary failure (including an owner change) and a cancellation the caller
/// did not request (`owner_cancelled` false), each with confirmed cleanup.
/// Never retried: an unconfirmed cleanup, a refused clock (`clock_refused`)
/// or the approval browser refusing admission (`admission_refused`, for
/// example while a manual approval holds it). Other results are final.
#[export]
pub fn abema_renewal_retry_reason(
    outcome: AbemaRenewalOutcome,
    owner_cancelled: bool,
    clock_refused: bool,
    admission_refused: bool,
) -> Option<AbemaRenewalRetryReason> {
    if !outcome.cleanup_confirmed || owner_cancelled || clock_refused || admission_refused {
        return None;
    }
    match outcome.result {
        AbemaRenewalResult::TemporaryFailure => Some(AbemaRenewalRetryReason::TemporaryFailure),
        AbemaRenewalResult::Cancelled => Some(AbemaRenewalRetryReason::Cancelled),
        _ => None,
    }
}

/// One instance's foreground retries for one account scope. Start from `None`
/// (no retries); a host keeps one per instance and passes `None` when the
/// scope changed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub struct AbemaRenewalRetryState {
    /// Relaunches so far.
    pub retries: i32,
    /// When the last attempt failed (monotonic), until a relaunch.
    pub failed_ms: Option<i64>,
    /// Why the last failure is retried, if it is.
    pub reason: Option<AbemaRenewalRetryReason>,
}

/// One input to the foreground retries.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaRenewalRetryEvent {
    /// A renewal ended (`None`: the clock was unreadable). `reason` is
    /// `abema_renewal_retry_reason` of its outcome.
    Completed {
        now_ms: Option<i64>,
        success: bool,
        reason: Option<AbemaRenewalRetryReason>,
    },
    /// A caller with this deadline asks to renew.
    Decide {
        now_ms: Option<i64>,
        deadline_ms: i64,
    },
    /// A relaunch started.
    Launched,
}

/// The result of one [`AbemaRenewalRetryEvent`].
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaRenewalRetryOutcome {
    /// Recorded.
    Done,
    /// No retry applies: reserve the renewal as usual, which starts a fresh
    /// loop (the host forgets this one) when it launches.
    Ordinary,
    /// A retry is waiting for its backoff: report that work is in progress.
    Wait,
    /// Too little of the caller's deadline would remain: the result stays a
    /// temporary failure.
    Stop,
    /// Relaunch now; this is relaunch number `attempt`.
    Relaunch {
        attempt: i32,
        reason: AbemaRenewalRetryReason,
    },
}

/// Foreground retries after events, with one outcome per event.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AbemaRenewalRetryApplied {
    pub state: Option<AbemaRenewalRetryState>,
    pub outcomes: Vec<AbemaRenewalRetryOutcome>,
}

/// Apply events in order to an instance's foreground retries.
///
/// A success, an unreadable clock or a negative time forgets the loop; any
/// other end records its failure. A decision on a recorded failure older than
/// the window, or with an unreadable or earlier clock, forgets the loop. After
/// the configured relaunches the result answers ordinarily.
#[export]
pub fn abema_renewal_retry_apply(
    config: AbemaRenewalRetryConfig,
    state: Option<AbemaRenewalRetryState>,
    events: Vec<AbemaRenewalRetryEvent>,
) -> AbemaRenewalRetryApplied {
    use AbemaRenewalRetryEvent as E;
    use AbemaRenewalRetryOutcome as O;
    let mut state = state;
    let outcomes = events
        .into_iter()
        .map(|event| match event {
            E::Completed {
                now_ms,
                success,
                reason,
            } => {
                match now_ms {
                    Some(now) if now >= 0 && !success => {
                        let mut next = state.unwrap_or_default();
                        next.failed_ms = Some(now);
                        next.reason = reason;
                        state = Some(next);
                    }
                    _ => state = None,
                }
                O::Done
            }
            E::Launched => {
                if let Some(loop_state) = state.as_mut() {
                    loop_state.retries = loop_state.retries.saturating_add(1);
                    loop_state.failed_ms = None;
                    loop_state.reason = None;
                }
                O::Done
            }
            E::Decide {
                now_ms,
                deadline_ms,
            } => {
                let Some(loop_state) = state else {
                    return O::Ordinary;
                };
                let (Some(failed), Some(reason)) = (loop_state.failed_ms, loop_state.reason) else {
                    return O::Ordinary;
                };
                let now = match now_ms {
                    Some(now) if now >= failed && now.wrapping_sub(failed) < config.window_ms => {
                        now
                    }
                    _ => {
                        state = None;
                        return O::Ordinary;
                    }
                };
                let Some(backoff) = usize::try_from(loop_state.retries)
                    .ok()
                    .and_then(|index| config.backoff_ms.get(index))
                else {
                    return O::Ordinary;
                };
                let due = failed.wrapping_add(*backoff);
                if deadline_ms.wrapping_sub(config.minimum_attempt_ms) < due.max(now) {
                    O::Stop
                } else if now < due {
                    O::Wait
                } else {
                    O::Relaunch {
                        attempt: loop_state.retries + 1,
                        reason,
                    }
                }
            }
        })
        .collect();
    AbemaRenewalRetryApplied { state, outcomes }
}

/// How one in-process timer attempt ended: the readiness coordinator's status,
/// or the timer's own ending.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaRenewalTimerResult {
    Ready,
    Launch,
    Wait,
    Failure,
    TemporaryFailure,
    InteractionRequired,
    StorageFailure,
    CleanupUnconfirmed,
    /// The grant changed or was removed before the attempt.
    Stale,
    /// Stopped before any result (for example the deadline passed, or
    /// admission was refused).
    Stopped,
    /// The deadline passed while waiting for a result (for example while the
    /// process was frozen).
    TimedOut,
    Error,
}

/// Whether the timer tries again after this result: a temporary failure, or a
/// stop or timeout before any result. Final, interaction, storage and cleanup
/// results are not retried.
#[export]
pub fn abema_renewal_timer_retries(result: AbemaRenewalTimerResult) -> bool {
    matches!(
        result,
        AbemaRenewalTimerResult::TemporaryFailure
            | AbemaRenewalTimerResult::Stopped
            | AbemaRenewalTimerResult::TimedOut
    )
}

/// The readiness status a renewal's result is published as (Android's
/// `AbemaRenewalOwnedAdmission.status`): success is ready, and a
/// cancellation is a temporary failure unless its owner retires it
/// ([`abema_renewal_retired`]).
#[export]
pub fn abema_renewal_readiness_status(result: AbemaRenewalResult) -> AbemaReadinessStatus {
    use AbemaReadinessStatus as S;
    match result {
        AbemaRenewalResult::Success => S::Ready,
        AbemaRenewalResult::InteractionRequired => S::InteractionRequired,
        AbemaRenewalResult::StorageFailure => S::StorageFailure,
        AbemaRenewalResult::TemporaryFailure | AbemaRenewalResult::Cancelled => S::TemporaryFailure,
    }
}

/// What a screen shows for a saved account's readiness `status` (Android's
/// `AbemaAccountReadiness` answer to Watch, Episodes and a feed's retry):
/// each final status as itself, and a renewal to launch or wait for as the
/// handoff, whose line says it is renewing.
#[export]
pub fn abema_readiness_screen(status: AbemaReadinessStatus) -> AbemaAccountReadiness {
    use AbemaAccountReadiness as R;
    use AbemaReadinessStatus as S;
    match status {
        S::Ready => R::Ready,
        S::Launch | S::Wait => R::Handoff,
        S::Failure => R::Failure,
        S::TemporaryFailure => R::TemporaryFailure,
        S::InteractionRequired => R::InteractionRequired,
        S::StorageFailure => R::StorageFailure,
        S::CleanupUnconfirmed => R::CleanupUnconfirmed,
    }
}

/// Whether a finished renewal is retired without a result: its owner
/// cancelled it (for example a sign-in took the browser, or the job system
/// stopped it) and its cleanup was confirmed, so it did not fail and the same
/// grant may renew again at once.
#[export]
pub fn abema_renewal_retired(
    result: AbemaRenewalResult,
    cleanup_confirmed: bool,
    owner_cancelled: bool,
) -> bool {
    result == AbemaRenewalResult::Cancelled && cleanup_confirmed && owner_cancelled
}

/// How a renewal published as `status` stands for a job that joined it: a
/// retired one has no result; a running one is pending; otherwise its result
/// (a success is ready, and a status that is not a result is a final failure).
#[export]
pub fn abema_renewal_completion(
    status: AbemaReadinessStatus,
    retired: bool,
) -> AbemaRenewalCompletion {
    use AbemaReadinessStatus as S;
    use AbemaRenewalCompletion as C;
    match status {
        _ if retired => C::Absent,
        S::Launch | S::Wait => C::Pending,
        S::CleanupUnconfirmed => C::CleanupUnconfirmed,
        S::Ready => C::Ready,
        S::TemporaryFailure => C::TemporaryFailure,
        S::InteractionRequired => C::InteractionRequired,
        S::StorageFailure => C::StorageFailure,
        S::Failure => C::Failure,
    }
}

/// How a timer attempt ended with the readiness status it observed: stale
/// when its grant changed or was removed meanwhile (`current` false),
/// otherwise that status.
#[export]
pub fn abema_renewal_timer_result(
    status: AbemaReadinessStatus,
    current: bool,
) -> AbemaRenewalTimerResult {
    use AbemaReadinessStatus as S;
    use AbemaRenewalTimerResult as T;
    match status {
        _ if !current => T::Stale,
        S::Ready => T::Ready,
        S::Launch => T::Launch,
        S::Wait => T::Wait,
        S::Failure => T::Failure,
        S::TemporaryFailure => T::TemporaryFailure,
        S::InteractionRequired => T::InteractionRequired,
        S::StorageFailure => T::StorageFailure,
        S::CleanupUnconfirmed => T::CleanupUnconfirmed,
    }
}

/// How long the timer waits for `remaining_ms`: at least zero and at most
/// `maximum_wait_ms`. `None` when the maximum is negative.
#[export]
pub fn abema_renewal_timer_wait_ms(remaining_ms: i64, maximum_wait_ms: i64) -> Option<i64> {
    (maximum_wait_ms >= 0).then(|| remaining_ms.clamp(0, maximum_wait_ms))
}
