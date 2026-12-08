//! The provider hosts an imported route may carry, and the route engine's
//! host grammar (#991). Android's lease purposes (`RouteSession.kt`) and the
//! desktop app's per-provider lists (`policy.ts`) read these tables; both
//! pass them as text to the Go route bridge, which keeps its own matcher
//! (`routebridge/internal/hostmatch`) and is checked against the same
//! vectors (`conformance/routes/host-match.json`).
//!
//! A list entry is an exact lowercase DNS name or one of the closed
//! patterns: `*-abematv.akamaized.net` (one label ending `-abematv`),
//! `d*.cloudfront.net` (one label of `d` and 8 to 32 lowercase letters or
//! digits), and `*.ttvnw.net`, `*.twitchcdn.net`, `*.abema-tv.com` (any
//! subdomain). This layer only narrows which hosts reach a route; each
//! provider's URL rules still apply above it.

use std::net::IpAddr;

use super::abema::abema_approval_policy;
use crate::export;
use crate::provider::url::dns_label;

const ABEMA_CDN_PATTERN: &str = "*-abematv.akamaized.net";
const ABEMA_CDN_SUFFIX: &str = "-abematv.akamaized.net";
const STORYBOARD_PATTERN: &str = "d*.cloudfront.net";
const STORYBOARD_SUFFIX: &str = ".cloudfront.net";
const SUBDOMAIN_PATTERNS: [&str; 3] = ["*.ttvnw.net", "*.twitchcdn.net", "*.abema-tv.com"];
/// The longest host list text, and the most entries in one.
const MAX_LIST_BYTES: usize = 4096;
const MAX_LIST_ENTRIES: usize = 64;

/// ABEMA's guest and account API hosts.
const ABEMA_PAGE: &str = "abema.tv";
const ABEMA_API: &str = "api.p-c3-e.abema-tv.com";
const ABEMA_CHANNELS: &str = "api.abema.io";
/// Native playback's union of reviewed hosts, ABEMA's then Twitch's. The
/// image hosts are the scrub previews' (#673, #683).
const PLAYBACK: [&str; 15] = [
    ABEMA_PAGE,
    ABEMA_API,
    ABEMA_CHANNELS,
    "streaming-api-cf.p-c2-x.abema-tv.com",
    "license.p-c3-e.abema-tv.com",
    ABEMA_CDN_PATTERN,
    "id.twitch.tv",
    "gql.twitch.tv",
    "ttvnw.net",
    "*.ttvnw.net",
    "twitchcdn.net",
    "*.twitchcdn.net",
    "dgeft87wbj63p.cloudfront.net",
    "image.p-c2-x.abema-tv.com",
    STORYBOARD_PATTERN,
];
/// The desktop app's lists: every host the provider's operations use, its
/// sign-in window's included (`auth.abema.tv` and every `*.abema-tv.com`
/// host).
const ABEMA_PROVIDER: [&str; 9] = [
    ABEMA_PAGE,
    ABEMA_API,
    ABEMA_CHANNELS,
    "streaming-api-cf.p-c2-x.abema-tv.com",
    "license.p-c3-e.abema-tv.com",
    ABEMA_CDN_PATTERN,
    "image.p-c2-x.abema-tv.com",
    "auth.abema.tv",
    "*.abema-tv.com",
];
const TWITCH_PROVIDER: [&str; 9] = [
    "id.twitch.tv",
    "api.twitch.tv",
    "gql.twitch.tv",
    "ttvnw.net",
    "*.ttvnw.net",
    "twitchcdn.net",
    "*.twitchcdn.net",
    "dgeft87wbj63p.cloudfront.net",
    STORYBOARD_PATTERN,
];

