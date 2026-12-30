//! Translate text in video (#664): which pane reads its frames, the sample's
//! size and where its boxes land in the view, which recognized text is
//! stable enough to translate and how long a translation stays, and which
//! player discontinuities drop it. Ported from Android
//! (`FrameTextTranslation.kt`, `FrameTextOverlay.kt`), whose results are the
//! shared rule.
//!
//! Recognized text and translations pass through here in memory only. The
//! core never logs, stores or sends them; hosts keep them in memory as well.
//! Text recognition and translation themselves stay native.

use crate::viewer::{ViewerInsets, ViewerRect};
use crate::{FeedSide, Text, export};

use super::letters::kotlin_letter;
use super::reading::regex_space;

// ---- The viewer's text ----

/// The viewer's Translate text in video item and notices.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameTextNotice {
    /// ⋯ More's item.
    Choice,
    /// ⋯ More's item for a feed whose frames cannot be read.
    ChoiceUnavailable,
    /// The stream's own choice turned it on.
    TurnedOn,
    /// The stream's own choice turned it off.
    TurnedOff,
    /// It is on, but this feed's frames cannot be read.
    Unavailable,
}

/// The viewer's Translate text in video wording (Android's
/// `NativePairViewer`).
#[export]
pub fn frame_text_notice_text(notice: FrameTextNotice) -> Text {
    Text::from(
        match notice {
            FrameTextNotice::Choice => "Translate text in video",
            FrameTextNotice::ChoiceUnavailable => {
                "Translate text in video (unavailable for this feed)"
            }
            FrameTextNotice::TurnedOn => "Translating text in video for this stream",
            FrameTextNotice::TurnedOff => "Not translating text in video for this stream",
            FrameTextNotice::Unavailable => "Text in video: unavailable for this feed",
        }
        .to_owned(),
    )
}

/// Android's tuning for text in the video.
#[export]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FrameTextTuning {
    /// How often the main pane's picture is sampled.
    pub sample_interval_ms: i64,
    /// The sampled frame's long edge, in pixels: 960 × 540 for 16:9 video.
    pub sample_long_edge: i32,
    /// The higher-resolution capture's long edge, used only while a name's
    /// small reading is sought.
    pub detail_long_edge: i32,
    /// A crop above a name is enlarged to about this height, at most
    /// `detail_max_zoom` times.
    pub detail_crop_height: i32,
    pub detail_max_zoom: f64,
    /// Lines shorter than this fraction of the frame height are skipped
    /// (16 px at 540).
    pub min_line_height_fraction: f64,
    /// Intersection over union at or above which two boxes are roughly the
    /// same place.
    pub same_box_overlap: f64,
    /// A new stable block replaces a held one covering this fraction of the
    /// smaller box.
    pub replace_overlap: f64,
    /// A position change this far from what playback explains is a jump.
    pub jump_tolerance_ms: i64,
    /// A held translation goes after its source block is missing or changed
    /// for this many samples.
    pub misses_to_drop: i32,
    pub max_held: i32,
    /// The separate in-memory cache for recognized text's translations.
    pub cache_entries: i32,
    /// The unchanged-frame signature: a grid of mean luminances, sampled
    /// every `signature_stride` pixels, equal within `signature_tolerance`
    /// (of 255) per cell.
    pub signature_columns: i32,
    pub signature_rows: i32,
    pub signature_stride: i32,
    pub signature_tolerance: i32,
    /// A chip's text is this fraction of the source's line height in the
    /// view, between `chip_min_sp` and `chip_max_sp` scaled pixels.
    pub chip_text_scale: f64,
    pub chip_min_sp: i32,
    pub chip_max_sp: i32,
}

const TUNING: FrameTextTuning = FrameTextTuning {
    sample_interval_ms: 2_000,
    sample_long_edge: 960,
    detail_long_edge: 1920,
    detail_crop_height: 160,
    detail_max_zoom: 3.0,
    min_line_height_fraction: 0.03,
    same_box_overlap: 0.5,
    replace_overlap: 0.3,
    jump_tolerance_ms: 3_000,
    misses_to_drop: 2,
    max_held: 8,
    cache_entries: 128,
    signature_columns: 32,
    signature_rows: 18,
    signature_stride: 4,
    signature_tolerance: 2,
    chip_text_scale: 0.75,
    chip_min_sp: 12,
    chip_max_sp: 32,
};

