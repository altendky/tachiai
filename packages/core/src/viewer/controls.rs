//! What the viewer's controls show (#1304): whether each is visible and
//! enabled, its label and its state for accessibility. Ported from Android's
//! `NativePairViewer` (`refresh`, `refreshTimingStep`, `showMore`), whose
//! rules are the shared rule.
//!
//! The host passes what it observes and renders what is returned. Focus,
//! views and the platform-only items (a television's floating feed menus,
//! Android's setup item and Translate text in video) stay native, as do the
//! controls' accessibility names, which the host words with its feed labels.

use crate::{FeedSide, Text, export, viewer_transport_mode, viewer_transport_offer};

/// One feed as the controls see it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewerControlsFeed {
    /// The feed is attached to the transport: prepared and not failed,
    /// waiting or replaced (`viewer_transport_mode`'s ready feed).
    pub ready: bool,
    /// The feed's label as the host shows it in Back to live (host text).
    pub label: String,
    /// The feed is marked (Mark).
    pub marked: bool,
    /// Its own Back to live in ⋯ More is offered: the feed is live and can
    /// move to its live point.
    pub back_to_live_shown: bool,
    /// That Back to live can run now.
    pub back_to_live_enabled: bool,
}

/// What the host observes for the controls.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewerControlsInput {
    /// The viewer shows a pair of feeds, not one.
    pub paired: bool,
    pub a: ViewerControlsFeed,
    pub b: ViewerControlsFeed,
    /// Play is requested for the attached feeds. Android keeps the requested
    /// state it showed through a pair skip's hold.
    pub requested_playing: bool,
    /// Playback is busy: a Timing adjustment, Mark, a pair skip or a building
    /// delay holds the pair, or the pair offset session is busy (Android's
    /// `playbackBusy`).
    pub busy: bool,
    /// The pair holds, or refuses, a Timing step or Mark of its own (Android's
    /// pair `busy`; the web's pair also during a quality save).
    pub pair_busy: bool,
    /// This viewer's pair skip holds both feeds.
    pub skip_hold: bool,
    /// The feed a building delay holds behind (#618), while one builds.
    pub delay_building: Option<FeedSide>,
    /// Mark can mark a feed now (`event_marks_apply`'s `canMark`).
    pub can_mark: bool,
    /// The layout is landscape.
    pub landscape: bool,
    /// A television, which has no layout toggle.
    pub television: bool,
    /// Start over has a feed to move.
    pub start_over: bool,
    /// The Quality panel has a feed to show.
    pub quality: bool,
}

/// A control: whether it is shown and enabled, its label and its state.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewerControl {
    pub visible: bool,
    pub enabled: bool,
    pub label: Text,
    /// Its state for accessibility (Android's state description), if any.
    pub state: Option<Text>,
}

/// One feed's Advance steps in the Timing panel. A busy step stays enabled
/// and focusable but dimmed (#617), and the host ignores its presses.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewerTimingSteps {
    pub enabled: bool,
    /// Shown dimmed: an adjustment is in progress.
    pub dimmed: bool,
    /// "Adjustment in progress", or while a delay builds whether the steps
    /// add to or reduce it (#618).
    pub state: Option<Text>,
}

/// What each control shows. ⋯ More lists its items in this order: Start
/// over, Playback status, Quality, the layout toggle, Swap primary feed,
/// each feed's Back to live, then Stop.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewerControls {
    pub play: ViewerControl,
    /// Play/Pause pauses when pressed (else it plays): while play is
    /// requested or playback is busy, also during a pair skip's hold, whose
    /// label keeps the requested state.
    pub play_pauses: bool,
    pub advance_a: ViewerTimingSteps,
    pub advance_b: ViewerTimingSteps,
    pub mark_a: ViewerControl,
    pub mark_b: ViewerControl,
    pub start_over: ViewerControl,
    pub playback_status: ViewerControl,
    pub quality: ViewerControl,
    pub layout: ViewerControl,
    pub swap: ViewerControl,
    pub back_to_live_a: ViewerControl,
    pub back_to_live_b: ViewerControl,
    pub stop: ViewerControl,
}

