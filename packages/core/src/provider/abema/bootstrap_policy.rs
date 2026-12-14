//! Android's native bootstrap page (`native-bootstrap.js`, #1374): the run
//! it prepares, the requests it may send, its content security policy, the
//! URLs the host hands it and the closed categories a refused request is
//! reported with. Android's `AbemaNativeBootstrapPolicy.kt` held these rules.

use crate::export;

use super::bootstrap::AbemaBootstrapReadError;
use super::media::{AbemaLicenseBinding, abema_license_allowed, canonical_form};
use super::request::{
    APP_VERSION, AbemaRequest, AbemaRequestOperation, abema_request_operation, abema_request_url,
    form_encode,
};
use super::valid_id;

const PAGE: &str = "https://abema.tv/_tachiai/native/index.html";
/// The page's own files, served by the host.
const NATIVE_FILES: [&str; 6] = [
    "https://abema.tv/_tachiai/native/control.js",
    "https://abema.tv/_tachiai/native/support.js",
    "https://abema.tv/_tachiai/native/bundle.js",
    "https://abema.tv/_tachiai/native/legacy.js",
    "https://abema.tv/_tachiai/native/utilities.js",
    "https://abema.tv/_tachiai/native/initialize.js",
];
/// The historical fixed sample's episode and channel, and its program.
pub(super) const SAMPLE_EPISODE: &str = "394-72_s10_p8529";
const SAMPLE_CHANNEL: &str = "abema-news";
const SAMPLE_PROGRAM: &str = "https://api.abema.io/v1/video/programs/394-72_s10_p8529";
const MODERN_CHANNELS: &str = "https://api.p-c3-e.abema-tv.com/v1/channels";
const DEVICE_TYPE: &str = "https://api.p-c3-e.abema-tv.com/v1/media/deviceTypeId";
const LICENSE: &str = "https://license.p-c3-e.abema-tv.com/abematv-dash";
const GATEWAY_HOST: &str = "streaming-api-cf.p-c2-x.abema-tv.com";
const GATEWAY_PATH: &str = "/v1/playbackResources/";
/// The longest URL any rule reads, and the longest query the modern
/// context's requests carry.
const MAX_URL: usize = 4096;
const MAX_QUERY: usize = 3072;
/// A query name: a letter, then up to 32 letters or digits.
const MAX_NAME: usize = 33;
/// The longest device type ID and operating system version.
const DEVICE_TYPE_ID: usize = 256;
const OS_VERSION: usize = 64;

const CSP: &str = "default-src 'none'; script-src 'self'; \
connect-src https://abema.tv/api/auth/login/guest https://api.p-c3-e.abema-tv.com/v1/media/token \
https://api.abema.io/v1/channels https://api.abema.io/v1/video/programs/394-72_s10_p8529 \
https://streaming-api-cf.p-c2-x.abema-tv.com/v1/playbackResources/ https://license.p-c3-e.abema-tv.com/abematv-dash; \
img-src 'none'; media-src 'none'; frame-src 'none'; worker-src 'none'; \
object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/// The historical fixed sample a bootstrap run plays when it names no
/// configured episode or channel (#1554).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaSampleIds {
    pub episode_id: String,
    pub channel_id: String,
}

/// The historical fixed sample: episode `394-72_s10_p8529` and channel
/// `abema-news`.
#[export]
pub fn abema_sample_ids() -> AbemaSampleIds {
    AbemaSampleIds {
        episode_id: SAMPLE_EPISODE.to_owned(),
        channel_id: SAMPLE_CHANNEL.to_owned(),
    }
}

/// How long Android's cached playback waits on its bootstrap page and how
/// often it looks (#1554). The page's own requests have
/// [`crate::abema_request_limits`]; the saved account's acquisition has
/// [`crate::abema_account_limits`]' `check_ms`.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaPreparationLimits {
    /// From the start of preparation until the page's source is ready for
    /// the native player, in milliseconds; later, preparation has timed
    /// out.
    pub readiness_ms: i64,
    /// One read of the page's selected source and its binding, in
    /// milliseconds.
    pub source_selection_ms: i64,
    /// How often a waiting host asks the page for its state, in
    /// milliseconds.
    pub helper_poll_ms: i64,
    /// How often a playing slot's account, Premium and Chase authority are
    /// checked again, in milliseconds.
    pub account_monitor_ms: i64,
    /// The page's source projection (binding, availability and timeline),
    /// in UTF-16 units as the host receives it.
    pub projection_units: i32,
}

