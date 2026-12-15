//! A live DASH manifest served as HLS (#1733). AVPlayer plays no DASH, so on
//! the iPhone the app's own gateway ([`super::live_gateway_playlist`]) serves
//! a live DASH channel to it as HLS playlists: [`dash_hls_plan`] reads each
//! refresh of the manifest into a plan of its representations and their
//! segments, and [`dash_hls_multivariant`] and [`dash_hls_media_playlist`]
//! write the playlists the player is given, under the gateway's own
//! addresses. The gateway decrypts the segments before the player gets them,
//! so the playlists describe clear media and carry no key.
//!
//! The manifest is bounded as every player bounds it
//! ([`dash_manifest_limits`], [`dash_admission_limits`]), and each file it
//! declares must be one the feed's provider admits ([`DashHlsAdmission`]).
//! What this reading does not know is refused rather than guessed: more than
//! one period, segment lists and indexes, a template without a timeline,
//! `$Number$` beside `$Time$`.
//!
//! A segment keeps its media sequence number for as long as it is listed,
//! since AVPlayer refuses a playlist in which a number changes its segment
//! (#1624). The numbers follow the segments' start times through the plan's
//! state ([`DashHlsState`]): the host passes each plan's state into the next.
//!
//! Addresses are the provider's: never log them.

use std::collections::BTreeSet;

use super::hls_gateway::hls_replace_references;
use super::live_gateway::{LiveGatewaySegment, fnv1a, timeline};
use super::tuning::{native_player_tuning, quality_format_limits};
use crate::export;
use crate::feed::{
    dash_admission_limits, dash_attribute_allowed, dash_base_url_element, dash_location_allowed,
    dash_manifest_limits, dash_manifest_shape_allowed, dash_timeline_element, java_long,
    resolve_reference, xs_duration_ms,
};
use crate::provider::time::{epoch_ms_rfc3339, rfc3339_epoch_ms};
use crate::provider::xml::{XmlEvent, XmlStop, read_xml};
use crate::timing::HlsTimelineSample;
use crate::{AbemaMediaUrlVerdict, abema_declared_media_verdict};

const MPD_NAMESPACE: &str = "urn:mpeg:dash:schema:mpd:2011";
const CHANNELS_23003: &str = "urn:mpeg:dash:23003:3:audio_channel_configuration:2011";
const CHANNELS_CICP: &str = "urn:mpeg:mpegB:cicp:ChannelConfiguration";
/// The characters of one `BaseURL` or `Location`.
const MAX_TEXT: usize = 2048;
/// The characters of a representation's codecs and id, and its language.
const MAX_CODECS: usize = 128;
const MAX_ID: usize = 128;
const MAX_LANGUAGE: usize = 35;
/// The widest `$…%0Nd$` a template may ask for.
const MAX_WIDTH: usize = 20;
/// The fastest frame rate, in frames a second.
const MAX_FRAME_RATE: i64 = 1000;
/// How soon and how late the host reads the manifest again.
const MIN_REFRESH_MS: i64 = 1000;
const MAX_REFRESH_MS: i64 = 30_000;
const AUDIO_GROUP: &str = "audio";

/// Which files a manifest may declare.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DashHlsAdmission {
    /// ABEMA's: each initialization and segment as
    /// [`abema_declared_media_verdict`] admits it against the manifest's own
    /// URL.
    Abema,
}

/// Where one representation's numbering stands after a plan: its newest
/// segment and the target duration its playlist has stated.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DashHlsTrack {
    /// The representation's id.
    pub id: String,
    /// The newest segment's start and duration, in the representation's
    /// timescale.
    pub time: i64,
    pub duration: i64,
    /// The newest segment's media sequence number.
    pub sequence: i64,
    /// The target duration stated so far, in seconds; it never falls.
    pub target_duration_s: i32,
}

/// What one feed's plans remember between refreshes. Start with the empty
/// state and pass each plan's state into the next.
#[export]
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct DashHlsState {
    pub tracks: Vec<DashHlsTrack>,
}

/// One refresh of a live manifest.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DashHlsInput {
    /// The manifest as fetched.
    pub document: String,
    /// The URL it was fetched from, which relative addresses resolve against.
    pub manifest_url: String,
    /// When it was fetched, on the wall clock.
    pub fetched_at_ms: i64,
    pub admission: DashHlsAdmission,
    /// The last plan's state; the empty state for the first.
    pub state: DashHlsState,
}

/// What a representation carries.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DashHlsKind {
    Video,
    Audio,
}

/// One media segment of a representation.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DashHlsSegment {
    /// The absolute, admitted URL. Never log it.
    pub url: String,
    /// Its start and duration in the representation's timescale, as the
    /// timeline writes them.
    pub time: i64,
    pub duration: i64,
    /// Its media sequence number, which does not change while it is listed.
    pub sequence: i64,
    /// Its start on the wall clock: the program date-time.
    pub start_ms: i64,
    pub duration_us: i64,
}

/// One representation the player may be given.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DashHlsRepresentation {
    pub id: String,
    pub kind: DashHlsKind,
    pub codecs: String,
    /// Peak bits a second.
    pub bandwidth: i64,
    pub width: Option<i32>,
    pub height: Option<i32>,
    /// Frames a second, in thousandths.
    pub frame_rate_milli: Option<i32>,
    pub channels: Option<i32>,
    /// A language tag, when it has the shape of one.
    pub language: Option<String>,
    pub timescale: i64,
    /// The absolute, admitted URL of its initialization. Never log it.
    pub init_url: String,
    /// Its segments in the window, oldest first; at least one.
    pub segments: Vec<DashHlsSegment>,
    pub target_duration_s: i32,
}

/// What one refresh of a live manifest offers.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DashHlsPlan {
    /// The state to pass with the next refresh.
    pub state: DashHlsState,
    /// Video first, then sound, each in the manifest's order; at least one
    /// video.
    pub representations: Vec<DashHlsRepresentation>,
    pub availability_start_ms: i64,
    pub time_shift_buffer_depth_ms: Option<i64>,
    pub minimum_update_period_ms: Option<i64>,
    pub suggested_presentation_delay_ms: Option<i64>,
    /// How long after this fetch to read the manifest again: its minimum
    /// update period (half the shortest target duration without one), at
    /// least 1 s and at most 30 s.
    pub refresh_after_ms: i64,
    /// The newest segment's end on the wall clock, by the manifest.
    pub live_edge_ms: i64,
    /// Breaks between consecutive timeline entries, in all representations.
    pub gaps: i32,
}

/// Why a manifest is not served. Nothing from the manifest is in it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DashHlsRefusal {
    /// Over the manifest's byte limit.
    TooLarge,
    /// Over another of its limits: elements, depth, attributes,
    /// representations, base URLs, segments, files or URL characters.
    Limit,
    /// Not well formed, or a value that cannot be read.
    Malformed,
    /// Not a live (dynamic) manifest.
    Static,
    /// Not exactly one period.
    Periods,
    /// A feature this reading does not serve: segment lists or indexes, a
    /// template without a timeline or an initialization, another location,
    /// a format other than fragmented MP4, no codecs, or no video.
    Unsupported,
    /// A template's identifiers: unknown, unterminated, `$Number$` beside
    /// `$Time$`, neither, or either in an initialization.
    Template,
    /// A timeline that runs backwards, has no segments, or cannot keep its
    /// numbers.
    Timeline,
    /// A declared file the feed's provider does not admit.
    NotAdmitted,
    /// Older than a manifest already planned: keep serving that plan.
    Stale,
}

/// Which of the plan's rules refused a manifest, for diagnostics on every
/// platform: a closed name, never a value of the manifest.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DashHlsRule {
    /// The document's bytes.
    Size,
    /// Its elements, their depth or their attributes, counted.
    Elements,
    /// An attribute's value (`dash_attribute_allowed`).
    AttributeValue,
    /// Not well-formed XML.
    Xml,
    /// A `BaseURL`'s or `Location`'s text.
    Text,
    /// The root is not an `MPD`.
    Root,
    /// The `MPD@type`.
    Type,
    /// The `MPD@availabilityStartTime`.
    AvailabilityStart,
    /// A duration: the window, the update period, the delay or the
    /// period's start.
    Duration,
    /// A `Location` other than the manifest itself.
    Location,
    /// A `BaseURL`: too many, or one that does not resolve.
    BaseUrl,
    /// The number of periods.
    Periods,
    /// Two `SegmentTemplate`s or `SegmentTimeline`s where one may be.
    Repeated,
    /// A `SegmentList` or `SegmentBase`.
    SegmentList,
    /// A template's `Initialization`, `RepresentationIndex` or
    /// `BitstreamSwitching` element.
    TemplateChild,
    /// The number of representations.
    Representations,
    /// A representation's `id`: missing or too long.
    RepresentationId,
    /// Two representations with one `id`.
    RepeatedId,
    /// A `mimeType` other than fragmented MP4 for its content.
    MimeType,
    /// Its `codecs`: missing or unreadable.
    Codecs,
    /// Its `bandwidth`: missing or unreadable.
    Bandwidth,
    /// Its `width` or `height`.
    Dimension,
    /// Its `frameRate`.
    FrameRate,
    /// No video representation.
    NoVideo,
    /// A template without media, an initialization or a timeline.
    TemplateMissing,
    /// An identifier of a template: unknown or unterminated.
    TemplateIdentifier,
    /// A `%0Nd` width of a template.
    TemplateWidth,
    /// `$Number$` beside `$Time$` or neither, or either in an
    /// initialization.
    TemplateTerms,
    /// A template's `timescale`, `startNumber` or `presentationTimeOffset`.
    TemplateNumbers,
    /// An `S` with `n` or `k`.
    TimelineEntry,
    /// An `S@t` that is negative, runs backwards or overflows.
    TimelineStart,
    /// An `S@d`: missing or not positive.
    TimelineDuration,
    /// An `S@r`: unreadable, or open before an entry without a start.
    TimelineRepeat,
    /// A timeline with no segments.
    TimelineEmpty,
    /// More segments than a representation may list.
    Segments,
    /// More files than a manifest may declare.
    Files,
    /// A declared file's URL: unresolvable.
    Url,
    /// The declared files' URL characters.
    UrlChars,
    /// A declared file the provider does not admit.
    NotAdmitted,
    /// Older than the last plan.
    Stale,
    /// Segments already planned, written again with other times.
    Rewritten,
    /// No segment in the window.
    Window,
}

