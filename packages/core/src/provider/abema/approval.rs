//! ABEMA's account approval browser, as Android's runs it
//! (`AbemaApprovalBrowserPolicy.kt`, `AbemaApprovalRegionCheck.kt`,
//! `AbemaApprovalAutomaticReturn.kt` and the email capture in
//! `AbemaAccountAuthorization.kt`): which pages it shows, which resources
//! they load, the one region resource it fetches itself, the email request
//! whose bearer it captures, and when an automatic renewal's page has failed.
//!
//! Separate from playback and guest rules. Top-level pages stay on ABEMA's
//! account origins; provider-owned `*.abema-tv.com` resources and the two
//! reviewed region resources load too. Hosts own the browser, its route,
//! requests and clock; nothing here keeps state.

use super::account::account_id;
use crate::provider::text;
use crate::provider::url::{self, Https};
use crate::{AbemaApprovalLine, export};

/// The longest URL any approval rule reads.
const MAX_URL: usize = 8192;
const NAVIGATION_HOSTS: [&str; 2] = ["abema.tv", "auth.abema.tv"];
const REGION_HOSTS: [&str; 2] = [
    "ds-glb-linear-abematv.akamaized.net",
    "ds-linear-abematv.akamaized.net",
];
const PROVIDER_SUFFIX: &str = ".abema-tv.com";
const GATEWAY_HOST: &str = "gateway.p-c2-x.abema-tv.com";
/// ABEMA's account page, the only origin its email request may carry.
const PAGE_ORIGIN: &str = "https://abema.tv";
const REGION_ORIGINS: [&str; 2] = [PAGE_ORIGIN, "https://auth.abema.tv"];
const START_URL: &str = "https://abema.tv/account";
const EMAIL_PREFIX: &str = "https://api.p-c3-e.abema-tv.com/v1/users/";
const EMAIL_SUFFIX: &str = "/email";
/// Android's limit for an automatic renewal's page that starts but never
/// commits.
const AUTOMATIC_COMMIT_LIMIT_MS: i64 = 30_000;
/// One region check's own budget, within the approval's deadline.
const REGION_CHECK_MS: i64 = 15_000;
/// Android's limit for clearing the browser's session before a fresh
/// sign-in, from its start to its confirmed end (#1553).
const SESSION_RESET_MS: i64 = 5_000;
/// How often Android's approval browser checks that its owner, operation
/// and deadline still hold.
const OWNER_WATCH_MS: i64 = 1_000;
/// How long the browser's close waits for its route preparation to finish.
const PREPARED_WAIT_MS: i64 = 1_000;
/// A leased route's close waits for the owner's confirmation this long
/// beyond one lease IPC deadline.
const ROUTE_CLEANUP_EXTRA_MS: i64 = 1_000;
/// Clearing the browser waits this long beyond the route's cleanup.
const CLEAR_EXTRA_MS: i64 = 2_000;

/// The approval browser's fixed hosts and limits.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaApprovalPolicy {
    /// The account page a sign-in or an automatic renewal opens first.
    pub start_url: String,
    /// Hosts its top-level pages may show.
    pub navigation_hosts: Vec<String>,
    /// The two CDN hosts whose `/region` resource the browser fetches itself.
    pub region_hosts: Vec<String>,
    /// Those resources, exactly.
    pub region_urls: Vec<String>,
    /// The only `Origin` values a region request may carry or its answer
    /// may grant (besides `*`).
    pub region_origins: Vec<String>,
    /// ABEMA's gateway, reported separately in diagnostics.
    pub gateway_host: String,
    /// The `Origin` ABEMA's email request may carry: its account page.
    pub page_origin: String,
    /// The approval route's host allowlist, `*.` for any subdomain.
    pub route_hosts: Vec<String>,
    /// An automatic renewal's page that has not committed after this long
    /// has failed.
    pub automatic_commit_limit_ms: i64,
    /// One region check's budget, within the approval's deadline.
    pub region_check_ms: i64,
    /// Clearing the browser's session before a fresh sign-in, from its
    /// start to its confirmed end; longer fails the approval (#1553).
    pub session_reset_ms: i64,
    /// How often the browser checks that its owner, operation and deadline
    /// still hold.
    pub owner_watch_ms: i64,
    /// How long the browser's close waits for its route preparation.
    pub prepared_wait_ms: i64,
    /// How long a leased route's close waits beyond one lease IPC deadline.
    pub route_cleanup_extra_ms: i64,
    /// How long clearing the browser waits beyond the route's cleanup.
    pub clear_extra_ms: i64,
}

