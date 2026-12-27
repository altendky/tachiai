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

/// Whether the manifest or media request the rule gave up on says that its
/// live stream is missing: the provider answered 404, as it does once a
/// channel is offline. The player failure that follows then has the category
/// [`crate::PlayerFailureCategory::LiveStreamMissing`], so the feed says that
/// the stream was not found, while every recovery rule still takes it as that
/// player failure (user decision on 2026-12-13, #1639). A replay's 404 keeps
/// the player failure's text, which does not speak of a live channel.
#[export]
pub fn live_stream_missing(outcome: MediaAttemptOutcome, live: bool) -> bool {
    live && outcome == MediaAttemptOutcome::Answered { http_status: 404 }
}

/// A failed attempt's outcome other than an HTTP answer, as a retry table
/// lists it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MediaAttemptKind {
    NoAnswer,
    PartialBody,
    Stale,
    Refused,
    Cancelled,
}

impl MediaAttemptKind {
    const ALL: [MediaAttemptKind; 5] = [
        MediaAttemptKind::NoAnswer,
        MediaAttemptKind::PartialBody,
        MediaAttemptKind::Stale,
        MediaAttemptKind::Refused,
        MediaAttemptKind::Cancelled,
    ];

    fn outcome(self) -> MediaAttemptOutcome {
        match self {
            MediaAttemptKind::NoAnswer => MediaAttemptOutcome::NoAnswer,
            MediaAttemptKind::PartialBody => MediaAttemptOutcome::PartialBody,
            MediaAttemptKind::Stale => MediaAttemptOutcome::Stale,
            MediaAttemptKind::Refused => MediaAttemptOutcome::Refused,
            MediaAttemptKind::Cancelled => MediaAttemptOutcome::Cancelled,
        }
    }
}

/// HTTP statuses from `from` to `to`, both included.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct HttpStatusRange {
    pub from: i32,
    pub to: i32,
}

/// The retry rule for one kind of request, written out.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct MediaRetryRule {
    /// The outcomes other than an HTTP answer that are tried again.
    pub outcomes: Vec<MediaAttemptKind>,
    /// The HTTP statuses (100 to 599) that are tried again, in ascending
    /// ranges.
    pub statuses: Vec<HttpStatusRange>,
    /// The wait before each retry in turn: after the first failure in a
    /// row, the second, and so on. After the last, the request is given up.
    pub delays_ms: Vec<i32>,
}

/// [`media_retry_delay_ms`] written out for each kind of request, for a
/// host that applies the rule where the core is not loaded (the browser's
/// ABEMA provider frame).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct MediaRetryTable {
    pub manifest: MediaRetryRule,
    pub media: MediaRetryRule,
    pub license: MediaRetryRule,
}

fn media_retry_rule(request: MediaRetryRequest) -> MediaRetryRule {
    // Which outcomes are retried is the same after every failure in a row,
    // so the first failure decides it.
    let retried = |outcome| media_retry_delay_ms(request, outcome, 1).is_some();
    let delays_ms = (1..=RETRIES + 1)
        .map_while(|failed| media_retry_delay_ms(request, MediaAttemptOutcome::NoAnswer, failed))
        .collect();
    let outcomes = MediaAttemptKind::ALL
        .into_iter()
        .filter(|kind| retried(kind.outcome()))
        .collect();
    let mut statuses: Vec<HttpStatusRange> = Vec::new();
    for status in 100..=599 {
        if !retried(MediaAttemptOutcome::Answered {
            http_status: status,
        }) {
            continue;
        }
        match statuses.last_mut() {
            Some(range) if range.to == status - 1 => range.to = status,
            _ => statuses.push(HttpStatusRange {
                from: status,
                to: status,
            }),
        }
    }
    MediaRetryRule {
        outcomes,
        statuses,
        delays_ms,
    }
}

/// The retry rule written out for each kind of request.
#[export]
pub fn media_retry_table() -> MediaRetryTable {
    MediaRetryTable {
        manifest: media_retry_rule(MediaRetryRequest::Manifest),
        media: media_retry_rule(MediaRetryRequest::Media),
        license: media_retry_rule(MediaRetryRequest::License),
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
    fn the_table_writes_out_the_rule() {
        let table = media_retry_table();
        let delays = vec![0, 1_000, 2_000, 3_000, 4_000, 5_000];
        let transient = vec![
            HttpStatusRange { from: 408, to: 408 },
            HttpStatusRange { from: 429, to: 429 },
            HttpStatusRange { from: 500, to: 599 },
        ];
        assert_eq!(
            table.manifest,
            MediaRetryRule {
                outcomes: vec![MediaAttemptKind::NoAnswer, MediaAttemptKind::Stale],
                statuses: transient.clone(),
                delays_ms: delays.clone(),
            }
        );
        assert_eq!(
            table.media,
            MediaRetryRule {
                outcomes: vec![MediaAttemptKind::NoAnswer],
                statuses: transient,
                delays_ms: delays,
            }
        );
        assert_eq!(
            table.license,
            MediaRetryRule {
                outcomes: Vec::new(),
                statuses: Vec::new(),
                delays_ms: Vec::new(),
            }
        );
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
