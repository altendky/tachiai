//! Waiting for a live show (#587), its schedule-timed checks (#560) and its
//! structured pane text.
//!
//! Elapsed time schedules checks; wall time only places a known start. The
//! host proves slot, lifecycle and playback ownership before each check.

use crate::export;

use super::failure::{
    FeedFailure, FeedFailureReason, MAX_SCHEDULED_START_EPOCH_MS, authorization_denied,
    transient_http,
};

const CHECK_MS: i64 = 60_000;
const FAST_CHECK_MS: i64 = 15_000;
const START_WINDOW_MS: i64 = 120_000;
const TRANSIENT_BASE_MS: i64 = 30_000;
const TRANSIENT_LIMIT: i32 = 5;
const MAX_BACKOFF_MS: i64 = 900_000;
/// The scale of a host's jitter sample: `JITTER_SCALE` adds a tenth of the
/// interval, the most jitter can add.
pub const JITTER_SCALE: i64 = 1_000_000;

/// The scale of a host's jitter sample for waiting checks: a host draws a
/// uniform sample from 0 to this, inclusive, for each event that may
/// schedule a check (#1498).
#[export]
pub fn feed_waiting_jitter_scale() -> i64 {
    JITTER_SCALE
}

/// What a feed is waiting for. A channel can go live at any time; an
/// occurrence (an exact scheduled broadcast) cannot start before its start.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum FeedWaitingKind {
    #[default]
    Channel,
    Occurrence,
}

/// A provider's signal that a show isn't live. `not_open`: the provider isn't
/// opening a channel for viewing (#632), which the pane names separately.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FeedWaitingSignal {
    pub kind: FeedWaitingKind,
    pub start_epoch_ms: Option<i64>,
    pub not_open: bool,
}

/// The waiting signal in a failure, if any. Only a provider's own "not live
/// yet" or "live show ended" signals lead to waiting; an occurrence that
/// ended keeps its ended state. `channel`: the feed plays a channel rather
/// than an occurrence.
#[export]
pub fn feed_waiting_signal(failure: FeedFailure, channel: bool) -> Option<FeedWaitingSignal> {
    let signal = |kind, start_epoch_ms, not_open| {
        Some(FeedWaitingSignal {
            kind,
            start_epoch_ms,
            not_open,
        })
    };
    match failure.reason {
        FeedFailureReason::NotLiveYet => signal(
            if channel {
                FeedWaitingKind::Channel
            } else {
                FeedWaitingKind::Occurrence
            },
            failure.scheduled_start_epoch_ms,
            false,
        ),
        FeedFailureReason::ChannelNotAiring => signal(FeedWaitingKind::Channel, None, false),
        FeedFailureReason::ChannelNotOpen => signal(FeedWaitingKind::Channel, None, true),
        FeedFailureReason::BroadcastEnded if channel => {
            signal(FeedWaitingKind::Channel, None, false)
        }
        _ => None,
    }
}

/// Whether a failure observed during a waiting check is a passing problem
/// that waiting may ride out. Account, login, route, policy, licensing and
/// cleanup refusals need the user and leave waiting at once.
#[export]
pub fn feed_failure_transient_while_waiting(failure: FeedFailure) -> bool {
    use FeedFailureReason as R;
    if authorization_denied(failure.http_status) {
        return false;
    }
    match failure.reason {
        R::NetworkFailed
        | R::PreparationTimeout
        | R::CatalogUnavailable
        | R::CatalogRateLimited
        | R::MediaNotFound
        | R::LivePositionFailed
        | R::LiveWindowExpired
        | R::PreparationFailed => true,
        R::HttpRejected => transient_http(failure.http_status),
        _ => false,
    }
}

/// Whether a failure is a rate limit, which backs waiting checks off longer.
#[export]
pub fn feed_failure_rate_limited(failure: FeedFailure) -> bool {
    failure.reason == FeedFailureReason::CatalogRateLimited || failure.http_status == Some(429)
}

/// The result of a passing failure during waiting. `GaveUp` after the limit:
/// the host then shows the failure as it would without waiting.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedWaitingTransientResult {
    Waiting,
    GaveUp,
    NotWaiting,
}