/// How long Android's cached playback waits on its bootstrap page: 45 s to
/// be ready and 10 s for one source read, asking every 100 ms; a playing
/// slot's account is checked every 200 ms; the source projection is at
/// most 24,000 units.
#[export]
pub fn abema_preparation_limits() -> AbemaPreparationLimits {
    AbemaPreparationLimits {
        readiness_ms: 45_000,
        source_selection_ms: 10_000,
        helper_poll_ms: 100,
        account_monitor_ms: 200,
        projection_units: 24_000,
    }
}

/// The bootstrap page's address. Nothing is loaded from it: the host gives
/// the page its content.
#[export]
pub fn abema_bootstrap_page_url() -> String {
    PAGE.to_owned()
}

/// Whether an episode prepared at `prepared_at_ms` may still play
/// (Android's `AbemaPlaybackAvailability`): before its free window ends, and
/// not once the wall clock went back behind the preparation, which could
/// hide that end.
#[export]
pub fn abema_free_window_open(expires_at_ms: i64, prepared_at_ms: i64, now_ms: i64) -> bool {
    now_ms > 0 && now_ms >= prepared_at_ms && now_ms < expires_at_ms
}

/// The provider web app version the page reports as its client and the
/// media token names.
#[export]
pub fn abema_app_version() -> String {
    APP_VERSION.to_owned()
}

/// An ABEMA identity: a configured one the app plays, or a series listing's.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaIdentityKind {
    /// An episode: `[A-Za-z0-9][A-Za-z0-9_-]*`, at most 128 characters.
    Episode,
    /// A channel: the same characters, at most 64.
    Channel,
    /// A broadcast slot, `channel/slot`: two channel identities.
    Slot,
    /// A series, or a season or episode group under it: the episode
    /// grammar (Android's `validAbemaSeriesId`).
    Series,
}

/// Whether `id` is an identity of `kind` (the catalog and import grammar:
/// an exact identity, never a URL or a recurring collection).
#[export]
pub fn abema_identity_valid(kind: AbemaIdentityKind, id: String) -> bool {
    identity_valid(kind, &id)
}

fn identity_valid(kind: AbemaIdentityKind, id: &str) -> bool {
    match kind {
        AbemaIdentityKind::Episode | AbemaIdentityKind::Series => valid_id(id, 128),
        AbemaIdentityKind::Channel => valid_id(id, 64),
        AbemaIdentityKind::Slot => id
            .split_once('/')
            .is_some_and(|(channel, slot)| valid_id(channel, 64) && valid_id(slot, 64)),
    }
}

/// What one bootstrap run prepares: at most one of a configured episode,
/// channel or slot (`channel/slot`), or none for the historical sample.
/// `modern` is the modern channel context (a channel, or a continuous
/// slot's live channel); `continuous` plays an airing slot's live channel.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaBootstrapRun {
    pub episode_id: Option<String>,
    pub channel_id: Option<String>,
    pub slot_identity: Option<String>,
    pub modern: bool,
    pub continuous: bool,
}

/// The run's slot as `(channel, slot)`, when it is one.
fn slot_parts(run: &AbemaBootstrapRun) -> Option<(&str, &str)> {
    run.slot_identity.as_deref()?.split_once('/')
}

