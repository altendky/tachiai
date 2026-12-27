//! Which ABEMA media, CDN and license URLs playback may request (#991): the
//! selected manifest of a replay, channel or broadcast slot, the files its
//! manifest declares, and the ClearKey license endpoint bound to the same
//! content. Ported from Android's native policies
//! (`Abema{Slot,Replay,News}NativePlayback.kt`, `AbemaCdnReview.kt`,
//! `AbemaNativeBootstrapPolicy.kt`) and the web app's
//! (`abema-protected-binding.ts`, `abema-app-live.ts`,
//! `abema-app-replay.ts`, `abema-dash-policy.ts`).
//!
//! Each rule is the stricter of the two platforms' former rules, so neither
//! accepts a URL it refused before. Every rule reads the raw URL text, which
//! must already be in the one form both `java.net.URI` and a WHATWG `URL`
//! keep unchanged: lowercase `https://`, a lowercase host with no port or
//! user information, no fragment, a plain path and query characters neither
//! parser rewrites.
//!
//! Syntax only: a URL that passes carries no evidence of freshness,
//! entitlement or provider permission. Hosts keep the requests, tokens and
//! clocks; verdicts carry nothing from the URL.

use super::projection::safe_text;
use crate::export;
use crate::provider::url::percent_decoded;

/// The approved CDN family's suffix: one DNS label ending `-abematv`
/// (media-origin-approvals.md, 2026-10-07).
const CDN_SUFFIX: &str = "-abematv.akamaized.net";
/// The longest prefix before the suffix, keeping the label within 63.
const CDN_PREFIX: usize = 55;
/// The longest media URL, and the longest license URL.
const MAX_MEDIA_URL: usize = 2048;
const MAX_LICENSE_URL: usize = 4096;
/// A replay source's longest query, a channel source's, and the most pairs.
const MAX_REPLAY_QUERY: usize = 1024;
const MAX_CHANNEL_QUERY: usize = 3072;
const MAX_PAIRS: usize = 64;
/// The longest slot media token, in UTF-16 units once decoded.
const MAX_SLOT_TOKEN: usize = 2048;
const LICENSE_PREFIX: &str = "https://license.p-c3-e.abema-tv.com/abematv-dash";
/// The same server, which the playlists of an episode name for their key.
const LICENSE_HOST: &str = "license.p-c3-e.abema-tv.com";
const LICENSE_KEYS: [&str; 6] = ["t", "ct", "cid", "tt", "tk", "dt"];
/// The only device type a license request may name (Android's runtime).
const LICENSE_DEVICE: &str = "web_android";
const PC_DEVICES: [&str; 2] = ["pc_chrome", "pc_unknown"];

/// Whether `host` is in the approved ABEMA CDN family: exactly one lowercase
/// label of 1 to 55 letters, digits or hyphens, not starting with a hyphen,
/// followed by `-abematv.akamaized.net`. Case is not folded: an upper-case
/// host is refused.
#[export]
pub fn abema_cdn_host(host: String) -> bool {
    cdn_host(&host)
}

fn cdn_host(host: &str) -> bool {
    host.strip_suffix(CDN_SUFFIX).is_some_and(|prefix| {
        let bytes = prefix.as_bytes();
        (1..=CDN_PREFIX).contains(&bytes.len())
            && bytes[0] != b'-'
            && bytes
                .iter()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || *byte == b'-')
    })
}

/// Why a media URL was refused, as a closed category; nothing from the URL.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaMediaUrlVerdict {
    Allowed,
    /// Longer than 2048 characters.
    Size,
    /// Not `https`, a host outside the CDN family (or another host than the
    /// manifest's), or any port.
    Authority,
    UserInfo,
    Fragment,
    /// Outside the plain path form: characters other than
    /// `[A-Za-z0-9_./~$-]`, an escape, a repeated `/`, a `.` or `..`
    /// segment, or no path; also any character that is not printable ASCII.
    Path,
    /// A query outside the source's form, or any query on a declared file.
    Query,
    /// The content's own identity is malformed.
    Owner,
    /// The path is not this content's manifest.
    Source,
}