/// A plan, or why there is none and by which rule.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum DashHlsPlanOutcome {
    Planned {
        plan: DashHlsPlan,
    },
    Refused {
        refusal: DashHlsRefusal,
        rule: DashHlsRule,
    },
}

/// One representation's media playlist for the player, with what each of
/// its names stands for.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DashHlsMediaPlaylist {
    pub text: String,
    /// The initialization, then each listed segment: the gateway's name and
    /// the provider's URL, as [`super::live_gateway_listing`] names them.
    pub segments: Vec<LiveGatewaySegment>,
    /// The newest listed segments, which tell whether a marked live timeline
    /// goes on, read from `text` as [`super::live_gateway_listing`] reads a
    /// picture's playlist. Never log them.
    pub timeline: Vec<HlsTimelineSample>,
}

use DashHlsRefusal as Refusal;
use DashHlsRule as Rule;

/// A refusal and the rule behind it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Stop {
    refusal: Refusal,
    rule: Rule,
}

fn stop(refusal: Refusal, rule: Rule) -> Stop {
    Stop { refusal, rule }
}

/// One element of the manifest, as far as the plan reads it.
struct Node {
    dash: bool,
    local: String,
    /// Its attributes without a namespace.
    attributes: Vec<(String, String)>,
    children: Vec<usize>,
    /// The text of a `BaseURL` or `Location`.
    text: String,
}

impl Node {
    fn get(&self, name: &str) -> Option<&str> {
        self.attributes
            .iter()
            .find(|(known, _)| known == name)
            .map(|(_, value)| value.as_str())
    }
}

struct Tree {
    nodes: Vec<Node>,
}

impl Tree {
    /// The manifest's elements, bounded as the manifest audit bounds them.
    fn read(document: &str) -> Result<Self, Stop> {
        let limits = dash_manifest_limits();
        if document.len() > limits.bytes as usize {
            return Err(stop(Refusal::TooLarge, Rule::Size));
        }
        let mut nodes: Vec<Node> = Vec::new();
        let mut open: Vec<usize> = Vec::new();
        let read = read_xml(document, |event| {
            match event {
                XmlEvent::Start(element) => {
                    if nodes.len() >= limits.elements as usize
                        || open.len() >= limits.depth as usize
                        || element.attributes.len() > limits.attributes as usize
                    {
                        return Err(stop(Refusal::Limit, Rule::Elements));
                    }
                    let dash = element.namespace == MPD_NAMESPACE;
                    let attributes: Vec<(String, String)> = element
                        .attributes
                        .iter()
                        .filter(|attribute| attribute.namespace.is_empty())
                        .map(|attribute| (attribute.local.clone(), attribute.value.clone()))
                        .collect();
                    if dash
                        && !attributes.iter().all(|(name, value)| {
                            dash_attribute_allowed(name.clone(), value.clone())
                        })
                    {
                        return Err(stop(Refusal::Malformed, Rule::AttributeValue));
                    }
                    let at = nodes.len();
                    if let Some(&parent) = open.last() {
                        nodes[parent].children.push(at);
                    }
                    nodes.push(Node {
                        dash,
                        local: element.local.clone(),
                        attributes,
                        children: Vec::new(),
                        text: String::new(),
                    });
                    open.push(at);
                }
                XmlEvent::End => {
                    open.pop();
                }
                XmlEvent::Text(text) => {
                    if let Some(&at) = open.last() {
                        let node = &mut nodes[at];
                        if node.dash && matches!(node.local.as_str(), "BaseURL" | "Location") {
                            if node.text.len() + text.len() > MAX_TEXT {
                                return Err(stop(Refusal::Limit, Rule::Text));
                            }
                            node.text.push_str(text);
                        }
                    }
                }
            }
            Ok(())
        });
        match read {
            Err(XmlStop::Malformed) => Err(stop(Refusal::Malformed, Rule::Xml)),
            Err(XmlStop::Refused(stopped)) => Err(stopped),
            Ok(()) => Ok(Self { nodes }),
        }
    }

    fn node(&self, at: usize) -> &Node {
        &self.nodes[at]
    }

    /// The MPD-namespace children of `at` named `local`.
    fn children<'a>(&'a self, at: usize, local: &'a str) -> impl Iterator<Item = usize> + 'a {
        self.nodes[at]
            .children
            .iter()
            .copied()
            .filter(move |child| self.nodes[*child].dash && self.nodes[*child].local == local)
    }

    fn child(&self, at: usize, local: &str) -> Result<Option<usize>, Stop> {
        let mut found = self.children(at, local);
        let first = found.next();
        if found.next().is_some() {
            return Err(stop(Refusal::Unsupported, Rule::Repeated));
        }
        Ok(first)
    }
}

/// A number as the model reads one; `rule` names what it is.
fn long(text: &str, rule: Rule) -> Result<i64, Stop> {
    java_long(text).ok_or(stop(Refusal::Malformed, rule))
}

fn optional_long(text: Option<&str>, rule: Rule) -> Result<Option<i64>, Stop> {
    text.map(|text| long(text, rule)).transpose()
}

/// A nonnegative duration, in milliseconds.
fn duration_ms(text: Option<&str>) -> Result<Option<i64>, Stop> {
    text.map(|text| {
        xs_duration_ms(text)
            .filter(|ms| *ms >= 0)
            .ok_or(stop(Refusal::Malformed, Rule::Duration))
    })
    .transpose()
}

/// A `xs:dateTime`, in UTC when it names no offset.
fn date_time_ms(text: &str) -> Option<i64> {
    rfc3339_epoch_ms(text).or_else(|| rfc3339_epoch_ms(&format!("{text}Z")))
}

/// The base URL of an element: its own `BaseURL` resolved against its
/// parent's, or the parent's. One at most, as the model counts them.
fn base(tree: &Tree, at: usize, parent: &str, count: &mut i64) -> Result<String, Stop> {
    let Some(element) = tree
        .child(at, "BaseURL")
        .map_err(|_| stop(Refusal::Unsupported, Rule::BaseUrl))?
    else {
        return Ok(parent.to_owned());
    };
    *count = dash_base_url_element(*count, 1, 1).ok_or(stop(Refusal::Limit, Rule::BaseUrl))?;
    resolve_reference(parent, tree.node(element).text.trim())
        .ok_or(stop(Refusal::Malformed, Rule::BaseUrl))
}

/// A segment template's attributes and timeline, each inherited from the
/// level above when a level leaves it out.
#[derive(Clone, Default)]
struct Template {
    media: Option<String>,
    initialization: Option<String>,
    timescale: Option<String>,
    start_number: Option<String>,
    presentation_time_offset: Option<String>,
    timeline: Option<usize>,
}

impl Template {
    fn at(tree: &Tree, at: usize, inherited: &Self) -> Result<Self, Stop> {
        for unsupported in ["SegmentList", "SegmentBase"] {
            if tree.children(at, unsupported).next().is_some() {
                return Err(stop(Refusal::Unsupported, Rule::SegmentList));
            }
        }
        let mut template = inherited.clone();
        let Some(element) = tree.child(at, "SegmentTemplate")? else {
            return Ok(template);
        };
        for unsupported in [
            "Initialization",
            "RepresentationIndex",
            "BitstreamSwitching",
        ] {
            if tree.children(element, unsupported).next().is_some() {
                return Err(stop(Refusal::Unsupported, Rule::TemplateChild));
            }
        }
        let node = tree.node(element);
        let own = |name: &str, field: &mut Option<String>| {
            if let Some(value) = node.get(name) {
                *field = Some(value.to_owned());
            }
        };
        own("media", &mut template.media);
        own("initialization", &mut template.initialization);
        own("timescale", &mut template.timescale);
        own("startNumber", &mut template.start_number);
        own(
            "presentationTimeOffset",
            &mut template.presentation_time_offset,
        );
        if let Some(timeline) = tree.child(element, "SegmentTimeline")? {
            template.timeline = Some(timeline);
        }
        Ok(template)
    }
}

/// One identifier of a template.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Identifier {
    RepresentationId,
    Number,
    Bandwidth,
    Time,
}

/// A template as written: literal text and identifiers with their widths.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Piece<'a> {
    Literal(&'a str),
    Dollar,
    Value(Identifier, usize),
}

