//! ABEMA renewal admission (#1553): whether a caller's request for a saved
//! grant's renewal answers at once, waits, joins a renewal or launches one,
//! as Android's `AndroidAbemaRenewalReadiness.reserve`,
//! `AbemaRenewalRetryLoop` and `AbemaRenewalReadinessCoordinator` decide it.
//! One state holds the readiness memo ([`AbemaReadinessMemo`]), the
//! foreground retries of each instance ([`abema_renewal_retry_apply`]) and
//! the scope each remembered renewal renews, so a host keeps all three
//! behind one lock.
//!
//! The host reads the facts (its route owner, its saved record, the clock)
//! and keeps what each renewal carries (its ticket, account, operation and
//! diagnostics) under the work number this assigns. Bearers, grants and keys
//! never enter: a scope is an opaque id the host gives to each distinct
//! account scope (Android: its route pool and grant snapshot; desktop: its
//! saved grant, route and Forget epoch), and where the host compares
//! accounts it passes the matching work numbers. Times are the host's
//! monotonic clock (milliseconds).
//!
//! A request's facts are evaluated in Android's order: an instance poisoned
//! by an unconfirmed cleanup; claimed work an observer must join; the route
//! owner, the record's revision, the record and its consistency; the renewal
//! lead; the snapshot; then the retries; then the memo. A fact the host has
//! not read yet (`None`) is asked for ([`AbemaRenewalAdmissionAnswer::Need`]),
//! so a host whose reads may fail or take time reads each only once the
//! earlier ones passed. Claimed work is observed while the owner or the
//! record's revision is unread, and again when the revision is stale: a
//! renewal publishes its replacement only after claiming its work, so a host
//! that read a stale revision finds that claim here, under the same lock,
//! before a refusal can end it.

use crate::export;

use super::AbemaRenewalCompletion;
use super::abema::{
    AbemaRenewalRetryConfig, AbemaRenewalRetryEvent, AbemaRenewalRetryOutcome,
    AbemaRenewalRetryReason, AbemaRenewalRetryState, abema_renewal_policy,
    abema_renewal_retry_apply,
};
use super::abema_readiness::{
    AbemaReadinessAnswer, AbemaReadinessConfig, AbemaReadinessEvent, AbemaReadinessEvidence,
    AbemaReadinessMemo, AbemaReadinessStatus, abema_readiness_config,
};
use super::abema_session::AbemaAccountFailure;

/// The memo's lifetimes and the foreground retries' waits.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaRenewalAdmissionConfig {
    pub readiness: AbemaReadinessConfig,
    pub retry: AbemaRenewalRetryConfig,
}

/// Android's: [`abema_readiness_config`] and the renewal policy's retries.
#[export]
pub fn abema_renewal_admission_config() -> AbemaRenewalAdmissionConfig {
    AbemaRenewalAdmissionConfig {
        readiness: abema_readiness_config(),
        retry: abema_renewal_policy().retry,
    }
}

/// The instance and scope of one remembered renewal.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaRenewalWorkScope {
    pub work: i64,
    pub instance: String,
    pub scope: String,
}

/// An instance's foreground retries, for one scope.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaRenewalRetryScope {
    pub instance: String,
    pub scope: String,
    pub state: AbemaRenewalRetryState,
}

/// The device's renewal admission. Start from `None`.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash, Default)]
pub struct AbemaRenewalAdmissionState {
    pub memo: AbemaReadinessMemo,
    /// The scope of each work the memo lists.
    pub works: Vec<AbemaRenewalWorkScope>,
    /// At most one per instance.
    pub retries: Vec<AbemaRenewalRetryScope>,
    /// The last work number assigned.
    pub next_work: i64,
}

/// A fact a request needs, in the order they are asked for.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaRenewalFact {
    /// The caller's route owner is still the instance's (and its proof).
    OwnerCurrent,
    /// The saved record's revision is still the one read.
    RecordCurrent,
    /// A grant is saved.
    RecordPresent,
    /// The saved grant was accepted before now and its bearer decodes to its
    /// saved expiry.
    RecordConsistent,
    /// The renewal lead before natural expiry has been reached (or a debug
    /// trigger admits the record).
    LeadReached,
    /// The saved grant is still the one read, renewable now.
    SnapshotMatches,
}

