//! ABEMA timeline thumbnails (#673), as Android's
//! `AbemaTimelineThumbnails.kt` reads them: slots and video programs carry a
//! public `timelineThumbComponent` whose prefix names sprites
//! `{prefix}/{600·k}.png`, one per 10 minutes, of 10 × 6 tiles of 192 × 108,
//! one tile per 10 s. Hosts fetch each sheet through the feed's route after
//! [`abema_timeline_sprite_allowed`].

use crate::export;
use crate::provider::scrub::ScrubSheetGeometry;
use crate::provider::text;

use super::valid_id;

/// The sprites' host.
const HOST: &str = "image.p-c2-x.abema-tv.com";
/// The longest prefix, in UTF-16 units.
const MAX_PREFIX_UNITS: usize = 512;
/// Slot and program IDs, in characters.
const MAX_ID: usize = 128;
/// The recording directory under the slot or program, in characters.
const MAX_RECORDING: usize = 64;
/// Seconds of the item one sheet covers.
const SHEET_SECONDS: i64 = 600;
/// The host's resizer, as ABEMA's web player uses it: a 1280-wide sheet
/// (tiles of 128 × 72) of about 80 KB instead of about 300 KB.
const RESIZE: &str = "?width=1280&quality=50";
/// Sheet offsets are at most nine digits of seconds.
const MAX_SHEET_SECONDS: i64 = 999_999_999;
/// The longest sheet image a host reads, in bytes.
const SHEET_BYTES: i32 = 2 * 1024 * 1024;

/// What a timeline belongs to.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaTimelineKind {
    /// A broadcast slot (`slots`).
    Slot,
    /// A video program (`programs`).
    Program,
}

/// The timeline prefix `raw` (the bootstrap's `timelineThumbComponent`) when
/// it belongs to the selected slot or program `id`, otherwise `None`: at most
/// 512 UTF-16 units, exactly
/// `https://image.p-c2-x.abema-tv.com/media/{slots|programs}/{id}/` and then
/// 1 to 64 of `[A-Za-z0-9_-]` and `/timeline`. IDs are
/// `[A-Za-z0-9][A-Za-z0-9_-]*`, at most 128 characters.
#[export]
pub fn abema_timeline_prefix(
    raw: Option<String>,
    kind: AbemaTimelineKind,
    id: String,
) -> Option<String> {
    let raw = raw?;
    if text::utf16_len(&raw) > MAX_PREFIX_UNITS || !valid_id(&id, MAX_ID) {
        return None;
    }
    let path = match kind {
        AbemaTimelineKind::Slot => "slots",
        AbemaTimelineKind::Program => "programs",
    };
    let recording = raw
        .strip_prefix(&format!("https://{HOST}/media/{path}/{id}/"))?
        .strip_suffix("/timeline")?;
    let named = (1..=MAX_RECORDING).contains(&recording.len())
        && recording
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'));
    named.then_some(raw)
}

/// The timeline sheets' layout: 10 × 6 tiles of 192 × 108, one per 10
/// seconds, running to the item's end.
#[export]
pub fn abema_timeline_geometry() -> ScrubSheetGeometry {
    ScrubSheetGeometry {
        interval_ms: 10_000,
        columns: 10,
        rows: 6,
        tile_width: 192,
        tile_height: 108,
        tile_count: None,
    }
}

/// How much of the timeline a host reads (#1554).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaTimelineLimits {
    /// One sheet image, in bytes; a longer one is refused.
    pub sheet_bytes: i32,
}

/// How much of the timeline a host reads: a sheet image of at most 2 MiB
/// (Android's `AbemaTimelineThumbnails.kt`).
#[export]
pub fn abema_timeline_limits() -> AbemaTimelineLimits {
    AbemaTimelineLimits {
        sheet_bytes: SHEET_BYTES,
    }
}

/// The address of sheet `index` (from 0) under `prefix`
/// ([`abema_timeline_prefix`]): `{prefix}/{600·index}.png` with the
/// resizer's query. `None` past the sheets
/// [`abema_timeline_sprite_allowed`] admits.
#[export]
pub fn abema_timeline_sheet_url(prefix: String, index: i32) -> Option<String> {
    let seconds = SHEET_SECONDS * i64::from(index);
    (0..=MAX_SHEET_SECONDS)
        .contains(&seconds)
        .then(|| format!("{prefix}/{seconds}.png{RESIZE}"))
}

/// Whether `url` is one of `prefix`'s sheets: `{prefix}/{seconds}.png` with
/// the resizer's query, the seconds a multiple of 600 of at most nine digits
/// without a leading zero.
#[export]
pub fn abema_timeline_sprite_allowed(prefix: String, url: String) -> bool {
    let seconds = url
        .strip_prefix(prefix.as_str())
        .and_then(|rest| rest.strip_prefix('/'))
        .and_then(|rest| rest.strip_suffix(RESIZE))
        .and_then(|rest| rest.strip_suffix(".png"));
    seconds.is_some_and(|seconds| {
        (1..=9).contains(&seconds.len())
            && seconds.bytes().all(|byte| byte.is_ascii_digit())
            && (seconds == "0" || !seconds.starts_with('0'))
            && seconds
                .parse::<i64>()
                .is_ok_and(|value| value % SHEET_SECONDS == 0)
    })
}

/// Whether `url` may be a timeline sheet of any slot or program: a sheet
/// [`abema_timeline_sprite_allowed`] admits under a prefix
/// [`abema_timeline_prefix`] admits for the slot or program the address
/// itself names. Only for a layer that sees addresses without the item they
/// belong to (the desktop app's request relief), beneath a viewer that
/// checks its own item's prefix.
#[export]
pub fn abema_timeline_sprite_possible(url: String) -> bool {
    let Some((prefix, _)) = url.rsplit_once('/') else {
        return false;
    };
    let Some(rest) = prefix.strip_prefix(&format!("https://{HOST}/media/")) else {
        return false;
    };
    let item = rest
        .strip_prefix("slots/")
        .map(|rest| (AbemaTimelineKind::Slot, rest))
        .or_else(|| {
            rest.strip_prefix("programs/")
                .map(|rest| (AbemaTimelineKind::Program, rest))
        });
    let Some((kind, Some((id, _)))) = item.map(|(kind, rest)| (kind, rest.split_once('/'))) else {
        return false;
    };
    abema_timeline_prefix(Some(prefix.to_owned()), kind, id.to_owned())
        .is_some_and(|prefix| abema_timeline_sprite_allowed(prefix, url.clone()))
}
