//! The viewer's stage: the two feeds' gains, where each feed is drawn, the
//! overlay bars and panels, and the brief status notices (#656, #732).
//!
//! Geometry is in the host's pixels. Fractional inputs (aspect ratios, the
//! floating feed's position, the display density) are computed in single
//! precision with Android's rounding (`roundToInt` half up, `toInt`
//! truncation), so every host places the same pixels.

use crate::export;
use crate::text::viewer_notice_line_text;

/// The Audio panel's mix: overall volume and A/B balance, each 0 to 100.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewerMix {
    pub overall: i32,
    pub balance: i32,
    pub mute_a: bool,
    pub mute_b: bool,
}

/// Each feed's presentation gain, 0 to 1.
#[export]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ViewerMixGains {
    pub a: f64,
    pub b: f64,
}

/// The mix a viewer starts with: half the overall volume, centred, nothing
/// muted. Its gains are a player's volume before the viewer applies a mix.
#[export]
pub fn viewer_mix_default() -> ViewerMix {
    ViewerMix {
        overall: 50,
        balance: 50,
        mute_a: false,
        mute_b: false,
    }
}

/// Whether a mix is in range.
#[export]
pub fn viewer_mix_valid(mix: ViewerMix) -> bool {
    (0..=100).contains(&mix.overall) && (0..=100).contains(&mix.balance)
}

/// Each feed's gain. A pair uses the provisional centre-unity profile: the
/// balance keeps one feed at the overall volume and attenuates the other. A
/// single feed (`paired` false) plays at the overall volume; a missing
/// partner does not halve it. A muted feed is silent. Presentation gains
/// only, never a device's media volume.
#[export]
pub fn viewer_mix_gains(mix: ViewerMix, paired: bool) -> ViewerMixGains {
    let overall = mix.overall.clamp(0, 100) as f32 / 100.0;
    let balance = mix.balance.clamp(0, 100);
    let gain = |muted: bool, share: i32| {
        if muted {
            0.0
        } else if paired {
            f64::from(overall * (share as f32 / 50.0).min(1.0))
        } else {
            f64::from(overall)
        }
    };
    ViewerMixGains {
        a: gain(mix.mute_a, 100 - balance),
        b: gain(mix.mute_b, balance),
    }
}

/// The balance moved by `delta`, within range.
#[export]
pub fn viewer_mix_nudge(mix: ViewerMix, delta: i64) -> ViewerMix {
    ViewerMix {
        balance: (i64::from(mix.balance).saturating_add(delta)).clamp(0, 100) as i32,
        ..mix
    }
}

const MIX_MIDDLE: i32 = 50;

/// Centre mix: the balance back to the middle, keeping the volume and mutes.
#[export]
pub fn viewer_mix_centre(mix: ViewerMix) -> ViewerMix {
    ViewerMix {
        balance: MIX_MIDDLE,
        ..mix
    }
}

/// A rectangle in the host's pixels, relative to the viewer.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewerRect {
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
}

/// The floating feed's size, a share of the available width.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FloatingFeedSize {
    Small,
    Medium,
    Large,
}

impl FloatingFeedSize {
    fn width_fraction(self) -> f32 {
        match self {
            FloatingFeedSize::Small => 0.24,
            FloatingFeedSize::Medium => 0.32,
            FloatingFeedSize::Large => 0.44,
        }
    }
}

/// Where the two feeds are drawn. Portrait stacks A over B; landscape fills
/// the viewer with the primary feed and floats the other at `floating_x`,
/// `floating_y` (0 to 1 along its travel) within the range the visible bars
/// and panels leave (`floating_top`, `floating_right`, `floating_bottom`).
/// A missing or invalid aspect ratio is 16:9.
#[export]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TwoFeedBoundsInput {
    pub width: i32,
    pub height: i32,
    pub landscape: bool,
    pub primary_a: bool,
    pub aspect_a: f64,
    pub aspect_b: f64,
    pub floating_x: f64,
    pub floating_y: f64,
    pub floating_top: i32,
    pub floating_right: i32,
    pub floating_bottom: i32,
    pub floating_size: FloatingFeedSize,
}

