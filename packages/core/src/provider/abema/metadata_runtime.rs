//! What Android's metadata runtime page may request and how its refusals
//! read (#1374), ported from `AbemaMetadataRuntimePolicy.kt`,
//! `AbemaMetadataRequestAdmission` and `AbemaMetadataRuntimeCoordinator.kt`.
//!
//! The page (`metadata-runtime.js`) runs one operation. Its scope names the
//! operation and the one episode, series page, slot, search or set of replay
//! slots it reads. The host passes each request the page makes, with its
//! method and, for a preflight, its three CORS fields; the admission state
//! the core returns is the host's to keep for the next request. The state
//! holds the guest's profile URL, so the host never logs or stores it.

use std::collections::HashSet;

use super::request::{self, AbemaRequest, AbemaRequestOperation};
use super::{AbemaMediaSource, AbemaMediaUrlVerdict, abema_media_source_verdict, valid_id};
use crate::export;
use crate::provider::{RouteHostPurpose, text};

/// The page's own document, which the host serves.
const PAGE: &str = "https://abema.tv/_tachiai/guest/index.html";
/// The page's scripts, served by the host beside the document.
const ASSETS: [&str; 6] = [
    "https://abema.tv/_tachiai/guest/control.js",
    "https://abema.tv/_tachiai/guest/support.js",
    "https://abema.tv/_tachiai/guest/utilities.js",
    "https://abema.tv/_tachiai/guest/bundle.js",
    "https://abema.tv/_tachiai/guest/legacy.js",
    "https://abema.tv/_tachiai/guest/initialize.js",
];
/// The fixed program an episode check reads: the historical sample's.
const VERIFY_EPISODE: &str = super::bootstrap_policy::SAMPLE_EPISODE;
/// The provider API origin the guest's profile and the media slots are on.
const API: &str = "https://api.p-c3-e.abema-tv.com";
/// The CDN family's CSP source; the request check is the exact gate.
const CDN_SOURCES: &str = "https://*.akamaized.net";
const CORS_ORIGIN: &str = "https://abema.tv";

/// One metadata runtime operation.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaMetadataOperation {
    GuestOnly,
    VerifyProfile,
    VerifyEpisode,
    FetchEpisode,
    VerifyDeviceAuthorization,
    ObserveDeviceToken,
    PrepareAccountLink,
    PrepareAccountValidation,
    FetchSeries,
    FetchSlot,
    FetchSchedule,
    FetchSearch,
    FetchReplayLengths,
}

use AbemaMetadataOperation as Operation;

/// A series page the runtime reads (Android's `AbemaSeriesPageRequest`): a
/// first page (no viewing types) reads the series structure and the chosen
/// group's sections before its contents; a continuation names its season,
/// group and viewing types and reads only the contents.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaMetadataSeries {
    pub series_id: String,
    pub offset: i32,
    pub season_id: Option<String>,
    pub group_id: Option<String>,
    pub viewing_types: Option<Vec<i32>>,
    pub newest: bool,
}

/// A broadcast slot the runtime reads.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaMetadataSlot {
    pub channel_id: String,
    pub slot_id: String,
}

/// A search the runtime reads, as [`AbemaRequest::Search`].
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaMetadataSearch {
    pub query: String,
    pub module_id: Option<String>,
    pub offset: i32,
}

/// One run of the page: its operation and the one resource it reads.
/// `episode_id` is the program an episode operation reads (`None` reads the
/// fixed check program); `account_bound` is a configured discovery run with
/// the saved account's bearer instead of a guest.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaMetadataScope {
    pub operation: AbemaMetadataOperation,
    pub episode_id: Option<String>,
    pub series: Option<AbemaMetadataSeries>,
    pub slot: Option<AbemaMetadataSlot>,
    pub search: Option<AbemaMetadataSearch>,
    pub replay: Option<Vec<AbemaMetadataSlot>>,
    pub account_bound: bool,
}

/// The page and the fixed check program.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaMetadataRuntime {
    /// The page's document URL.
    pub page_url: String,
    /// The program an episode check reads.
    pub verify_episode_id: String,
}

/// The page and the fixed check program.
#[export]
pub fn abema_metadata_runtime() -> AbemaMetadataRuntime {
    AbemaMetadataRuntime {
        page_url: PAGE.to_owned(),
        verify_episode_id: VERIFY_EPISODE.to_owned(),
    }
}

