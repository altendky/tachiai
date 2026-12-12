//! The ABEMA renewal readiness memo, as Android's
//! `AbemaRenewalReadinessCoordinator` keeps it: one renewal at a time per
//! sign-in profile (the profile's browser and its route are shared by its
//! renewals), and each result remembered for a cooldown so a resumed screen
//! does not start another at once. Android passes the approval slot (#1483)
//! the renewal's browser runs in: a slot's process holds one browser, since
//! its WebView route (the proxy override) is process-wide, so renewals in
//! different slots run at once and renewals in one slot take turns.
//! Renewals over one route take turns too (#1483): Android passes the
//! route's conflict identity, since its main process holds one route engine
//! per identity, which a foreground lease would take from a renewal job and
//! another configuration of the identity is refused while it is leased.
//! Desktop's profiles and routes are per instance, and it passes the
//! instance and no route.
//!
//! Hosts keep the memo between calls. Each renewal is known here only by a
//! number the host assigns (`work`); the host keeps what the work carries
//! (its one-shot ticket, scope, account projection and diagnostics) under
//! that number and drops what the memo no longer lists. Where Android's
//! coordinator compares a scope or runs a predicate over that work, the host
//! passes the numbers whose work matches. Times are the host's monotonic
//! clock (milliseconds). No ticket or account value enters the memo.

use crate::export;

use super::AbemaRenewalCompletion;

/// The memo's lifetimes and size.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaReadinessConfig {
    /// How long a launched renewal may run.
    pub lifetime_ms: i64,
    /// How long a result is remembered.
    pub cooldown_ms: i64,
    /// How long a temporary failure with confirmed cleanup is remembered:
    /// long enough to stop a resume loop, short enough that a deliberate
    /// Retry starts afresh.
    pub temporary_cooldown_ms: i64,
    /// The most renewals remembered at once.
    pub capacity: u32,
}

/// Android's lifetimes: 90 seconds to renew, a minute's memory (10 seconds
/// for a temporary failure), 32 renewals.
#[export]
pub fn abema_readiness_config() -> AbemaReadinessConfig {
    AbemaReadinessConfig {
        lifetime_ms: super::abema_session::ABEMA_RENEWAL_MS,
        cooldown_ms: 60_000,
        temporary_cooldown_ms: 10_000,
        capacity: 32,
    }
}

/// How long a finished renewal's result is remembered: a temporary failure
/// whose cleanup was confirmed briefly, anything else for the cooldown.
#[export]
pub fn abema_readiness_cooldown_ms(
    config: AbemaReadinessConfig,
    temporary: bool,
    cleanup_refused: bool,
) -> i64 {
    if temporary && !cleanup_refused {
        config.temporary_cooldown_ms.min(config.cooldown_ms)
    } else {
        config.cooldown_ms
    }
}

/// A readiness answer, or a remembered renewal's result.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaReadinessStatus {
    Ready,
    /// Renew now: the work is remembered.
    Launch,
    /// Other work holds the device, or this renewal is still running.
    Wait,
    Failure,
    TemporaryFailure,
    InteractionRequired,
    StorageFailure,
    /// The instance's account cleanup was not confirmed; only a restart
    /// clears it.
    CleanupUnconfirmed,
}

/// One remembered renewal.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaReadinessEntry {
    pub instance: String,
    /// The sign-in profile whose browser the renewal uses.
    pub profile: String,
    /// The conflict identity of the route the renewal uses, if it has one.
    pub route: Option<String>,
    pub work: i64,
    pub began_ms: i64,
    pub deadline_ms: i64,
    /// A renewal browser took the work.
    pub claimed: bool,
    /// Its owner released it with confirmed cleanup.
    pub released: bool,
    pub finished_ms: Option<i64>,
    /// The result once finished.
    pub terminal: AbemaReadinessStatus,
    pub cleanup_refused: bool,
}

/// The memo: remembered renewals, the latest clock reading, and whether the
/// clock ever went backwards (after which nothing launches or claims).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash, Default)]
pub struct AbemaReadinessMemo {
    pub entries: Vec<AbemaReadinessEntry>,
    pub last_ms: i64,
    pub refused_clock: bool,
}

