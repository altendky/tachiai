//! The HLS recorder of a live feed's rewind buffer (#618), from Android's
//! `NativeHlsLiveRecorder.kt`. A live media playlist is a sliding window.
//! This keeps the segments the provider has dropped in the playlist the
//! player sees, while the host's segment cache holds their bodies, so a held
//! feed can sit further behind live than the provider allows.
//!
//! - Only segments a playlist declared are kept, and only while their bodies
//!   are cached. They are listed with their original duration, date and
//!   discontinuity, and nothing else of the provider's playlist changes.
//! - The playlist's start never moves backwards, so each refresh stays newer
//!   than the last one the player saw.
//! - A segment recorded in another rendition of the same feed stands in when
//!   the rendition in use has none for that sequence number, so an adaptive
//!   switch while held does not fall out of the recorded history.
//! - Any other playlist shape (multivariant, ended, event/VOD, byte ranges,
//!   initialization maps, partial segments, keys) is left unchanged.
//!
//! The host resolves each segment reference against the playlist's URL the
//! way its own player does ([`hls_recorder_references`]), passes the
//! recorder's state back in on every refresh ([`hls_recorder_rewrite`]),
//! publishes the declared segments to its cache and logs the closed
//! [`HlsRecorderRefresh`]. URLs stay in memory: never log them.

use std::collections::{BTreeMap, HashSet};

use crate::export;
use crate::provider::kotlin_space;
use crate::timing::LIVE_REWIND_MAX_SPAN_MS;

/// Media playlists one feed's recorder remembers, least recently used first out.
const MAX_RENDITIONS: usize = 16;
/// Segments remembered per rendition.
const MAX_ENTRIES: usize = 2048;
/// Retained segments listed ahead of the provider's.
const MAX_PREPENDED: usize = 1024;
/// The player refuses a rewritten playlist over 512 KiB; the rewrite stays
/// under 480 KiB (UTF-16 units, as Android counts).
const MAX_TEXT: usize = 480 * 1024;
/// History older than the longest span a cache could keep, and this, is dropped.
const PRUNE_BEYOND_SPAN_MS: i64 = 60_000;
/// A refresh like the last logged one is logged again after this long.
const REPORT_INTERVAL_MS: i64 = 10_000;

const MEDIA_SEQUENCE: &str = "#EXT-X-MEDIA-SEQUENCE:";
const DISCONTINUITY_SEQUENCE: &str = "#EXT-X-DISCONTINUITY-SEQUENCE:";
const DISCONTINUITY: &str = "#EXT-X-DISCONTINUITY";
const UNSUPPORTED: [&str; 14] = [
    "#EXT-X-STREAM-INF",
    "#EXT-X-I-FRAME-STREAM-INF",
    "#EXT-X-ENDLIST",
    "#EXT-X-PLAYLIST-TYPE",
    "#EXT-X-MAP",
    "#EXT-X-BYTERANGE",
    "#EXT-X-PART",
    "#EXT-X-PRELOAD-HINT",
    "#EXT-X-SKIP",
    "#EXT-X-SERVER-CONTROL",
    "#EXT-X-RENDITION-REPORT",
    "#EXT-X-KEY",
    "#EXT-X-I-FRAMES-ONLY",
    "#EXT-X-GAP",
];
/// Tags that begin a media segment's block; retained segments go first.
const SEGMENT_TAGS: [&str; 3] = ["#EXTINF:", "#EXT-X-PROGRAM-DATE-TIME:", "#EXT-X-DATERANGE:"];

/// One segment a rendition's playlist declared.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct HlsRecorderEntry {
    /// Its media sequence number.
    pub sequence: i64,
    /// Its absolute URL, as the host resolved it. Never log it.
    pub uri: String,
    /// Its `#EXTINF` line.
    pub info: String,
    /// Its `#EXT-X-PROGRAM-DATE-TIME` line, if any.
    pub date_time: Option<String>,
    /// Whether an `#EXT-X-DISCONTINUITY` precedes it.
    pub discontinuity: bool,
    /// Its discontinuity number on the feed's one numbering.
    pub discontinuity_number: i64,
    /// Its span on the feed's one recorder clock.
    pub start_ms: i64,
    pub end_ms: i64,
}

