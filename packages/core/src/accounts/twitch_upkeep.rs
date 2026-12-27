//! The upkeep of a saved Twitch account as a state machine (#1605): checking
//! it, refreshing its pair, and revoking the access token a replaced record
//! left awaiting revocation. The machine decides the order of the requests
//! and of the writes between them, and what each answer, failed write or
//! lost request means. Android's `TwitchCatalogSession`, the iPhone's
//! `TwitchAccount` and the web's account drive it.
//!
//! The host makes the requests, reads and writes the saved record, and holds
//! the actual lock; every token and user stays with it. Two rules protect a
//! sign-in:
//!
//! - Twitch may accept a refresh token once. The refresh marker replaces the
//!   pair before the token is sent, and from then on only a saved new pair
//!   ends the refresh well. A crash, a lost answer or a failed write leaves
//!   the marker, which needs reconnecting; the old pair is never sent again.
//!   So the refresh finishes whatever its caller does meanwhile
//!   ([`TwitchUpkeepState`]'s `finishing`), and a pair once saved is kept.
//! - Nothing uncertain removes a pair. A request that got no answer, a
//!   temporary status, a malformed answer and a storage failure all leave the
//!   saved pair as it is, and so does a sign-in until its own pair is
//!   accepted. Only Twitch's refusal, a passed expiry or a rolled-back clock
//!   replaces it with a reconnect marker.
//!
//! Each event carries the moment it happened. A host that stops driving the
//! machine (a crash, a cancellation) leaves the record as its last write did;
//! the next check starts from that record.

use crate::export;

use super::twitch::{
    TwitchAuthFailure, TwitchValidatedExpiry, TwitchValidationPlan, TwitchValidationStatus,
    twitch_admission_deadline_ms, twitch_auth_failure_reconnects, twitch_expiry_tightens,
    twitch_refresh_acceptance, twitch_validated_expiry, twitch_validation_plan,
    twitch_validation_status,
};
use super::twitch_section::TwitchAccountState;
use super::twitch_session::TwitchSessionEvent;

/// When an upkeep event happened, as the host sees it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TwitchUpkeepMoment {
    /// The host's monotonic milliseconds.
    pub now_ms: i64,
    pub now_wall_ms: i64,
    /// The account's session is the one that started the operation, and is
    /// still open and in the foreground.
    pub open: bool,
    /// The session is open and its saved account, instance and route are
    /// still the ones the operation began with.
    pub current: bool,
}

/// What to do with the saved account.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchUpkeepOperation {
    /// Make the saved pair usable: validate it, refreshing it when Twitch
    /// refused it (`unauthorized`: it already has) or its expiry passed.
    /// An access token an interrupted Reconnect left beside the pair is
    /// revoked once the pair is accepted. Without `allow_refresh` the check
    /// changes no more than the pair's expiry: one that needs a refresh stays
    /// saved and unverified, and a leftover token stays.
    ///
    /// A refresh has 30 seconds of its own, from holding the record's lock
    /// until its new pair is accepted. A pair once saved is kept: one that
    /// expired meanwhile is refreshed on its next use.
    Check {
        unauthorized: bool,
        allow_refresh: bool,
    },
    /// Replace the saved record with a sign-in's pair, asking Twitch to
    /// revoke the access token it held. Begin it with the sign-in: a token an
    /// earlier replacement left is revoked first. The host then waits at
    /// `Replace` until Twitch accepted the sign-in. One that ends otherwise
    /// abandons the operation there, and the saved account stays.
    Connect,
    /// Clear the saved record, asking Twitch to revoke the access token it
    /// held. `keeps_token`: the cleared record keeps that token until then
    /// (Android). Otherwise nothing of it is stored and the host holds the
    /// record's tokens in memory (web and desktop), where a cleared record
    /// counts as no account and could not be cleared again. The host must
    /// then give each token once: after the two a record can hold, the
    /// Forget ends with its revocation unconfirmed.
    Forget { keeps_token: bool },
}

/// The saved record as the host read it. The host compares its identity; no
/// token or user is given here.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchUpkeepRecord {
    /// None, or a cleared one.
    Missing,
    /// A refresh or reconnect marker: it holds no usable pair.
    Marker,
    /// A pair, with when it was saved and its stated expiry (`None`: none).
    Ready {
        saved_at_wall_ms: i64,
        expires_at_wall_ms: Option<i64>,
    },
    /// Not the record the operation is about: another sign-in, refresh or
    /// Forget replaced it.
    Changed,
}

/// Twitch's answer to a validation or a token request
/// (`twitch_validation_answer`, `reveal_twitch_token_answer`), without its
/// user, login and tokens.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchUpkeepAnswer {
    /// `lifetime_ms`: the lifetime Twitch stated (`None`: none).
    Accepted {
        lifetime_ms: Option<i64>,
    },
    Failed {
        failure: TwitchAuthFailure,
    },
}

/// Where an upkeep operation is.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchUpkeepStage {
    /// Not started.
    Idle,
    Reading,
    /// The saved pair's validation is in flight.
    Validating,
    /// Reading whether the pair whose validation failed is still saved.
    Confirming,
    ReadingForExpiry,
    SavingExpiry,
    ReadingForRefresh,
    SavingRefreshMarker,
    /// The refresh request is in flight: its token may be spent.
    Refreshing,
    /// The new pair's validation is in flight.
    ValidatingRefreshed,
    SavingRefreshed,
    SavingReconnect,
    Adopting,
    ReadingRetiring,
    Revoking,
    SavingRetired,
    Replacing,
    Ended,
}

/// An upkeep operation. Start from `None`. It holds no token or user.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TwitchUpkeepState {
    pub stage: TwitchUpkeepStage,
    pub operation: TwitchUpkeepOperation,
    /// The host holds the record's lock: from [`TwitchUpkeepAction`]'s
    /// `ReadForExpiry` or `ReadForRefresh` until this is unset, no other
    /// reader or writer of the record may come between.
    pub locked: bool,
    /// The refresh may no longer be stopped without losing the sign-in: from
    /// the marker's write until the refresh ended. Neither the user's Cancel
    /// nor leaving the app stops the check then. The host goes on with its
    /// requests, and its moments stay `open` and `current` despite either;
    /// only another account's record or a Forget ends it.
    pub finishing: bool,
    /// When the operation began, then when its refresh's time limit did.
    pub began_ms: i64,
    /// A refresh's time limit.
    pub deadline_ms: Option<i64>,
    /// When the validation in flight, or the refresh request, started.
    pub started_ms: i64,
    /// The refreshed token's stated expiry on the monotonic clock. The host
    /// sends none of a refresh's requests once this or `deadline_ms` has
    /// passed, and answers `Unanswered` with `late` instead.
    pub token_deadline_ms: Option<i64>,
    /// What the latest accepted validation leaves the pair.
    pub provider_deadline_ms: Option<i64>,
    pub expires_at_wall_ms: Option<i64>,
    pub fresh_until_ms: i64,
    pub saved_at_wall_ms: i64,
    /// How the operation ends after the write in flight.
    pub after: Option<TwitchUpkeepEnd>,
    /// Connect and Forget: their record has been written.
    pub replaced: bool,
    /// Connect and Forget: Twitch confirmed the revocation, or none was
    /// needed.
    pub revocation_confirmed: bool,
    /// How many of a Forget's tokens the host holds in memory were asked to
    /// be revoked.
    pub revocations: i64,
}