/// How an operation reads: the closed prefix the page gives a fetched
/// request's refusal, for an operation the host drives through the page's
/// fetch wrapper, and whether a saved account may run it (configured
/// discovery) in place of a guest.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaMetadataOperationRules {
    pub fetch_prefix: Option<String>,
    pub account_bound: bool,
}

fn fetch_prefix(operation: Operation) -> Option<&'static str> {
    Some(match operation {
        Operation::VerifyEpisode | Operation::FetchEpisode => "EPISODE_",
        Operation::FetchSeries => "SERIES_",
        Operation::FetchSlot => "SLOT_",
        Operation::FetchSchedule => "SCHEDULE_",
        Operation::FetchSearch => "SEARCH_",
        Operation::FetchReplayLengths => "REPLAY_",
        _ => return None,
    })
}

fn discovery(operation: Operation) -> bool {
    fetch_prefix(operation).is_some() && operation != Operation::VerifyEpisode
}

/// How `operation` reads.
#[export]
pub fn abema_metadata_operation_rules(
    operation: AbemaMetadataOperation,
) -> AbemaMetadataOperationRules {
    AbemaMetadataOperationRules {
        fetch_prefix: fetch_prefix(operation).map(str::to_owned),
        account_bound: discovery(operation),
    }
}

/// The page's closed failures (Android's `FAILURES`).
const FAILURES: &[&str] = &[
    "HTTP",
    "RESPONSE",
    "POLICY",
    "RUNTIME",
    "TIMEOUT",
    "PROFILE_HTTP",
    "PROFILE_RESPONSE",
    "PROFILE_TIMEOUT",
    "CHALLENGE_POLICY",
    "TOKEN_POLICY",
    "TOKEN_RESPONSE",
    "TOKEN_TIMEOUT",
    "TOKEN_TRANSPORT",
    "TOKEN_REDIRECT",
    "TOKEN_CHALLENGE_EXPIRED",
];
/// The prefixes whose fetched request refusals all read alike.
const FETCHED: [&str; 7] = [
    "REPLAY_",
    "SEARCH_",
    "SCHEDULE_",
    "SLOT_",
    "SERIES_",
    "EPISODE_",
    "CHALLENGE_",
];
/// A fetched request's refusal (the page's `boundedReply`), after its prefix.
const FETCH_REFUSALS: [&str; 13] = [
    "RESPONSE",
    "TIMEOUT",
    "TRANSPORT",
    "REDIRECT",
    "HTTP_401",
    "HTTP_403",
    "HTTP_404",
    "HTTP_410",
    "HTTP_429",
    "HTTP_3XX",
    "HTTP_4XX",
    "HTTP_5XX",
    "HTTP_OTHER",
];

fn closed_failure(failure: &str) -> bool {
    FAILURES.contains(&failure)
        || FETCHED.iter().any(|prefix| {
            failure
                .strip_prefix(prefix)
                .is_some_and(|rest| FETCH_REFUSALS.contains(&rest))
        })
}

/// The operation's result for the page's refusal `failure` (`GUEST_` and
/// the failure), or `None` when the page may not refuse this operation that
/// way: a failure outside the closed set, or one of another operation's
/// requests.
#[export]
pub fn abema_metadata_refusal(
    operation: AbemaMetadataOperation,
    failure: String,
) -> Option<String> {
    let starts = |prefix: &str| failure.starts_with(prefix);
    let none_of = |prefixes: &[&str]| !prefixes.iter().any(|prefix| starts(prefix));
    let device = matches!(
        operation,
        Operation::VerifyDeviceAuthorization
            | Operation::ObserveDeviceToken
            | Operation::PrepareAccountLink
    );
    let admitted = closed_failure(&failure)
        && (!starts("CHALLENGE_") || device)
        && (!starts("TOKEN_") || operation == Operation::ObserveDeviceToken)
        && (!starts("SLOT_") || operation == Operation::FetchSlot)
        && (!starts("SCHEDULE_") || operation == Operation::FetchSchedule)
        && (!starts("SEARCH_") || operation == Operation::FetchSearch)
        && (!starts("REPLAY_") || operation == Operation::FetchReplayLengths)
        && (operation != Operation::FetchReplayLengths
            || none_of(&[
                "EPISODE_",
                "SERIES_",
                "SLOT_",
                "SCHEDULE_",
                "SEARCH_",
                "PROFILE_",
            ]))
        && (operation != Operation::FetchSearch
            || none_of(&["EPISODE_", "SERIES_", "SLOT_", "SCHEDULE_", "PROFILE_"]))
        && (operation != Operation::FetchSchedule || none_of(&["EPISODE_", "SERIES_", "PROFILE_"]))
        && (operation != Operation::FetchSlot || none_of(&["EPISODE_", "SERIES_", "PROFILE_"]));
    admitted.then(|| format!("GUEST_{failure}"))
}