fn strings(values: &[&str]) -> Vec<String> {
    values.iter().map(|value| (*value).to_owned()).collect()
}

/// The approval browser's fixed hosts and limits.
#[export]
pub fn abema_approval_policy() -> AbemaApprovalPolicy {
    let mut route_hosts = strings(&NAVIGATION_HOSTS);
    route_hosts.push(format!("*{PROVIDER_SUFFIX}"));
    route_hosts.extend(strings(&REGION_HOSTS));
    AbemaApprovalPolicy {
        start_url: START_URL.to_owned(),
        navigation_hosts: strings(&NAVIGATION_HOSTS),
        region_hosts: strings(&REGION_HOSTS),
        region_urls: REGION_HOSTS
            .iter()
            .map(|host| format!("https://{host}/region"))
            .collect(),
        region_origins: strings(&REGION_ORIGINS),
        gateway_host: GATEWAY_HOST.to_owned(),
        page_origin: PAGE_ORIGIN.to_owned(),
        route_hosts,
        automatic_commit_limit_ms: AUTOMATIC_COMMIT_LIMIT_MS,
        region_check_ms: REGION_CHECK_MS,
        session_reset_ms: SESSION_RESET_MS,
        owner_watch_ms: OWNER_WATCH_MS,
        prepared_wait_ms: PREPARED_WAIT_MS,
        route_cleanup_extra_ms: ROUTE_CLEANUP_EXTRA_MS,
        clear_extra_ms: CLEAR_EXTRA_MS,
    }
}

/// Which kind of request an approval browser's stalled renewal was waiting
/// on, for its diagnostics.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaApprovalStallKind {
    /// A top-level page.
    Main,
    /// ABEMA's gateway.
    Gateway,
    /// A region resource.
    Region,
    Other,
}

/// The kind of a request the browser made: a top-level page, else by its
/// host (ABEMA's gateway, a region host, anything else).
#[export]
pub fn abema_approval_stall_kind(main_frame: bool, host: Option<String>) -> AbemaApprovalStallKind {
    match host.as_deref() {
        _ if main_frame => AbemaApprovalStallKind::Main,
        Some(GATEWAY_HOST) => AbemaApprovalStallKind::Gateway,
        Some(host) if REGION_HOSTS.contains(&host) => AbemaApprovalStallKind::Region,
        _ => AbemaApprovalStallKind::Other,
    }
}

/// The instructions the approval browser shows once its route is ready: an
/// automatic renewal's, an email sign-in's, or any other approval's.
#[export]
pub fn abema_approval_instruction_line(automatic_return: bool, email: bool) -> AbemaApprovalLine {
    use AbemaApprovalLine as L;
    if automatic_return {
        L::InstructionsAutomatic
    } else if email {
        L::Instructions
    } else {
        L::InstructionsApproval
    }
}

fn region_url(text: &str) -> bool {
    REGION_HOSTS.iter().any(|host| {
        text.strip_prefix("https://")
            .and_then(|rest| rest.strip_prefix(host))
            .is_some_and(|rest| rest == "/region")
    })
}

/// An approval URL ([`url::https`] within 8 KiB) on one of `hosts`, or on a
/// provider-owned `*.abema-tv.com` host when `provider_resources`.
fn approval_url<'a>(text: &'a str, hosts: &[&str], provider_resources: bool) -> Option<Https<'a>> {
    url::https(text, MAX_URL).filter(|parsed| {
        hosts.contains(&parsed.host)
            || provider_resources && url::subdomain_of(parsed.host, PROVIDER_SUFFIX)
    })
}

/// Whether the approval browser may show this top-level page: an
/// `https` page of `abema.tv` or `auth.abema.tv` in Android's canonical form
/// (an explicit `:443` allowed, no user info; see the vectors).
#[export]
pub fn abema_approval_navigation_allowed(url: String) -> bool {
    approval_url(&url, &NAVIGATION_HOSTS, false).is_some()
}

