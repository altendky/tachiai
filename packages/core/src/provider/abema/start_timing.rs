//! How long an ABEMA live channel's or broadcast slot's start takes, as the
//! iPhone's Debug build notes it (#1749): each step's closed name and its
//! milliseconds, the whole preparation's, and how each of the start's own
//! HTTP requests got its connection. Names and numbers only: never an
//! address, host, token or value.

use std::fmt::Write;

use crate::export;

/// A step of the start, in the order the preparation takes them.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaStartStep {
    /// ABEMA's public code, from the caches or from ABEMA.
    Bundles,
    /// The page, until its scripts are in place.
    Page,
    /// The page's modules and its guest, until the media token may be asked
    /// for.
    Guest,
    /// The media token.
    MediaToken,
    /// The public region page.
    RegionPage,
    /// The region page's CDN check.
    RegionCheck,
    /// The broadcast slot's answer.
    Slot,
    /// The channel list.
    Channels,
    /// ABEMA's selector's choice and the licence's address.
    Source,
    /// The chosen manifest, read and planned.
    Manifest,
    /// The Clear Key exchange through ABEMA's licence helper.
    Keys,
    /// The page's end.
    Close,
}

impl AbemaStartStep {
    fn name(self) -> &'static str {
        match self {
            Self::Bundles => "BUNDLES",
            Self::Page => "PAGE",
            Self::Guest => "GUEST",
            Self::MediaToken => "MEDIA_TOKEN",
            Self::RegionPage => "REGION_PAGE",
            Self::RegionCheck => "REGION_CHECK",
            Self::Slot => "SLOT",
            Self::Channels => "CHANNELS",
            Self::Source => "SOURCE",
            Self::Manifest => "MANIFEST",
            Self::Keys => "KEYS",
            Self::Close => "CLOSE",
        }
    }
}

/// How one HTTP request got its connection, in milliseconds: looking up the
/// name, connecting and the TLS handshake. A measure the platform did not
/// take is `None`; a reused connection takes none of them.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaRequestTiming {
    pub dns_ms: Option<i64>,
    pub connect_ms: Option<i64>,
    pub tls_ms: Option<i64>,
    pub reused: bool,
}

/// A step's note: `STEP MEDIA_TOKEN ms=812`. A negative time is written 0.
#[export]
pub fn abema_start_step_note(step: AbemaStartStep, elapsed_ms: i64) -> String {
    format!("STEP {} ms={}", step.name(), elapsed_ms.max(0))
}

/// The whole preparation's note, before its feed is served:
/// `PREPARED ms=13021`. A negative time is written 0.
#[export]
pub fn abema_start_prepared_note(elapsed_ms: i64) -> String {
    format!("PREPARED ms={}", elapsed_ms.max(0))
}

/// A request's note, named by its step: `REQUEST MANIFEST dns_ms=0
/// connect_ms=412 tls_ms=388 reused=0`. A measure not taken is left out, and
/// a negative one is written 0.
#[export]
pub fn abema_start_request_note(step: AbemaStartStep, timing: AbemaRequestTiming) -> String {
    let mut note = format!("REQUEST {}", step.name());
    for (key, value) in [
        ("dns_ms", timing.dns_ms),
        ("connect_ms", timing.connect_ms),
        ("tls_ms", timing.tls_ms),
    ] {
        if let Some(value) = value {
            let _ = write!(note, " {key}={}", value.max(0));
        }
    }
    let _ = write!(note, " reused={}", u8::from(timing.reused));
    note
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_step_is_its_name_and_milliseconds() {
        assert_eq!(
            abema_start_step_note(AbemaStartStep::RegionCheck, 1880),
            "STEP REGION_CHECK ms=1880"
        );
        assert_eq!(
            abema_start_step_note(AbemaStartStep::Keys, -5),
            "STEP KEYS ms=0"
        );
        assert_eq!(abema_start_prepared_note(13021), "PREPARED ms=13021");
    }

    #[test]
    fn a_request_leaves_out_what_was_not_measured() {
        let timing = AbemaRequestTiming {
            dns_ms: None,
            connect_ms: Some(412),
            tls_ms: Some(-1),
            reused: false,
        };
        assert_eq!(
            abema_start_request_note(AbemaStartStep::Manifest, timing),
            "REQUEST MANIFEST connect_ms=412 tls_ms=0 reused=0"
        );
        let reused = AbemaRequestTiming {
            dns_ms: None,
            connect_ms: None,
            tls_ms: None,
            reused: true,
        };
        assert_eq!(
            abema_start_request_note(AbemaStartStep::Bundles, reused),
            "REQUEST BUNDLES reused=1"
        );
    }
}
