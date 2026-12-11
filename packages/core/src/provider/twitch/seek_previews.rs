//! Twitch VOD seek previews (#673), as Android's `TwitchSeekPreviews.kt`
//! read them: GQL `video(id) { seekPreviewsURL }` names a storyboard JSON
//! beside the VOD's storage on a CloudFront distribution, listing sprite
//! sheets per quality in the same directory.
//!
//! Hosts post [`twitch_seek_previews_request`] anonymously, fetch the
//! storyboard [`twitch_seek_previews_url`] names (reading a bounded body) and
//! each sheet [`twitch_storyboard`] lists, after
//! [`twitch_storyboard_sprite_allowed`].

use serde_json::Value;

use super::{TwitchPlaybackKind, twitch_playback_resource_valid};
use crate::export;
use crate::provider::route_hosts::storyboard_host;
use crate::provider::scrub::ScrubSheetGeometry;
use crate::provider::{json, text};

/// The longest storyboard address, in UTF-16 units.
const MAX_URL_UNITS: usize = 512;
/// Storyboard directory names, in characters.
const MAX_DIRECTORY: usize = 160;
/// Qualities a storyboard lists.
const MAX_QUALITIES: usize = 8;
/// Sheets of one quality.
const MAX_SHEETS: usize = 1000;

/// The longest bodies a host reads for seek previews, in bytes; a longer
/// one is refused.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct TwitchSeekPreviewLimits {
    /// The GQL answer naming the storyboard.
    pub answer_bytes: i32,
    /// The storyboard JSON.
    pub storyboard_bytes: i32,
    /// One sprite sheet image.
    pub sheet_bytes: i32,
}

/// Twitch seek preview body limits (Android's `TwitchSeekPreviews.kt`).
#[export]
pub fn twitch_seek_preview_limits() -> TwitchSeekPreviewLimits {
    TwitchSeekPreviewLimits {
        answer_bytes: 64 * 1024,
        storyboard_bytes: 64 * 1024,
        sheet_bytes: 2 * 1024 * 1024,
    }
}

/// A storyboard's sprite sheets.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TwitchStoryboard {
    pub geometry: ScrubSheetGeometry,
    /// Each sheet's address, in order.
    pub sheet_urls: Vec<String>,
}

fn video_valid(video_id: &str) -> bool {
    twitch_playback_resource_valid(TwitchPlaybackKind::Replay, video_id.to_owned())
}

/// The GQL body asking for `video_id`'s storyboard address; `None` for an
/// invalid video ID. It carries no token.
#[export]
pub fn twitch_seek_previews_request(video_id: String) -> Option<String> {
    video_valid(&video_id).then(|| {
        // A validated numeric ID and fixed query need no JSON escaping.
        format!(
            r#"{{"operationName":"TachiaiSeekPreviews","variables":{{"id":"{video_id}"}},"query":"query TachiaiSeekPreviews($id: ID!) {{ video(id: $id) {{ seekPreviewsURL }} }}"}}"#
        )
    })
}

/// The storyboard's directory (through its last `/`) when `url` is
/// `video_id`'s storyboard address: `https://` on a storyboard host
/// (`d` and 8 to 32 lowercase letters or digits, then `.cloudfront.net`),
/// no user information, port, query or fragment, and the path
/// `/{directory}/storyboards/{video_id}-info.json` with a directory of 1 to
/// 160 of `[A-Za-z0-9_-]`. As Android's `java.net.URI` reads it, an empty
/// port (`host:`) is no port.
fn storyboard_directory<'a>(url: &'a str, video_id: &str) -> Option<&'a str> {
    if !video_valid(video_id) || text::utf16_len(url) > MAX_URL_UNITS {
        return None;
    }
    let rest = url.strip_prefix("https://")?;
    let slash = rest.find('/')?;
    let (authority, path) = rest.split_at(slash);
    let host = authority.strip_suffix(':').unwrap_or(authority);
    if !storyboard_host(host) {
        return None;
    }
    let directory = path
        .strip_suffix(&format!("{video_id}-info.json"))?
        .strip_suffix("/storyboards/")?
        .strip_prefix('/')?;
    let named = (1..=MAX_DIRECTORY).contains(&directory.len())
        && directory
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'));
    named.then(|| &url[..url.len() - format!("{video_id}-info.json").len()])
}

/// The storyboard address in a GQL answer for `video_id`, or `None`: status
/// 200, a JSON object whose `errors` is absent, `null` or empty, and
/// `data.video.seekPreviewsURL` a string of at most 512 UTF-16 units that is
/// the video's storyboard address.
#[export]
pub fn twitch_seek_previews_url(status: i32, body: String, video_id: String) -> Option<String> {
    if status != 200 {
        return None;
    }
    let root = json::object(&body, usize::MAX)?;
    match root.get("errors") {
        None | Some(Value::Null) => {}
        Some(Value::Array(errors)) if errors.is_empty() => {}
        Some(_) => return None,
    }
    let url = root
        .get("data")?
        .as_object()?
        .get("video")?
        .as_object()?
        .get("seekPreviewsURL")?
        .as_str()?;
    storyboard_directory(url, &video_id).map(|_| url.to_owned())
}