/// Android's tuning for text in the video.
#[export]
pub fn frame_text_tuning() -> FrameTextTuning {
    TUNING
}

/// Kotlin's `coerceIn` without its exception: `minimum` wins when the
/// bounds cross, as no caller lets them.
pub(super) fn coerce(value: i32, minimum: i32, maximum: i32) -> i32 {
    if value < minimum {
        minimum
    } else if value > maximum {
        maximum
    } else {
        value
    }
}

pub(super) fn right(rect: &ViewerRect) -> i32 {
    rect.left + rect.width
}

pub(super) fn bottom(rect: &ViewerRect) -> i32 {
    rect.top + rect.height
}

// ---- Enablement ----

/// A feed's Translate text in video inputs: its provider's default and
/// whether its frames can be read at all.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameTextFeed {
    pub provider_default: bool,
    pub frames_readable: bool,
}

/// Whether text in a pane's video is read.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameTextRun {
    Off,
    Running,
    /// On, but the feed's frames cannot be read (for example a secure
    /// surface); reported, never worked around.
    Unavailable,
}

/// Whether Translate text in video is on for a feed: the stream's own
/// choice (`override_on`) wins over the provider default. Off without a
/// feed.
#[export]
pub fn frame_text_enabled(feed: Option<FrameTextFeed>, override_on: Option<bool>) -> bool {
    feed.is_some_and(|feed| override_on.unwrap_or(feed.provider_default))
}

/// Whether Translate text in video is offered at all (#664): a provider's
/// Text in video section, the text recognizer's models and the viewer's item
/// and frame reading. It needs a text recognizer, which the host reports
/// (`recognizer_supported`): Android's ML Kit, and the core's own recognizer
/// on iPhone, iPad and desktop. The Apple TV library has none yet
/// (`text_recognizer_supported`), so Apple TV leaves Text in video out until
/// it has one (#2052).
#[export]
pub fn frame_text_offered(recognizer_supported: bool) -> bool {
    recognizer_supported
}

/// Whether a pane reads its video's text: only the main (full-size) pane,
/// when it is on for that feed, and only when its frames and surface can be
/// read.
#[export]
pub fn frame_text_run(
    feed: Option<FrameTextFeed>,
    override_on: Option<bool>,
    main_pane: bool,
    surface_readable: bool,
) -> FrameTextRun {
    match feed {
        Some(feed) if main_pane && frame_text_enabled(Some(feed), override_on) => {
            if feed.frames_readable && surface_readable {
                FrameTextRun::Running
            } else {
                FrameTextRun::Unavailable
            }
        }
        _ => FrameTextRun::Off,
    }
}

/// The pane that may run: the primary feed when it is selected, otherwise
/// the only selected feed. The floating inset never runs.
#[export]
pub fn frame_text_main_feed(selected: Vec<FeedSide>, primary: FeedSide) -> Option<FeedSide> {
    if selected.contains(&primary) {
        Some(primary)
    } else if let [only] = selected.as_slice() {
        Some(*only)
    } else {
        None
    }
}

// ---- Sampling geometry ----

/// A sample bitmap's size in pixels.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameTextSize {
    pub width: i32,
    pub height: i32,
}

/// The sample bitmap's size for a video surface: its aspect kept, with a
/// long edge of at most `long_edge`. None for an empty surface.
#[export]
pub fn frame_text_sample_size(width: i32, height: i32, long_edge: i32) -> Option<FrameTextSize> {
    if width <= 0 || height <= 0 {
        return None;
    }
    let scale = (long_edge as f32 / width.max(height) as f32).min(1.0);
    let size = |edge: i32| ((edge as f32 * scale).round() as i32).max(1);
    Some(FrameTextSize {
        width: size(width),
        height: size(height),
    })
}

