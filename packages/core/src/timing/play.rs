//! Play's checks (#1377), Android's `NativeMixedPair.play` and
//! `PrototypePlaybackController.play`: every feed the transport controls must
//! be ready; a live feed paused past its oldest recorded point resumes there;
//! one still outside its window fails as `LIVE_WINDOW_EXPIRED`.
//!
//! [`play_next`] runs the whole command as a sans-IO step machine (#1558):
//! the host reads, checks, seeks and plays its feeds and reports what its
//! players did; the order, the checks and each result's words are here.

use super::{
    FeedSample, FeedSide, OldestResumePlan, SeekOutcome, distinct, listed_sides,
    oldest_resume_notice, oldest_resume_plan, outside_live_window,
};
use crate::{
    ViewerStatus, ViewerStatusScope, ViewerTransportMode, export, viewer_transport_offer,
    viewer_transport_playing,
};

/// What Play does with the feeds the transport controls.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlayPlan {
    /// No feed to play (`NoPlayableFeeds`).
    NoFeeds,
    /// A feed can't be read, isn't ready or is in an advertisement
    /// (`NotReadyForPlay`); nothing changes.
    NotReady,
    /// Seek each target, exactly, then play every feed. A refused seek
    /// refuses the Play (`OldestResumeRefused`); afterwards Play reports
    /// `OldestResumed`.
    ResumeOldest { plan: OldestResumePlan },
    /// These live feeds are outside their windows in a way the oldest-point
    /// resume can't repair: they fail as `LIVE_WINDOW_EXPIRED` (or the view
    /// holds with `PlayStaleLive`), and any other feed plays on.
    Stale { sides: Vec<FeedSide> },
    /// Play every feed.
    Play,
}

/// Play's plan for the feeds its transport controls, in A, B order.
/// `check_live_window` is the live window check; only a pair formed outside
/// the viewer (a diagnostic) skips it.
#[export]
pub fn play_plan(feeds: Vec<FeedSample>, check_live_window: bool) -> PlayPlan {
    let feeds = distinct(&feeds);
    if feeds.is_empty() {
        return PlayPlan::NoFeeds;
    }
    if feeds.iter().any(|feed| {
        feed.sample
            .is_none_or(|sample| !sample.ready || sample.playing_ad)
    }) {
        return PlayPlan::NotReady;
    }
    if !check_live_window {
        return PlayPlan::Play;
    }
    let stale: Vec<FeedSide> = FeedSide::BOTH
        .into_iter()
        .filter(|side| {
            feeds
                .iter()
                .any(|feed| feed.side == *side && feed.sample.is_some_and(outside_live_window))
        })
        .collect();
    if stale.is_empty() {
        return PlayPlan::Play;
    }
    match oldest_resume_plan(feeds) {
        Some(plan) => PlayPlan::ResumeOldest { plan },
        None => PlayPlan::Stale { sides: stale },
    }
}

// --- Play's steps (#1558) --------------------------------------------------

/// Where a Play is.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlayStep {
    /// Cancelling the transaction that holds the feeds.
    Canceling,
    /// Reading the feeds for the plan.
    Reading,
    /// Checking the feeds before seeking them to their oldest points.
    ResumeAdmitting,
    /// Seeking a feed to its oldest recorded point.
    Resuming,
    /// Checking a stale feed before it is retired.
    IsolateAdmitting,
    /// Retiring a stale feed.
    Isolating,
    /// Waiting for audio focus.
    Focusing,
    /// Checking the feeds again with focus held.
    PlayAdmitting,
    /// The feeds were asked to play.
    Playing,
    /// Pausing after a refusal.
    Pausing,
    /// Over.
    Done,
}

/// Why a Play pauses.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlayRefusal {
    /// Not admitted when it began, or a stale feed could not be retired:
    /// the pause's own status stands.
    Paused,
    /// A seek to a feed's oldest recorded point was refused.
    OldestResume,
    /// A live feed is outside its window, and nothing retires it.
    StaleLive,
    /// Audio focus or the admission with it held was denied.
    Denied,
    /// A player refused to play.
    Refused,
}

/// A Play's memory between steps.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlayState {
    pub mode: ViewerTransportMode,
    pub check_live_window: bool,
    /// The owner retires stale live feeds, and any other feed plays on.
    pub isolates: bool,
    /// The feeds the transport controls, as read.
    pub sides: Vec<FeedSide>,
    /// The oldest-point resume being made or made.
    pub resumed: Option<OldestResumePlan>,
    /// The live feeds outside their windows, being retired in turn.
    pub stale: Vec<FeedSide>,
    /// How many of the resume's seeks or of the stale feeds are done.
    pub done: i64,
    pub refusal: Option<PlayRefusal>,
    pub step: PlayStep,
}

