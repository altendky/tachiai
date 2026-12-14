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

use super::abema::{abema_approval_policy, abema_approval_resource_allowed};
use crate::export;
use crate::provider::url::dns_label;

const ABEMA_CDN_PATTERN: &str = "*-abematv.akamaized.net";
const ABEMA_CDN_SUFFIX: &str = "-abematv.akamaized.net";
const STORAGE_PATTERN: &str = "d*.cloudfront.net";
const STORAGE_SUFFIX: &str = ".cloudfront.net";
const SUBDOMAIN_PATTERNS: [&str; 3] = ["*.ttvnw.net", "*.twitchcdn.net", "*.abema-tv.com"];
/// The longest host list text, and the most entries in one.
const MAX_LIST_BYTES: usize = 4096;
const MAX_LIST_ENTRIES: usize = 64;

/// ABEMA's guest and account API hosts.
pub(crate) const ABEMA_PAGE: &str = "abema.tv";
const ABEMA_API: &str = "api.p-c3-e.abema-tv.com";
const ABEMA_CHANNELS: &str = "api.abema.io";
/// Native playback's union of reviewed hosts, ABEMA's then Twitch's. Twitch
/// stores its replays' video (#1658) and scrub previews (#673, #683) under
/// the CloudFront pattern; ABEMA's image host serves its own previews.
const PLAYBACK: [&str; 14] = [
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
    "image.p-c2-x.abema-tv.com",
    STORAGE_PATTERN,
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
const TWITCH_PROVIDER: [&str; 8] = [
    "id.twitch.tv",
    "api.twitch.tv",
    "gql.twitch.tv",
    "ttvnw.net",
    "*.ttvnw.net",
    "twitchcdn.net",
    "*.twitchcdn.net",
    STORAGE_PATTERN,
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

/// A URL a host opens over a route lease, as its platform's URL parser
/// read it (Android's `java.net.URL`).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteOpenUrl {
    /// The scheme, as the parser reports it (`https`).
    pub scheme: String,
    /// The host, exactly as the parser reports it.
    pub host: String,
    /// The explicit port, if any.
    pub port: Option<i32>,
    /// Whether the URL has user info.
    pub user_info: bool,
    /// Whether the URL has a fragment.
    pub fragment: bool,
    /// The whole URL, as the parser writes it back.
    pub url: String,
}

/// Whether a routed request's URL has the one shape a route lease opens:
/// `https`, no user info or fragment, and no port other than 443.
#[export]
pub fn route_open_url_valid(url: RouteOpenUrl) -> bool {
    url.scheme == "https"
        && !url.user_info
        && !url.fragment
        && url.port.is_none_or(|port| port == 443)
}

/// Whether a route lease of `purpose` may open `url` itself (Android's
/// `RouteSession.open`): the shape of [`route_open_url_valid`], then the
/// purpose's exact hosts. These are narrower than the lease's host list
/// ([`route_purpose_hosts`]), which also admits the requests the purpose
/// makes through a page's proxy: Twitch's continue-watching reads only
/// `https://gql.twitch.tv/gql`, and replay lengths open only the public
/// bundles (`abema.tv` and the API host), never their manifests' CDN.
/// Playback opens any host its provider adapters admit.
#[export]
pub fn route_open_allowed(purpose: RouteHostPurpose, url: RouteOpenUrl) -> bool {
    use RouteHostPurpose::*;
    if !route_open_url_valid(url.clone()) {
        return false;
    }
    let host = url.host.as_str();
    match purpose {
        Playback => true,
        TwitchContinueWatching => url.url == "https://gql.twitch.tv/gql",
        AbemaApprovalBrowser => abema_approval_resource_allowed(url.url, "GET".to_owned()),
        TwitchCatalog => ["id.twitch.tv", "api.twitch.tv"].contains(&host),
        AbemaCatalog => host == ABEMA_CHANNELS,
        AbemaGuest => host == ABEMA_PAGE,
        AbemaEpisodeMetadata | AbemaAccountCollection => host == ABEMA_API,
        AbemaGuestProfile
        | AbemaGuestEpisode
        | AbemaGuestSeries
        | AbemaGuestSlot
        | AbemaGuestReplayLength
        | AbemaGuestDeviceAuthorization
        | AbemaGuestDeviceTokenObservation
        | AbemaAccountBootstrap
        | AbemaAccountSession => [ABEMA_PAGE, ABEMA_API].contains(&host),
    }
}

/// Whether a route lease of `purpose` on the System network still sends its
/// requests through its own client, with no cookies, credentials or shared
/// connections: every purpose but playback and Twitch's catalog, whose
/// existing openers are kept.
#[export]
pub fn route_purpose_isolated(purpose: RouteHostPurpose) -> bool {
    !matches!(
        purpose,
        RouteHostPurpose::Playback | RouteHostPurpose::TwitchCatalog
    )
}

/// Whether a route lease of `purpose` may read a progressing media body (a
/// response its connection reads while it still grows): playback only, as
/// Android's route session allows.
#[export]
pub fn route_purpose_progressing(purpose: RouteHostPurpose) -> bool {
    matches!(purpose, RouteHostPurpose::Playback)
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
const CDN_ENTRIES: [&str; 5] = [
    ABEMA_CDN_PATTERN,
    "ttvnw.net",
    "*.ttvnw.net",
    "twitchcdn.net",
    "*.twitchcdn.net",
];

/// The class of `host` under the desktop provider lists, matched exactly as
/// a route permits it: an exact entry, a `*.` dot suffix or the one-label
/// `*-abematv.akamaized.net` family. Any CloudFront customer's host may
/// match the `d*.cloudfront.net` pattern, so it names no provider and its
/// hosts are [`Other`]. A route that carries a replay permits that pattern,
/// so no `NOT_ALLOWED` or `BAD_PORT` refusal is about storage the replay's own
/// playlists named.
///
/// [`Other`]: RouteHostClass::Other
#[export]
pub fn route_host_class(host: String) -> RouteHostClass {
    let under = |entries: &[&str]| {
        valid_host(&host)
            && entries
                .iter()
                .any(|entry| *entry != STORAGE_PATTERN && permits(entry, &host))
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

/// One refusal the route bridge reports (Android's `RouteRefusalLog`): the
/// bridge's process role, the lease's purpose if it has one, the bridge's
/// reason token, the host and port it refused, and how many identical
/// refusals the report covers.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteRefusalReport {
    pub process: String,
    pub purpose: Option<RouteHostPurpose>,
    pub reason: String,
    pub host: String,
    pub port: i64,
    pub count: i64,
    pub collapsed: bool,
}

/// A route refusal's diagnostic line, after its tag, and whether it is a
/// warning rather than information.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteRefusalLine {
    pub line: String,
    pub warning: bool,
}

/// The bridge's closed refusal reasons; any other token reads `UNKNOWN`.
/// `AUTH_CHALLENGE` is the 407 to a CONNECT without credentials, which
/// WebView answers as an ordinary proxy challenge.
const REFUSAL_REASONS: [&str; 6] = [
    "NOT_ALLOWED",
    "BAD_PORT",
    "MALFORMED",
    "AUTH",
    "CAPACITY",
    "AUTH_CHALLENGE",
];

/// A route refusal's line, as Android writes it: `ROUTE_CHALLENGED` at
/// information level for an authentication challenge, else
/// `ROUTE_REFUSED` as a warning. The line names the host's closed class
/// ([`route_host_class`]), never the host (#1342), and leaves it out when
/// the host is not 1 to 253 of `[a-z0-9.:-]`; a port outside 1..=65535 is
/// left out too, and the count is at least 1.
#[export]
pub fn route_refusal_line(report: RouteRefusalReport) -> RouteRefusalLine {
    use crate::{
        DiagnosticField, DiagnosticKey, DiagnosticTag, DiagnosticValue, diagnostic_event_line,
    };
    let reason = REFUSAL_REASONS
        .into_iter()
        .find(|reason| *reason == report.reason)
        .unwrap_or("UNKNOWN");
    let challenge = reason == "AUTH_CHALLENGE";
    let name = |value: String| DiagnosticValue::Name { value };
    let host_class = ((1..=253).contains(&report.host.len())
        && report.host.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || b".:-".contains(&byte)
        }))
    .then(|| format!("{:?}", route_host_class(report.host.clone())));
    // A variant's Rust name, PascalCase, as the camelCase a line takes.
    let camel = |pascal: String| pascal[..1].to_ascii_lowercase() + &pascal[1..];
    let purpose = report.purpose.map_or_else(
        || "UNSPECIFIED".to_owned(),
        |purpose| camel(format!("{purpose:?}")),
    );
    let fields = [
        Some((
            DiagnosticKey::Process,
            name(report.process.to_ascii_uppercase()),
        )),
        Some((DiagnosticKey::Purpose, name(purpose))),
        Some((DiagnosticKey::Reason, name(reason.to_owned()))),
        host_class.map(|class| (DiagnosticKey::HostClass, name(camel(class)))),
        (1..=65_535).contains(&report.port).then_some((
            DiagnosticKey::Port,
            DiagnosticValue::Number { value: report.port },
        )),
        Some((
            DiagnosticKey::Count,
            DiagnosticValue::Number {
                value: report.count.max(1),
            },
        )),
        report.collapsed.then_some((
            DiagnosticKey::Collapsed,
            DiagnosticValue::Flag { value: true },
        )),
    ]
    .into_iter()
    .flatten()
    .map(|(key, value)| DiagnosticField { key, value })
    .collect();
    let event = if challenge {
        "ROUTE_CHALLENGED"
    } else {
        "ROUTE_REFUSED"
    };
    let line = diagnostic_event_line(DiagnosticTag::RouteEngine, event.to_owned(), fields);
    let tag = crate::diagnostic_line(DiagnosticTag::RouteEngine, Vec::new());
    RouteRefusalLine {
        line: line
            .strip_prefix(&format!("{tag} "))
            .unwrap_or(&line)
            .to_owned(),
        warning: !challenge,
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
    entry == ABEMA_CDN_PATTERN || entry == STORAGE_PATTERN || SUBDOMAIN_PATTERNS.contains(&entry)
}

/// A host of the form Twitch stores replays on, their storyboards included,
/// which other CloudFront customers' hosts share: `d` and 8 to 32 lowercase
/// letters or digits, then `.cloudfront.net`.
pub(crate) fn storage_host(host: &str) -> bool {
    host.strip_suffix(STORAGE_SUFFIX)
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
    if entry == STORAGE_PATTERN {
        return storage_host(host);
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
    if entry == STORAGE_PATTERN {
        return name
            .strip_suffix(STORAGE_SUFFIX)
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
                if entry == STORAGE_PATTERN {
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