fn url(request: AbemaRequest) -> String {
    request::abema_request_url(request).expect("fixed requests build")
}

fn episode_url(id: &str) -> Option<String> {
    valid_id(id, 128).then(|| {
        url(AbemaRequest::Program {
            episode_id: id.to_owned(),
        })
    })
}

fn slot_url(slot: &AbemaMetadataSlot) -> Option<String> {
    (valid_id(&slot.channel_id, 64) && valid_id(&slot.slot_id, 64)).then(|| {
        url(AbemaRequest::Slot {
            slot_id: slot.slot_id.clone(),
        })
    })
}

fn search_url(search: &AbemaMetadataSearch) -> Option<String> {
    request::abema_request_url(AbemaRequest::Search {
        query: search.query.clone(),
        module_id: search.module_id.clone(),
        offset: search.offset,
    })
}

/// Android's `boundAbemaSeriesChild`: a season or group ID under its series.
fn bound_child(series_id: &str, id: &str) -> bool {
    valid_id(id, 128) && id.len() > series_id.len() + 1 && id.starts_with(&format!("{series_id}_"))
}

fn viewing_types_valid(types: &[i32]) -> bool {
    (1..=4).contains(&types.len())
        && types.iter().all(|kind| (1..=99).contains(kind))
        && types.iter().collect::<HashSet<_>>().len() == types.len()
}

/// Android's `AbemaSeriesPageRequest` checks.
fn series_valid(series: &AbemaMetadataSeries) -> bool {
    let child = |id: &Option<String>| {
        id.as_deref()
            .is_none_or(|id| bound_child(&series.series_id, id))
    };
    valid_id(&series.series_id, 128)
        && child(&series.season_id)
        && child(&series.group_id)
        && series.viewing_types.as_deref().is_none_or(|types| {
            viewing_types_valid(types) && series.season_id.is_some() && series.group_id.is_some()
        })
        && (0..=9980).contains(&series.offset)
        && series.offset % 20 == 0
        && (series.offset == 0 || series.viewing_types.is_some())
}

/// Android's `validResource` and the admission's own checks: the operation's
/// one resource and no other, and a saved account only for discovery.
fn scope_valid(scope: &AbemaMetadataScope) -> bool {
    let operation = scope.operation;
    let only = |present: bool, wanted: Operation| present == (operation == wanted);
    only(scope.replay.is_some(), Operation::FetchReplayLengths)
        && only(scope.search.is_some(), Operation::FetchSearch)
        && only(scope.slot.is_some(), Operation::FetchSlot)
        && only(scope.series.is_some(), Operation::FetchSeries)
        && match &scope.episode_id {
            None => operation != Operation::FetchEpisode,
            Some(id) => {
                valid_id(id, 128) && (operation == Operation::FetchEpisode || id == VERIFY_EPISODE)
            }
        }
        && scope.series.as_ref().is_none_or(series_valid)
        && scope
            .slot
            .as_ref()
            .is_none_or(|slot| slot_url(slot).is_some())
        && scope
            .search
            .as_ref()
            .is_none_or(|search| search_url(search).is_some())
        && scope.replay.as_deref().is_none_or(|slots| {
            !slots.is_empty()
                && slots.iter().all(|slot| slot_url(slot).is_some())
                && slots.iter().collect::<HashSet<_>>().len() == slots.len()
        })
        && (!scope.account_bound || discovery(operation))
}