/// One call on the memo. `now_ms` is a fresh clock reading.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum AbemaReadinessEvent {
    /// A caller asks for readiness of `instance`, whose renewals use the
    /// sign-in `profile`. `same_scope` lists the work with the caller's
    /// scope; `work` is a new number, remembered if this launches (the host
    /// then issues its ticket, and cancels the work unclaimed if it cannot).
    /// Other unfinished work of the instance is superseded; other work that
    /// holds the profile or the `route` makes the caller wait.
    Check {
        instance: String,
        profile: String,
        route: Option<String>,
        same_scope: Vec<i64>,
        now_ms: i64,
        original_deadline_ms: i64,
        work: i64,
    },
    /// The readiness retry loop asks to start the same scope again. A
    /// remembered temporary failure with confirmed cleanup is forgotten and
    /// the answer is `proceed`, after which the host checks again with a new
    /// clock reading; any other remembered or running work answers as a
    /// check would. It waits for, and never supersedes, other work of the
    /// profile or the route.
    Relaunch {
        instance: String,
        profile: String,
        route: Option<String>,
        same_scope: Vec<i64>,
        now_ms: i64,
    },
    /// Whether work holds the profile, as a check would answer `wait`.
    Busy { profile: String, now_ms: i64 },
    /// Unfinished work of `instance` among `matching` ends without a result.
    Invalidate {
        instance: String,
        matching: Vec<i64>,
        now_ms: i64,
    },
    /// A renewal browser takes the work.
    Claim { work: i64, now_ms: i64 },
    /// Whether the work is still running and before its deadline.
    Current { work: i64, now_ms: i64 },
    /// Claimed work of `instance` among `matching`, which an observer must
    /// join before reading a record it may have published tentatively.
    ObserveClaimed {
        instance: String,
        matching: Vec<i64>,
        now_ms: i64,
    },
    /// The work's owner reports its result (one of the results, else a
    /// failure) and whether its cleanup was confirmed.
    Finish {
        work: i64,
        result: AbemaReadinessStatus,
        cleanup_confirmed: bool,
        now_ms: i64,
    },
    /// Work nobody claimed is forgotten: no renewal failed.
    CancelUnclaimed { work: i64 },
    /// Claimed work its owner cancelled before the deadline, with confirmed
    /// cleanup, did not fail: its result is forgotten.
    RetireCancelled { work: i64 },
}

/// The answer to one [`AbemaReadinessEvent`].
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum AbemaReadinessAnswer {
    /// Recorded.
    Done,
    /// A check's or relaunch's answer.
    Decision { status: AbemaReadinessStatus },
    /// A relaunch may check again.
    Proceed,
    /// The answer to busy, claim or current.
    Holds { value: bool },
    /// The observed claimed work's status, if there is such work.
    Observed {
        status: Option<AbemaReadinessStatus>,
    },
    /// A finish found its work (`found`); `cleanup_refused` is the work's
    /// cleanup state afterwards.
    Finished { found: bool, cleanup_refused: bool },
}

/// The memo after events, with one answer per event.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaReadinessApplied {
    pub memo: AbemaReadinessMemo,
    pub answers: Vec<AbemaReadinessAnswer>,
}

fn decision(status: AbemaReadinessStatus) -> AbemaReadinessAnswer {
    AbemaReadinessAnswer::Decision { status }
}

/// Who asks: an instance, the sign-in profile and route its renewals use and
/// its work with the caller's scope.
struct Asking<'a> {
    instance: &'a str,
    profile: &'a str,
    route: Option<&'a str>,
    same_scope: &'a [i64],
}

impl Asking<'_> {
    /// Whether the entry's renewal uses the asker's profile or route.
    fn shares(&self, entry: &AbemaReadinessEntry) -> bool {
        entry.profile == self.profile
            || self.route.is_some() && entry.route.as_deref() == self.route
    }
}