/// What a route lease is for (Android's `RoutePurpose`); each has a closed
/// host list, so a lease never names its own hosts.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteHostPurpose {
    Playback,
    TwitchCatalog,
    TwitchContinueWatching,
    AbemaCatalog,
    AbemaGuest,
    AbemaGuestProfile,
    AbemaEpisodeMetadata,
    AbemaGuestEpisode,
    AbemaGuestDeviceAuthorization,
    AbemaGuestDeviceTokenObservation,
    AbemaAccountCollection,
    AbemaAccountBootstrap,
    AbemaAccountSession,
    AbemaGuestSeries,
    AbemaGuestSlot,
    /// Replay lengths (#672) also read catch-up manifests from playback's
    /// CDN family.
    AbemaGuestReplayLength,
    /// The account approval browser's hosts
    /// ([`abema_approval_policy`]'s `route_hosts`).
    AbemaApprovalBrowser,
}

/// A provider whose hosts the desktop app routes as one list.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteHostProvider {
    Abema,
    Twitch,
}

fn strings(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| (*value).to_owned()).collect()
}

/// The host list of a route lease's purpose, in order.
#[export]
pub fn route_purpose_hosts(purpose: RouteHostPurpose) -> Vec<String> {
    use RouteHostPurpose::*;
    match purpose {
        Playback => strings(&PLAYBACK),
        TwitchCatalog => strings(&["id.twitch.tv", "api.twitch.tv"]),
        TwitchContinueWatching => strings(&["gql.twitch.tv"]),
        AbemaCatalog => strings(&[ABEMA_CHANNELS]),
        AbemaGuest => strings(&[ABEMA_PAGE]),
        AbemaEpisodeMetadata | AbemaAccountCollection => strings(&[ABEMA_API]),
        AbemaGuestProfile
        | AbemaGuestEpisode
        | AbemaGuestSeries
        | AbemaGuestSlot
        | AbemaGuestDeviceAuthorization
        | AbemaGuestDeviceTokenObservation
        | AbemaAccountBootstrap
        | AbemaAccountSession => strings(&[ABEMA_PAGE, ABEMA_API]),
        AbemaGuestReplayLength => strings(&[ABEMA_PAGE, ABEMA_API, ABEMA_CDN_PATTERN]),
        AbemaApprovalBrowser => abema_approval_policy().route_hosts,
    }
}

/// A provider's whole host list on desktop, in order.
#[export]
pub fn route_provider_hosts(provider: RouteHostProvider) -> Vec<String> {
    match provider {
        RouteHostProvider::Abema => strings(&ABEMA_PROVIDER),
        RouteHostProvider::Twitch => strings(&TWITCH_PROVIDER),
    }
}

/// A route host's closed class: what an ordinary log may say about a host
/// instead of its name (#1342).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RouteHostClass {
    AbemaProvider,
    AbemaCdn,
    TwitchProvider,
    TwitchCdn,
    /// Any other host, an IP literal or a name the grammar refuses.
    Other,
}

/// The provider-list entries that name a provider's media delivery hosts
/// rather than its own service hosts.
const CDN_ENTRIES: [&str; 6] = [
    ABEMA_CDN_PATTERN,
    "ttvnw.net",
    "*.ttvnw.net",
    "twitchcdn.net",
    "*.twitchcdn.net",
    "dgeft87wbj63p.cloudfront.net",
];

/// The class of `host` under the desktop provider lists, matched exactly as
/// a route permits it: an exact entry, a `*.` dot suffix or the one-label
/// `*-abematv.akamaized.net` family. The multi-tenant `d*.cloudfront.net`
/// storyboard pattern names no provider, so its hosts are [`Other`]
/// (`dgeft87wbj63p.cloudfront.net`, an exact entry, stays Twitch's).
///
/// [`Other`]: RouteHostClass::Other
#[export]
pub fn route_host_class(host: String) -> RouteHostClass {
    let under = |entries: &[&str]| {
        valid_host(&host)
            && entries
                .iter()
                .any(|entry| *entry != STORYBOARD_PATTERN && permits(entry, &host))
    };
    let cdn = under(&CDN_ENTRIES);
    if under(&ABEMA_PROVIDER) {
        if cdn {
            RouteHostClass::AbemaCdn
        } else {
            RouteHostClass::AbemaProvider
        }
    } else if under(&TWITCH_PROVIDER) {
        if cdn {
            RouteHostClass::TwitchCdn
        } else {
            RouteHostClass::TwitchProvider
        }
    } else {
        RouteHostClass::Other
    }
}