/// The English of the controls' labels and states (`text/controls.rs`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ControlWords<'a> {
    Play,
    Pause,
    Mark,
    Marked,
    EventMarked,
    EventNotMarked,
    AdjustmentInProgress,
    AddsToDelay,
    ReducesDelay,
    StartOver,
    PlaybackStatus,
    Quality,
    Layout { paired: bool, landscape: bool },
    Swap,
    BackToLive { paired: bool, label: &'a str },
    Stop { paired: bool },
}

fn control(visible: bool, enabled: bool, label: ControlWords) -> ViewerControl {
    ViewerControl {
        visible,
        enabled,
        label: crate::text::control_text(label),
        state: None,
    }
}

/// Timing's Advance steps, smallest first; each feed's row offers each one
/// (`ViewerLine::TimingStep` words them).
#[export]
pub fn viewer_timing_steps_ms() -> Vec<i64> {
    vec![100, 250, 500, 1_000, 5_000]
}

/// What the viewer's controls show.
#[export]
pub fn viewer_controls(input: ViewerControlsInput) -> ViewerControls {
    let paired = input.paired;
    let any_ready = input.a.ready || input.b.ready;
    // Timing's steps and Mark need a pair with both feeds ready (UX-027).
    let timing =
        viewer_transport_offer(viewer_transport_mode(paired, input.a.ready, input.b.ready)).timing;
    // A building delay's steps adjust it, so they are not shown as busy.
    let steps_busy = input.delay_building.is_none() && (input.pair_busy || input.busy);
    // Advance A holds B further behind; Advance B holds A further behind.
    let steps = |behind: FeedSide| ViewerTimingSteps {
        enabled: timing,
        dimmed: timing && steps_busy,
        state: timing
            .then(|| match input.delay_building {
                Some(side) if side == behind => Some(ControlWords::AddsToDelay),
                Some(_) => Some(ControlWords::ReducesDelay),
                None => steps_busy.then_some(ControlWords::AdjustmentInProgress),
            })
            .flatten()
            .map(crate::text::control_text),
    };
    let mark = |feed: &ViewerControlsFeed| ViewerControl {
        state: Some(crate::text::control_text(if feed.marked {
            ControlWords::EventMarked
        } else {
            ControlWords::EventNotMarked
        })),
        ..control(
            true,
            timing && !input.pair_busy && !input.busy && (feed.marked || input.can_mark),
            if feed.marked {
                ControlWords::Marked
            } else {
                ControlWords::Mark
            },
        )
    };
    let back_to_live = |feed: &ViewerControlsFeed| {
        control(
            feed.back_to_live_shown,
            feed.back_to_live_shown && feed.back_to_live_enabled,
            ControlWords::BackToLive {
                paired,
                label: &feed.label,
            },
        )
    };
    // A pair skip's hold keeps the requested state shown, so the label
    // neither flickers nor reveals the overlay for a hidden skip.
    let shows_pause = input.requested_playing || input.busy && !input.skip_hold;
    ViewerControls {
        play: control(
            true,
            any_ready,
            if shows_pause {
                ControlWords::Pause
            } else {
                ControlWords::Play
            },
        ),
        play_pauses: input.requested_playing || input.busy,
        advance_a: steps(FeedSide::B),
        advance_b: steps(FeedSide::A),
        mark_a: mark(&input.a),
        mark_b: mark(&input.b),
        start_over: control(input.start_over, !input.busy, ControlWords::StartOver),
        playback_status: control(true, true, ControlWords::PlaybackStatus),
        quality: control(true, input.quality, ControlWords::Quality),
        layout: control(
            !input.television,
            true,
            ControlWords::Layout {
                paired,
                landscape: input.landscape,
            },
        ),
        swap: control(paired, true, ControlWords::Swap),
        back_to_live_a: back_to_live(&input.a),
        back_to_live_b: back_to_live(&input.b),
        stop: control(true, true, ControlWords::Stop { paired }),
    }
}

/// What is open over the viewer, for Back.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewerBackInput {
    /// ⋯ More or a television's floating feed menu.
    pub menu: bool,
    /// A scrub is pending.
    pub scrubbing: bool,
    /// A panel is open.
    pub panel: bool,
    /// The controls are shown.
    pub controls: bool,
}