/// The page's Content Security Policy for `scope`: only the guest login and
/// the operation's own requests may connect; a saved account drops the guest
/// login. CSP ignores queries and cannot express the CDN family, so the
/// request check stays the exact gate. `None` for an invalid scope.
#[export]
pub fn abema_metadata_csp(scope: AbemaMetadataScope) -> Option<String> {
    if !scope_valid(&scope) {
        return None;
    }
    let guest = url(AbemaRequest::Guest);
    let users = format!("{API}/v1/users/");
    let challenge = url(AbemaRequest::DeviceAuthorization);
    let mut sources = if scope.account_bound {
        Vec::new()
    } else {
        vec![guest]
    };
    match scope.operation {
        Operation::GuestOnly => {}
        Operation::VerifyProfile | Operation::PrepareAccountValidation => sources.push(users),
        Operation::VerifyEpisode | Operation::FetchEpisode => {
            sources.push(episode_url(
                scope.episode_id.as_deref().unwrap_or(VERIFY_EPISODE),
            )?);
        }
        Operation::FetchSeries => {
            let series = scope.series.as_ref()?;
            if series.viewing_types.is_none() {
                let structure = url(AbemaRequest::SeriesStructure {
                    series_id: series.series_id.clone(),
                });
                sources.push(structure.split('?').next().unwrap_or_default().to_owned());
            }
            let group = series
                .group_id
                .as_ref()
                .map_or(String::new(), |group| format!("{group}/"));
            sources.push(format!("{API}/v1/contentlist/episodeGroups/{group}"));
        }
        Operation::FetchSlot => sources.push(slot_url(scope.slot.as_ref()?)?),
        Operation::FetchSchedule => sources.push(url(AbemaRequest::Timetable)),
        Operation::FetchSearch => sources.push(search_url(scope.search.as_ref()?)?),
        Operation::FetchReplayLengths => {
            sources.push(format!("{API}/v1/media/token"));
            sources.push(format!("{API}/v1/media/slots/"));
            sources.push(CDN_SOURCES.to_owned());
        }
        Operation::VerifyDeviceAuthorization | Operation::PrepareAccountLink => {
            sources.push(users);
            sources.push(challenge);
        }
        Operation::ObserveDeviceToken => {
            sources.push(users);
            sources.push(challenge);
            sources.push(url(AbemaRequest::DeviceToken));
        }
    }
    Some(format!(
        "default-src 'none'; script-src 'self'; connect-src {}; img-src 'none'; media-src 'none'; \
         frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'; \
         form-action 'none'; frame-ancestors 'none'",
        sources.join(" ")
    ))
}

/// The purpose of the route lease that carries every request of one read:
/// its page's and the public bundles' (Android's
/// `AndroidAbemaMetadataRuntime`). The schedule and a search use a series
/// page's hosts.
#[export]
pub fn abema_metadata_route_purpose(operation: AbemaMetadataOperation) -> RouteHostPurpose {
    match operation {
        Operation::GuestOnly => RouteHostPurpose::AbemaGuest,
        Operation::VerifyProfile | Operation::PrepareAccountValidation => {
            RouteHostPurpose::AbemaGuestProfile
        }
        Operation::VerifyDeviceAuthorization | Operation::PrepareAccountLink => {
            RouteHostPurpose::AbemaGuestDeviceAuthorization
        }
        Operation::ObserveDeviceToken => RouteHostPurpose::AbemaGuestDeviceTokenObservation,
        Operation::VerifyEpisode | Operation::FetchEpisode => RouteHostPurpose::AbemaGuestEpisode,
        Operation::FetchSeries | Operation::FetchSchedule | Operation::FetchSearch => {
            RouteHostPurpose::AbemaGuestSeries
        }
        Operation::FetchSlot => RouteHostPurpose::AbemaGuestSlot,
        Operation::FetchReplayLengths => RouteHostPurpose::AbemaGuestReplayLength,
    }
}

/// An ABEMA page's `policy` ([`abema_metadata_csp`],
/// [`crate::abema_bootstrap_csp`]) for a host that runs the page's scripts
/// in it itself and cannot see what the page loads: the page may load no
/// script at all, not even from its own origin, which is the provider's.
/// `None` for a policy that does not name the page's own files once.
#[export]
pub fn abema_injected_scripts_csp(policy: String) -> Option<String> {
    const OWN: &str = "; script-src 'self'; ";
    (policy.matches("script-src").count() == 1 && policy.contains(OWN))
        .then(|| policy.replace(OWN, "; script-src 'none'; "))
}