/// How a host falls under a host list.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct RouteHostMatch {
    /// The host is under one of the list's entries at all: an exact entry
    /// or a name under one of its patterns, even when the name fails the
    /// grammar (such as `a_b.ttvnw.net`). Case and one trailing dot are
    /// ignored. A claimed host that is not permitted must be refused, never
    /// sent another way (Go's `hostmatch.Claims`).
    pub claimed: bool,
    /// The host, exactly as given, is a lowercase DNS name (not an IP
    /// address) that matches an entry (Go's `hostmatch.Permits`).
    pub permitted: bool,
}

fn ip_address(host: &str) -> bool {
    host.parse::<IpAddr>().is_ok()
}

/// A lowercase DNS name of two or more labels, at most 253 characters,
/// not an IP address (Go's `hostmatch.Valid`).
fn valid_host(host: &str) -> bool {
    host.len() <= 253 && host.contains('.') && host.split('.').all(dns_label) && !ip_address(host)
}

fn pattern(entry: &str) -> bool {
    entry == ABEMA_CDN_PATTERN || entry == STORYBOARD_PATTERN || SUBDOMAIN_PATTERNS.contains(&entry)
}

/// A Twitch storyboard host: `d` and 8 to 32 lowercase letters or digits,
/// then `.cloudfront.net`.
pub(crate) fn storyboard_host(host: &str) -> bool {
    host.strip_suffix(STORYBOARD_SUFFIX)
        .and_then(|label| label.strip_prefix('d'))
        .is_some_and(|rest| {
            (8..=32).contains(&rest.len())
                && rest
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        })
}

fn permits(entry: &str, host: &str) -> bool {
    if entry == host {
        return true;
    }
    if entry == ABEMA_CDN_PATTERN {
        return host
            .strip_suffix(ABEMA_CDN_SUFFIX)
            .is_some_and(|prefix| !prefix.is_empty() && !prefix.contains('.'));
    }
    if entry == STORYBOARD_PATTERN {
        return storyboard_host(host);
    }
    SUBDOMAIN_PATTERNS.contains(&entry)
        && host
            .strip_suffix(&entry[1..])
            .is_some_and(|prefix| !prefix.is_empty())
}

fn claims(entry: &str, name: &str) -> bool {
    if entry == name {
        return true;
    }
    if entry == ABEMA_CDN_PATTERN {
        return name.ends_with(ABEMA_CDN_SUFFIX);
    }
    if entry == STORYBOARD_PATTERN {
        return name
            .strip_suffix(STORYBOARD_SUFFIX)
            .is_some_and(|label| label.starts_with('d'));
    }
    SUBDOMAIN_PATTERNS.contains(&entry) && name.ends_with(&entry[1..])
}

/// Whether `hosts`, joined with commas, is a host list the route engine
/// accepts (Go's `hostmatch.Parse`): 1 to 64 entries in at most 4096
/// bytes, each a lowercase DNS name or one of the closed patterns.
#[export]
pub fn route_host_list_valid(hosts: Vec<String>) -> bool {
    let bytes = hosts.iter().map(String::len).sum::<usize>() + hosts.len().saturating_sub(1);
    (1..=MAX_LIST_ENTRIES).contains(&hosts.len())
        && bytes <= MAX_LIST_BYTES
        && hosts
            .iter()
            .all(|entry| pattern(entry) || valid_host(entry))
}

