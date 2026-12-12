//! What a failed ABEMA viewer startup's account check means for its route
//! (#1553), ported from Android's `prepareAbemaViewerStartup`: the saved
//! account's profile and then its email registration are read once before
//! the viewer's backends start, and a failure either needs the account
//! renewed or rejects the route through [`crate::provider_startup_rejection`].

use crate::{
    AbemaAccountFailure, RouteTransportEvidence, StartupRead, StartupReadFailure, StartupRejection,
    export, provider_startup_rejection,
};

/// One read of the viewer startup's account check, in the order it makes
/// them.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaViewerCheck {
    /// The saved account's profile.
    Profile,
    /// The saved account's email registration.
    EmailRegistration,
}

/// The viewer startup's account reads, in order: the profile, then the
/// email registration.
#[export]
pub fn abema_viewer_checks() -> Vec<AbemaViewerCheck> {
    vec![
        AbemaViewerCheck::Profile,
        AbemaViewerCheck::EmailRegistration,
    ]
}

/// What a failed viewer startup leaves.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaViewerStartupFailure {
    /// The saved grant has expired: the startup needs it renewed before the
    /// viewer can use it (Android's `RequiresMutation`).
    RequiresMutation,
    /// The route is rejected.
    Rejected { rejection: StartupRejection },
}

/// A failed account read's rejection: an inconclusive (temporary) answer is
/// an HTTP failure, and any other failed check refuses the account.
#[export]
pub fn abema_viewer_check_rejection(failure: AbemaAccountFailure) -> StartupRejection {
    provider_startup_rejection(StartupRead {
        transport: None,
        failure: if failure == AbemaAccountFailure::Temporary {
            StartupReadFailure::Other
        } else {
            StartupReadFailure::AccessRequired
        },
        http_status_seen: true,
        cleanup_confirmed: true,
    })
}

/// A viewer startup's failure from its account failure: an expired grant
/// needs renewal; otherwise unconfirmed cleanup, then transport evidence
/// (TLS or other transport), then a refused or unverified account
/// (authentication), a cancellation (revoked when the startup was still
/// wanted but its route was replaced, `route_revoked`), a time limit (the
/// deadline), and anything else unknown.
#[export]
pub fn abema_viewer_startup_failure(
    failure: AbemaAccountFailure,
    transport: Option<RouteTransportEvidence>,
    route_revoked: bool,
) -> AbemaViewerStartupFailure {
    use AbemaAccountFailure as F;
    if failure == F::Expired {
        return AbemaViewerStartupFailure::RequiresMutation;
    }
    let read = match failure {
        F::Refused | F::NotVerified => StartupReadFailure::AccessRequired,
        F::Cancelled if route_revoked => StartupReadFailure::Revoked,
        F::Cancelled => StartupReadFailure::Cancelled,
        F::TimeLimitReached => StartupReadFailure::Deadline,
        F::Temporary | F::StorageFailed | F::CleanupFailed | F::Expired => {
            StartupReadFailure::Other
        }
    };
    AbemaViewerStartupFailure::Rejected {
        rejection: provider_startup_rejection(StartupRead {
            transport,
            failure: read,
            http_status_seen: false,
            cleanup_confirmed: failure != F::CleanupFailed,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{ProviderStartupFailure, TransportFailure, TransportPhase};

    fn rejected(reason: ProviderStartupFailure) -> AbemaViewerStartupFailure {
        AbemaViewerStartupFailure::Rejected {
            rejection: StartupRejection {
                reason,
                transport: None,
            },
        }
    }

    #[test]
    fn expiry_wins_over_transport_evidence() {
        let evidence = RouteTransportEvidence {
            failure: TransportFailure::Tls,
            phase: TransportPhase::Tls,
            local_cancellation: false,
        };
        assert_eq!(
            abema_viewer_startup_failure(AbemaAccountFailure::Expired, Some(evidence), false),
            AbemaViewerStartupFailure::RequiresMutation
        );
        assert_eq!(
            abema_viewer_startup_failure(AbemaAccountFailure::CleanupFailed, Some(evidence), false),
            rejected(ProviderStartupFailure::CleanupUnconfirmed)
        );
    }

    #[test]
    fn a_cancellation_is_revoked_only_when_its_route_was_replaced() {
        assert_eq!(
            abema_viewer_startup_failure(AbemaAccountFailure::Cancelled, None, true),
            rejected(ProviderStartupFailure::Revoked)
        );
        assert_eq!(
            abema_viewer_startup_failure(AbemaAccountFailure::Cancelled, None, false),
            rejected(ProviderStartupFailure::Cancelled)
        );
    }
}
