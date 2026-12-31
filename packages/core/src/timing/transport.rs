//! Replay and live transport (#655 part 1, #660): skip steps, the position
//! row, remote keys, phone taps and skip/Live refusals as structured data.

use super::{FeedSide, PairSkipPlan, SeekOutcome};
use crate::export;

/// On-screen, remote and gesture skips.
pub const SKIP_SHORT_MS: i64 = 10_000;
/// The on-screen long skip.
pub const SKIP_LONG_MS: i64 = 60_000;
/// A scrub with no further change commits after this idle time.
pub const SCRUB_COMMIT_IDLE_MS: i64 = 1_000;
/// A scrub key held this long switches to large steps.
pub const SCRUB_ACCELERATE_AFTER_MS: i64 = 500;
/// A live feed this close behind its live point reads as live (#660).
pub const LIVE_EDGE_MS: i64 = 3_000;

/// A playback time split for display: `h:mm:ss` when `with_hours`, else
/// `m:ss` (`hours` is then 0).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PlaybackClock {
    pub hours: i64,
    pub minutes: i64,
    pub seconds: i64,
    pub with_hours: bool,
}

/// A playback time in whole seconds; negative values show 0. Hours show
/// when the total is an hour or more, or the time itself reaches an hour.
#[export]
pub fn playback_clock(ms: i64, total_ms: i64) -> PlaybackClock {
    let seconds = ms.max(0) / 1_000;
    let hours = seconds / 3_600;
    PlaybackClock {
        hours,
        minutes: seconds / 60 % 60,
        seconds: seconds % 60,
        with_hours: total_ms >= 3_600_000 || hours > 0,
    }
}

/// The position row's time. On a replay the scrub bar spans 0 to the
/// duration; on a live feed it spans the oldest point to the live point, and
/// the position reads as the distance behind live, or as live within
/// [`LIVE_EDGE_MS`] of it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportPosition {
    /// "2:14:05 / 4:45:00"; spoken "2:14:05 of 4:45:00".
    Replay { position_ms: i64, span_ms: i64 },
    /// "−1:35"; spoken "1:35 behind live".
    BehindLive { behind_ms: i64 },
    /// "LIVE"; spoken "Live".
    Live,
}

/// The position row for a position within its span (the live point on a live feed).
#[export]
pub fn transport_position(position_ms: i64, span_ms: i64, live: bool) -> TransportPosition {
    if !live {
        return TransportPosition::Replay {
            position_ms,
            span_ms,
        };
    }
    behind_live_position(span_ms.wrapping_sub(position_ms))
}

/// A live feed's distance behind its live point, as the position row shows it.
#[export]
pub fn behind_live_position(behind_ms: i64) -> TransportPosition {
    if behind_ms <= LIVE_EDGE_MS {
        TransportPosition::Live
    } else {
        TransportPosition::BehindLive { behind_ms }
    }
}

/// A skip amount: "+10 s", "−1 min", "+1 min 30 s".
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SkipAmount {
    pub backward: bool,
    pub minutes: i64,
    pub seconds: i64,
}

/// A skip delta in whole minutes and seconds.
#[export]
pub fn skip_amount(delta_ms: i64) -> SkipAmount {
    let magnitude = if delta_ms == i64::MIN {
        i64::MAX
    } else {
        delta_ms.abs()
    };
    let seconds = magnitude / 1_000;
    SkipAmount {
        backward: delta_ms < 0,
        minutes: seconds / 60,
        seconds: seconds % 60,
    }
}

/// A remote key, normalized by the host.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteKey {
    Left,
    Right,
    /// Select, Enter or the gamepad's confirm button.
    Select,
    Other,
}

/// What a remote key does while the overlay is hidden.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HiddenKeyAction {
    SkipBack,
    SkipForward,
    /// Reveal the overlay on the last focused control.
    Reveal,
    /// Reveal the overlay focused on Play/Pause.
    RevealOnPlay,
}