impl Default for TwitchUpkeepState {
    fn default() -> Self {
        Self {
            stage: TwitchUpkeepStage::Idle,
            operation: TwitchUpkeepOperation::Check {
                unauthorized: false,
                allow_refresh: false,
            },
            locked: false,
            finishing: false,
            began_ms: 0,
            deadline_ms: None,
            started_ms: 0,
            token_deadline_ms: None,
            provider_deadline_ms: None,
            expires_at_wall_ms: None,
            fresh_until_ms: 0,
            saved_at_wall_ms: 0,
            after: None,
            replaced: false,
            revocation_confirmed: true,
            revocations: 0,
        }
    }
}

/// One input to an upkeep operation.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchUpkeepEvent {
    /// Begin an operation. One in progress is not restarted.
    Start {
        at: TwitchUpkeepMoment,
        operation: TwitchUpkeepOperation,
    },
    /// The record a read action asked for.
    Record {
        at: TwitchUpkeepMoment,
        record: TwitchUpkeepRecord,
    },
    /// Twitch answered the request in flight.
    Answer {
        at: TwitchUpkeepMoment,
        status: i32,
        answer: TwitchUpkeepAnswer,
    },
    /// The request in flight got no answer, or the host failed in a way it
    /// cannot name, or stopped the check before a revocation was answered.
    /// `late`: the host did not send the request, because the refresh's time
    /// limit had passed.
    Unanswered { at: TwitchUpkeepMoment, late: bool },
    /// The write an action asked for is durable.
    Saved { at: TwitchUpkeepMoment },
    /// The write was not made: another record was saved meanwhile, or the
    /// operation lost the account before the write.
    Changed { at: TwitchUpkeepMoment },
    /// The record's rules refuse the write; nothing was written.
    Refused {
        at: TwitchUpkeepMoment,
        failure: TwitchAuthFailure,
    },
    /// The record could not be read or written; `client_mismatch` when it
    /// belongs to another client.
    StorageFailed { client_mismatch: bool },
    /// Whether the record holds an access token awaiting revocation.
    Retiring { held: bool },
    /// The revocation ended. `confirmed`: Twitch answered 200.
    Revoked { confirmed: bool },
    /// The host has handed the pair out, or found it no longer usable.
    Adopted { at: TwitchUpkeepMoment },
}

/// How an upkeep operation ended.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchUpkeepEnd {
    /// The check ended with the pair [`TwitchUpkeepAction`]'s `Adopt` handed
    /// out.
    Adopted,
    /// The record holds no pair to check: the account is missing, or a
    /// marker needs reconnecting.
    NoPair { state: TwitchAccountState },
    /// The operation's session ended, or another change of the account
    /// replaced the record it was about.
    Superseded,
    /// `twitch_session_outcome` gives the account's state and failure.
    Failed { event: TwitchSessionEvent },
    /// Connect's record is saved, or Forget's is cleared. The replaced
    /// record's access token is no longer kept, whether or not Twitch
    /// confirmed its revocation.
    Replaced { revocation_confirmed: bool },
}

/// What the host does next.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchUpkeepAction {
    /// Nothing now: an answer is awaited, or the event did not apply.
    None,
    /// Read the saved record, then send `Record`.
    Read,
    /// Validate the saved pair, then send `Answer` or `Unanswered`.
    Validate,
    /// Read whether the checked pair is still the saved one, then send
    /// `Record`.
    Confirm,
    /// Take the record's lock and read it again, then send `Record`. Keep
    /// the lock while the state is `locked`.
    ReadForExpiry,
    /// As `ReadForExpiry`, before a refresh.
    ReadForRefresh,
    /// Save the pair with this sooner expiry, then send `Saved`, `Changed`
    /// or `Refused`.
    SaveExpiry {
        expires_at_wall_ms: i64,
    },
    /// Replace the pair with its refresh marker, then send `Saved` or
    /// `Changed`.
    SaveRefreshMarker,
    /// Send the replaced pair's refresh token, then send `Answer` or
    /// `Unanswered`.
    Refresh,
    /// Validate the new access token, then send `Answer` or `Unanswered`.
    ValidateRefreshed,
    /// Complete the refresh marker with the new pair, then send `Saved`,
    /// `Changed` or `Refused`.
    SaveRefreshed {
        saved_at_wall_ms: i64,
        expires_at_wall_ms: Option<i64>,
    },
    /// Replace the checked pair, if it is still saved, with a reconnect
    /// marker, then send `Saved` or `Changed`.
    SaveReconnect,
    /// Hand the pair out if it is still the saved one, then send `Adopted`.
    /// `validated_at_ms`: when its accepted validation started, and
    /// `fresh_until_ms` how long that keeps it fresh.
    Adopt {
        validated_at_ms: i64,
        fresh_until_ms: i64,
    },
    /// Read whether the record holds an access token awaiting revocation,
    /// then send `Retiring`. After a Forget that keeps none: whether one of
    /// the cleared record's tokens is still to be revoked.
    ReadRetiring,
    /// Ask Twitch to revoke that token, then send `Revoked`.
    Revoke,
    /// Drop that token from the record, unless another replaced it
    /// meanwhile, then send `Saved`.
    SaveRetired,
    /// Write the accepted sign-in's pair or Forget's cleared record in place
    /// of the saved one, keeping the replaced pair's access token for its
    /// revocation, then send `Saved` or `Changed`.
    Replace,
    Ended {
        end: TwitchUpkeepEnd,
    },
}

/// An upkeep operation after events, with one action per event.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchUpkeepApplied {
    pub state: TwitchUpkeepState,
    pub actions: Vec<TwitchUpkeepAction>,
}

/// The access tokens one record can hold: its pair's, and one awaiting
/// revocation.
const RECORD_TOKENS: i64 = 2;

const EXPIRED: TwitchUpkeepEnd = TwitchUpkeepEnd::Failed {
    event: TwitchSessionEvent::Expired,
};

impl TwitchUpkeepState {
    /// The refresh has begun, so a failure replaces the pair.
    const fn refreshing(&self) -> bool {
        self.deadline_ms.is_some()
    }

    /// Starts the refresh's time limit, anew once it holds the lock.
    fn limit(&mut self, at: TwitchUpkeepMoment) {
        self.began_ms = at.now_ms;
        self.deadline_ms =
            Some(twitch_admission_deadline_ms(self.began_ms).unwrap_or(self.began_ms));
    }

