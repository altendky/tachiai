//! How one failed media load attempt is classified for the retry rule
//! ([`crate::media_retry_delay_ms`]), from the closed category the player's
//! data source failed with (#1381, Android's `CoreMediaRetryPolicy`
//! `mediaAttemptOutcome`).

use crate::export;

use super::MediaAttemptOutcome;

/// The closed category a media load attempt failed with.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MediaLoadFailure {
    /// A live manifest that arrived whole but is out of sync with, or older
    /// than, the one before it.
    ManifestOutOfSync,
    /// The response could not be parsed.
    Unparsable,
    /// A failure without one of these categories.
    Unrecognized,
    Dns,
    Connect,
    Timeout,
    Tls,
    TransportCancelled,
    TransportUnknown,
    RequestDeadline,
    RequestAdmissionRefused,
    PlaybackInactive,
    HttpRejected,
    RangeNotHonored,
    ResponseLimit,
    Io,
    IllegalState,
    IllegalArgument,
    Security,
    Cancelled,
    NetworkOnMainThread,
    Other,
}

/// How an attempt that failed with `failure` failed, for the retry rule.
///
/// A transport failure is no answer, or a partial body once part of the
/// body arrived (`bytes_loaded`). A rejected HTTP status is that answer
/// (0 when unknown). Cancellations are cancelled, an out-of-sync manifest is
/// stale, and anything else, unrecognized included, is a refusal, so it is
/// never retried.
#[export]
pub fn media_attempt_outcome(
    failure: MediaLoadFailure,
    http_status: Option<i32>,
    bytes_loaded: i64,
) -> MediaAttemptOutcome {
    use MediaLoadFailure as F;
    match failure {
        F::ManifestOutOfSync => MediaAttemptOutcome::Stale,
        F::HttpRejected => MediaAttemptOutcome::Answered {
            http_status: http_status.unwrap_or(0),
        },
        F::Cancelled | F::TransportCancelled | F::PlaybackInactive => {
            MediaAttemptOutcome::Cancelled
        }
        F::Dns
        | F::Connect
        | F::Timeout
        | F::Tls
        | F::TransportUnknown
        | F::RequestDeadline
        | F::Io
        | F::Other => {
            if bytes_loaded > 0 {
                MediaAttemptOutcome::PartialBody
            } else {
                MediaAttemptOutcome::NoAnswer
            }
        }
        F::Unparsable
        | F::Unrecognized
        | F::RequestAdmissionRefused
        | F::RangeNotHonored
        | F::ResponseLimit
        | F::IllegalState
        | F::IllegalArgument
        | F::Security
        | F::NetworkOnMainThread => MediaAttemptOutcome::Refused,
    }
}
