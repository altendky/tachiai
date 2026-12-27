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
//! What this reading does not know is refused rather than guessed: segment
//! lists and indexes, a live template without a timeline, `$Number$` beside
//! `$Time$`.
//!
//! A manifest may have several periods (#1743), as ABEMA's live channels do
//! where a programme gives way to a clear interval and back. The playlists
//! the player is given are fixed by the first plan, one for each
//! representation of its richest period; each goes on through every period
//! with the matching representation of that period, a discontinuity and the
//! period's own initialization at each period's start. Whether a period's
//! segments are decrypted is told by its initialization
//! ([`super::dash_hls_init_key`]), as the player itself would tell it.
//!
//! A segment keeps its media sequence number for as long as it is listed,
//! since AVPlayer refuses a playlist in which a number changes its segment
//! (#1624), and its discontinuity sequence number likewise. The numbers
//! follow the segments' periods and start times through the plan's state
//! ([`DashHlsState`]): the host passes each plan's state into the next.
//!
//! The host's rewind buffer (#1745) keeps segments after they leave the
//! manifest, as Android's does: each plan declares the files of its window
//! ([`DashHlsDeclared`]) for the buffer's index ([`super::LiveCacheIndex`]),
//! which decides what is recorded and kept, and a playlist keeps listing what
//! left the manifest while the buffer holds it, with the numbers, dates,
//! discontinuities and initializations it had.
//!
//! A static manifest (#1747), such as a broadcast's catch-up, is planned once
//! as a whole: every segment of every period is listed from the
//! presentation's start, the playlists end, and there is no refresh and no
//! rewind buffer. Its segments may be counted by a timeline or, where its
//! periods' lengths are known, by a template's `duration` and `$Number$`.
//!
//! Addresses are the provider's: never log them.

use std::collections::{BTreeMap, BTreeSet, HashSet};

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

/// One of the player's playlists after a plan: the representation the first
/// plan offered it as, where its numbering stands (its newest segment) and
/// the target duration its playlist has stated.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DashHlsTrack {
    /// The representation's id in the period the first plan read it from.
    pub id: String,
    /// What the first plan offered, which a later period's representations
    /// are matched against.
    pub kind: DashHlsKind,
    pub codecs: String,
    pub bandwidth: i64,
    pub width: Option<i32>,
    pub height: Option<i32>,
    pub frame_rate_milli: Option<i32>,
    pub channels: Option<i32>,
    pub language: Option<String>,
    /// The newest segment's start and end on the wall clock, by which it is
    /// known in the next refresh.
    pub start_ms: i64,
    pub end_ms: i64,
    /// The newest segment's media and discontinuity sequence numbers.
    pub sequence: i64,
    pub discontinuity: i64,
    /// The target duration stated so far, in seconds; it never falls.
    pub target_duration_s: i32,
    /// The segments its playlist listed, oldest first, which stay listed
    /// while the rewind buffer holds them (#1745).
    pub listed: Vec<DashHlsSegment>,
}

/// What one feed's plans remember between refreshes: the player's playlists,
/// video first. Start with the empty state and pass each plan's state into
/// the next.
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
    /// The URLs of the segments the rewind buffer holds (#1745); none without
    /// one. Never log them.
    pub cached: Vec<String>,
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
    /// The absolute, admitted URL of its period's initialization, which
    /// tells how it is served ([`super::dash_hls_init_key`]). Never log it.
    pub init_url: String,
    /// Its discontinuity sequence number: one more for each period begun
    /// since the first plan's first. It does not change while it is listed.
    pub discontinuity: i64,
}

/// One playlist the player may be given: a representation as the first
/// plan offered it, and its segments in every period.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DashHlsRepresentation {
    pub id: String,
    pub kind: DashHlsKind,
    pub codecs: String,
    /// Peak bits a second.
    pub bandwidth: i64,
    /// The highest bandwidth of the representations its listed segments come
    /// from, through the periods (#1743).
    pub peak_bandwidth: i64,
    pub width: Option<i32>,
    pub height: Option<i32>,
    /// Frames a second, in thousandths.
    pub frame_rate_milli: Option<i32>,
    pub channels: Option<i32>,
    /// A language tag, when it has the shape of one.
    pub language: Option<String>,
    /// The timescale and the absolute, admitted URL of the initialization
    /// of its newest segment's representation. Never log the URL.
    pub timescale: i64,
    pub init_url: String,
    /// Its segments in the window, oldest first, through the periods; at
    /// least one. The first `retained` are no longer in the manifest, but in
    /// the rewind buffer.
    pub segments: Vec<DashHlsSegment>,
    pub retained: i32,
    pub target_duration_s: i32,
    /// A static manifest's: every segment is listed and the playlist ends.
    pub ended: bool,
}

/// A file of a plan's window, as the rewind buffer's index takes it
/// ([`super::LiveDeclaredSegment`], without the host's id): a period by its
/// discontinuity, the pictures and the sounds each one adaptation set, of
/// Media3's track types, a representation by its own id in its period, and
/// the times on the wall clock.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DashHlsDeclared {
    /// The absolute, admitted URL. Never log it.
    pub url: String,
    pub period_key: String,
    pub adaptation_index: i32,
    pub track: i32,
    pub representation_id: String,
    pub bandwidth: i32,
    /// Its start within its period.
    pub start_us: i64,
    pub start_ms: i64,
    pub end_ms: i64,
    pub initialization: bool,
}

