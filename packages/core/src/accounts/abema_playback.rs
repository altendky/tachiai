//! What a saved ABEMA account means for playback (#1777), ported from
//! Android's `AbemaAccountAccessOwner` and `AbemaViewerStartup`: whether a
//! feed plays as a guest or with the account, and what the viewer's startup
//! does with the account before its reads ([`crate::abema_viewer_checks`]).
//! Hosts read the saved record, make the reads and keep the grant; only its
//! public times, and whether its bearer agrees with them, enter here.

use crate::{AbemaAccountFailure, AbemaAccountGrantTimes, export};

/// An instance's saved ABEMA account as its host read it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaSavedAccountRead {
    /// The saved record could not be read.
    Unreadable,
    /// There is no saved account.
    Missing,
    /// A saved account: its public times, and whether its bearer still
    /// gives the saved expiry ([`crate::abema_bearer_expiry_ms`] at the
    /// time it was accepted).
    Saved {
        grant: AbemaAccountGrantTimes,
        consistent: bool,
    },
}

/// What a feed's preparation does with its instance's saved account.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaPlaybackAccountStart {
    /// No account is saved: the feed plays as a guest.
    Guest,
    /// The account's profile and email registration are read, in
    /// [`crate::abema_viewer_checks`]' order, before the feed plays with
    /// it.
    Validate,
    /// The feed fails ([`crate::abema_account_feed_failure`]); it does not
    /// play as a guest in the account's place.
    Failed { failure: AbemaAccountFailure },
}

/// What a feed's preparation does with `saved` at `now_wall_ms`, where
/// `last_wall_ms` is the latest time an account of the instance was found
/// usable (Android's `AbemaAccountAccessOwner.validate`): a record that
/// cannot be read is a storage failure; without an account the feed plays as
/// a guest; a clock earlier than the account's acceptance or `last_wall_ms`,
/// or an account past its expiry, has expired; a bearer that does not give
/// its saved expiry is then refused; otherwise the account is validated. A
/// failed account never falls back to a guest.
#[export]
pub fn abema_playback_account_start(
    saved: AbemaSavedAccountRead,
    now_wall_ms: i64,
    last_wall_ms: i64,
) -> AbemaPlaybackAccountStart {
    use AbemaAccountFailure as F;
    let failed = |failure| AbemaPlaybackAccountStart::Failed { failure };
    match saved {
        AbemaSavedAccountRead::Unreadable => failed(F::StorageFailed),
        AbemaSavedAccountRead::Missing => AbemaPlaybackAccountStart::Guest,
        AbemaSavedAccountRead::Saved { grant, .. }
            if now_wall_ms < grant.accepted_wall_ms.max(last_wall_ms) =>
        {
            failed(F::Expired)
        }
        AbemaSavedAccountRead::Saved { grant, .. } if now_wall_ms >= grant.expires_wall_ms => {
            failed(F::Expired)
        }
        AbemaSavedAccountRead::Saved {
            consistent: false, ..
        } => failed(F::Refused),
        AbemaSavedAccountRead::Saved { .. } => AbemaPlaybackAccountStart::Validate,
    }
}

/// What the viewer's startup does on a route with its instance's saved
/// account, before its reads.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaViewerStartupStart {
    /// Nothing is read: the route is held for the account to be connected
    /// or renewed (Android's `RequiresMutation`), as for a guest.
    RequiresMutation,
    /// The account is read on the route ([`crate::abema_viewer_checks`]).
    Check,
    /// The route is rejected ([`crate::abema_viewer_startup_failure`]).
    Failed { failure: AbemaAccountFailure },
}