/// What one request the page makes is.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaMetadataRequestKind {
    /// The page's own document (the main frame).
    Page,
    /// One of the page's scripts.
    Asset,
    /// The guest login.
    Guest,
    /// The device authorization challenge.
    DeviceAuthorization,
    /// The device authorization's token.
    DeviceToken,
    /// The guest's own profile.
    Profile,
    /// The scope's program.
    Episode,
    /// The scope's slot.
    Slot,
    /// The scope's search.
    Search,
    /// The timetable.
    Schedule,
    /// The scope series' structure.
    SeriesStructure,
    /// A group's sections under the scope's series.
    SeriesSections,
    /// A group's contents page under the scope's series.
    SeriesContents,
    /// A replay-length run's media token.
    ReplayToken,
    /// A replay slot's answer.
    ReplaySlot,
    /// A replay slot's catch-up manifest.
    ReplayManifest,
}

use AbemaMetadataRequestKind as Kind;

/// One admitted request: what it is, and whether it goes to the provider
/// (the host serves the page and its scripts itself).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaMetadataRequest {
    pub kind: AbemaMetadataRequestKind,
    pub provider: bool,
}

/// A series request with the group and season it names.
#[derive(Debug, Clone, PartialEq, Eq)]
struct SeriesStep {
    kind: Kind,
    group: Option<String>,
    season: Option<String>,
}

/// A request read against the scope, before its method is checked.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Read {
    Plain(Kind),
    Series(SeriesStep),
    Replay(Kind, usize),
}

impl Read {
    fn kind(&self) -> Kind {
        match self {
            Read::Plain(kind) | Read::Replay(kind, _) => *kind,
            Read::Series(step) => step.kind,
        }
    }
}

/// Android's `seriesStep`: the series structure (first page only), or the
/// sections or a contents page of a group under the scope's series and of
/// its season and group when the scope names them, each exactly as the
/// request builds it.
fn series_step(url: &str, series: &AbemaMetadataSeries) -> Option<SeriesStep> {
    let parsed = request::parsed(url)?;
    if request::abema_request_url(parsed.clone()).as_deref() != Some(url) {
        return None;
    }
    let first = series.viewing_types.is_none();
    let bound = |group: &String, season: &String| {
        bound_child(&series.series_id, group)
            && bound_child(&series.series_id, season)
            && series
                .group_id
                .as_ref()
                .is_none_or(|wanted| wanted == group)
            && series
                .season_id
                .as_ref()
                .is_none_or(|wanted| wanted == season)
    };
    let step = |kind, group: String, season: String| SeriesStep {
        kind,
        group: Some(group),
        season: Some(season),
    };
    match parsed {
        AbemaRequest::SeriesStructure { series_id } => (first && series_id == series.series_id)
            .then_some(SeriesStep {
                kind: Kind::SeriesStructure,
                group: None,
                season: None,
            }),
        AbemaRequest::SeriesSections {
            group_id,
            season_id,
        } => (first && bound(&group_id, &season_id))
            .then(|| step(Kind::SeriesSections, group_id, season_id)),
        AbemaRequest::SeriesContents {
            group_id,
            season_id,
            newest,
            offset,
            viewing_types,
        } => (bound(&group_id, &season_id)
            && newest == series.newest
            && offset == series.offset
            && series
                .viewing_types
                .as_ref()
                .is_none_or(|wanted| *wanted == viewing_types))
        .then(|| step(Kind::SeriesContents, group_id, season_id)),
        _ => None,
    }
}