    fn in_budget(&self, at: TwitchUpkeepMoment) -> bool {
        self.deadline_ms
            .is_none_or(|deadline| at.now_ms >= self.began_ms && at.now_ms < deadline)
    }

    fn act(&mut self, stage: TwitchUpkeepStage, action: TwitchUpkeepAction) -> TwitchUpkeepAction {
        self.stage = stage;
        action
    }

    fn end(&mut self, end: TwitchUpkeepEnd) -> TwitchUpkeepAction {
        self.locked = false;
        self.finishing = false;
        self.act(TwitchUpkeepStage::Ended, TwitchUpkeepAction::Ended { end })
    }

    /// The operation may no longer change the record.
    fn lost(&mut self, at: TwitchUpkeepMoment) -> TwitchUpkeepAction {
        self.end(if self.in_budget(at) {
            TwitchUpkeepEnd::Superseded
        } else {
            EXPIRED
        })
    }

    /// The refresh failed. Its session may have ended meanwhile.
    fn replacement_failed(
        &mut self,
        at: TwitchUpkeepMoment,
        failure: TwitchAuthFailure,
    ) -> TwitchUpkeepAction {
        self.end(if at.open {
            TwitchUpkeepEnd::Failed {
                event: TwitchSessionEvent::ReplacementFailed { failure },
            }
        } else {
            TwitchUpkeepEnd::Superseded
        })
    }

    /// The pair is given up: its record gets a reconnect marker.
    fn reconnect(&mut self, after: TwitchSessionEvent) -> TwitchUpkeepAction {
        self.locked = false;
        self.after = Some(TwitchUpkeepEnd::Failed { event: after });
        self.act(
            TwitchUpkeepStage::SavingReconnect,
            TwitchUpkeepAction::SaveReconnect,
        )
    }

    fn adopt(&mut self) -> TwitchUpkeepAction {
        self.locked = false;
        self.finishing = false;
        self.act(
            TwitchUpkeepStage::Adopting,
            TwitchUpkeepAction::Adopt {
                validated_at_ms: self.started_ms,
                fresh_until_ms: self.fresh_until_ms,
            },
        )
    }

    /// The pair is usable and saved. A token an interrupted Reconnect left
    /// beside it may come first; a completed refresh has dropped it.
    fn usable(&mut self) -> TwitchUpkeepAction {
        if !self.refreshing()
            && matches!(
                self.operation,
                TwitchUpkeepOperation::Check {
                    allow_refresh: true,
                    ..
                }
            )
        {
            self.locked = false;
            return self.read_retiring();
        }
        self.adopt()
    }

    /// The saved times still hold on the wall clock.
    fn saved_current(&self, at: TwitchUpkeepMoment) -> bool {
        at.now_wall_ms >= self.saved_at_wall_ms
            && self
                .expires_at_wall_ms
                .is_none_or(|expires| at.now_wall_ms < expires)
    }

    fn provider_passed(&self, at: TwitchUpkeepMoment) -> bool {
        self.provider_deadline_ms
            .is_some_and(|deadline| at.now_ms >= deadline)
    }

    fn refresh(&mut self, at: TwitchUpkeepMoment) -> TwitchUpkeepAction {
        self.limit(at);
        if !self.in_budget(at) {
            return self.replacement_failed(at, TwitchAuthFailure::Expired);
        }
        self.locked = true;
        self.act(
            TwitchUpkeepStage::ReadingForRefresh,
            TwitchUpkeepAction::ReadForRefresh,
        )
    }

    fn validation_failed(
        &mut self,
        at: TwitchUpkeepMoment,
        failure: TwitchAuthFailure,
    ) -> TwitchUpkeepAction {
        if !at.current {
            return self.end(TwitchUpkeepEnd::Superseded);
        }
        self.locked = false;
        self.after = Some(TwitchUpkeepEnd::Failed {
            event: TwitchSessionEvent::ValidationFailed { failure },
        });
        self.act(TwitchUpkeepStage::Confirming, TwitchUpkeepAction::Confirm)
    }

    fn read_retiring(&mut self) -> TwitchUpkeepAction {
        self.act(
            TwitchUpkeepStage::ReadingRetiring,
            TwitchUpkeepAction::ReadRetiring,
        )
    }

    /// The revocation before a Connect's record ended, or the one after the
    /// record was replaced did, which ends the operation. A check's leads to
    /// its pair.
    fn retired(&mut self) -> TwitchUpkeepAction {
        if matches!(self.operation, TwitchUpkeepOperation::Check { .. }) {
            self.adopt()
        } else if self.replaced {
            self.end(TwitchUpkeepEnd::Replaced {
                revocation_confirmed: self.revocation_confirmed,
            })
        } else {
            self.act(TwitchUpkeepStage::Replacing, TwitchUpkeepAction::Replace)
        }
    }

    fn record(&mut self, at: TwitchUpkeepMoment, record: TwitchUpkeepRecord) -> TwitchUpkeepAction {
        use TwitchUpkeepAction as A;
        use TwitchUpkeepRecord as R;
        use TwitchUpkeepStage as S;
        let TwitchUpkeepOperation::Check {
            unauthorized,
            allow_refresh,
        } = self.operation
        else {
            return A::None;
        };
        // The wait for the record's lock is not the refresh's.
        if self.stage == S::ReadingForRefresh {
            self.limit(at);
        }
        match (self.stage, record) {
            (S::Reading, R::Changed) => self.end(TwitchUpkeepEnd::Superseded),
            (S::Reading, R::Missing) => self.end(TwitchUpkeepEnd::NoPair {
                state: TwitchAccountState::Missing,
            }),
            (S::Reading, R::Marker) => self.end(TwitchUpkeepEnd::NoPair {
                state: TwitchAccountState::ReconnectRequired,
            }),
            (S::Reading, R::Ready { .. }) if !at.current => self.end(TwitchUpkeepEnd::Superseded),
            (
                S::Reading,
                R::Ready {
                    saved_at_wall_ms,
                    expires_at_wall_ms,
                },
            ) => match twitch_validation_plan(
                saved_at_wall_ms,
                expires_at_wall_ms,
                at.now_wall_ms,
                unauthorized,
                allow_refresh,
            ) {
                TwitchValidationPlan::ReconnectRequired => {
                    self.reconnect(TwitchSessionEvent::Expired)
                }
                TwitchValidationPlan::AuthorizationRequired => self.end(TwitchUpkeepEnd::Failed {
                    event: TwitchSessionEvent::Unverified { refused: false },
                }),
                TwitchValidationPlan::Refresh => self.refresh(at),
                TwitchValidationPlan::Validate => {
                    self.started_ms = at.now_ms;
                    self.act(S::Validating, A::Validate)
                }
            },
            (S::Confirming, R::Ready { .. }) if at.current => match self.after {
                Some(TwitchUpkeepEnd::Failed {
                    event: TwitchSessionEvent::ValidationFailed { failure },
                }) if twitch_auth_failure_reconnects(failure) => {
                    self.reconnect(TwitchSessionEvent::ValidationFailed { failure })
                }
                after => self.end(after.unwrap_or(EXPIRED)),
            },
            (S::Confirming, _) => self.end(TwitchUpkeepEnd::Superseded),
            (
                S::ReadingForExpiry,
                R::Ready {
                    saved_at_wall_ms,
                    expires_at_wall_ms,
                },
            ) if at.current && !self.provider_passed(at) => {
                // Only a sooner bound is saved.
                let sooner = twitch_expiry_tightens(expires_at_wall_ms, self.expires_at_wall_ms);
                self.saved_at_wall_ms = saved_at_wall_ms;
                self.expires_at_wall_ms = sooner.or(expires_at_wall_ms);
                if !self.saved_current(at) {
                    return self.reconnect(TwitchSessionEvent::Expired);
                }
                match sooner {
                    Some(expires_at_wall_ms) => {
                        self.act(S::SavingExpiry, A::SaveExpiry { expires_at_wall_ms })
                    }
                    None => self.usable(),
                }
            }
            (S::ReadingForExpiry, _) => self.expiry_lost(at),
            (S::ReadingForRefresh, R::Ready { .. }) if at.current && self.in_budget(at) => {
                self.finishing = true;
                self.act(S::SavingRefreshMarker, A::SaveRefreshMarker)
            }
            (S::ReadingForRefresh, _) => self.lost(at),
            _ => A::None,
        }
    }