/// A feed's waiting state. Start from `None` (not waiting).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct FeedWaitingState {
    pub active: bool,
    pub kind: FeedWaitingKind,
    /// A provider's signalled start.
    pub start_epoch_ms: Option<i64>,
    /// Whether the latest signal was a channel the provider isn't opening.
    pub not_open: bool,
    pub last_checked_epoch_ms: Option<i64>,
    /// A waiting channel's start from its schedule (#560), not a provider
    /// signal: it only times checks, from the next scheduling on, and leaves
    /// the pane's first line alone.
    pub program_start_epoch_ms: Option<i64>,
    /// A fresh waiting period may look up a schedule once.
    pub start_lookup_needed: bool,
    /// An account failure during waiting sends the next check through the
    /// provider's account readiness once.
    pub account_recheck: bool,
    /// When the next check is due, in elapsed milliseconds.
    pub due_ms: Option<i64>,
    /// The check the host took and has not finished, by its host-unique id.
    pub issued_check: Option<i64>,
    pub rate_limit_streak: i32,
    pub transient_streak: i32,
    /// Consecutive failed checks of any passing kind; the give-up count.
    pub failed_checks: i32,
}

/// One input to a feed's waiting state. Times are the host's elapsed and wall
/// clocks in milliseconds. `jitter` is a uniformly random sample from 0 to
/// [`JITTER_SCALE`] chosen by the host for each event that may schedule a
/// check; jitter only delays, by at most a tenth of the interval.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FeedWaitingEvent {
    /// A provider said the show isn't live: enter waiting, or stay in it.
    /// `looked_up`: the check that produced the signal already asked for a
    /// schedule, so later checks in this waiting period don't.
    Signal {
        signal: FeedWaitingSignal,
        looked_up: bool,
        now_elapsed_ms: i64,
        now_epoch_ms: i64,
        jitter: i64,
    },
    /// The single decision for any feed failure: whether the feed waits.
    /// `transient_account`: the provider's account check failed temporarily,
    /// which waiting rides out. Answers [`FeedWaitingOutcome::Answer`].
    Failed {
        failure: FeedFailure,
        channel: bool,
        looked_up: bool,
        now_elapsed_ms: i64,
        now_epoch_ms: i64,
        transient_account: bool,
        jitter: i64,
    },
    /// A waiting check failed for a passing reason.
    TransientFailure {
        rate_limited: bool,
        now_elapsed_ms: i64,
        now_epoch_ms: i64,
        jitter: i64,
    },
    /// A scheduled program start for a waiting channel, or `None`.
    ProgramStart {
        epoch_ms: Option<i64>,
    },
    /// Take the due check, identified by the host-unique `check`.
    TakeDue {
        now_elapsed_ms: i64,
        check: i64,
    },
    /// Whether `check` is still the current check.
    Current {
        check: i64,
    },
    /// A taken check could not run; try again shortly.
    Deferred {
        check: i64,
        now_elapsed_ms: i64,
    },
    /// Check again at once without resetting backoff.
    Recheck {
        now_elapsed_ms: i64,
    },
    /// The user's "Check now": checks at once and restarts the cadence.
    CheckNow {
        now_elapsed_ms: i64,
    },
    /// The show is live and the feed prepared.
    Started,
    Cancel,
}

/// The result of one [`FeedWaitingEvent`].
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedWaitingOutcome {
    Done,
    Answer {
        value: bool,
    },
    Transient {
        result: FeedWaitingTransientResult,
    },
    /// The check taken, or `None` when none is due.
    Check {
        check: Option<i64>,
    },
}

/// A waiting state after events, with one outcome per event.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedWaitingApplied {
    pub state: FeedWaitingState,
    pub outcomes: Vec<FeedWaitingOutcome>,
}

fn backoff(base: i64, streak: i32) -> i64 {
    (base << (streak - 1).clamp(0, 10)).min(MAX_BACKOFF_MS)
}

fn spread(bound: i64, jitter: i64) -> i64 {
    if bound <= 0 {
        return 0;
    }
    let sample = i128::from(jitter.clamp(0, JITTER_SCALE));
    (i128::from(bound) * sample / i128::from(JITTER_SCALE)) as i64
}