impl AbemaReadinessMemo {
    /// A clock reading: an earlier or negative one refuses the clock for good.
    fn now(&mut self, value: i64) -> Option<i64> {
        if value < self.last_ms || value < 0 {
            self.refused_clock = true;
        }
        self.last_ms = self.last_ms.max(value);
        (!self.refused_clock).then_some(value)
    }

    fn prune(&mut self, config: AbemaReadinessConfig, now: i64) {
        for entry in &mut self.entries {
            if entry.finished_ms.is_none() && now >= entry.deadline_ms {
                entry.finished_ms = Some(now);
                entry.terminal = AbemaReadinessStatus::TemporaryFailure;
            }
        }
        self.entries.retain(|entry| {
            let expired = (!entry.claimed || entry.released)
                && entry.finished_ms.is_some_and(|ended| {
                    now.wrapping_sub(ended)
                        >= abema_readiness_cooldown_ms(
                            config,
                            entry.terminal == AbemaReadinessStatus::TemporaryFailure,
                            entry.cleanup_refused,
                        )
                });
            !expired
        });
    }

    pub(super) fn holding(entry: &AbemaReadinessEntry) -> bool {
        entry.finished_ms.is_none() || entry.claimed && !entry.released
    }

    fn position(&self, work: i64) -> Option<usize> {
        self.entries.iter().position(|entry| entry.work == work)
    }

    fn check(
        &mut self,
        config: AbemaReadinessConfig,
        asking: Asking<'_>,
        now: i64,
        original_deadline: i64,
        work: i64,
    ) -> AbemaReadinessAnswer {
        let Asking {
            instance,
            profile,
            route,
            same_scope,
        } = asking;
        let Some(now) = self.now(now) else {
            return decision(AbemaReadinessStatus::Failure);
        };
        self.prune(config, now);
        for entry in &mut self.entries {
            if entry.instance == instance
                && !same_scope.contains(&entry.work)
                && entry.finished_ms.is_none()
            {
                entry.finished_ms = Some(now);
            }
        }
        if let Some(entry) = self
            .entries
            .iter()
            .find(|entry| entry.instance == instance && same_scope.contains(&entry.work))
        {
            return decision(if entry.finished_ms.is_none() {
                AbemaReadinessStatus::Wait
            } else {
                entry.terminal
            });
        }
        if self
            .entries
            .iter()
            .any(|entry| asking.shares(entry) && Self::holding(entry))
        {
            return decision(AbemaReadinessStatus::Wait);
        }
        let capacity = usize::try_from(config.capacity).unwrap_or(usize::MAX);
        if self.entries.len() >= capacity
            || config.lifetime_ms <= 0
            || now > i64::MAX - config.lifetime_ms
            || original_deadline <= now
        {
            return decision(AbemaReadinessStatus::Failure);
        }
        if self.position(work).is_some() {
            return decision(AbemaReadinessStatus::Failure);
        }
        self.entries.push(AbemaReadinessEntry {
            instance: instance.to_owned(),
            profile: profile.to_owned(),
            route: route.map(str::to_owned),
            work,
            began_ms: now,
            deadline_ms: (now + config.lifetime_ms).min(original_deadline),
            claimed: false,
            released: false,
            finished_ms: None,
            terminal: AbemaReadinessStatus::Failure,
            cleanup_refused: false,
        });
        decision(AbemaReadinessStatus::Launch)
    }

    fn relaunch(
        &mut self,
        config: AbemaReadinessConfig,
        asking: Asking<'_>,
        now: i64,
    ) -> AbemaReadinessAnswer {
        let Asking {
            instance,
            same_scope,
            ..
        } = asking;
        let Some(now) = self.now(now) else {
            return decision(AbemaReadinessStatus::Failure);
        };
        self.prune(config, now);
        let previous = self
            .entries
            .iter()
            .position(|entry| entry.instance == instance && same_scope.contains(&entry.work));
        if let Some(index) = previous {
            let entry = &self.entries[index];
            if entry.finished_ms.is_none() {
                return decision(AbemaReadinessStatus::Wait);
            }
            if entry.terminal != AbemaReadinessStatus::TemporaryFailure
                || !entry.released
                || entry.cleanup_refused
            {
                return decision(entry.terminal);
            }
        }
        if self.entries.iter().enumerate().any(|(index, entry)| {
            Some(index) != previous && asking.shares(entry) && Self::holding(entry)
        }) {
            return decision(AbemaReadinessStatus::Wait);
        }
        if let Some(index) = previous {
            self.entries.remove(index);
        }
        AbemaReadinessAnswer::Proceed
    }