/// Android's `replayStep`: the media token, exactly one requested slot's
/// answer, or exactly one requested slot's catch-up manifest by playback's
/// own source rules.
fn replay_step(url: &str, slots: &[AbemaMetadataSlot]) -> Option<(Kind, usize)> {
    if request::abema_request_operation(url.to_owned()) == Some(AbemaRequestOperation::MediaToken) {
        return Some((Kind::ReplayToken, 0));
    }
    let single = |matches: &dyn Fn(&AbemaMetadataSlot) -> bool| {
        let found: Vec<usize> = (0..slots.len()).filter(|at| matches(&slots[*at])).collect();
        (found.len() == 1).then(|| found[0])
    };
    if url.starts_with(&format!("{API}/")) {
        return single(&|slot| slot_url(slot).as_deref() == Some(url))
            .map(|at| (Kind::ReplaySlot, at));
    }
    single(&|slot| {
        abema_media_source_verdict(
            url.to_owned(),
            AbemaMediaSource::Slot {
                channel_id: slot.channel_id.clone(),
                slot_id: slot.slot_id.clone(),
            },
            None,
        ) == AbemaMediaUrlVerdict::Allowed
    })
    .map(|at| (Kind::ReplayManifest, at))
}

fn profile(url: &str) -> bool {
    request::abema_request_operation(url.to_owned()) == Some(AbemaRequestOperation::Profile)
}

/// Android's `allows`: what `url` is when the scope's page may request it
/// with `method`. Provider requests other than the guest chain are
/// `GET` or their `OPTIONS` preflight (a manifest has none); the page and its
/// scripts are `GET`; the guest login, challenge and token are `POST`.
fn read(scope: &AbemaMetadataScope, url: &str, main_frame: bool, method: &str) -> Option<Read> {
    if !scope_valid(scope) {
        return None;
    }
    let operation = scope.operation;
    let fetched = || matches!(method, "GET" | "OPTIONS").then_some(());
    if !main_frame {
        if let Some(slots) = scope
            .replay
            .as_deref()
            .filter(|_| operation == Operation::FetchReplayLengths)
            && let Some((kind, at)) = replay_step(url, slots)
        {
            let allowed = method == "GET" || method == "OPTIONS" && kind != Kind::ReplayManifest;
            return allowed.then_some(Read::Replay(kind, at));
        }
        if operation == Operation::FetchSearch
            && scope.search.as_ref().and_then(search_url).as_deref() == Some(url)
        {
            return fetched().map(|()| Read::Plain(Kind::Search));
        }
        if operation == Operation::FetchSchedule && url == self::url(AbemaRequest::Timetable) {
            return fetched().map(|()| Read::Plain(Kind::Schedule));
        }
        if operation == Operation::FetchSlot
            && scope.slot.as_ref().and_then(slot_url).as_deref() == Some(url)
        {
            return fetched().map(|()| Read::Plain(Kind::Slot));
        }
        if operation == Operation::FetchSeries
            && let Some(step) = scope
                .series
                .as_ref()
                .and_then(|series| series_step(url, series))
        {
            return fetched().map(|()| Read::Series(step));
        }
        let profiled = matches!(
            operation,
            Operation::VerifyProfile
                | Operation::VerifyDeviceAuthorization
                | Operation::ObserveDeviceToken
                | Operation::PrepareAccountLink
                | Operation::PrepareAccountValidation
        );
        if profiled && profile(url) {
            return fetched().map(|()| Read::Plain(Kind::Profile));
        }
        let episode = scope.episode_id.as_deref().unwrap_or(VERIFY_EPISODE);
        if matches!(
            operation,
            Operation::VerifyEpisode | Operation::FetchEpisode
        ) && episode_url(episode).as_deref() == Some(url)
        {
            return fetched().map(|()| Read::Plain(Kind::Episode));
        }
    }
    let post = |kind| (method == "POST").then_some(Read::Plain(kind));
    if main_frame {
        return (method == "GET" && url == PAGE).then_some(Read::Plain(Kind::Page));
    }
    if url == self::url(AbemaRequest::Guest) {
        return post(Kind::Guest);
    }
    if url == self::url(AbemaRequest::DeviceAuthorization) {
        let device = matches!(
            operation,
            Operation::VerifyDeviceAuthorization
                | Operation::ObserveDeviceToken
                | Operation::PrepareAccountLink
        );
        return post(Kind::DeviceAuthorization).filter(|_| device);
    }
    if url == self::url(AbemaRequest::DeviceToken) {
        return post(Kind::DeviceToken).filter(|_| operation == Operation::ObserveDeviceToken);
    }
    (method == "GET" && ASSETS.contains(&url)).then_some(Read::Plain(Kind::Asset))
}

