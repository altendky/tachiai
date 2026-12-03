//! A waiting channel's scheduled program (#560), from the provider's
//! schedule.
//!
//! The waiting pane never waits for it: the host asks to begin a lookup on
//! each refresh of the waiting state, runs at most one lookup at a time and
//! completes it, which drops any result but the latest lookup's. An answer is
//! reused until it is stale or its program boundary has passed; failures back
//! off. Lookups never run more often than once a minute, the waiting checks'
//! own cadence. Program titles stay with the host.

use crate::export;

const MIN_INTERVAL_MS: i64 = 60_000;
const FRESH_MS: i64 = 30 * 60_000;
const FAILURE_MS: i64 = 5 * 60_000;
const MAX_BACKOFF_MS: i64 = 60 * 60_000;

/// One scheduled program's times.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FeedAiringProgram {
    pub start_epoch_ms: i64,
    pub end_epoch_ms: i64,
}

/// A schedule answer: the program on now and the next one, either unknown.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FeedAiring {
    pub current: Option<FeedAiringProgram>,
    pub next: Option<FeedAiringProgram>,
}

/// The result of a schedule lookup.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedAiringResult {
    Found {
        airing: FeedAiring,
    },
    /// The provider has no schedule for this feed; never ask again.
    Unsupported,
    /// Any other failure, with the provider's retry time when it gave one.
    Failed {
        retry_at_epoch_ms: Option<i64>,
    },
}

/// A feed's schedule lookups. Start from `None` (nothing looked up).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct FeedAiringState {
    /// The lookup in progress, by its host-unique id.
    pub pending: Option<i64>,
    pub answer: Option<FeedAiring>,
    pub started_elapsed_ms: Option<i64>,
    pub due_elapsed_ms: Option<i64>,
    /// The first wall time at which the answer no longer describes now.
    pub boundary_epoch_ms: Option<i64>,
    pub failures: i32,
    pub unsupported: bool,
}

/// Which of the answer's programs to show.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedAiringSlot {
    Current,
    Next,
}

/// The scheduled program to show: the one on now, or the next one.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FeedAiringPick {
    pub slot: FeedAiringSlot,
    pub program: FeedAiringProgram,
}

/// One input to a feed's schedule lookups.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedAiringEvent {
    /// Begin a lookup identified by the host-unique `lookup`, if one is due.
    Begin {
        now_elapsed_ms: i64,
        now_epoch_ms: i64,
        lookup: i64,
    },
    /// A lookup's result; only the latest lookup's changes anything.
    Complete {
        lookup: i64,
        result: FeedAiringResult,
        now_elapsed_ms: i64,
        now_epoch_ms: i64,
    },
    /// The program to show at a wall time.
    Program { now_epoch_ms: i64 },
    /// The known start closest to a wall time, which times waiting checks.
    Start { now_epoch_ms: i64 },
}

/// The result of one [`FeedAiringEvent`].
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedAiringOutcome {
    /// `Begin`: the lookup begun, or `None`.
    Begun {
        lookup: Option<i64>,
    },
    /// `Complete`: whether this was the latest lookup.
    Accepted {
        value: bool,
    },
    Program {
        pick: Option<FeedAiringPick>,
    },
    Start {
        epoch_ms: Option<i64>,
    },
}

/// A lookup state after events, with one outcome per event.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedAiringApplied {
    pub state: FeedAiringState,
    pub outcomes: Vec<FeedAiringOutcome>,
}

impl FeedAiringState {
    fn begin(&mut self, now_elapsed_ms: i64, now_epoch_ms: i64, lookup: i64) -> Option<i64> {
        if self.unsupported || self.pending.is_some() {
            return None;
        }
        if self
            .started_elapsed_ms
            .is_some_and(|started| now_elapsed_ms.wrapping_sub(started) < MIN_INTERVAL_MS)
        {
            return None;
        }
        let boundary_passed = self
            .boundary_epoch_ms
            .is_some_and(|boundary| now_epoch_ms >= boundary);
        if self
            .due_elapsed_ms
            .is_some_and(|due| now_elapsed_ms < due && !boundary_passed)
        {
            return None;
        }
        self.started_elapsed_ms = Some(now_elapsed_ms);
        self.pending = Some(lookup);
        Some(lookup)
    }