    /// The sooner expiry may not be saved: it has passed, or the operation
    /// was superseded.
    fn expiry_lost(&mut self, at: TwitchUpkeepMoment) -> TwitchUpkeepAction {
        if self.provider_passed(at) {
            self.reconnect(TwitchSessionEvent::Expired)
        } else {
            self.end(TwitchUpkeepEnd::Superseded)
        }
    }

    fn answer(
        &mut self,
        at: TwitchUpkeepMoment,
        status: i32,
        answer: TwitchUpkeepAnswer,
    ) -> TwitchUpkeepAction {
        use TwitchAuthFailure as F;
        use TwitchUpkeepStage as S;
        if self.stage == S::Validating {
            return self.validated(at, status, answer);
        }
        if !matches!(self.stage, S::Refreshing | S::ValidatingRefreshed) {
            return TwitchUpkeepAction::None;
        }
        // The refresh token is spent, or may be: every way out but a saved
        // new pair is a failed replacement.
        if !self.in_budget(at) {
            return self.replacement_failed(at, F::Expired);
        }
        let lifetime_ms = match answer {
            TwitchUpkeepAnswer::Accepted { lifetime_ms } => lifetime_ms,
            TwitchUpkeepAnswer::Failed { failure } => return self.replacement_failed(at, failure),
        };
        if !at.current {
            return self.replacement_failed(at, F::Network);
        }
        if self.stage == S::Refreshing {
            let Some(acceptance) =
                twitch_refresh_acceptance(self.began_ms, self.started_ms, lifetime_ms)
            else {
                return self.replacement_failed(at, F::Network);
            };
            self.token_deadline_ms = acceptance.token_deadline_ms;
            if at.now_ms >= acceptance.acceptance_deadline_ms {
                return self.replacement_failed(at, F::Expired);
            }
            self.started_ms = at.now_ms;
            return self.act(
                S::ValidatingRefreshed,
                TwitchUpkeepAction::ValidateRefreshed,
            );
        }
        // The new pair carries only its own stated expiry, from its
        // acceptance now.
        match twitch_validated_expiry(
            self.token_deadline_ms,
            self.started_ms,
            lifetime_ms,
            at.now_ms,
            at.now_wall_ms,
        ) {
            None => self.replacement_failed(at, F::Network),
            Some(TwitchValidatedExpiry::Expired) => self.replacement_failed(at, F::Expired),
            Some(TwitchValidatedExpiry::Current {
                provider_deadline_ms,
                provider_expires_at_wall_ms,
                fresh_until_ms,
            }) => {
                self.provider_deadline_ms = provider_deadline_ms;
                self.expires_at_wall_ms = provider_expires_at_wall_ms;
                self.fresh_until_ms = fresh_until_ms;
                self.saved_at_wall_ms = at.now_wall_ms;
                self.act(
                    S::SavingRefreshed,
                    TwitchUpkeepAction::SaveRefreshed {
                        saved_at_wall_ms: self.saved_at_wall_ms,
                        expires_at_wall_ms: self.expires_at_wall_ms,
                    },
                )
            }
        }
    }

    /// The saved pair's validation was answered. Only 200 and Twitch's 400
    /// and 401 describe the pair.
    fn validated(
        &mut self,
        at: TwitchUpkeepMoment,
        status: i32,
        answer: TwitchUpkeepAnswer,
    ) -> TwitchUpkeepAction {
        if !at.current {
            return self.end(TwitchUpkeepEnd::Superseded);
        }
        let allow_refresh = matches!(
            self.operation,
            TwitchUpkeepOperation::Check {
                allow_refresh: true,
                ..
            }
        );
        match twitch_validation_status(status, allow_refresh) {
            TwitchValidationStatus::Refresh => return self.refresh(at),
            TwitchValidationStatus::AuthorizationRequired => {
                return self.end(TwitchUpkeepEnd::Failed {
                    event: TwitchSessionEvent::Unverified { refused: true },
                });
            }
            TwitchValidationStatus::TemporaryFailure => return self.unanswered(at, false),
            TwitchValidationStatus::Answered => {}
        }
        let lifetime_ms = match answer {
            TwitchUpkeepAnswer::Accepted { lifetime_ms } => lifetime_ms,
            TwitchUpkeepAnswer::Failed { failure } => return self.validation_failed(at, failure),
        };
        match twitch_validated_expiry(
            None,
            self.started_ms,
            lifetime_ms,
            at.now_ms,
            at.now_wall_ms,
        ) {
            None => self.unanswered(at, false),
            Some(TwitchValidatedExpiry::Expired) => self.reconnect(TwitchSessionEvent::Expired),
            Some(TwitchValidatedExpiry::Current {
                provider_deadline_ms,
                provider_expires_at_wall_ms,
                fresh_until_ms,
            }) => {
                self.provider_deadline_ms = provider_deadline_ms;
                self.expires_at_wall_ms = provider_expires_at_wall_ms;
                self.fresh_until_ms = fresh_until_ms;
                if provider_deadline_ms.is_none() {
                    return self.usable();
                }
                self.locked = true;
                self.act(
                    TwitchUpkeepStage::ReadingForExpiry,
                    TwitchUpkeepAction::ReadForExpiry,
                )
            }
        }
    }