/// A sheet file name of `video_id`: `{video_id}-{high|low}-{n}.jpg`, `n` 0
/// to 9999 without a leading zero. Its quality.
fn sheet_quality<'a>(name: &'a str, video_id: &str) -> Option<&'a str> {
    let rest = name.strip_prefix(video_id)?.strip_prefix('-')?;
    let rest = rest.strip_suffix(".jpg")?;
    let (quality, number) = rest.split_once('-')?;
    let numbered = (1..=4).contains(&number.len())
        && number.bytes().all(|byte| byte.is_ascii_digit())
        && (number == "0" || !number.starts_with('0'));
    (matches!(quality, "high" | "low") && numbered).then_some(quality)
}

/// A storyboard number as Java's `int` reads a JSON number (Android's
/// `JSONObject.getInt`): integers wrap to 32 bits, others truncate toward
/// zero within the `int` range. `None` for anything else; Android also read
/// numeric strings.
fn java_int(value: Option<&Value>) -> Option<i64> {
    let Some(Value::Number(number)) = value else {
        return None;
    };
    let int = match number.as_i64() {
        Some(integer) => integer as i32,
        None => number.as_f64()? as i32,
    };
    Some(i64::from(int))
}

/// One quality's sheets, `Ok(None)` when the entry is not usable, or `Err`
/// when the storyboard is malformed.
fn quality(
    entry: &Value,
    directory: &str,
    video_id: &str,
) -> Result<Option<(bool, TwitchStoryboard)>, ()> {
    let entry = entry.as_object().ok_or(())?;
    let quality = entry.get("quality").and_then(Value::as_str);
    let images = entry.get("images").and_then(Value::as_array).ok_or(())?;
    let number = |key| java_int(entry.get(key)).ok_or(());
    let (count, interval) = (number("count")?, number("interval")?);
    let (columns, rows) = (number("cols")?, number("rows")?);
    let (width, height) = (number("width")?, number("height")?);
    let Some(quality @ ("high" | "low")) = quality else {
        return Ok(None);
    };
    let names: Option<Vec<&str>> = images
        .iter()
        .map(|image| {
            image
                .as_str()
                .filter(|name| sheet_quality(name, video_id) == Some(quality))
        })
        .collect();
    let Some(names) = names else {
        return Ok(None);
    };
    let usable = (1..=MAX_SHEETS).contains(&names.len())
        && (1..=100_000).contains(&count)
        && (1..=86_400).contains(&interval)
        && (1..=64).contains(&columns)
        && (1..=64).contains(&rows)
        && (16..=1024).contains(&width)
        && (9..=1024).contains(&height);
    if !usable {
        return Ok(None);
    }
    let storyboard = TwitchStoryboard {
        geometry: ScrubSheetGeometry {
            interval_ms: interval * 1000,
            columns: columns as i32,
            rows: rows as i32,
            tile_width: width as i32,
            tile_height: height as i32,
            tile_count: Some(count as i32),
        },
        sheet_urls: names
            .iter()
            .map(|name| format!("{directory}{name}"))
            .collect(),
    };
    Ok(Some((quality == "high", storyboard)))
}

/// The sheets of the storyboard at `info_url` (`video_id`'s storyboard
/// address) with JSON `body`, preferring the larger `high` sheets, or `None`
/// when it lists nothing usable.
///
/// The body is an array of 1 to 8 qualities. Each is an object with
/// `images` and the integers `count`, `interval`, `cols`, `rows`, `width` and
/// `height` (read as Java's `int`), or the storyboard is refused. A quality
/// is used when it is `high` or `low` and lists 1 to 1000 of the video's
/// sheet names of that quality, 1 to 100,000 tiles, an interval of 1 second
/// to a day, 1 to 64 columns and rows and tiles 16 to 1024 wide and 9 to
/// 1024 high. Sheets are in the storyboard's directory.
#[export]
pub fn twitch_storyboard(
    info_url: String,
    body: String,
    video_id: String,
) -> Option<TwitchStoryboard> {
    let directory = storyboard_directory(&info_url, &video_id)?;
    let body = body.strip_prefix('\u{feff}').unwrap_or(&body);
    let Ok(Value::Array(entries)) = serde_json::from_str::<Value>(body) else {
        return None;
    };
    if !(1..=MAX_QUALITIES).contains(&entries.len()) {
        return None;
    }
    let candidates: Vec<(bool, TwitchStoryboard)> = entries
        .iter()
        .map(|entry| quality(entry, directory, &video_id))
        .collect::<Result<Vec<_>, ()>>()
        .ok()?
        .into_iter()
        .flatten()
        .collect();
    let high = candidates.iter().position(|(high, _)| *high).unwrap_or(0);
    candidates
        .into_iter()
        .nth(high)
        .map(|(_, storyboard)| storyboard)
}

/// Whether `url` is one of `video_id`'s sheets in the directory of the
/// storyboard at `info_url`.
#[export]
pub fn twitch_storyboard_sprite_allowed(info_url: String, video_id: String, url: String) -> bool {
    storyboard_directory(&info_url, &video_id).is_some_and(|directory| {
        url.strip_prefix(directory)
            .is_some_and(|name| sheet_quality(name, &video_id).is_some())
    })
}