/// What the recorder remembers of one media playlist (a rendition).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct HlsRecorderRendition {
    /// The host's key for the playlist: its URL. Never log it.
    pub key: String,
    /// Its closed diagnostic number, from 1 in the order first seen.
    pub index: i32,
    /// Its declared segments, by ascending sequence number.
    pub entries: Vec<HlsRecorderEntry>,
    /// The first sequence number listed last time; the start never moves back.
    pub first_emitted: Option<i64>,
    /// When it was last refreshed, on the recorder's own counter.
    pub used: i64,
}

/// One live feed's recorder. Start with the empty state and pass each
/// rewrite's state into the next.
#[export]
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct HlsRecorderState {
    /// Renditions in the order first seen.
    pub renditions: Vec<HlsRecorderRendition>,
    /// The end of the newest segment declared, on the recorder clock.
    pub newest_end_ms: Option<i64>,
    pub uses: i64,
    pub rendition_count: i32,
}

/// Why listing retained segments stopped at the oldest one listed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum HlsRecorderStop {
    /// The oldest segment listed before; the start never moves back.
    PreviousStart,
    /// No segment of this sequence number was ever declared to the recorder.
    NotDeclared,
    /// Declared but not cached: never recorded, or evicted by bytes.
    NotCached,
    /// Evicted at the buffer's horizon, as sized.
    Horizon,
    Discontinuity,
    Size,
    Count,
    SequenceStart,
}

/// What happened to history that does not join this refresh.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum HlsRecorderReset {
    None,
    RestartedSequence,
    NoOverlap,
}

/// One refresh, as closed diagnostics: counts, sequence numbers and reasons,
/// never a URL.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct HlsRecorderRefresh {
    pub rendition: i32,
    pub provider_segments: i32,
    pub provider_cached: i32,
    pub retained: i32,
    pub retained_ms: i64,
    pub first_sequence: i64,
    pub discontinuity_sequence: i64,
    pub stop: HlsRecorderStop,
    pub reset: HlsRecorderReset,
}

/// One segment the rewritten playlist lists, for the host's cache.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct HlsRecordedSegment {
    pub uri: String,
    /// The key of the rendition that declared it.
    pub rendition: String,
    pub start_ms: i64,
    pub end_ms: i64,
    /// Its media sequence number in the rewritten playlist.
    pub sequence: i64,
}

/// What the host publishes to its cache after a rewrite: every listed
/// segment, and the provider's own window (the listed provider durations).
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct HlsRecorderPublish {
    pub segments: Vec<HlsRecordedSegment>,
    pub window_ms: i64,
}

/// One refresh of a media playlist.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct HlsRecorderInput {
    pub state: HlsRecorderState,
    /// The playlist's key: its URL.
    pub rendition: String,
    /// The playlist's text after provider normalization.
    pub text: String,
    /// Each of [`hls_recorder_references`]' references, resolved by the
    /// host to an absolute URL, in order.
    pub uris: Vec<String>,
    /// The declared URLs whose bodies the cache holds.
    pub cached: Vec<String>,
    /// How much history the cache keeps behind its newest media.
    pub retention_span_ms: i64,
}

/// A refresh's result. `text` is the playlist to give the player, or none
/// to give it the provider's text unchanged. The state always carries on.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct HlsRecorderRewrite {
    pub state: HlsRecorderState,
    pub text: Option<String>,
    /// What to publish to the cache, before logging.
    pub publish: Option<HlsRecorderPublish>,
    pub refresh: Option<HlsRecorderRefresh>,
}

/// Kotlin's `String.length`: UTF-16 units.
fn units(text: &str) -> usize {
    text.encode_utf16().count()
}

/// Kotlin's `lines()`: split at CRLF, LF or CR.
fn lines(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let bytes = text.as_bytes();
    let mut start = 0;
    let mut at = 0;
    while at < bytes.len() {
        match bytes[at] {
            b'\n' => {
                out.push(&text[start..at]);
                at += 1;
                start = at;
            }
            b'\r' => {
                out.push(&text[start..at]);
                at += if bytes.get(at + 1) == Some(&b'\n') {
                    2
                } else {
                    1
                };
                start = at;
            }
            _ => at += 1,
        }
    }
    out.push(&text[start..]);
    out
}