fn run_valid(run: &AbemaBootstrapRun) -> bool {
    let named = [&run.episode_id, &run.channel_id, &run.slot_identity]
        .iter()
        .filter(|id| id.is_some())
        .count();
    let modern_fits = !run.modern
        || if run.continuous {
            run.slot_identity.is_some()
        } else {
            run.channel_id.is_some()
        };
    named <= 1
        && (!run.continuous || run.slot_identity.is_some())
        && modern_fits
        && run
            .episode_id
            .as_deref()
            .is_none_or(|id| identity_valid(AbemaIdentityKind::Episode, id))
        && run
            .channel_id
            .as_deref()
            .is_none_or(|id| identity_valid(AbemaIdentityKind::Channel, id))
        && run
            .slot_identity
            .as_deref()
            .is_none_or(|id| identity_valid(AbemaIdentityKind::Slot, id))
}

fn url(request: AbemaRequest) -> String {
    abema_request_url(request).unwrap_or_default()
}

fn region_checks() -> String {
    [true, false]
        .map(|global| url(AbemaRequest::RegionCheck { global }))
        .join(" ")
}

/// The page's content security policy for `run`, or `None` for a run that
/// names more than one source, an invalid identity, or a modern or
/// continuous run without its source. Only the run's own requests are
/// listed (a slot's without its query, which the policy ignores).
#[export]
pub fn abema_bootstrap_csp(run: AbemaBootstrapRun) -> Option<String> {
    if !run_valid(&run) {
        return None;
    }
    let region = format!("{} {} ", url(AbemaRequest::RegionPage), region_checks());
    let modern_sources = "https://api.p-c3-e.abema-tv.com/v1/channels \
https://api.p-c3-e.abema-tv.com/v1/media/deviceTypeId";
    if let Some((_, slot_id)) = slot_parts(&run) {
        let slot = url(AbemaRequest::Slot {
            slot_id: slot_id.to_owned(),
        });
        let channels = if !run.continuous {
            String::new()
        } else if run.modern {
            format!("{modern_sources} ")
        } else {
            "https://api.abema.io/v1/channels ".to_owned()
        };
        let policy = CSP
            .replace("https://api.abema.io/v1/channels ", &channels)
            .replace(SAMPLE_PROGRAM, slot.split('?').next().unwrap_or_default())
            .replace(
                "https://streaming-api-cf.p-c2-x.abema-tv.com/v1/playbackResources/ ",
                &region,
            );
        return Some(if run.modern {
            policy.replace("https://abema.tv/api/auth/login/guest ", "")
        } else {
            policy
        });
    }
    if run.channel_id.is_some() {
        let policy = CSP.replace(&format!("{SAMPLE_PROGRAM} "), "").replace(
            "https://streaming-api-cf.p-c2-x.abema-tv.com/v1/playbackResources/ ",
            if run.modern { &region } else { "" },
        );
        return Some(if run.modern {
            policy
                .replace("https://api.abema.io/v1/channels", modern_sources)
                .replace("https://abema.tv/api/auth/login/guest ", "")
                .replace(" https://license.p-c3-e.abema-tv.com/abematv-dash", "")
        } else {
            policy
        });
    }
    let Some(episode_id) = &run.episode_id else {
        return Some(CSP.to_owned());
    };
    Some(
        CSP.replace("https://api.abema.io/v1/channels ", "")
            .replace(
                SAMPLE_PROGRAM,
                &url(AbemaRequest::Program {
                    episode_id: episode_id.clone(),
                }),
            ),
    )
}

/// A query in the modern context's form: 1 to 3,072 characters of
/// `name=value` pairs, each name a letter then up to 32 letters or digits,
/// unique, each value written as `URLSearchParams` (Java's `URLEncoder`)
/// writes its decoding. `None` for anything else; no query is empty.
fn modern_query(query: Option<&str>) -> Option<Vec<(&str, String)>> {
    let Some(raw) = query else {
        return Some(Vec::new());
    };
    if !(1..=MAX_QUERY).contains(&raw.len()) {
        return None;
    }
    let mut result: Vec<(&str, String)> = Vec::new();
    for pair in raw.split('&') {
        let (key, value) = pair.split_once('=')?;
        let name_fine = (1..=MAX_NAME).contains(&key.len())
            && key.as_bytes()[0].is_ascii_alphabetic()
            && key.bytes().all(|byte| byte.is_ascii_alphanumeric());
        if !name_fine || value.contains('=') || result.iter().any(|(seen, _)| *seen == key) {
            return None;
        }
        result.push((key, canonical_form(value)?));
    }
    Some(result)
}