/// What Back closes in the viewer.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewerBackStep {
    CloseMenu,
    /// Abandons the pending scrub without moving the feeds.
    CancelScrub,
    ClosePanel,
    HideControls,
    /// Nothing is open: Back leaves the viewer (`viewer_back_action`).
    Leave,
}

/// What Back closes in the viewer (#617, #1376): "Stop playback?" handles
/// its own Back, then the menu, a pending scrub, the panel and the controls,
/// in that order.
#[export]
pub fn viewer_back_step(input: ViewerBackInput) -> ViewerBackStep {
    if input.menu {
        ViewerBackStep::CloseMenu
    } else if input.scrubbing {
        ViewerBackStep::CancelScrub
    } else if input.panel {
        ViewerBackStep::ClosePanel
    } else if input.controls {
        ViewerBackStep::HideControls
    } else {
        ViewerBackStep::Leave
    }
}

/// What Back does from Watch until playback stops.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewerBackAction {
    /// The viewer closed one of its own layers.
    Handled,
    /// Ask "Stop playback?".
    ConfirmStop,
    /// Stop without asking.
    Stop,
    /// Leave the app.
    Finish,
}

/// System Back from Watch until playback stops (#617, #772). The open viewer
/// unwinds its own layers first (`viewer_back_step`). Then Back asks "Stop
/// playback?", also while Watch is still checking provider connections and no
/// viewer exists yet, so Back never leaves during startup. The preparation
/// page the viewer's Status opens (`viewer_shown` false) stops without
/// asking. Only the idle picker leaves the app.
#[export]
pub fn viewer_back_action(
    viewer_handled: bool,
    viewer_open: bool,
    viewer_shown: bool,
    starting: bool,
) -> ViewerBackAction {
    if viewer_handled {
        ViewerBackAction::Handled
    } else if viewer_open && !viewer_shown {
        ViewerBackAction::Stop
    } else if viewer_open || starting {
        ViewerBackAction::ConfirmStop
    } else {
        ViewerBackAction::Finish
    }
}

/// The viewer's interaction timings and distances (#1376), Android's.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewerInteraction {
    /// The controls hide after this long without a press while playing.
    pub controls_hide_ms: i64,
    /// A mix nudge held this long starts repeating. Android uses its
    /// system long-press timeout instead.
    pub nudge_hold_ms: i64,
    /// A held mix nudge repeats this often.
    pub nudge_repeat_ms: i64,
    /// A second tap within this long is a double tap. Android uses its
    /// system double-tap timeout, which is this by default.
    pub double_tap_ms: i64,
    /// A press on the floating feed that moves this far (dp, or CSS
    /// pixels) drags it instead of tapping. Android uses its system touch
    /// slop, which is this by default.
    pub drag_slop_dp: i64,
}

/// The viewer's interaction timings and distances.
#[export]
pub fn viewer_interaction() -> ViewerInteraction {
    ViewerInteraction {
        controls_hide_ms: 4_000,
        nudge_hold_ms: 500,
        nudge_repeat_ms: 150,
        double_tap_ms: 300,
        drag_slop_dp: 8,
    }
}

/// What decides whether the shown controls hide by themselves.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewerAutoHideInput {
    /// The controls are shown.
    pub shown: bool,
    /// A panel is open over them, or on the web the ⋯ menu or "Stop
    /// playback?" (Android's are their own windows, which hold the timer
    /// while they are open).
    pub covered: bool,
    /// Play is requested.
    pub playing: bool,
    /// A control has keyboard or remote focus, or waits to get it back.
    pub focus_held: bool,
    /// A scrub is pending.
    pub scrubbing: bool,
}

/// Whether the controls hide once `controls_hide_ms` passes without a press:
/// only while playing, with nothing open over them, no focused control and
/// no pending scrub.
#[export]
pub fn viewer_controls_auto_hide(input: ViewerAutoHideInput) -> bool {
    input.shown && !input.covered && input.playing && !input.focus_held && !input.scrubbing
}