/// `[0-9]{1,18}`.
fn number(text: &str) -> Option<i64> {
    let valid = (1..=18).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_digit());
    valid.then(|| text.parse().ok()).flatten()
}

/// `[0-9]{1,5}(\.[0-9]{1,9})?` seconds as milliseconds, truncated.
fn duration_ms(text: &str) -> Option<i64> {
    let (whole, fraction) = match text.split_once('.') {
        Some((whole, fraction)) => (whole, Some(fraction)),
        None => (text, None),
    };
    let digits = |part: &str, max: usize| {
        (1..=max).contains(&part.len()) && part.bytes().all(|byte| byte.is_ascii_digit())
    };
    if !digits(whole, 5) || !fraction.is_none_or(|fraction| digits(fraction, 9)) {
        return None;
    }
    let mut ms = whole.parse::<i64>().ok()? * 1000;
    let fraction = fraction.unwrap_or("");
    for (place, scale) in [100, 10, 1].into_iter().enumerate() {
        if let Some(digit) = fraction.as_bytes().get(place) {
            ms += i64::from(digit - b'0') * scale;
        }
    }
    Some(ms)
}

struct Segment<'a> {
    sequence: i64,
    reference: &'a str,
    info: &'a str,
    duration_ms: i64,
    date_time: Option<&'a str>,
    discontinuity: bool,
    relative_discontinuity: i64,
}

struct Playlist<'a> {
    lines: Vec<&'a str>,
    first_segment_line: usize,
    sequence_lines: Vec<usize>,
    discontinuity_sequence: Option<i64>,
    segments: Vec<Segment<'a>>,
}

fn parse(text: &str) -> Option<Playlist<'_>> {
    if !text.starts_with("#EXTM3U") {
        return None;
    }
    let lines: Vec<&str> = lines(text)
        .into_iter()
        .map(|line| line.trim_end_matches(kotlin_space))
        .collect();
    let mut media_sequence: Option<i64> = None;
    let mut discontinuity_sequence: Option<i64> = None;
    let mut target = false;
    let mut sequence_lines = Vec::new();
    let mut first_segment_line: Option<usize> = None;
    let mut info: Option<&str> = None;
    let mut duration = 0;
    let mut date_time: Option<&str> = None;
    let mut discontinuity = false;
    let mut relative = 0;
    let mut segments: Vec<Segment> = Vec::new();
    for (index, line) in lines.iter().copied().enumerate() {
        if line.is_empty() {
            continue;
        }
        if UNSUPPORTED.iter().any(|tag| line.starts_with(tag)) {
            return None;
        }
        let mut starts_segment = || {
            first_segment_line.get_or_insert(index);
        };
        if let Some(value) = line.strip_prefix(MEDIA_SEQUENCE) {
            if !segments.is_empty() || media_sequence.is_some() {
                return None;
            }
            media_sequence = Some(number(value.trim_matches(kotlin_space))?);
            sequence_lines.push(index);
        } else if let Some(value) = line.strip_prefix(DISCONTINUITY_SEQUENCE) {
            if !segments.is_empty() || discontinuity_sequence.is_some() {
                return None;
            }
            discontinuity_sequence = Some(number(value.trim_matches(kotlin_space))?);
            sequence_lines.push(index);
        } else if line.starts_with("#EXT-X-TARGETDURATION:") {
            target = true;
        } else if line == DISCONTINUITY {
            starts_segment();
            discontinuity = true;
            relative += 1;
        } else if let Some(value) = line.strip_prefix("#EXTINF:") {
            starts_segment();
            if info.is_some() {
                return None;
            }
            let seconds = value
                .split(',')
                .next()
                .unwrap_or("")
                .trim_matches(kotlin_space);
            if units(line) > 1024 {
                return None;
            }
            duration = duration_ms(seconds)?;
            if !(1..=600_000).contains(&duration) {
                return None;
            }
            info = Some(line);
        } else if line.starts_with("#EXT-X-PROGRAM-DATE-TIME:") {
            starts_segment();
            if units(line) > 256 {
                return None;
            }
            date_time = Some(line);
        } else if SEGMENT_TAGS.iter().any(|tag| line.starts_with(tag)) {
            starts_segment();
        } else if line.starts_with('#') {
        } else {
            let segment_info = info?;
            if units(line) > 4096 || segments.len() >= 4096 {
                return None;
            }
            segments.push(Segment {
                sequence: media_sequence.unwrap_or(0) + segments.len() as i64,
                reference: line.trim_matches(kotlin_space),
                info: segment_info,
                duration_ms: duration,
                date_time,
                discontinuity,
                relative_discontinuity: relative,
            });
            info = None;
            date_time = None;
            discontinuity = false;
        }
    }
    let first_segment_line = first_segment_line?;
    if !target || segments.is_empty() || info.is_some() {
        return None;
    }
    if media_sequence.unwrap_or(0) > i64::MAX / 2 {
        return None;
    }
    Some(Playlist {
        lines,
        first_segment_line,
        sequence_lines,
        discontinuity_sequence,
        segments,
    })
}