/// Each feed's rectangle.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TwoFeedBounds {
    pub a: ViewerRect,
    pub b: ViewerRect,
}

// Kotlin's Float.roundToInt: half up, saturating; NaN is never passed.
fn round(value: f32) -> i32 {
    let floor = value.floor();
    let rounded = if value - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    };
    rounded as i32
}

fn within(value: i32, low: i32, high: i32) -> i32 {
    value.clamp(low, high.max(low))
}

fn unit(value: f64) -> f32 {
    unit_f32(value as f32)
}

fn unit_f32(value: f32) -> f32 {
    if value.is_nan() {
        0.0
    } else {
        value.clamp(0.0, 1.0)
    }
}

/// Where the two feeds are drawn (Android's `twoFeedBounds`).
#[export]
pub fn two_feed_bounds(input: TwoFeedBoundsInput) -> TwoFeedBounds {
    let width = input.width.max(0);
    let height = input.height.max(0);
    let ratio = |value: f64| {
        let value = value as f32;
        if value.is_finite() && value > 0.0 {
            value
        } else {
            16.0 / 9.0
        }
    };
    let (ra, rb) = (ratio(input.aspect_a), ratio(input.aspect_b));
    let (w, h) = (width as f32, height as f32);
    if !input.landscape {
        let scale = if width > 0 {
            (h / (w / ra + w / rb)).min(1.0)
        } else {
            1.0
        };
        let ha = within(round(w / ra * scale), 0, height);
        let hb = within(round(w / rb * scale), 0, height - ha);
        // Portrait feed order remains stable; primary is landscape-only state.
        return TwoFeedBounds {
            a: ViewerRect {
                left: 0,
                top: 0,
                width,
                height: ha,
            },
            b: ViewerRect {
                left: 0,
                top: ha,
                width,
                height: hb,
            },
        };
    }
    let bottom = within(input.floating_bottom, 0, height);
    let right = within(input.floating_right, 0, width);
    // Visible overlay bars and panels bound the floating feed's range (#656).
    let top = within(input.floating_top, 0, bottom);
    let range = bottom - top;
    let secondary_ratio = if input.primary_a { rb } else { ra };
    let sw = within(
        round(
            (right as f32 * input.floating_size.width_fraction())
                .min(range as f32 * secondary_ratio * 0.65),
        ),
        0,
        right,
    );
    let sh = within(round(sw as f32 / secondary_ratio), 0, range);
    let secondary = ViewerRect {
        left: round((right - sw) as f32 * unit(input.floating_x)),
        top: top + round((range - sh) as f32 * unit(input.floating_y)),
        width: sw,
        height: sh,
    };
    let primary = ViewerRect {
        left: 0,
        top: 0,
        width,
        height,
    };
    if input.primary_a {
        TwoFeedBounds {
            a: primary,
            b: secondary,
        }
    } else {
        TwoFeedBounds {
            a: secondary,
            b: primary,
        }
    }
}

/// Where the floating feed sits, 0 to 1 along each axis of its travel
/// (`floating_x`, `floating_y` of [`TwoFeedBoundsInput`]).
#[export]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FloatingFeedPosition {
    pub x: f64,
    pub y: f64,
}

/// The floating feed starts at the top right.
#[export]
pub fn floating_default() -> FloatingFeedPosition {
    FloatingFeedPosition { x: 1.0, y: 0.0 }
}

/// Where a dragged floating feed sits: its `left` and `top` in pixels within
/// its travel (the range less its own size), each within 0 to 1. An axis
/// without travel is 0. In single precision, as Android.
#[export]
pub fn floating_from_drag(
    left: f64,
    top: f64,
    travel_x: i32,
    travel_y: i32,
) -> FloatingFeedPosition {
    let along = |offset: f64, travel: i32| {
        if travel > 0 {
            f64::from(unit_f32(offset as f32 / travel as f32))
        } else {
            0.0
        }
    };
    FloatingFeedPosition {
        x: along(left, travel_x),
        y: along(top, travel_y),
    }
}