/// The higher-resolution capture's size, taken while a name's small reading
/// is sought: the surface at the detail long edge, or None when that would
/// be no wider than the `sample_width` sample, so nothing is gained.
#[export]
pub fn frame_text_detail_size(width: i32, height: i32, sample_width: i32) -> Option<FrameTextSize> {
    frame_text_sample_size(width, height, TUNING.detail_long_edge)
        .filter(|size| size.width > sample_width)
}

/// A box in sampled-frame pixels mapped to the view, given where the video
/// surface sits in that view. Edges round outward. None for an empty frame.
#[export]
pub fn frame_text_view_box(
    bounds: ViewerRect,
    frame_width: i32,
    frame_height: i32,
    video: ViewerRect,
) -> Option<ViewerRect> {
    if frame_width <= 0 || frame_height <= 0 {
        return None;
    }
    let sx = video.width as f32 / frame_width as f32;
    let sy = video.height as f32 / frame_height as f32;
    let left = video.left + (bounds.left as f32 * sx).floor() as i32;
    let top = video.top + (bounds.top as f32 * sy).floor() as i32;
    let right = video.left + (right(&bounds) as f32 * sx).ceil() as i32;
    let bottom = video.top + (bottom(&bounds) as f32 * sy).ceil() as i32;
    Some(ViewerRect {
        left,
        top,
        width: right - left,
        height: bottom - top,
    })
}

/// The part of a pane not covered by the visible overlay (#656), in pane
/// coordinates.
#[export]
pub fn frame_text_clear_area(width: i32, height: i32, insets: ViewerInsets) -> ViewerRect {
    ViewerRect {
        left: 0,
        top: insets.top,
        width: (width - insets.right).max(0),
        height: (height - insets.top - insets.bottom).max(0),
    }
}

/// A chip centred over its source box and kept inside `clear`; None when
/// nothing is clear.
#[export]
pub fn frame_text_chip_place(
    target: ViewerRect,
    chip_width: i32,
    chip_height: i32,
    clear: ViewerRect,
) -> Option<ViewerRect> {
    if clear.width <= 0 || clear.height <= 0 {
        return None;
    }
    let width = coerce(chip_width, 0, clear.width);
    let height = coerce(chip_height, 0, clear.height);
    let left = coerce(
        target.left + (target.width - width) / 2,
        clear.left,
        clear.left + clear.width - width,
    );
    let top = coerce(
        target.top + (target.height - height) / 2,
        clear.top,
        clear.top + clear.height - height,
    );
    Some(ViewerRect {
        left,
        top,
        width,
        height,
    })
}

/// A chip's text size in view pixels: roughly the source's text height,
/// between `minimum_px` and `maximum_px`: the tuning's `chip_min_sp` and
/// `chip_max_sp` in view pixels, as the host's font scale converts them.
#[export]
pub fn frame_text_chip_text_px(
    line_height: i32,
    video_height: i32,
    frame_height: i32,
    minimum_px: f64,
    maximum_px: f64,
) -> f64 {
    let size = line_height as f32 * video_height as f32 / frame_height as f32
        * TUNING.chip_text_scale as f32;
    // Kotlin's Float coerceIn, widened exactly.
    let (minimum, maximum) = (minimum_px as f32, maximum_px as f32);
    f64::from(if size < minimum {
        minimum
    } else if size > maximum {
        maximum
    } else {
        size
    })
}

/// Where a region of the sample sits in the higher-resolution capture, and
/// how much its crop is enlarged so small readings reach the recognizer's
/// comfortable character size.
#[export]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FrameTextDetailCrop {
    /// The crop in the higher-resolution capture's pixels.
    pub crop: ViewerRect,
    pub zoom: f64,
    /// Capture pixels per sample pixel.
    pub scale: f64,
}