impl FeedWaitingState {
    fn schedule(&mut self, now_elapsed_ms: i64, now_epoch_ms: i64, jitter: i64) {
        let start = self
            .start_epoch_ms
            .or(if self.kind == FeedWaitingKind::Channel {
                self.program_start_epoch_ms
            } else {
                None
            });
        let occurrence = self.kind == FeedWaitingKind::Occurrence;
        let mut interval = match start {
            None => CHECK_MS,
            // Approved: no checks before an occurrence's start.
            Some(start) if occurrence && now_epoch_ms < start => start.wrapping_sub(now_epoch_ms),
            Some(start)
                if now_epoch_ms >= start.wrapping_sub(START_WINDOW_MS)
                    && now_epoch_ms <= start.wrapping_add(START_WINDOW_MS) =>
            {
                FAST_CHECK_MS
            }
            Some(start) if now_epoch_ms < start.wrapping_sub(START_WINDOW_MS) => CHECK_MS.min(
                start
                    .wrapping_sub(START_WINDOW_MS)
                    .wrapping_sub(now_epoch_ms),
            ),
            Some(_) if occurrence => FAST_CHECK_MS,
            Some(_) => CHECK_MS,
        };
        if self.rate_limit_streak > 0 {
            interval = interval.max(backoff(CHECK_MS, self.rate_limit_streak));
        }
        if self.transient_streak > 0 {
            interval = interval.max(backoff(TRANSIENT_BASE_MS, self.transient_streak));
        }
        let spread = spread(interval / 10, jitter);
        self.due_ms = Some(now_elapsed_ms.wrapping_add(interval).wrapping_add(spread));
    }

    fn signal(
        &mut self,
        signal: FeedWaitingSignal,
        looked_up: bool,
        now_elapsed_ms: i64,
        now_epoch_ms: i64,
        jitter: i64,
    ) {
        if now_elapsed_ms < 0 {
            return;
        }
        self.start_lookup_needed = if self.active {
            self.start_lookup_needed && !looked_up
        } else {
            !looked_up
        };
        self.active = true;
        self.kind = signal.kind;
        self.not_open = signal.not_open;
        if let Some(start) = signal.start_epoch_ms {
            self.start_epoch_ms = Some(start);
        }
        self.issued_check = None;
        self.transient_streak = 0;
        self.rate_limit_streak = 0;
        self.failed_checks = 0;
        self.account_recheck = false;
        self.last_checked_epoch_ms = Some(now_epoch_ms);
        self.schedule(now_elapsed_ms, now_epoch_ms, jitter);
    }

    #[allow(clippy::too_many_arguments)]
    fn failed(
        &mut self,
        failure: FeedFailure,
        channel: bool,
        looked_up: bool,
        now_elapsed_ms: i64,
        now_epoch_ms: i64,
        transient_account: bool,
        jitter: i64,
    ) -> bool {
        let account = failure.reason == FeedFailureReason::AbemaAccountUnavailable;
        if let Some(signal) = feed_waiting_signal(failure.clone(), channel) {
            // A live show that ended didn't ask for the next show's schedule.
            let looked_up = looked_up && failure.reason != FeedFailureReason::BroadcastEnded;
            self.signal(signal, looked_up, now_elapsed_ms, now_epoch_ms, jitter);
            true
        } else if !self.active {
            false
        } else if transient_account && account {
            self.transient_failure(false, now_elapsed_ms, now_epoch_ms, jitter)
                == FeedWaitingTransientResult::Waiting
        } else if account && failure.http_status.is_none() && !self.account_recheck {
            self.account_recheck = true;
            self.last_checked_epoch_ms = Some(now_epoch_ms);
            self.recheck(now_elapsed_ms);
            true
        } else if feed_failure_transient_while_waiting(failure.clone()) {
            let rate_limited = feed_failure_rate_limited(failure);
            self.transient_failure(rate_limited, now_elapsed_ms, now_epoch_ms, jitter)
                == FeedWaitingTransientResult::Waiting
        } else {
            self.cancel();
            false
        }
    }

    fn transient_failure(
        &mut self,
        rate_limited: bool,
        now_elapsed_ms: i64,
        now_epoch_ms: i64,
        jitter: i64,
    ) -> FeedWaitingTransientResult {
        if !self.active {
            return FeedWaitingTransientResult::NotWaiting;
        }
        self.issued_check = None;
        self.last_checked_epoch_ms = Some(now_epoch_ms);
        if rate_limited {
            self.rate_limit_streak = self.rate_limit_streak.saturating_add(1);
        } else {
            self.transient_streak = self.transient_streak.saturating_add(1);
            self.rate_limit_streak = 0;
        }
        self.failed_checks = self.failed_checks.saturating_add(1);
        if self.failed_checks >= TRANSIENT_LIMIT {
            self.cancel();
            return FeedWaitingTransientResult::GaveUp;
        }
        self.schedule(now_elapsed_ms, now_epoch_ms, jitter);
        FeedWaitingTransientResult::Waiting
    }