/// What `url` is when the scope's page may request it with `method` from
/// its main frame or not, or `None` when the request is refused (Android's
/// `AbemaMetadataRuntimePolicy.allows`). This checks one request alone;
/// [`abema_metadata_admit`] also checks its order.
#[export]
pub fn abema_metadata_request(
    scope: AbemaMetadataScope,
    url: String,
    main_frame: bool,
    method: String,
) -> Option<AbemaMetadataRequest> {
    let kind = read(&scope, &url, main_frame, &method)?.kind();
    Some(AbemaMetadataRequest {
        kind,
        provider: !matches!(kind, Kind::Page | Kind::Asset),
    })
}

/// A preflight's CORS fields, each `None` when absent or repeated.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaMetadataPreflight {
    pub origin: Option<String>,
    pub request_method: Option<String>,
    pub request_headers: Option<String>,
}

/// A series step as the admission keeps it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaMetadataSeriesPosition {
    pub kind: AbemaMetadataRequestKind,
    pub group_id: Option<String>,
    pub season_id: Option<String>,
}

/// Where one run's requests have reached. `bound_url` is the one provider
/// URL the current step reads (the guest's profile among them): never log
/// or store it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaMetadataAdmissionState {
    pub guest: bool,
    pub fetched: bool,
    pub preflighted: bool,
    pub challenge: bool,
    pub token: bool,
    pub bound_url: Option<String>,
    pub series: Option<AbemaMetadataSeriesPosition>,
    pub replay_token_preflight: bool,
    pub replay_token: bool,
    pub replay_preflights: Vec<i32>,
    pub replay_slots: Vec<i32>,
    pub replay_manifests: Vec<i32>,
}

/// One request's admission and the state after it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaMetadataAdmission {
    pub admitted: bool,
    pub state: AbemaMetadataAdmissionState,
}

/// The state before a run's first request, or `None` for an invalid scope.
/// A saved account's run starts signed in.
#[export]
pub fn abema_metadata_admission_start(
    scope: AbemaMetadataScope,
) -> Option<AbemaMetadataAdmissionState> {
    scope_valid(&scope).then_some(AbemaMetadataAdmissionState {
        guest: scope.account_bound,
        fetched: false,
        preflighted: false,
        challenge: false,
        token: false,
        bound_url: None,
        series: None,
        replay_token_preflight: false,
        replay_token: false,
        replay_preflights: Vec::new(),
        replay_slots: Vec::new(),
        replay_manifests: Vec::new(),
    })
}

/// A `GET`, or a preflight from the page's origin for a `GET` carrying only
/// the authorization header.
fn preflight_valid(method: &str, preflight: &AbemaMetadataPreflight) -> bool {
    method != "OPTIONS"
        || preflight.origin.as_deref() == Some(CORS_ORIGIN)
            && preflight.request_method.as_deref() == Some("GET")
            && preflight.request_headers.as_deref().is_some_and(|headers| {
                headers.trim_matches(text::kotlin_space).to_lowercase() == "authorization"
            })
}

/// One provider URL per step: at most one preflight before its one `GET`.
fn preflight_or_get(
    state: &mut AbemaMetadataAdmissionState,
    url: &str,
    method: &str,
    preflight: &AbemaMetadataPreflight,
) -> bool {
    if state.bound_url.as_deref().is_some_and(|bound| bound != url) {
        return false;
    }
    if method == "OPTIONS" {
        if state.preflighted || state.fetched || !preflight_valid(method, preflight) {
            return false;
        }
        state.preflighted = true;
    } else {
        if state.fetched {
            return false;
        }
        state.fetched = true;
    }
    state.bound_url = Some(url.to_owned());
    true
}

fn series_order(series: &AbemaMetadataSeries) -> &'static [Kind] {
    if series.viewing_types.is_none() {
        &[
            Kind::SeriesStructure,
            Kind::SeriesSections,
            Kind::SeriesContents,
        ]
    } else {
        &[Kind::SeriesContents]
    }
}

/// Insert into an index set, answering whether it was new.
fn insert(set: &mut Vec<i32>, at: i32) -> bool {
    let new = !set.contains(&at);
    if new {
        set.push(at);
    }
    new
}

