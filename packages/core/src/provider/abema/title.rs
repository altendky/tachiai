//! A program's and a broadcast slot's titles (#1300), as Android's metadata
//! runtime read them in `metadata-runtime.js` (`parseEpisodeText` and its
//! slot operation) before the page became a fetch wrapper: the answer names
//! exactly the requested identity and states a title that is already
//! trimmed.
//!
//! Hosts request the URL [`crate::abema_request_url`] builds and pass the
//! 200 body. The title and the listed length come out (#1990). [`abema_title_valid`] is the title
//! and name rule Android's catalog pages apply to what they list (#1554).

use super::source::ANSWER;
use super::{AbemaResponseError, projection, reply, valid_id};
use crate::catalog::FindStreamsField;
use crate::export;
use crate::provider::strict::Strict;
use crate::provider::text;

const INVALID: AbemaResponseError = AbemaResponseError::InvalidResponse;
/// A title's length, in UTF-16 units.
const MAX_TITLE_UNITS: usize = 160;
/// A group's name, in UTF-16 units.
const MAX_NAME_UNITS: usize = 64;

/// What an ABEMA text names, for [`abema_title_valid`].
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaTitleKind {
    /// An episode's, slot's, season's or search hit's title, or a search
    /// query: at most 160 UTF-16 units.
    Title,
    /// An episode group's or a search result group's name: at most 64.
    Name,
}

/// Whether `text` is a title of `kind` as Android's catalog pages check one
/// (`safeAbemaSeriesText`): 1 to 160 UTF-16 units (a name 64), not
/// surrounded by white space as Kotlin's `trim` finds it, without a control
/// or format character in any plane. A host whose strings may hold a lone
/// surrogate refuses such text itself.
#[export]
pub fn abema_title_valid(text: String, kind: AbemaTitleKind) -> bool {
    let max = match kind {
        AbemaTitleKind::Title => MAX_TITLE_UNITS,
        AbemaTitleKind::Name => MAX_NAME_UNITS,
    };
    projection::safe_text(&text, max)
}

/// A string of 1 to 160 UTF-16 units, without a control or format
/// character, that JavaScript's `trim` leaves unchanged.
fn exact_title(value: Option<&Strict>) -> Result<String, AbemaResponseError> {
    let title = reply::string(value).ok_or(INVALID)?;
    if !(1..=MAX_TITLE_UNITS).contains(&text::utf16_len(title))
        || title.trim_matches(reply::js_space) != title
        || title
            .chars()
            .any(|character| character.is_control() || text::is_format(character))
    {
        return Err(INVALID);
    }
    Ok(title.to_owned())
}

/// The longest length read, 7 days in seconds.
const MAX_LENGTH_SECONDS: i64 = 604_800;

/// What a refresh reads of an ABEMA episode or slot (#1990).
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AbemaRefreshedMetadata {
    pub title: String,
    /// The listed length; `None` when the answer states none, which the
    /// host saves as unread.
    pub duration_seconds: Option<i64>,
}

fn length(seconds: Option<i64>) -> Option<i64> {
    seconds.filter(|seconds| (1..=MAX_LENGTH_SECONDS).contains(seconds))
}

/// The fields an ABEMA episode or slot refresh leaves unread (#1990): it
/// never reads availability or a scheduled start, and reads the length only
/// when the answer states one. A missing length is not known to be none.
#[export]
pub fn abema_refreshed_unread(metadata: AbemaRefreshedMetadata) -> Vec<FindStreamsField> {
    let mut unread = vec![
        FindStreamsField::Availability,
        FindStreamsField::ScheduledStart,
    ];
    if metadata.duration_seconds.is_none() {
        unread.push(FindStreamsField::Duration);
    }
    unread
}

/// `GET /v1/video/programs/{episodeId}`: the program's `episode.title` and
/// the length `info.duration` in seconds, as the series content list states
/// it. The answer (at most 512 KiB) is an object whose `id` is `episode_id`
/// and whose `episode` is an object; the title is 1 to 160 UTF-16 units
/// without a control or format character or surrounding white space. A
/// length that is missing or not 1 second to 7 days is `None`. Other fields
/// are not read.
#[export]
pub fn abema_program_metadata(
    body_text: String,
    episode_id: String,
) -> Result<AbemaRefreshedMetadata, AbemaResponseError> {
    let root = reply::parse(&body_text, ANSWER)?;
    if !valid_id(&episode_id, 128)
        || !root.is_object()
        || reply::string(root.get("id")) != Some(episode_id.as_str())
    {
        return Err(INVALID);
    }
    let episode = reply::record(root.get("episode")).ok_or(INVALID)?;
    Ok(AbemaRefreshedMetadata {
        title: exact_title(episode.get("title"))?,
        duration_seconds: length(
            reply::record(root.get("info"))
                .and_then(|info| reply::safe_integer(info.get("duration"))),
        ),
    })
}

/// `GET /v1/media/slots/{slotId}?include=payperview`: the slot's `title`
/// and its span `endAt` − `startAt` (epoch seconds), as the timetable lists
/// a slot's length. The answer (at most 512 KiB) is an object whose `slot`
/// object's `id` is `slot_id` and `channelId` is `channel_id`; the title is
/// 1 to 160 UTF-16 units without a control or format character or
/// surrounding white space. A span that is missing or not 1 second to 7
/// days is `None`. Other fields are not read.
#[export]
pub fn abema_slot_metadata(
    body_text: String,
    channel_id: String,
    slot_id: String,
) -> Result<AbemaRefreshedMetadata, AbemaResponseError> {
    let root = reply::parse(&body_text, ANSWER)?;
    let slot = reply::record(reply::record(Some(&root)).and_then(|root| root.get("slot")))
        .ok_or(INVALID)?;
    if !valid_id(&channel_id, 64)
        || !valid_id(&slot_id, 64)
        || reply::string(slot.get("id")) != Some(slot_id.as_str())
        || reply::string(slot.get("channelId")) != Some(channel_id.as_str())
    {
        return Err(INVALID);
    }
    let start = reply::safe_integer(slot.get("startAt"));
    let end = reply::safe_integer(slot.get("endAt"));
    Ok(AbemaRefreshedMetadata {
        title: exact_title(slot.get("title"))?,
        duration_seconds: length(start.zip(end).map(|(start, end)| end - start)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_are_exact() {
        let program = |title: &str| {
            abema_program_metadata(
                serde_json::json!({ "id": "p", "episode": { "title": title } }).to_string(),
                "p".to_owned(),
            )
            .map(|metadata| metadata.title)
        };
        assert_eq!(program("Title 雪 😀"), Ok("Title 雪 😀".to_owned()));
        assert_eq!(program(" Title"), Err(INVALID));
        assert_eq!(program("Title\u{3000}"), Err(INVALID));
        assert_eq!(program("Ti\u{200b}tle"), Err(INVALID));
        assert_eq!(program(""), Err(INVALID));
        assert_eq!(program(&"😀".repeat(80)), Ok("😀".repeat(80)));
        assert_eq!(program(&"😀".repeat(81)), Err(INVALID));
    }
}