/// What the host has read for a request; `None` is not read yet.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub struct AbemaRenewalFacts {
    /// An unconfirmed account cleanup quarantined the instance (until the
    /// process restarts).
    pub poisoned: bool,
    pub owner_current: Option<bool>,
    pub record_current: Option<bool>,
    pub record_present: Option<bool>,
    pub record_consistent: Option<bool>,
    pub lead_reached: Option<bool>,
    pub snapshot_matches: Option<bool>,
}

/// The retry a launch continues.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaRenewalRelaunch {
    pub attempt: i32,
    pub reason: AbemaRenewalRetryReason,
}

/// One call on the admission. `now_ms` is a fresh monotonic reading.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum AbemaRenewalAdmissionEvent {
    /// The facts of a request for `instance`, before its retries and memo.
    /// `claimed` lists the instance's work an observer joins (Android: any
    /// candidate of the caller's route pool), `target` the caller's own work
    /// a refusal ends. `foreground` is a readiness request without a renewal
    /// lead: claimed work does not hold it while the saved grant is usable.
    Admit {
        instance: String,
        facts: AbemaRenewalFacts,
        claimed: Vec<i64>,
        target: Vec<i64>,
        foreground: bool,
        now_ms: i64,
    },
    /// Reading a fact failed with an account failure (`None`: another
    /// error): the caller's own work ends.
    Fail {
        instance: String,
        failure: Option<AbemaAccountFailure>,
        /// Read when the failure was caught.
        poisoned: bool,
        target: Vec<i64>,
        now_ms: i64,
    },
    /// Whether the instance's retries relaunch this scope now. Only a
    /// remembered temporary failure of the scope with confirmed cleanup, or
    /// none, continues them. `now_ms` is `None` when the clock is unreadable.
    Decide {
        instance: String,
        scope: String,
        deadline_ms: i64,
        now_ms: Option<i64>,
    },
    /// The memo's check (Android's coordinator `check`): a launch assigns a
    /// work number.
    Check {
        instance: String,
        /// The sign-in profile (Android: approval slot) the renewal uses.
        profile: String,
        /// The conflict identity of its route, if any.
        route: Option<String>,
        scope: String,
        now_ms: i64,
        original_deadline_ms: i64,
    },
    /// The memo's relaunch, answering `Proceed` when the host may check.
    Relaunch {
        instance: String,
        profile: String,
        route: Option<String>,
        scope: String,
        now_ms: i64,
    },
    /// Every step at once, for a host that has read its facts: admit, then
    /// (with `retry`) decide, then relaunch or check. A `probe` launches
    /// nothing: the work is forgotten at once.
    Reserve {
        instance: String,
        profile: String,
        route: Option<String>,
        scope: String,
        facts: AbemaRenewalFacts,
        claimed: Vec<i64>,
        target: Vec<i64>,
        foreground: bool,
        retry: bool,
        probe: bool,
        now_ms: i64,
        deadline_ms: i64,
    },
    /// A launch of this scope started: a relaunch counts against its
    /// retries; an ordinary launch starts the instance's retries afresh.
    Started {
        instance: String,
        scope: String,
        relaunch: bool,
    },
    /// A renewal ended, before its result is published (`Finish`): its
    /// scope (`None`: unreadable, which forgets the instance's retries), the
    /// clock (`None`: unreadable), whether it succeeded and why it is retried
    /// (`abema_renewal_retry_reason`).
    Completed {
        instance: String,
        scope: Option<String>,
        now_ms: Option<i64>,
        success: bool,
        reason: Option<AbemaRenewalRetryReason>,
    },
    /// As [`AbemaReadinessEvent::Claim`].
    Claim { work: i64, now_ms: i64 },
    /// As [`AbemaReadinessEvent::Current`].
    Current { work: i64, now_ms: i64 },
    /// As [`AbemaReadinessEvent::CancelUnclaimed`].
    CancelUnclaimed { work: i64 },
    /// As [`AbemaReadinessEvent::Finish`].
    Finish {
        work: i64,
        result: AbemaReadinessStatus,
        cleanup_confirmed: bool,
        now_ms: i64,
    },
    /// As [`AbemaReadinessEvent::RetireCancelled`].
    RetireCancelled { work: i64 },
    /// As [`AbemaReadinessEvent::Invalidate`].
    Invalidate {
        instance: String,
        matching: Vec<i64>,
        now_ms: i64,
    },
    /// As [`AbemaReadinessEvent::ObserveClaimed`].
    ObserveClaimed {
        instance: String,
        matching: Vec<i64>,
        now_ms: i64,
    },
    /// As [`AbemaReadinessEvent::Busy`].
    Busy { profile: String, now_ms: i64 },
    /// The published completion of the one renewal of `instance` among
    /// `matching` ([`super::abema_readiness_evidence`]); reads no clock.
    Evidence {
        instance: String,
        matching: Vec<i64>,
    },
    /// The same for the instance's work with `scope`.
    ScopeEvidence { instance: String, scope: String },
}