fn template_pieces(text: &str) -> Result<Vec<Piece<'_>>, Stop> {
    let unknown = stop(Refusal::Template, Rule::TemplateIdentifier);
    let wide = stop(Refusal::Template, Rule::TemplateWidth);
    let mut pieces = Vec::new();
    let mut rest = text;
    while let Some(at) = rest.find('$') {
        if at > 0 {
            pieces.push(Piece::Literal(&rest[..at]));
        }
        let after = &rest[at + 1..];
        let end = after.find('$').ok_or(unknown)?;
        let body = &after[..end];
        rest = &after[end + 1..];
        if body.is_empty() {
            pieces.push(Piece::Dollar);
            continue;
        }
        let (name, format) = match body.split_once('%') {
            Some((name, format)) => (name, Some(format)),
            None => (body, None),
        };
        let identifier = match name {
            "RepresentationID" if format.is_none() => Identifier::RepresentationId,
            "Number" => Identifier::Number,
            "Bandwidth" => Identifier::Bandwidth,
            "Time" => Identifier::Time,
            _ => return Err(unknown),
        };
        let width = match format {
            None => 0,
            Some(format) => {
                let digits = format
                    .strip_prefix('0')
                    .and_then(|format| format.strip_suffix('d'))
                    .filter(|digits| {
                        !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit())
                    })
                    .ok_or(wide)?;
                digits
                    .parse::<usize>()
                    .ok()
                    .filter(|width| (1..=MAX_WIDTH).contains(width))
                    .ok_or(wide)?
            }
        };
        pieces.push(Piece::Value(identifier, width));
    }
    if !rest.is_empty() {
        pieces.push(Piece::Literal(rest));
    }
    Ok(pieces)
}

fn uses(pieces: &[Piece], identifier: Identifier) -> bool {
    pieces
        .iter()
        .any(|piece| matches!(piece, Piece::Value(found, _) if *found == identifier))
}

/// The values a template's identifiers stand for.
struct Values<'a> {
    id: &'a str,
    bandwidth: i64,
    number: i64,
    time: i64,
}

fn expand(pieces: &[Piece], values: &Values) -> String {
    let mut out = String::new();
    for piece in pieces {
        match piece {
            Piece::Literal(text) => out.push_str(text),
            Piece::Dollar => out.push('$'),
            Piece::Value(Identifier::RepresentationId, _) => out.push_str(values.id),
            Piece::Value(identifier, width) => {
                let value = match identifier {
                    Identifier::Number => values.number,
                    Identifier::Bandwidth => values.bandwidth,
                    Identifier::Time | Identifier::RepresentationId => values.time,
                };
                out.push_str(&format!("{value:0width$}"));
            }
        }
    }
    out
}

/// A timeline's segments, in the representation's timescale.
struct Expanded {
    segments: Vec<(i64, i64)>,
    gaps: i32,
}

/// One `<S>` as written.
struct Entry {
    t: Option<i64>,
    d: i64,
    r: i64,
}

/// A timeline's entries expanded to segments, each counted against the
/// manifest's files. A negative repeat runs to the next entry's start or,
/// for the last, to `now` (the fetch, in the timescale), in whole segments.
fn expand_timeline(entries: &[Entry], now: i64, files: &mut i64) -> Result<Expanded, Stop> {
    let most = dash_admission_limits().segments as usize;
    let mut segments: Vec<(i64, i64)> = Vec::new();
    let mut gaps = 0;
    let mut next = 0_i64;
    for (at, entry) in entries.iter().enumerate() {
        let start = match entry.t {
            Some(t) if t < 0 => return Err(stop(Refusal::Timeline, Rule::TimelineStart)),
            Some(t) if !segments.is_empty() && t < next => {
                return Err(stop(Refusal::Timeline, Rule::TimelineStart));
            }
            Some(t) => {
                if !segments.is_empty() && t > next {
                    gaps += 1;
                }
                t
            }
            None => next,
        };
        if entry.d <= 0 {
            return Err(stop(Refusal::Timeline, Rule::TimelineDuration));
        }
        let count = match entry.r {
            r if r >= 0 => r
                .checked_add(1)
                .ok_or(stop(Refusal::Limit, Rule::Segments))?,
            -1 => {
                let end = match entries.get(at + 1) {
                    Some(Entry { t: Some(t), .. }) => *t,
                    Some(_) => return Err(stop(Refusal::Timeline, Rule::TimelineRepeat)),
                    None => now,
                };
                // Whole segments only: one cut short by the next entry would
                // overlap it, and one after now has not ended.
                (end.saturating_sub(start) / entry.d).max(0)
            }
            _ => return Err(stop(Refusal::Timeline, Rule::TimelineRepeat)),
        };
        let mut time = start;
        for _ in 0..count {
            *files =
                dash_timeline_element(*files, entry.d).ok_or(stop(Refusal::Limit, Rule::Files))?;
            if segments.len() >= most {
                return Err(stop(Refusal::Limit, Rule::Segments));
            }
            segments.push((time, entry.d));
            time = time
                .checked_add(entry.d)
                .ok_or(stop(Refusal::Timeline, Rule::TimelineStart))?;
        }
        next = time;
    }
    if segments.is_empty() {
        return Err(stop(Refusal::Timeline, Rule::TimelineEmpty));
    }
    Ok(Expanded { segments, gaps })
}

/// `value * multiplier / divisor`, rounded down and saturated.
fn scale(value: i64, multiplier: i64, divisor: i64) -> i64 {
    let scaled = (i128::from(value) * i128::from(multiplier)).div_euclid(i128::from(divisor));
    scaled.clamp(i128::from(i64::MIN), i128::from(i64::MAX)) as i64
}

/// Seconds rounded half up, at least 1.
fn whole_seconds(duration_us: i64) -> i32 {
    i32::try_from(duration_us.saturating_add(500_000) / 1_000_000)
        .unwrap_or(i32::MAX)
        .max(1)
}

/// What one representation is, from its own attributes or its set's.
struct Described {
    kind: DashHlsKind,
    codecs: String,
    bandwidth: i64,
    width: Option<i32>,
    height: Option<i32>,
    frame_rate_milli: Option<i32>,
    channels: Option<i32>,
    language: Option<String>,
}

fn kind_of(tree: &Tree, set: usize, representation: usize) -> Result<Option<DashHlsKind>, Stop> {
    let (set, own) = (tree.node(set), tree.node(representation));
    let mime = own.get("mimeType").or(set.get("mimeType"));
    let content = set
        .get("contentType")
        .or(own.get("contentType"))
        .or_else(|| mime.and_then(|mime| mime.split('/').next()));
    let kind = match content {
        Some("video") => DashHlsKind::Video,
        Some("audio") => DashHlsKind::Audio,
        // Subtitles, thumbnails and the like are not served.
        _ => return Ok(None),
    };
    let expected = match kind {
        DashHlsKind::Video => "video/mp4",
        DashHlsKind::Audio => "audio/mp4",
    };
    if mime != Some(expected) {
        return Err(stop(Refusal::Unsupported, Rule::MimeType));
    }
    Ok(Some(kind))
}

fn describe(
    tree: &Tree,
    set: usize,
    representation: usize,
    kind: DashHlsKind,
) -> Result<Described, Stop> {
    let (set_node, own) = (tree.node(set), tree.node(representation));
    let either = |name: &str| own.get(name).or(set_node.get(name));
    let codecs = either("codecs")
        .filter(|codecs| {
            codecs.len() <= MAX_CODECS
                && codecs.split(',').all(|codec| {
                    let codec = codec.trim();
                    !codec.is_empty()
                        && codec
                            .bytes()
                            .all(|byte| byte.is_ascii_alphanumeric() || b".-_".contains(&byte))
                })
        })
        .ok_or(stop(Refusal::Unsupported, Rule::Codecs))?
        .split(',')
        .map(str::trim)
        .collect::<Vec<_>>()
        .join(",");
    let format_limits = quality_format_limits();
    let bandwidth = long(
        own.get("bandwidth")
            .ok_or(stop(Refusal::Malformed, Rule::Bandwidth))?,
        Rule::Bandwidth,
    )?;
    if !(1..=format_limits.bitrate_max_bps).contains(&bandwidth) {
        return Err(stop(Refusal::Malformed, Rule::Bandwidth));
    }
    let size = |name: &str| -> Result<Option<i32>, Stop> {
        Ok(optional_long(either(name), Rule::Dimension)?
            .filter(|value| (1..=format_limits.size_max).contains(value))
            .map(|value| value as i32))
    };
    let (width, height) = match (size("width")?, size("height")?) {
        (Some(width), Some(height)) => (Some(width), Some(height)),
        _ => (None, None),
    };
    let frame_rate_milli = match either("frameRate") {
        None => None,
        Some(rate) => {
            let milli = frame_rate_milli(rate).ok_or(stop(Refusal::Malformed, Rule::FrameRate))?;
            (1..=i128::from(MAX_FRAME_RATE * 1000))
                .contains(&milli)
                .then_some(milli as i32)
        }
    };
    let channels = [representation, set]
        .into_iter()
        .find_map(|at| tree.children(at, "AudioChannelConfiguration").next())
        .and_then(|at| {
            let node = tree.node(at);
            let value = java_long(node.get("value")?)?;
            match node.get("schemeIdUri")? {
                CHANNELS_23003 => (1..=64).contains(&value).then_some(value as i32),
                CHANNELS_CICP => match value {
                    1..=6 => Some(value as i32),
                    7 => Some(8),
                    _ => None,
                },
                _ => None,
            }
        })
        .filter(|_| kind == DashHlsKind::Audio);
    let language = either("lang")
        .filter(|language| {
            (1..=MAX_LANGUAGE).contains(&language.len())
                && language
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        })
        .map(str::to_owned);
    Ok(Described {
        kind,
        codecs,
        bandwidth,
        width: width.filter(|_| kind == DashHlsKind::Video),
        height: height.filter(|_| kind == DashHlsKind::Video),
        frame_rate_milli: frame_rate_milli.filter(|_| kind == DashHlsKind::Video),
        channels,
        language,
    })
}