/// What a tap on a feed does.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FeedTapAction {
    /// The floating feed swaps with the primary one at once; it has no double tap.
    Swap,
    /// An ordinary tap on the video (skip or toggle the controls).
    VideoTap,
}

/// A pair's floating feed (landscape, not the primary) swaps on a tap;
/// every other tap is a video tap.
#[export]
pub fn feed_tap_action(landscape: bool, paired: bool, tapped_primary: bool) -> FeedTapAction {
    if landscape && paired && !tapped_primary {
        FeedTapAction::Swap
    } else {
        FeedTapAction::VideoTap
    }
}

/// Whether a press that has moved `dx`, `dy` since it went down drags the
/// floating feed: either axis beyond `slop` (Android's touch slop test).
/// Android passes its system touch slop; other hosts the
/// `drag_slop_dp` of [`crate::viewer_interaction`].
#[export]
pub fn feed_drag_started(dx: f64, dy: f64, slop: f64) -> bool {
    dx.abs() > slop || dy.abs() > slop
}

/// Whether an open panel takes space from the video or floats over it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewerPanelSpace {
    Reserve,
    Overlay,
}

/// The viewer's panels.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewerPanel {
    Timing,
    Quality,
    Audio,
    Status,
}

/// Marking matching events needs both feeds in view, and quality choices are
/// judged against the picture, so both keep their own space. Audio (adjusted
/// by ear) and Status (read-only text) float over the video.
#[export]
pub fn viewer_panel_space(panel: ViewerPanel) -> ViewerPanelSpace {
    match panel {
        ViewerPanel::Timing | ViewerPanel::Quality => ViewerPanelSpace::Reserve,
        ViewerPanel::Audio | ViewerPanel::Status => ViewerPanelSpace::Overlay,
    }
}

const SIDE_SHEET_MIN_VIEWER_DP: i32 = 640;
const SIDE_SHEET_MAX_DP: i32 = 360;
const SIDE_SHEET_FRACTION: f32 = 0.45;
// Six 48 dp targets: the Timing rows' five steps plus Mark.
const SIDE_SHEET_MIN_CELLS: i32 = 6;
const TARGET_DP: i32 = 48;
const SHEET_HEIGHT_FRACTION: f32 = 0.6;

fn px(dp: i32, density: f64) -> i32 {
    (dp as f32 * density as f32) as i32
}

/// Landscape panels use a right side sheet at usable widths of at least
/// 640 dp; narrower landscape and portrait use a full-width bottom sheet.
/// `density` is pixels per dp (1 for CSS pixels).
#[export]
pub fn viewer_side_sheet(width: i32, landscape: bool, panel_open: bool, density: f64) -> bool {
    landscape && panel_open && width >= px(SIDE_SHEET_MIN_VIEWER_DP, density)
}

/// A panel's width: 45% of the viewer for a side sheet, at most 360 dp, at
/// least six 48 dp targets plus padding (the minimum wins near 640 dp, so
/// 45% is not a strict cap); the full width for a bottom sheet.
#[export]
pub fn viewer_sheet_width(
    width: i32,
    landscape: bool,
    panel_open: bool,
    density: f64,
    horizontal_padding: i32,
) -> i32 {
    if !viewer_side_sheet(width, landscape, panel_open, density) {
        return width;
    }
    let minimum = SIDE_SHEET_MIN_CELLS * px(TARGET_DP, density) + horizontal_padding;
    px(SIDE_SHEET_MAX_DP, density).min(((width as f32 * SIDE_SHEET_FRACTION) as i32).max(minimum))
}

/// Panel content scrolls within 60% of the height and the space between bars.
#[export]
pub fn viewer_sheet_cap(height: i32, top_bar_height: i32, bottom_bar_height: i32) -> i32 {
    ((height as f32 * SHEET_HEIGHT_FRACTION) as i32)
        .min(height - top_bar_height - bottom_bar_height)
        .max(0)
}

