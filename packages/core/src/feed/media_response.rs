//! Whether a provider's answer to a manifest or media request is read
//! (#1381), ported from Android's `BoundedMediaDataSource`: an HTTP refusal
//! (#1234), a byte range the provider did not honor, or a response over its
//! kind's limit (#1357) is refused before its body is read. Android's
//! players and the browser's Twitch request plugin ask this for each
//! response.

use crate::export;

use super::{ProviderMediaEvent, provider_media_response_event};

/// The most bytes of a manifest's 404 body a host may read to classify the
/// refusal for its diagnostics; a larger declared body is not read.
const REJECTION_BODY_BYTES: i32 = 4_096;

/// A provider's answer to a manifest or media request, before its body is
/// read.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct MediaResponseCheck {
    /// The request was for a manifest or playlist, not a media segment or
    /// initialization file.
    pub manifest: bool,
    /// The response's HTTP status; `None` when it was unreadable or outside
    /// 100 to 599.
    pub http_status: Option<i32>,
    /// The first byte the request asked for: 0 for a request from the start,
    /// with or without a range.
    pub position: i64,
    /// How many bytes the request asked for from `position`, when it named
    /// an end.
    pub requested_bytes: Option<i64>,
    /// The length the response declared (its `Content-Length`), when it
    /// declared one.
    pub declared_bytes: Option<i64>,
    /// The most bytes a response of its kind may carry
    /// ([`crate::media_request_limits`]).
    pub limit_bytes: i64,
}

/// Whether a response is read, and why not.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MediaResponseAdmission {
    /// Read its body, still within its kind's limit.
    Accepted,
    /// An HTTP refusal ([`ProviderMediaEvent::HttpRejected`]) with its
    /// status, when readable. `rejection_body_bytes`: a manifest's 404 that
    /// declared no more than this many bytes, or no length, whose body the
    /// host may read, up to this many bytes, to classify the refusal for its
    /// diagnostics; `None` when its body is not read.
    Rejected {
        http_status: Option<i32>,
        rejection_body_bytes: Option<i32>,
    },
    /// A request from a later position was not answered with that range
    /// (206).
    RangeNotHonored,
    /// The requested range or the declared length is more than the limit.
    LimitReached,
}

/// Whether a manifest or media response is read: an HTTP refusal first,
/// then a range the provider did not honor, then a response over its
/// limit.
#[export]
pub fn media_response_admission(check: MediaResponseCheck) -> MediaResponseAdmission {
    if provider_media_response_event(check.http_status) == Some(ProviderMediaEvent::HttpRejected) {
        let small = check
            .declared_bytes
            .is_none_or(|bytes| bytes <= i64::from(REJECTION_BODY_BYTES));
        return MediaResponseAdmission::Rejected {
            http_status: check.http_status,
            rejection_body_bytes: (check.manifest && check.http_status == Some(404) && small)
                .then_some(REJECTION_BODY_BYTES),
        };
    }
    if check.position != 0 && check.http_status != Some(206) {
        return MediaResponseAdmission::RangeNotHonored;
    }
    let over = |bytes: Option<i64>| bytes.is_some_and(|bytes| bytes > check.limit_bytes);
    if over(check.requested_bytes) || over(check.declared_bytes) {
        return MediaResponseAdmission::LimitReached;
    }
    MediaResponseAdmission::Accepted
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check(manifest: bool, status: Option<i32>, position: i64) -> MediaResponseCheck {
        MediaResponseCheck {
            manifest,
            http_status: status,
            position,
            requested_bytes: None,
            declared_bytes: None,
            limit_bytes: 100,
        }
    }

    #[test]
    fn refusals_come_first() {
        assert_eq!(
            media_response_admission(MediaResponseCheck {
                declared_bytes: Some(1_000),
                ..check(false, Some(503), 10)
            }),
            MediaResponseAdmission::Rejected {
                http_status: Some(503),
                rejection_body_bytes: None
            }
        );
        assert_eq!(
            media_response_admission(check(false, None, 0)),
            MediaResponseAdmission::Rejected {
                http_status: None,
                rejection_body_bytes: None
            }
        );
    }

    #[test]
    fn only_a_small_manifest_404_body_is_read() {
        let rejected = |check| match media_response_admission(check) {
            MediaResponseAdmission::Rejected {
                rejection_body_bytes,
                ..
            } => rejection_body_bytes,
            other => panic!("{other:?}"),
        };
        assert_eq!(rejected(check(true, Some(404), 0)), Some(4_096));
        assert_eq!(
            rejected(MediaResponseCheck {
                declared_bytes: Some(4_096),
                ..check(true, Some(404), 0)
            }),
            Some(4_096)
        );
        assert_eq!(
            rejected(MediaResponseCheck {
                declared_bytes: Some(4_097),
                ..check(true, Some(404), 0)
            }),
            None
        );
        assert_eq!(rejected(check(false, Some(404), 0)), None);
        assert_eq!(rejected(check(true, Some(403), 0)), None);
    }

    #[test]
    fn a_later_position_needs_its_range() {
        assert_eq!(
            media_response_admission(check(false, Some(200), 10)),
            MediaResponseAdmission::RangeNotHonored
        );
        assert_eq!(
            media_response_admission(check(false, Some(206), 10)),
            MediaResponseAdmission::Accepted
        );
        assert_eq!(
            media_response_admission(check(false, Some(200), 0)),
            MediaResponseAdmission::Accepted
        );
        assert_eq!(
            media_response_admission(check(false, Some(206), 0)),
            MediaResponseAdmission::Accepted
        );
    }

    #[test]
    fn limits_apply_to_the_range_and_the_declared_length() {
        let limited = |requested, declared| {
            media_response_admission(MediaResponseCheck {
                requested_bytes: requested,
                declared_bytes: declared,
                ..check(false, Some(200), 0)
            })
        };
        assert_eq!(
            limited(Some(100), Some(100)),
            MediaResponseAdmission::Accepted
        );
        assert_eq!(
            limited(Some(101), None),
            MediaResponseAdmission::LimitReached
        );
        assert_eq!(
            limited(None, Some(101)),
            MediaResponseAdmission::LimitReached
        );
    }
}