/// A `frameRate` in thousandths of a frame a second, as Media3 reads it: a
/// ratio of whole numbers, or one decimal number (`25`, `29.97`).
fn frame_rate_milli(rate: &str) -> Option<i128> {
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    if let Some((frames, per)) = rate.split_once('/') {
        let (frames, per) = (java_long(frames)?, java_long(per)?);
        if frames <= 0 || per <= 0 {
            return None;
        }
        return Some((i128::from(frames) * 1000 + i128::from(per) / 2) / i128::from(per));
    }
    let (whole, fraction) = rate.split_once('.').unwrap_or((rate, ""));
    if !digits(whole) || !(fraction.is_empty() || digits(fraction)) || whole.len() > 9 {
        return None;
    }
    // Rounded half up at the thousandth.
    let mut milli = whole.parse::<i128>().ok()? * 1000;
    let fraction = fraction.as_bytes();
    for (at, scale) in [100, 10, 1].into_iter().enumerate() {
        milli += i128::from(fraction.get(at).map_or(0, |digit| digit - b'0')) * scale;
    }
    if fraction.get(3).is_some_and(|digit| *digit >= b'5') {
        milli += 1;
    }
    (milli > 0).then_some(milli)
}

/// Whether the feed's provider admits a declared file.
fn admitted(admission: DashHlsAdmission, url: &str, manifest: &str) -> bool {
    match admission {
        DashHlsAdmission::Abema => {
            abema_declared_media_verdict(url.to_owned(), manifest.to_owned())
                == AbemaMediaUrlVerdict::Allowed
        }
    }
}

/// The period's timing, shared by its representations.
struct Clock {
    /// The period's start on the wall clock.
    period_ms: i64,
    fetched_at_ms: i64,
    time_shift_buffer_depth_ms: Option<i64>,
}

/// Everything about one representation the plan needs besides its timing.
struct Source<'a> {
    id: &'a str,
    described: Described,
    template: Template,
    base: String,
}

struct Counted {
    files: i64,
    url_chars: i64,
    gaps: i32,
}

/// One representation's segments, numbered and timed.
fn plan_representation(
    tree: &Tree,
    source: Source,
    clock: &Clock,
    input: &DashHlsInput,
    counted: &mut Counted,
) -> Result<(DashHlsRepresentation, DashHlsTrack), Stop> {
    let template = &source.template;
    let (Some(media), Some(initialization), Some(timeline)) = (
        template.media.as_deref(),
        template.initialization.as_deref(),
        template.timeline,
    ) else {
        return Err(stop(Refusal::Unsupported, Rule::TemplateMissing));
    };
    let media = template_pieces(media)?;
    let initialization = template_pieces(initialization)?;
    let (numbered, timed) = (
        uses(&media, Identifier::Number),
        uses(&media, Identifier::Time),
    );
    if numbered == timed
        || uses(&initialization, Identifier::Number)
        || uses(&initialization, Identifier::Time)
    {
        return Err(stop(Refusal::Template, Rule::TemplateTerms));
    }
    let number =
        |text: Option<&String>| optional_long(text.map(String::as_str), Rule::TemplateNumbers);
    let timescale = number(template.timescale.as_ref())?.unwrap_or(1);
    let start_number = number(template.start_number.as_ref())?.unwrap_or(1);
    let offset = number(template.presentation_time_offset.as_ref())?.unwrap_or(0);
    if timescale <= 0 || start_number < 0 || offset < 0 {
        return Err(stop(Refusal::Malformed, Rule::TemplateNumbers));
    }
    let entries = tree
        .children(timeline, "S")
        .map(|at| {
            let node = tree.node(at);
            if node.get("n").is_some() || node.get("k").is_some() {
                return Err(stop(Refusal::Unsupported, Rule::TimelineEntry));
            }
            Ok(Entry {
                t: optional_long(node.get("t"), Rule::TimelineStart)?,
                d: long(
                    node.get("d")
                        .ok_or(stop(Refusal::Malformed, Rule::TimelineDuration))?,
                    Rule::TimelineDuration,
                )?,
                r: optional_long(node.get("r"), Rule::TimelineRepeat)?.unwrap_or(0),
            })
        })
        .collect::<Result<Vec<_>, _>>()?;
    // The wall clock in the timescale, as the timeline counts it.
    let wall =
        |ms: i64| scale(ms.saturating_sub(clock.period_ms), timescale, 1000).saturating_add(offset);
    let start_ms = |time: i64| {
        clock
            .period_ms
            .saturating_add(scale(time - offset, 1000, timescale))
    };
    let expanded = expand_timeline(&entries, wall(clock.fetched_at_ms), &mut counted.files)?;
    // The initialization is a file of the manifest too.
    counted.files =
        dash_timeline_element(counted.files, 1).ok_or(stop(Refusal::Limit, Rule::Files))?;
    counted.gaps = counted.gaps.saturating_add(expanded.gaps);
    let segments = expanded.segments;
    let previous = input
        .state
        .tracks
        .iter()
        .find(|track| track.id == source.id);
    let last = segments.len() - 1;
    let first_sequence = if numbered {
        start_number
    } else {
        match previous {
            None => start_number,
            Some(track) => {
                if let Some(at) = segments.iter().position(|(time, _)| *time == track.time) {
                    track.sequence - at as i64
                } else if track.time > segments[last].0 {
                    return Err(stop(Refusal::Stale, Rule::Stale));
                } else if track.time < segments[0].0 {
                    // The window moved past the newest planned segment: count
                    // the segments missed by their average duration.
                    let gap = segments[0].0 - track.time.saturating_add(track.duration);
                    let total: i128 = segments.iter().map(|(_, d)| i128::from(*d)).sum();
                    let average = (total / segments.len() as i128).max(1);
                    let missed = ((i128::from(gap.max(0)) + average / 2) / average) as i64;
                    track.sequence.saturating_add(1).saturating_add(missed)
                } else {
                    // The provider rewrote segments already planned.
                    return Err(stop(Refusal::Timeline, Rule::Rewritten));
                }
            }
        }
    };
    let newest_sequence = first_sequence.saturating_add(last as i64);
    if previous.is_some_and(|track| newest_sequence < track.sequence) {
        return Err(stop(Refusal::Stale, Rule::Stale));
    }
    let (newest_time, newest_duration) = segments[last];
    let newest_end_ms = start_ms(newest_time.saturating_add(newest_duration));
    let oldest_end_ms = clock
        .time_shift_buffer_depth_ms
        .map_or(i64::MIN, |depth| newest_end_ms.saturating_sub(depth));
    let values = |number: i64, time: i64| Values {
        id: source.id,
        bandwidth: source.described.bandwidth,
        number,
        time,
    };
    let mut url_of = |pieces: &[Piece], number: i64, time: i64| -> Result<String, Stop> {
        let url = resolve_reference(&source.base, &expand(pieces, &values(number, time)))
            .ok_or(stop(Refusal::Malformed, Rule::Url))?;
        counted.url_chars = counted.url_chars.saturating_add(url.len() as i64);
        if counted.url_chars > i64::from(dash_admission_limits().url_chars) {
            return Err(stop(Refusal::Limit, Rule::UrlChars));
        }
        if !admitted(input.admission, &url, &input.manifest_url) {
            return Err(stop(Refusal::NotAdmitted, Rule::NotAdmitted));
        }
        Ok(url)
    };
    let init_url = url_of(&initialization, start_number, 0)?;
    let mut listed = Vec::new();
    for (at, (time, duration)) in segments.iter().copied().enumerate() {
        let sequence = first_sequence.saturating_add(at as i64);
        let segment_start_ms = start_ms(time);
        if sequence < 0 || start_ms(time.saturating_add(duration)) < oldest_end_ms {
            continue;
        }
        listed.push(DashHlsSegment {
            url: url_of(&media, start_number.saturating_add(at as i64), time)?,
            time,
            duration,
            sequence,
            start_ms: segment_start_ms,
            duration_us: scale(duration, 1_000_000, timescale),
        });
    }
    if listed.is_empty() {
        return Err(stop(Refusal::Timeline, Rule::Window));
    }
    let target_duration_s = listed
        .iter()
        .map(|segment| whole_seconds(segment.duration_us))
        .chain(previous.map(|track| track.target_duration_s))
        .max()
        .unwrap_or(1);
    let described = source.described;
    let track = DashHlsTrack {
        id: source.id.to_owned(),
        time: newest_time,
        duration: newest_duration,
        sequence: newest_sequence,
        target_duration_s,
    };
    Ok((
        DashHlsRepresentation {
            id: source.id.to_owned(),
            kind: described.kind,
            codecs: described.codecs,
            bandwidth: described.bandwidth,
            width: described.width,
            height: described.height,
            frame_rate_milli: described.frame_rate_milli,
            channels: described.channels,
            language: described.language,
            timescale,
            init_url,
            segments: listed,
            target_duration_s,
        },
        track,
    ))
}