/// The content whose selected manifest a URL must be.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum AbemaMediaSource {
    /// A replay: a `.mpd` in a path segment named `episode_id` (or
    /// `episode_id.` followed by letters, digits, `_` or `-`), with a query
    /// of at most 1024 characters carrying `t` and `enc=clear` and no `dtid`.
    Episode { episode_id: String },
    /// A live channel (and a slot airing now): `/channel/{channel_id}/….mpd`
    /// with the legacy selector's query: `t`, `enc=clear`, `dt=pc_chrome` or
    /// `pc_unknown`, `ut=1`, optionally `sw=0`, and `dtid` only in the
    /// modern channel context.
    Channel { channel_id: String, modern: bool },
    /// A broadcast slot's catch-up: a `.mpd` in a path segment named
    /// `slot_id` with exactly `t`, `enc=clear`, `dt`, `ut=1`, `ccf=0` and
    /// optionally `sw=0`.
    Slot { channel_id: String, slot_id: String },
}

/// A media URL's parts, as written.
struct MediaUrl<'a> {
    host: &'a str,
    path: &'a str,
    query: Option<&'a str>,
}

/// Query characters both parsers keep: Java's (unreserved, escaped,
/// `;/?:@&=+$,[]`) without `'`, which a WHATWG URL escapes.
fn query_byte(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || b"-_.!~*();/?:@&=+$,[]".contains(&byte)
}

fn escaped_query(query: &str) -> bool {
    crate::provider::url::escaped_within(query, query_byte)
}

fn plain_path(path: &str) -> bool {
    !path.is_empty()
        && path.starts_with('/')
        && path
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_./~$-".contains(&byte))
        && !path.contains("//")
        && !path
            .split('/')
            .any(|segment| segment == "." || segment == "..")
}

/// The common media URL form, on a CDN family host.
fn media_url(text: &str, max: usize) -> Result<MediaUrl<'_>, AbemaMediaUrlVerdict> {
    media_url_on(text, max, cdn_host)
}

/// The same form, on a host that `allowed` takes.
fn media_url_on(
    text: &str,
    max: usize,
    allowed: fn(&str) -> bool,
) -> Result<MediaUrl<'_>, AbemaMediaUrlVerdict> {
    use AbemaMediaUrlVerdict::*;
    if text.len() > max {
        return Err(Size);
    }
    let rest = text.strip_prefix("https://").ok_or(Authority)?;
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, rest) = rest.split_at(end);
    let (user, host) = match authority.rsplit_once('@') {
        Some((user, host)) => (Some(user), host),
        None => (None, authority),
    };
    if !allowed(host) {
        return Err(Authority);
    }
    if user.is_some() {
        return Err(UserInfo);
    }
    if rest.contains('#') {
        return Err(Fragment);
    }
    let (path, query) = match rest.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (rest, None),
    };
    if !plain_path(path) {
        return Err(Path);
    }
    if !query.is_none_or(escaped_query) {
        return Err(Query);
    }
    Ok(MediaUrl { host, path, query })
}

/// A query's `name=value` pairs: at most 64, each with a non-empty name and
/// value that percent-decode to UTF-8, names unique.
fn pairs(query: &str) -> Option<Vec<(&str, &str)>> {
    let parts: Vec<&str> = query.split('&').collect();
    if parts.len() > MAX_PAIRS {
        return None;
    }
    let mut result: Vec<(&str, &str)> = Vec::with_capacity(parts.len());
    for part in parts {
        let (name, value) = part.split_once('=')?;
        if name.is_empty()
            || value.is_empty()
            || percent_decoded(&value.replace('+', " ")).is_none()
            || result.iter().any(|(seen, _)| *seen == name)
        {
            return None;
        }
        result.push((name, value));
    }
    Some(result)
}

fn value<'a>(pairs: &[(&str, &'a str)], name: &str) -> Option<&'a str> {
    pairs
        .iter()
        .find(|(seen, _)| *seen == name)
        .map(|(_, value)| *value)
}

/// A query value as a form decodes it (`+` is a space).
fn form_decoded(value: &str) -> Option<String> {
    percent_decoded(&value.replace('+', " "))
}