/// What one refresh of a live manifest offers.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DashHlsPlan {
    /// The state to pass with the next refresh.
    pub state: DashHlsState,
    /// The playlists of the state, in its order: video first, then sound,
    /// each in the manifest's order; at least one video.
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
    /// The manifest's periods, and the position of the newest segment's,
    /// for diagnostics.
    pub periods: i32,
    pub newest_period: i32,
    /// The files of the window, each once, for the rewind buffer (#1745),
    /// and the window's length: its newest segment's end less its oldest's
    /// start.
    pub declared: Vec<DashHlsDeclared>,
    pub window_ms: i64,
    /// A static manifest's whole presentation (#1747): its times run from
    /// the presentation's start, not the wall clock; nothing is declared for
    /// a rewind buffer, and it is not read again.
    pub ended: bool,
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
    /// Of a type neither live (`dynamic`) nor whole (`static`).
    UnknownType,
    /// No period, more than a manifest may have, or periods whose starts
    /// cannot be told or do not follow each other.
    Periods,
    /// A feature this reading does not serve: segment lists or indexes, a
    /// template without a timeline (or, in a static manifest, a duration) or
    /// an initialization, another location, a format other than fragmented
    /// MP4, no codecs, no video, a period without a representation for one
    /// of the playlists, or a live manifest's refresh that turned static.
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
    /// The `MPD@type`: neither `dynamic` nor `static`, or `static` in a
    /// refresh of a live manifest.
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
    /// A period's start: neither written nor following from the period
    /// before, or not after that period's.
    PeriodStart,
    /// A period without a representation of a playlist's kind.
    Unmatched,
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
    /// A template without media, an initialization or a timeline (or, in a
    /// static manifest, a duration).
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
    /// A static manifest's period whose end cannot be told, where a
    /// timeline repeats to it or a template's duration counts its segments.
    PeriodEnd,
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
    /// Segments or periods already planned, written again with other times.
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
    /// Each initialization and listed segment in the playlist's order, each
    /// initialization before its period's segments: the gateway's name and
    /// the provider's URL, as [`super::live_gateway_listing`] names them.
    pub segments: Vec<LiveGatewaySegment>,
    /// For each of `segments`, the position in `segments` of the
    /// initialization it is served with; an initialization's own.
    pub initializations: Vec<i32>,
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
    /// Each segment's duration, where no timeline counts them.
    duration: Option<String>,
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
        own("duration", &mut template.duration);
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
/// for the last, to `now` (the fetch or the period's end, in the
/// timescale), in whole segments; without one it is refused.
fn expand_timeline(entries: &[Entry], now: Option<i64>, files: &mut i64) -> Result<Expanded, Stop> {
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
                    None => now.ok_or(stop(Refusal::Periods, Rule::PeriodEnd))?,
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
#[derive(Clone)]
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

impl Counted {
    /// A declared file's absolute URL, counted and admitted.
    fn url(&mut self, base: &str, reference: &str, input: &DashHlsInput) -> Result<String, Stop> {
        let url = resolve_reference(base, reference).ok_or(stop(Refusal::Malformed, Rule::Url))?;
        self.url_chars = self.url_chars.saturating_add(url.len() as i64);
        if self.url_chars > i64::from(dash_admission_limits().url_chars) {
            return Err(stop(Refusal::Limit, Rule::UrlChars));
        }
        if !admitted(input.admission, &url, &input.manifest_url) {
            return Err(stop(Refusal::NotAdmitted, Rule::NotAdmitted));
        }
        Ok(url)
    }
}

/// One representation of one period, read: its template's numbers, its
/// timeline's segments and its initialization.
struct Read {
    id: String,
    described: Described,
    timescale: i64,
    start_number: i64,
    offset: i64,
    media: String,
    base: String,
    init_url: String,
    /// Each segment's start and duration, in the timescale.
    segments: Vec<(i64, i64)>,
}

/// One period: its start on the wall clock, its end (the next period's
/// start, if there is one) and its representations, video first.
struct Period {
    start_ms: i64,
    end_ms: Option<i64>,
    reads: Vec<Read>,
}

/// One representation of a period, its timeline expanded and its
/// initialization admitted. A last entry repeated without end runs to the
/// fetch, or to the period's end before it; in a static manifest
/// (`ended`), to the period's end. A static manifest's template may count
/// its segments by their duration instead, through the period.
fn read_representation(
    tree: &Tree,
    source: Source,
    period: (i64, Option<i64>),
    ended: bool,
    input: &DashHlsInput,
    counted: &mut Counted,
) -> Result<Read, Stop> {
    let template = &source.template.clone();
    let (Some(media), Some(initialization)) = (
        template.media.as_deref(),
        template.initialization.as_deref(),
    ) else {
        return Err(stop(Refusal::Unsupported, Rule::TemplateMissing));
    };
    let timeline = template.timeline;
    if timeline.is_none() && !(ended && template.duration.is_some()) {
        return Err(stop(Refusal::Unsupported, Rule::TemplateMissing));
    }
    let media_pieces = template_pieces(media)?;
    let initialization = template_pieces(initialization)?;
    if uses(&media_pieces, Identifier::Number) == uses(&media_pieces, Identifier::Time)
        || uses(&initialization, Identifier::Number)
        || uses(&initialization, Identifier::Time)
        || (timeline.is_none() && !uses(&media_pieces, Identifier::Number))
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
    let (start_ms, end_ms) = period;
    // The period's end in the timescale, as the timeline counts it.
    let at = |ms: i64| scale(ms.saturating_sub(start_ms), timescale, 1000).saturating_add(offset);
    let Some(timeline) = timeline else {
        let duration = number(template.duration.as_ref())?
            .filter(|duration| *duration > 0)
            .ok_or(stop(Refusal::Malformed, Rule::TemplateNumbers))?;
        let end = end_ms.ok_or(stop(Refusal::Periods, Rule::PeriodEnd))?;
        let expanded = count_segments(offset, at(end), duration, &mut counted.files)?;
        return finish_read(
            source,
            input,
            counted,
            expanded,
            initialization,
            (timescale, start_number, offset),
            media,
        );
    };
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
    // The wall clock in the timescale, as the timeline counts it, or the
    // static period's end.
    let now = if ended {
        end_ms.map(at)
    } else {
        Some(at(end_ms.map_or(input.fetched_at_ms, |end| {
            end.min(input.fetched_at_ms)
        })))
    };
    let expanded = expand_timeline(&entries, now, &mut counted.files)?;
    finish_read(
        source,
        input,
        counted,
        expanded,
        initialization,
        (timescale, start_number, offset),
        media,
    )
}

/// A static template's segments by their `duration`, from `offset` to `end`
/// in the timescale, the last cut short at the end; each counted against the
/// manifest's files.
fn count_segments(offset: i64, end: i64, duration: i64, files: &mut i64) -> Result<Expanded, Stop> {
    let most = dash_admission_limits().segments as usize;
    let mut segments = Vec::new();
    let mut time = offset;
    while time < end {
        *files =
            dash_timeline_element(*files, duration).ok_or(stop(Refusal::Limit, Rule::Files))?;
        if segments.len() >= most {
            return Err(stop(Refusal::Limit, Rule::Segments));
        }
        let length = duration.min(end - time);
        segments.push((time, length));
        time = time.saturating_add(length);
    }
    if segments.is_empty() {
        return Err(stop(Refusal::Timeline, Rule::TimelineEmpty));
    }
    Ok(Expanded { segments, gaps: 0 })
}

/// A representation's segments counted: its initialization admitted, and
/// what the plan needs of it.
fn finish_read(
    source: Source,
    input: &DashHlsInput,
    counted: &mut Counted,
    expanded: Expanded,
    initialization: Vec<Piece>,
    (timescale, start_number, offset): (i64, i64, i64),
    media: &str,
) -> Result<Read, Stop> {
    // The initialization is a file of the manifest too.
    counted.files =
        dash_timeline_element(counted.files, 1).ok_or(stop(Refusal::Limit, Rule::Files))?;
    counted.gaps = counted.gaps.saturating_add(expanded.gaps);
    let values = Values {
        id: source.id,
        bandwidth: source.described.bandwidth,
        number: start_number,
        time: 0,
    };
    let init_url = counted.url(&source.base, &expand(&initialization, &values), input)?;
    Ok(Read {
        id: source.id.to_owned(),
        described: source.described,
        timescale,
        start_number,
        offset,
        media: media.to_owned(),
        base: source.base,
        init_url,
        segments: expanded.segments,
    })
}

/// A playlist: the id and the description it was first offered with.
struct Spec {
    id: String,
    described: Described,
}

impl Spec {
    fn of(track: &DashHlsTrack) -> Self {
        Self {
            id: track.id.clone(),
            described: Described {
                kind: track.kind,
                codecs: track.codecs.clone(),
                bandwidth: track.bandwidth,
                width: track.width,
                height: track.height,
                frame_rate_milli: track.frame_rate_milli,
                channels: track.channels,
                language: track.language.clone(),
            },
        }
    }
}

/// The representation of a period a playlist goes on with: the one of its id
/// and kind; else, for video, the nearest in height, then in bandwidth, and
/// for sound the nearest in bandwidth of its language, or of any language
/// when the period has none of it. The first of equals.
fn matching<'a>(spec: &Spec, reads: &'a [Read]) -> Option<&'a Read> {
    let kind = spec.described.kind;
    let of_kind = || reads.iter().filter(move |read| read.described.kind == kind);
    if let Some(same) = of_kind().find(|read| read.id == spec.id) {
        return Some(same);
    }
    let bandwidth = |read: &Read| read.described.bandwidth.abs_diff(spec.described.bandwidth);
    match kind {
        DashHlsKind::Video => of_kind().min_by_key(|read| {
            let height = match (spec.described.height, read.described.height) {
                (Some(wanted), Some(height)) => wanted.abs_diff(height),
                (None, None) => 0,
                _ => u32::MAX,
            };
            (height, bandwidth(read))
        }),
        DashHlsKind::Audio => of_kind()
            .filter(|read| read.described.language == spec.described.language)
            .min_by_key(|read| bandwidth(read))
            .or_else(|| of_kind().min_by_key(|read| bandwidth(read))),
    }
}

/// One segment of a playlist, in its period.
struct Timed<'a> {
    read: &'a Read,
    /// Its period's position in the manifest.
    period: usize,
    /// Its `$Number$`.
    number: i64,
    time: i64,
    duration: i64,
    start_ms: i64,
    end_ms: i64,
}

/// A playlist's segments through the periods, each period's in the matching
/// representation, ending where the next period starts.
fn segments_of<'a>(spec: &Spec, periods: &'a [Period]) -> Result<Vec<Timed<'a>>, Stop> {
    let mut segments: Vec<Timed> = Vec::new();
    for (at, period) in periods.iter().enumerate() {
        let read =
            matching(spec, &period.reads).ok_or(stop(Refusal::Unsupported, Rule::Unmatched))?;
        let wall_ms = |time: i64| {
            period.start_ms.saturating_add(scale(
                time.saturating_sub(read.offset),
                1000,
                read.timescale,
            ))
        };
        let before = segments.len();
        for (index, (time, duration)) in read.segments.iter().copied().enumerate() {
            let start_ms = wall_ms(time);
            // What starts at the next period's start is that period's.
            if period.end_ms.is_some_and(|end| start_ms >= end) {
                break;
            }
            segments.push(Timed {
                read,
                period: at,
                number: read.start_number.saturating_add(index as i64),
                time,
                duration,
                start_ms,
                end_ms: wall_ms(time.saturating_add(duration)),
            });
        }
        if segments.len() == before {
            return Err(stop(Refusal::Timeline, Rule::TimelineEmpty));
        }
    }
    Ok(segments)
}

/// Where a plan's newest segment, starting at `start_ms` on the wall clock,
/// is among a playlist's segments now.
enum Found {
    /// The segment starting within half its duration of it.
    At(usize),
    /// Before them all: the window moved past it.
    Passed,
    /// After them all: the manifest is older than the plan.
    Stale,
}

/// Segments are known by their start on the wall clock, not by their period
/// or their time in it, which a provider may write anew for the same media
/// (a period's start moved, its timeline rebased). Between two segments it is
/// a timeline rewritten.
fn find(segments: &[Timed], start_ms: i64) -> Result<Found, Stop> {
    let near = |segment: &Timed| {
        i128::from(segment.start_ms.abs_diff(start_ms)) * 2
            < i128::from(segment.end_ms.saturating_sub(segment.start_ms).max(1))
    };
    if let Some(at) = segments.iter().position(near) {
        return Ok(Found::At(at));
    }
    if start_ms < segments[0].start_ms {
        return Ok(Found::Passed);
    }
    if start_ms > segments[segments.len() - 1].start_ms {
        return Ok(Found::Stale);
    }
    Err(stop(Refusal::Timeline, Rule::Rewritten))
}

/// Each period's discontinuity sequence number: the first plan's first
/// period is 0 and each period after it one more. A later plan numbers its
/// periods from the one that holds the first playlist's newest segment, or
/// that comes after it when the window moved past it.
fn discontinuities(
    periods: &[Period],
    first: &[Timed],
    newest: Option<&DashHlsTrack>,
) -> Result<Vec<i64>, Stop> {
    let base = match newest {
        None => 0,
        Some(track) => match find(first, track.start_ms)? {
            Found::At(at) => track.discontinuity - first[at].period as i64,
            Found::Passed => {
                let period = first[0].period;
                let after = periods[period].start_ms > track.start_ms;
                track.discontinuity + i64::from(after) - period as i64
            }
            Found::Stale => return Err(stop(Refusal::Stale, Rule::Stale)),
        },
    };
    Ok((0..periods.len())
        .map(|at| base.saturating_add(at as i64))
        .collect())
}