/// The segment references of a live media playlist the recorder supports,
/// trimmed, in order; none for any other shape (which the host leaves
/// unchanged). The host resolves each against the playlist's URL as its
/// player does, and gives up (leaving the text unchanged) when one does not
/// resolve to an absolute URL.
#[export]
pub fn hls_recorder_references(text: String) -> Option<Vec<String>> {
    let playlist = parse(&text)?;
    Some(
        playlist
            .segments
            .iter()
            .map(|segment| segment.reference.to_owned())
            .collect(),
    )
}

#[derive(Clone)]
struct Entry {
    uri: String,
    info: String,
    date_time: Option<String>,
    discontinuity: bool,
    discontinuity_number: i64,
    start_ms: i64,
    end_ms: i64,
}

struct Rendition {
    key: String,
    index: i32,
    entries: BTreeMap<i64, Entry>,
    first_emitted: Option<i64>,
    used: i64,
}

impl From<HlsRecorderRendition> for Rendition {
    fn from(value: HlsRecorderRendition) -> Self {
        Self {
            key: value.key,
            index: value.index,
            entries: value
                .entries
                .into_iter()
                .map(|entry| {
                    let sequence = entry.sequence;
                    let entry = Entry {
                        uri: entry.uri,
                        info: entry.info,
                        date_time: entry.date_time,
                        discontinuity: entry.discontinuity,
                        discontinuity_number: entry.discontinuity_number,
                        start_ms: entry.start_ms,
                        end_ms: entry.end_ms,
                    };
                    (sequence, entry)
                })
                .collect(),
            first_emitted: value.first_emitted,
            used: value.used,
        }
    }
}

impl From<Rendition> for HlsRecorderRendition {
    fn from(value: Rendition) -> Self {
        Self {
            key: value.key,
            index: value.index,
            entries: value
                .entries
                .into_iter()
                .map(|(sequence, entry)| HlsRecorderEntry {
                    sequence,
                    uri: entry.uri,
                    info: entry.info,
                    date_time: entry.date_time,
                    discontinuity: entry.discontinuity,
                    discontinuity_number: entry.discontinuity_number,
                    start_ms: entry.start_ms,
                    end_ms: entry.end_ms,
                })
                .collect(),
            first_emitted: value.first_emitted,
            used: value.used,
        }
    }
}

struct Recorder {
    renditions: Vec<Rendition>,
    newest_end_ms: Option<i64>,
    uses: i64,
    rendition_count: i32,
}

impl Recorder {
    fn into_state(self) -> HlsRecorderState {
        HlsRecorderState {
            renditions: self.renditions.into_iter().map(Into::into).collect(),
            newest_end_ms: self.newest_end_ms,
            uses: self.uses,
            rendition_count: self.rendition_count,
        }
    }

    /// Entries older than any span the cache could keep are dropped.
    fn prune(&mut self) {
        let Some(newest) = self.newest_end_ms else {
            return;
        };
        let horizon = newest - LIVE_REWIND_MAX_SPAN_MS - PRUNE_BEYOND_SPAN_MS;
        for rendition in &mut self.renditions {
            rendition.entries.retain(|_, entry| entry.end_ms >= horizon);
            while rendition.entries.len() > MAX_ENTRIES {
                rendition.entries.pop_first();
            }
        }
    }
}

