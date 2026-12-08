//! When a failed media request is tried again (#1279): a provider's
//! manifest or playlist, a media segment or initialization file, and a
//! license. Android's players (`CoreMediaRetryPolicy`, a Media3
//! `LoadErrorHandlingPolicy`) and the browser's (the ABEMA and Twitch
//! request plugins) ask this rule for each failed attempt, and fail the feed
//! as soon as it gives no further attempt.
//!
//! Each attempt is a new request with its own time limits
//! ([`crate::media_request_limits`]); a retry's wait is between attempts and
//! counts toward neither. Each attempt at a manifest is one of its loads
//! ([`crate::dash_manifest_limits`]).

use crate::export;

use super::{FeedFailureReason, ProviderMediaEvent, provider_media_failure_reason};

/// How many times one failed request is tried again: Android's tolerance
/// for a failing live manifest (#722), now for every request but a license.
pub(crate) const RETRIES: i32 = 6;
/// The wait before each retry grows by this much, from none before the
/// first: 0, 1, 2, 3, 4 and 5 s, 15 s in all.
const STEP_MS: i32 = 1_000;
/// The longest wait before a retry.
const MAX_DELAY_MS: i32 = 5_000;

/// What a failed request was for.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MediaRetryRequest {
    /// A DASH manifest or HLS playlist, its first load or a refresh.
    Manifest,
    /// A media segment or initialization file.
    Media,
    /// A DRM license exchange.
    License,
}

/// How one attempt at a request failed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MediaAttemptOutcome {
    /// No usable answer: the connection, TLS or the network failed, or the
    /// request ran out of time (its headers, or a body that had not yet
    /// started), before any of its body arrived.
    NoAnswer,
    /// The provider answered with this HTTP status instead of a full (200)
    /// or partial (206) response.
    Answered { http_status: i32 },
    /// The response failed or ran out of time after part of its body had
    /// arrived.
    PartialBody,
    /// A live manifest that arrived whole but is out of sync with, or older
    /// than, the one before it (#722).
    Stale,
    /// Tachiai's own policy refused it: an undeclared or over-limit request
    /// or response, a range not honored, an unexpected content type, or a
    /// manifest that failed to parse or was refused.
    Refused,
    /// The player or the feed cancelled it.
    Cancelled,
}

/// The bounds of the retry rule, for a host that sets them on its SDK
/// (Media3's minimum retry count) or sends them to a page without the core.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct MediaRetryLimits {
    /// Retries of one failed request after its first attempt.
    pub retries: i32,
    /// How much the wait before each retry grows, from none.
    pub step_ms: i32,
    /// The longest wait before a retry.
    pub max_delay_ms: i32,
}

/// The bounds of the retry rule.
#[export]
pub fn media_retry_limits() -> MediaRetryLimits {
    MediaRetryLimits {
        retries: RETRIES,
        step_ms: STEP_MS,
        max_delay_ms: MAX_DELAY_MS,
    }
}

/// Whether an HTTP status may answer differently a moment later: a request
/// timeout (408), too many requests (429) or a server error (500 to 599).
/// Any other refusal, a 403 or 404 among them, will not.
fn transient_status(http_status: i32) -> bool {
    matches!(http_status, 408 | 429 | 500..=599)
}

/// The wait in milliseconds before trying a request again after its
/// `failed_attempts`th failed attempt in a row (counting from 1), or `None`
/// when it is not tried again and the feed fails.
///
/// A license is never tried again: a feed makes one license exchange. A
/// manifest or media request is, up to six times, after a failure without
/// an answer or with a transient HTTP status; a stale live manifest is too.
/// A response whose body had started is not, nor any refusal of Tachiai's
/// own or a cancellation.
#[export]
pub fn media_retry_delay_ms(
    request: MediaRetryRequest,
    outcome: MediaAttemptOutcome,
    failed_attempts: i32,
) -> Option<i32> {
    use MediaAttemptOutcome as O;
    let retried = match (request, outcome) {
        (MediaRetryRequest::License, _) => false,
        (_, O::NoAnswer) => true,
        (_, O::Answered { http_status }) => transient_status(http_status),
        (MediaRetryRequest::Manifest, O::Stale) => true,
        _ => false,
    };
    if !retried || !(1..=RETRIES).contains(&failed_attempts) {
        return None;
    }
    Some(((failed_attempts - 1) * STEP_MS).min(MAX_DELAY_MS))
}