/// What the host reports.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlayEvent {
    /// Play for the transport's feeds. `mode`: its controller now
    /// (`viewer_transport_mode`). `admitted`: playback is allowed and every
    /// feed is admitted. `busy`: a held transaction or building delay owns
    /// the feeds; Play cancels it first. `check_live_window`: the live
    /// window check; only a pair formed outside the viewer (a diagnostic)
    /// skips it. `isolates`: the owner retires a stale live feed; otherwise
    /// the view holds.
    Start {
        mode: ViewerTransportMode,
        admitted: bool,
        busy: bool,
        check_live_window: bool,
        isolates: bool,
    },
    /// The reply to `CancelPending`: whether every feed was paused.
    Canceled { held: bool },
    /// The reply to `Read`: every feed the transport controls, in A, B
    /// order, a feed that can't be read as no sample.
    Read { feeds: Vec<FeedSample> },
    /// The reply to `Admit`. `current`: this Play still owns the transport;
    /// otherwise it ends silently where a newer command took over.
    Admitted { current: bool, admitted: bool },
    /// The player's reply to the last `Seek`, then the check as for
    /// `Admitted`. A single feed has only its player's reply to report.
    Sought {
        outcome: SeekOutcome,
        target_ms: Option<i64>,
        current: bool,
        admitted: bool,
    },
    /// The reply to `Isolate`: whether the feed was retired while playback
    /// stayed allowed and the other feeds were left alone, and whether any
    /// feed is left.
    Isolated { isolated: bool, remaining: bool },
    /// The reply to `Focus`. A host without audio focus reports it granted.
    Focused { granted: bool },
    /// The reply to `Play`: whether every feed accepted.
    Played { accepted: bool },
    /// The reply to `Pause`: whether every feed was paused.
    Paused { held: bool },
}

/// What the host does next.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PlayAction {
    /// Pause the transport, which cancels its transaction or building delay
    /// (with the pause's own status), and report `Canceled`.
    CancelPending,
    /// Sample every feed the transport controls and report `Read`.
    Read,
    /// Check that this Play still owns the transport, that playback is
    /// allowed and that the feeds are admitted, and report `Admitted`:
    /// before the first `Seek`, for each feed before its `Isolate`, and once
    /// audio focus is held, right before `Play`.
    Admit,
    /// Seek `side` to the window position `target_ms` and report `Sought`.
    Seek { side: FeedSide, target_ms: i64 },
    /// Fail the stale `side` as `LIVE_WINDOW_EXPIRED`, retiring its session,
    /// and report `Isolated`.
    Isolate { side: FeedSide },
    /// The stale feeds are retired: run Play again, from `Start`, for the
    /// feeds left. Its result is this Play's.
    Restart,
    /// Request audio focus and report `Focused`.
    Focus,
    /// Ask every one of `sides` to play, in order, without waiting between
    /// them, and report `Played`.
    Play { sides: Vec<FeedSide> },
    /// Pause the transport (as the Pause control, with its own status) and
    /// report `Paused`.
    Pause,
    /// Over: `played` when every feed was asked to play and accepted.
    Finish { played: bool },
}

/// The new state, the next action, the Status line to show, if it changes
/// (before the action), and whether the pair's requested offset is valid,
/// when that changes (before the action).
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlayUpdate {
    pub state: PlayState,
    pub action: PlayAction,
    pub status: Option<ViewerStatus>,
    pub adjustment_valid: Option<bool>,
}

fn play_step(mut state: PlayState, step: PlayStep, action: PlayAction) -> PlayUpdate {
    state.step = step;
    PlayUpdate {
        state,
        action,
        status: None,
        adjustment_valid: None,
    }
}

fn play_finish(state: PlayState, played: bool, status: Option<ViewerStatus>) -> PlayUpdate {
    PlayUpdate {
        status,
        ..play_step(state, PlayStep::Done, PlayAction::Finish { played })
    }
}

/// Pauses first: the refusal's status words whether the pause was accepted.
fn play_pause(mut state: PlayState, refusal: PlayRefusal) -> PlayUpdate {
    state.refusal = Some(refusal);
    play_step(state, PlayStep::Pausing, PlayAction::Pause)
}

