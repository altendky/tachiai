//! A feed's pane: which text wins and the recovery button beside it.

use crate::{
    FeedFailure, FeedFailureMessage, FeedRecoveryAction, FeedWaitingMessage, PlaybackClock,
    RouteNotice, export, feed_failure_message, feed_recovery_action, playback_clock,
};

/// An account check that holds a feed's retry (Android's saved ABEMA account).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedPaneAccountCheck {
    /// "Checking account connection…"
    Checking,
    /// "Renewing the remembered ABEMA account…"
    Renewing,
}

/// A feed's automatic recovery as its pane shows it: the attempt that runs,
/// whether another is scheduled, and whether the burst gave up. Hosts read
/// it from their `FeedAutoRecoveryState`; a feed without one passes nothing.
#[export]
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
pub struct FeedPaneRecovery {
    /// The running automatic attempt's number (`attempt_count`), while one runs.
    pub attempt: Option<i32>,
    /// An automatic attempt is scheduled.
    pub pending: bool,
    /// Automatic recovery stopped after repeated failures.
    pub exhausted: bool,
}

/// What the host observes about one feed.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedPaneInput {
    /// The route engine's pane notice for this feed (`route_for` a feed), during
    /// a route switch or configuration change (R11, R12).
    pub route_notice: Option<RouteNotice>,
    /// A route switch is moving this feed.
    pub route_moving: bool,
    /// An account check holding this feed's retry.
    pub account_check: Option<FeedPaneAccountCheck>,
    /// The waiting pane's message, while the feed waits for its show (#587).
    pub waiting: Option<FeedWaitingMessage>,
    /// The feed can be retried now (Android's `canRetryFeed`). A waiting
    /// feed shows its waiting text, and a failure its action, only then.
    pub can_retry: bool,
    /// A retry of this feed runs.
    pub retrying: bool,
    /// Another viewer action refuses retries for now, so a failure's action
    /// shows disabled.
    pub held: bool,
    pub recovery: FeedPaneRecovery,
    /// The feed's failure, while it stands.
    pub failure: Option<FeedFailure>,
    /// When this off-air refusal was checked (#557).
    pub not_airing_checked_at_epoch_ms: Option<i64>,
    /// The host has its own account message for this failure, which it words
    /// (Android's ABEMA account readiness messages).
    pub account_failure: bool,
    /// The feed's media is ready and positioned.
    pub prepared: bool,
    /// While unprepared: the remembered replay position it resumes at (#655).
    pub resume_target_ms: Option<i64>,
}

/// The pane's first line.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FeedPaneLine {
    /// The route engine's notice.
    Route {
        notice: RouteNotice,
    },
    AccountChecking,
    AccountRenewing,
    Waiting {
        message: FeedWaitingMessage,
    },
    /// "Retrying this feed…"
    Retrying,
    /// "Retrying automatically (attempt 1 of 3)…"
    RetryingAutomatically {
        attempt: i32,
        attempts: i32,
    },
    Failure {
        message: FeedFailureMessage,
    },
    /// The host's account message for the failure.
    AccountFailure,
    /// "Resuming at 1:02:03…"
    Resuming {
        clock: PlaybackClock,
    },
    /// "Preparing this feed…"
    Preparing,
}

/// What a failure's line adds about automatic recovery.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedPaneAutomatic {
    /// "Retrying automatically shortly…"
    Shortly,
    /// "Automatic recovery stopped after repeated failures. Retry when ready."
    Stopped,
}

/// The pane's text.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedPaneMessage {
    pub line: FeedPaneLine,
    pub automatic: Option<FeedPaneAutomatic>,
}

/// The recovery button's label.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FeedPaneActionLabel {
    Recovery {
        action: FeedRecoveryAction,
    },
    /// "Retrying…"
    Retrying,
}

/// The recovery button.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct FeedPaneAction {
    pub label: FeedPaneActionLabel,
    pub enabled: bool,
}

/// A feed's pane. Without a message the feed's video shows, and there is no
/// button.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedPane {
    pub message: Option<FeedPaneMessage>,
    pub action: Option<FeedPaneAction>,
}

/// A feed's pane text and recovery button. The first that applies wins: the
/// route engine's notice, an account check, waiting for the show, a retry in
/// progress, the failure (with what automatic recovery does next), resuming a
/// remembered position, then preparing. A prepared feed shows nothing.
///
/// The button follows a route switch ("Retrying…", disabled), then waiting
/// (Check now), the failure's own action, and a retry in progress; actions are
/// disabled while a retry runs.
#[export]
pub fn feed_pane(input: FeedPaneInput) -> FeedPane {
    let message = pane_message(&input);
    let action = message.as_ref().and_then(|_| pane_action(&input));
    FeedPane { message, action }
}

fn pane_message(input: &FeedPaneInput) -> Option<FeedPaneMessage> {
    let plain = |line| {
        Some(FeedPaneMessage {
            line,
            automatic: None,
        })
    };
    if let Some(notice) = &input.route_notice {
        return plain(FeedPaneLine::Route {
            notice: notice.clone(),
        });
    }
    match input.account_check {
        Some(FeedPaneAccountCheck::Checking) => return plain(FeedPaneLine::AccountChecking),
        Some(FeedPaneAccountCheck::Renewing) => return plain(FeedPaneLine::AccountRenewing),
        None => {}
    }
    // A waiting feed keeps its waiting text through its own checks.
    if let Some(message) = input.waiting.filter(|_| input.can_retry) {
        return plain(FeedPaneLine::Waiting { message });
    }
    if input.retrying {
        return plain(match input.recovery.attempt {
            Some(attempt) => FeedPaneLine::RetryingAutomatically {
                attempt,
                attempts: crate::AUTOMATIC_RECOVERY_ATTEMPTS,
            },
            None => FeedPaneLine::Retrying,
        });
    }
    if let Some(failure) = &input.failure {
        let line = if input.account_failure {
            FeedPaneLine::AccountFailure
        } else {
            FeedPaneLine::Failure {
                message: feed_failure_message(
                    failure.clone(),
                    true,
                    input.not_airing_checked_at_epoch_ms,
                ),
            }
        };
        let automatic = if input.recovery.pending {
            Some(FeedPaneAutomatic::Shortly)
        } else if input.recovery.exhausted {
            Some(FeedPaneAutomatic::Stopped)
        } else {
            None
        };
        return Some(FeedPaneMessage { line, automatic });
    }
    if input.prepared {
        return None;
    }
    plain(match input.resume_target_ms {
        Some(target_ms) => FeedPaneLine::Resuming {
            clock: playback_clock(target_ms, target_ms),
        },
        None => FeedPaneLine::Preparing,
    })
}

fn pane_action(input: &FeedPaneInput) -> Option<FeedPaneAction> {
    let retrying = FeedPaneAction {
        label: FeedPaneActionLabel::Retrying,
        enabled: false,
    };
    if input.route_moving {
        return Some(retrying);
    }
    if input.waiting.is_some() && input.can_retry {
        return Some(FeedPaneAction {
            label: FeedPaneActionLabel::Recovery {
                action: FeedRecoveryAction::CheckNow,
            },
            enabled: !input.retrying,
        });
    }
    let recovery = input
        .failure
        .clone()
        .filter(|_| input.can_retry)
        .and_then(feed_recovery_action);
    if let Some(action) = recovery {
        return Some(FeedPaneAction {
            label: FeedPaneActionLabel::Recovery { action },
            enabled: !input.retrying && !input.held,
        });
    }
    input.retrying.then_some(retrying)
}