fn admit(
    scope: &AbemaMetadataScope,
    state: &mut AbemaMetadataAdmissionState,
    url: &str,
    main_frame: bool,
    method: &str,
    preflight: &AbemaMetadataPreflight,
) -> bool {
    let Some(read) = read(scope, url, main_frame, method) else {
        return false;
    };
    match read {
        Read::Replay(kind, at) => {
            if !state.guest || !preflight_valid(method, preflight) {
                return false;
            }
            let at = at as i32;
            let options = method == "OPTIONS";
            match kind {
                Kind::ReplayToken if options => {
                    if state.replay_token {
                        return false;
                    }
                    let first = !state.replay_token_preflight;
                    state.replay_token_preflight = true;
                    first
                }
                Kind::ReplayToken => !std::mem::replace(&mut state.replay_token, true),
                Kind::ReplaySlot => {
                    state.replay_token
                        && !state.replay_manifests.contains(&at)
                        && if options {
                            !state.replay_slots.contains(&at)
                                && insert(&mut state.replay_preflights, at)
                        } else {
                            insert(&mut state.replay_slots, at)
                        }
                }
                _ => {
                    method == "GET"
                        && state.replay_slots.contains(&at)
                        && insert(&mut state.replay_manifests, at)
                }
            }
        }
        Read::Plain(Kind::Guest) => {
            if scope.account_bound || state.guest {
                return false;
            }
            state.guest = true;
            true
        }
        Read::Plain(Kind::DeviceAuthorization) => {
            if !state.guest || !state.fetched || state.bound_url.is_none() || state.challenge {
                return false;
            }
            state.challenge = true;
            true
        }
        Read::Plain(Kind::DeviceToken) => {
            if !state.guest
                || !state.fetched
                || state.bound_url.is_none()
                || !state.challenge
                || state.token
            {
                return false;
            }
            state.token = true;
            true
        }
        Read::Series(step) => {
            let order = series_order(scope.series.as_ref().expect("a series read has a series"));
            let position = |kind| order.iter().position(|each| *each == kind);
            let Some(at) = position(step.kind) else {
                return false;
            };
            if !state.guest {
                return false;
            }
            let current = state.series.clone();
            let current_at = current.as_ref().and_then(|current| position(current.kind));
            if current.is_none() || Some(at) != current_at {
                // Advance only after the previous URL's GET; contents must
                // name the sections' group and season.
                let next = current_at.map_or(0, |current| current + 1);
                if at != next
                    || current.is_some() && !state.fetched
                    || current.as_ref().is_some_and(|current| {
                        current.kind == Kind::SeriesSections
                            && (step.group != current.group_id || step.season != current.season_id)
                    })
                {
                    return false;
                }
                // Check the request before advancing, so a refused one leaves
                // the chain where it was.
                if !preflight_valid(method, preflight) {
                    return false;
                }
                state.series = Some(AbemaMetadataSeriesPosition {
                    kind: step.kind,
                    group_id: step.group,
                    season_id: step.season,
                });
                state.bound_url = None;
                state.preflighted = false;
                state.fetched = false;
            }
            preflight_or_get(state, url, method, preflight)
        }
        Read::Plain(Kind::Profile | Kind::Episode | Kind::Slot | Kind::Search | Kind::Schedule) => {
            state.guest && preflight_or_get(state, url, method, preflight)
        }
        Read::Plain(_) => true,
    }
}

/// Whether the scope's page may make this request now, and the state after
/// it (Android's `AbemaMetadataRequestAdmission.admit`). Beyond
/// [`abema_metadata_request`]: one guest login, unless an account is bound;
/// every provider request after it; each provider URL at most one preflight
/// then one `GET`, and only the guest's own profile once read; the challenge
/// after the profile and the token after the challenge, once each; a
/// series' structure, sections and contents in that order, the contents
/// naming the sections' group and season; a replay run's token first, then
/// each slot's answer before its manifest, once each.
#[export]
pub fn abema_metadata_admit(
    scope: AbemaMetadataScope,
    state: AbemaMetadataAdmissionState,
    url: String,
    main_frame: bool,
    method: String,
    preflight: AbemaMetadataPreflight,
) -> AbemaMetadataAdmission {
    let mut state = state;
    let admitted = admit(&scope, &mut state, &url, main_frame, &method, &preflight);
    AbemaMetadataAdmission { admitted, state }
}