/// Read one refresh of a live DASH manifest into what the gateway serves:
/// each video and sound representation with its initialization and the
/// segments in its window, resolved from its segment template and timeline
/// (`$RepresentationID$`, `$Number$`, `$Bandwidth$`, `$Time$`, with widths)
/// against the manifest's base URLs, timed on the wall clock from the
/// availability start, the period's start, the presentation time offset and
/// the timescale. A window (`timeShiftBufferDepth`) reaches back from the
/// newest segment's end, so the device's clock moves nothing but a last
/// entry repeated to now. Other content (subtitles, thumbnails) and adaptation
/// sets or representations with an essential property are left out.
///
/// A segment's media sequence number is its `$Number$` when the template
/// numbers its segments. Otherwise it follows the start times: the first
/// plan numbers the timeline's first segment by the template's start number,
/// and later ones number from the segment that started at the last plan's
/// newest, so that no segment's number changes while it is listed. A window
/// that moved past that segment goes on after it by the segments' average
/// duration. A manifest whose newest segment is older than the last plan's is
/// [`DashHlsRefusal::Stale`]: keep serving the last plan.
#[export]
pub fn dash_hls_plan(input: DashHlsInput) -> DashHlsPlanOutcome {
    match plan(&input) {
        Ok(plan) => DashHlsPlanOutcome::Planned { plan },
        Err(Stop { refusal, rule }) => DashHlsPlanOutcome::Refused { refusal, rule },
    }
}

fn plan(input: &DashHlsInput) -> Result<DashHlsPlan, Stop> {
    let tree = Tree::read(&input.document)?;
    let Some(root) = tree.nodes.first() else {
        return Err(stop(Refusal::Malformed, Rule::Root));
    };
    if !root.dash || root.local != "MPD" {
        return Err(stop(Refusal::Malformed, Rule::Root));
    }
    if root.get("type") != Some("dynamic") {
        return Err(stop(Refusal::Static, Rule::Type));
    }
    let availability_start_ms = root
        .get("availabilityStartTime")
        .and_then(date_time_ms)
        .ok_or(stop(Refusal::Malformed, Rule::AvailabilityStart))?;
    let time_shift_buffer_depth_ms = duration_ms(root.get("timeShiftBufferDepth"))?;
    let minimum_update_period_ms = duration_ms(root.get("minimumUpdatePeriod"))?;
    let suggested_presentation_delay_ms = duration_ms(root.get("suggestedPresentationDelay"))?;
    for location in tree.children(0, "Location") {
        let location = tree.node(location).text.trim().to_owned();
        if !dash_location_allowed(input.manifest_url.clone(), location) {
            return Err(stop(Refusal::Unsupported, Rule::Location));
        }
    }
    let mut base_urls = 0;
    let mpd_base = base(&tree, 0, &input.manifest_url, &mut base_urls)?;
    let periods: Vec<usize> = tree.children(0, "Period").collect();
    let [period] = periods[..] else {
        return Err(stop(Refusal::Periods, Rule::Periods));
    };
    let period_start_ms = duration_ms(tree.node(period).get("start"))?.unwrap_or(0);
    let clock = Clock {
        period_ms: availability_start_ms.saturating_add(period_start_ms),
        fetched_at_ms: input.fetched_at_ms,
        time_shift_buffer_depth_ms,
    };
    let period_base = base(&tree, period, &mpd_base, &mut base_urls)?;
    let period_template = Template::at(&tree, period, &Template::default())?;
    let mut sources = Vec::new();
    let mut representations = 0;
    let mut ids = BTreeSet::new();
    for set in tree.children(period, "AdaptationSet") {
        let set_base = base(&tree, set, &period_base, &mut base_urls)?;
        let set_template = Template::at(&tree, set, &period_template)?;
        let set_essential = tree.children(set, "EssentialProperty").next().is_some();
        for representation in tree.children(set, "Representation") {
            representations += 1;
            if !dash_manifest_shape_allowed(1, representations) {
                return Err(stop(Refusal::Limit, Rule::Representations));
            }
            let id = tree
                .node(representation)
                .get("id")
                .filter(|id| (1..=MAX_ID).contains(&id.len()))
                .ok_or(stop(Refusal::Malformed, Rule::RepresentationId))?;
            if !ids.insert(id) {
                return Err(stop(Refusal::Malformed, Rule::RepeatedId));
            }
            let representation_base = base(&tree, representation, &set_base, &mut base_urls)?;
            let template = Template::at(&tree, representation, &set_template)?;
            let essential = tree
                .children(representation, "EssentialProperty")
                .next()
                .is_some();
            if set_essential || essential {
                continue;
            }
            let Some(kind) = kind_of(&tree, set, representation)? else {
                continue;
            };
            sources.push(Source {
                id,
                described: describe(&tree, set, representation, kind)?,
                template,
                base: representation_base,
            });
        }
    }
    if !sources
        .iter()
        .any(|source| source.described.kind == DashHlsKind::Video)
    {
        return Err(stop(Refusal::Unsupported, Rule::NoVideo));
    }
    sources.sort_by_key(|source| source.described.kind == DashHlsKind::Audio);
    let mut counted = Counted {
        files: 0,
        url_chars: 0,
        gaps: 0,
    };
    let mut planned = Vec::with_capacity(sources.len());
    let mut tracks = Vec::with_capacity(sources.len());
    for source in sources {
        let (representation, track) =
            plan_representation(&tree, source, &clock, input, &mut counted)?;
        planned.push(representation);
        tracks.push(track);
    }
    let live_edge_ms = planned
        .iter()
        .filter_map(|representation| representation.segments.last())
        .map(|segment| segment.start_ms.saturating_add(segment.duration_us / 1000))
        .max()
        .unwrap_or(availability_start_ms);
    let shortest_target_ms = planned
        .iter()
        .map(|representation| i64::from(representation.target_duration_s) * 1000)
        .min()
        .unwrap_or(MIN_REFRESH_MS);
    let refresh_after_ms = minimum_update_period_ms
        .unwrap_or(shortest_target_ms / 2)
        .clamp(MIN_REFRESH_MS, MAX_REFRESH_MS);
    Ok(DashHlsPlan {
        state: DashHlsState { tracks },
        representations: planned,
        availability_start_ms,
        time_shift_buffer_depth_ms,
        minimum_update_period_ms,
        suggested_presentation_delay_ms,
        refresh_after_ms,
        live_edge_ms,
        gaps: counted.gaps,
    })
}

/// A duration in seconds, with at least three decimals and at most six.
fn seconds_text(us: i64) -> String {
    let text = format!("{}.{:06}", us / 1_000_000, us % 1_000_000);
    let trimmed = text.trim_end_matches('0');
    let decimals = trimmed.len() - trimmed.find('.').unwrap_or(trimmed.len()) - 1;
    text[..text.len() - 6 + decimals.max(3)].to_owned()
}

/// The multivariant playlist of a plan: a variant for each video
/// representation, with the sound as alternatives in one group, the first
/// the default. Sound representations of one language (or of none) are
/// bitrate tiers of one sound, as a DASH player adapts between them, not
/// choices for the viewer: only the one of the highest bandwidth is offered
/// (the first of equals), so the player keeps one sound throughout.
/// `addresses` are the gateway's addresses of the representations' media
/// playlists, in the plan's order; those of the other tiers are left out. A
/// variant's bandwidth adds the largest sound's, and its codecs each sound's.
/// None unless there is one usable address for each representation
/// ([`hls_replace_references`]) and a video representation.
#[export]
pub fn dash_hls_multivariant(plan: DashHlsPlan, addresses: Vec<String>) -> Option<String> {
    let representations = &plan.representations;
    if addresses.len() != representations.len() {
        return None;
    }
    let mut audio: Vec<usize> = Vec::new();
    for at in
        (0..representations.len()).filter(|at| representations[*at].kind == DashHlsKind::Audio)
    {
        let sound = &representations[at];
        match audio
            .iter_mut()
            .find(|kept| representations[**kept].language == sound.language)
        {
            Some(kept) if representations[*kept].bandwidth < sound.bandwidth => *kept = at,
            Some(_) => {}
            None => audio.push(at),
        }
    }
    let video: Vec<usize> = (0..representations.len())
        .filter(|at| representations[*at].kind == DashHlsKind::Video)
        .collect();
    if video.is_empty() {
        return None;
    }
    let mut text = String::from("#EXTM3U\n#EXT-X-VERSION:7\n");
    let mut ordered = Vec::with_capacity(addresses.len());
    let mut names: Vec<String> = Vec::new();
    for (place, at) in audio.iter().copied().enumerate() {
        let sound = &representations[at];
        let mut name = sound.language.clone().unwrap_or_else(|| "audio".to_owned());
        if names.contains(&name) {
            name = format!("{name} {}", place + 1);
        }
        names.push(name.clone());
        text.push_str(&format!(
            "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"{AUDIO_GROUP}\",NAME=\"{name}\","
        ));
        if let Some(language) = &sound.language {
            text.push_str(&format!("LANGUAGE=\"{language}\","));
        }
        text.push_str(if place == 0 {
            "DEFAULT=YES,"
        } else {
            "DEFAULT=NO,"
        });
        text.push_str("AUTOSELECT=YES,");
        if let Some(channels) = sound.channels {
            text.push_str(&format!("CHANNELS=\"{channels}\","));
        }
        text.push_str(&format!("URI=\"{}\"\n", addresses[at]));
        ordered.push(addresses[at].clone());
    }
    let sound_bandwidth = audio
        .iter()
        .map(|at| representations[*at].bandwidth)
        .max()
        .unwrap_or(0);
    let mut sound_codecs: Vec<&str> = Vec::new();
    for at in &audio {
        for codec in representations[*at].codecs.split(',') {
            if !sound_codecs.contains(&codec) {
                sound_codecs.push(codec);
            }
        }
    }
    for at in video {
        let picture = &representations[at];
        let mut codecs = picture.codecs.clone();
        for codec in &sound_codecs {
            codecs.push(',');
            codecs.push_str(codec);
        }
        text.push_str(&format!(
            "#EXT-X-STREAM-INF:BANDWIDTH={},CODECS=\"{codecs}\"",
            picture.bandwidth.saturating_add(sound_bandwidth)
        ));
        if let (Some(width), Some(height)) = (picture.width, picture.height) {
            text.push_str(&format!(",RESOLUTION={width}x{height}"));
        }
        if let Some(milli) = picture.frame_rate_milli {
            text.push_str(&format!(",FRAME-RATE={}.{:03}", milli / 1000, milli % 1000));
        }
        if !audio.is_empty() {
            text.push_str(&format!(",AUDIO=\"{AUDIO_GROUP}\""));
        }
        text.push('\n');
        text.push_str(&addresses[at]);
        text.push('\n');
        ordered.push(addresses[at].clone());
    }
    hls_replace_references(text, ordered)
}

