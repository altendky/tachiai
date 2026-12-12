//! An ABEMA feed's admission and its preparation failures (#1553), ported
//! from Android's `CachedPrototypeAbemaSession` and `AbemaBootstrapAdmission`:
//! the order its ownership checks run in, which refusal ends the feed with
//! which reason, and what a failed account or public-bundle preparation
//! shows. Hosts run each check once, in the order given, and keep their own
//! clocks, leases and bundles.

use super::{FeedFailure, FeedFailureReason};
use crate::{AbemaAccountFailure, export};

/// Why an ABEMA feed's preparation or playback is no longer admitted. Its
/// diagnostics name the refusal; nothing else about the account, route or
/// source leaves.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaBootstrapRefusal {
    Closed,
    Superseded,
    OwnerInactive,
    /// The feed's player budget stopped.
    BudgetInactive,
    /// The feed's own time ran out.
    Deadline,
    /// The selected stream is no longer this feed's.
    Selection,
    /// The feed's route was replaced.
    Route,
    /// The account lease lapsed.
    Account,
    /// The playback's availability window lapsed.
    Availability,
    /// A premium slot's authority lapsed.
    Premium,
    /// A chase-play slot's authority lapsed.
    Chase,
}

/// The checks an ABEMA feed's admission runs, in order, after its own
/// lifetime checks; the first that fails is the refusal. `held_account`:
/// only the checks of an admitted account (Android's account monitor and
/// authorization check): the account, then a premium slot, then a chase.
/// Otherwise the selection, route, account, availability, premium and chase.
#[export]
pub fn abema_admission_checks(held_account: bool) -> Vec<AbemaBootstrapRefusal> {
    use AbemaBootstrapRefusal as R;
    if held_account {
        vec![R::Account, R::Premium, R::Chase]
    } else {
        vec![
            R::Selection,
            R::Route,
            R::Account,
            R::Availability,
            R::Premium,
            R::Chase,
        ]
    }
}

/// The reason an admission refusal ends the feed with. Any refusal of an
/// admitted account's check (`held_account`), or the account itself, is the
/// account being unavailable; a time-bounded feed whose time ran out or
/// whose budget stopped reached its playback limit; anything else stopped
/// it.
#[export]
pub fn abema_admission_feed_failure(
    refusal: AbemaBootstrapRefusal,
    time_bounded: bool,
    held_account: bool,
) -> FeedFailureReason {
    use AbemaBootstrapRefusal as R;
    match refusal {
        _ if held_account => FeedFailureReason::AbemaAccountUnavailable,
        R::Account => FeedFailureReason::AbemaAccountUnavailable,
        R::Deadline | R::BudgetInactive if time_bounded => FeedFailureReason::PlaybackLimit,
        _ => FeedFailureReason::Stopped,
    }
}

/// A feed's failed account preparation: a temporary failure is a network
/// failure that may continue an active recovery, a time limit is the
/// preparation's timeout, unconfirmed cleanup stays one, and anything else
/// leaves the account unavailable.
#[export]
pub fn abema_account_feed_failure(failure: AbemaAccountFailure) -> FeedFailure {
    use AbemaAccountFailure as F;
    let reason = match failure {
        F::Temporary => FeedFailureReason::NetworkFailed,
        F::TimeLimitReached => FeedFailureReason::PreparationTimeout,
        F::CleanupFailed => FeedFailureReason::CleanupFailed,
        F::Refused | F::NotVerified | F::Expired | F::Cancelled | F::StorageFailed => {
            FeedFailureReason::AbemaAccountUnavailable
        }
    };
    FeedFailure {
        transient_preparation: failure == F::Temporary,
        ..FeedFailure::new(reason)
    }
}

/// Why reading ABEMA's public bundles for a feed failed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaBundleFailure {
    PolicyRefused,
    PinRefused,
    SizeRefused,
    CacheReadFailed,
    CacheWriteFailed,
    DownloadFailed,
    NetworkFailed,
    HttpRefused,
    CookieHandlerRefused,
    Cancelled,
    TimeLimitReached,
    AssetTypeRefused,
}

/// The reason a failed public-bundle read ends the feed with: a network
/// failure, a refused HTTP answer, a timeout, a policy refusal (blocked
/// media), a bundle that is not the pinned one (unsupported media), and
/// otherwise a failed preparation.
#[export]
pub fn abema_bundle_feed_failure(failure: AbemaBundleFailure) -> FeedFailureReason {
    use AbemaBundleFailure as B;
    match failure {
        B::NetworkFailed => FeedFailureReason::NetworkFailed,
        B::HttpRefused => FeedFailureReason::HttpRejected,
        B::TimeLimitReached => FeedFailureReason::PreparationTimeout,
        B::PolicyRefused | B::CookieHandlerRefused => FeedFailureReason::MediaBlocked,
        B::PinRefused | B::SizeRefused | B::AssetTypeRefused => FeedFailureReason::UnsupportedMedia,
        B::CacheReadFailed | B::CacheWriteFailed | B::DownloadFailed | B::Cancelled => {
            FeedFailureReason::PreparationFailed
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_held_account_refusal_is_always_the_account() {
        for refusal in abema_admission_checks(true) {
            assert_eq!(
                abema_admission_feed_failure(refusal, true, true),
                FeedFailureReason::AbemaAccountUnavailable
            );
        }
    }

    #[test]
    fn only_a_time_bounded_feed_reaches_its_limit() {
        assert_eq!(
            abema_admission_feed_failure(AbemaBootstrapRefusal::Deadline, true, false),
            FeedFailureReason::PlaybackLimit
        );
        assert_eq!(
            abema_admission_feed_failure(AbemaBootstrapRefusal::Deadline, false, false),
            FeedFailureReason::Stopped
        );
    }
}