    fn take_due(&mut self, now_elapsed_ms: i64, check: i64) -> Option<i64> {
        let due = self.due_ms?;
        if !self.active || self.issued_check.is_some() || now_elapsed_ms < due {
            return None;
        }
        self.issued_check = Some(check);
        self.due_ms = None;
        Some(check)
    }

    fn recheck(&mut self, now_elapsed_ms: i64) {
        if self.active {
            self.issued_check = None;
            self.due_ms = Some(now_elapsed_ms);
        }
    }

    fn cancel(&mut self) {
        *self = Self::default();
    }

    fn apply(&mut self, event: FeedWaitingEvent) -> FeedWaitingOutcome {
        let answer = |value| FeedWaitingOutcome::Answer { value };
        match event {
            FeedWaitingEvent::Signal {
                signal,
                looked_up,
                now_elapsed_ms,
                now_epoch_ms,
                jitter,
            } => self.signal(signal, looked_up, now_elapsed_ms, now_epoch_ms, jitter),
            FeedWaitingEvent::Failed {
                failure,
                channel,
                looked_up,
                now_elapsed_ms,
                now_epoch_ms,
                transient_account,
                jitter,
            } => {
                return answer(self.failed(
                    failure,
                    channel,
                    looked_up,
                    now_elapsed_ms,
                    now_epoch_ms,
                    transient_account,
                    jitter,
                ));
            }
            FeedWaitingEvent::TransientFailure {
                rate_limited,
                now_elapsed_ms,
                now_epoch_ms,
                jitter,
            } => {
                return FeedWaitingOutcome::Transient {
                    result: self.transient_failure(
                        rate_limited,
                        now_elapsed_ms,
                        now_epoch_ms,
                        jitter,
                    ),
                };
            }
            FeedWaitingEvent::ProgramStart { epoch_ms } => {
                if self.active {
                    self.program_start_epoch_ms = epoch_ms
                        .filter(|epoch_ms| (1..=MAX_SCHEDULED_START_EPOCH_MS).contains(epoch_ms));
                }
            }
            FeedWaitingEvent::TakeDue {
                now_elapsed_ms,
                check,
            } => {
                return FeedWaitingOutcome::Check {
                    check: self.take_due(now_elapsed_ms, check),
                };
            }
            FeedWaitingEvent::Current { check } => {
                return answer(self.active && self.issued_check == Some(check));
            }
            FeedWaitingEvent::Deferred {
                check,
                now_elapsed_ms,
            } => {
                if self.issued_check == Some(check) {
                    self.issued_check = None;
                    self.due_ms = Some(now_elapsed_ms.wrapping_add(FAST_CHECK_MS));
                }
            }
            FeedWaitingEvent::Recheck { now_elapsed_ms } => self.recheck(now_elapsed_ms),
            FeedWaitingEvent::CheckNow { now_elapsed_ms } => {
                if !self.active || self.issued_check.is_some() {
                    return answer(false);
                }
                self.due_ms = Some(now_elapsed_ms);
                self.transient_streak = 0;
                self.rate_limit_streak = 0;
                self.failed_checks = 0;
                return answer(true);
            }
            // The next waiting period may look up a schedule again.
            FeedWaitingEvent::Started | FeedWaitingEvent::Cancel => self.cancel(),
        }
        FeedWaitingOutcome::Done
    }
}

/// Apply events in order to a waiting state (`None`: not waiting).
#[export]
pub fn feed_waiting_apply(
    state: Option<FeedWaitingState>,
    events: Vec<FeedWaitingEvent>,
) -> FeedWaitingApplied {
    let mut state = state.unwrap_or_default();
    let outcomes = events.into_iter().map(|event| state.apply(event)).collect();
    FeedWaitingApplied { state, outcomes }
}

/// A time remaining until a start, rounded up so it never reads "in 0 s"
/// early: seconds under a minute, minutes under an hour, hours and minutes
/// under a day, then whole hours.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum WaitingRemaining {
    Seconds {
        seconds: i64,
    },
    Minutes {
        minutes: i64,
    },
    /// `minutes` is 1 to 59.
    HoursMinutes {
        hours: i64,
        minutes: i64,
    },
    Hours {
        hours: i64,
    },
}

