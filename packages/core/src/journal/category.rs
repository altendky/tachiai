//! Which failure journal category a provider's own failure has (#1699,
//! Android's `FailureJournal` and its ABEMA preparation page). Transport,
//! media and startup failures have theirs beside the journal.

use super::FailureJournalCategory as C;
use crate::export;
use crate::{
    AbemaAccountFailure, AbemaBootstrapRefusal, FailureJournalCategory, TransportFailure,
    TwitchAuthFailure,
};

/// Why a read of ABEMA's public channel list gave none. An answer with
/// another status than 200 is not one of them.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaChannelFailure {
    InvalidResponse,
    ResponseLimit,
    PolicyRefused,
    CookieHandlerRefused,
    Cancelled,
    TimeLimitReached,
    NetworkFailed,
    CleanupFailed,
}

/// Why a Twitch Helix request was not sent, or its answer not used.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchHelixFailure {
    InvalidInput,
    InvalidResponse,
}

/// Why a saved Twitch grant could not be read or written.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchGrantStoreFailure {
    Storage,
    InvalidRecord,
    ClientMismatch,
}

/// How an account or Helix request to Twitch failed before its answer.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchNetworkFailure {
    Dns,
    Timeout,
    Tls,
    Connection,
    Interrupted,
    /// The request's own time ran out.
    Budget,
    /// The app left the foreground.
    Background,
    Io,
}

/// The network failure a transport failure is, or `Io` without one.
#[export]
pub fn twitch_network_failure(transport: Option<TransportFailure>) -> TwitchNetworkFailure {
    use TransportFailure as T;
    use TwitchNetworkFailure as N;
    match transport {
        Some(T::Dns) => N::Dns,
        Some(T::Connect) => N::Connection,
        Some(T::Timeout) => N::Timeout,
        Some(T::Tls) => N::Tls,
        Some(T::Cancelled) => N::Interrupted,
        Some(T::Unknown) | None => N::Io,
    }
}

/// An ABEMA account failure's journal category.
#[export]
pub fn failure_journal_abema_account_category(
    failure: AbemaAccountFailure,
) -> FailureJournalCategory {
    use AbemaAccountFailure as F;
    match failure {
        F::Refused => C::AbemaAccountRefused,
        F::NotVerified => C::AbemaAccountNotVerified,
        F::Temporary => C::AbemaAccountTemporary,
        F::TimeLimitReached => C::AbemaAccountTimeLimitReached,
        F::Expired => C::AbemaAccountExpired,
        F::Cancelled => C::AbemaAccountCancelled,
        F::CleanupFailed => C::AbemaAccountCleanupFailed,
        F::StorageFailed => C::AbemaAccountStorageFailed,
    }
}

/// An ABEMA channel list failure's journal category.
#[export]
pub fn failure_journal_abema_channel_category(
    failure: AbemaChannelFailure,
) -> FailureJournalCategory {
    use AbemaChannelFailure as F;
    match failure {
        F::InvalidResponse => C::AbemaChannelInvalidResponse,
        F::ResponseLimit => C::AbemaChannelResponseLimit,
        F::PolicyRefused => C::AbemaChannelPolicyRefused,
        F::CookieHandlerRefused => C::AbemaChannelCookieHandlerRefused,
        F::Cancelled => C::AbemaChannelCancelled,
        F::TimeLimitReached => C::AbemaChannelTimeLimitReached,
        F::NetworkFailed => C::AbemaChannelNetworkFailed,
        F::CleanupFailed => C::AbemaChannelCleanupFailed,
    }
}

/// The journal category of an ABEMA preparation that is no longer admitted,
/// or, with no refusal, of a request the page's policy refused.
#[export]
pub fn failure_journal_abema_bootstrap_category(
    refusal: Option<AbemaBootstrapRefusal>,
) -> FailureJournalCategory {
    use AbemaBootstrapRefusal as R;
    match refusal {
        None => C::AbemaBootstrapPolicy,
        Some(R::Closed) => C::AbemaBootstrapClosed,
        Some(R::Superseded) => C::AbemaBootstrapSuperseded,
        Some(R::OwnerInactive) => C::AbemaBootstrapOwnerInactive,
        Some(R::BudgetInactive) => C::AbemaBootstrapBudgetInactive,
        Some(R::Deadline) => C::AbemaBootstrapDeadline,
        Some(R::Selection) => C::AbemaBootstrapSelection,
        Some(R::Route) => C::AbemaBootstrapRoute,
        Some(R::Account) => C::AbemaBootstrapAccount,
        Some(R::Availability) => C::AbemaBootstrapAvailability,
        Some(R::Premium) => C::AbemaBootstrapPremium,
        Some(R::Chase) => C::AbemaBootstrapChase,
    }
}