fn play_scope(state: &PlayState) -> ViewerStatusScope {
    viewer_transport_offer(state.mode).scope
}

fn play_next_of<T: Copy>(items: &[T], done: i64) -> Option<T> {
    items
        .get(usize::try_from(done).unwrap_or(usize::MAX))
        .copied()
}

/// Seeks the next feed to its oldest point, or asks for focus once all were
/// accepted.
fn play_resume_next(state: PlayState) -> PlayUpdate {
    let target = state
        .resumed
        .as_ref()
        .and_then(|plan| play_next_of(&plan.targets, state.done));
    match target {
        Some(target) => play_step(
            state,
            PlayStep::Resuming,
            PlayAction::Seek {
                side: target.side,
                target_ms: target.target_ms,
            },
        ),
        None => play_step(state, PlayStep::Focusing, PlayAction::Focus),
    }
}

fn play_read(mut state: PlayState, feeds: Vec<FeedSample>) -> PlayUpdate {
    state.sides = listed_sides(&feeds);
    let scope = play_scope(&state);
    match play_plan(feeds, state.check_live_window) {
        PlayPlan::NoFeeds => play_finish(state, false, Some(ViewerStatus::NoPlayableFeeds)),
        PlayPlan::NotReady => {
            play_finish(state, false, Some(ViewerStatus::NotReadyForPlay { scope }))
        }
        PlayPlan::ResumeOldest { plan } => {
            state.resumed = Some(plan);
            play_step(state, PlayStep::ResumeAdmitting, PlayAction::Admit)
        }
        PlayPlan::Stale { sides } => {
            if !state.isolates {
                return play_pause(state, PlayRefusal::StaleLive);
            }
            state.stale = sides;
            play_step(state, PlayStep::IsolateAdmitting, PlayAction::Admit)
        }
        PlayPlan::Play => play_step(state, PlayStep::Focusing, PlayAction::Focus),
    }
}

fn play_admitted(state: PlayState, current: bool, admitted: bool) -> PlayUpdate {
    let pair = state.mode == ViewerTransportMode::Pair;
    match state.step {
        PlayStep::ResumeAdmitting if !current || !admitted => play_finish(state, false, None),
        PlayStep::ResumeAdmitting => {
            // Feeds moved apart no longer hold the requested offset.
            let apart = pair
                && state
                    .resumed
                    .as_ref()
                    .is_some_and(|plan| !plan.keeps_offset);
            PlayUpdate {
                adjustment_valid: apart.then_some(false),
                ..play_resume_next(state)
            }
        }
        PlayStep::IsolateAdmitting if !current => play_finish(state, false, None),
        PlayStep::IsolateAdmitting => match play_next_of(&state.stale, state.done) {
            Some(side) if admitted => {
                play_step(state, PlayStep::Isolating, PlayAction::Isolate { side })
            }
            _ => play_pause(state, PlayRefusal::Paused),
        },
        _ if current && admitted => {
            let sides = state.sides.clone();
            play_step(state, PlayStep::Playing, PlayAction::Play { sides })
        }
        _ => play_pause(state, PlayRefusal::Denied),
    }
}

fn play_sought(
    mut state: PlayState,
    outcome: SeekOutcome,
    target_ms: Option<i64>,
    current: bool,
    admitted: bool,
) -> PlayUpdate {
    let expected = state
        .resumed
        .as_ref()
        .and_then(|plan| play_next_of(&plan.targets, state.done))
        .map(|target| target.target_ms);
    if current
        && admitted
        && outcome == SeekOutcome::Requested
        && target_ms.is_some()
        && target_ms == expected
    {
        state.done = state.done.saturating_add(1);
        return play_resume_next(state);
    }
    // An uncertain reply may still have moved this feed alone.
    let adjustment_valid = (state.mode == ViewerTransportMode::Pair).then_some(false);
    let update = if current {
        play_pause(state, PlayRefusal::OldestResume)
    } else {
        play_finish(state, false, None)
    };
    PlayUpdate {
        adjustment_valid,
        ..update
    }
}

fn play_isolated(mut state: PlayState, isolated: bool, remaining: bool) -> PlayUpdate {
    if !isolated {
        return play_pause(state, PlayRefusal::Paused);
    }
    state.done = state.done.saturating_add(1);
    if play_next_of(&state.stale, state.done).is_some() {
        return play_step(state, PlayStep::IsolateAdmitting, PlayAction::Admit);
    }
    if remaining {
        return play_step(state, PlayStep::Done, PlayAction::Restart);
    }
    play_finish(state, false, Some(ViewerStatus::NoPlayableFeeds))
}