/// The answer to one [`AbemaRenewalAdmissionEvent`].
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum AbemaRenewalAdmissionAnswer {
    /// Recorded.
    Done,
    /// Read this fact and ask again.
    Need {
        fact: AbemaRenewalFact,
    },
    /// Every fact passed: go on to the retries and the memo.
    Proceed,
    /// No renewal: nothing is saved, or no renewal is due.
    Ready,
    /// Refused without work.
    NoWork {
        status: AbemaReadinessStatus,
    },
    /// Existing work answers: claimed work's status, or the memo's
    /// remembered or refused result. With `usable_serves`, a usable saved
    /// grant answers ready instead (the host reads whether it is).
    Observed {
        status: AbemaReadinessStatus,
        usable_serves: bool,
    },
    /// A renewal is running or a retry waits: `join` is the caller's scope's
    /// renewal still running, if any.
    Wait {
        join: Option<i64>,
    },
    /// Launch this work, claimed by nobody yet; `relaunch` is the retry it
    /// continues.
    Launch {
        work: i64,
        relaunch: Option<AbemaRenewalRelaunch>,
    },
    /// A retry decision.
    Retry {
        outcome: AbemaRenewalRetryOutcome,
    },
    /// The memo's check or relaunch; `work` is the launched work.
    Decision {
        status: AbemaReadinessStatus,
        work: Option<i64>,
    },
    /// The answer to claim, current or busy.
    Holds {
        value: bool,
    },
    /// The observed claimed work's status, if there is such work.
    Claimed {
        status: Option<AbemaReadinessStatus>,
    },
    /// A finish found its work (`found`); `cleanup_refused` is the work's
    /// cleanup state afterwards.
    Finished {
        found: bool,
        cleanup_refused: bool,
    },
    Evidence {
        evidence: AbemaReadinessEvidence,
    },
}

/// The admission after events, with one answer per event.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaRenewalAdmissionApplied {
    pub state: AbemaRenewalAdmissionState,
    pub answers: Vec<AbemaRenewalAdmissionAnswer>,
}

use AbemaReadinessStatus as S;
use AbemaRenewalAdmissionAnswer as A;

/// Who asks for a reservation's memo step.
struct Asking<'a> {
    instance: &'a str,
    profile: &'a str,
    route: Option<&'a str>,
    scope: &'a str,
}

impl AbemaRenewalAdmissionState {
    fn memo_event(
        &mut self,
        config: &AbemaRenewalAdmissionConfig,
        event: AbemaReadinessEvent,
    ) -> AbemaReadinessAnswer {
        self.memo.apply(config.readiness, event)
    }

    /// The instance's remembered work with `scope`.
    fn same_scope(&self, instance: &str, scope: &str) -> Vec<i64> {
        self.works
            .iter()
            .filter(|work| work.instance == instance && work.scope == scope)
            .map(|work| work.work)
            .collect()
    }