/// Java's `URLEncoder.encode(value, "UTF-8")`.
fn form_encoded(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'.' | b'-' | b'*' | b'_' => {
                out.push(char::from(byte))
            }
            b' ' => out.push('+'),
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

/// The value as Java's `URLEncoder` would write its own decoding.
pub(super) fn canonical_form(raw: &str) -> Option<String> {
    form_decoded(raw).filter(|decoded| form_encoded(decoded) == raw)
}

/// The media token, when the host has it, is `t` once decoded.
fn token_matches(pairs: &[(&str, &str)], token: Option<&str>) -> bool {
    let Some(t) = value(pairs, "t") else {
        return false;
    };
    token.is_none_or(|token| form_decoded(t).as_deref() == Some(token))
}

/// `[A-Za-z0-9][A-Za-z0-9_-]{0,max-1}`.
fn identifier(value: &str, max: usize) -> bool {
    let bytes = value.as_bytes();
    (1..=max).contains(&bytes.len())
        && bytes[0].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn episode_segment(segment: &str, episode: &str) -> bool {
    segment == episode
        || segment
            .strip_prefix(episode)
            .and_then(|rest| rest.strip_prefix('.'))
            .is_some_and(identifier_tail)
}

/// One or more of `[A-Za-z0-9_-]`.
fn identifier_tail(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

/// The selected manifest's verdict for `source`. A `media_token`, when the
/// host holds it, must be the query's `t` once decoded.
#[export]
pub fn abema_media_source_verdict(
    url: String,
    source: AbemaMediaSource,
    media_token: Option<String>,
) -> AbemaMediaUrlVerdict {
    match source_verdict(&url, &source, media_token.as_deref(), DASH_MANIFEST) {
        Ok(()) => AbemaMediaUrlVerdict::Allowed,
        Err(verdict) => verdict,
    }
}

/// A DASH manifest's file name ending, and an HLS playlist's.
const DASH_MANIFEST: &str = ".mpd";
const HLS_PLAYLIST: &str = ".m3u8";

/// `manifest` is the file ending a replay's selected manifest has: a
/// channel or slot is always DASH.
fn source_verdict(
    text: &str,
    source: &AbemaMediaSource,
    token: Option<&str>,
    manifest: &str,
) -> Result<(), AbemaMediaUrlVerdict> {
    use AbemaMediaUrlVerdict::*;
    let owner = match source {
        AbemaMediaSource::Episode { episode_id } => identifier(episode_id, 128),
        AbemaMediaSource::Channel { channel_id, .. } => identifier(channel_id, 64),
        AbemaMediaSource::Slot {
            channel_id,
            slot_id,
        } => identifier(channel_id, 64) && identifier(slot_id, 64),
    };
    if !owner {
        return Err(Owner);
    }
    let url = media_url(text, MAX_MEDIA_URL)?;
    let ending = match source {
        AbemaMediaSource::Episode { .. } => manifest,
        _ => DASH_MANIFEST,
    };
    if !url.path.ends_with(ending) {
        return Err(Source);
    }
    let query = url.query.unwrap_or("");
    let allowed = match source {
        AbemaMediaSource::Episode { episode_id } => {
            if !url
                .path
                .split('/')
                .any(|segment| episode_segment(segment, episode_id))
            {
                return Err(Source);
            }
            query.len() <= MAX_REPLAY_QUERY && replay_query(query, token).is_some()
        }
        AbemaMediaSource::Channel { channel_id, modern } => {
            if !url.path.starts_with(&format!("/channel/{channel_id}/")) {
                return Err(Source);
            }
            channel_query(query, *modern, token)
        }
        AbemaMediaSource::Slot { slot_id, .. } => {
            if !url.path.split('/').any(|segment| segment == slot_id) {
                return Err(Source);
            }
            slot_query(query, token)
        }
    };
    if allowed { Ok(()) } else { Err(Query) }
}

/// A replay's selected query: `t` (the token, when known) and
/// `enc=clear`, no `dtid`, any of the provider's own keys.
fn replay_query<'a>(query: &'a str, token: Option<&str>) -> Option<Vec<(&'a str, &'a str)>> {
    let pairs = pairs(query)?;
    let fine = pairs
        .iter()
        .all(|(name, _)| form_decoded(name).as_deref() == Some(*name))
        && pairs.iter().all(|(_, value)| {
            !form_decoded(value)
                .unwrap_or_default()
                .chars()
                .any(|c| c.is_control() || c == ' ')
        })
        && token_matches(&pairs, token)
        && value(&pairs, "enc") == Some("clear")
        && value(&pairs, "dtid").is_none();
    fine.then_some(pairs)
}

/// A query name Android's `queryNames` accepts: `[A-Za-z][A-Za-z0-9]{0,32}`.
fn query_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    (1..=33).contains(&bytes.len())
        && bytes[0].is_ascii_alphabetic()
        && bytes.iter().all(u8::is_ascii_alphanumeric)
}

fn channel_query(query: &str, modern: bool, token: Option<&str>) -> bool {
    let Some(pairs) = pairs(query).filter(|_| (1..=MAX_CHANNEL_QUERY).contains(&query.len()))
    else {
        return false;
    };
    let required = ["t", "enc", "dt", "ut"];
    let names_fine = pairs.iter().all(|(name, _)| {
        query_name(name)
            && (["t", "enc", "dt", "ut", "sw"].contains(name) || modern && *name == "dtid")
    }) && required.iter().all(|name| value(&pairs, name).is_some());
    let device = value(&pairs, "dtid").is_none_or(|raw| {
        canonical_form(raw).is_some_and(|decoded| {
            (1..=256).contains(&decoded.len())
                && decoded.bytes().all(|byte| (0x21..=0x7e).contains(&byte))
        })
    });
    names_fine
        && device
        && token_matches(&pairs, token)
        && value(&pairs, "enc") == Some("clear")
        && value(&pairs, "ut") == Some("1")
        && value(&pairs, "dt").is_some_and(|dt| PC_DEVICES.contains(&dt))
        && value(&pairs, "sw").is_none_or(|sw| sw == "0")
}

fn slot_query(query: &str, token: Option<&str>) -> bool {
    let Some(pairs) = pairs(query) else {
        return false;
    };
    let mut names: Vec<&str> = pairs.iter().map(|(name, _)| *name).collect();
    names.sort_unstable();
    let closed =
        names == ["ccf", "dt", "enc", "t", "ut"] || names == ["ccf", "dt", "enc", "sw", "t", "ut"];
    // Exactly one `=` in each pair.
    closed
        && !query.split('&').any(|part| part.matches('=').count() != 1)
        && value(&pairs, "enc") == Some("clear")
        && value(&pairs, "ut") == Some("1")
        && value(&pairs, "ccf") == Some("0")
        && value(&pairs, "dt").is_some_and(|dt| PC_DEVICES.contains(&dt))
        && value(&pairs, "sw").is_none_or(|sw| sw == "0")
        && value(&pairs, "t")
            .and_then(canonical_form)
            .is_some_and(|decoded| safe_text(&decoded, MAX_SLOT_TOKEN))
        && token_matches(&pairs, token)
}

/// ABEMA's custom Clear Key DRM system ID.
const CUSTOM_SYSTEM_ID: &str = "81376844-f976-481e-a84e-cc25d39b0b33";

/// A replay stream the provider's playback gateway offers, as its player
/// sees it: the provider's streaming-technology name, the DRM system ID, the
/// provider's raw-key verdict, and the advertised manifest's ad insertion
/// mode by its short name (`NONE`, `CSAI`, `ABEMA_DEFAULT`, ...).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaReplayStream {
    pub technology: String,
    pub system_id: String,
    pub raw_key: bool,
    pub ad_mode: String,
}