fn field<'a>(query: &'a [(&str, String)], name: &str) -> Option<&'a str> {
    query
        .iter()
        .find(|(key, _)| *key == name)
        .map(|(_, value)| value.as_str())
}

/// Whether `value` is a device type ID the page may send: 1 to 256
/// printable ASCII characters other than space.
#[export]
pub fn abema_device_type_id_valid(value: String) -> bool {
    device_type_id(&value)
}

fn device_type_id(value: &str) -> bool {
    (1..=DEVICE_TYPE_ID).contains(&value.len())
        && value.bytes().all(|byte| (0x21..=0x7e).contains(&byte))
}

/// The provider's device type request: exactly `os`, `osVersion` and `drm`
/// in any order, `os` `MacOS`, `Windows` or `unknown`, `drm` `Widevine`,
/// `FairPlay`, `PlayReady` or `unknown`, `osVersion` at most 64 printable
/// ASCII characters.
fn device_type_request(query: Option<&str>) -> bool {
    modern_query(query).is_some_and(|query| {
        let mut keys: Vec<&str> = query.iter().map(|(key, _)| *key).collect();
        keys.sort_unstable();
        keys == ["drm", "os", "osVersion"]
            && field(&query, "os").is_some_and(|os| ["MacOS", "Windows", "unknown"].contains(&os))
            && field(&query, "drm")
                .is_some_and(|drm| ["Widevine", "FairPlay", "PlayReady", "unknown"].contains(&drm))
            && field(&query, "osVersion").is_some_and(|version| {
                version.len() <= OS_VERSION
                    && version.bytes().all(|byte| (0x20..=0x7e).contains(&byte))
            })
    })
}

/// The modern channel list: `division` only `1`, `dtid` a device type ID.
fn modern_channels_request(query: Option<&str>) -> bool {
    modern_query(query).is_some_and(|query| {
        query
            .iter()
            .all(|(key, _)| ["division", "dtid"].contains(key))
            && field(&query, "division").is_none_or(|division| division == "1")
            && field(&query, "dtid").is_none_or(device_type_id)
    })
}

/// The modern context's channel list for the page: with `division=1` when
/// the region names division 1, then the device type ID the provider
/// returned, if any. `None` for an invalid device type ID.
#[export]
pub fn abema_modern_channels_url(division: bool, device_type_id: Option<String>) -> Option<String> {
    let mut query = Vec::new();
    if division {
        query.push("division=1".to_owned());
    }
    if let Some(id) = device_type_id {
        if !self::device_type_id(&id) {
            return None;
        }
        query.push(format!("dtid={}", form_encode(&id)));
    }
    Some(if query.is_empty() {
        MODERN_CHANNELS.to_owned()
    } else {
        format!("{MODERN_CHANNELS}?{}", query.join("&"))
    })
}

/// The program the page reads: the configured episode's, or the historical
/// sample's without one. `None` for an invalid episode ID.
#[export]
pub fn abema_bootstrap_program_url(episode_id: Option<String>) -> Option<String> {
    match episode_id {
        None => Some(SAMPLE_PROGRAM.to_owned()),
        Some(episode_id) => abema_request_url(AbemaRequest::Program { episode_id }),
    }
}

/// What a legacy ClearKey license names: a live channel, or a slot's
/// catch-up or Chase.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum AbemaLicenseContent {
    Channel { channel_id: String },
    Slot { slot_id: String },
}

/// The legacy ClearKey license URL for `content` with the run's media
/// token: `t`, `cid` and `ct`, as the provider's legacy DASH wrapper names
/// them. `None` for an invalid identity or token.
#[export]
pub fn abema_license_url(content: AbemaLicenseContent, media_token: String) -> Option<String> {
    let (kind, id) = match &content {
        AbemaLicenseContent::Channel { channel_id } => ("channel", channel_id),
        AbemaLicenseContent::Slot { slot_id } => ("slot", slot_id),
    };
    let token_fine = (1..=8192).contains(&media_token.len())
        && media_token
            .bytes()
            .all(|byte| (0x21..=0x7e).contains(&byte));
    (valid_id(id, 64) && token_fine).then(|| {
        format!(
            "{LICENSE}?t={}&cid={id}&ct={kind}",
            form_encode(&media_token)
        )
    })
}