fn entry_lines(entry: &Entry) -> Vec<&str> {
    let mut out = Vec::with_capacity(4);
    if entry.discontinuity {
        out.push(DISCONTINUITY);
    }
    if let Some(date_time) = &entry.date_time {
        out.push(date_time);
    }
    out.push(&entry.info);
    out.push(&entry.uri);
    out
}

/// Rewrite one refresh of a live media playlist, keeping the segments the
/// provider dropped while their bodies are cached (#618).
#[export]
pub fn hls_recorder_rewrite(input: HlsRecorderInput) -> HlsRecorderRewrite {
    let unchanged = |state| HlsRecorderRewrite {
        state,
        text: None,
        publish: None,
        refresh: None,
    };
    let text = input.text.clone();
    let Some(playlist) = parse(&text) else {
        return unchanged(input.state);
    };
    if playlist.segments.len() != input.uris.len() {
        return unchanged(input.state);
    }
    let original = input.state.clone();
    match rewrite(input, &playlist) {
        Some(rewrite) => rewrite,
        // Arithmetic overflow, which no real playlist reaches.
        None => unchanged(original),
    }
}

fn rewrite(input: HlsRecorderInput, playlist: &Playlist) -> Option<HlsRecorderRewrite> {
    let state = input.state;
    let mut recorder = Recorder {
        renditions: state.renditions.into_iter().map(Into::into).collect(),
        newest_end_ms: state.newest_end_ms,
        uses: state.uses,
        rendition_count: state.rendition_count,
    };
    let key = input.rendition;
    let cached: HashSet<&str> = input.cached.iter().map(String::as_str).collect();
    let segments = &playlist.segments;

    if !recorder
        .renditions
        .iter()
        .any(|rendition| rendition.key == key)
    {
        recorder.rendition_count = recorder.rendition_count.checked_add(1)?;
        recorder.renditions.push(Rendition {
            key: key.clone(),
            index: recorder.rendition_count,
            entries: BTreeMap::new(),
            first_emitted: None,
            used: 0,
        });
    }
    recorder.uses = recorder.uses.checked_add(1)?;
    let uses = recorder.uses;
    let own_at = |recorder: &Recorder| {
        recorder
            .renditions
            .iter()
            .position(|rendition| rendition.key == key)
            .expect("the rendition was added")
    };
    let at = own_at(&recorder);
    recorder.renditions[at].used = uses;
    while recorder.renditions.len() > MAX_RENDITIONS {
        let (oldest, _) = recorder
            .renditions
            .iter()
            .enumerate()
            .min_by_key(|(_, rendition)| rendition.used)?;
        recorder.renditions.remove(oldest);
    }
    let own = own_at(&recorder);
    let first = &segments[0];
    let last = &segments[segments.len() - 1];
    let mut reset = HlsRecorderReset::None;
    // A restarted sequence keeps nothing from before.
    if recorder.renditions[own]
        .first_emitted
        .is_some_and(|emitted| first.sequence < emitted)
    {
        recorder.renditions[own].entries.clear();
        recorder.renditions[own].first_emitted = None;
        reset = HlsRecorderReset::RestartedSequence;
    }
    let overlap = |rendition: &Rendition| {
        segments
            .iter()
            .position(|segment| rendition.entries.contains_key(&segment.sequence))
    };
    // Other renditions, most recently refreshed first.
    let mut others: Vec<usize> = (0..recorder.renditions.len())
        .filter(|index| *index != own)
        .collect();
    others.sort_by_key(|index| std::cmp::Reverse(recorder.renditions[*index].used));
    let own_overlap = overlap(&recorder.renditions[own]);
    let other = others
        .iter()
        .find_map(|index| overlap(&recorder.renditions[*index]).map(|position| (*index, position)));
    // One discontinuity numbering and one clock per feed, carried across
    // refreshes even when the provider omits its discontinuity sequence.
    let anchor = own_overlap.map(|position| (own, position)).or(other);
    let anchor_entry = anchor.map(|(rendition, position)| {
        recorder.renditions[rendition].entries[&segments[position].sequence].clone()
    });
    let discontinuity_offset = (if let Some(position) = own_overlap {
        anchor_entry.as_ref()?.discontinuity_number - segments[position].relative_discontinuity
    } else if let Some(sequence) = playlist.discontinuity_sequence {
        sequence
    } else if let Some((_, position)) = anchor {
        anchor_entry.as_ref()?.discontinuity_number - segments[position].relative_discontinuity
    } else if let Some(newest) = recorder.renditions[own]
        .entries
        .values()
        .map(|entry| entry.discontinuity_number)
        .max()
    {
        newest.checked_add(1)?
    } else {
        0
    })
    .max(0);
    let total_ms = segments
        .iter()
        .try_fold(0_i64, |sum, segment| sum.checked_add(segment.duration_ms))?;
    let first_start_ms = match (anchor, &anchor_entry) {
        (Some((_, position)), Some(entry)) => {
            let before: i64 = segments[..position]
                .iter()
                .map(|segment| segment.duration_ms)
                .sum();
            entry.start_ms.checked_sub(before)?
        }
        _ => recorder
            .newest_end_ms
            .unwrap_or(total_ms)
            .checked_sub(total_ms)?,
    };
    // History that does not join this playlist cannot be listed again.
    let own_rendition = &mut recorder.renditions[own];
    if own_overlap.is_none() {
        if !own_rendition.entries.is_empty() && reset == HlsRecorderReset::None {
            reset = HlsRecorderReset::NoOverlap;
        }
        own_rendition.entries.clear();
    }
    own_rendition
        .entries
        .retain(|sequence, _| *sequence <= last.sequence);
    let mut start_ms = first_start_ms;
    let mut current = Vec::with_capacity(segments.len());
    for (segment, uri) in segments.iter().zip(&input.uris) {
        let end_ms = start_ms.checked_add(segment.duration_ms)?;
        let entry = Entry {
            uri: uri.clone(),
            info: segment.info.to_owned(),
            date_time: segment.date_time.map(str::to_owned),
            discontinuity: segment.discontinuity,
            discontinuity_number: discontinuity_offset
                .checked_add(segment.relative_discontinuity)?,
            start_ms,
            end_ms,
        };
        start_ms = end_ms;
        own_rendition
            .entries
            .insert(segment.sequence, entry.clone());
        current.push(entry);
    }
    let current_end_ms = current.last()?.end_ms;

    // Retained segments, newest first, while contiguous, cached and
    // consistent with the discontinuity numbering of the next one.
    let candidates: Vec<usize> = std::iter::once(own).chain(others.iter().copied()).collect();
    let horizon_ms = recorder
        .newest_end_ms
        .unwrap_or(current_end_ms)
        .max(current_end_ms)
        .checked_sub(input.retention_span_ms)?;
    let first_emitted = recorder.renditions[own].first_emitted;
    let mut prepended: Vec<(String, Entry)> = Vec::new();
    let mut next = current[0].clone();
    let mut sequence = first.sequence - 1;
    let mut size: usize = playlist.lines.iter().map(|line| units(line) + 1).sum();
    let stop = loop {
        if prepended.len() >= MAX_PREPENDED {
            break HlsRecorderStop::Count;
        }
        if sequence < 0 {
            break HlsRecorderStop::SequenceStart;
        }
        if first_emitted.is_some_and(|emitted| sequence < emitted) {
            break HlsRecorderStop::PreviousStart;
        }
        let declared: Vec<(&String, &Entry)> = candidates
            .iter()
            .filter_map(|index| {
                let rendition = &recorder.renditions[*index];
                rendition
                    .entries
                    .get(&sequence)
                    .map(|entry| (&rendition.key, entry))
            })
            .collect();
        if declared.is_empty() {
            break HlsRecorderStop::NotDeclared;
        }
        let Some((holder, entry)) = declared
            .iter()
            .find(|(_, entry)| cached.contains(entry.uri.as_str()))
        else {
            break if declared.iter().all(|(_, entry)| entry.end_ms < horizon_ms) {
                HlsRecorderStop::Horizon
            } else {
                HlsRecorderStop::NotCached
            };
        };
        let expected = next.discontinuity_number - i64::from(next.discontinuity);
        if entry.discontinuity_number != expected {
            break HlsRecorderStop::Discontinuity;
        }
        size += entry_lines(entry)
            .iter()
            .map(|line| units(line) + 1)
            .sum::<usize>();
        if size > MAX_TEXT {
            break HlsRecorderStop::Size;
        }
        let entry = (*entry).clone();
        prepended.push(((*holder).clone(), entry.clone()));
        next = entry;
        sequence -= 1;
    };
    prepended.reverse();
    let first_out = first.sequence - prepended.len() as i64;
    let own_rendition = &mut recorder.renditions[own];
    own_rendition.first_emitted = Some(first_out);
    own_rendition
        .entries
        .retain(|sequence, _| *sequence >= first_out);
    let oldest = prepended
        .first()
        .map(|(_, entry)| entry)
        .unwrap_or(&current[0]);
    let discontinuity_sequence = oldest.discontinuity_number - i64::from(oldest.discontinuity);
    if discontinuity_sequence < 0 {
        return Some(HlsRecorderRewrite {
            state: recorder.into_state(),
            text: None,
            publish: None,
            refresh: None,
        });
    }
    recorder.newest_end_ms = Some(
        recorder
            .newest_end_ms
            .map_or(current_end_ms, |newest| newest.max(current_end_ms)),
    );
    recorder.prune();

    // Listed segments are consecutive media sequence numbers from first_out.
    let listed = prepended
        .iter()
        .map(|(holder, entry)| (holder.as_str(), entry))
        .chain(current.iter().map(|entry| (key.as_str(), entry)));
    let published = listed
        .enumerate()
        .map(|(index, (holder, entry))| {
            entry.start_ms.checked_mul(1000)?;
            Some(HlsRecordedSegment {
                uri: entry.uri.clone(),
                rendition: holder.to_owned(),
                start_ms: entry.start_ms,
                end_ms: entry.end_ms,
                sequence: first_out + index as i64,
            })
        })
        .collect::<Option<Vec<_>>>()?;
    let own_index = recorder.renditions[own_at(&recorder)].index;
    let refresh = HlsRecorderRefresh {
        rendition: own_index,
        provider_segments: current.len() as i32,
        provider_cached: current
            .iter()
            .filter(|entry| cached.contains(entry.uri.as_str()))
            .count() as i32,
        retained: prepended.len() as i32,
        retained_ms: prepended
            .iter()
            .map(|(_, entry)| entry.end_ms - entry.start_ms)
            .sum(),
        first_sequence: first_out,
        discontinuity_sequence,
        stop,
        reset,
    };

    let mut out: Vec<String> = Vec::with_capacity(playlist.lines.len() + prepended.len() * 4 + 2);
    // Both sequence tags precede every segment, retained ones included.
    let sequences_at = playlist
        .sequence_lines
        .first()
        .copied()
        .unwrap_or(1)
        .min(playlist.first_segment_line);
    for (index, line) in playlist.lines.iter().enumerate() {
        if index == sequences_at {
            out.push(format!("{MEDIA_SEQUENCE}{first_out}"));
            out.push(format!("{DISCONTINUITY_SEQUENCE}{discontinuity_sequence}"));
        }
        if index == playlist.first_segment_line {
            for (_, entry) in &prepended {
                out.extend(entry_lines(entry).into_iter().map(str::to_owned));
            }
        }
        if !playlist.sequence_lines.contains(&index) {
            out.push((*line).to_owned());
        }
    }
    let mut text = out.join("\n");
    text.push('\n');
    Some(HlsRecorderRewrite {
        state: recorder.into_state(),
        text: Some(text),
        publish: Some(HlsRecorderPublish {
            segments: published,
            window_ms: total_ms,
        }),
        refresh: Some(refresh),
    })
}