/// A replay delivery a host's player can play (#1646). Each host names the
/// ones it can play and the core admits only those, by one rule.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaReplayDelivery {
    /// DASH with ABEMA's custom Clear Key system ID, not raw-key: the
    /// license helper path (Android, the web).
    DashCustomClearKey,
    /// HLS with ABEMA's custom system ID and the provider's raw-key
    /// delivery: its playlist names the address of an ordinary AES-128 key
    /// (iPhone and iPad).
    HlsCustomRawKey,
}

impl AbemaReplayDelivery {
    fn name(self) -> &'static str {
        match self {
            Self::DashCustomClearKey => "dashCustomClearKey",
            Self::HlsCustomRawKey => "hlsCustomRawKey",
        }
    }

    fn technology(self) -> &'static str {
        match self {
            Self::DashCustomClearKey => "dash",
            Self::HlsCustomRawKey => "hls",
        }
    }

    fn raw_key(self) -> bool {
        matches!(self, Self::HlsCustomRawKey)
    }

    /// The selected manifest's file ending.
    pub(super) fn manifest(self) -> &'static str {
        match self {
            Self::DashCustomClearKey => DASH_MANIFEST,
            Self::HlsCustomRawKey => HLS_PLAYLIST,
        }
    }
}

/// The `playable` deliveries as the start argument of `native-bootstrap.js`
/// (#1646), a JSON array of their names: the page lets ABEMA's own code
/// choose among these only. A host that plays
/// [`AbemaReplayDelivery::DashCustomClearKey`] alone leaves it out.
#[export]
pub fn abema_replay_delivery_argument(playable: Vec<AbemaReplayDelivery>) -> String {
    let names: Vec<_> = playable
        .into_iter()
        .map(|delivery| format!("\"{}\"", delivery.name()))
        .collect();
    format!("[{}]", names.join(","))
}