/// Whether the approval browser's page may load this resource with
/// `method`: an account page URL, a provider-owned `*.abema-tv.com` URL with
/// any method, or exactly a region resource with `GET`.
#[export]
pub fn abema_approval_resource_allowed(url: String, method: String) -> bool {
    resource(&url, &method)
}

fn resource(text: &str, method: &str) -> bool {
    let mut hosts = NAVIGATION_HOSTS.to_vec();
    hosts.extend(REGION_HOSTS);
    approval_url(text, &hosts, true).is_some_and(|parsed| {
        !REGION_HOSTS.contains(&parsed.host) || method == "GET" && region_url(text)
    })
}

/// A main-frame request follows the navigation rule; any other the resource
/// rule.
#[export]
pub fn abema_approval_request_allowed(url: String, method: String, main_frame: bool) -> bool {
    if main_frame {
        approval_url(&url, &NAVIGATION_HOSTS, false).is_some()
    } else {
        resource(&url, &method)
    }
}

/// Whether the email request may be captured while the main frame shows
/// this page: an allowed `abema.tv` page (not `auth.abema.tv`).
#[export]
pub fn abema_approval_trusted_email_page(url: String) -> bool {
    approval_url(&url, &NAVIGATION_HOSTS, false).is_some_and(|parsed| parsed.host == "abema.tv")
}

/// The account ID in ABEMA's own email-registration request URL,
/// `https://api.p-c3-e.abema-tv.com/v1/users/{id}/email` exactly, with an ID
/// of 1 to 256 letters, digits, `_` or `-`.
#[export]
pub fn abema_email_registration_id(url: String) -> Option<String> {
    email_id(&url).map(str::to_owned)
}

fn email_id(text: &str) -> Option<&str> {
    text.strip_prefix(EMAIL_PREFIX)
        .and_then(|rest| rest.strip_suffix(EMAIL_SUFFIX))
        .filter(|id| account_id(id))
}

/// Secret. The bearer of ABEMA's email request, for the host to verify as
/// the account's grant: a `GET` of the email URL
/// ([`abema_email_registration_id`]) with exactly one `Authorization`
/// header (`authorizations` holds every one's value) of 8 to 6151 UTF-16
/// units starting `Bearer ` in any case. Only its shape is checked here.
#[export]
pub fn reveal_abema_email_candidate_bearer(
    url: String,
    method: String,
    authorizations: Vec<String>,
) -> Option<String> {
    if method != "GET" || email_id(&url).is_none() {
        return None;
    }
    let [value] = authorizations.as_slice() else {
        return None;
    };
    let scheme = value.get(..7)?;
    if !(8..=6151).contains(&text::utf16_len(value)) || !scheme.eq_ignore_ascii_case("Bearer ") {
        return None;
    }
    Some(value[7..].to_owned())
}

/// The WebExtension match pattern of ABEMA's email request
/// ([`abema_email_registration_id`]'s URL with any ID): an observer a browser
/// limits to it sees no other request (iPhone and iPad, #1777). It admits
/// more IDs than the email rule does, so the host still reads what it
/// observes with [`abema_email_registration_id`] and
/// [`reveal_abema_email_candidate_bearer`].
#[export]
pub fn abema_email_request_pattern() -> String {
    format!("{EMAIL_PREFIX}*{EMAIL_SUFFIX}")
}

/// The WebExtension match pattern of the pages the email request is
/// captured from: every `https` page of `abema.tv`, the host
/// [`abema_approval_trusted_email_page`] trusts (iPhone and iPad, #1777).
/// WebKit gives a listener a page's request only when the extension may
/// also access the page, so the observer needs this beside
/// [`abema_email_request_pattern`]; the host still checks the page with
/// [`abema_approval_trusted_email_page`].
#[export]
pub fn abema_email_page_pattern() -> String {
    "https://abema.tv/*".to_owned()
}