/// While skipping is available, Left/Right skip 10 s and leave the overlay
/// hidden; otherwise they reveal it. Select reveals it on Play/Pause; other
/// keys reveal the last focused control.
#[export]
pub fn viewer_hidden_key(key: RemoteKey, skippable: bool) -> HiddenKeyAction {
    match key {
        RemoteKey::Left if skippable => HiddenKeyAction::SkipBack,
        RemoteKey::Right if skippable => HiddenKeyAction::SkipForward,
        RemoteKey::Select => HiddenKeyAction::RevealOnPlay,
        _ => HiddenKeyAction::Reveal,
    }
}

/// A media transport key, normalized by the host.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaKey {
    FastForward,
    Rewind,
    Other,
}

/// Fast-forward and rewind skip 10 s; other keys are not skips.
#[export]
pub fn viewer_media_skip_ms(key: MediaKey) -> Option<i64> {
    match key {
        MediaKey::FastForward => Some(SKIP_SHORT_MS),
        MediaKey::Rewind => Some(-SKIP_SHORT_MS),
        MediaKey::Other => None,
    }
}

/// A command from the system's media controls or a media key, normalized
/// by the host: Android TV's media session, or Apple's remote commands
/// (#2043).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaCommand {
    Play,
    Pause,
    /// Play/Pause, or a headset's button.
    TogglePlayPause,
    FastForward,
    Rewind,
}

/// What a media command does. Each acts on both feeds of a pair, as the
/// viewer's own controls do.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaCommandAction {
    /// Play the pair, as the viewer's Play does.
    Play,
    /// Pause the pair, as the viewer's Pause does.
    Pause,
    /// The viewer's own skip: both feeds together by `delta_ms`, flashing
    /// the position while the controls are hidden.
    Skip { delta_ms: i64 },
}

/// A media command, while playback is `admitted` (Android TV's
/// `ForegroundPairMediaSession`): Play and Pause play and pause the pair;
/// Play/Pause pauses while play is wanted or requested and plays
/// otherwise; fast-forward and rewind skip 10 s (`viewer_media_skip_ms`).
/// Nothing while playback is not admitted.
#[export]
pub fn viewer_media_command(
    command: MediaCommand,
    admitted: bool,
    desired_playing: bool,
    playing_requested: bool,
) -> Option<MediaCommandAction> {
    if !admitted {
        return None;
    }
    let skip =
        |key| viewer_media_skip_ms(key).map(|delta_ms| MediaCommandAction::Skip { delta_ms });
    match command {
        MediaCommand::Play => Some(MediaCommandAction::Play),
        MediaCommand::Pause => Some(MediaCommandAction::Pause),
        MediaCommand::TogglePlayPause if desired_playing || playing_requested => {
            Some(MediaCommandAction::Pause)
        }
        MediaCommand::TogglePlayPause => Some(MediaCommandAction::Play),
        MediaCommand::FastForward => skip(MediaKey::FastForward),
        MediaCommand::Rewind => skip(MediaKey::Rewind),
    }
}

/// What the system's media controls are told of the pair. A pair has no
/// shared timeline, so they are told no position, duration or title.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaSessionState {
    Playing,
    Buffering,
    Paused,
}

/// Playing while either feed plays; buffering while play is wanted and
/// requested; otherwise paused (Android TV's `publishPairTransport`).
#[export]
pub fn viewer_media_state(
    playing: bool,
    desired_playing: bool,
    playing_requested: bool,
) -> MediaSessionState {
    if playing {
        MediaSessionState::Playing
    } else if desired_playing && playing_requested {
        MediaSessionState::Buffering
    } else {
        MediaSessionState::Paused
    }
}

/// Left/Right on the scrub bar step by 1% of the duration (at least 10 s);
/// after holding for half a second, by 5%. The host clamps to the bar.
#[export]
pub fn viewer_scrub_step_ms(held_ms: i64, duration_ms: i64) -> i64 {
    let duration = duration_ms.max(0);
    let base = SKIP_SHORT_MS.max(duration / 100);
    if held_ms >= SCRUB_ACCELERATE_AFTER_MS {
        base.max(duration / 20)
    } else {
        base
    }
}