/// Which of the `playable` deliveries a replay stream is, if any (#1373,
/// #1646): the custom system ID, the delivery's technology and raw-key
/// verdict, and an advertised manifest the player opens directly: no ads
/// (`NONE`), client-side ads (`CSAI`) or `ABEMA_DEFAULT`. A MediaTailor or
/// unknown mode needs a server-made session manifest the player does not
/// have.
#[export]
pub fn abema_replay_stream_delivery(
    stream: AbemaReplayStream,
    playable: Vec<AbemaReplayDelivery>,
) -> Option<AbemaReplayDelivery> {
    if stream.system_id != CUSTOM_SYSTEM_ID
        || !["NONE", "CSAI", "ABEMA_DEFAULT"].contains(&stream.ad_mode.as_str())
    {
        return None;
    }
    playable.into_iter().find(|delivery| {
        stream.technology == delivery.technology() && stream.raw_key == delivery.raw_key()
    })
}

/// Whether a replay may play this stream as the DASH Clear Key delivery
/// ([`abema_replay_stream_delivery`] with only
/// [`AbemaReplayDelivery::DashCustomClearKey`]; Android's
/// `native-bootstrap.js` `nativeFilter`, the web's protected binding).
#[export]
pub fn abema_replay_stream_allowed(stream: AbemaReplayStream) -> bool {
    abema_replay_stream_delivery(stream, vec![AbemaReplayDelivery::DashCustomClearKey]).is_some()
}

/// One pair the provider's manifest-query builder (`getManifestQuery`) adds
/// to a replay's advertised manifest, as it gives it: not encoded.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaQueryPair {
    pub name: String,
    pub value: String,
}

/// Whether a replay's selected manifest is the provider's advertised one
/// with only the provider's manifest-query pairs, the media token and
/// ClearKey added (#1373): both pass [`AbemaMediaSource::Episode`], on the
/// same host and path, the advertised query has no `t`, `enc` or `dtid`,
/// and the selected query is exactly the advertised pairs as written, each
/// `manifest_query` pair (its value once decoded), `t` (the token once
/// decoded) and `enc=clear`. The `manifest_query` names are unique and none
/// is `t`, `enc`, `dtid` or advertised.
#[export]
pub fn abema_replay_source_bound(
    url: String,
    advertised: String,
    episode_id: String,
    media_token: String,
    manifest_query: Vec<AbemaQueryPair>,
) -> bool {
    abema_replay_delivery_source_bound(
        AbemaReplayDelivery::DashCustomClearKey,
        url,
        advertised,
        episode_id,
        media_token,
        manifest_query,
    )
}

/// [`abema_replay_source_bound`] for a `delivery`: the selected and
/// advertised manifests end in the delivery's manifest file (`.mpd` for
/// DASH, `.m3u8` for HLS). The query is the same for both: the provider's
/// own URL builder adds `enc=clear` for the custom system whatever the
/// technology (#1646).
#[export]
pub fn abema_replay_delivery_source_bound(
    delivery: AbemaReplayDelivery,
    url: String,
    advertised: String,
    episode_id: String,
    media_token: String,
    manifest_query: Vec<AbemaQueryPair>,
) -> bool {
    let source = AbemaMediaSource::Episode { episode_id };
    let manifest = delivery.manifest();
    if source_verdict(&url, &source, Some(&media_token), manifest).is_err() {
        return false;
    }
    let (Ok(selected), Some(original)) = (
        media_url(&url, MAX_MEDIA_URL),
        advertised_replay(&advertised, &source, manifest),
    ) else {
        return false;
    };
    let Some(chosen) = replay_query(selected.query.unwrap_or(""), Some(&media_token)) else {
        return false;
    };
    let added = manifest_query.iter().enumerate().all(|(at, pair)| {
        let name = pair.name.as_str();
        !["t", "enc", "dtid"].contains(&name)
            && !original.pairs.iter().any(|(seen, _)| *seen == name)
            && !manifest_query[..at].iter().any(|seen| seen.name == name)
            && chosen.iter().any(|(seen, raw)| {
                *seen == name && form_decoded(raw).as_deref() == Some(pair.value.as_str())
            })
    });
    selected.host == original.host
        && selected.path == original.path
        && chosen.len() == original.pairs.len() + manifest_query.len() + 2
        && original.pairs.iter().all(|pair| chosen.contains(pair))
        && added
}

