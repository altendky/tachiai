//! What a provider catalog's failed startup read answered, for
//! [`crate::provider_startup_rejection`]: Android's tables
//! (`AbemaChannelStartupObservation.rejection` and `twitchStartupRejection`),
//! which every platform uses (#1382).

use crate::{
    CatalogPageFailure, StartupReadFailure, TwitchAccountState, TwitchAuthFailure, export,
};

/// An ABEMA channel read's failure: lost access needs an account action, a
/// rate limit stays one, a refused input is malformed, and anything else is
/// another failure.
#[export]
pub fn abema_startup_read_failure(failure: CatalogPageFailure) -> StartupReadFailure {
    match failure {
        CatalogPageFailure::AccessRequired => StartupReadFailure::AccessRequired,
        CatalogPageFailure::RateLimited => StartupReadFailure::RateLimited,
        CatalogPageFailure::InvalidInput => StartupReadFailure::Malformed,
        _ => StartupReadFailure::Other,
    }
}

/// A Twitch grant validation's failure, by the account state it left and
/// its failure: a missing grant or one that must reconnect needs an account
/// action; a superseded or paused validation was cancelled; otherwise an
/// unusable answer or a client, user or scope mismatch is malformed, and
/// anything else is another failure.
#[export]
pub fn twitch_startup_read_failure(
    state: TwitchAccountState,
    failure: Option<TwitchAuthFailure>,
) -> StartupReadFailure {
    use TwitchAuthFailure as F;
    match (state, failure) {
        (TwitchAccountState::Missing | TwitchAccountState::ReconnectRequired, _) => {
            StartupReadFailure::AccessRequired
        }
        (TwitchAccountState::Superseded | TwitchAccountState::Paused, _) => {
            StartupReadFailure::Cancelled
        }
        (_, Some(F::InvalidResponse | F::ClientMismatch | F::UserMismatch | F::ScopeMismatch)) => {
            StartupReadFailure::Malformed
        }
        _ => StartupReadFailure::Other,
    }
}