    /// No answer decides nothing about a saved pair, but a refresh that
    /// began may have spent its token.
    fn unanswered(&mut self, at: TwitchUpkeepMoment, late: bool) -> TwitchUpkeepAction {
        if self.refreshing() {
            return self.replacement_failed(
                at,
                if late {
                    TwitchAuthFailure::Expired
                } else {
                    TwitchAuthFailure::Network
                },
            );
        }
        self.end(if at.open {
            TwitchUpkeepEnd::Failed {
                event: TwitchSessionEvent::Unanswered,
            }
        } else {
            TwitchUpkeepEnd::Superseded
        })
    }

    fn saved(&mut self, at: TwitchUpkeepMoment) -> TwitchUpkeepAction {
        use TwitchUpkeepAction as A;
        use TwitchUpkeepStage as S;
        match self.stage {
            S::SavingExpiry | S::SavingRefreshed => {
                if at.current {
                    self.usable()
                } else {
                    self.end(TwitchUpkeepEnd::Superseded)
                }
            }
            S::SavingRefreshMarker => {
                if at.current && self.in_budget(at) {
                    self.started_ms = at.now_ms;
                    self.act(S::Refreshing, A::Refresh)
                } else {
                    self.lost(at)
                }
            }
            S::SavingReconnect => self.written(),
            S::SavingRetired => self.retired(),
            S::Replacing => {
                self.replaced = true;
                self.revocation_confirmed = true;
                self.read_retiring()
            }
            _ => A::None,
        }
    }

    /// The marker that gives a pair up is written, or another record replaced
    /// the pair first.
    fn written(&mut self) -> TwitchUpkeepAction {
        self.end(self.after.unwrap_or(EXPIRED))
    }

    fn changed(&mut self, at: TwitchUpkeepMoment) -> TwitchUpkeepAction {
        use TwitchUpkeepStage as S;
        match self.stage {
            S::SavingExpiry => self.expiry_lost(at),
            S::SavingRefreshMarker | S::SavingRefreshed => self.lost(at),
            S::SavingReconnect => self.written(),
            S::Replacing => self.end(TwitchUpkeepEnd::Superseded),
            S::SavingRetired if matches!(self.operation, TwitchUpkeepOperation::Check { .. }) => {
                self.end(TwitchUpkeepEnd::Superseded)
            }
            _ => TwitchUpkeepAction::None,
        }
    }

    fn apply(&mut self, event: TwitchUpkeepEvent) -> TwitchUpkeepAction {
        use TwitchUpkeepAction as A;
        use TwitchUpkeepEvent as E;
        use TwitchUpkeepStage as S;
        let idle = matches!(self.stage, S::Idle | S::Ended);
        match event {
            E::Start { at, operation } if idle => {
                *self = Self {
                    operation,
                    began_ms: at.now_ms,
                    ..Self::default()
                };
                match operation {
                    TwitchUpkeepOperation::Check { .. } if !at.open => {
                        self.end(TwitchUpkeepEnd::Superseded)
                    }
                    TwitchUpkeepOperation::Check { .. } => self.act(S::Reading, A::Read),
                    // A token an earlier replacement left is revoked before
                    // this one would drop it.
                    TwitchUpkeepOperation::Connect => self.read_retiring(),
                    TwitchUpkeepOperation::Forget { .. } => self.act(S::Replacing, A::Replace),
                }
            }
            E::Record { at, record } => self.record(at, record),
            E::Answer { at, status, answer } => self.answer(at, status, answer),
            E::Unanswered { at, late }
                if !idle && matches!(self.operation, TwitchUpkeepOperation::Check { .. }) =>
            {
                self.unanswered(at, late)
            }
            E::Saved { at } => self.saved(at),
            E::Changed { at } => self.changed(at),
            E::Refused { at, failure } => match self.stage {
                S::SavingExpiry if failure == TwitchAuthFailure::Expired => {
                    self.reconnect(TwitchSessionEvent::Expired)
                }
                S::SavingExpiry => self.validation_failed(at, failure),
                S::SavingRefreshed => self.replacement_failed(at, failure),
                _ => A::None,
            },
            // A Connect goes on to replace a record it cannot read.
            E::StorageFailed { .. }
                if self.operation == TwitchUpkeepOperation::Connect
                    && !self.replaced
                    && matches!(
                        self.stage,
                        S::ReadingRetiring | S::Revoking | S::SavingRetired
                    ) =>
            {
                self.retired()
            }
            E::StorageFailed { client_mismatch } if !idle => self.end(TwitchUpkeepEnd::Failed {
                event: TwitchSessionEvent::StorageFailed { client_mismatch },
            }),
            E::Retiring { held } if self.stage == S::ReadingRetiring => {
                if held && self.revocations >= RECORD_TOKENS {
                    // Only a host that names the same token again, such as
                    // one whose cleared record does keep it, gets here.
                    self.revocation_confirmed = false;
                    self.retired()
                } else if held {
                    self.act(S::Revoking, A::Revoke)
                } else {
                    self.retired()
                }
            }
            // Nothing is stored, so each token the host holds follows.
            E::Revoked { confirmed }
                if self.stage == S::Revoking
                    && self.operation == (TwitchUpkeepOperation::Forget { keeps_token: false }) =>
            {
                self.revocation_confirmed &= confirmed;
                self.revocations += 1;
                self.read_retiring()
            }
            E::Revoked { confirmed } if self.stage == S::Revoking => {
                self.revocation_confirmed = confirmed;
                self.act(S::SavingRetired, A::SaveRetired)
            }
            E::Adopted { .. } if self.stage == S::Adopting => self.end(TwitchUpkeepEnd::Adopted),
            _ => A::None,
        }
    }
}

/// Applies events to an upkeep operation in order, with one action per event.
#[export]
pub fn twitch_upkeep_apply(
    state: Option<TwitchUpkeepState>,
    events: Vec<TwitchUpkeepEvent>,
) -> TwitchUpkeepApplied {
    let mut state = state.unwrap_or_default();
    let actions = events.into_iter().map(|event| state.apply(event)).collect();
    TwitchUpkeepApplied { state, actions }
}

#[cfg(test)]
mod tests {
    use super::*;
    use TwitchUpkeepAction as A;
    use TwitchUpkeepEvent as E;

    const CHECK: TwitchUpkeepOperation = TwitchUpkeepOperation::Check {
        unauthorized: false,
        allow_refresh: true,
    };
    const FORGET: TwitchUpkeepOperation = TwitchUpkeepOperation::Forget { keeps_token: true };
    const WALL: i64 = 1_800_000_000_000;