    fn invalidate(
        &mut self,
        config: &AbemaRenewalAdmissionConfig,
        instance: &str,
        target: &[i64],
        now: i64,
    ) {
        self.memo_event(
            config,
            AbemaReadinessEvent::Invalidate {
                instance: instance.to_owned(),
                matching: target.to_vec(),
                now_ms: now,
            },
        );
    }

    /// Claimed work among `claimed`, as an observer's answer.
    fn observe(
        &mut self,
        config: &AbemaRenewalAdmissionConfig,
        instance: &str,
        claimed: &[i64],
        foreground: bool,
        now: i64,
    ) -> Option<AbemaRenewalAdmissionAnswer> {
        let answer = self.memo_event(
            config,
            AbemaReadinessEvent::ObserveClaimed {
                instance: instance.to_owned(),
                matching: claimed.to_vec(),
                now_ms: now,
            },
        );
        let AbemaReadinessAnswer::Observed {
            status: Some(status),
        } = answer
        else {
            return None;
        };
        Some(A::Observed {
            status,
            usable_serves: foreground && status == S::Wait,
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn admit(
        &mut self,
        config: &AbemaRenewalAdmissionConfig,
        instance: &str,
        facts: AbemaRenewalFacts,
        claimed: &[i64],
        target: &[i64],
        foreground: bool,
        now: i64,
    ) -> AbemaRenewalAdmissionAnswer {
        use AbemaRenewalFact as F;
        let refuse = |state: &mut Self, status: AbemaReadinessStatus| {
            state.invalidate(config, instance, target, now);
            A::NoWork { status }
        };
        if facts.poisoned {
            return refuse(self, S::CleanupUnconfirmed);
        }
        match facts.owner_current {
            None => {
                return self
                    .observe(config, instance, claimed, foreground, now)
                    .unwrap_or(A::Need {
                        fact: F::OwnerCurrent,
                    });
            }
            Some(false) => return refuse(self, S::Failure),
            Some(true) => {}
        }
        match facts.record_current {
            None => {
                return self
                    .observe(config, instance, claimed, foreground, now)
                    .unwrap_or(A::Need {
                        fact: F::RecordCurrent,
                    });
            }
            Some(false) => {
                return match self.observe(config, instance, claimed, foreground, now) {
                    Some(observed) => observed,
                    None => refuse(self, S::Failure),
                };
            }
            Some(true) => {}
        }
        let steps = [
            (facts.record_present, F::RecordPresent, A::Ready),
            (
                facts.record_consistent,
                F::RecordConsistent,
                A::NoWork { status: S::Failure },
            ),
            (facts.lead_reached, F::LeadReached, A::Ready),
            (
                facts.snapshot_matches,
                F::SnapshotMatches,
                A::NoWork { status: S::Failure },
            ),
        ];
        for (fact, name, refused) in steps {
            match fact {
                None => return A::Need { fact: name },
                Some(false) => {
                    self.invalidate(config, instance, target, now);
                    return refused;
                }
                Some(true) => {}
            }
        }
        A::Proceed
    }

    fn fail(
        &mut self,
        config: &AbemaRenewalAdmissionConfig,
        instance: &str,
        failure: Option<AbemaAccountFailure>,
        poisoned: bool,
        target: &[i64],
        now: i64,
    ) -> AbemaRenewalAdmissionAnswer {
        use AbemaAccountFailure as F;
        let status = match failure {
            Some(F::StorageFailed) => S::StorageFailure,
            Some(F::Cancelled) if poisoned => S::CleanupUnconfirmed,
            Some(F::Cancelled) => S::Failure,
            Some(F::CleanupFailed) => S::CleanupUnconfirmed,
            _ => S::TemporaryFailure,
        };
        self.invalidate(config, instance, target, now);
        A::NoWork { status }
    }

    fn retry_position(&self, instance: &str) -> Option<usize> {
        self.retries
            .iter()
            .position(|retry| retry.instance == instance)
    }

    /// Applies one retry event to the instance's retries for `scope`,
    /// keeping or forgetting them as the core decides.
    fn retry(
        &mut self,
        config: &AbemaRenewalAdmissionConfig,
        instance: &str,
        scope: &str,
        event: AbemaRenewalRetryEvent,
    ) -> AbemaRenewalRetryOutcome {
        let position = self
            .retry_position(instance)
            .filter(|&index| self.retries[index].scope == scope);
        let applied = abema_renewal_retry_apply(
            config.retry.clone(),
            position.map(|index| self.retries[index].state),
            vec![event],
        );
        match applied.state {
            None => self.retries.retain(|retry| retry.instance != instance),
            Some(state) => match position {
                Some(index) => self.retries[index].state = state,
                None => {
                    self.retries.retain(|retry| retry.instance != instance);
                    self.retries.push(AbemaRenewalRetryScope {
                        instance: instance.to_owned(),
                        scope: scope.to_owned(),
                        state,
                    });
                }
            },
        }
        applied
            .outcomes
            .into_iter()
            .next()
            .unwrap_or(AbemaRenewalRetryOutcome::Done)
    }

    fn decide(
        &mut self,
        config: &AbemaRenewalAdmissionConfig,
        instance: &str,
        scope: &str,
        deadline: i64,
        now: Option<i64>,
    ) -> AbemaRenewalRetryOutcome {
        let same = self.same_scope(instance, scope);
        let remembered = self.memo.evidence(instance, &same).completion;
        if !matches!(
            remembered,
            AbemaRenewalCompletion::Absent | AbemaRenewalCompletion::TemporaryFailure
        ) {
            return AbemaRenewalRetryOutcome::Ordinary;
        }
        let looping = self
            .retry_position(instance)
            .is_some_and(|index| self.retries[index].scope == scope);
        if !looping {
            return AbemaRenewalRetryOutcome::Ordinary;
        }
        match self.retry(
            config,
            instance,
            scope,
            AbemaRenewalRetryEvent::Decide {
                now_ms: now,
                deadline_ms: deadline,
            },
        ) {
            AbemaRenewalRetryOutcome::Done => AbemaRenewalRetryOutcome::Ordinary,
            outcome => outcome,
        }
    }

    fn check(
        &mut self,
        config: &AbemaRenewalAdmissionConfig,
        asking: &Asking<'_>,
        now: i64,
        original_deadline: i64,
    ) -> (AbemaReadinessStatus, Option<i64>) {
        self.next_work = self.next_work.wrapping_add(1);
        let work = self.next_work;
        let answer = self.memo_event(
            config,
            AbemaReadinessEvent::Check {
                instance: asking.instance.to_owned(),
                profile: asking.profile.to_owned(),
                route: asking.route.map(str::to_owned),
                same_scope: self.same_scope(asking.instance, asking.scope),
                now_ms: now,
                original_deadline_ms: original_deadline,
                work,
            },
        );
        let status = match answer {
            AbemaReadinessAnswer::Decision { status } => status,
            _ => S::Failure,
        };
        if status != S::Launch {
            return (status, None);
        }
        self.works.push(AbemaRenewalWorkScope {
            work,
            instance: asking.instance.to_owned(),
            scope: asking.scope.to_owned(),
        });
        (status, Some(work))
    }

    fn relaunch(
        &mut self,
        config: &AbemaRenewalAdmissionConfig,
        asking: &Asking<'_>,
        now: i64,
    ) -> Option<AbemaReadinessStatus> {
        let answer = self.memo_event(
            config,
            AbemaReadinessEvent::Relaunch {
                instance: asking.instance.to_owned(),
                profile: asking.profile.to_owned(),
                route: asking.route.map(str::to_owned),
                same_scope: self.same_scope(asking.instance, asking.scope),
                now_ms: now,
            },
        );
        match answer {
            AbemaReadinessAnswer::Proceed => None,
            AbemaReadinessAnswer::Decision { status } => Some(status),
            _ => Some(S::Failure),
        }
    }

    /// A memo answer other than a launch, as a reservation's: a wait joins
    /// the scope's renewal still running.
    fn answered(
        &self,
        asking: &Asking<'_>,
        status: AbemaReadinessStatus,
    ) -> AbemaRenewalAdmissionAnswer {
        if status != S::Wait {
            return A::Observed {
                status,
                usable_serves: false,
            };
        }
        let same = self.same_scope(asking.instance, asking.scope);
        let join = self
            .memo
            .entries
            .iter()
            .find(|entry| {
                entry.instance == asking.instance
                    && same.contains(&entry.work)
                    && AbemaReadinessMemo::holding(entry)
            })
            .map(|entry| entry.work);
        A::Wait { join }
    }

    #[allow(clippy::too_many_arguments)]
    fn reserve(
        &mut self,
        config: &AbemaRenewalAdmissionConfig,
        asking: &Asking<'_>,
        facts: AbemaRenewalFacts,
        claimed: &[i64],
        target: &[i64],
        foreground: bool,
        retry: bool,
        probe: bool,
        now: i64,
        deadline: i64,
    ) -> AbemaRenewalAdmissionAnswer {
        let admitted = self.admit(
            config,
            asking.instance,
            facts,
            claimed,
            target,
            foreground,
            now,
        );
        if admitted != A::Proceed {
            return admitted;
        }
        let mut relaunch = None;
        if retry {
            match self.decide(config, asking.instance, asking.scope, deadline, Some(now)) {
                AbemaRenewalRetryOutcome::Wait => return A::Wait { join: None },
                AbemaRenewalRetryOutcome::Stop => {
                    return A::NoWork {
                        status: S::TemporaryFailure,
                    };
                }
                AbemaRenewalRetryOutcome::Relaunch { attempt, reason } => {
                    relaunch = Some(AbemaRenewalRelaunch { attempt, reason });
                }
                AbemaRenewalRetryOutcome::Ordinary | AbemaRenewalRetryOutcome::Done => {}
            }
        }
        if relaunch.is_some()
            && let Some(status) = self.relaunch(config, asking, now)
        {
            return self.answered(asking, status);
        }
        match self.check(config, asking, now, deadline) {
            (S::Launch, Some(work)) => {
                if probe {
                    self.memo_event(config, AbemaReadinessEvent::CancelUnclaimed { work });
                }
                A::Launch { work, relaunch }
            }
            (status, _) => self.answered(asking, status),
        }
    }

    fn apply(
        &mut self,
        config: &AbemaRenewalAdmissionConfig,
        event: AbemaRenewalAdmissionEvent,
    ) -> AbemaRenewalAdmissionAnswer {
        use AbemaReadinessEvent as M;
        use AbemaRenewalAdmissionEvent as E;
        // The memo's own events, answered as it answers them.
        let memo = |state: &mut Self, event: M| match state.memo_event(config, event) {
            AbemaReadinessAnswer::Done | AbemaReadinessAnswer::Proceed => A::Done,
            AbemaReadinessAnswer::Holds { value } => A::Holds { value },
            AbemaReadinessAnswer::Observed { status } => A::Claimed { status },
            AbemaReadinessAnswer::Finished {
                found,
                cleanup_refused,
            } => A::Finished {
                found,
                cleanup_refused,
            },
            AbemaReadinessAnswer::Decision { status } => A::Decision { status, work: None },
        };
        match event {
            E::Admit {
                instance,
                facts,
                claimed,
                target,
                foreground,
                now_ms,
            } => self.admit(
                config, &instance, facts, &claimed, &target, foreground, now_ms,
            ),
            E::Fail {
                instance,
                failure,
                poisoned,
                target,
                now_ms,
            } => self.fail(config, &instance, failure, poisoned, &target, now_ms),
            E::Decide {
                instance,
                scope,
                deadline_ms,
                now_ms,
            } => A::Retry {
                outcome: self.decide(config, &instance, &scope, deadline_ms, now_ms),
            },
            E::Check {
                instance,
                profile,
                route,
                scope,
                now_ms,
                original_deadline_ms,
            } => {
                let asking = Asking {
                    instance: &instance,
                    profile: &profile,
                    route: route.as_deref(),
                    scope: &scope,
                };
                let (status, work) = self.check(config, &asking, now_ms, original_deadline_ms);
                A::Decision { status, work }
            }
            E::Relaunch {
                instance,
                profile,
                route,
                scope,
                now_ms,
            } => {
                let asking = Asking {
                    instance: &instance,
                    profile: &profile,
                    route: route.as_deref(),
                    scope: &scope,
                };
                match self.relaunch(config, &asking, now_ms) {
                    None => A::Proceed,
                    Some(status) => A::Decision { status, work: None },
                }
            }
            E::Reserve {
                instance,
                profile,
                route,
                scope,
                facts,
                claimed,
                target,
                foreground,
                retry,
                probe,
                now_ms,
                deadline_ms,
            } => self.reserve(
                config,
                &Asking {
                    instance: &instance,
                    profile: &profile,
                    route: route.as_deref(),
                    scope: &scope,
                },
                facts,
                &claimed,
                &target,
                foreground,
                retry,
                probe,
                now_ms,
                deadline_ms,
            ),
            E::Started {
                instance,
                scope,
                relaunch,
            } => {
                if relaunch {
                    if self
                        .retry_position(&instance)
                        .is_some_and(|index| self.retries[index].scope == scope)
                    {
                        self.retry(config, &instance, &scope, AbemaRenewalRetryEvent::Launched);
                    }
                } else {
                    self.retries.retain(|retry| retry.instance != instance);
                }
                A::Done
            }
            E::Completed {
                instance,
                scope,
                now_ms,
                success,
                reason,
            } => {
                match scope {
                    None => self.retries.retain(|retry| retry.instance != instance),
                    Some(scope) => {
                        self.retry(
                            config,
                            &instance,
                            &scope,
                            AbemaRenewalRetryEvent::Completed {
                                now_ms,
                                success,
                                reason,
                            },
                        );
                    }
                }
                A::Done
            }
            E::Claim { work, now_ms } => memo(self, M::Claim { work, now_ms }),
            E::Current { work, now_ms } => memo(self, M::Current { work, now_ms }),
            E::CancelUnclaimed { work } => memo(self, M::CancelUnclaimed { work }),
            E::Finish {
                work,
                result,
                cleanup_confirmed,
                now_ms,
            } => memo(
                self,
                M::Finish {
                    work,
                    result,
                    cleanup_confirmed,
                    now_ms,
                },
            ),
            E::RetireCancelled { work } => memo(self, M::RetireCancelled { work }),
            E::Invalidate {
                instance,
                matching,
                now_ms,
            } => memo(
                self,
                M::Invalidate {
                    instance,
                    matching,
                    now_ms,
                },
            ),
            E::ObserveClaimed {
                instance,
                matching,
                now_ms,
            } => memo(
                self,
                M::ObserveClaimed {
                    instance,
                    matching,
                    now_ms,
                },
            ),
            E::Busy { profile, now_ms } => memo(self, M::Busy { profile, now_ms }),
            E::Evidence { instance, matching } => A::Evidence {
                evidence: self.memo.evidence(&instance, &matching),
            },
            E::ScopeEvidence { instance, scope } => {
                let same = self.same_scope(&instance, &scope);
                A::Evidence {
                    evidence: self.memo.evidence(&instance, &same),
                }
            }
        }
    }
}

/// Apply events in order to the device's renewal admission (`None`: empty).
/// Work the memo no longer lists loses its scope.
#[export]
pub fn abema_renewal_admission_apply(
    config: AbemaRenewalAdmissionConfig,
    state: Option<AbemaRenewalAdmissionState>,
    events: Vec<AbemaRenewalAdmissionEvent>,
) -> AbemaRenewalAdmissionApplied {
    let mut state = state.unwrap_or_default();
    let answers = events
        .into_iter()
        .map(|event| {
            let answer = state.apply(&config, event);
            let memo = &state.memo;
            state
                .works
                .retain(|work| memo.entries.iter().any(|entry| entry.work == work.work));
            answer
        })
        .collect();
    AbemaRenewalAdmissionApplied { state, answers }
}