/// The URL's query, when the URL starts with exactly `prefix` and then has
/// a query or nothing.
fn query_after<'a>(url: &'a str, prefix: &str) -> Option<Option<&'a str>> {
    let rest = url.strip_prefix(prefix)?;
    if rest.is_empty() {
        Some(None)
    } else {
        rest.strip_prefix('?').map(Some)
    }
}

fn read(method: &str) -> bool {
    ["GET", "OPTIONS"].contains(&method)
}

/// Whether the page of `run` may send `method` to `url`. Only the page
/// itself as the main frame; its own files; the guest login (except in the
/// modern context); the media token's canonical request; in the modern
/// context the provider's device type request and the modern channel list;
/// the run's slot or program; the public channel list or the sample's
/// program; a program's playback resources (replays only); the region page
/// and its checks (slots and the modern context); and the license bound to
/// the run (`abema_license_allowed`). Everything else is refused,
/// including any run that is not valid.
#[export]
pub fn abema_bootstrap_request_allowed(
    url: String,
    main_frame: bool,
    method: String,
    run: AbemaBootstrapRun,
) -> bool {
    if !run_valid(&run) || url.len() > MAX_URL {
        return false;
    }
    let method = method.as_str();
    if main_frame {
        return method == "GET" && url == PAGE;
    }
    if NATIVE_FILES.contains(&url.as_str()) {
        return method == "GET";
    }
    let slot = slot_parts(&run);
    let modern = run.modern;
    let operation = abema_request_operation(url.clone());
    let is = |request: AbemaRequest| abema_request_url(request).as_deref() == Some(url.as_str());
    let guest = !modern && is(AbemaRequest::Guest) && method == "POST";
    let region_page = (slot.is_some() || modern) && is(AbemaRequest::RegionPage) && method == "GET";
    let token = operation == Some(AbemaRequestOperation::MediaToken) && read(method);
    let device =
        modern && query_after(&url, DEVICE_TYPE).is_some_and(device_type_request) && read(method);
    let modern_channels = modern
        && query_after(&url, MODERN_CHANNELS).is_some_and(modern_channels_request)
        && read(method);
    let slot_request = slot.is_some_and(|(_, slot_id)| {
        is(AbemaRequest::Slot {
            slot_id: slot_id.to_owned(),
        })
    }) && read(method);
    let program = slot.is_none()
        && run.episode_id.as_ref().is_some_and(|episode_id| {
            is(AbemaRequest::Program {
                episode_id: episode_id.clone(),
            })
        })
        && read(method);
    let public = !modern
        && run.episode_id.is_none()
        && (slot.is_none()
            && (is(AbemaRequest::Channels) || run.channel_id.is_none() && url == SAMPLE_PROGRAM)
            || run.continuous && is(AbemaRequest::Channels))
        && read(method);
    let resources = slot.is_none()
        && run.channel_id.is_none()
        && method == "GET"
        && operation == Some(AbemaRequestOperation::PlaybackResources);
    let region_check = (slot.is_some() || modern)
        && method == "GET"
        && operation == Some(AbemaRequestOperation::RegionCheck);
    let binding = match (&slot, &run.channel_id, &run.episode_id) {
        (Some((channel_id, slot_id)), _, _) => AbemaLicenseBinding::Slot {
            channel_id: (*channel_id).to_owned(),
            slot_id: (*slot_id).to_owned(),
            continuous: run.continuous,
        },
        (None, Some(channel_id), _) => AbemaLicenseBinding::Channel {
            channel_id: channel_id.clone(),
            modern,
        },
        (None, None, Some(episode_id)) => AbemaLicenseBinding::Episode {
            episode_id: episode_id.clone(),
        },
        (None, None, None) => AbemaLicenseBinding::Unbound,
    };
    let license = url.starts_with(LICENSE)
        && abema_license_allowed(url.clone(), method.to_owned(), binding, None);
    guest
        || region_page
        || token
        || device
        || modern_channels
        || slot_request
        || program
        || public
        || resources
        || region_check
        || license
}

