//! ABEMA's pinned public bundles and the limits on fetching them (#1374).
//!
//! `providers/abema/bundles.json` is the only place a pin is edited; the core
//! reads it at compile time, so Android's `AbemaPublicBundleCache.kt` and the
//! desktop's `abema-runtime.ts` take the pinned URLs, sizes and digests from
//! here. Copies that cannot call the core (the web worker's classic text and
//! test fixtures) are generated and checked by
//! `scripts/abema-bundle-manifest.py`.

use serde::Deserialize;

use crate::export;

const MANIFEST: &str = include_str!("../../../../../providers/abema/bundles.json");

/// The largest public bundle, in bytes (Android's
/// `AbemaPublicBundleIdentity.maximumBytes`).
const MAXIMUM_BYTES: i32 = 2 * 1024 * 1024;
/// One bundle download's whole time, and its connect, read and idle limits.
const TOTAL_MS: i32 = 30_000;
const CONNECT_MS: i32 = 10_000;
const READ_MS: i32 = 10_000;

/// Which web runtime a bundle belongs to.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaBundleWeb {
    /// The app runtime every web build fetches.
    Core,
    /// The browser EME experiment's extra bundle.
    Eme,
}

/// One pinned public bundle.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaPublicBundle {
    /// The manifest's role name.
    pub role: String,
    /// The web runtime's file name, for a bundle the web uses.
    pub name: Option<String>,
    /// The web runtime it belongs to, if any.
    pub web: Option<AbemaBundleWeb>,
    /// Android's `AbemaPublicBundleAsset` entry, for a bundle Android uses.
    pub android: Option<String>,
    /// The exact pinned URL.
    pub url: String,
    /// The exact size, in bytes.
    pub size: i32,
    /// The lowercase hexadecimal SHA-256 digest.
    pub sha256: String,
}

#[derive(Deserialize)]
struct Manifest {
    bundles: Vec<Pin>,
}

#[derive(Deserialize)]
struct Pin {
    role: String,
    name: Option<String>,
    web: Option<AbemaBundleWeb>,
    android: Option<String>,
    url: String,
    size: i32,
    sha256: String,
}

/// The pinned public bundles, in the manifest's order.
#[export]
pub fn abema_public_bundles() -> Vec<AbemaPublicBundle> {
    let manifest: Manifest =
        serde_json::from_str(MANIFEST).expect("providers/abema/bundles.json is checked in CI");
    manifest
        .bundles
        .into_iter()
        .map(|pin| AbemaPublicBundle {
            role: pin.role,
            name: pin.name,
            web: pin.web,
            android: pin.android,
            url: pin.url,
            size: pin.size,
            sha256: pin.sha256,
        })
        .collect()
}

/// The limits on fetching one public bundle.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaPublicBundleLimits {
    /// The largest bundle, in bytes; a larger declared length or body is
    /// refused.
    pub maximum_bytes: i32,
    /// The whole download, from the request to the last byte.
    pub total_ms: i32,
    /// Connecting.
    pub connect_ms: i32,
    /// Waiting for the next bytes (Android's read timeout, the desktop's idle
    /// limit).
    pub read_ms: i32,
}

/// The limits on fetching one public bundle (Android's
/// `AbemaPublicBundleHttp`).
#[export]
pub fn abema_public_bundle_limits() -> AbemaPublicBundleLimits {
    AbemaPublicBundleLimits {
        maximum_bytes: MAXIMUM_BYTES,
        total_ms: TOTAL_MS,
        connect_ms: CONNECT_MS,
        read_ms: READ_MS,
    }
}

/// The JavaScript content types a public bundle may be answered with.
const JAVASCRIPT_TYPES: [&str; 3] = [
    "application/javascript",
    "text/javascript",
    "application/x-javascript",
];

/// Whether a public bundle's response headers admit reading its body.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaPublicBundleResponse {
    Accepted,
    /// Not a 200.
    StatusRefused,
    /// Not a JavaScript content type.
    TypeRefused,
    /// A declared length over the limit, or (counting the bytes themselves)
    /// other than the pinned size.
    SizeRefused,
}

/// Whether a public bundle's response headers admit reading its body
/// (Android's `AbemaPublicBundleHttp`): a 200 with a JavaScript
/// `content_type` (parameters ignored, any case) whose declared
/// `content_length`, if any, is within the limit and, unless
/// `content_encoding` names an encoding other than `identity` (so the
/// length counts encoded bytes), exactly `expected_bytes`. The body is still
/// checked against its pin.
#[export]
pub fn abema_public_bundle_response(
    expected_bytes: i32,
    status: i32,
    content_type: Option<String>,
    content_length: Option<i64>,
    content_encoding: Option<String>,
) -> AbemaPublicBundleResponse {
    if status != 200 {
        return AbemaPublicBundleResponse::StatusRefused;
    }
    let media_type = content_type.map(|value| {
        value
            .split(';')
            .next()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase()
    });
    if !media_type.is_some_and(|value| JAVASCRIPT_TYPES.contains(&value.as_str())) {
        return AbemaPublicBundleResponse::TypeRefused;
    }
    let encoded = content_encoding.is_some_and(|value| {
        let value = value.trim().to_ascii_lowercase();
        !value.is_empty() && value != "identity"
    });
    match content_length {
        Some(length)
            if length > i64::from(MAXIMUM_BYTES)
                || !encoded && length != i64::from(expected_bytes) =>
        {
            AbemaPublicBundleResponse::SizeRefused
        }
        _ => AbemaPublicBundleResponse::Accepted,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_pin_fits_the_limits() {
        let bundles = abema_public_bundles();
        assert!(!bundles.is_empty());
        for bundle in bundles {
            assert!((1..=MAXIMUM_BYTES).contains(&bundle.size));
            assert_eq!(bundle.sha256.len(), 64);
            assert!(bundle.url.starts_with("https://abema.tv/assets/compat/"));
            assert!(bundle.web.is_some() || bundle.android.is_some());
            assert_eq!(bundle.web.is_some(), bundle.name.is_some());
        }
    }
}