struct Advertised<'a> {
    host: &'a str,
    path: &'a str,
    pairs: Vec<(&'a str, &'a str)>,
}

/// The advertised replay manifest: the episode's path on the CDN family,
/// with a query (if any) of unique, decodable pairs and no `t`, `enc` or
/// `dtid`.
fn advertised_replay<'a>(
    text: &'a str,
    source: &AbemaMediaSource,
    manifest: &str,
) -> Option<Advertised<'a>> {
    let AbemaMediaSource::Episode { episode_id } = source else {
        return None;
    };
    let url = media_url(text, MAX_MEDIA_URL).ok()?;
    if !url.path.ends_with(manifest)
        || !url
            .path
            .split('/')
            .any(|segment| episode_segment(segment, episode_id))
    {
        return None;
    }
    let pairs = match url.query {
        None => Vec::new(),
        Some(query) => pairs(query)?,
    };
    if pairs.iter().any(|(name, _)| {
        ["t", "enc", "dtid"].contains(name) || form_decoded(name).as_deref() != Some(*name)
    }) {
        return None;
    }
    Some(Advertised {
        host: url.host,
        path: url.path,
        pairs,
    })
}

/// A file the selected manifest declares (an initialization or media
/// segment): the common form on the manifest's own CDN host, with no query
/// at all. `Source` when the manifest itself is not a media URL.
#[export]
pub fn abema_declared_media_verdict(url: String, manifest: String) -> AbemaMediaUrlVerdict {
    use AbemaMediaUrlVerdict::*;
    let Ok(source) = media_url(&manifest, MAX_MEDIA_URL) else {
        return Source;
    };
    match media_url(&url, MAX_MEDIA_URL) {
        Err(verdict) => verdict,
        Ok(file) if file.host != source.host => Authority,
        Ok(file) if file.query.is_some() => Query,
        Ok(_) => Allowed,
    }
}

/// A request an HLS player makes for a selected playlist (#1646): another
/// playlist, an initialization, a segment or the segments' key. The common
/// form on the selected playlist's own CDN host, as
/// [`abema_declared_media_verdict`], but a query is kept: an HLS address may
/// carry the stream's token. A request for the `key` may also go to ABEMA's
/// license server, within a license URL's length (#1729); nothing
/// else may. `Source` when the selected playlist itself is not a media URL.
#[export]
pub fn abema_hls_request_verdict(url: String, playlist: String, key: bool) -> AbemaMediaUrlVerdict {
    let Ok(source) = media_url(&playlist, MAX_MEDIA_URL) else {
        return AbemaMediaUrlVerdict::Source;
    };
    if key && media_url_on(&url, MAX_LICENSE_URL, |host| host == LICENSE_HOST).is_ok() {
        return AbemaMediaUrlVerdict::Allowed;
    }
    match media_url(&url, MAX_MEDIA_URL) {
        Err(verdict) => verdict,
        Ok(file) if file.host != source.host => AbemaMediaUrlVerdict::Authority,
        Ok(_) => AbemaMediaUrlVerdict::Allowed,
    }
}

/// The content a license request is for.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum AbemaLicenseBinding {
    /// The historical fixed sample: any content.
    Unbound,
    /// `ct=program` and `cid` the episode.
    Episode { episode_id: String },
    /// Exactly `t`, `ct=channel` and `cid` the channel. The modern channel
    /// context makes no license request.
    Channel { channel_id: String, modern: bool },
    /// Exactly `t`, `ct=slot` and `cid` the slot, or with `continuous`
    /// playback `ct=channel` and `cid` its channel.
    Slot {
        channel_id: String,
        slot_id: String,
        continuous: bool,
    },
}