/// What the host measured for the overlay.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewerOverlayInput {
    pub width: i32,
    pub height: i32,
    pub landscape: bool,
    /// The basic controls are shown.
    pub controls: bool,
    /// The open panel's space, if one is open.
    pub panel: Option<ViewerPanelSpace>,
    pub fit: bool,
    pub top_bar_height: i32,
    pub bottom_bar_height: i32,
    pub sheet_width: i32,
    pub sheet_height: i32,
    pub side_sheet: bool,
}

/// Where the stage, bars and panel sit, and the floating feed's range.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewerOverlayPlan {
    pub stage: ViewerRect,
    pub top_bar: ViewerRect,
    pub bottom_bar: ViewerRect,
    pub sheet: Option<ViewerRect>,
    pub floating_top: i32,
    pub floating_right: i32,
    pub floating_bottom: i32,
}

/// The video stage fills the viewer. The basic overlay's top and bottom bars
/// float over it; only a reserving panel resizes the stage, and then only
/// while Fit is on (portrait always reserves). The floating feed stays clear
/// of visible controls.
#[export]
pub fn viewer_overlay_plan(input: ViewerOverlayInput) -> ViewerOverlayPlan {
    let width = input.width.max(0);
    let height = input.height.max(0);
    let top = within(input.top_bar_height, 0, height);
    let bottom = within(input.bottom_bar_height, 0, height - top);
    let open = input.controls && input.panel.is_some();
    let sheet_w = if input.side_sheet {
        within(input.sheet_width, 0, width)
    } else {
        width
    };
    let sheet_h = if open {
        within(input.sheet_height, 0, height - top - bottom)
    } else {
        0
    };
    let sheet = open.then(|| {
        if input.side_sheet {
            ViewerRect {
                left: width - sheet_w,
                top,
                width: sheet_w,
                height: sheet_h,
            }
        } else {
            ViewerRect {
                left: 0,
                top: height - bottom - sheet_h,
                width,
                height: sheet_h,
            }
        }
    });
    let reserves = open && input.panel == Some(ViewerPanelSpace::Reserve);
    let reserve_w = if reserves && input.side_sheet && input.fit {
        sheet_w
    } else {
        0
    };
    let reserve_h = if reserves && !input.side_sheet && (input.fit || !input.landscape) {
        sheet_h + bottom
    } else {
        0
    };
    let stage = ViewerRect {
        left: 0,
        top: 0,
        width: (width - reserve_w).max(0),
        height: (height - reserve_h).max(0),
    };
    let floating_right = within(
        if open && input.side_sheet {
            width - sheet_w
        } else {
            width
        },
        0,
        stage.width,
    );
    let floating_bottom = within(
        if input.controls {
            height
                - bottom
                - if open && !input.side_sheet {
                    sheet_h
                } else {
                    0
                }
        } else {
            height
        },
        0,
        stage.height,
    );
    let floating_top = within(if input.controls { top } else { 0 }, 0, floating_bottom);
    ViewerOverlayPlan {
        stage,
        top_bar: ViewerRect {
            left: 0,
            top: 0,
            width,
            height: top,
        },
        bottom_bar: ViewerRect {
            left: 0,
            top: height - bottom,
            width,
            height: bottom,
        },
        sheet,
        floating_top,
        floating_right,
        floating_bottom,
    }
}

/// How far a pane's content stays from each edge.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewerInsets {
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

/// A feed pane's notice and recovery content stays inside the unobscured
/// range: below the visible top bar, above the transport or a bottom panel,
/// left of a side panel. The pane, and its video, keeps its own bounds.
#[export]
pub fn viewer_pane_insets(
    pane: ViewerRect,
    clear_top: i32,
    clear_right: i32,
    clear_bottom: i32,
) -> ViewerInsets {
    let height = pane.height.max(0);
    let width = pane.width.max(0);
    let top = within(clear_top - pane.top, 0, height);
    let bottom = within(pane.top + pane.height - clear_bottom, 0, height - top);
    let right = within(pane.left + pane.width - clear_right, 0, width);
    ViewerInsets { top, right, bottom }
}