/// How `host` falls under the host list `hosts`. The list is read as
/// given; the route engine refuses an invalid list before matching
/// ([`route_host_list_valid`]).
#[export]
pub fn route_host_match(hosts: Vec<String>, host: String) -> RouteHostMatch {
    // Go's simple case mapping: U+0130 lowers to `i` alone.
    let lowered: String = host
        .chars()
        .flat_map(|character| match character {
            '\u{130}' => 'i'.to_lowercase(),
            other => other.to_lowercase(),
        })
        .collect();
    let name = lowered.strip_suffix('.').unwrap_or(&lowered);
    let claimed =
        !name.is_empty() && !ip_address(name) && hosts.iter().any(|entry| claims(entry, name));
    let permitted = valid_host(&host) && hosts.iter().any(|entry| permits(entry, &host));
    RouteHostMatch { claimed, permitted }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PURPOSES: [RouteHostPurpose; 17] = [
        RouteHostPurpose::Playback,
        RouteHostPurpose::TwitchCatalog,
        RouteHostPurpose::TwitchContinueWatching,
        RouteHostPurpose::AbemaCatalog,
        RouteHostPurpose::AbemaGuest,
        RouteHostPurpose::AbemaGuestProfile,
        RouteHostPurpose::AbemaEpisodeMetadata,
        RouteHostPurpose::AbemaGuestEpisode,
        RouteHostPurpose::AbemaGuestDeviceAuthorization,
        RouteHostPurpose::AbemaGuestDeviceTokenObservation,
        RouteHostPurpose::AbemaAccountCollection,
        RouteHostPurpose::AbemaAccountBootstrap,
        RouteHostPurpose::AbemaAccountSession,
        RouteHostPurpose::AbemaGuestSeries,
        RouteHostPurpose::AbemaGuestSlot,
        RouteHostPurpose::AbemaGuestReplayLength,
        RouteHostPurpose::AbemaApprovalBrowser,
    ];

    #[test]
    fn every_table_is_a_valid_list_without_repeats() {
        let lists = PURPOSES
            .iter()
            .map(|purpose| route_purpose_hosts(*purpose))
            .chain([RouteHostProvider::Abema, RouteHostProvider::Twitch].map(route_provider_hosts));
        for hosts in lists {
            let unique: std::collections::HashSet<_> = hosts.iter().collect();
            assert_eq!(unique.len(), hosts.len());
            assert!(route_host_list_valid(hosts));
        }
    }

    #[test]
    fn every_cdn_entry_is_a_provider_entry() {
        for entry in CDN_ENTRIES {
            assert!(
                ABEMA_PROVIDER.contains(&entry) || TWITCH_PROVIDER.contains(&entry),
                "{entry}"
            );
        }
    }

    // Every host a lease purpose names has a provider's class, except the
    // multi-tenant storyboard pattern's.
    #[test]
    fn every_purpose_host_has_a_provider_class() {
        for purpose in PURPOSES {
            for entry in route_purpose_hosts(purpose) {
                let host = entry
                    .replace("d*.", "d12345678.")
                    .replace("*.", "x.")
                    .replace("*-", "x-");
                let class = route_host_class(host);
                if entry == STORYBOARD_PATTERN {
                    assert_eq!(class, RouteHostClass::Other);
                } else {
                    assert_ne!(class, RouteHostClass::Other, "{entry}");
                }
            }
        }
    }

    // Desktop routes each provider's hosts as one list: every host a lease
    // purpose names is permitted by exactly one provider's list.
    #[test]
    fn the_provider_lists_cover_every_purpose() {
        let providers =
            [RouteHostProvider::Abema, RouteHostProvider::Twitch].map(route_provider_hosts);
        for purpose in PURPOSES {
            for entry in route_purpose_hosts(purpose) {
                let host = entry
                    .replace("d*.", "d12345678.")
                    .replace("*.", "x.")
                    .replace("*-", "x-");
                let owners = providers
                    .iter()
                    .filter(|hosts| route_host_match((*hosts).clone(), host.clone()).permitted)
                    .count();
                assert_eq!(owners, 1, "{entry}");
            }
        }
    }
}