/// The crop of the higher-resolution capture for a region in sample pixels;
/// None for an empty region or capture.
#[export]
pub fn frame_text_detail_crop(
    region: ViewerRect,
    sample_width: i32,
    detail_width: i32,
    detail_height: i32,
) -> Option<FrameTextDetailCrop> {
    if region.width <= 0
        || region.height <= 0
        || sample_width <= 0
        || detail_width <= 0
        || detail_height <= 0
    {
        return None;
    }
    let scale = detail_width as f32 / sample_width as f32;
    let left = coerce((region.left as f32 * scale) as i32, 0, detail_width - 1);
    let top = coerce((region.top as f32 * scale) as i32, 0, detail_height - 1);
    let width = coerce((region.width as f32 * scale) as i32, 1, detail_width - left);
    let height = coerce(
        (region.height as f32 * scale) as i32,
        1,
        detail_height - top,
    );
    let zoom = (TUNING.detail_crop_height as f32 / height as f32)
        .clamp(1.0, TUNING.detail_max_zoom as f32);
    Some(FrameTextDetailCrop {
        crop: ViewerRect {
            left,
            top,
            width,
            height,
        },
        zoom: f64::from(zoom),
        scale: f64::from(scale),
    })
}

/// A box the recognizer found in an enlarged crop, back in sample pixels.
#[export]
pub fn frame_text_detail_box(crop: FrameTextDetailCrop, bounds: ViewerRect) -> ViewerRect {
    let (scale, zoom) = (crop.scale as f32, crop.zoom as f32);
    let to_sample = scale * zoom;
    ViewerRect {
        left: ((crop.crop.left as f32 * zoom + bounds.left as f32) / to_sample) as i32,
        top: ((crop.crop.top as f32 * zoom + bounds.top as f32) / to_sample) as i32,
        width: ((bounds.width as f32 / to_sample) as i32).max(1),
        height: ((bounds.height as f32 / to_sample) as i32).max(1),
    }
}

// ---- Unchanged frames ----

/// Whether two frame signatures show the same picture: every cell's
/// luminance (0 to 255) within the tuning's tolerance. Never without a
/// previous signature. The host computes signatures from its own pixels.
#[export]
pub fn frame_text_unchanged(previous: Option<Vec<i32>>, next: Vec<i32>) -> bool {
    previous.is_some_and(|previous| {
        previous.len() == next.len()
            && previous
                .iter()
                .zip(&next)
                .all(|(a, b)| a.abs_diff(*b) <= TUNING.signature_tolerance as u32)
    })
}

// ---- Stability ----

/// Recognized text with each line trimmed and its spaces collapsed, blank
/// lines dropped.
#[export]
pub fn frame_text_normalized(text: String) -> String {
    kotlin_lines(&text)
        .map(|line| collapse_spaces(kotlin_trim(line)))
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

/// Kotlin's `lines()`: split at CRLF, LF and CR.
pub(super) fn kotlin_lines(text: &str) -> impl Iterator<Item = &str> {
    let mut rest = Some(text);
    std::iter::from_fn(move || {
        let current = rest?;
        match current.find(['\r', '\n']) {
            Some(at) => {
                let skip = if current[at..].starts_with("\r\n") {
                    2
                } else {
                    1
                };
                rest = Some(&current[at + skip..]);
                Some(&current[..at])
            }
            None => {
                rest = None;
                Some(current)
            }
        }
    })
}

fn kotlin_trim(text: &str) -> &str {
    text.trim_matches(crate::provider::kotlin_space)
}

fn collapse_spaces(text: &str) -> String {
    let mut collapsed = String::with_capacity(text.len());
    let mut space = false;
    for character in text.chars() {
        if regex_space(character) {
            if !space {
                collapsed.push(' ');
            }
            space = true;
        } else {
            collapsed.push(character);
            space = false;
        }
    }
    collapsed
}

fn overlap_area(a: &ViewerRect, b: &ViewerRect) -> Option<i64> {
    let width = right(a).min(right(b)) - a.left.max(b.left);
    let height = bottom(a).min(bottom(b)) - a.top.max(b.top);
    (width > 0 && height > 0).then(|| i64::from(width) * i64::from(height))
}

fn area(rect: &ViewerRect) -> i64 {
    i64::from(rect.width) * i64::from(rect.height)
}

/// Whether two boxes are roughly the same place: their intersection over
/// union at least the tuning's `same_box_overlap`.
#[export]
pub fn frame_text_same_box(a: ViewerRect, b: ViewerRect) -> bool {
    same_box(&a, &b)
}

pub(super) fn same_box(a: &ViewerRect, b: &ViewerRect) -> bool {
    let Some(intersection) = overlap_area(a, b) else {
        return false;
    };
    let union = area(a) + area(b) - intersection;
    union > 0 && intersection as f32 >= union as f32 * TUNING.same_box_overlap as f32
}

/// Whether two boxes share at least the tuning's `replace_overlap` of the
/// smaller one, such as a new caption over an old one.
#[export]
pub fn frame_text_boxes_overlap(a: ViewerRect, b: ViewerRect) -> bool {
    boxes_overlap(&a, &b)
}

fn boxes_overlap(a: &ViewerRect, b: &ViewerRect) -> bool {
    let Some(intersection) = overlap_area(a, b) else {
        return false;
    };
    let smaller = area(a).min(area(b));
    smaller > 0 && intersection as f32 >= smaller as f32 * TUNING.replace_overlap as f32
}

// ---- Discontinuities ----

/// The position change between two measurements against what playback
/// explains: the elapsed time while playing at both, nothing while paused at
/// both, and anything in between when playback started or stopped between
/// them. `delta_ms` is how far the change fell outside that range.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameTextPositionCheck {
    pub previous_position_ms: i64,
    pub position_ms: i64,
    pub elapsed_ms: i64,
    pub expected_ms: i64,
    pub moved_ms: i64,
    pub delta_ms: i64,
    pub jumped: bool,
}