/// How long a status notice shows, and its fade.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewerNoticeTiming {
    pub shown_ms: i64,
    pub fade_ms: i64,
}

/// A notice shows for 3 s and fades over 0.3 s.
#[export]
pub fn viewer_notice_timing() -> ViewerNoticeTiming {
    ViewerNoticeTiming {
        shown_ms: NOTICE_SHOWN_MS,
        fade_ms: 300,
    }
}

const NOTICE_SHOWN_MS: i64 = 3_000;
const NOTICE_MAX_WIDTH_DP: i32 = 480;
const NOTICE_SIDE_MARGINS_DP: i32 = 32;
const NOTICE_GAP_DP: i32 = 8;

/// Where a status notice sits: its top, and its widest.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewerNoticePlace {
    pub top: i32,
    pub max_width: i32,
}

/// A status notice is centred over the stage, 8 dp below where the top bar
/// (`top_bar_height`) appears, at most 480 dp wide and 16 dp clear of each
/// side of the stage. `density` is pixels per dp (1 for CSS pixels).
#[export]
pub fn viewer_notice_place(
    stage_width: i32,
    top_bar_height: i32,
    density: f64,
) -> ViewerNoticePlace {
    ViewerNoticePlace {
        top: top_bar_height.saturating_add(px(NOTICE_GAP_DP, density)),
        max_width: px(NOTICE_MAX_WIDTH_DP, density).min(
            stage_width
                .saturating_sub(px(NOTICE_SIDE_MARGINS_DP, density))
                .max(0),
        ),
    }
}

/// One feed's availability, by its host name.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewerFeedAvailability {
    pub name: String,
    pub available: bool,
}

/// What the brief notices have seen: the last pair status, each feed's
/// availability, and an announcement held first while it shows.
#[export]
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ViewerNoticesState {
    pub status: Option<String>,
    pub observed: bool,
    pub feeds: Vec<ViewerFeedAvailability>,
    pub held: Option<ViewerHeldNotice>,
}

/// An owner announcement (such as "Now using Tokyo 2") and when it showed.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewerHeldNotice {
    pub message: String,
    pub at_ms: i64,
}

/// Something the notices observe. `status` is the pair's status text, which
/// the host words.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ViewerNoticesEvent {
    /// An announcement shows now and stays first while it is shown.
    Hold {
        message: String,
        now_ms: i64,
    },
    /// The pair's status and each feed's availability.
    Observe {
        status: Option<String>,
        feeds: Vec<ViewerFeedAvailability>,
        now_ms: Option<i64>,
    },
    Reset,
}

/// A notice line.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ViewerNoticeLine {
    /// The host's own text: an announcement or the pair's status.
    Host { text: String },
    /// "{name} ready"
    FeedReady { name: String },
    /// "{name} unavailable"
    FeedUnavailable { name: String },
}

/// A brief notice's lines, in order.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewerNotice {
    pub lines: Vec<ViewerNoticeLine>,
}

/// The notices' new state and the notice to show, if any.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewerNoticesUpdate {
    pub state: ViewerNoticesState,
    pub notice: Option<ViewerNotice>,
}

/// Full status lives in the Status panel. A change shows as a brief notice
/// over the video: a new pair status, or a feed becoming unavailable or
/// ready. The first observation is the opening state, not a change. Changes
/// while an announcement shows join it after it rather than replacing it.
#[export]
pub fn viewer_notices_next(
    state: Option<ViewerNoticesState>,
    event: ViewerNoticesEvent,
) -> ViewerNoticesUpdate {
    let mut state = state.unwrap_or_default();
    let notice = match event {
        ViewerNoticesEvent::Hold { message, now_ms } => {
            state.held = Some(ViewerHeldNotice {
                message: message.clone(),
                at_ms: now_ms,
            });
            Some(ViewerNotice {
                lines: vec![ViewerNoticeLine::Host { text: message }],
            })
        }
        ViewerNoticesEvent::Reset => {
            state = ViewerNoticesState::default();
            None
        }
        ViewerNoticesEvent::Observe {
            status,
            feeds,
            now_ms,
        } => observe(&mut state, status, feeds, now_ms),
    };
    ViewerNoticesUpdate { state, notice }
}