/// The remaining time until a start, for the waiting pane.
#[export]
pub fn waiting_remaining(remaining_ms: i64) -> WaitingRemaining {
    let seconds = remaining_ms.wrapping_add(999) / 1000;
    if seconds < 60 {
        return WaitingRemaining::Seconds { seconds };
    }
    let minutes = seconds.wrapping_add(59) / 60;
    if minutes < 60 {
        return WaitingRemaining::Minutes { minutes };
    }
    let hours = minutes / 60;
    let rest = minutes % 60;
    if hours < 24 {
        return if rest == 0 {
            WaitingRemaining::Hours { hours }
        } else {
            WaitingRemaining::HoursMinutes {
                hours,
                minutes: rest,
            }
        };
    }
    WaitingRemaining::Hours {
        hours: minutes.wrapping_add(59) / 60,
    }
}

/// A program from a waiting channel's schedule (#560): the one scheduled now
/// (`now`), or the next one. Its title stays with the host.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FeedWaitingProgram {
    pub start_epoch_ms: i64,
    pub end_epoch_ms: i64,
    pub now: bool,
}

/// The first line of a waiting pane.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedWaitingLine {
    /// A channel without a known start.
    ChannelWaiting,
    /// A channel the provider isn't opening for viewing (#632).
    ChannelNotOpen,
    /// An occurrence without a known start.
    BroadcastWaiting,
    /// A known start still ahead.
    StartsAt {
        start_epoch_ms: i64,
        remaining: WaitingRemaining,
    },
    /// A known start that has passed.
    ShouldHaveStarted { start_epoch_ms: i64 },
}

/// A waiting channel's scheduled program line, after the first line. The
/// host adds the program's title.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedWaitingProgramLine {
    ScheduledNow {
        end_epoch_ms: i64,
    },
    Next {
        start_epoch_ms: i64,
        remaining: WaitingRemaining,
    },
}

/// A waiting feed's pane text as structured data (#587): one brief line, a
/// waiting channel's scheduled program when known (#560), then when it was
/// last checked. The host formats each time in the device's zone and locale;
/// a time on another local day than `now_epoch_ms` names its weekday.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FeedWaitingMessage {
    pub line: FeedWaitingLine,
    pub program: Option<FeedWaitingProgramLine>,
    pub last_checked_epoch_ms: Option<i64>,
    pub now_epoch_ms: i64,
}

/// The structured pane text for a waiting feed. A start time is the
/// provider's schedule, shown as given; it is not a promise the show is live.
#[export]
pub fn feed_waiting_message(
    kind: FeedWaitingKind,
    start_epoch_ms: Option<i64>,
    last_checked_epoch_ms: Option<i64>,
    now_epoch_ms: i64,
    program: Option<FeedWaitingProgram>,
    not_open: bool,
) -> FeedWaitingMessage {
    let line = match start_epoch_ms {
        None if kind != FeedWaitingKind::Channel => FeedWaitingLine::BroadcastWaiting,
        None if not_open => FeedWaitingLine::ChannelNotOpen,
        None => FeedWaitingLine::ChannelWaiting,
        Some(start) if start > now_epoch_ms => FeedWaitingLine::StartsAt {
            start_epoch_ms: start,
            remaining: waiting_remaining(start.wrapping_sub(now_epoch_ms)),
        },
        Some(start) => FeedWaitingLine::ShouldHaveStarted {
            start_epoch_ms: start,
        },
    };
    let program = program
        .filter(|_| kind == FeedWaitingKind::Channel)
        .and_then(|program| {
            if program.now {
                Some(FeedWaitingProgramLine::ScheduledNow {
                    end_epoch_ms: program.end_epoch_ms,
                })
            } else if program.start_epoch_ms > now_epoch_ms {
                Some(FeedWaitingProgramLine::Next {
                    start_epoch_ms: program.start_epoch_ms,
                    remaining: waiting_remaining(program.start_epoch_ms.wrapping_sub(now_epoch_ms)),
                })
            } else {
                None
            }
        });
    FeedWaitingMessage {
        line,
        program,
        last_checked_epoch_ms,
        now_epoch_ms,
    }
}