/// The feed's reason for a manifest or media request the rule gave up on,
/// when that request's own failure is what the feed reports (#1346): a
/// request whose last attempt failed without a usable answer, before or
/// after part of its body arrived, is a failed request
/// ([`provider_media_failure_reason`] for
/// [`ProviderMediaEvent::RequestFailed`]: a network failure). One whose last
/// attempt was answered with a status the rule retries (408, 429 or 5xx) is
/// an HTTP refusal (#1348), which the feed reports with that last status.
/// The player's failure that follows it is the consequence, so a host
/// reports this instead, through the failure latch's
/// [`crate::FeedFailureLatchEvent::RememberMediaGaveUp`]. `None` for any
/// other outcome: the request's own observation and the player's failure
/// keep their existing order.
///
/// Android's players (`CoreMediaRetryPolicy`) and the browser's request
/// plugins ask this when the rule gives up, so the feed shows the same
/// failure on both.
#[export]
pub fn media_retry_gave_up_reason(outcome: MediaAttemptOutcome) -> Option<FeedFailureReason> {
    match outcome {
        MediaAttemptOutcome::NoAnswer | MediaAttemptOutcome::PartialBody => Some(
            provider_media_failure_reason(ProviderMediaEvent::RequestFailed, None),
        ),
        MediaAttemptOutcome::Answered { http_status } if transient_status(http_status) => Some(
            provider_media_failure_reason(ProviderMediaEvent::HttpRejected, Some(http_status)),
        ),
        MediaAttemptOutcome::Answered { .. }
        | MediaAttemptOutcome::Stale
        | MediaAttemptOutcome::Refused
        | MediaAttemptOutcome::Cancelled => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use MediaAttemptOutcome as O;
    use MediaRetryRequest as R;

    #[test]
    fn a_request_without_an_answer_is_retried_six_times_with_growing_waits() {
        let delays: Vec<_> = (1..=7)
            .map(|failed| media_retry_delay_ms(R::Media, O::NoAnswer, failed))
            .collect();
        assert_eq!(
            delays,
            [
                Some(0),
                Some(1_000),
                Some(2_000),
                Some(3_000),
                Some(4_000),
                Some(5_000),
                None
            ]
        );
        assert_eq!(media_retry_delay_ms(R::Manifest, O::NoAnswer, 0), None);
    }

    #[test]
    fn only_transient_statuses_are_retried() {
        for status in [408, 429, 500, 503, 599] {
            assert_eq!(
                media_retry_delay_ms(
                    R::Manifest,
                    O::Answered {
                        http_status: status
                    },
                    1
                ),
                Some(0)
            );
        }
        for status in [301, 400, 401, 403, 404, 410, 416, 600] {
            assert_eq!(
                media_retry_delay_ms(
                    R::Media,
                    O::Answered {
                        http_status: status
                    },
                    1
                ),
                None
            );
        }
    }

    #[test]
    fn licenses_refusals_partial_bodies_and_cancellations_are_not_retried() {
        assert_eq!(media_retry_delay_ms(R::License, O::NoAnswer, 1), None);
        for outcome in [O::PartialBody, O::Refused, O::Cancelled] {
            for request in [R::Manifest, R::Media] {
                assert_eq!(media_retry_delay_ms(request, outcome, 1), None);
            }
        }
        assert_eq!(media_retry_delay_ms(R::Manifest, O::Stale, 6), Some(5_000));
        assert_eq!(media_retry_delay_ms(R::Media, O::Stale, 1), None);
    }

    #[test]
    fn a_request_given_up_without_a_usable_answer_is_a_network_failure() {
        for outcome in [O::NoAnswer, O::PartialBody] {
            assert_eq!(
                media_retry_gave_up_reason(outcome),
                Some(FeedFailureReason::NetworkFailed)
            );
        }
        for outcome in [
            O::Answered { http_status: 403 },
            O::Answered { http_status: 404 },
            O::Stale,
            O::Refused,
            O::Cancelled,
        ] {
            assert_eq!(media_retry_gave_up_reason(outcome), None);
        }
    }

    #[test]
    fn a_request_given_up_after_retried_http_answers_is_an_http_refusal() {
        for status in [408, 429, 500, 503, 599] {
            assert_eq!(
                media_retry_gave_up_reason(O::Answered {
                    http_status: status
                }),
                Some(FeedFailureReason::HttpRejected)
            );
        }
    }

    #[test]
    fn the_limits_bound_the_rule() {
        let limits = media_retry_limits();
        assert_eq!(
            (limits.retries, limits.step_ms, limits.max_delay_ms),
            (6, 1_000, 5_000)
        );
    }
}