/// What the viewer's startup does with `saved` at `now_wall_ms` (Android's
/// `prepareAbemaViewerStartup`): a record that cannot be read is a storage
/// failure; without an account, or with one past its expiry, the route is
/// held without a read; a clock earlier than the account's acceptance or a
/// bearer that does not give its saved expiry is refused; otherwise the
/// account is read.
#[export]
pub fn abema_viewer_startup_start(
    saved: AbemaSavedAccountRead,
    now_wall_ms: i64,
) -> AbemaViewerStartupStart {
    use AbemaAccountFailure as F;
    match saved {
        AbemaSavedAccountRead::Unreadable => AbemaViewerStartupStart::Failed {
            failure: F::StorageFailed,
        },
        AbemaSavedAccountRead::Missing => AbemaViewerStartupStart::RequiresMutation,
        AbemaSavedAccountRead::Saved { grant, consistent }
            if now_wall_ms < grant.accepted_wall_ms || !consistent =>
        {
            AbemaViewerStartupStart::Failed {
                failure: F::Refused,
            }
        }
        AbemaSavedAccountRead::Saved { grant, .. } if now_wall_ms >= grant.expires_wall_ms => {
            AbemaViewerStartupStart::RequiresMutation
        }
        AbemaSavedAccountRead::Saved { .. } => AbemaViewerStartupStart::Check,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const GRANT: AbemaAccountGrantTimes = AbemaAccountGrantTimes {
        accepted_wall_ms: 1_000,
        expires_wall_ms: 5_000,
    };

    fn saved(consistent: bool) -> AbemaSavedAccountRead {
        AbemaSavedAccountRead::Saved {
            grant: GRANT,
            consistent,
        }
    }

    fn failed(failure: AbemaAccountFailure) -> AbemaPlaybackAccountStart {
        AbemaPlaybackAccountStart::Failed { failure }
    }

    #[test]
    fn a_feed_without_an_account_plays_as_a_guest_and_one_with_it_validates() {
        use AbemaSavedAccountRead as S;
        assert_eq!(
            abema_playback_account_start(S::Missing, 2_000, 0),
            AbemaPlaybackAccountStart::Guest
        );
        assert_eq!(
            abema_playback_account_start(saved(true), 2_000, 1_500),
            AbemaPlaybackAccountStart::Validate
        );
        assert_eq!(
            abema_playback_account_start(S::Unreadable, 2_000, 0),
            failed(AbemaAccountFailure::StorageFailed)
        );
    }

    #[test]
    fn a_feed_refuses_an_expired_rolled_back_or_inconsistent_account() {
        use AbemaAccountFailure as F;
        assert_eq!(
            abema_playback_account_start(saved(true), 5_000, 0),
            failed(F::Expired)
        );
        assert_eq!(
            abema_playback_account_start(saved(true), 999, 0),
            failed(F::Expired)
        );
        assert_eq!(
            abema_playback_account_start(saved(true), 2_000, 2_001),
            failed(F::Expired)
        );
        assert_eq!(
            abema_playback_account_start(saved(false), 2_000, 0),
            failed(F::Refused)
        );
        // A clock set back, or an expiry, wins over the bearer.
        assert_eq!(
            abema_playback_account_start(saved(false), 999, 0),
            failed(F::Expired)
        );
        assert_eq!(
            abema_playback_account_start(saved(false), 5_000, 0),
            failed(F::Expired)
        );
    }

    #[test]
    fn the_startup_holds_a_route_for_a_missing_or_expired_account() {
        use AbemaViewerStartupStart as V;
        assert_eq!(
            abema_viewer_startup_start(AbemaSavedAccountRead::Missing, 2_000),
            V::RequiresMutation
        );
        assert_eq!(
            abema_viewer_startup_start(saved(true), 5_000),
            V::RequiresMutation
        );
        assert_eq!(abema_viewer_startup_start(saved(true), 4_999), V::Check);
        assert_eq!(
            abema_viewer_startup_start(saved(false), 2_000),
            V::Failed {
                failure: AbemaAccountFailure::Refused
            }
        );
        // A clock before the acceptance is refused, as is a bearer that does
        // not agree, even once it would have expired.
        assert_eq!(
            abema_viewer_startup_start(saved(true), 999),
            V::Failed {
                failure: AbemaAccountFailure::Refused
            }
        );
        assert_eq!(
            abema_viewer_startup_start(saved(false), 6_000),
            V::Failed {
                failure: AbemaAccountFailure::Refused
            }
        );
        assert_eq!(
            abema_viewer_startup_start(AbemaSavedAccountRead::Unreadable, 2_000),
            V::Failed {
                failure: AbemaAccountFailure::StorageFailed
            }
        );
    }
}