/// Whether to log a refresh: when its reason, rendition or reset changes,
/// when the listed history shrinks, and otherwise at most every 10 s.
/// `previous` is the last logged refresh, at `last_logged_ms` on the host's
/// monotonic clock.
#[export]
pub fn hls_recorder_report_due(
    previous: Option<HlsRecorderRefresh>,
    refresh: HlsRecorderRefresh,
    now_ms: i64,
    last_logged_ms: Option<i64>,
) -> bool {
    let Some(previous) = previous else {
        return true;
    };
    let quiet = last_logged_ms.is_some_and(|logged| {
        now_ms
            .checked_sub(logged)
            .is_some_and(|elapsed| (0..REPORT_INTERVAL_MS).contains(&elapsed))
    });
    !(previous.stop == refresh.stop
        && previous.rendition == refresh.rendition
        && refresh.reset == HlsRecorderReset::None
        && refresh.retained >= previous.retained
        && quiet)
}

/// #1874: whether a refresh left the player of a live feed behind its window,
/// as Media3's player finds it on Android (`BehindLiveWindowException`, error
/// 1002). A player goes on with the segment after the newest one its
/// rendition declared. After a stall, the provider's playlist can jump ahead
/// with no overlap (a [`HlsRecorderReset::NoOverlap`] refresh); when the first
/// segment now listed comes after that one, the segments between were never
/// listed and none is kept, so the player has nothing to go on with.
/// `previous` is the state passed into the refresh of `rendition`, which must
/// be the rendition refreshed last: a player switching back to another
/// rendition finds its place by time, not by sequence number.
#[export]
pub fn hls_recorder_behind_live(
    previous: HlsRecorderState,
    rendition: String,
    refresh: HlsRecorderRefresh,
) -> bool {
    if refresh.reset != HlsRecorderReset::NoOverlap {
        return false;
    }
    previous
        .renditions
        .iter()
        .find(|known| known.key == rendition && known.used == previous.uses)
        .and_then(|known| known.entries.iter().map(|entry| entry.sequence).max())
        .and_then(|newest| newest.checked_add(1))
        .is_some_and(|next| next < refresh.first_sequence)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn durations_truncate_to_milliseconds() {
        assert_eq!(duration_ms("2.000"), Some(2000));
        assert_eq!(duration_ms("1.9686"), Some(1968));
        assert_eq!(duration_ms("6"), Some(6000));
        assert_eq!(duration_ms("6."), None);
        assert_eq!(duration_ms("123456"), None);
        assert_eq!(duration_ms("1.0000000001"), None);
    }

    #[test]
    fn lines_split_as_kotlin() {
        assert_eq!(lines("a\r\nb\rc\n"), vec!["a", "b", "c", ""]);
    }

    // One refresh of `key` listing `first..=last`, nothing cached.
    fn refresh(
        state: HlsRecorderState,
        key: &str,
        first: i64,
        last: i64,
    ) -> (HlsRecorderState, HlsRecorderRefresh) {
        let uris: Vec<String> = (first..=last)
            .map(|sequence| format!("https://edge.example/{key}/seg-{sequence}.ts"))
            .collect();
        let mut text = format!("#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:{first}\n");
        for uri in &uris {
            text.push_str(&format!("#EXTINF:2.000,\n{uri}\n"));
        }
        let result = hls_recorder_rewrite(HlsRecorderInput {
            state,
            rendition: key.to_owned(),
            text,
            uris,
            cached: Vec::new(),
            retention_span_ms: 120_000,
        });
        (
            result.state,
            result.refresh.expect("a live playlist's refresh"),
        )
    }

    #[test]
    fn a_playlist_that_jumps_past_the_next_segment_leaves_its_player_behind_live() {
        let (state, _) = refresh(HlsRecorderState::default(), "a", 100, 103);
        let (state, _) = refresh(state, "a", 101, 104);
        // A stall, then the provider's window lists 108 onwards: 105 to 107 are gone.
        let (_, jumped) = refresh(state.clone(), "a", 108, 111);
        assert_eq!(jumped.reset, HlsRecorderReset::NoOverlap);
        assert!(hls_recorder_behind_live(state.clone(), "a".into(), jumped));
        // Listing 105 first, the player goes on.
        let (_, next) = refresh(state.clone(), "a", 105, 108);
        assert_eq!(next.reset, HlsRecorderReset::NoOverlap);
        assert!(!hls_recorder_behind_live(state.clone(), "a".into(), next));
        // An overlapping refresh is not a jump.
        let (_, overlapping) = refresh(state.clone(), "a", 103, 106);
        assert!(!hls_recorder_behind_live(
            state.clone(),
            "a".into(),
            overlapping
        ));
        // A rendition switched back to finds its place by time.
        let (switched, _) = refresh(state, "b", 105, 108);
        let (_, back) = refresh(switched.clone(), "a", 108, 111);
        assert_eq!(back.reset, HlsRecorderReset::NoOverlap);
        assert!(!hls_recorder_behind_live(switched, "a".into(), back));
    }
}
