//! The ABEMA requests the app makes for metadata and live setup, built and
//! checked once (#1300): the guest login, a program, its playback resources,
//! the channel list, a broadcast slot, a series' content-list chain, the
//! timetable, a search and the region page with its CDN check. Ported from
//! Android's `AbemaSeriesTransport.kt`, `AbemaSearchTransport.kt` and
//! `AbemaMetadataRuntimePolicy.kt` and the requests its embedded runtime
//! makes (`metadata-runtime.js`, `native-bootstrap.js`).
//!
//! Each request has one URL, written exactly; the check admits only those
//! URLs, so a route or CORS guard can call it. Methods, headers, credentials
//! and origins stay with the host. The guest's profile and the playback
//! media token (#1373) follow Android's `AbemaMetadataRuntimePolicy.kt`
//! (`isProfile` and its media-token query). The account's email
//! registration and the device authorization and token requests (#1374)
//! follow Android's `AbemaAccountTransport.kt` and
//! `AbemaMetadataRuntimePolicy.kt`. The sign-in with an ID and one-time
//! password (#2040) follows ABEMA's web app.

use super::valid_id;
use crate::export;
use crate::provider::text;

const GUEST: &str = "https://abema.tv/api/auth/login/guest";
const PROGRAM: &str = "https://api.p-c3-e.abema-tv.com/v1/video/programs/";
const PLAYBACK_RESOURCES: &str =
    "https://streaming-api-cf.p-c2-x.abema-tv.com/v1/playbackResources/";
const CHANNELS: &str = "https://api.abema.io/v1/channels";
const SLOT: &str = "https://api.p-c3-e.abema-tv.com/v1/media/slots/";
const SLOT_QUERY: &str = "?include=payperview";
const CONTENTLIST: &str = "https://api.p-c3-e.abema-tv.com/v1/contentlist/";
const SERIES_QUERY: &str = "?includes=liveEvent%2Cslot";
const TIMETABLE: &str = "https://api.p-c3-e.abema-tv.com/v1/timetable/dataSet";
const SEARCH: &str = "https://api.p-c3-e.abema-tv.com/v1/search/modules";
/// The result groups a search continues through (Android's
/// `ABEMA_SEARCH_MODULE_IDS`).
pub(super) const SEARCH_MODULES: [&str; 6] = [
    "ppv",
    "nowonair",
    "package",
    "episode",
    "timeshift",
    "scheduled",
];
/// Rows of one result group a search continuation reads, and the last offset.
const SEARCH_PAGE: i32 = 20;
const SEARCH_MAX_OFFSET: i32 = 9980;
/// The longest search query, in UTF-16 units.
const SEARCH_QUERY_UNITS: usize = 160;
const REGION_PAGE: &str = "https://abema.tv/now-on-air/abema-news";
const REGION_GLOBAL: &str = "https://ds-glb-linear-abematv.akamaized.net/region";
const REGION_JAPAN: &str = "https://ds-linear-abematv.akamaized.net/region";
const PROFILE: &str = "https://api.p-c3-e.abema-tv.com/v1/users/";
const EMAIL_SUFFIX: &str = "/email";
const DEVICE_AUTHORIZATION: &str = "https://abema.tv/api/auth/oauth/device/authorization";
const DEVICE_TOKEN: &str = "https://abema.tv/api/auth/oauth/device/token";
const ONE_TIME_PASSWORD_LOGIN: &str = "https://abema.tv/api/auth/login/oneTimePassword";
const MEDIA_TOKEN: &str = "https://api.p-c3-e.abema-tv.com/v1/media/token";
/// The provider web app version the media token names, kept equal to
/// `providers/abema/bundles.json` by `scripts/abema-bundle-manifest.py`.
pub(super) const APP_VERSION: &str = "v26.1210.0";
/// The longest profile user ID, language tag and encoded time zone.
const PROFILE_ID: usize = 256;
const LANGUAGE: usize = 35;
const TIME_ZONE: usize = 128;
/// Rows on one content-list page, and the last offset a page may start at.
const SERIES_PAGE: i32 = 20;
const SERIES_MAX_OFFSET: i32 = 9980;
/// The longest URL the check reads.
const MAX_URL_BYTES: usize = 4096;