fn play_paused(state: PlayState, held: bool) -> PlayUpdate {
    let scope = play_scope(&state);
    let status = match state.refusal {
        None | Some(PlayRefusal::Paused) => None,
        Some(PlayRefusal::OldestResume) => Some(ViewerStatus::OldestResumeRefused { scope, held }),
        Some(PlayRefusal::StaleLive) => Some(ViewerStatus::PlayStaleLive { scope, held }),
        Some(PlayRefusal::Denied) => Some(ViewerStatus::PlayDenied { scope }),
        Some(PlayRefusal::Refused) => Some(ViewerStatus::PlayRefused { scope, held }),
    };
    play_finish(state, false, status)
}

fn play_played(state: PlayState, accepted: bool) -> PlayUpdate {
    if !accepted {
        return play_pause(state, PlayRefusal::Refused);
    }
    let pair = state.mode == ViewerTransportMode::Pair;
    let status = match state.resumed.clone() {
        Some(plan) => ViewerStatus::OldestResumed {
            notice: oldest_resume_notice(plan, pair),
        },
        None => viewer_transport_playing(state.mode),
    };
    play_finish(state, true, Some(status))
}

/// One step of a Play (`None` with `Start` begins one): Android's
/// `NativeMixedPair.play` and `PrototypePlaybackController.play`, with the
/// latter's `isolateStale`. The host checks its feeds, reads them, and Play
/// resumes a live feed paused past its oldest recorded point there, or has
/// the owner retire one that can't be repaired and plays the rest. The feeds
/// are checked again once audio focus is held, and all are then asked to
/// play together; a refusal pauses every feed. An event that does not fit
/// the step ends it, having played nothing.
#[export]
pub fn play_next(state: Option<PlayState>, event: PlayEvent) -> PlayUpdate {
    let state = match (state, event) {
        (
            None,
            PlayEvent::Start {
                mode,
                admitted,
                busy,
                check_live_window,
                isolates,
            },
        ) => {
            let state = PlayState {
                mode,
                check_live_window,
                isolates,
                sides: Vec::new(),
                resumed: None,
                stale: Vec::new(),
                done: 0,
                refusal: None,
                step: PlayStep::Done,
            };
            return if !admitted {
                play_pause(state, PlayRefusal::Paused)
            } else if busy {
                play_step(state, PlayStep::Canceling, PlayAction::CancelPending)
            } else {
                play_step(state, PlayStep::Reading, PlayAction::Read)
            };
        }
        (Some(state), event) => match (state.step, event) {
            (PlayStep::Canceling, PlayEvent::Canceled { held: true }) => {
                return play_step(state, PlayStep::Reading, PlayAction::Read);
            }
            (PlayStep::Reading, PlayEvent::Read { feeds }) => return play_read(state, feeds),
            (
                PlayStep::ResumeAdmitting | PlayStep::IsolateAdmitting | PlayStep::PlayAdmitting,
                PlayEvent::Admitted { current, admitted },
            ) => return play_admitted(state, current, admitted),
            (
                PlayStep::Resuming,
                PlayEvent::Sought {
                    outcome,
                    target_ms,
                    current,
                    admitted,
                },
            ) => return play_sought(state, outcome, target_ms, current, admitted),
            (
                PlayStep::Isolating,
                PlayEvent::Isolated {
                    isolated,
                    remaining,
                },
            ) => return play_isolated(state, isolated, remaining),
            (PlayStep::Focusing, PlayEvent::Focused { granted }) => {
                return if granted {
                    play_step(state, PlayStep::PlayAdmitting, PlayAction::Admit)
                } else {
                    play_pause(state, PlayRefusal::Denied)
                };
            }
            (PlayStep::Playing, PlayEvent::Played { accepted }) => {
                return play_played(state, accepted);
            }
            (PlayStep::Pausing, PlayEvent::Paused { held }) => return play_paused(state, held),
            _ => state,
        },
        (None, _) => PlayState {
            mode: ViewerTransportMode::NoFeed,
            check_live_window: true,
            isolates: false,
            sides: Vec::new(),
            resumed: None,
            stale: Vec::new(),
            done: 0,
            refusal: None,
            step: PlayStep::Done,
        },
    };
    play_finish(state, false, None)
}