/// Why a request was refused, by its shape alone: never its host, path,
/// query or content ID.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaBootstrapRefusalCategory {
    /// Not a URL the host could read.
    InvalidUri,
    /// Not `https`, or with a port, user information or fragment.
    Authority,
    /// Over 4,096 characters.
    TooLong,
    /// A percent escape in the path.
    EncodedPath,
    /// A `.` or `..` segment or a repeated `/` in the path.
    PathNormalization,
    /// A navigation of the page's frame.
    MainFrame,
    /// To the playback-resource gateway: a preflight, another method than
    /// `GET`, a query, a resource over 256 characters, with a `/`, outside
    /// ASCII, with a `.` or `~`, or another shape.
    GatewayOptions,
    GatewayMethod,
    GatewayQuery,
    GatewayTooLong,
    GatewaySlash,
    GatewayNonAscii,
    GatewayDotTilde,
    GatewayOtherShape,
    /// Any other request the policy refuses.
    OtherPolicy,
}

/// The closed category a refused request is reported with; `url` is
/// `None` when the host could not read it. A diagnostic only: admission is
/// [`abema_bootstrap_request_allowed`].
#[export]
pub fn abema_bootstrap_refusal_category(
    url: Option<String>,
    main_frame: bool,
    method: String,
) -> AbemaBootstrapRefusalCategory {
    use AbemaBootstrapRefusalCategory as Category;
    let Some(url) = url else {
        return Category::InvalidUri;
    };
    let Some(rest) = url.strip_prefix("https://") else {
        return Category::Authority;
    };
    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(authority_end);
    // A bracketed IPv6 host's colons are not a port.
    let port_part = authority
        .rsplit_once(']')
        .map_or(authority, |(_, rest)| rest);
    if authority.contains('@') || port_part.contains(':') || url.contains('#') {
        return Category::Authority;
    }
    if url.len() > MAX_URL {
        return Category::TooLong;
    }
    let (path, query) = match tail.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (tail, None),
    };
    if path.contains('%') {
        return Category::EncodedPath;
    }
    let segments: Vec<&str> = path.split('/').skip(1).collect();
    let last = segments.len().saturating_sub(1);
    let abnormal = segments.iter().enumerate().any(|(at, segment)| {
        *segment == "." || *segment == ".." || segment.is_empty() && at != last
    });
    if abnormal {
        return Category::PathNormalization;
    }
    if main_frame {
        return Category::MainFrame;
    }
    let Some(resource) = path
        .strip_prefix(GATEWAY_PATH)
        .filter(|_| authority == GATEWAY_HOST)
    else {
        return Category::OtherPolicy;
    };
    if method == "OPTIONS" {
        Category::GatewayOptions
    } else if method != "GET" {
        Category::GatewayMethod
    } else if query.is_some() {
        Category::GatewayQuery
    } else if resource.chars().count() > 256 {
        Category::GatewayTooLong
    } else if resource.contains('/') {
        Category::GatewaySlash
    } else if !path.is_ascii() {
        Category::GatewayNonAscii
    } else if resource.contains(['.', '~']) {
        Category::GatewayDotTilde
    } else {
        Category::GatewayOtherShape
    }
}

/// What the page reports for a refused answer: the phase it names (`None`
/// keeps its current phase) and its failure category.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaBootstrapPhaseRefusal {
    pub phase: Option<String>,
    pub failure: String,
}