fn observe(
    state: &mut ViewerNoticesState,
    status: Option<String>,
    feeds: Vec<ViewerFeedAvailability>,
    now_ms: Option<i64>,
) -> Option<ViewerNotice> {
    let mut lines = Vec::new();
    for feed in feeds {
        let before = match state.feeds.iter_mut().find(|known| known.name == feed.name) {
            Some(known) => Some(std::mem::replace(&mut known.available, feed.available)),
            None => {
                state.feeds.push(feed.clone());
                None
            }
        };
        if before.is_some_and(|before| before != feed.available) {
            lines.push(if feed.available {
                ViewerNoticeLine::FeedReady { name: feed.name }
            } else {
                ViewerNoticeLine::FeedUnavailable { name: feed.name }
            });
        }
    }
    if let Some(text) = status
        .map(|text| text.trim().to_owned())
        .filter(|text| !text.is_empty())
    {
        if state.observed && state.status.as_deref() != Some(text.as_str()) {
            lines.push(ViewerNoticeLine::Host { text: text.clone() });
        }
        state.status = Some(text);
        state.observed = true;
    }
    if lines.is_empty() {
        return None;
    }
    let announcement = state.held.as_ref().and_then(|held| {
        now_ms
            .and_then(|now| now.checked_sub(held.at_ms))
            .filter(|elapsed| (0..NOTICE_SHOWN_MS).contains(elapsed))
            .map(|_| ViewerNoticeLine::Host {
                text: held.message.clone(),
            })
    });
    // Lines repeat by their words, as Android's distinct strings.
    let mut notice: Vec<ViewerNoticeLine> = Vec::new();
    for line in announcement.into_iter().chain(lines) {
        let words = viewer_notice_line_text(&line);
        if !notice
            .iter()
            .any(|kept| viewer_notice_line_text(kept) == words)
        {
            notice.push(line);
        }
    }
    Some(ViewerNotice { lines: notice })
}

const SCRUB_PREVIEW_MAX_DP: i32 = 192;
const SCRUB_PREVIEW_EDGE_DP: i32 = 8;
const SCRUB_PREVIEW_GAP_DP: i32 = 4;

/// The scrub preview's size (#673): 16:9, 192 dp wide, or a third of the
/// viewer's `width` on a narrow one, plus its padding on both sides
/// (`horizontal_padding` and `vertical_padding`, each the sum of both).
#[export]
pub fn scrub_preview_size(
    width: i32,
    density: f64,
    horizontal_padding: i32,
    vertical_padding: i32,
) -> ViewerRect {
    let image = px(SCRUB_PREVIEW_MAX_DP, density).min(width / 3);
    ViewerRect {
        left: 0,
        top: 0,
        width: image + horizontal_padding,
        height: image * 9 / 16 + vertical_padding,
    }
}

/// Where the scrub preview of `size` sits: above the scrub bar's position
/// row (whose top is `row_top`), centred on the pending position
/// (`thumb_x`) and kept 8 dp inside the bottom bar `bar`.
#[export]
pub fn scrub_preview_place(
    size: ViewerRect,
    bar: ViewerRect,
    row_top: i32,
    thumb_x: i32,
    density: f64,
) -> ViewerRect {
    let edge = px(SCRUB_PREVIEW_EDGE_DP, density);
    let min_x = bar.left + edge;
    let max_x = (bar.left + bar.width - edge - size.width).max(min_x);
    ViewerRect {
        left: (thumb_x - size.width / 2).clamp(min_x, max_x),
        top: (row_top - size.height - px(SCRUB_PREVIEW_GAP_DP, density)).max(0),
        width: size.width,
        height: size.height,
    }
}