/// Checks a position change against what playback explains, catching jumps
/// that report no seek, such as a resume after a hold.
#[export]
pub fn frame_text_position_check(
    previous_position_ms: i64,
    previous_at_ms: i64,
    position_ms: i64,
    at_ms: i64,
    was_playing: bool,
    playing: bool,
) -> FrameTextPositionCheck {
    let elapsed = at_ms.wrapping_sub(previous_at_ms);
    let moved = position_ms.wrapping_sub(previous_position_ms);
    let expected = if was_playing && playing {
        elapsed
    } else if was_playing || playing {
        moved.clamp(0, elapsed.max(0))
    } else {
        0
    };
    let delta = moved.wrapping_sub(expected);
    FrameTextPositionCheck {
        previous_position_ms,
        position_ms,
        elapsed_ms: elapsed,
        expected_ms: expected,
        moved_ms: moved,
        delta_ms: delta,
        jumped: delta.wrapping_abs() > TUNING.jump_tolerance_ms,
    }
}

/// The playing position on the stream's own clock: the window's start time
/// plus `position_ms` when the stream gives one (DASH live, HLS with
/// program date times), otherwise the position from the start of the
/// window's first period. A live window sliding forward, playback crossing
/// into the next period or an old period leaving the window does not move
/// it (#723).
#[export]
pub fn frame_text_stream_position_ms(
    position_ms: i64,
    window_start_ms: Option<i64>,
    position_in_first_period_ms: i64,
) -> i64 {
    position_ms.wrapping_add(window_start_ms.unwrap_or(position_in_first_period_ms))
}

/// Why the player's position jumped, as the player reports it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameTextDiscontinuity {
    /// Playback moved on into the next period or item.
    AutoTransition,
    Seek,
    SeekAdjustment,
    /// A skipped advertisement or period.
    Skip,
    /// The current period left the timeline.
    Remove,
    Internal,
    SilenceSkip,
    Other,
}

/// What a discontinuity means for held text and chips.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameTextDiscontinuityAction {
    /// The picture changed: drop held text.
    Reset,
    /// Drop held text only when the stream position jumped.
    CheckPosition,
    /// Keep held text; the jump check restarts from the new position.
    Rebase,
    Ignore,
}