/// The page's refusal for a bootstrap read's refusal: validation keeps the
/// current phase with `RESPONSE_VALIDATION_REFUSED`; a rule with its own
/// phase names it (the channel phases only in the `diagnostic` channel
/// mode, except `CHANNEL_UNAVAILABLE`); a lapsed Premium is
/// `TIMER_EXPIRED`; anything else is `UNKNOWN`.
#[export]
pub fn abema_bootstrap_phase_refusal(
    error: AbemaBootstrapReadError,
    diagnostic: bool,
) -> AbemaBootstrapPhaseRefusal {
    use AbemaBootstrapReadError as Error;
    let refusal = |phase: Option<&str>, failure: &str| AbemaBootstrapPhaseRefusal {
        phase: phase.map(str::to_owned),
        failure: failure.to_owned(),
    };
    let phase = |phase: &str| refusal(Some(phase), "UNKNOWN");
    let channel = |name: &str| refusal(diagnostic.then_some(name), "UNKNOWN");
    match error {
        Error::Validation => refusal(None, "RESPONSE_VALIDATION_REFUSED"),
        Error::Refused => refusal(None, "UNKNOWN"),
        Error::PremiumLapsed => refusal(None, "TIMER_EXPIRED"),
        Error::ReplayFree => phase("REPLAY_FREE"),
        Error::ReplayWindow => phase("REPLAY_WINDOW"),
        Error::ReplayRental => phase("REPLAY_RENTAL"),
        Error::ReplayPrecedence => phase("REPLAY_PRECEDENCE"),
        Error::ReplayDevice => phase("REPLAY_DEVICE"),
        Error::ReplayTrial => phase("REPLAY_TRIAL"),
        Error::ReplayPartner => phase("REPLAY_PARTNER"),
        Error::ReplayExternalContent => phase("REPLAY_EXTERNAL_CONTENT"),
        Error::ReplayExternalProvider => phase("REPLAY_EXTERNAL_PROVIDER"),
        Error::ReplayAuthorities => phase("REPLAY_AUTHORITIES"),
        Error::ReplayTerms => phase("REPLAY_TERMS"),
        Error::SlotFree => phase("SLOT_FREE"),
        Error::SlotRestrictions => phase("SLOT_RESTRICTIONS"),
        Error::SlotWindow => phase("SLOT_WINDOW"),
        Error::SlotSource => phase("SOURCE"),
        Error::ChannelUnavailable => phase("CHANNEL_UNAVAILABLE"),
        Error::ChannelEnvelope => channel("CHANNEL_ENVELOPE_REFUSED"),
        Error::ChannelSelection => channel("CHANNEL_SELECTION_REFUSED"),
        Error::ChannelPlaylist => channel("CHANNEL_PLAYLIST_REFUSED"),
        Error::ChannelDrm => channel("CHANNEL_DRM_REFUSED"),
        Error::ChannelAlternate => channel("CHANNEL_ALTERNATE_REFUSED"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(episode: Option<&str>, channel: Option<&str>, slot: Option<&str>) -> AbemaBootstrapRun {
        AbemaBootstrapRun {
            episode_id: episode.map(str::to_owned),
            channel_id: channel.map(str::to_owned),
            slot_identity: slot.map(str::to_owned),
            modern: false,
            continuous: false,
        }
    }

    #[test]
    fn the_sample_policy_is_the_base() {
        assert_eq!(
            abema_bootstrap_csp(run(None, None, None)).as_deref(),
            Some(CSP)
        );
        assert_eq!(abema_bootstrap_csp(run(Some("a"), Some("b"), None)), None);
    }

    #[test]
    fn the_sample_program_is_the_sample_episode() {
        assert!(SAMPLE_PROGRAM.ends_with(&format!("/{SAMPLE_EPISODE}")));
        assert!(CSP.contains(SAMPLE_PROGRAM));
    }

    #[test]
    fn modern_queries_read_as_android() {
        assert!(modern_channels_request(None));
        assert!(modern_channels_request(Some("dtid=a%2Fb&division=1")));
        assert!(!modern_channels_request(Some("division=2")));
        assert!(!modern_channels_request(Some("dtid=a/b")));
        assert!(!modern_channels_request(Some("")));
        assert!(device_type_request(Some(
            "os=unknown&osVersion=1.0+x&drm=Widevine"
        )));
        assert!(!device_type_request(Some(
            "os=Linux&osVersion=1&drm=Widevine"
        )));
    }
}
