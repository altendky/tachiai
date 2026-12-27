//! AVPlayer's failures as the core's (#1606), as Android maps Media3's codes
//! and the web Shaka's.
//!
//! Evidence: the domains, numbers and meanings are Apple's documentation and
//! SDK headers (`AVError.h`, `NSURLError.h`, iOS 18.1). HTTP refusals, a
//! refused connection and a playlist that is none have also been observed in
//! the iOS and tvOS Simulators (`AVFeedPlayerTests`, #1604); no failure has on
//! a device. CoreMedia's and the system's own status numbers are undocumented,
//! so they name no category here.

use super::{PlayerFailureCategory, ProviderMediaEvent};
use crate::export;
use crate::timing::AvPlayerReading;

/// One `NSError` of a failure: its domain and code, and nothing of its text,
/// URL or user info.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AvPlayerError {
    pub domain: String,
    pub code: i64,
}

/// An AVPlayer failure as the core's neutral event and player category, as
/// [`shaka_player_failure`](super::shaka_player_failure) gives the web's. A
/// license failure and an HTTP refusal have no player category. `http_status`
/// is the refusal's, when the error names it. Apple's numbers are not Media3's
/// and are not passed on.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AvPlayerFailure {
    pub event: ProviderMediaEvent,
    pub category: Option<PlayerFailureCategory>,
    pub http_status: Option<i32>,
}

/// The content, or this app, is not authorized, or its key request failed or
/// was cancelled.
fn license_error(error: &AvPlayerError) -> bool {
    error.domain == AV_FOUNDATION
        && matches!(
            error.code,
            // contentIsProtected, contentIsNotAuthorized,
            // applicationIsNotAuthorized, createContentKeyRequestFailed,
            // contentKeyRequestCancelled
            -11831 | -11835 | -11836 | -11860 | -11879
        )
}

const AV_FOUNDATION: &str = "AVFoundationErrorDomain";
const URL: &str = "NSURLErrorDomain";

/// An HTTP refusal and the status it names: AVPlayer reports every refusal of
/// a playlist as one of these, and those without a code of their own as
/// resourceUnavailable.
fn http_refusal(error: &AvPlayerError) -> Option<Option<i32>> {
    match (error.domain.as_str(), error.code) {
        // userAuthenticationRequired
        (URL, -1013) => Some(Some(401)),
        // noPermissionsToReadFile
        (URL, -1102) => Some(Some(403)),
        // fileDoesNotExist
        (URL, -1100) => Some(Some(404)),
        // resourceUnavailable
        (URL, -1008) => Some(None),
        _ => None,
    }
}

/// A category one error names, and whether an underlying network error says
/// more.
fn category(error: &AvPlayerError) -> Option<(PlayerFailureCategory, bool)> {
    use PlayerFailureCategory as P;
    match (error.domain.as_str(), error.code) {
        // unknown, and mediaServicesWereReset, after which a new player can
        // play again.
        (AV_FOUNDATION, -11800 | -11819) => None,
        // failedToLoadMediaData
        (AV_FOUNDATION, -11849) => Some((P::IoUnspecified, true)),
        // Decoding, parsing, format, configuration and every other known
        // refusal: Media3's 2003 and 3000 to 5999, which are no category.
        (AV_FOUNDATION, _) => Some((P::Other, false)),
        // timedOut
        (URL, -1001) => Some((P::IoConnectionTimeout, false)),
        // appTransportSecurityRequiresSecureConnection: Media3's 2007, a
        // request the app may not make.
        (URL, -1022) => Some((P::Other, false)),
        // cannotFindHost, cannotConnectToHost, networkConnectionLost,
        // dnsLookupFailed, notConnectedToInternet, internationalRoamingOff,
        // callIsActive, dataNotAllowed, and the TLS failures
        // (secureConnectionFailed to clientCertificateRequired), which
        // Media3's 2001 also covers.
        (URL, -1003 | -1004 | -1005 | -1006 | -1009 | -1020..=-1018 | -1206..=-1200) => {
            Some((P::IoConnectionFailed, false))
        }
        (URL, _) => Some((P::IoUnspecified, false)),
        _ => None,
    }
}

/// An AVPlayer failure as the core's event and player category. `errors` is
/// the item's or player's error and then its underlying errors, outermost
/// first; `reading` is the player as it failed, if it could be read.
///
/// A license failure anywhere among them is the feed's, as on Android. A live
/// feed whose playhead was behind its seekable range fell behind the live
/// window. Otherwise the outermost error that names a category gives it, and
/// an underlying network error says which one a general loading failure was;
/// when that is an HTTP refusal, the media request was rejected.
#[export]
pub fn av_player_failure(
    errors: Vec<AvPlayerError>,
    reading: Option<AvPlayerReading>,
) -> AvPlayerFailure {
    use PlayerFailureCategory as P;
    if errors.iter().any(license_error) {
        return AvPlayerFailure {
            event: ProviderMediaEvent::LicenseFailed,
            category: None,
            http_status: None,
        };
    }
    let behind = reading.is_some_and(|reading| reading.behind_live_window());
    let named = errors
        .iter()
        .find(|error| matches!(category(error), Some((_, false))));
    if let Some(http_status) = named.filter(|_| !behind).and_then(http_refusal) {
        return AvPlayerFailure {
            event: ProviderMediaEvent::HttpRejected,
            category: None,
            http_status,
        };
    }
    let category = if behind {
        Some(P::BehindLiveWindow)
    } else if errors.is_empty() {
        None
    } else {
        let mut found = None;
        for (named, underlying) in errors.iter().filter_map(category) {
            if underlying {
                found = found.or(Some(named));
            } else {
                // A general loading failure keeps its category unless a
                // network error is underneath.
                if found.is_none() || named != P::Other {
                    found = Some(named);
                }
                break;
            }
        }
        Some(found.unwrap_or(P::Unspecified))
    };
    AvPlayerFailure {
        event: ProviderMediaEvent::PlayerFailed,
        category,
        http_status: None,
    }
}