/// The manifest's periods as every playlist goes through them.
struct Through<'a> {
    periods: &'a [Period],
    /// Each period's discontinuity sequence number.
    discontinuities: &'a [i64],
    time_shift_buffer_depth_ms: Option<i64>,
    /// A static manifest's: nothing is declared for a rewind buffer.
    ended: bool,
}

/// One playlist's segments through the periods, numbered and timed, and the
/// files of its window for the rewind buffer.
fn plan_track(
    spec: &Spec,
    previous: Option<&DashHlsTrack>,
    segments: &[Timed],
    through: &Through,
    input: &DashHlsInput,
    counted: &mut Counted,
) -> Result<(DashHlsRepresentation, DashHlsTrack, Vec<DashHlsDeclared>), Stop> {
    let Through {
        periods,
        discontinuities,
        time_shift_buffer_depth_ms,
        ended,
    } = *through;
    let last = segments.len() - 1;
    let first_sequence = match previous {
        None => segments[0].number,
        Some(track) => match find(segments, track.start_ms)? {
            Found::At(at) => track.sequence - at as i64,
            Found::Stale => return Err(stop(Refusal::Stale, Rule::Stale)),
            Found::Passed => {
                // The window moved past the newest planned segment: count
                // the segments missed by their average duration.
                let gap = segments[0].start_ms.saturating_sub(track.end_ms);
                let total: i128 = segments
                    .iter()
                    .map(|segment| i128::from(segment.end_ms.saturating_sub(segment.start_ms)))
                    .sum();
                let average = (total / segments.len() as i128).max(1);
                let missed = ((i128::from(gap.max(0)) + average / 2) / average) as i64;
                track.sequence.saturating_add(1).saturating_add(missed)
            }
        },
    };
    let newest_sequence = first_sequence.saturating_add(last as i64);
    if previous.is_some_and(|track| newest_sequence < track.sequence) {
        return Err(stop(Refusal::Stale, Rule::Stale));
    }
    let newest = &segments[last];
    let oldest_end_ms =
        time_shift_buffer_depth_ms.map_or(i64::MIN, |depth| newest.end_ms.saturating_sub(depth));
    let mut listed = Vec::new();
    let mut declared = Vec::new();
    let mut peak_bandwidth = spec.described.bandwidth;
    for (at, segment) in segments.iter().enumerate() {
        let sequence = first_sequence.saturating_add(at as i64);
        let discontinuity = discontinuities[segment.period];
        if sequence < 0 || discontinuity < 0 || segment.end_ms < oldest_end_ms {
            continue;
        }
        let read = segment.read;
        peak_bandwidth = peak_bandwidth.max(read.described.bandwidth);
        let values = Values {
            id: &read.id,
            bandwidth: read.described.bandwidth,
            number: segment.number,
            time: segment.time,
        };
        let url = counted.url(
            &read.base,
            &expand(&template_pieces(&read.media)?, &values),
            input,
        )?;
        let period_start_ms = periods[segment.period].start_ms;
        let declare =
            |url: &str, start_ms: i64, end_ms: i64, initialization: bool| DashHlsDeclared {
                url: url.to_owned(),
                period_key: format!("d{discontinuity}"),
                adaptation_index: i32::from(read.described.kind == DashHlsKind::Audio),
                track: match read.described.kind {
                    DashHlsKind::Video => TRACK_VIDEO,
                    DashHlsKind::Audio => TRACK_AUDIO,
                },
                representation_id: read.id.clone(),
                bandwidth: i32::try_from(read.described.bandwidth).unwrap_or(i32::MAX),
                start_us: start_ms
                    .saturating_sub(period_start_ms)
                    .saturating_mul(1000),
                start_ms,
                end_ms,
                initialization,
            };
        if !ended
            && !declared
                .iter()
                .any(|known: &DashHlsDeclared| known.initialization && known.url == read.init_url)
        {
            declared.push(declare(
                &read.init_url,
                period_start_ms,
                period_start_ms,
                true,
            ));
        }
        if !ended {
            declared.push(declare(&url, segment.start_ms, segment.end_ms, false));
        }
        listed.push(DashHlsSegment {
            url,
            time: segment.time,
            duration: segment.duration,
            sequence,
            start_ms: segment.start_ms,
            duration_us: scale(segment.duration, 1_000_000, read.timescale),
            init_url: read.init_url.clone(),
            discontinuity,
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
    let described = spec.described.clone();
    let track = DashHlsTrack {
        id: spec.id.clone(),
        kind: described.kind,
        codecs: described.codecs.clone(),
        bandwidth: described.bandwidth,
        width: described.width,
        height: described.height,
        frame_rate_milli: described.frame_rate_milli,
        channels: described.channels,
        language: described.language.clone(),
        start_ms: newest.start_ms,
        end_ms: newest.end_ms,
        sequence: newest_sequence,
        discontinuity: discontinuities[newest.period],
        target_duration_s,
        listed: Vec::new(),
    };
    Ok((
        DashHlsRepresentation {
            id: spec.id.clone(),
            kind: described.kind,
            codecs: described.codecs,
            bandwidth: described.bandwidth,
            peak_bandwidth,
            width: described.width,
            height: described.height,
            frame_rate_milli: described.frame_rate_milli,
            channels: described.channels,
            language: described.language,
            timescale: newest.read.timescale,
            init_url: newest.read.init_url.clone(),
            segments: listed,
            retained: 0,
            target_duration_s,
            ended,
        },
        track,
        declared,
    ))
}

/// Media3's track types, by which the rewind buffer's index tells pictures
/// from sounds.
const TRACK_VIDEO: i32 = 2;
const TRACK_AUDIO: i32 = 1;
/// Segments a playlist lists from the rewind buffer at most, as the HLS
/// recorder prepends at most.
const MAX_RETAINED: usize = 1024;

/// What a playlist keeps listing of what left the manifest (#1745): of the
/// segments it listed before `first_sequence`, the newest run, in order and
/// without a gap up to it, whose bodies the rewind buffer holds. Where it
/// holds none of a segment's own, another representation's of the same kind
/// starting within half a segment stands in, with its initialization: the
/// buffer records one representation, as the player plays one (#711).
fn retained(
    listed: &[DashHlsSegment],
    first_sequence: i64,
    held: &BTreeMap<i64, Vec<&DashHlsSegment>>,
    cached: &HashSet<&str>,
) -> Vec<DashHlsSegment> {
    let mut kept = Vec::new();
    let mut expected = first_sequence.saturating_sub(1);
    for segment in listed
        .iter()
        .rev()
        .filter(|segment| segment.sequence < first_sequence)
    {
        if segment.sequence != expected || kept.len() == MAX_RETAINED {
            break;
        }
        let half_ms = (segment.duration_us / 2000).max(1);
        let stand_in = || {
            held.range(segment.start_ms - half_ms + 1..segment.start_ms + half_ms)
                .flat_map(|(_, segments)| segments.iter().copied())
                .next()
        };
        let source = if cached.contains(segment.url.as_str()) {
            segment
        } else if let Some(other) = stand_in() {
            other
        } else {
            break;
        };
        kept.push(DashHlsSegment {
            url: source.url.clone(),
            time: source.time,
            init_url: source.init_url.clone(),
            ..segment.clone()
        });
        expected = expected.saturating_sub(1);
    }
    kept.reverse();
    kept
}

/// Read one refresh of a live DASH manifest into what the gateway serves:
/// each video and sound playlist with the segments in its window, resolved
/// from each period's segment templates and timelines (`$RepresentationID$`,
/// `$Number$`, `$Bandwidth$`, `$Time$`, with widths) against the manifest's
/// base URLs, each with its period's initialization, timed on the wall clock
/// from the availability start, the period's start, the presentation time
/// offset and the timescale. A window (`timeShiftBufferDepth`) reaches back
/// from the newest segment's end, so the device's clock moves nothing but a
/// last entry repeated to now. Other content (subtitles, thumbnails) and
/// adaptation sets or representations with an essential property are left
/// out.
///
/// The first plan offers a playlist for each representation of the period
/// with the most (the newest of equals). Each goes on in every period with
/// the matching representation: the one of its id, else the nearest picture
/// in height and then bandwidth, or the nearest sound in bandwidth of its
/// language (of any, when the period has none of it). A period's segments
/// end where the next period starts, and each period begins a discontinuity.
/// A period without a representation of a playlist's kind is refused.
///
/// A segment's media sequence number follows the segments: the first plan
/// numbers its first by its `$Number$` (the template's start number when it
/// numbers by time), and later ones number from the segment that was the
/// last plan's newest, by its period and start time, so that no segment's
/// number changes while it is listed. A window that moved past that segment
/// goes on after it by the segments' average duration. Discontinuities are
/// numbered by the periods likewise. A manifest whose newest segment is
/// older than the last plan's is [`DashHlsRefusal::Stale`]: keep serving the
/// last plan.
///
/// A static manifest (`type="static"`, or no type) is a whole presentation
/// (#1747), planned once from empty state (a refresh that turned static is
/// unsupported): its times run from the
/// presentation's start, every segment is listed, and each period ends at
/// the next one's start or, for the last, at its own `duration` or the
/// `mediaPresentationDuration`. A template there may count segments by its
/// `duration` with `$Number$` instead of a timeline, the last segment cut
/// short at its period's end. A period whose end such a count or an open
/// repeat needs, but cannot be told, is refused ([`DashHlsRule::PeriodEnd`]).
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
    // A manifest is static unless it says otherwise.
    let ended = match root.get("type") {
        Some("dynamic") => false,
        None | Some("static") => true,
        Some(_) => return Err(stop(Refusal::UnknownType, Rule::Type)),
    };
    // A whole presentation is planned once: a live feed's refresh that
    // turned static is not served on.
    if ended && !input.state.tracks.is_empty() {
        return Err(stop(Refusal::Unsupported, Rule::Type));
    }
    // A static presentation's times run from its start.
    let availability_start_ms = if ended {
        0
    } else {
        root.get("availabilityStartTime")
            .and_then(date_time_ms)
            .ok_or(stop(Refusal::Malformed, Rule::AvailabilityStart))?
    };
    let presentation_ms = if ended {
        duration_ms(root.get("mediaPresentationDuration"))?
    } else {
        None
    };
    // A whole presentation is listed whole.
    let time_shift_buffer_depth_ms = if ended {
        None
    } else {
        duration_ms(root.get("timeShiftBufferDepth"))?
    };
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
    let nodes: Vec<usize> = tree.children(0, "Period").collect();
    let count = nodes.len() as i64;
    if !dash_manifest_shape_allowed(count, 0) {
        return Err(stop(Refusal::Periods, Rule::Periods));
    }
    // Each period's start after the availability start: written, or the
    // period before's start and duration.
    let mut starts: Vec<i64> = Vec::with_capacity(nodes.len());
    for (at, node) in nodes.iter().enumerate() {
        let start = match (duration_ms(tree.node(*node).get("start"))?, at) {
            (Some(start), _) => start,
            (None, 0) => 0,
            (None, _) => duration_ms(tree.node(nodes[at - 1]).get("duration"))?
                .map(|duration| starts[at - 1].saturating_add(duration))
                .ok_or(stop(Refusal::Periods, Rule::PeriodStart))?,
        };
        if starts.last().is_some_and(|before| start <= *before) {
            return Err(stop(Refusal::Periods, Rule::PeriodStart));
        }
        starts.push(start);
    }
    let mut counted = Counted {
        files: 0,
        url_chars: 0,
        gaps: 0,
    };
    let mut representations = 0;
    let mut periods = Vec::with_capacity(nodes.len());
    for (at, period) in nodes.iter().copied().enumerate() {
        let start_ms = availability_start_ms.saturating_add(starts[at]);
        // A static presentation's last period ends with its own duration or
        // the presentation's.
        let last_end = || {
            Ok::<_, Stop>(
                duration_ms(tree.node(period).get("duration"))?
                    .map(|duration| starts[at].saturating_add(duration))
                    .or(presentation_ms),
            )
        };
        let end_ms = match starts.get(at + 1) {
            Some(next) => Some(*next),
            None if ended => last_end()?,
            None => None,
        }
        .map(|end| availability_start_ms.saturating_add(end));
        let period_base = base(&tree, period, &mpd_base, &mut base_urls)?;
        let period_template = Template::at(&tree, period, &Template::default())?;
        let mut sources = Vec::new();
        let mut ids = BTreeSet::new();
        for set in tree.children(period, "AdaptationSet") {
            let set_base = base(&tree, set, &period_base, &mut base_urls)?;
            let set_template = Template::at(&tree, set, &period_template)?;
            let set_essential = tree.children(set, "EssentialProperty").next().is_some();
            for representation in tree.children(set, "Representation") {
                representations += 1;
                if !dash_manifest_shape_allowed(count, representations) {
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
        let reads = sources
            .into_iter()
            .map(|source| {
                read_representation(
                    &tree,
                    source,
                    (start_ms, end_ms),
                    ended,
                    input,
                    &mut counted,
                )
            })
            .collect::<Result<Vec<_>, _>>()?;
        periods.push(Period {
            start_ms,
            end_ms,
            reads,
        });
    }
    let previous = &input.state.tracks;
    let specs: Vec<Spec> = if previous.is_empty() {
        let richest = periods
            .iter()
            .max_by_key(|period| period.reads.len())
            .expect("at least one period");
        richest
            .reads
            .iter()
            .map(|read| Spec {
                id: read.id.clone(),
                described: read.described.clone(),
            })
            .collect()
    } else {
        previous.iter().map(Spec::of).collect()
    };
    let timed = specs
        .iter()
        .map(|spec| segments_of(spec, &periods))
        .collect::<Result<Vec<_>, _>>()?;
    let discontinuities = discontinuities(&periods, &timed[0], previous.first())?;
    let mut planned = Vec::with_capacity(specs.len());
    let mut tracks = Vec::with_capacity(specs.len());
    let mut declared: Vec<DashHlsDeclared> = Vec::new();
    let through = Through {
        periods: &periods,
        discontinuities: &discontinuities,
        time_shift_buffer_depth_ms,
        ended,
    };
    for (at, (spec, segments)) in specs.iter().zip(&timed).enumerate() {
        let (representation, track, files) = plan_track(
            spec,
            previous.get(at),
            segments,
            &through,
            input,
            &mut counted,
        )?;
        planned.push(representation);
        tracks.push(track);
        for file in files {
            if !declared.iter().any(|known| known.url == file.url) {
                declared.push(file);
            }
        }
    }
    let window = declared.iter().filter(|file| !file.initialization);
    let window_ms = window
        .clone()
        .map(|file| file.end_ms)
        .max()
        .zip(window.map(|file| file.start_ms).min())
        .map_or(0, |(newest, oldest)| newest.saturating_sub(oldest).max(0));
    // What left the manifest stays listed while the rewind buffer holds it.
    let cached: HashSet<&str> = input.cached.iter().map(String::as_str).collect();
    for (representation, track) in planned.iter_mut().zip(&mut tracks) {
        let mut held: BTreeMap<i64, Vec<&DashHlsSegment>> = BTreeMap::new();
        for segment in previous
            .iter()
            .filter(|before| before.kind == representation.kind)
            .flat_map(|before| &before.listed)
            .filter(|segment| cached.contains(segment.url.as_str()))
        {
            held.entry(segment.start_ms).or_default().push(segment);
        }
        if let Some(before) = previous.iter().find(|before| before.id == track.id) {
            let kept = retained(
                &before.listed,
                representation.segments[0].sequence,
                &held,
                &cached,
            );
            representation.retained = kept.len() as i32;
            representation.segments.splice(0..0, kept);
        }
        // A whole presentation is not planned again.
        if !ended {
            track.listed = representation.segments.clone();
        }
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
        periods: periods.len() as i32,
        newest_period: timed
            .iter()
            .filter_map(|segments| segments.last())
            .map(|segment| segment.period as i32)
            .max()
            .unwrap_or(0),
        declared,
        window_ms,
        ended,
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
/// playlists, in the plan's order; those of the other tiers are left out.
/// A variant's codecs add each sound's, and its bandwidths are
/// [`dash_hls_variant_bandwidths`]. Its frame rate is not stated: a later
/// period may have another. None unless there is one usable address for each
/// representation ([`hls_replace_references`]) and a video representation.
#[export]
pub fn dash_hls_multivariant(plan: DashHlsPlan, addresses: Vec<String>) -> Option<String> {
    let representations = &plan.representations;
    if addresses.len() != representations.len() {
        return None;
    }
    let audio = offered_sounds(representations);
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
    let bandwidths = dash_hls_variant_bandwidths(plan.clone());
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
        let declared = bandwidths[at]?;
        text.push_str(&format!(
            "#EXT-X-STREAM-INF:BANDWIDTH={},AVERAGE-BANDWIDTH={},CODECS=\"{codecs}\"",
            declared.bandwidth, declared.average_bandwidth
        ));
        if let (Some(width), Some(height)) = (picture.width, picture.height) {
            text.push_str(&format!(",RESOLUTION={width}x{height}"));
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

/// How much more than a picture's own bandwidth its variant declares at
/// most (#1743).
const BANDWIDTH_HEADROOM: i64 = 2;

/// The bandwidths each representation's variant declares, in the plan's
/// order; none for sound. `AVERAGE-BANDWIDTH` is the picture's own bandwidth
/// with the largest offered sound's, which orders the variants and names
/// their qualities as before. `BANDWIDTH`, the most a segment may carry, is
/// twice the highest bandwidth the picture's playlist was served from in the
/// first plan, with twice the sound's. AVPlayer drops a variant whose
/// segments exceed its `BANDWIDTH` (and plays nothing once none is left);
/// a DASH bandwidth is a rate under a buffer model that single segments
/// exceed, and a later period, such as a clear advertisement, is encoded
/// apart and served under the variant of the nearest height
/// ([`dash_hls_plan`]), at a rate the first plan cannot know.
#[export]
pub fn dash_hls_variant_bandwidths(plan: DashHlsPlan) -> Vec<Option<DashHlsVariantBandwidth>> {
    let representations = &plan.representations;
    let sounds = offered_sounds(representations);
    let largest = |of: fn(&DashHlsRepresentation) -> i64| {
        sounds
            .iter()
            .map(|at| of(&representations[*at]))
            .max()
            .unwrap_or(0)
    };
    let (sound, sound_peak) = (
        largest(|sound| sound.bandwidth),
        largest(|sound| sound.peak_bandwidth.max(sound.bandwidth)),
    );
    representations
        .iter()
        .map(|picture| {
            (picture.kind == DashHlsKind::Video).then(|| DashHlsVariantBandwidth {
                bandwidth: picture
                    .peak_bandwidth
                    .max(picture.bandwidth)
                    .saturating_add(sound_peak)
                    .saturating_mul(BANDWIDTH_HEADROOM),
                average_bandwidth: picture.bandwidth.saturating_add(sound),
            })
        })
        .collect()
}

/// What a variant declares of its bits a second.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct DashHlsVariantBandwidth {
    pub bandwidth: i64,
    pub average_bandwidth: i64,
}

/// A segment that carried more than its variant's average bandwidth, as
/// percentages of its two bandwidths, for diagnostics.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct DashHlsOverBandwidth {
    pub percent: i32,
    pub average_percent: i32,
}

/// Whether a picture segment of `bytes` lasting `duration_us` carried more
/// than its variant's average bandwidth (`bytes × 8 / duration`); none
/// otherwise, or without a duration or a bandwidth.
#[export]
pub fn dash_hls_over_bandwidth(
    bytes: i64,
    duration_us: i64,
    declared: DashHlsVariantBandwidth,
) -> Option<DashHlsOverBandwidth> {
    if bytes < 0 || duration_us <= 0 || declared.bandwidth <= 0 || declared.average_bandwidth <= 0 {
        return None;
    }
    let bps = i128::from(bytes) * 8 * 1_000_000 / i128::from(duration_us);
    let percent = |of: i64| (bps * 100 / i128::from(of)).min(i128::from(i32::MAX)) as i32;
    (bps > i128::from(declared.average_bandwidth)).then(|| DashHlsOverBandwidth {
        percent: percent(declared.bandwidth),
        average_percent: percent(declared.average_bandwidth),
    })
}

/// The sound representations a multivariant playlist offers: of each
/// language (or of none), the one of the highest bandwidth, the first of
/// equals.
fn offered_sounds(representations: &[DashHlsRepresentation]) -> Vec<usize> {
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
    audio
}

/// One representation's live media playlist, under the gateway's names:
/// `base` and `i{playlist}-….mp4` for each initialization,
/// `s{playlist}-{sequence}.mp4` for each segment, as
/// [`super::live_gateway_listing`] names fragmented MP4. Each segment has its
/// program date-time and duration; the media and discontinuity sequences are
/// the first listed segment's (the latter written when it is not 0), the
/// target duration the plan's, and a live playlist has no end. Where a
/// segment's discontinuity differs from the one before it, a period begins:
/// a discontinuity and its initialization. Where only its initialization
/// differs, it is one of another representation of the same period, from the
/// rewind buffer (#1745): its initialization follows, as when the player
/// switches variants, and no discontinuity. The newest segments are kept that
/// fit the player's playlist limit ([`native_player_tuning`]). A static
/// manifest's playlist (#1747) is a whole presentation: `VOD`, every segment
/// (as many as the plan admitted) without dates, and its end. None without a
/// segment, or when `base` is not usable in an address
/// ([`hls_replace_references`]).
#[export]
pub fn dash_hls_media_playlist(
    representation: DashHlsRepresentation,
    playlist: i32,
    base: String,
) -> Option<DashHlsMediaPlaylist> {
    let init = |segment: &DashHlsSegment| format!("i{playlist}-{:x}.mp4", fnv1a(&segment.init_url));
    let target_duration_s = representation
        .segments
        .iter()
        .map(|segment| whole_seconds(segment.duration_us))
        .chain([representation.target_duration_s])
        .max()?;
    let ended = representation.ended;
    let head = |sequence: i64, discontinuity: i64, init: &str| {
        let mut head = format!(
            "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:{target_duration_s}\n\
             #EXT-X-MEDIA-SEQUENCE:{sequence}\n"
        );
        if ended {
            head.push_str("#EXT-X-PLAYLIST-TYPE:VOD\n");
        }
        if discontinuity != 0 {
            head.push_str(&format!("#EXT-X-DISCONTINUITY-SEQUENCE:{discontinuity}\n"));
        }
        head.push_str(&format!("#EXT-X-MAP:URI=\"{base}{init}\"\n"));
        head
    };
    let period = |init: &str| format!("#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI=\"{base}{init}\"\n");
    let map = |init: &str| format!("#EXT-X-MAP:URI=\"{base}{init}\"\n");
    let widest = format!("i{playlist}-{:x}.mp4", u64::MAX);
    let room = (native_player_tuning().playlist_max_chars as usize)
        .checked_sub(head(i64::MAX, i64::MAX, &widest).encode_utf16().count())?;
    let segments = &representation.segments;
    let mut used = 0;
    let mut kept = Vec::new();
    for (at, segment) in segments.iter().enumerate().rev() {
        let name = format!("s{playlist}-{}.mp4", segment.sequence);
        // A whole presentation's times are not dates.
        let date = if ended {
            String::new()
        } else {
            format!(
                "#EXT-X-PROGRAM-DATE-TIME:{}\n",
                epoch_ms_rfc3339(segment.start_ms)
            )
        };
        let chunk = format!(
            "{date}#EXTINF:{},\n{base}{name}\n",
            seconds_text(segment.duration_us)
        );
        // A period's start or another initialization, unless it is the
        // first kept, which the head begins.
        let before = at.checked_sub(1).map(|before| &segments[before]);
        let cost = chunk.encode_utf16().count()
            + match before {
                Some(before) if before.discontinuity != segment.discontinuity => {
                    period(&init(segment)).encode_utf16().count()
                }
                Some(before) if before.init_url != segment.init_url => {
                    map(&init(segment)).encode_utf16().count()
                }
                _ => 0,
            };
        used += cost;
        if used > room && !ended {
            break;
        }
        kept.push((name, chunk, segment));
    }
    kept.reverse();
    let first = kept.first()?.2;
    let mut text = head(first.sequence, first.discontinuity, &init(first));
    let mut listed = vec![LiveGatewaySegment {
        name: init(first),
        uri: first.init_url.clone(),
    }];
    let mut initializations = vec![0];
    let mut current = 0;
    let mut discontinuity = first.discontinuity;
    let mut initialization = &first.init_url;
    for (name, chunk, segment) in kept {
        if segment.discontinuity != discontinuity || segment.init_url != *initialization {
            text.push_str(&if segment.discontinuity == discontinuity {
                map(&init(segment))
            } else {
                period(&init(segment))
            });
            discontinuity = segment.discontinuity;
            initialization = &segment.init_url;
            current = listed.len();
            listed.push(LiveGatewaySegment {
                name: init(segment),
                uri: segment.init_url.clone(),
            });
            initializations.push(current as i32);
        }
        text.push_str(&chunk);
        listed.push(LiveGatewaySegment {
            name,
            uri: segment.url.clone(),
        });
        initializations.push(current as i32);
    }
    if ended {
        text.push_str("#EXT-X-ENDLIST\n");
    }
    let addresses = listed
        .iter()
        .map(|segment| format!("{base}{}", segment.name))
        .collect();
    let text = hls_replace_references(text, addresses)?;
    Some(DashHlsMediaPlaylist {
        timeline: timeline(&text),
        text,
        segments: listed,
        initializations,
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
            cached: Vec::new(),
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
        assert_eq!(rule(good.replace("dynamic", "event")), DashHlsRule::Type);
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
            refuse(good.replace("dynamic", "event")),
            DashHlsRefusal::UnknownType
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
        // Room for later periods' segments; its own bandwidth on average, and
        // no frame rate that a later period could contradict (#1743).
        assert!(multivariant.contains(
            "#EXT-X-STREAM-INF:BANDWIDTH=6384000,AVERAGE-BANDWIDTH=3192000,CODECS=\"avc1.64001f,mp4a.40.2\",RESOLUTION=1920x1080,AUDIO=\"audio\"\n"
        ));
        assert!(!multivariant.contains("FRAME-RATE"));
        // The three sounds are tiers of one: only the best is offered.
        assert!(multivariant.contains(
            "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",NAME=\"ja\",LANGUAGE=\"ja\",DEFAULT=YES,AUTOSELECT=YES,CHANNELS=\"2\",URI=\"http://127.0.0.1:8080/secret/p8.m3u8\"\n"
        ));
        assert_eq!(multivariant.matches("#EXT-X-MEDIA:").count(), 1);
        let LiveGatewayPlaylist::Renditions {
            text,
            references,
            roles,
            pictures,
        } = live_gateway_playlist(multivariant.clone(), HlsKeys::Refused)
        else {
            panic!("not renditions");
        };
        assert_eq!(text, multivariant);
        // Its quality is named by its own bandwidth, as before.
        assert!(
            pictures
                .iter()
                .flatten()
                .any(|picture| picture.bitrate_bps == Some(3_192_000))
        );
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
                // A period of 50 segments, each with its initialization.
                init_url: format!(
                    "https://ds-linear-abematv.akamaized.net/x/{}/init.mp4",
                    at / 50
                ),
                discontinuity: at / 50,
            })
            .collect();
        let representation = DashHlsRepresentation {
            id: "v".to_owned(),
            kind: DashHlsKind::Video,
            codecs: "avc1.64001f".to_owned(),
            bandwidth: 1,
            peak_bandwidth: 1,
            width: None,
            height: None,
            frame_rate_milli: None,
            channels: None,
            language: None,
            timescale: 1,
            init_url: "https://ds-linear-abematv.akamaized.net/x/init.mp4".to_owned(),
            segments,
            retained: 0,
            target_duration_s: 2,
            ended: false,
        };
        let media =
            dash_hls_media_playlist(representation, 3, "http://127.0.0.1:1/s/".to_owned()).unwrap();
        assert!(
            media.text.encode_utf16().count() <= native_player_tuning().playlist_max_chars as usize
        );
        assert_eq!(media.segments.last().unwrap().name, "s3-19999.mp4");
        assert!(media.segments.len() < 20_000);
        // Each kept period begins with its initialization.
        assert_eq!(media.initializations.len(), media.segments.len());
        let first = media.segments.len() - 51;
        assert!(media.segments[first].name.starts_with("i3-"));
        assert_eq!(media.initializations[first + 1], first as i32);
    }

    const KID: &str = "00112233-4455-6677-8899-aabbccddeeff";
    const OTHER_KID: &str = "fedcba98-7654-3210-fedc-ba9876543210";
    const PICTURES: &[(&str, i64, i32)] = &[
        ("v0", 400_000, 360),
        ("v1", 900_000, 540),
        ("v2", 1_500_000, 720),
        ("v3", 3_000_000, 1080),
    ];
    const SOUNDS: &[(&str, i64)] = &[("a0", 64_000), ("a1", 128_000)];

    /// One period of a manifest: its start and its segments' first start,
    /// seconds since the epoch, `count` segments of 2 s, under `path`,
    /// protected with a key ID or clear.
    struct Spec<'a> {
        id: &'a str,
        start: i64,
        first: i64,
        count: i64,
        key_id: Option<&'a str>,
        pictures: &'a [(&'a str, i64, i32)],
        sounds: &'a [(&'a str, i64)],
    }

    impl Spec<'_> {
        fn written(&self) -> String {
            let protection = self.key_id.map_or(String::new(), |kid| {
                format!(
                    "<ContentProtection schemeIdUri=\"urn:mpeg:dash:mp4protection:2011\" value=\"cenc\" cenc:default_KID=\"{kid}\"/>"
                )
            });
            let template = |timescale: i64| {
                format!(
                    "<SegmentTemplate timescale=\"{timescale}\" initialization=\"{id}/$RepresentationID$/init.mp4\" \
                     media=\"{id}/$RepresentationID$/$Time$.m4s\"><SegmentTimeline><S t=\"{}\" d=\"{}\" r=\"{}\"/>\
                     </SegmentTimeline></SegmentTemplate>",
                    (self.first - self.start) * timescale,
                    2 * timescale,
                    self.count - 1,
                    id = self.id
                )
            };
            let pictures: String = self
                .pictures
                .iter()
                .map(|(id, bandwidth, height)| {
                    format!(
                        "<Representation id=\"{id}\" bandwidth=\"{bandwidth}\" width=\"{}\" height=\"{height}\" codecs=\"avc1.64001f\"/>",
                        height * 16 / 9
                    )
                })
                .collect();
            let sounds: String = self
                .sounds
                .iter()
                .map(|(id, bandwidth)| {
                    format!("<Representation id=\"{id}\" bandwidth=\"{bandwidth}\" audioSamplingRate=\"48000\"/>")
                })
                .collect();
            format!(
                "<Period id=\"{}\" start=\"PT{}S\">\
                 <AdaptationSet contentType=\"video\" mimeType=\"video/mp4\">{protection}{}{pictures}</AdaptationSet>\
                 <AdaptationSet contentType=\"audio\" mimeType=\"audio/mp4\" lang=\"ja\" codecs=\"mp4a.40.2\">\
                 {protection}{}{sounds}</AdaptationSet></Period>",
                self.id,
                self.start,
                template(90_000),
                template(48_000)
            )
        }
    }

    fn period<'a>(id: &'a str, start: i64, count: i64, key_id: Option<&'a str>) -> Spec<'a> {
        Spec {
            id,
            start,
            first: start,
            count,
            key_id,
            pictures: PICTURES,
            sounds: SOUNDS,
        }
    }

    fn periods(periods: &[Spec]) -> String {
        let written: String = periods.iter().map(Spec::written).collect();
        format!(
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n\
             <MPD xmlns=\"urn:mpeg:dash:schema:mpd:2011\" xmlns:cenc=\"urn:mpeg:cenc:2013\" \
             type=\"dynamic\" availabilityStartTime=\"1970-01-01T00:00:00Z\" minimumUpdatePeriod=\"PT2S\" \
             timeShiftBufferDepth=\"PT30S\" suggestedPresentationDelay=\"PT6S\" minBufferTime=\"PT2S\">\
             {written}</MPD>\n"
        )
    }

    fn input_at(document: String, state: DashHlsState, fetched_at_ms: i64) -> DashHlsInput {
        DashHlsInput {
            fetched_at_ms,
            ..input(document, state)
        }
    }

    fn discontinuities(plan: &DashHlsPlan, id: &str) -> Vec<(i64, i64)> {
        plan.representations
            .iter()
            .find(|representation| representation.id == id)
            .unwrap()
            .segments
            .iter()
            .map(|segment| (segment.sequence, segment.discontinuity))
            .collect()
    }

    /// The rewind buffer (#1745): what left the manifest stays listed while
    /// the buffer holds it, with its numbers, dates and discontinuities,
    /// including an advertisement period the manifest dropped. Where the
    /// buffer holds another representation's segment, that one stands in
    /// with its initialization, without a discontinuity; a segment it does
    /// not hold ends what is kept.
    #[test]
    fn what_left_the_manifest_stays_listed_while_buffered() {
        let now = FETCHED / 1000;
        let advertisement = Spec {
            pictures: &[("c0", 2_000_000, 1080)],
            ..period("ad", now - 20, 5, None)
        };
        let one = planned(dash_hls_plan(input(
            periods(&[
                period("p0", now - 40, 10, Some(KID)),
                advertisement,
                period("p1", now - 10, 5, Some(KID)),
            ]),
            DashHlsState::default(),
        )));
        // The window's files, each once: an initialization for each period's
        // representation, and each segment.
        let inits: Vec<_> = one
            .declared
            .iter()
            .filter(|file| file.initialization)
            .collect();
        assert_eq!(inits.len(), 6 + 3 + 6);
        let urls: BTreeSet<&str> = one.declared.iter().map(|file| file.url.as_str()).collect();
        assert_eq!(urls.len(), one.declared.len());
        assert!(one.declared.iter().all(|file| {
            (file.track == TRACK_VIDEO) == (file.adaptation_index == 0)
                && ["d0", "d1", "d2"].contains(&file.period_key.as_str())
        }));
        assert_eq!(one.window_ms, 32_000);
        let picture = |plan: &DashHlsPlan, id: &str| {
            plan.representations
                .iter()
                .find(|representation| representation.id == id)
                .unwrap()
                .clone()
        };
        // The buffer recorded the largest picture, as the player played it.
        let recorded: Vec<String> = picture(&one, "v3")
            .segments
            .iter()
            .map(|segment| segment.url.clone())
            .collect();
        let later = |cached: Vec<String>| {
            planned(dash_hls_plan(DashHlsInput {
                cached,
                ..input_at(
                    periods(&[period("p1", now - 10, 20, Some(KID))]),
                    one.state.clone(),
                    FETCHED + 30_000,
                )
            }))
        };
        let two = later(recorded.clone());
        let largest = picture(&two, "v3");
        assert_eq!(largest.retained, 15);
        assert_eq!(largest.segments.len(), 31);
        assert_eq!(&largest.segments[..16], &picture(&one, "v3").segments[..16]);
        assert!(
            largest
                .segments
                .windows(2)
                .all(|pair| pair[1].sequence == pair[0].sequence + 1)
        );
        let discontinuities: Vec<i64> = largest.segments.iter().map(|s| s.discontinuity).collect();
        assert_eq!(
            &discontinuities[..16],
            &[0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2]
        );
        assert!(
            discontinuities[16..]
                .iter()
                .all(|discontinuity| *discontinuity == 2)
        );
        assert_eq!(two.state.tracks[3].listed, largest.segments);
        // The smallest picture: the largest's segments stand in.
        let smallest = picture(&two, "v0");
        assert_eq!(smallest.retained, 15);
        assert_eq!(smallest.segments[..15], largest.segments[..15]);
        assert!(smallest.segments[15].url.contains("/v0/"));
        let media = dash_hls_media_playlist(smallest, 1, "http://127.0.0.1:1/s/".to_owned())
            .unwrap()
            .text;
        assert!(!media.contains("DISCONTINUITY-SEQUENCE"));
        assert_eq!(media.matches("#EXT-X-DISCONTINUITY\n").count(), 2);
        // Its own, the advertisement's, the largest's of the period and its own
        // again.
        assert_eq!(media.matches("#EXT-X-MAP:").count(), 4);
        // The sound was not recorded: its window only.
        assert_eq!(picture(&two, "a1").retained, 0);
        // A segment the buffer does not hold ends what is kept.
        let missing = &picture(&one, "v3").segments[7].url;
        let gap = later(
            recorded
                .iter()
                .filter(|url| *url != missing)
                .cloned()
                .collect(),
        );
        assert_eq!(picture(&gap, "v3").retained, 7);
        // Without a buffer, the manifest's window.
        assert_eq!(picture(&later(Vec::new()), "v3").retained, 0);
    }

    /// A broadcast's catch-up (#1747): a static manifest is planned once as
    /// a whole presentation from its start, every segment listed and none
    /// declared for a rewind buffer. A period whose template counts its
    /// segments by their duration ends at the presentation's end, the last
    /// cut short. Its playlists are VOD, without dates, and end.
    #[test]
    fn a_static_manifest_is_one_whole_presentation() {
        let rule = |document: String| match dash_hls_plan(input(document, DashHlsState::default()))
        {
            DashHlsPlanOutcome::Refused { rule, .. } => rule,
            DashHlsPlanOutcome::Planned { .. } => panic!("planned"),
        };
        let whole = |written: String, duration: Option<&str>| {
            let duration = duration.map_or(String::new(), |duration| {
                format!(" mediaPresentationDuration=\"{duration}\"")
            });
            format!(
                "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n\
                 <MPD xmlns=\"urn:mpeg:dash:schema:mpd:2011\" xmlns:cenc=\"urn:mpeg:cenc:2013\" \
                 type=\"static\"{duration} minBufferTime=\"PT2S\">{written}</MPD>\n"
            )
        };
        // Clear, its segments counted: 4 s of pictures, 4 s of sound.
        let counted = period("p1", 20, 1, None)
            .written()
            .replace(
                "<SegmentTimeline><S t=\"0\" d=\"180000\" r=\"0\"/></SegmentTimeline>",
                "",
            )
            .replace(
                "<SegmentTimeline><S t=\"0\" d=\"96000\" r=\"0\"/></SegmentTimeline>",
                "",
            )
            .replace(
                "timescale=\"90000\"",
                "timescale=\"90000\" duration=\"360000\"",
            )
            .replace(
                "timescale=\"48000\"",
                "timescale=\"48000\" duration=\"192000\"",
            )
            .replace("$Time$", "$Number$");
        let document = whole(
            period("p0", 0, 10, Some(KID)).written() + &counted,
            Some("PT31S"),
        );
        let plan = planned(dash_hls_plan(input(
            document.clone(),
            DashHlsState::default(),
        )));
        assert!(plan.ended);
        assert!(plan.declared.is_empty());
        assert_eq!(plan.window_ms, 0);
        assert!(
            plan.state
                .tracks
                .iter()
                .all(|track| track.listed.is_empty())
        );
        assert_eq!(plan.live_edge_ms, 31_000);
        let v0 = &plan.representations[0];
        assert!(v0.ended);
        let shape: Vec<(i64, i64, i64, i64)> = v0
            .segments
            .iter()
            .map(|segment| {
                (
                    segment.sequence,
                    segment.discontinuity,
                    segment.start_ms,
                    segment.duration_us / 1000,
                )
            })
            .collect();
        let mut expected: Vec<(i64, i64, i64, i64)> =
            (0..10).map(|at| (1 + at, 0, 2000 * at, 2000)).collect();
        expected.extend([
            (11, 1, 20_000, 4000),
            (12, 1, 24_000, 4000),
            (13, 1, 28_000, 3000),
        ]);
        assert_eq!(shape, expected);
        assert!(v0.segments[10].url.ends_with("/p1/v0/1.m4s"));
        assert!(v0.segments[12].url.ends_with("/p1/v0/3.m4s"));
        let media =
            dash_hls_media_playlist(v0.clone(), 1, "http://127.0.0.1:1/s/".to_owned()).unwrap();
        assert!(
            media.text.contains("#EXT-X-PLAYLIST-TYPE:VOD\n"),
            "{}",
            media.text
        );
        assert!(media.text.ends_with("#EXT-X-ENDLIST\n"), "{}", media.text);
        assert!(!media.text.contains("PROGRAM-DATE-TIME"));
        assert_eq!(media.text.matches("#EXT-X-DISCONTINUITY\n").count(), 1);
        assert_eq!(media.segments.len(), 13 + 2);
        assert!(media.timeline.is_empty());

        // Without the presentation's length, a count has no end.
        assert_eq!(
            rule(whole(
                period("p0", 0, 10, Some(KID)).written() + &counted,
                None
            )),
            DashHlsRule::PeriodEnd
        );
        // Nor has an open repeat; the period's own duration is one.
        let open = period("p0", 0, 10, Some(KID))
            .written()
            .replace("r=\"9\"", "r=\"-1\"");
        assert_eq!(rule(whole(open.clone(), None)), DashHlsRule::PeriodEnd);
        let lasting = planned(dash_hls_plan(input(
            whole(
                open.replace("start=\"PT0S\"", "start=\"PT0S\" duration=\"PT8S\""),
                None,
            ),
            DashHlsState::default(),
        )));
        assert_eq!(lasting.representations[0].segments.len(), 4);
        // A count needs `$Number$`, and a live manifest a timeline.
        assert_eq!(
            rule(whole(counted.replace("$Number$", "$Time$"), Some("PT11S"))),
            DashHlsRule::TemplateTerms
        );
        assert_eq!(
            rule(periods(&[]).replace("</MPD>", &format!("{counted}</MPD>"))),
            DashHlsRule::TemplateMissing
        );
        // A live feed's refresh that turned static is not served on.
        let live = planned(dash_hls_plan(input(
            periods(&[period("p0", FETCHED / 1000 - 20, 10, Some(KID))]),
            DashHlsState::default(),
        )));
        assert_eq!(
            refused(dash_hls_plan(input(document.clone(), live.state))),
            DashHlsRefusal::Unsupported
        );
        // No type is static.
        assert!(
            planned(dash_hls_plan(input(
                document.replace(" type=\"static\"", ""),
                DashHlsState::default()
            )))
            .ended
        );
    }

    /// ABEMA's programme continued in a second protected period: each
    /// playlist goes on into it, with a discontinuity and its initialization.
    #[test]
    fn two_protected_periods_are_one_playlist_each() {
        let now = FETCHED / 1000;
        let plan = planned(dash_hls_plan(input(
            periods(&[
                period("p0", now - 40, 10, Some(KID)),
                period("p1", now - 20, 10, Some(KID)),
            ]),
            DashHlsState::default(),
        )));
        let ids: Vec<&str> = plan.representations.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, ["v0", "v1", "v2", "v3", "a0", "a1"]);
        let v2 = &plan.representations[2];
        // 30 s behind the newest end: six of the first period, ten of the
        // second, numbered on through both.
        assert_eq!(v2.segments.len(), 16);
        let numbered: Vec<i64> = v2.segments.iter().map(|segment| segment.sequence).collect();
        assert_eq!(numbered, (5..21).collect::<Vec<_>>());
        assert_eq!(
            v2.segments
                .iter()
                .map(|segment| segment.discontinuity)
                .collect::<Vec<_>>(),
            [[0; 6].as_slice(), &[1; 10]].concat()
        );
        assert!(v2.segments[5].url.ends_with("/p0/v2/1620000.m4s"));
        assert!(v2.segments[5].init_url.ends_with("/p0/v2/init.mp4"));
        assert_eq!(v2.segments[6].start_ms, (now - 20) * 1000);
        assert!(v2.segments[6].url.ends_with("/p1/v2/0.m4s"));
        assert!(v2.segments[6].init_url.ends_with("/p1/v2/init.mp4"));
        assert!(v2.init_url.ends_with("/p1/v2/init.mp4"));
        assert_eq!(plan.live_edge_ms, FETCHED);
        let media =
            dash_hls_media_playlist(v2.clone(), 3, "http://127.0.0.1:1/s/".to_owned()).unwrap();
        assert!(!media.text.contains("#EXT-X-DISCONTINUITY-SEQUENCE"));
        assert_eq!(media.text.matches("#EXT-X-DISCONTINUITY\n").count(), 1);
        assert_eq!(media.text.matches("#EXT-X-MAP:").count(), 2);
        assert!(media.text.contains(&format!(
            "/s/s3-10.mp4\n#EXT-X-DISCONTINUITY\n#EXT-X-MAP:URI=\"http://127.0.0.1:1/s/i3-{:x}.mp4\"\n#EXT-X-PROGRAM-DATE-TIME:",
            fnv1a(&v2.segments[6].init_url)
        )));
        // Each segment is served with its period's initialization.
        assert_eq!(media.segments.len(), 18);
        assert_eq!(media.segments[7].uri, v2.segments[6].init_url);
        let mut expected = vec![0; 7];
        expected.extend([7; 11]);
        assert_eq!(media.initializations, expected);
        assert_eq!(media.timeline.last().unwrap().discontinuity, 1);
        let LiveGatewayPlaylist::Segments { references, .. } =
            live_gateway_playlist(media.text.clone(), HlsKeys::Refused)
        else {
            panic!("not segments");
        };
        assert_eq!(references.len(), 18);
    }

    /// A clear interval with fewer representations: each playlist goes on
    /// with the nearest of its kind, its segments passing as they are.
    #[test]
    fn a_clear_period_with_fewer_representations_continues_each_playlist() {
        let now = FETCHED / 1000;
        let clear = Spec {
            pictures: &[("c0", 500_000, 360), ("c1", 2_000_000, 720)],
            sounds: &[("ca", 96_000)],
            ..period("p1", now - 10, 5, None)
        };
        let plan = planned(dash_hls_plan(input(
            periods(&[period("p0", now - 40, 15, Some(KID)), clear]),
            DashHlsState::default(),
        )));
        let ids: Vec<&str> = plan.representations.iter().map(|r| r.id.as_str()).collect();
        assert_eq!(ids, ["v0", "v1", "v2", "v3", "a0", "a1"]);
        let newest = |id: &str| {
            let representation = plan.representations.iter().find(|r| r.id == id).unwrap();
            let url = &representation.segments.last().unwrap().url;
            url.rsplit('/').nth(1).unwrap().to_owned()
        };
        // 540 lines is as near 360 as 720: the nearer bandwidth decides.
        assert_eq!(
            ["v0", "v1", "v2", "v3", "a0", "a1"].map(newest),
            ["c0", "c0", "c1", "c1", "ca", "ca"]
        );
        // The offered description stays the first plan's.
        let v3 = &plan.representations[3];
        assert_eq!((v3.height, v3.bandwidth), (Some(1080), 3_000_000));
        assert_eq!(v3.segments.len(), 16);
        assert_eq!(v3.segments.last().unwrap().discontinuity, 1);
    }

    /// ABEMA NEWS: protected, then a clear interval beside it, then the
    /// protection again once the first period has left the window. Each
    /// segment keeps its media and discontinuity sequence numbers, and the
    /// playlist states the discontinuities that left it.
    #[test]
    fn periods_come_and_go_across_refreshes() {
        let now = FETCHED / 1000;
        let one = planned(dash_hls_plan(input_at(
            periods(&[period("p0", now - 60, 10, Some(KID))]),
            DashHlsState::default(),
            FETCHED - 40_000,
        )));
        let two = planned(dash_hls_plan(input_at(
            periods(&[
                Spec {
                    first: now - 50,
                    ..period("p0", now - 60, 10, Some(KID))
                },
                period("p1", now - 30, 4, None),
            ]),
            one.state.clone(),
            FETCHED - 22_000,
        )));
        let three = planned(dash_hls_plan(input_at(
            periods(&[
                Spec {
                    first: now - 26,
                    ..period("p1", now - 30, 8, None)
                },
                period("p2", now - 14, 7, Some(KID)),
            ]),
            two.state.clone(),
            FETCHED,
        )));
        for id in ["v1", "a0"] {
            for (earlier, later) in [(&one, &two), (&two, &three)] {
                let before = discontinuities(earlier, id);
                for numbered in discontinuities(later, id) {
                    if let Some(known) = before.iter().find(|known| known.0 == numbered.0) {
                        assert_eq!(*known, numbered, "{id}");
                    }
                }
            }
        }
        let v1 = discontinuities(&three, "v1");
        assert_eq!(v1.first(), Some(&(18, 1)));
        assert_eq!(v1.last(), Some(&(30, 2)));
        assert_eq!(three.state.tracks[0].discontinuity, 2);
        let media = dash_hls_media_playlist(
            three.representations[1].clone(),
            2,
            "http://127.0.0.1:1/s/".to_owned(),
        )
        .unwrap();
        assert!(
            media
                .text
                .contains("#EXT-X-MEDIA-SEQUENCE:18\n#EXT-X-DISCONTINUITY-SEQUENCE:1\n#EXT-X-MAP:")
        );
        assert_eq!(media.text.matches("#EXT-X-DISCONTINUITY\n").count(), 1);
        assert_eq!(media.timeline.last().unwrap().discontinuity, 2);
        // The same manifest again changes nothing; an older one is stale.
        let again = planned(dash_hls_plan(input_at(
            periods(&[
                Spec {
                    first: now - 26,
                    ..period("p1", now - 30, 8, None)
                },
                period("p2", now - 14, 7, Some(KID)),
            ]),
            three.state.clone(),
            FETCHED,
        )));
        assert_eq!(again, three);
        assert_eq!(
            refused(dash_hls_plan(input_at(
                periods(&[period("p0", now - 60, 10, Some(KID))]),
                three.state,
                FETCHED,
            ))),
            DashHlsRefusal::Stale
        );
    }

    /// A provider may write a period anew for the same media: its start
    /// moved earlier, its segments where they were on the wall clock. The
    /// segments are known by their wall clock, so each keeps its numbers;
    /// known by their period's start, every refresh after it was older than
    /// the plan and the playlists stopped growing without a failure.
    #[test]
    fn a_period_written_anew_keeps_its_numbers() {
        let now = FETCHED / 1000;
        let one = planned(dash_hls_plan(input_at(
            periods(&[
                period("p0", now - 60, 15, Some(KID)),
                period("p1", now - 28, 10, None),
            ]),
            DashHlsState::default(),
            FETCHED - 8_000,
        )));
        let two = planned(dash_hls_plan(input_at(
            periods(&[
                period("p0", now - 60, 15, Some(KID)),
                Spec {
                    first: now - 28,
                    ..period("p1", now - 30, 14, None)
                },
            ]),
            one.state.clone(),
            FETCHED,
        )));
        for id in ["v0", "v3", "a1"] {
            let before = discontinuities(&one, id);
            let after = discontinuities(&two, id);
            for numbered in &after {
                if let Some(known) = before.iter().find(|known| known.0 == numbered.0) {
                    assert_eq!(known, numbered, "{id}");
                }
            }
            assert_eq!(
                after.last().unwrap().0,
                before.last().unwrap().0 + 4,
                "{id}"
            );
            assert_eq!(after.last().unwrap().1, 1, "{id}");
        }
        // Its new segments are listed: the playlist grows.
        let media = |plan: &DashHlsPlan| {
            dash_hls_media_playlist(
                plan.representations[1].clone(),
                2,
                "http://127.0.0.1:1/s/".to_owned(),
            )
            .unwrap()
            .text
        };
        let newest = |plan: &DashHlsPlan| plan.representations[1].segments.last().unwrap().sequence;
        assert!(media(&two).ends_with(&format!("/s/s2-{}.mp4\n", newest(&two))));
        assert_eq!(newest(&two), newest(&one) + 4);
    }

    /// A variant declares room for a later period served under it at more
    /// than its own bandwidth: twice the most it was served from, with the
    /// sound's (#1743).
    #[test]
    fn a_variant_declares_room_for_later_periods() {
        let now = FETCHED / 1000;
        let mut plan = planned(dash_hls_plan(input_at(
            periods(&[
                period("p0", now - 60, 15, Some(KID)),
                Spec {
                    pictures: &[("c0", 6_000_000, 1080)],
                    ..period("p1", now - 30, 14, None)
                },
            ]),
            DashHlsState::default(),
            FETCHED,
        )));
        let bandwidths = dash_hls_variant_bandwidths(plan.clone());
        let pictures: Vec<_> = plan
            .representations
            .iter()
            .filter(|representation| representation.kind == DashHlsKind::Video)
            .map(|representation| (representation.bandwidth, representation.peak_bandwidth))
            .collect();
        assert!(
            pictures.iter().all(|(_, peak)| *peak == 6_000_000),
            "{pictures:?}"
        );
        let sound = plan
            .representations
            .iter()
            .filter(|representation| representation.kind == DashHlsKind::Audio)
            .map(|representation| representation.bandwidth)
            .max()
            .unwrap();
        for (representation, declared) in plan.representations.iter().zip(&bandwidths) {
            let Some(declared) = declared else {
                assert_eq!(representation.kind, DashHlsKind::Audio);
                continue;
            };
            assert_eq!(declared.bandwidth, (6_000_000 + sound) * 2);
            assert_eq!(declared.average_bandwidth, representation.bandwidth + sound);
        }
        // Without a later period, twice its own.
        for representation in &mut plan.representations {
            representation.peak_bandwidth = representation.bandwidth;
        }
        let own = dash_hls_variant_bandwidths(plan.clone());
        assert_eq!(
            own[0].unwrap().bandwidth,
            own[0].unwrap().average_bandwidth * 2
        );
    }

    #[test]
    fn a_segment_over_its_average_bandwidth_is_told() {
        let declared = DashHlsVariantBandwidth {
            bandwidth: 2_000_000,
            average_bandwidth: 1_000_000,
        };
        // 500 kB in 2 s: 2 Mb/s.
        assert_eq!(
            dash_hls_over_bandwidth(500_000, 2_000_000, declared),
            Some(DashHlsOverBandwidth {
                percent: 100,
                average_percent: 200
            })
        );
        assert_eq!(dash_hls_over_bandwidth(250_000, 2_000_000, declared), None);
        assert_eq!(dash_hls_over_bandwidth(500_000, 0, declared), None);
        assert_eq!(
            dash_hls_over_bandwidth(
                500_000,
                2_000_000,
                DashHlsVariantBandwidth {
                    bandwidth: 0,
                    average_bandwidth: 0
                }
            ),
            None
        );
    }

    /// A later period protected with another key: ABEMA's refresh rule
    /// refuses the manifest before it is planned, as on Android, and an
    /// initialization of that key is not decrypted.
    #[test]
    fn another_key_in_a_later_period_is_refused() {
        use crate::{abema_manifest_transition, abema_manifest_transitions};
        let now = FETCHED / 1000;
        let transitions = abema_manifest_transitions(vec![KID.to_owned()]).unwrap();
        let start = abema_manifest_transition(
            transitions,
            periods(&[period("p0", now - 40, 10, Some(KID))]),
        );
        assert!(start.accepted);
        let accepts = |document: String| {
            abema_manifest_transition(start.transitions.clone(), document).accepted
        };
        assert!(accepts(periods(&[
            period("p0", now - 40, 10, Some(KID)),
            period("p1", now - 20, 10, Some(KID)),
        ])));
        assert!(accepts(periods(&[
            period("p0", now - 40, 10, Some(KID)),
            period("p1", now - 20, 10, None),
        ])));
        assert!(accepts(periods(&[
            period("p0", now - 40, 10, None),
            period("p1", now - 20, 10, None),
        ])));
        assert!(!accepts(periods(&[
            period("p0", now - 40, 10, Some(KID)),
            period("p1", now - 20, 10, Some(OTHER_KID)),
        ])));
        assert!(!accepts(periods(&[
            period("p0", now - 40, 10, None),
            period("p1", now - 20, 10, Some(OTHER_KID)),
        ])));
    }

    #[test]
    fn periods_that_cannot_be_served_are_refused() {
        let now = FETCHED / 1000;
        let rule = |document: String| match dash_hls_plan(input(document, DashHlsState::default()))
        {
            DashHlsPlanOutcome::Refused { refusal, rule } => (refusal, rule),
            DashHlsPlanOutcome::Planned { .. } => panic!("planned"),
        };
        assert_eq!(
            rule(periods(&[
                period("p0", now - 20, 10, Some(KID)),
                period("p1", now - 40, 10, Some(KID)),
            ])),
            (DashHlsRefusal::Periods, DashHlsRule::PeriodStart)
        );
        let many: Vec<Spec> = (0..=dash_manifest_limits().periods as i64)
            .map(|at| period("p", now - 40 + at, 1, Some(KID)))
            .collect();
        assert_eq!(
            rule(periods(&many)),
            (DashHlsRefusal::Periods, DashHlsRule::Periods)
        );
        // A period without sound for the sound's playlists.
        assert_eq!(
            rule(periods(&[
                period("p0", now - 40, 10, Some(KID)),
                Spec {
                    sounds: &[],
                    ..period("p1", now - 20, 10, None)
                },
            ])),
            (DashHlsRefusal::Unsupported, DashHlsRule::Unmatched)
        );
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