    fn complete(
        &mut self,
        lookup: i64,
        result: FeedAiringResult,
        now_elapsed_ms: i64,
        now_epoch_ms: i64,
    ) -> bool {
        if self.pending != Some(lookup) {
            return false;
        }
        self.pending = None;
        match result {
            FeedAiringResult::Found { airing } => {
                self.failures = 0;
                self.answer = Some(airing);
                self.boundary_epoch_ms = [
                    airing.current.map(|program| program.end_epoch_ms),
                    airing.next.map(|program| program.start_epoch_ms),
                ]
                .into_iter()
                .flatten()
                .filter(|epoch_ms| *epoch_ms > now_epoch_ms)
                .min();
                self.due_elapsed_ms = Some(now_elapsed_ms.wrapping_add(FRESH_MS));
            }
            FeedAiringResult::Unsupported => self.unsupported = true,
            FeedAiringResult::Failed { retry_at_epoch_ms } => {
                // A previous answer stays shown only while it still applies.
                self.boundary_epoch_ms = None;
                let backoff = (FAILURE_MS << self.failures.min(4)).min(MAX_BACKOFF_MS);
                self.failures = self.failures.saturating_add(1);
                let limited = retry_at_epoch_ms.map_or(0, |retry_at| {
                    retry_at.wrapping_sub(now_epoch_ms).clamp(0, MAX_BACKOFF_MS)
                });
                self.due_elapsed_ms = Some(now_elapsed_ms.wrapping_add(backoff.max(limited)));
            }
        }
        true
    }

    fn program(&self, now_epoch_ms: i64) -> Option<FeedAiringPick> {
        let answer = self.answer?;
        if let Some(current) = answer.current.filter(|program| {
            now_epoch_ms >= program.start_epoch_ms && now_epoch_ms < program.end_epoch_ms
        }) {
            return Some(FeedAiringPick {
                slot: FeedAiringSlot::Current,
                program: current,
            });
        }
        answer
            .next
            .filter(|program| program.start_epoch_ms > now_epoch_ms)
            .map(|program| FeedAiringPick {
                slot: FeedAiringSlot::Next,
                program,
            })
    }

    fn start(&self, now_epoch_ms: i64) -> Option<i64> {
        let answer = self.answer?;
        let mut closest: Option<i64> = None;
        for start in [answer.current, answer.next]
            .into_iter()
            .flatten()
            .map(|program| program.start_epoch_ms)
        {
            let distance = |value: i64| value.wrapping_sub(now_epoch_ms).wrapping_abs();
            // The first of equally close starts wins.
            if closest.is_none_or(|known| distance(start) < distance(known)) {
                closest = Some(start);
            }
        }
        closest
    }

    fn apply(&mut self, event: FeedAiringEvent) -> FeedAiringOutcome {
        match event {
            FeedAiringEvent::Begin {
                now_elapsed_ms,
                now_epoch_ms,
                lookup,
            } => FeedAiringOutcome::Begun {
                lookup: self.begin(now_elapsed_ms, now_epoch_ms, lookup),
            },
            FeedAiringEvent::Complete {
                lookup,
                result,
                now_elapsed_ms,
                now_epoch_ms,
            } => FeedAiringOutcome::Accepted {
                value: self.complete(lookup, result, now_elapsed_ms, now_epoch_ms),
            },
            FeedAiringEvent::Program { now_epoch_ms } => FeedAiringOutcome::Program {
                pick: self.program(now_epoch_ms),
            },
            FeedAiringEvent::Start { now_epoch_ms } => FeedAiringOutcome::Start {
                epoch_ms: self.start(now_epoch_ms),
            },
        }
    }
}

/// Apply events in order to a feed's schedule lookups (`None`: nothing looked
/// up yet).
#[export]
pub fn feed_airing_apply(
    state: Option<FeedAiringState>,
    events: Vec<FeedAiringEvent>,
) -> FeedAiringApplied {
    let mut state = state.unwrap_or_default();
    let outcomes = events.into_iter().map(|event| state.apply(event)).collect();
    FeedAiringApplied { state, outcomes }
}