/// The approval browser's resource rule as WebKit content-rule `url-filter`
/// patterns, for a browser that blocks every other load (iPhone and iPad):
/// any `https` URL on the account pages' hosts or a provider-owned
/// `*.abema-tv.com` host on the default port, the two region resources
/// exactly, and `data:` and `blob:` URLs, which reach no network. It is
/// coarser than [`abema_approval_resource_allowed`]: it cannot check the
/// method or Android's canonical form, so the host checks top-level pages
/// and frames with [`abema_approval_request_allowed`].
#[export]
pub fn abema_approval_resource_filters() -> Vec<String> {
    let escaped = |text: &str| text.replace('.', "\\.");
    let mut filters: Vec<String> = NAVIGATION_HOSTS
        .iter()
        .map(|host| format!("^https://{}/", escaped(host)))
        .collect();
    filters.push(format!("^https://[^/?#@:]+{}/", escaped(PROVIDER_SUFFIX)));
    filters.extend(
        REGION_HOSTS
            .iter()
            .map(|host| format!("^https://{}/region$", escaped(host))),
    );
    filters.extend(strings(&["^data:", "^blob:"]));
    filters
}

/// Whether the email request's `Origin` values (every one) allow its
/// capture: none, or one that is ABEMA's account page.
#[export]
pub fn abema_email_request_origins_allowed(origins: Vec<String>) -> bool {
    origins.len() <= 1 && origins.iter().all(|origin| origin == PAGE_ORIGIN)
}

/// Whether the browser may send this region request itself: one of the two
/// region resources, with no `Cookie`, `Authorization` or
/// `Proxy-Authorization` among `header_names` (in any case), and at most one
/// `Origin` (all of `origins`), one of ABEMA's account pages.
#[export]
pub fn abema_approval_region_request_allowed(
    url: String,
    header_names: Vec<String>,
    origins: Vec<String>,
) -> bool {
    let credential = |name: &String| {
        ["cookie", "authorization", "proxy-authorization"]
            .iter()
            .any(|credential| name.eq_ignore_ascii_case(credential))
    };
    region_url(&url)
        && !header_names.iter().any(credential)
        && origins.len() <= 1
        && origins
            .iter()
            .all(|origin| REGION_ORIGINS.contains(&origin.as_str()))
}

/// A region answer, as the approval reads it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaApprovalRegionReply {
    /// 200: ABEMA serves the route's region.
    Allowed,
    /// 403: ABEMA refuses the route's region.
    Rejected,
    /// Another status from 100 to 599 but not 3xx.
    Other,
    /// A redirect, which is never followed.
    RedirectRefused,
    /// A status outside 100 to 599, or more than one
    /// `Access-Control-Allow-Origin`, or one other than `*` or an account
    /// page.
    Invalid,
}

/// A region answer's `status` and its `Access-Control-Allow-Origin` values
/// (every one).
#[export]
pub fn abema_approval_region_reply(
    status: i32,
    allow_origins: Vec<String>,
) -> AbemaApprovalRegionReply {
    use AbemaApprovalRegionReply::*;
    if (300..=399).contains(&status) {
        return RedirectRefused;
    }
    let granted = |origin: &String| origin == "*" || REGION_ORIGINS.contains(&origin.as_str());
    if !(100..=599).contains(&status)
        || allow_origins.len() > 1
        || !allow_origins.iter().all(granted)
    {
        return Invalid;
    }
    match status {
        200 => Allowed,
        403 => Rejected,
        _ => Other,
    }
}

/// Whether a failed load ends an automatic renewal: its main frame, or (once
/// its trusted page's email request was captured for `captured_user_id`)
/// that same account's email `GET`. A failed image, tracking request or
/// other resource is not a failed sign-in.
#[export]
pub fn abema_automatic_return_fatal_resource(
    main_frame: bool,
    url: String,
    method: String,
    trusted: bool,
    captured_user_id: Option<String>,
) -> bool {
    main_frame
        || trusted
            && method == "GET"
            && captured_user_id.is_some_and(|captured| email_id(&url) == Some(captured.as_str()))
}

/// How long an automatic renewal's started page may take to commit before it
/// has failed: at most 30 seconds and never past the renewal's deadline.
/// `None` for an interactive approval (which waits for the user) or once the
/// deadline has passed.
#[export]
pub fn abema_automatic_commit_delay_ms(
    automatic: bool,
    now_elapsed_ms: i64,
    deadline_elapsed_ms: i64,
) -> Option<i64> {
    if !automatic || now_elapsed_ms >= deadline_elapsed_ms {
        return None;
    }
    Some(AUTOMATIC_COMMIT_LIMIT_MS.min(deadline_elapsed_ms.saturating_sub(now_elapsed_ms)))
}