/// A seek (transport, scrub, skip, Back to live, a timing shift), its
/// adjustment, a skipped ad or period, or a move into another item changes
/// the picture, so held text is dropped. Playback moving on into the next
/// period of the same item is never a jump, even where the stream clock does
/// not line up across the boundary, as at ABEMA live ad and programme
/// boundaries (#723). The current period leaving the timeline drops it only
/// when the stream position jumped.
#[export]
pub fn frame_text_discontinuity_action(
    reason: FrameTextDiscontinuity,
    same_item: bool,
) -> FrameTextDiscontinuityAction {
    use FrameTextDiscontinuity as Reason;
    use FrameTextDiscontinuityAction as Action;
    match reason {
        Reason::Seek | Reason::SeekAdjustment | Reason::Skip => Action::Reset,
        Reason::AutoTransition if same_item => Action::Rebase,
        Reason::AutoTransition => Action::Reset,
        Reason::Remove if same_item => Action::CheckPosition,
        Reason::Remove => Action::Reset,
        Reason::Internal | Reason::SilenceSkip | Reason::Other => Action::Ignore,
    }
}

/// Whether an action drops held text, given the position measured at the
/// discontinuity.
#[export]
pub fn frame_text_discontinuity_resets(
    action: FrameTextDiscontinuityAction,
    check: Option<FrameTextPositionCheck>,
) -> bool {
    match action {
        FrameTextDiscontinuityAction::Reset => true,
        FrameTextDiscontinuityAction::CheckPosition => check.is_some_and(|check| check.jumped),
        FrameTextDiscontinuityAction::Rebase | FrameTextDiscontinuityAction::Ignore => false,
    }
}

// ---- Stability and hold ----

/// One recognized block in sampled-frame pixels. Held in memory only.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextBlock {
    pub text: String,
    pub bounds: ViewerRect,
    pub line_height: i32,
    /// The recognized lines with their boxes, when known; used to pair
    /// names with readings.
    pub lines: Vec<FrameTextLine>,
    /// A name's romanized printed reading, shown instead of a translation.
    pub reading: Option<String>,
}

/// A recognized block from the recognizer's output (#1496): `texts` is every
/// line's text, joined by newlines, and `lines` the lines with boxes, whose
/// integer mean height is the block's line height. `None` without such a line.
#[export]
pub fn frame_text_block(
    texts: Vec<String>,
    bounds: ViewerRect,
    lines: Vec<FrameTextLine>,
) -> Option<FrameTextBlock> {
    let count = i64::try_from(lines.len()).ok().filter(|count| *count > 0)?;
    let total: i64 = lines.iter().map(|line| i64::from(line.bounds.height)).sum();
    Some(FrameTextBlock {
        text: texts.join("\n"),
        bounds,
        line_height: i32::try_from(total / count).ok()?,
        lines,
        reading: None,
    })
}

/// Whether a name's printed reading is romanized: unless the translation
/// target, the device's language, is Japanese (#1496).
#[export]
pub fn frame_text_romanizes(target_language: Option<String>) -> bool {
    target_language.as_deref() != Some("ja")
}

/// A recognized line and its elements (words or characters), in
/// sampled-frame pixels.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextLine {
    pub text: String,
    pub bounds: ViewerRect,
    pub elements: Vec<FrameTextElement>,
}

#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextElement {
    pub text: String,
    pub bounds: ViewerRect,
}

/// Text at a place: a block seen in the last sample, or one replaced by a
/// newer block over it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextPlace {
    pub text: String,
    pub bounds: ViewerRect,
}

/// A stable block whose translation is shown until the block changes or
/// disappears.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextHeld {
    pub id: i64,
    pub text: String,
    pub bounds: ViewerRect,
    pub line_height: i32,
    /// A romanized reading shown instead of a translation.
    pub literal: Option<String>,
    /// Samples in a row without this block.
    pub misses: i32,
}

/// What stays between samples. Start from `frame_text_stability_start`.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextStability {
    pub previous: Vec<FrameTextPlace>,
    pub held: Vec<FrameTextHeld>,
    pub replaced: Vec<FrameTextPlace>,
    pub next_id: i64,
}

/// One sample's stable blocks.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextStabilityUpdate {
    pub state: FrameTextStability,
    /// The held blocks, oldest first.
    pub held: Vec<FrameTextHeld>,
    /// Blocks with letters dropped for their line height (diagnostics).
    pub filtered_small: i32,
}