/// One representation's live media playlist, under the gateway's names:
/// `base` and `i{playlist}-….mp4` for its initialization,
/// `s{playlist}-{sequence}.mp4` for each segment, as
/// [`super::live_gateway_listing`] names fragmented MP4. Each segment has its
/// program date-time and duration; the media sequence is the first listed
/// segment's, the target duration the plan's, and a live playlist has no end.
/// The newest segments are kept that fit the player's playlist limit
/// ([`native_player_tuning`]). None without a segment, or when `base` is not
/// usable in an address ([`hls_replace_references`]).
#[export]
pub fn dash_hls_media_playlist(
    representation: DashHlsRepresentation,
    playlist: i32,
    base: String,
) -> Option<DashHlsMediaPlaylist> {
    let init = format!("i{playlist}-{:x}.mp4", fnv1a(&representation.init_url));
    let target_duration_s = representation
        .segments
        .iter()
        .map(|segment| whole_seconds(segment.duration_us))
        .chain([representation.target_duration_s])
        .max()?;
    let head = |sequence: i64| {
        format!(
            "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:{target_duration_s}\n\
             #EXT-X-MEDIA-SEQUENCE:{sequence}\n#EXT-X-MAP:URI=\"{base}{init}\"\n"
        )
    };
    let room = (native_player_tuning().playlist_max_chars as usize)
        .checked_sub(head(i64::MAX).encode_utf16().count())?;
    let mut used = 0;
    let mut kept = Vec::new();
    for segment in representation.segments.iter().rev() {
        let name = format!("s{playlist}-{}.mp4", segment.sequence);
        let chunk = format!(
            "#EXT-X-PROGRAM-DATE-TIME:{}\n#EXTINF:{},\n{base}{name}\n",
            epoch_ms_rfc3339(segment.start_ms),
            seconds_text(segment.duration_us)
        );
        used += chunk.encode_utf16().count();
        if used > room {
            break;
        }
        kept.push((name, chunk, segment));
    }
    kept.reverse();
    let first = kept.first()?.2.sequence;
    let mut text = head(first);
    let mut segments = vec![LiveGatewaySegment {
        name: init,
        uri: representation.init_url.clone(),
    }];
    for (name, chunk, segment) in kept {
        text.push_str(&chunk);
        segments.push(LiveGatewaySegment {
            name,
            uri: segment.url.clone(),
        });
    }
    let addresses = segments
        .iter()
        .map(|segment| format!("{base}{}", segment.name))
        .collect();
    let text = hls_replace_references(text, addresses)?;
    Some(DashHlsMediaPlaylist {
        timeline: timeline(&text),
        text,
        segments,
    })
}

#[cfg(test)]
mod tests {
    use super::super::hls_gateway::HlsKeys;
    use super::super::live_gateway::{LiveGatewayPlaylist, LiveGatewayRole, live_gateway_playlist};
    use super::*;

    const MANIFEST: &str = "https://ds-linear-abematv.akamaized.net/channel/fixture/1080/playlist.mpd?t=synthetic&enc=clear&dt=pc_chrome&ut=1";
    const FETCHED: i64 = 1_765_000_020_000;

    fn timeline(entries: &str) -> String {
        format!("<SegmentTimeline>{entries}</SegmentTimeline>")
    }

    /// An ABEMA-shaped live manifest: dynamic, one period, five video and
    /// three sound representations in two sets, a template with `$Time$` at
    /// each set, ClearKey `cenc` with a made-up key ID.
    fn manifest(video: &str, audio: &str) -> String {
        let video_reps: String = [
            ("v0", 400_000, 640, 360),
            ("v1", 900_000, 960, 540),
            ("v2", 1_500_000, 1280, 720),
            ("v3", 3_000_000, 1920, 1080),
            ("v4", 6_000_000, 1920, 1080),
        ]
        .iter()
        .map(|(id, bandwidth, width, height)| {
            format!(
                "<Representation id=\"{id}\" bandwidth=\"{bandwidth}\" width=\"{width}\" height=\"{height}\" codecs=\"avc1.64001f\"/>"
            )
        })
        .collect();
        let audio_reps: String = [("a0", 64_000), ("a1", 128_000), ("a2", 192_000)]
            .iter()
            .map(|(id, bandwidth)| {
                format!("<Representation id=\"{id}\" bandwidth=\"{bandwidth}\" audioSamplingRate=\"48000\"/>")
            })
            .collect();
        format!(
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n\
             <MPD xmlns=\"urn:mpeg:dash:schema:mpd:2011\" xmlns:cenc=\"urn:mpeg:cenc:2013\" \
             type=\"dynamic\" availabilityStartTime=\"1970-01-01T00:00:00Z\" \
             publishTime=\"2025-12-06T05:47:00Z\" minimumUpdatePeriod=\"PT2S\" \
             timeShiftBufferDepth=\"PT30S\" suggestedPresentationDelay=\"PT6S\" \
             minBufferTime=\"PT2S\" profiles=\"urn:mpeg:dash:profile:isoff-live:2011\">\
             <Period id=\"p0\" start=\"PT0S\">\
             <AdaptationSet id=\"0\" contentType=\"video\" mimeType=\"video/mp4\" \
             frameRate=\"30000/1001\" segmentAlignment=\"true\" startWithSAP=\"1\">\
             <ContentProtection schemeIdUri=\"urn:mpeg:dash:mp4protection:2011\" value=\"cenc\" \
             cenc:default_KID=\"00112233-4455-6677-8899-aabbccddeeff\"/>\
             <ContentProtection schemeIdUri=\"urn:uuid:e2719d58-a985-b3c9-781a-b030af78d30e\"/>\
             <SegmentTemplate timescale=\"90000\" initialization=\"$RepresentationID$/init.mp4\" \
             media=\"$RepresentationID$/$Time$.m4s\">{video}</SegmentTemplate>\
             {video_reps}</AdaptationSet>\
             <AdaptationSet id=\"1\" contentType=\"audio\" mimeType=\"audio/mp4\" lang=\"ja\" \
             codecs=\"mp4a.40.2\">\
             <AudioChannelConfiguration schemeIdUri=\"urn:mpeg:dash:23003:3:audio_channel_configuration:2011\" value=\"2\"/>\
             <ContentProtection schemeIdUri=\"urn:mpeg:dash:mp4protection:2011\" value=\"cenc\" \
             cenc:default_KID=\"00112233-4455-6677-8899-aabbccddeeff\"/>\
             <SegmentTemplate timescale=\"48000\" initialization=\"$RepresentationID$/init.mp4\" \
             media=\"$RepresentationID$/$Time$.m4s\">{audio}</SegmentTemplate>\
             {audio_reps}</AdaptationSet></Period></MPD>\n"
        )
    }

    /// 2 s video segments at 90 kHz, starting at `first` seconds since the
    /// epoch, `count` of them.
    fn video(first: i64, count: i64) -> String {
        timeline(&format!(
            "<S t=\"{}\" d=\"180000\" r=\"{}\"/>",
            first * 90_000,
            count - 1
        ))
    }

    /// AAC's 2 s at 48 kHz: three of 94 frames and one of 93, repeated.
    fn audio(first: i64, groups: i64) -> String {
        let mut entries = format!(
            "<S t=\"{}\" d=\"96256\" r=\"2\"/><S d=\"95232\"/>",
            first * 48_000
        );
        for _ in 1..groups {
            entries.push_str("<S d=\"96256\" r=\"2\"/><S d=\"95232\"/>");
        }
        timeline(&entries)
    }

    fn input(document: String, state: DashHlsState) -> DashHlsInput {
        DashHlsInput {
            document,
            manifest_url: MANIFEST.to_owned(),
            fetched_at_ms: FETCHED,
            admission: DashHlsAdmission::Abema,
            state,
        }
    }

    fn planned(outcome: DashHlsPlanOutcome) -> DashHlsPlan {
        match outcome {
            DashHlsPlanOutcome::Planned { plan } => plan,
            DashHlsPlanOutcome::Refused { refusal, rule } => {
                panic!("refused: {refusal:?} {rule:?}")
            }
        }
    }

    fn refused(outcome: DashHlsPlanOutcome) -> DashHlsRefusal {
        match outcome {
            DashHlsPlanOutcome::Refused { refusal, .. } => refusal,
            DashHlsPlanOutcome::Planned { .. } => panic!("planned"),
        }
    }

    fn sequences(plan: &DashHlsPlan, id: &str) -> Vec<(i64, i64)> {
        plan.representations
            .iter()
            .find(|representation| representation.id == id)
            .unwrap()
            .segments
            .iter()
            .map(|segment| (segment.time, segment.sequence))
            .collect()
    }