    /// The record a host keeps. Numbers stand for tokens; `retiring` is an
    /// access token awaiting revocation.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Stored {
        None,
        Ready {
            pair: u32,
            expires: Option<i64>,
            retiring: Option<u32>,
        },
        Refreshing {
            retiring: Option<u32>,
        },
        Reconnect {
            retiring: Option<u32>,
        },
        Cleared {
            retiring: Option<u32>,
        },
    }

    impl Stored {
        fn retiring(self) -> Option<u32> {
            match self {
                Self::None => None,
                Self::Ready { retiring, .. }
                | Self::Refreshing { retiring }
                | Self::Reconnect { retiring }
                | Self::Cleared { retiring } => retiring,
            }
        }
        /// The token a replacement keeps for revocation.
        fn replaced(self) -> Option<u32> {
            match self {
                Self::Ready { pair, .. } => Some(pair),
                other => other.retiring(),
            }
        }
    }

    /// How a run is interrupted at one action.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Fault {
        /// The process ends before the action takes effect.
        CrashBefore,
        /// It ends after the effect, before the host learns of it.
        CrashAfter,
        /// A request is not answered: before it reached Twitch, or after.
        LostBefore,
        LostAfter,
        /// A write fails.
        Storage,
        /// The operation's owner changes, or its session closes.
        Superseded,
        Closed,
        /// The user cancels it, or leaves the app.
        Stopped,
        /// The refresh's time passes.
        Late,
    }

    /// A host with its record and Twitch. A refresh token works once.
    struct World {
        now: i64,
        open: bool,
        current: bool,
        stopped: bool,
        stored: Stored,
        next: u32,
        /// The pair Twitch accepts, and the access tokens it refuses.
        valid: u32,
        refused: Vec<u32>,
        spent: Vec<u32>,
        revoked: Vec<u32>,
        saved_refreshed: bool,
    }

    impl World {
        fn new(stored: Stored) -> Self {
            Self {
                now: 1_000,
                open: true,
                current: true,
                stopped: false,
                stored,
                next: 2,
                valid: 1,
                refused: Vec::new(),
                spent: Vec::new(),
                revoked: Vec::new(),
                saved_refreshed: false,
            }
        }
        fn at(&self, finishing: bool) -> TwitchUpkeepMoment {
            let open = self.open && (finishing || !self.stopped);
            TwitchUpkeepMoment {
                now_ms: self.now,
                now_wall_ms: WALL + self.now,
                open,
                current: open && self.current,
            }
        }
        fn record(&self) -> TwitchUpkeepRecord {
            match self.stored {
                Stored::None | Stored::Cleared { .. } => TwitchUpkeepRecord::Missing,
                Stored::Ready { expires, .. } => TwitchUpkeepRecord::Ready {
                    saved_at_wall_ms: WALL,
                    expires_at_wall_ms: expires,
                },
                _ => TwitchUpkeepRecord::Marker,
            }
        }
        fn validate(&self, at: TwitchUpkeepMoment, pair: u32) -> TwitchUpkeepEvent {
            let accepted = pair == self.valid && !self.refused.contains(&pair);
            E::Answer {
                at,
                status: if accepted { 200 } else { 401 },
                answer: if accepted {
                    TwitchUpkeepAnswer::Accepted {
                        lifetime_ms: Some(3_600_000),
                    }
                } else {
                    TwitchUpkeepAnswer::Failed {
                        failure: TwitchAuthFailure::Rejected,
                    }
                },
            }
        }
        /// Runs an operation to its end, with a fault at the action `fault`
        /// counts to. `None` when a crash ended it.
        fn run(
            &mut self,
            operation: TwitchUpkeepOperation,
            fault: Option<(usize, Fault)>,
        ) -> Option<TwitchUpkeepEnd> {
            let (mut pair, mut refreshed) = (0, 0);
            // The cleared record's tokens, when it keeps none.
            let mut memory: Vec<u32> = Vec::new();
            let mut state = None;
            let mut event = E::Start {
                at: self.at(false),
                operation,
            };
            for step in 0.. {
                let applied = twitch_upkeep_apply(state, vec![event]);
                state = Some(applied.state);
                let finishing = applied.state.finishing;
                let action = applied.actions[0];
                if let A::Ended { end } = action {
                    assert!(!applied.state.locked && !finishing);
                    return Some(end);
                }
                let fault = fault.filter(|(at, _)| *at == step).map(|(_, fault)| fault);
                let request = matches!(
                    action,
                    A::Validate | A::Refresh | A::ValidateRefreshed | A::Revoke
                );
                let adopts = matches!(action, A::Adopt { .. });
                match fault {
                    Some(Fault::CrashBefore) => return None,
                    Some(Fault::LostBefore) if request => {
                        event = if action == A::Revoke {
                            E::Revoked { confirmed: false }
                        } else {
                            E::Unanswered {
                                at: self.at(finishing),
                                late: false,
                            }
                        };
                        continue;
                    }
                    Some(Fault::Storage) if !request && !adopts => {
                        event = E::StorageFailed {
                            client_mismatch: false,
                        };
                        continue;
                    }
                    _ => {}
                }
                self.stopped |= fault == Some(Fault::Stopped);
                let check = matches!(operation, TwitchUpkeepOperation::Check { .. });
                if self.stopped && check && !finishing && request {
                    // The host stops the request.
                    event = E::Unanswered {
                        at: self.at(false),
                        late: false,
                    };
                    continue;
                }
                let saved = self.stored;
                match action {
                    A::SaveExpiry { expires_at_wall_ms } => {
                        self.stored = Stored::Ready {
                            pair,
                            expires: Some(expires_at_wall_ms),
                            retiring: saved.retiring(),
                        };
                    }
                    A::SaveRefreshMarker => {
                        self.stored = Stored::Refreshing {
                            retiring: Some(pair),
                        };
                    }
                    A::Refresh => {
                        assert!(
                            matches!(self.stored, Stored::Refreshing { .. }),
                            "the marker comes first"
                        );
                        assert!(
                            !self.spent.contains(&pair),
                            "a refresh token is never sent twice"
                        );
                        self.spent.push(pair);
                        refreshed = self.next;
                        self.next += 1;
                        self.valid = refreshed;
                    }
                    A::SaveRefreshed {
                        expires_at_wall_ms, ..
                    } => {
                        self.stored = Stored::Ready {
                            pair: refreshed,
                            expires: expires_at_wall_ms,
                            retiring: None,
                        };
                        pair = refreshed;
                        self.saved_refreshed = true;
                    }
                    A::SaveReconnect => {
                        self.stored = Stored::Reconnect {
                            retiring: saved.replaced(),
                        };
                    }
                    A::Revoke if memory.is_empty() => self.revoked.extend(saved.retiring()),
                    A::Revoke => self.revoked.push(memory.remove(0)),
                    A::SaveRetired => {
                        self.stored = match saved {
                            Stored::Ready { pair, expires, .. } => Stored::Ready {
                                pair,
                                expires,
                                retiring: None,
                            },
                            Stored::Refreshing { .. } => Stored::Refreshing { retiring: None },
                            Stored::Reconnect { .. } => Stored::Reconnect { retiring: None },
                            Stored::Cleared { .. } => Stored::Cleared { retiring: None },
                            Stored::None => Stored::None,
                        };
                    }
                    A::Replace => {
                        let retiring = saved.replaced();
                        self.stored = match operation {
                            TwitchUpkeepOperation::Connect => {
                                self.valid = self.next;
                                self.next += 1;
                                Stored::Ready {
                                    pair: self.valid,
                                    expires: None,
                                    retiring,
                                }
                            }
                            TwitchUpkeepOperation::Forget { keeps_token } => {
                                memory = [retiring, saved.retiring()]
                                    .into_iter()
                                    .flatten()
                                    .filter(|_| !keeps_token)
                                    .collect();
                                memory.dedup();
                                Stored::Cleared {
                                    retiring: retiring.filter(|_| keeps_token),
                                }
                            }
                            TwitchUpkeepOperation::Check { .. } => unreachable!(),
                        };
                    }
                    _ => {}
                }
                match fault {
                    Some(Fault::CrashAfter) => return None,
                    Some(Fault::LostAfter) if request => {
                        event = if action == A::Revoke {
                            E::Revoked { confirmed: false }
                        } else {
                            E::Unanswered {
                                at: self.at(finishing),
                                late: false,
                            }
                        };
                        continue;
                    }
                    Some(Fault::Superseded) => self.current = false,
                    Some(Fault::Closed) => self.open = false,
                    Some(Fault::Late) => self.now += 30_000,
                    _ => {}
                }
                let at = self.at(finishing);
                event = match action {
                    A::Read | A::Confirm | A::ReadForExpiry | A::ReadForRefresh => {
                        if let Stored::Ready { pair: held, .. } = self.stored {
                            pair = held;
                        }
                        E::Record {
                            at,
                            record: self.record(),
                        }
                    }
                    A::Validate => self.validate(at, pair),
                    A::Refresh => E::Answer {
                        at,
                        status: 200,
                        answer: TwitchUpkeepAnswer::Accepted {
                            lifetime_ms: Some(3_600_000),
                        },
                    },
                    A::ValidateRefreshed => self.validate(at, refreshed),
                    A::Adopt { .. } => E::Adopted { at },
                    A::ReadRetiring => E::Retiring {
                        held: self.stored.retiring().is_some() || !memory.is_empty(),
                    },
                    A::Revoke => E::Revoked { confirmed: true },
                    _ => E::Saved { at },
                };
            }
            unreachable!()
        }
    }

    fn ready(expires: Option<i64>) -> Stored {
        Stored::Ready {
            pair: 1,
            expires,
            retiring: None,
        }
    }

    /// A pair whose stated expiry passed, so a check refreshes it.
    fn lapsed() -> World {
        World::new(ready(Some(WALL + 500)))
    }

    const FAULTS: [Fault; 9] = [
        Fault::CrashBefore,
        Fault::CrashAfter,
        Fault::LostBefore,
        Fault::LostAfter,
        Fault::Storage,
        Fault::Superseded,
        Fault::Closed,
        Fault::Stopped,
        Fault::Late,
    ];

    #[test]
    fn an_interrupted_refresh_never_sends_its_token_again_or_passes_as_success() {
        for fault in FAULTS {
            for step in 0..8 {
                let mut world = lapsed();
                let end = world.run(CHECK, Some((step, fault)));
                let context = format!("{fault:?} at {step}: {end:?}");
                // Once saved, the new pair stays.
                if world.saved_refreshed {
                    assert!(
                        matches!(world.stored, Stored::Ready { pair: 2, .. }),
                        "{context}"
                    );
                }
                // Stopping it costs nothing: the old pair is untouched, or
                // the refresh goes on to the new one.
                if fault == Fault::Stopped {
                    assert!(
                        matches!(world.stored, Stored::Ready { .. }),
                        "{context}: {:?}",
                        world.stored
                    );
                    assert_eq!(world.spent.is_empty(), !world.saved_refreshed, "{context}");
                }
                if end == Some(TwitchUpkeepEnd::Adopted) {
                    assert!(
                        matches!(world.stored, Stored::Ready { pair, .. } if pair == world.valid),
                        "{context}"
                    );
                }
                // Before the marker the pair stays saved; after it there is
                // a marker, or the whole new pair.
                match world.stored {
                    Stored::Ready { pair, .. } => assert_eq!(pair, world.valid, "{context}"),
                    Stored::Refreshing { retiring } | Stored::Reconnect { retiring } => {
                        assert!(retiring.is_some(), "{context}");
                    }
                    other => panic!("{context}: {other:?}"),
                }
                // Whatever happened, the next check neither repeats the spent
                // token (`run` asserts it) nor revives a marker.
                (world.open, world.current, world.stopped) = (true, true, false);
                let stored = world.stored;
                let again = world.run(CHECK, None);
                match stored {
                    Stored::Ready { .. } => {
                        assert_eq!(again, Some(TwitchUpkeepEnd::Adopted), "{context}");
                    }
                    _ => {
                        assert_eq!(
                            again,
                            Some(TwitchUpkeepEnd::NoPair {
                                state: TwitchAccountState::ReconnectRequired
                            }),
                            "{context}"
                        );
                        assert_eq!(world.stored, stored, "{context}");
                    }
                }
            }
        }
    }

    #[test]
    fn a_kept_pair_survives_every_interrupted_check_and_its_leftover_token_is_revoked() {
        let leftover = Stored::Ready {
            pair: 1,
            expires: None,
            retiring: Some(9),
        };
        for fault in FAULTS {
            for step in 0..9 {
                let mut world = World::new(leftover);
                let end = world.run(CHECK, Some((step, fault)));
                let context = format!("{fault:?} at {step}: {end:?}");
                assert!(
                    matches!(world.stored, Stored::Ready { pair: 1, .. }),
                    "{context}: {:?}",
                    world.stored
                );
                assert!(world.spent.is_empty(), "{context}");
                // The token is dropped only once its revocation was tried.
                let lost = fault == Fault::LostBefore && world.stored.retiring().is_none();
                assert!(
                    lost || world.stored.retiring() == Some(9) || world.revoked.contains(&9),
                    "{context}"
                );
                (world.open, world.current, world.stopped) = (true, true, false);
                assert_eq!(
                    world.run(CHECK, None),
                    Some(TwitchUpkeepEnd::Adopted),
                    "{context}"
                );
                assert_eq!(world.stored.retiring(), None, "{context}");
            }
        }
        // A check that may not refresh leaves the record as it is.
        let mut world = World::new(leftover);
        let read_only = TwitchUpkeepOperation::Check {
            unauthorized: false,
            allow_refresh: false,
        };
        assert_eq!(world.run(read_only, None), Some(TwitchUpkeepEnd::Adopted));
        assert_eq!(world.stored.retiring(), Some(9));
    }

    #[test]
    fn an_interrupted_connect_leaves_the_old_pair_or_the_new_one() {
        let old = Stored::Ready {
            pair: 1,
            expires: None,
            retiring: Some(9),
        };
        for fault in FAULTS {
            for step in 0..8 {
                let mut world = World::new(old);
                let end = world.run(TwitchUpkeepOperation::Connect, Some((step, fault)));
                let context = format!("{fault:?} at {step}: {end:?}");
                let Stored::Ready { pair, .. } = world.stored else {
                    panic!("{context}: {:?}", world.stored);
                };
                assert_eq!(pair, world.valid, "{context}");
                assert!(!world.revoked.contains(&pair), "{context}");
                if matches!(end, Some(TwitchUpkeepEnd::Replaced { .. })) {
                    assert_eq!(pair, 2, "{context}");
                }
                // The next check uses it, and revokes what is left of the
                // replaced account.
                (world.open, world.current, world.stopped) = (true, true, false);
                assert_eq!(
                    world.run(CHECK, None),
                    Some(TwitchUpkeepEnd::Adopted),
                    "{context}"
                );
                assert_eq!(world.stored.retiring(), None, "{context}");
                assert!(
                    pair == 1 || world.revoked.contains(&1) || fault == Fault::LostBefore,
                    "{context}"
                );
            }
        }
    }

    #[test]
    fn an_interrupted_forget_keeps_the_token_until_its_revocation_was_tried() {
        for fault in FAULTS {
            for step in 0..4 {
                let mut world = World::new(ready(None));
                let end = world.run(FORGET, Some((step, fault)));
                let context = format!("{fault:?} at {step}: {end:?}");
                let tried = world.revoked.contains(&1) || fault == Fault::LostBefore && step == 2;
                assert!(
                    tried || world.stored.replaced() == Some(1),
                    "{context}: {:?}",
                    world.stored
                );
                if let Some(TwitchUpkeepEnd::Replaced {
                    revocation_confirmed,
                }) = end
                {
                    assert_eq!(
                        world.stored,
                        Stored::Cleared { retiring: None },
                        "{context}"
                    );
                    let lost = step == 2 && matches!(fault, Fault::LostBefore | Fault::LostAfter);
                    assert_eq!(revocation_confirmed, !lost, "{context}");
                }
                // The next sign-in revokes what an interrupted Forget left.
                world.run(TwitchUpkeepOperation::Connect, None);
                assert!(tried || world.revoked.contains(&1), "{context}");
            }
        }
    }

    #[test]
    fn a_forget_that_keeps_no_token_stores_none_and_claims_no_unconfirmed_revocation() {
        for fault in FAULTS {
            for step in 0..7 {
                let mut world = World::new(Stored::Ready {
                    pair: 1,
                    expires: None,
                    retiring: Some(9),
                });
                let before = world.stored;
                let end = world.run(
                    TwitchUpkeepOperation::Forget { keeps_token: false },
                    Some((step, fault)),
                );
                let context = format!("{fault:?} at {step}: {end:?}");
                // Whatever interrupted it, the record is untouched or empty.
                assert!(
                    world.stored == before || world.stored == Stored::Cleared { retiring: None },
                    "{context}: {:?}",
                    world.stored
                );
                if let Some(TwitchUpkeepEnd::Replaced {
                    revocation_confirmed: true,
                }) = end
                {
                    assert_eq!(world.revoked, [1, 9], "{context}");
                }
            }
        }
    }

    /// A host that forgets with `keeps_token: false` but keeps the token in
    /// its cleared record names it again after each revocation.
    #[test]
    fn a_forget_whose_token_never_goes_ends_unconfirmed() {
        let at = World::new(Stored::None).at(false);
        let start = E::Start {
            at,
            operation: TwitchUpkeepOperation::Forget { keeps_token: false },
        };
        let mut applied = twitch_upkeep_apply(None, vec![start, E::Saved { at }]);
        let mut revocations = 0;
        loop {
            let event = match applied.actions.last() {
                Some(A::ReadRetiring) => E::Retiring { held: true },
                Some(A::Revoke) => {
                    revocations += 1;
                    assert!(revocations < 10);
                    E::Revoked { confirmed: true }
                }
                other => {
                    assert_eq!(
                        other,
                        Some(&A::Ended {
                            end: TwitchUpkeepEnd::Replaced {
                                revocation_confirmed: false
                            }
                        })
                    );
                    break;
                }
            };
            applied = twitch_upkeep_apply(Some(applied.state), vec![event]);
        }
        assert_eq!(revocations, 2);
    }

    #[test]
    fn connect_revokes_an_earlier_token_before_replacing_the_record() {
        let mut world = World::new(Stored::Ready {
            pair: 1,
            expires: None,
            retiring: Some(9),
        });
        assert_eq!(
            world.run(TwitchUpkeepOperation::Connect, None),
            Some(TwitchUpkeepEnd::Replaced {
                revocation_confirmed: true
            })
        );
        assert_eq!(world.revoked, [9, 1]);
        assert_eq!(
            world.stored,
            Stored::Ready {
                pair: 2,
                expires: None,
                retiring: None
            }
        );
        // An unreadable record does not stop a Connect from replacing it.
        let applied = twitch_upkeep_apply(
            None,
            vec![
                E::Start {
                    at: world.at(false),
                    operation: TwitchUpkeepOperation::Connect,
                },
                E::StorageFailed {
                    client_mismatch: true,
                },
            ],
        );
        assert_eq!(applied.actions, [A::ReadRetiring, A::Replace]);
    }

    #[test]
    fn a_second_caller_finds_the_refreshed_pair_and_spends_nothing() {
        // Both read the lapsed pair; the first refreshes while the second
        // waits for the lock.
        let mut world = lapsed();
        let start = E::Start {
            at: world.at(false),
            operation: CHECK,
        };
        let read = E::Record {
            at: world.at(false),
            record: world.record(),
        };
        let second = twitch_upkeep_apply(None, vec![start, read]);
        assert_eq!(second.actions, [A::Read, A::ReadForRefresh]);
        assert!(second.state.locked);
        assert_eq!(world.run(CHECK, None), Some(TwitchUpkeepEnd::Adopted));
        let found = E::Record {
            at: world.at(false),
            record: TwitchUpkeepRecord::Changed,
        };
        let second = twitch_upkeep_apply(Some(second.state), vec![found]);
        assert_eq!(
            second.actions,
            [A::Ended {
                end: TwitchUpkeepEnd::Superseded
            }]
        );
        assert_eq!(world.spent, [1]);
    }

    #[test]
    fn events_out_of_turn_change_nothing() {
        let at = World::new(Stored::None).at(false);
        let applied = twitch_upkeep_apply(
            None,
            vec![
                E::Saved { at },
                E::Changed { at },
                E::Adopted { at },
                E::Revoked { confirmed: true },
                E::Unanswered { at, late: false },
                E::StorageFailed {
                    client_mismatch: false,
                },
            ],
        );
        assert_eq!(applied.state, TwitchUpkeepState::default());
        assert!(applied.actions.iter().all(|action| *action == A::None));
    }
}