/// No text held yet.
#[export]
pub fn frame_text_stability_start() -> FrameTextStability {
    FrameTextStability {
        previous: Vec::new(),
        held: Vec::new(),
        replaced: Vec::new(),
        next_id: 1,
    }
}

/// Forgets every held block and what the last sample read; the next sample
/// starts fresh and text must settle again. Ids keep counting.
#[export]
pub fn frame_text_stability_clear(state: FrameTextStability) -> FrameTextStability {
    FrameTextStability {
        next_id: state.next_id,
        ..frame_text_stability_start()
    }
}

fn same_place(text: &str, bounds: &ViewerRect, place: &FrameTextPlace) -> bool {
    text == place.text && same_box(bounds, &place.bounds)
}

/// One sample's blocks. Only stable text is translated: the same
/// recognized text in roughly the same box in two consecutive samples,
/// with letters and lines at least the tuning's minimum height. A held block
/// stays until it is missing or changed for `misses_to_drop` samples, so a
/// translation does not flicker; a new stable block replaces any held block
/// it overlaps, and the replaced text stays suppressed while it is still
/// read, so two overlapping texts cannot take turns. At most `max_held`
/// blocks are held.
#[export]
pub fn frame_text_stability_update(
    state: FrameTextStability,
    blocks: Vec<FrameTextBlock>,
    frame_height: i32,
) -> FrameTextStabilityUpdate {
    let FrameTextStability {
        previous,
        mut held,
        mut replaced,
        mut next_id,
    } = state;
    let minimum = frame_height as f32 * TUNING.min_line_height_fraction as f32;
    let mut filtered_small = 0;
    let candidates: Vec<FrameTextBlock> = blocks
        .into_iter()
        .filter_map(|block| {
            let text = frame_text_normalized(block.text);
            let letters = text.chars().any(kotlin_letter);
            let tall = block.line_height as f32 >= minimum;
            if letters && !tall {
                filtered_small += 1;
            }
            (letters && tall).then_some(FrameTextBlock { text, ..block })
        })
        .collect();
    let mut unmatched: Vec<&FrameTextBlock> = candidates.iter().collect();
    for entry in &mut held {
        let found = unmatched
            .iter()
            .position(|block| block.text == entry.text && same_box(&block.bounds, &entry.bounds));
        match found {
            None => entry.misses += 1,
            Some(index) => {
                let block = unmatched.remove(index);
                entry.bounds = block.bounds;
                entry.line_height = block.line_height;
                entry.misses = 0;
                if let Some(reading) = &block.reading {
                    entry.literal = Some(reading.clone());
                }
            }
        }
    }
    held.retain(|entry| entry.misses < TUNING.misses_to_drop);
    replaced.retain(|gone| {
        candidates
            .iter()
            .any(|block| same_place(&block.text, &block.bounds, gone))
    });
    for block in unmatched {
        if !previous
            .iter()
            .any(|place| same_place(&block.text, &block.bounds, place))
        {
            continue;
        }
        if replaced
            .iter()
            .any(|place| same_place(&block.text, &block.bounds, place))
        {
            continue;
        }
        held.retain(|old| {
            let overlaps = boxes_overlap(&old.bounds, &block.bounds);
            if overlaps {
                replaced.push(FrameTextPlace {
                    text: old.text.clone(),
                    bounds: old.bounds,
                });
            }
            !overlaps
        });
        if held.len() < TUNING.max_held as usize {
            held.push(FrameTextHeld {
                id: next_id,
                text: block.text.clone(),
                bounds: block.bounds,
                line_height: block.line_height,
                literal: block.reading.clone(),
                misses: 0,
            });
            next_id += 1;
        }
    }
    let previous = candidates
        .into_iter()
        .map(|block| FrameTextPlace {
            text: block.text,
            bounds: block.bounds,
        })
        .collect();
    FrameTextStabilityUpdate {
        held: held.clone(),
        state: FrameTextStability {
            previous,
            held,
            replaced,
            next_id,
        },
        filtered_small,
    }
}