/// One of the app's ABEMA metadata or live setup requests.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum AbemaRequest {
    /// The anonymous guest login (`POST`).
    Guest,
    /// An episode's program: IDs are `[A-Za-z0-9][A-Za-z0-9_-]*`, at most
    /// 128 characters.
    Program { episode_id: String },
    /// A program's playback resources, by its `arin`: 1 to 256 of
    /// `[A-Za-z0-9_:.~-]`, not `.` or `..`.
    PlaybackResources { arin: String },
    /// The public channel list.
    Channels,
    /// A broadcast slot with its pay-per-view details; IDs at most 64
    /// characters.
    Slot { slot_id: String },
    /// A series' structure: its seasons and episode groups.
    SeriesStructure { series_id: String },
    /// An episode group's sections in a season, for a non-premium viewer.
    SeriesSections { group_id: String, season_id: String },
    /// One page of an episode group's contents in a season: 20 rows from
    /// `offset` (a multiple of 20, at most 9,980), newest first or oldest
    /// first, of 1 to 4 distinct viewing types from 1 to 99 in the given
    /// order.
    SeriesContents {
        group_id: String,
        season_id: String,
        newest: bool,
        offset: i32,
        viewing_types: Vec<i32>,
    },
    /// The public region page.
    RegionPage,
    /// The region CDN check the region page names: the global host or the
    /// Japanese one.
    RegionCheck { global: bool },
    /// The timetable of every channel (Android's Schedule).
    Timetable,
    /// A search (Android's `AbemaSearchRequest`): the summary of every result
    /// group (`module_id` `None`, `offset` 0), or 20 rows of one result group
    /// from `offset`, a multiple of 20 of at most 9,980. The query is 1 to 160
    /// UTF-16 units without surrounding white space or a control, format or
    /// lone surrogate character (`safeAbemaSeriesText`).
    Search {
        query: String,
        module_id: Option<String>,
        offset: i32,
    },
    /// The guest's own profile: a user ID of 1 to 256 of `[A-Za-z0-9_-]`.
    Profile { user_id: String },
    /// Playback's media token, naming the browser's language (1 to 35 of
    /// `[A-Za-z0-9-]`) and time zone (1 to 128 characters once
    /// form-encoded, of `[A-Za-z0-9_.%-]`) beside the fixed PC client fields.
    MediaToken { language: String, time_zone: String },
    /// An account's email registration (`GET`): a user ID as for
    /// [`AbemaRequest::Profile`].
    Email { user_id: String },
    /// The device authorization challenge (`POST`).
    DeviceAuthorization,
    /// The device authorization's token (`POST`).
    DeviceToken,
    /// The sign-in with an account's ID and a one-time password (`POST`,
    /// #2040).
    OneTimePasswordLogin,
}

/// The endpoint a request reads.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaRequestOperation {
    Guest,
    Program,
    PlaybackResources,
    Channels,
    Slot,
    SeriesStructure,
    SeriesSections,
    SeriesContents,
    RegionPage,
    RegionCheck,
    Timetable,
    Search,
    Profile,
    MediaToken,
    Email,
    DeviceAuthorization,
    DeviceToken,
    OneTimePasswordLogin,
}

fn valid_arin(value: &str) -> bool {
    (1..=256).contains(&value.len())
        && value != "."
        && value != ".."
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_:.~-".contains(&byte))
}

/// Android's `validAbemaViewingTypes`.
pub(super) fn valid_viewing_types(types: &[i32]) -> bool {
    (1..=4).contains(&types.len())
        && types.iter().all(|kind| (1..=99).contains(kind))
        && types
            .iter()
            .enumerate()
            .all(|(at, kind)| !types[..at].contains(kind))
}

/// Android's `safeAbemaSeriesText` for a search query.
fn search_query(value: &str) -> bool {
    (1..=SEARCH_QUERY_UNITS).contains(&text::utf16_len(value))
        && value.trim_matches(text::kotlin_space) == value
        && !value
            .chars()
            .any(|character| character.is_control() || text::is_format(character))
}