    #[test]
    fn an_abema_shaped_manifest_is_planned() {
        let first = FETCHED / 1000 - 20;
        let plan = planned(dash_hls_plan(input(
            manifest(&video(first, 10), &audio(first, 2)),
            DashHlsState::default(),
        )));
        let ids: Vec<&str> = plan.representations.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, ["v0", "v1", "v2", "v3", "v4", "a0", "a1", "a2"]);
        let v3 = &plan.representations[3];
        assert_eq!(v3.kind, DashHlsKind::Video);
        assert_eq!(
            (v3.width, v3.height, v3.frame_rate_milli),
            (Some(1920), Some(1080), Some(29_970))
        );
        assert_eq!(
            v3.init_url,
            "https://ds-linear-abematv.akamaized.net/channel/fixture/1080/v3/init.mp4"
        );
        // The window keeps 30 s behind the newest segment's end: all ten.
        assert_eq!(v3.segments.len(), 10);
        let segment = &v3.segments[0];
        assert_eq!(
            segment.url,
            format!(
                "https://ds-linear-abematv.akamaized.net/channel/fixture/1080/v3/{}.m4s",
                first * 90_000
            )
        );
        assert_eq!(
            (segment.sequence, segment.start_ms, segment.duration_us),
            (1, first * 1000, 2_000_000)
        );
        assert_eq!(v3.target_duration_s, 2);
        let a0 = &plan.representations[5];
        assert_eq!(
            (a0.channels, a0.language.as_deref(), a0.codecs.as_str()),
            (Some(2), Some("ja"), "mp4a.40.2")
        );
        assert_eq!(a0.segments.len(), 8);
        assert_eq!(a0.segments[3].duration_us, 1_984_000);
        assert_eq!(plan.live_edge_ms, FETCHED);
        assert_eq!(plan.refresh_after_ms, 2000);
        assert_eq!(plan.suggested_presentation_delay_ms, Some(6000));
        assert_eq!(plan.gaps, 0);
        assert_eq!(plan.state.tracks.len(), 8);
    }

    #[test]
    fn numbers_follow_start_times_across_refreshes() {
        let first = FETCHED / 1000 - 20;
        let one = planned(dash_hls_plan(input(
            manifest(&video(first, 10), &audio(first, 2)),
            DashHlsState::default(),
        )));
        // Three segments later the window has slid: the provider dropped
        // three and added three.
        let two = planned(dash_hls_plan(input(
            manifest(&video(first + 6, 10), &audio(first + 8, 2)),
            one.state.clone(),
        )));
        for id in ["v0", "v4", "a1"] {
            let before = sequences(&one, id);
            let after = sequences(&two, id);
            for (time, sequence) in &after {
                if let Some((_, earlier)) = before.iter().find(|(known, _)| known == time) {
                    assert_eq!(earlier, sequence, "{id} at {time}");
                }
            }
            assert!(after.windows(2).all(|pair| pair[1].1 == pair[0].1 + 1));
        }
        assert_eq!(sequences(&two, "v0")[0].1, 4);
        assert_eq!(sequences(&two, "a0")[0].1, 5);
        // The same manifest again changes nothing.
        let again = planned(dash_hls_plan(input(
            manifest(&video(first + 6, 10), &audio(first + 8, 2)),
            two.state.clone(),
        )));
        assert_eq!(again, two);
    }

    #[test]
    fn a_window_that_moved_past_the_plan_goes_on_by_duration() {
        let first = FETCHED / 1000 - 100;
        let one = planned(dash_hls_plan(input(
            manifest(&video(first, 10), &audio(first, 2)),
            DashHlsState::default(),
        )));
        // 40 s later, ten new segments and none in common.
        let two = planned(dash_hls_plan(input(
            manifest(&video(first + 40, 10), &audio(first + 40, 2)),
            one.state.clone(),
        )));
        // The last plan's newest was 10, and ten segments were missed.
        assert_eq!(sequences(&two, "v0")[0].1, 21);
        assert_eq!(sequences(&two, "a0")[0].1, 21);
    }

    #[test]
    fn an_older_manifest_is_stale() {
        let first = FETCHED / 1000 - 20;
        let one = planned(dash_hls_plan(input(
            manifest(&video(first + 6, 10), &audio(first + 8, 2)),
            DashHlsState::default(),
        )));
        assert_eq!(
            refused(dash_hls_plan(input(
                manifest(&video(first, 10), &audio(first, 2)),
                one.state
            ))),
            DashHlsRefusal::Stale
        );
    }

    #[test]
    fn the_window_is_the_time_shift_buffer_depth() {
        let first = FETCHED / 1000 - 60;
        let plan = planned(dash_hls_plan(input(
            manifest(&video(first, 30), &audio(first, 7)),
            DashHlsState::default(),
        )));
        let v0 = &plan.representations[0];
        // 30 s behind the newest end: segments ending at or after it.
        assert_eq!(v0.segments.len(), 16);
        assert_eq!(v0.segments[0].sequence, 15);
    }

    #[test]
    fn a_last_repeat_to_now_ends_at_the_fetch() {
        let first = FETCHED / 1000 - 9;
        let document = manifest(
            &timeline(&format!(
                "<S t=\"{}\" d=\"180000\" r=\"-1\"/>",
                first * 90_000
            )),
            &audio(first, 1),
        );
        let plan = planned(dash_hls_plan(input(document, DashHlsState::default())));
        // 9 s since the first start: four whole segments have ended.
        assert_eq!(plan.representations[0].segments.len(), 4);
    }

    #[test]
    fn an_open_repeat_runs_to_the_next_start() {
        let first = FETCHED / 1000 - 20;
        let start = first * 90_000;
        let document = manifest(
            &timeline(&format!(
                "<S t=\"{start}\" d=\"180000\" r=\"-1\"/><S t=\"{}\" d=\"180000\"/>",
                start + 540_000
            )),
            &audio(first, 1),
        );
        let plan = planned(dash_hls_plan(input(document, DashHlsState::default())));
        let times: Vec<i64> = plan.representations[0]
            .segments
            .iter()
            .map(|segment| segment.time)
            .collect();
        assert_eq!(
            times,
            [start, start + 180_000, start + 360_000, start + 540_000]
        );
        assert_eq!(plan.gaps, 0);
    }

    /// Each refusal names its rule, for a host's diagnostics.
    #[test]
    fn refusals_name_their_rules() {
        let first = FETCHED / 1000 - 20;
        let good = manifest(&video(first, 10), &audio(first, 2));
        let rule = |document: String| match dash_hls_plan(input(document, DashHlsState::default()))
        {
            DashHlsPlanOutcome::Refused { rule, .. } => rule,
            DashHlsPlanOutcome::Planned { .. } => panic!("planned"),
        };
        assert_eq!(rule(good.replace("dynamic", "static")), DashHlsRule::Type);
        assert_eq!(
            rule(good.replace("video/mp4", "video/webm")),
            DashHlsRule::MimeType
        );
        assert_eq!(
            rule(good.replace(" codecs=\"avc1.64001f\"", "")),
            DashHlsRule::Codecs
        );
        assert_eq!(
            rule(good.replace("$Time$.m4s", "$Number$-$Time$.m4s")),
            DashHlsRule::TemplateTerms
        );
        assert_eq!(
            rule(good.replace("$Time$.m4s", "$Tim.m4s")),
            DashHlsRule::TemplateIdentifier
        );
        assert_eq!(
            rule(good.replace("$Time$.m4s", "$Time%5d$.m4s")),
            DashHlsRule::TemplateWidth
        );
        assert_eq!(
            rule(good.replacen("<SegmentTemplate", "<SegmentList/><SegmentTemplate", 1)),
            DashHlsRule::SegmentList
        );
        assert_eq!(
            rule(good.replace(
                "$RepresentationID$/$Time$.m4s",
                "$RepresentationID$/$Time$.m4s?x=1"
            )),
            DashHlsRule::NotAdmitted
        );
        assert_eq!(
            rule(good.replace("d=\"180000\"", "d=\"0\"")),
            DashHlsRule::TimelineDuration
        );
        assert_eq!(
            rule(good.replace("id=\"a2\"", "id=\"a1\"")),
            DashHlsRule::RepeatedId
        );
        assert_eq!(
            rule(good.replace("frameRate=\"30000/1001\"", "frameRate=\"fast\"")),
            DashHlsRule::FrameRate
        );
        assert_eq!(
            rule(good.replace(
                "<Period ",
                "<Location>https://example.com/x.mpd</Location><Period "
            )),
            DashHlsRule::Location
        );
        assert_eq!(rule(good.replace("</MPD>", "")), DashHlsRule::Xml);
    }

    /// Media3 reads a frame rate written as one decimal number too.
    #[test]
    fn decimal_frame_rates() {
        assert_eq!(frame_rate_milli("30000/1001"), Some(29_970));
        assert_eq!(frame_rate_milli("25"), Some(25_000));
        assert_eq!(frame_rate_milli("29.97"), Some(29_970));
        assert_eq!(frame_rate_milli("59.9405"), Some(59_941));
        assert_eq!(frame_rate_milli("0"), None);
        assert_eq!(frame_rate_milli("1e3"), None);
        assert_eq!(frame_rate_milli(".5"), None);
        let first = FETCHED / 1000 - 20;
        let good = manifest(&video(first, 10), &audio(first, 2));
        let plan = planned(dash_hls_plan(input(
            good.replace("frameRate=\"30000/1001\"", "frameRate=\"29.97\""),
            DashHlsState::default(),
        )));
        assert_eq!(plan.representations[0].frame_rate_milli, Some(29_970));
    }

    #[test]
    fn refusals() {
        let first = FETCHED / 1000 - 20;
        let good = manifest(&video(first, 10), &audio(first, 2));
        let refuse =
            |document: String| refused(dash_hls_plan(input(document, DashHlsState::default())));
        assert_eq!(
            refuse(good.replace("dynamic", "static")),
            DashHlsRefusal::Static
        );
        assert_eq!(
            refuse(good.replace("</Period>", "</Period><Period id=\"p1\"/>")),
            DashHlsRefusal::Periods
        );
        assert_eq!(
            refuse(good.replace("$Time$.m4s", "$Number$-$Time$.m4s")),
            DashHlsRefusal::Template
        );
        assert_eq!(
            refuse(good.replace("$Time$.m4s", "x.m4s")),
            DashHlsRefusal::Template
        );
        assert_eq!(
            refuse(good.replace("$Time$.m4s", "$Tim.m4s")),
            DashHlsRefusal::Template
        );
        assert_eq!(
            refuse(good.replace("$Time$.m4s", "$Time%5d$.m4s")),
            DashHlsRefusal::Template
        );
        assert_eq!(
            refuse(good.replacen("<SegmentTemplate", "<SegmentList/><SegmentTemplate", 1)),
            DashHlsRefusal::Unsupported
        );
        assert_eq!(
            refuse(good.replace(&video(first, 10), "")),
            DashHlsRefusal::Unsupported
        );
        assert_eq!(
            refuse(good.replace("video/mp4", "video/webm")),
            DashHlsRefusal::Unsupported
        );
        assert_eq!(
            refuse(good.replace(
                "$RepresentationID$/$Time$",
                "https://other-abematv.akamaized.net/$Time$"
            )),
            DashHlsRefusal::NotAdmitted
        );
        assert_eq!(
            refuse(good.replace(
                "$RepresentationID$/$Time$.m4s",
                "$RepresentationID$/$Time$.m4s?x=1"
            )),
            DashHlsRefusal::NotAdmitted
        );
        assert_eq!(
            refuse(good.replace("d=\"180000\"", "d=\"0\"")),
            DashHlsRefusal::Timeline
        );
        assert_eq!(
            refuse(good.replace(
                &video(first, 10),
                &timeline("<S t=\"900000\" d=\"180000\"/><S t=\"810000\" d=\"180000\"/>")
            )),
            DashHlsRefusal::Timeline
        );
        assert_eq!(
            refuse(
                good.replace("<MPD ", "<MPD foo=\"1\" ")
                    .replace("</MPD>", "")
            ),
            DashHlsRefusal::Malformed
        );
        assert_eq!(
            refuse("x".repeat(dash_manifest_limits().bytes as usize + 1)),
            DashHlsRefusal::TooLarge
        );
        let files = i64::from(dash_admission_limits().segments);
        assert_eq!(
            refuse(good.replace(&video(first, 10), &video(first, files + 1))),
            DashHlsRefusal::Limit
        );
    }

    #[test]
    fn templates_expand_with_widths() {
        let pieces =
            template_pieces("$RepresentationID$/$Number%05d$-$Bandwidth$-$Time$$$.m4s").unwrap();
        let values = Values {
            id: "v1",
            bandwidth: 900_000,
            number: 42,
            time: 7,
        };
        assert_eq!(expand(&pieces, &values), "v1/00042-900000-7$.m4s");
    }

    #[test]
    fn numbered_templates_use_their_numbers() {
        let first = FETCHED / 1000 - 20;
        let document = manifest(&video(first, 10), &audio(first, 2))
            .replace("$Time$.m4s", "$Number%06d$.m4s")
            .replace(
                "timescale=\"90000\"",
                "timescale=\"90000\" startNumber=\"500\"",
            );
        let plan = planned(dash_hls_plan(input(document, DashHlsState::default())));
        let v0 = &plan.representations[0];
        assert_eq!(v0.segments[0].sequence, 500);
        assert!(v0.segments[0].url.ends_with("/v0/000500.m4s"));
    }

    #[test]
    fn base_urls_resolve_level_by_level() {
        let first = FETCHED / 1000 - 20;
        let document = manifest(&video(first, 10), &audio(first, 2))
            .replace("<Period id=\"p0\" start=\"PT0S\">", "<BaseURL>https://ds-linear-abematv.akamaized.net/base/</BaseURL><Period id=\"p0\" start=\"PT0S\"><BaseURL>live/</BaseURL>");
        let plan = planned(dash_hls_plan(input(document, DashHlsState::default())));
        assert_eq!(
            plan.representations[0].init_url,
            "https://ds-linear-abematv.akamaized.net/base/live/v0/init.mp4"
        );
    }

    #[test]
    fn the_gateway_serves_the_playlists_as_written() {
        let first = FETCHED / 1000 - 20;
        let plan = planned(dash_hls_plan(input(
            manifest(&video(first, 10), &audio(first, 2)),
            DashHlsState::default(),
        )));
        let base = "http://127.0.0.1:8080/secret/";
        let addresses: Vec<String> = (1..=plan.representations.len())
            .map(|number| format!("{base}p{number}.m3u8"))
            .collect();
        let multivariant = dash_hls_multivariant(plan.clone(), addresses.clone()).unwrap();
        assert!(multivariant.contains(
            "#EXT-X-STREAM-INF:BANDWIDTH=3192000,CODECS=\"avc1.64001f,mp4a.40.2\",RESOLUTION=1920x1080,FRAME-RATE=29.970,AUDIO=\"audio\"\n"
        ));
        // The three sounds are tiers of one: only the best is offered.
        assert!(multivariant.contains(
            "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",NAME=\"ja\",LANGUAGE=\"ja\",DEFAULT=YES,AUTOSELECT=YES,CHANNELS=\"2\",URI=\"http://127.0.0.1:8080/secret/p8.m3u8\"\n"
        ));
        assert_eq!(multivariant.matches("#EXT-X-MEDIA:").count(), 1);
        let LiveGatewayPlaylist::Renditions {
            text,
            references,
            roles,
            ..
        } = live_gateway_playlist(multivariant.clone(), HlsKeys::Refused)
        else {
            panic!("not renditions");
        };
        assert_eq!(text, multivariant);
        assert_eq!(references.len(), 6);
        assert_eq!(
            roles
                .iter()
                .filter(|role| **role == LiveGatewayRole::Alternate)
                .count(),
            1
        );
        let media =
            dash_hls_media_playlist(plan.representations[0].clone(), 1, base.to_owned()).unwrap();
        assert!(media.text.starts_with(
            "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:1\n#EXT-X-MAP:URI=\"http://127.0.0.1:8080/secret/i1-"
        ));
        assert!(!media.text.contains("ENDLIST"));
        assert_eq!(media.segments.len(), 11);
        assert_eq!(media.segments[1].name, "s1-1.mp4");
        // Timed by its dates, as a picture's playlist is read.
        let newest = media.timeline.last().unwrap();
        assert_eq!(
            (newest.sequence, newest.start_time_ms, newest.duration_ms),
            (10, (first + 18) * 1000, 2000)
        );
        assert_eq!(media.timeline.len(), 8);
        let LiveGatewayPlaylist::Segments {
            text,
            references,
            producing,
        } = live_gateway_playlist(media.text.clone(), HlsKeys::Refused)
        else {
            panic!("not segments");
        };
        assert_eq!(
            (text, references.len(), producing),
            (media.text.clone(), 11, 0)
        );
        assert!(
            dash_hls_media_playlist(plan.representations[0].clone(), 1, "a\"b/".to_owned())
                .is_none()
        );
        assert!(dash_hls_multivariant(plan, addresses[1..].to_vec()).is_none());
    }

    #[test]
    fn long_windows_keep_the_newest_that_fit() {
        let segments: Vec<DashHlsSegment> = (0..20_000)
            .map(|at| DashHlsSegment {
                url: format!("https://ds-linear-abematv.akamaized.net/x/{at}.m4s"),
                time: at * 2,
                duration: 2,
                sequence: at,
                start_ms: 1_765_000_000_000 + at * 2000,
                duration_us: 2_000_000,
            })
            .collect();
        let representation = DashHlsRepresentation {
            id: "v".to_owned(),
            kind: DashHlsKind::Video,
            codecs: "avc1.64001f".to_owned(),
            bandwidth: 1,
            width: None,
            height: None,
            frame_rate_milli: None,
            channels: None,
            language: None,
            timescale: 1,
            init_url: "https://ds-linear-abematv.akamaized.net/x/init.mp4".to_owned(),
            segments,
            target_duration_s: 2,
        };
        let media =
            dash_hls_media_playlist(representation, 3, "http://127.0.0.1:1/s/".to_owned()).unwrap();
        assert!(
            media.text.encode_utf16().count() <= native_player_tuning().playlist_max_chars as usize
        );
        assert_eq!(media.segments.last().unwrap().name, "s3-19999.mp4");
        assert!(media.segments.len() < 20_000);
    }

    #[test]
    fn durations_are_written_exactly() {
        assert_eq!(seconds_text(2_000_000), "2.000");
        assert_eq!(seconds_text(1_984_000), "1.984");
        assert_eq!(seconds_text(2_002_002), "2.002002");
        assert_eq!(seconds_text(1_500), "0.0015");
        assert_eq!(
            epoch_ms_rfc3339(1_765_000_000_123),
            "2025-12-06T05:46:40.123Z"
        );
        assert_eq!(epoch_ms_rfc3339(0), "1970-01-01T00:00:00.000Z");
    }
}