/// Whether playback may send `method` to this ClearKey license URL for
/// `binding`: `POST` (or its `OPTIONS` preflight) to exactly
/// `https://license.p-c3-e.abema-tv.com/abematv-dash` within 4096
/// characters, with a query of `t` (the token once decoded, when the host
/// has it) and only `ct`, `cid`, `tt`, `tk` and `dt` besides: names plain
/// and unique, values non-empty, decodable and without control characters,
/// `dt` only `web_android`, and `ct` and `cid` written exactly.
#[export]
pub fn abema_license_allowed(
    url: String,
    method: String,
    binding: AbemaLicenseBinding,
    media_token: Option<String>,
) -> bool {
    license(&url, &method, &binding, media_token.as_deref()).unwrap_or(false)
}

fn license(
    text: &str,
    method: &str,
    binding: &AbemaLicenseBinding,
    token: Option<&str>,
) -> Option<bool> {
    if text.len() > MAX_LICENSE_URL || !["POST", "OPTIONS"].contains(&method) {
        return Some(false);
    }
    let query = text.strip_prefix(LICENSE_PREFIX)?.strip_prefix('?')?;
    if !(1..=MAX_CHANNEL_QUERY).contains(&query.len()) || !escaped_query(query) {
        return Some(false);
    }
    let pairs = pairs(query)?;
    let fields_fine = pairs.iter().all(|(name, raw)| {
        LICENSE_KEYS.contains(name)
            && !form_decoded(raw)
                .unwrap_or_default()
                .chars()
                .any(char::is_control)
    }) && token_matches(&pairs, token)
        && value(&pairs, "dt").is_none_or(|dt| dt == LICENSE_DEVICE);
    let exact = |ct: &str, cid: &str| {
        pairs.len() == 3 && value(&pairs, "ct") == Some(ct) && value(&pairs, "cid") == Some(cid)
    };
    let bound = match binding {
        AbemaLicenseBinding::Unbound => true,
        AbemaLicenseBinding::Episode { episode_id } => {
            identifier(episode_id, 128)
                && value(&pairs, "ct") == Some("program")
                && value(&pairs, "cid") == Some(episode_id.as_str())
        }
        AbemaLicenseBinding::Channel { channel_id, modern } => {
            !modern && identifier(channel_id, 64) && exact("channel", channel_id)
        }
        AbemaLicenseBinding::Slot {
            channel_id,
            slot_id,
            continuous,
        } => {
            identifier(channel_id, 64)
                && identifier(slot_id, 64)
                && (exact("slot", slot_id) || *continuous && exact("channel", channel_id))
        }
    };
    Some(fields_fine && bound)
}

/// Whether a license request may pass when the host cannot know which
/// content is playing (the desktop's cross-origin relief for the provider
/// frame): [`abema_license_allowed`], without a media token, bound to the
/// content the request's own `ct` and `cid` name (`program` an episode,
/// `channel` a channel, `slot` a slot whose channel is not read). A request
/// naming no content is refused.
#[export]
pub fn abema_license_request_admissible(url: String, method: String) -> bool {
    let binding = url
        .strip_prefix(LICENSE_PREFIX)
        .and_then(|rest| rest.strip_prefix('?'))
        .and_then(pairs)
        .and_then(|pairs| {
            let id = value(&pairs, "cid")?.to_owned();
            Some(match value(&pairs, "ct")? {
                "program" => AbemaLicenseBinding::Episode { episode_id: id },
                "channel" => AbemaLicenseBinding::Channel {
                    channel_id: id,
                    modern: false,
                },
                "slot" => AbemaLicenseBinding::Slot {
                    channel_id: id.clone(),
                    slot_id: id,
                    continuous: false,
                },
                _ => return None,
            })
        });
    binding.is_some_and(|binding| abema_license_allowed(url, method, binding, None))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn form_encoding_matches_java() {
        assert_eq!(form_encoded("a b+c/~é*"), "a+b%2Bc%2F%7E%C3%A9*");
        assert_eq!(canonical_form("a+b%2Bc").as_deref(), Some("a b+c"));
        assert_eq!(canonical_form("a%2bc"), None);
        assert_eq!(canonical_form("a~c"), None);
        assert_eq!(canonical_form("%FF"), None);
    }
}