    pub(super) fn evidence(&self, instance: &str, matching: &[i64]) -> AbemaReadinessEvidence {
        use AbemaReadinessStatus as S;
        use AbemaRenewalCompletion as C;
        let mut found = self
            .entries
            .iter()
            .filter(|entry| entry.instance == instance && matching.contains(&entry.work));
        let (Some(entry), None) = (found.next(), found.next()) else {
            return AbemaReadinessEvidence {
                completion: C::Absent,
                work: None,
            };
        };
        let completion = if entry.cleanup_refused {
            C::CleanupUnconfirmed
        } else if entry.finished_ms.is_none() || !entry.released {
            return AbemaReadinessEvidence {
                completion: C::Pending,
                work: None,
            };
        } else {
            match entry.terminal {
                S::Ready if entry.claimed => C::Ready,
                S::TemporaryFailure => C::TemporaryFailure,
                S::InteractionRequired => C::InteractionRequired,
                S::StorageFailure => C::StorageFailure,
                _ => C::Failure,
            }
        };
        AbemaReadinessEvidence {
            completion,
            work: Some(entry.work),
        }
    }

    pub(super) fn apply(
        &mut self,
        config: AbemaReadinessConfig,
        event: AbemaReadinessEvent,
    ) -> AbemaReadinessAnswer {
        use AbemaReadinessAnswer as A;
        use AbemaReadinessEvent as E;
        use AbemaReadinessStatus as S;
        match event {
            E::Check {
                instance,
                profile,
                route,
                same_scope,
                now_ms,
                original_deadline_ms,
                work,
            } => self.check(
                config,
                Asking {
                    instance: &instance,
                    profile: &profile,
                    route: route.as_deref(),
                    same_scope: &same_scope,
                },
                now_ms,
                original_deadline_ms,
                work,
            ),
            E::Relaunch {
                instance,
                profile,
                route,
                same_scope,
                now_ms,
            } => self.relaunch(
                config,
                Asking {
                    instance: &instance,
                    profile: &profile,
                    route: route.as_deref(),
                    same_scope: &same_scope,
                },
                now_ms,
            ),
            E::Busy { profile, now_ms } => {
                let Some(now) = self.now(now_ms) else {
                    return A::Holds { value: true };
                };
                self.prune(config, now);
                A::Holds {
                    value: self
                        .entries
                        .iter()
                        .any(|entry| entry.profile == profile && Self::holding(entry)),
                }
            }
            E::Invalidate {
                instance,
                matching,
                now_ms,
            } => {
                let now = self.now(now_ms).unwrap_or(0);
                for entry in &mut self.entries {
                    if entry.instance == instance
                        && entry.finished_ms.is_none()
                        && matching.contains(&entry.work)
                    {
                        entry.finished_ms = Some(now);
                    }
                }
                A::Done
            }
            E::Claim { work, now_ms } => {
                let Some(now) = self.now(now_ms) else {
                    return A::Holds { value: false };
                };
                let Some(entry) = self.position(work).map(|index| &mut self.entries[index]) else {
                    return A::Holds { value: false };
                };
                if entry.claimed
                    || entry.finished_ms.is_some()
                    || now < entry.began_ms
                    || now >= entry.deadline_ms
                {
                    return A::Holds { value: false };
                }
                entry.claimed = true;
                A::Holds { value: true }
            }
            E::Current { work, now_ms } => {
                let Some(now) = self.now(now_ms) else {
                    return A::Holds { value: false };
                };
                A::Holds {
                    value: self.position(work).is_some_and(|index| {
                        let entry = &self.entries[index];
                        entry.finished_ms.is_none()
                            && now >= entry.began_ms
                            && now < entry.deadline_ms
                    }),
                }
            }
            E::ObserveClaimed {
                instance,
                matching,
                now_ms,
            } => {
                let Some(now) = self.now(now_ms) else {
                    return A::Observed {
                        status: Some(S::Failure),
                    };
                };
                let Some(entry) = self.entries.iter_mut().find(|entry| {
                    entry.instance == instance
                        && entry.claimed
                        && !entry.released
                        && matching.contains(&entry.work)
                }) else {
                    return A::Observed { status: None };
                };
                if entry.finished_ms.is_none() && now >= entry.deadline_ms {
                    entry.finished_ms = Some(now);
                    entry.terminal = S::TemporaryFailure;
                }
                A::Observed {
                    status: Some(if entry.finished_ms.is_none() {
                        S::Wait
                    } else {
                        entry.terminal
                    }),
                }
            }
            E::Finish {
                work,
                result,
                cleanup_confirmed,
                now_ms,
            } => {
                let now = self.now(now_ms).unwrap_or(0);
                let refused_clock = self.refused_clock;
                let Some(entry) = self.position(work).map(|index| &mut self.entries[index]) else {
                    return A::Finished {
                        found: false,
                        cleanup_refused: false,
                    };
                };
                if !cleanup_confirmed {
                    entry.cleanup_refused = true;
                }
                entry.released = cleanup_confirmed && !entry.cleanup_refused;
                if entry.finished_ms.is_none() {
                    entry.terminal = if !cleanup_confirmed {
                        S::TemporaryFailure
                    } else if refused_clock {
                        S::Failure
                    } else if now >= entry.deadline_ms {
                        S::TemporaryFailure
                    } else if result == S::Ready && !entry.claimed {
                        S::Failure
                    } else {
                        match result {
                            S::Ready
                            | S::Failure
                            | S::TemporaryFailure
                            | S::InteractionRequired
                            | S::StorageFailure => result,
                            _ => S::Failure,
                        }
                    };
                    entry.finished_ms = Some(now);
                }
                A::Finished {
                    found: true,
                    cleanup_refused: entry.cleanup_refused,
                }
            }
            E::CancelUnclaimed { work } => {
                if let Some(index) = self.position(work)
                    && !self.entries[index].claimed
                {
                    self.entries.remove(index);
                }
                A::Done
            }
            E::RetireCancelled { work } => {
                if let Some(index) = self.position(work) {
                    let entry = &self.entries[index];
                    if let Some(finished) = entry.finished_ms
                        && entry.released
                        && !entry.cleanup_refused
                        && !self.refused_clock
                        && finished < entry.deadline_ms
                    {
                        self.entries.remove(index);
                    }
                }
                A::Done
            }
        }
    }
}

/// Apply events in order to the device's readiness memo (`None`: empty).
#[export]
pub fn abema_readiness_apply(
    config: AbemaReadinessConfig,
    memo: Option<AbemaReadinessMemo>,
    events: Vec<AbemaReadinessEvent>,
) -> AbemaReadinessApplied {
    let mut memo = memo.unwrap_or_default();
    let answers = events
        .into_iter()
        .map(|event| memo.apply(config, event))
        .collect();
    AbemaReadinessApplied { memo, answers }
}

/// What a renewal of `instance` among `matching` has published, and which
/// work it is when it has a result (for the host's diagnostics).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaReadinessEvidence {
    pub completion: AbemaRenewalCompletion,
    pub work: Option<i64>,
}

/// The published completion of the one renewal of `instance` among
/// `matching` (absent when there is none, or more than one). Reads the memo
/// without a clock: nothing is pruned or finished.
#[export]
pub fn abema_readiness_evidence(
    memo: Option<AbemaReadinessMemo>,
    instance: String,
    matching: Vec<i64>,
) -> AbemaReadinessEvidence {
    memo.unwrap_or_default().evidence(&instance, &matching)
}