/// A screen reader's step on the scrub bar, as TalkBack's on Android's
/// `SeekBar`: a twentieth of the bar in whole seconds, at least one.
#[export]
pub fn viewer_scrub_assistive_step_ms(duration_ms: i64) -> i64 {
    let seconds = (duration_ms / 1_000).max(1);
    ((seconds + 10) / 20).max(1) * 1_000
}

/// What a phone video tap does.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewerTap {
    /// Show or hide the overlay now.
    ToggleNow,
    /// Toggle once the double-tap interval passes without another tap.
    DeferToggle,
    SkipBack,
    SkipForward,
}

/// The tap gesture's memory; start with no taps and the platform's
/// double-tap interval as `window_ms`.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ViewerTapState {
    pub window_ms: i64,
    pub pending_tap_ms: Option<i64>,
    pub last_skip_ms: Option<i64>,
}

/// Something that happened to the tap gesture.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ViewerTapEvent {
    /// A tap; `left_half` is on the left half of the video.
    Tap {
        now_ms: i64,
        left_half: bool,
        skippable: bool,
    },
    /// The deferred single tap ran: the next tap starts a new gesture.
    DeferredDone,
    Reset,
}

/// The new tap state and, for each tap, what it does.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ViewerTapUpdate {
    pub state: ViewerTapState,
    pub outcomes: Vec<Option<ViewerTap>>,
}

/// Phone video taps: one tap shows or hides the overlay; a double tap on the
/// left or right half skips 10 s back or forward, and each further tap in the
/// same quick run skips again. While skipping is available a single tap
/// waits one double-tap interval; otherwise it acts at once.
#[export]
pub fn viewer_tap_apply(state: ViewerTapState, events: Vec<ViewerTapEvent>) -> ViewerTapUpdate {
    let mut state = state;
    let within = |now: i64, at: Option<i64>, window: i64| {
        at.is_some_and(|at| (0..=window).contains(&now.wrapping_sub(at)))
    };
    let outcomes = events
        .into_iter()
        .map(|event| match event {
            ViewerTapEvent::Tap {
                now_ms,
                left_half,
                skippable,
            } => {
                if !skippable {
                    state.pending_tap_ms = None;
                    state.last_skip_ms = None;
                    return Some(ViewerTap::ToggleNow);
                }
                if within(now_ms, state.pending_tap_ms, state.window_ms)
                    || within(now_ms, state.last_skip_ms, state.window_ms)
                {
                    state.pending_tap_ms = None;
                    state.last_skip_ms = Some(now_ms);
                    return Some(if left_half {
                        ViewerTap::SkipBack
                    } else {
                        ViewerTap::SkipForward
                    });
                }
                state.pending_tap_ms = Some(now_ms);
                state.last_skip_ms = None;
                Some(ViewerTap::DeferToggle)
            }
            ViewerTapEvent::DeferredDone => {
                state.pending_tap_ms = None;
                None
            }
            ViewerTapEvent::Reset => {
                state.pending_tap_ms = None;
                state.last_skip_ms = None;
                None
            }
        })
        .collect();
    ViewerTapUpdate { state, outcomes }
}