/// The journal category of the failure word ABEMA's preparation page
/// reports (`native-bootstrap.js`'s `metadata`); a word it does not use is
/// `AbemaCachedUnknown`.
#[export]
pub fn failure_journal_abema_helper_category(failure: String) -> FailureJournalCategory {
    match failure.as_str() {
        "NONE" => C::None,
        "TIMER_EXPIRED" => C::AbemaCachedTimerExpired,
        "OWNED_CANCELLED" => C::AbemaCachedOwnedCancelled,
        "FETCH_REJECTED_BEFORE_HTTP" => C::AbemaCachedFetchRejectedBeforeHttp,
        "HTTP_REFUSED" => C::AbemaCachedHttpRefused,
        "RESPONSE_VALIDATION_REFUSED" => C::AbemaCachedResponseValidationRefused,
        _ => C::AbemaCachedUnknown,
    }
}

/// The journal category of a guest's read that ABEMA's page refused, from its
/// result ([`crate::abema_metadata_refusal`]): how its last request ended, as
/// for the preparation page. A result that names no request's end is
/// `AbemaCachedUnknown`.
///
/// Only the iPhone journals these. Android writes the result itself to its
/// log, where the iPhone's is harder to reach afterwards.
#[export]
pub fn failure_journal_abema_metadata_category(result: String) -> FailureJournalCategory {
    let failure = result.strip_prefix("GUEST_").unwrap_or_default();
    let word = failure
        .split_once('_')
        .filter(|(request, _)| *request != "HTTP")
        .map_or(failure, |(_, word)| word);
    match word {
        "TIMEOUT" => C::AbemaCachedTimerExpired,
        "TRANSPORT" => C::AbemaCachedFetchRejectedBeforeHttp,
        "RESPONSE" => C::AbemaCachedResponseValidationRefused,
        "HTTP" | "REDIRECT" => C::AbemaCachedHttpRefused,
        word if word.starts_with("HTTP_") => C::AbemaCachedHttpRefused,
        _ => C::AbemaCachedUnknown,
    }
}

/// A Twitch authorization, validation or refresh failure's journal category.
#[export]
pub fn failure_journal_twitch_auth_category(failure: TwitchAuthFailure) -> FailureJournalCategory {
    use TwitchAuthFailure as F;
    match failure {
        F::InvalidResponse => C::TwitchCatalogAuthInvalidResponse,
        F::Rejected => C::TwitchCatalogAuthRejected,
        F::ClientMismatch => C::TwitchCatalogAuthClientMismatch,
        F::UserMismatch => C::TwitchCatalogAuthUserMismatch,
        F::ScopeMismatch => C::TwitchCatalogAuthScopeMismatch,
        F::Expired => C::TwitchCatalogAuthExpired,
        F::Network => C::TwitchCatalogAuthNetwork,
    }
}

/// A Twitch Helix failure's journal category.
#[export]
pub fn failure_journal_twitch_helix_category(
    failure: TwitchHelixFailure,
) -> FailureJournalCategory {
    match failure {
        TwitchHelixFailure::InvalidInput => C::TwitchHelixInvalidInput,
        TwitchHelixFailure::InvalidResponse => C::TwitchHelixInvalidResponse,
    }
}

/// A saved Twitch grant failure's journal category.
#[export]
pub fn failure_journal_twitch_store_category(
    failure: TwitchGrantStoreFailure,
) -> FailureJournalCategory {
    use TwitchGrantStoreFailure as F;
    match failure {
        F::Storage => C::TwitchCatalogStoreStorage,
        F::InvalidRecord => C::TwitchCatalogStoreInvalidRecord,
        F::ClientMismatch => C::TwitchCatalogStoreClientMismatch,
    }
}

/// The journal category of a request Twitch did not answer.
#[export]
pub fn failure_journal_twitch_network_category(
    failure: TwitchNetworkFailure,
) -> FailureJournalCategory {
    use TwitchNetworkFailure as F;
    match failure {
        F::Dns => C::TwitchCatalogNetworkDns,
        F::Timeout => C::TwitchCatalogNetworkTimeout,
        F::Tls => C::TwitchCatalogNetworkTls,
        F::Connection => C::TwitchCatalogNetworkConnection,
        F::Interrupted => C::TwitchCatalogNetworkInterrupted,
        F::Budget => C::TwitchCatalogNetworkBudget,
        F::Background => C::TwitchCatalogNetworkBackground,
        F::Io => C::TwitchCatalogNetworkIo,
    }
}