/// Android's profile ID: 1 to 256 of `[A-Za-z0-9_-]`.
fn valid_profile_id(value: &str) -> bool {
    (1..=PROFILE_ID).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

/// The media token's query as Android admits it: the language as written,
/// the time zone form-encoded.
fn media_token_query(language: &str, time_zone: &str) -> Option<String> {
    let zone = form_encode(time_zone);
    let valid = (1..=LANGUAGE).contains(&language.len())
        && language
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        && (1..=TIME_ZONE).contains(&zone.len())
        && zone
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'%' | b'-'));
    valid.then(|| {
        format!(
            "osName=pc&osVersion=1.0.0&osLang={language}&osTimezone={zone}&appVersion={APP_VERSION}"
        )
    })
}

/// Java's `URLEncoder.encode(value, "UTF-8")`, as the browser's
/// `URLSearchParams` also writes a value: letters, digits and `.-*_` kept,
/// space as `+`, every other byte `%XX`.
pub(super) fn form_encode(value: &str) -> String {
    let mut out = String::new();
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'.' | b'-' | b'*' | b'_' => {
                out.push(char::from(byte));
            }
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// A form-encoded value's text, when it is well-formed UTF-8; the caller
/// compares its canonical encoding.
fn form_decode(value: &str) -> Option<String> {
    let mut bytes = Vec::new();
    let mut rest = value.as_bytes();
    while let Some((&byte, tail)) = rest.split_first() {
        match byte {
            b'+' => {
                bytes.push(b' ');
                rest = tail;
            }
            b'%' => {
                let hex = std::str::from_utf8(tail.get(..2)?).ok()?;
                bytes.push(u8::from_str_radix(hex, 16).ok()?);
                rest = &tail[2..];
            }
            _ => {
                bytes.push(byte);
                rest = tail;
            }
        }
    }
    String::from_utf8(bytes).ok()
}

fn url_of(request: &AbemaRequest) -> Option<String> {
    let series = |value: &str| valid_id(value, 128);
    Some(match request {
        AbemaRequest::Guest => GUEST.to_owned(),
        AbemaRequest::Program { episode_id } => {
            series(episode_id).then(|| format!("{PROGRAM}{episode_id}"))?
        }
        AbemaRequest::PlaybackResources { arin } => {
            valid_arin(arin).then(|| format!("{PLAYBACK_RESOURCES}{arin}"))?
        }
        AbemaRequest::Channels => CHANNELS.to_owned(),
        AbemaRequest::Slot { slot_id } => {
            valid_id(slot_id, 64).then(|| format!("{SLOT}{slot_id}{SLOT_QUERY}"))?
        }
        AbemaRequest::SeriesStructure { series_id } => {
            series(series_id).then(|| format!("{CONTENTLIST}series/{series_id}{SERIES_QUERY}"))?
        }
        AbemaRequest::SeriesSections {
            group_id,
            season_id,
        } => (series(group_id) && series(season_id)).then(|| {
            format!(
                "{CONTENTLIST}episodeGroups/{group_id}/sections?seasonId={season_id}&premiumUser=false"
            )
        })?,
        AbemaRequest::SeriesContents {
            group_id,
            season_id,
            newest,
            offset,
            viewing_types,
        } => {
            let valid = series(group_id)
                && series(season_id)
                && (0..=SERIES_MAX_OFFSET).contains(offset)
                && offset % SERIES_PAGE == 0
                && valid_viewing_types(viewing_types);
            if !valid {
                return None;
            }
            let order = if *newest { "desc" } else { "asc" };
            let types = viewing_types
                .iter()
                .map(i32::to_string)
                .collect::<Vec<_>>()
                .join("%2C");
            format!(
                "{CONTENTLIST}episodeGroups/{group_id}/contents?seasonId={season_id}&orderType={order}\
                 &limit={SERIES_PAGE}&offset={offset}&includes=liveEvent%2Cslot&viewingTypes={types}"
            )
        }
        AbemaRequest::RegionPage => REGION_PAGE.to_owned(),
        AbemaRequest::RegionCheck { global } => {
            (if *global { REGION_GLOBAL } else { REGION_JAPAN }).to_owned()
        }
        AbemaRequest::Timetable => TIMETABLE.to_owned(),
        AbemaRequest::Profile { user_id } => {
            valid_profile_id(user_id).then(|| format!("{PROFILE}{user_id}"))?
        }
        AbemaRequest::MediaToken {
            language,
            time_zone,
        } => format!("{MEDIA_TOKEN}?{}", media_token_query(language, time_zone)?),
        AbemaRequest::Email { user_id } => valid_profile_id(user_id)
            .then(|| format!("{PROFILE}{user_id}{EMAIL_SUFFIX}"))?,
        AbemaRequest::DeviceAuthorization => DEVICE_AUTHORIZATION.to_owned(),
        AbemaRequest::DeviceToken => DEVICE_TOKEN.to_owned(),
        AbemaRequest::OneTimePasswordLogin => ONE_TIME_PASSWORD_LOGIN.to_owned(),
        AbemaRequest::Search {
            query,
            module_id,
            offset,
        } => {
            if !search_query(query) {
                return None;
            }
            let query = form_encode(query);
            match module_id {
                None => (*offset == 0).then(|| {
                    format!("{SEARCH}?query={query}&device=WEB_MOBILE&itemLimit=8")
                })?,
                Some(module) => (SEARCH_MODULES.contains(&module.as_str())
                    && (0..=SEARCH_MAX_OFFSET).contains(offset)
                    && offset % SEARCH_PAGE == 0)
                    .then(|| {
                        format!(
                            "{SEARCH}/{module}?query={query}&device=WEB_MOBILE&limit={SEARCH_PAGE}&offset={offset}"
                        )
                    })?,
            }
        }
    })
}

/// The URL of `request`, or `None` when an ID, offset or viewing type is
/// refused.
#[export]
pub fn abema_request_url(request: AbemaRequest) -> Option<String> {
    url_of(&request)
}

/// The request `url` would be, read part by part; the caller compares its
/// canonical URL.
pub(super) fn parsed(url: &str) -> Option<AbemaRequest> {
    if url.len() > MAX_URL_BYTES {
        return None;
    }
    match url {
        GUEST => return Some(AbemaRequest::Guest),
        CHANNELS => return Some(AbemaRequest::Channels),
        REGION_PAGE => return Some(AbemaRequest::RegionPage),
        REGION_GLOBAL => return Some(AbemaRequest::RegionCheck { global: true }),
        REGION_JAPAN => return Some(AbemaRequest::RegionCheck { global: false }),
        TIMETABLE => return Some(AbemaRequest::Timetable),
        DEVICE_AUTHORIZATION => return Some(AbemaRequest::DeviceAuthorization),
        DEVICE_TOKEN => return Some(AbemaRequest::DeviceToken),
        ONE_TIME_PASSWORD_LOGIN => return Some(AbemaRequest::OneTimePasswordLogin),
        _ => {}
    }
    if let Some(search) = url.strip_prefix(SEARCH) {
        let (module, fields) = search.split_once('?')?;
        let module_id = match module {
            "" => None,
            _ => Some(module.strip_prefix('/')?.to_owned()),
        };
        let query = fields.strip_prefix("query=")?.split('&').next()?;
        let offset = fields
            .rsplit_once("&offset=")
            .map_or(Some(0), |(_, offset)| {
                (!offset.is_empty()
                    && offset.len() <= 4
                    && offset.bytes().all(|b| b.is_ascii_digit()))
                .then(|| offset.parse().ok())
                .flatten()
            })?;
        return Some(AbemaRequest::Search {
            query: form_decode(query)?,
            module_id,
            offset,
        });
    }
    if let Some(user_id) = url.strip_prefix(PROFILE) {
        if let Some(user_id) = user_id.strip_suffix(EMAIL_SUFFIX) {
            return Some(AbemaRequest::Email {
                user_id: user_id.to_owned(),
            });
        }
        return Some(AbemaRequest::Profile {
            user_id: user_id.to_owned(),
        });
    }
    if let Some(query) = url
        .strip_prefix(MEDIA_TOKEN)
        .and_then(|rest| rest.strip_prefix('?'))
    {
        let language = query
            .strip_prefix("osName=pc&osVersion=1.0.0&osLang=")?
            .split('&')
            .next()?;
        let zone = query.split_once("&osTimezone=")?.1.split('&').next()?;
        return Some(AbemaRequest::MediaToken {
            language: language.to_owned(),
            time_zone: form_decode(zone)?,
        });
    }
    if let Some(episode_id) = url.strip_prefix(PROGRAM) {
        return Some(AbemaRequest::Program {
            episode_id: episode_id.to_owned(),
        });
    }
    if let Some(arin) = url.strip_prefix(PLAYBACK_RESOURCES) {
        return Some(AbemaRequest::PlaybackResources {
            arin: arin.to_owned(),
        });
    }
    if let Some(slot_id) = url.strip_prefix(SLOT) {
        return Some(AbemaRequest::Slot {
            slot_id: slot_id.strip_suffix(SLOT_QUERY)?.to_owned(),
        });
    }
    let list = url.strip_prefix(CONTENTLIST)?;
    if let Some(series_id) = list.strip_prefix("series/") {
        return Some(AbemaRequest::SeriesStructure {
            series_id: series_id.strip_suffix(SERIES_QUERY)?.to_owned(),
        });
    }
    let (path, query) = list.strip_prefix("episodeGroups/")?.split_once('?')?;
    let (group_id, step) = path.split_once('/')?;
    let fields: Vec<(&str, &str)> = query
        .split('&')
        .map(|pair| pair.split_once('='))
        .collect::<Option<_>>()?;
    let field = |at: usize, name: &str| {
        fields
            .get(at)
            .filter(|(key, _)| *key == name)
            .map(|(_, value)| (*value).to_owned())
    };
    let season_id = field(0, "seasonId")?;
    let group_id = group_id.to_owned();
    match step {
        "sections" => Some(AbemaRequest::SeriesSections {
            group_id,
            season_id,
        }),
        "contents" => {
            let number = |text: String| {
                (!text.is_empty() && text.len() <= 4 && text.bytes().all(|b| b.is_ascii_digit()))
                    .then(|| text.parse::<i32>().ok())
                    .flatten()
            };
            Some(AbemaRequest::SeriesContents {
                group_id,
                season_id,
                newest: field(1, "orderType")? == "desc",
                offset: number(field(3, "offset")?)?,
                viewing_types: field(5, "viewingTypes")?
                    .split("%2C")
                    .map(|kind| number(kind.to_owned()))
                    .collect::<Option<_>>()?,
            })
        }
        _ => None,
    }
}

/// The endpoint `url` reads, when it is exactly the URL of one of these
/// requests ([`abema_request_url`]); `None` for any other host, port, user
/// information, path, field, order, encoding or fragment.
#[export]
pub fn abema_request_operation(url: String) -> Option<AbemaRequestOperation> {
    let request = parsed(&url).filter(|request| url_of(request).as_deref() == Some(&url))?;
    Some(match request {
        AbemaRequest::Guest => AbemaRequestOperation::Guest,
        AbemaRequest::Program { .. } => AbemaRequestOperation::Program,
        AbemaRequest::PlaybackResources { .. } => AbemaRequestOperation::PlaybackResources,
        AbemaRequest::Channels => AbemaRequestOperation::Channels,
        AbemaRequest::Slot { .. } => AbemaRequestOperation::Slot,
        AbemaRequest::SeriesStructure { .. } => AbemaRequestOperation::SeriesStructure,
        AbemaRequest::SeriesSections { .. } => AbemaRequestOperation::SeriesSections,
        AbemaRequest::SeriesContents { .. } => AbemaRequestOperation::SeriesContents,
        AbemaRequest::RegionPage => AbemaRequestOperation::RegionPage,
        AbemaRequest::RegionCheck { .. } => AbemaRequestOperation::RegionCheck,
        AbemaRequest::Timetable => AbemaRequestOperation::Timetable,
        AbemaRequest::Search { .. } => AbemaRequestOperation::Search,
        AbemaRequest::Profile { .. } => AbemaRequestOperation::Profile,
        AbemaRequest::MediaToken { .. } => AbemaRequestOperation::MediaToken,
        AbemaRequest::Email { .. } => AbemaRequestOperation::Email,
        AbemaRequest::DeviceAuthorization => AbemaRequestOperation::DeviceAuthorization,
        AbemaRequest::DeviceToken => AbemaRequestOperation::DeviceToken,
        AbemaRequest::OneTimePasswordLogin => AbemaRequestOperation::OneTimePasswordLogin,
    })
}

/// Whether `url` is exactly the URL of one of these requests.
#[export]
pub fn abema_request_url_valid(url: String) -> bool {
    abema_request_operation(url).is_some()
}