/// Why a skip, Live or Start over moved nothing. `feed` names the feed of a
/// pair responsible; without it the text speaks of the feed or the view.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SkipRefusal {
    /// "<feed> is live; neither feed moved." / "Already live."
    Live { feed: Option<FeedSide> },
    /// "<feed> is at its end; neither feed moved." / "At the end."
    AtEnd { feed: Option<FeedSide> },
    /// "<feed> is at its start; neither feed moved." / "At the start."
    AtStart { feed: Option<FeedSide> },
    /// "Skipping waits for <feed>'s advertisement; neither feed moved." /
    /// "Skipping waits for the advertisement to finish."
    Advertisement { feed: Option<FeedSide> },
    /// "<feed> can't skip, so neither feed moved." / "This feed can't skip."
    CannotSkip { feed: Option<FeedSide> },
    /// A feed outside its window (#660). For Live (`back_to_live`): "<feed>
    /// is outside its window; use Back to live <feed> in ⋯ More." / "The feed
    /// is outside its window; use Back to live in ⋯ More." Otherwise: "<feed>
    /// is outside its window; neither feed moved. Live brings it back." /
    /// "The feed is outside its window. Live brings it back."
    OutsideWindow {
        feed: Option<FeedSide>,
        back_to_live: bool,
    },
    /// "Skipping waits for <feed>; neither feed moved." / "Skipping is
    /// unavailable right now."
    Unavailable { feed: Option<FeedSide> },
}

/// A brief notice when a skip moves nothing, naming the feed of a pair that
/// prevented it; `None` for a move (the position row shows it) and for a
/// no-change no feed limited. `live`: the refusal is for Live, whose last
/// resort is each feed's own Back to live in More.
#[export]
pub fn skip_refusal(
    plan: PairSkipPlan,
    forward: bool,
    pair: bool,
    live: bool,
) -> Option<SkipRefusal> {
    let blocked = plan.blocked_by.filter(|_| pair);
    let limited = plan.limited_by.filter(|_| pair);
    Some(match plan.outcome {
        SeekOutcome::Requested | SeekOutcome::Clamped => return None,
        SeekOutcome::NoChange => {
            if plan.limited_at_live {
                SkipRefusal::Live { feed: limited }
            } else if limited.is_some() || plan.limited_by.is_some() {
                if forward {
                    SkipRefusal::AtEnd { feed: limited }
                } else {
                    SkipRefusal::AtStart { feed: limited }
                }
            } else {
                return None;
            }
        }
        SeekOutcome::AdBlocked => SkipRefusal::Advertisement { feed: blocked },
        SeekOutcome::Unsupported => SkipRefusal::CannotSkip { feed: blocked },
        SeekOutcome::OutsideWindow => SkipRefusal::OutsideWindow {
            feed: blocked,
            back_to_live: live,
        },
        SeekOutcome::Unavailable => SkipRefusal::Unavailable { feed: blocked },
    })
}

/// Which feeds were outside their windows when Live moved.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutsideFeeds {
    /// "A feed was outside its window"
    Unnamed,
    /// "<side> was outside its window"
    Side { side: FeedSide },
    /// "Both feeds were outside their windows"
    Both,
}

/// Live's notice when it brought a feed back from outside its window (#660).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LiveNotice {
    /// "<outside>, so each feed returned to live; the offset was not kept."
    EachReturned { outside: OutsideFeeds },
    /// "<outside>; both feeds moved forward to live together, keeping the offset."
    MovedTogether { outside: OutsideFeeds },
    /// "The feed was outside its window; it returned to live."
    FeedReturned,
}

/// Live's notice: whether the pair kept its offset when a feed came back from
/// outside its window. `None` for an ordinary move to live.
#[export]
pub fn live_notice(plan: PairSkipPlan, pair: bool) -> Option<LiveNotice> {
    if !matches!(plan.outcome, SeekOutcome::Requested | SeekOutcome::Clamped) {
        return None;
    }
    let outside: Vec<FeedSide> = plan
        .targets
        .iter()
        .filter(|target| target.from_ms < 0)
        .map(|target| target.side)
        .collect();
    let subject = match outside.as_slice() {
        [] => OutsideFeeds::Unnamed,
        [side] => OutsideFeeds::Side { side: *side },
        _ => OutsideFeeds::Both,
    };
    if pair && !plan.keeps_offset {
        return Some(LiveNotice::EachReturned { outside: subject });
    }
    if outside.is_empty() {
        return None;
    }
    Some(if pair {
        LiveNotice::MovedTogether { outside: subject }
    } else {
        LiveNotice::FeedReturned
    })
}
