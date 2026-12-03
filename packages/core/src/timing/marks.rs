//! Mark (#973): marking one event in both feeds, the marked estimate of
//! which feed is ahead, and the exact alignment the second mark requests.

use super::{
    FeedSide, RelativeNudgeOutcome, SeekOutcome, TimelineConsistency, TimelineEvidence,
    TimingSample, compare_timeline_evidence, live_delay_exceeded, live_delay_room_ms,
    live_forward_exceeded, live_forward_room_ms, relative_nudge_plan, seek_by,
};
use crate::{event_mark_offset_ms, export};

/// A composite alignment keeps a second seek only for more than this much
/// extra live margin; a selection preference, never a minimum margin.
const SPLIT_PREFERENCE_MS: i64 = 1_000;

/// One feed's part of a marked alignment, on its own clock.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AlignmentTarget {
    pub side: FeedSide,
    pub movement_ms: i64,
    pub target_ms: i64,
    pub target_clock_ms: i64,
    pub live_clock: bool,
}

/// A marked alignment: `targets` (one or both feeds) when requested. A
/// refusal may say how much the combined current windows allow and whether
/// the live delay limit, rather than recorded history, bounds that.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MarkedAlignmentPlan {
    pub outcome: SeekOutcome,
    pub targets: Vec<AlignmentTarget>,
    pub available_magnitude_ms: Option<i64>,
    pub delay_limited: bool,
}

impl MarkedAlignmentPlan {
    fn outcome(outcome: SeekOutcome) -> Self {
        Self {
            outcome,
            targets: Vec::new(),
            available_magnitude_ms: None,
            delay_limited: false,
        }
    }

    fn requested(targets: Vec<AlignmentTarget>, available_magnitude_ms: Option<i64>) -> Self {
        Self {
            outcome: SeekOutcome::Requested,
            targets,
            available_magnitude_ms,
            delay_limited: false,
        }
    }
}

/// The exact movement of one feed, if its window allows all of it.
fn alignment_target(
    side: FeedSide,
    sample: &TimingSample,
    movement: i64,
) -> Option<AlignmentTarget> {
    let position = sample.position_ms?;
    let duration = sample.duration_ms?;
    if duration <= 0 || position < 0 || position > duration {
        return None;
    }
    let live = sample.sliding();
    let clock = sample.own_clock_ms()?;
    // #618: never hold a live feed further behind live than the delay limit.
    if live && (live_delay_exceeded(*sample, movement) || live_forward_exceeded(*sample, movement))
    {
        return None;
    }
    let target = position.checked_add(movement)?;
    let target_clock = clock.checked_add(movement)?;
    if target_clock < 0 || seek_by(sample, movement) != (SeekOutcome::Requested, Some(target)) {
        return None;
    }
    Some(AlignmentTarget {
        side,
        movement_ms: movement,
        target_ms: target,
        target_clock_ms: target_clock,
        live_clock: live,
    })
}

/// Mark's exact alignment (positive `delta_ms` selects later footage in A
/// relative to B). One feed moves when that keeps as much live margin;
/// otherwise the exact correction can be split across both current windows,
/// leaving room from their edges. A split is chosen only for more than a
/// second of additional live margin. Advance keeps a single movement
/// ([`relative_nudge_plan`]); only Mark and remembered offsets split.
#[export]
pub fn marked_alignment_plan(
    a: Option<TimingSample>,
    b: Option<TimingSample>,
    delta_ms: i64,
) -> MarkedAlignmentPlan {
    let single = relative_nudge_plan(a, b, delta_ms);
    match single.outcome {
        RelativeNudgeOutcome::NoChange => {
            return MarkedAlignmentPlan::outcome(SeekOutcome::NoChange);
        }
        RelativeNudgeOutcome::AdBlocked => {
            return MarkedAlignmentPlan::outcome(SeekOutcome::AdBlocked);
        }
        RelativeNudgeOutcome::Unavailable => {
            return MarkedAlignmentPlan::outcome(SeekOutcome::Unavailable);
        }
        _ => {}
    }
    let (Some(a), Some(b)) = (a, b) else {
        return MarkedAlignmentPlan::outcome(SeekOutcome::Unavailable);
    };
    if delta_ms == i64::MIN {
        return MarkedAlignmentPlan::outcome(SeekOutcome::Unavailable);
    }
    let sample = |side| if side == FeedSide::A { &a } else { &b };
    if !a.sliding() && !b.sliding() && single.outcome == RelativeNudgeOutcome::Selected {
        let side = single.side.unwrap_or(FeedSide::A);
        return match alignment_target(side, sample(side), single.movement_ms.unwrap_or(0)) {
            Some(target) => MarkedAlignmentPlan::requested(vec![target], None),
            None => MarkedAlignmentPlan::outcome(SeekOutcome::Unavailable),
        };
    }
    // A replay-only movement has no sliding live-window edge.
    let headroom = |targets: &[AlignmentTarget]| {
        targets
            .iter()
            .filter(|target| target.live_clock)
            .map(|target| {
                let duration = sample(target.side).duration_ms.unwrap_or(0);
                target
                    .target_ms
                    .min(duration.wrapping_sub(target.target_ms))
            })
            .min()
            .unwrap_or(i64::MAX)
    };
    // Keep A on equal margins, preserving the single-side preference.
    let mut best_single: Option<AlignmentTarget> = None;
    for candidate in [
        alignment_target(FeedSide::A, &a, delta_ms),
        alignment_target(FeedSide::B, &b, -delta_ms),
    ]
    .into_iter()
    .flatten()
    {
        if best_single.is_none_or(|best| headroom(&[candidate]) > headroom(&[best])) {
            best_single = Some(candidate);
        }
    }
    // Whether the delay limit, rather than recorded history, bounds the room.
    let mut delay_limited = false;
    let mut room = |sample: &TimingSample, forward: bool| -> i64 {
        let (Some(position), Some(duration)) = (sample.position_ms, sample.duration_ms) else {
            return 0;
        };
        let Some(clock) = sample.own_clock_ms() else {
            return 0;
        };
        if !sample.seekable || duration <= 0 || position < 0 || position > duration || clock < 0 {
            return 0;
        }
        if forward {
            return (duration - position)
                .min(i64::MAX - clock)
                .min(live_forward_room_ms(*sample).unwrap_or(i64::MAX));
        }
        let recorded = position.min(clock);
        let Some(limit) = live_delay_room_ms(*sample) else {
            return recorded;
        };
        if limit < recorded {
            delay_limited = true;
        }
        recorded.min(limit)
    };
    let magnitude = delta_ms.abs();
    let room_a = room(&a, delta_ms > 0);
    let room_b = room(&b, delta_ms < 0);
    let available = room_a.checked_add(room_b).unwrap_or(i64::MAX);
    let single_or_unavailable = || match best_single {
        Some(target) => MarkedAlignmentPlan::requested(vec![target], None),
        None => MarkedAlignmentPlan {
            outcome: SeekOutcome::Unavailable,
            targets: Vec::new(),
            available_magnitude_ms: Some(available),
            delay_limited,
        },
    };
    // Keep both targets inside their feasible windows instead of consuming
    // the entire room on A: a live window may slide before B is dispatched.
    let lower_a = 1.max(magnitude - room_b);
    let upper_a = room_a.min(magnitude - 1);
    if lower_a > upper_a {
        return single_or_unavailable();
    }
    let amount_a = lower_a + (upper_a - lower_a) / 2;
    let amount_b = magnitude - amount_a;
    if amount_a <= 0 || amount_b <= 0 || amount_b > room_b {
        return single_or_unavailable();
    }
    let forward = delta_ms > 0;
    let (Some(target_a), Some(target_b)) = (
        alignment_target(FeedSide::A, &a, if forward { amount_a } else { -amount_a }),
        alignment_target(FeedSide::B, &b, if forward { -amount_b } else { amount_b }),
    ) else {
        return single_or_unavailable();
    };
    let composite = vec![target_a, target_b];
    if let Some(best) = best_single {
        let single_room = headroom(&[best]);
        let composite_room = headroom(&composite);
        if composite_room <= single_room
            || composite_room.wrapping_sub(single_room) <= SPLIT_PREFERENCE_MS
        {
            return MarkedAlignmentPlan::requested(vec![best], None);
        }
    }
    MarkedAlignmentPlan::requested(composite, Some(available))
}

/// One feed's clock when its event was marked, with the latest timeline
/// witness seen consistent with it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MarkedClock {
    pub clock_ms: i64,
    pub sliding: bool,
    pub timeline: Option<TimelineEvidence>,
}

/// The current pair's marks, kept in memory only.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EventMarksState {
    pub a: Option<MarkedClock>,
    pub b: Option<MarkedClock>,
}

/// Something that happened to the marks. Each sample-bearing event first
/// observes both feeds' timeline witnesses: a changed timeline clears the marks.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(clippy::large_enum_variant)]
pub enum EventMarksEvent {
    /// Forget both marks, for example when a feed or session changes.
    Clear,
    /// Whether both feeds can be marked now. Answers [`EventMarksOutcome::Answer`].
    CanMark {
        a: Option<TimingSample>,
        b: Option<TimingSample>,
        a_timeline: Option<TimelineEvidence>,
        b_timeline: Option<TimelineEvidence>,
    },
    /// The user pressed `side`'s Mark: an already marked side clears both.
    /// Answers whether the press changed the marks.
    Mark {
        side: FeedSide,
        a: Option<TimingSample>,
        b: Option<TimingSample>,
        a_timeline: Option<TimelineEvidence>,
        b_timeline: Option<TimelineEvidence>,
    },
    /// The marked estimate now. Answers [`EventMarksOutcome::Offset`].
    Offset {
        a: Option<TimingSample>,
        b: Option<TimingSample>,
        a_timeline: Option<TimelineEvidence>,
        b_timeline: Option<TimelineEvidence>,
    },
}

/// The result of one [`EventMarksEvent`].
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EventMarksOutcome {
    Done,
    Answer {
        value: bool,
    },
    /// Positive: A is ahead of B for the marked event; `None` while either
    /// position is unavailable or before both feeds are marked.
    Offset {
        offset_ms: Option<i64>,
    },
}

/// The marks after events, with one outcome per event.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EventMarksUpdate {
    pub state: EventMarksState,
    pub outcomes: Vec<EventMarksOutcome>,
}

/// A clock a feed can be marked on: ready, outside an advertisement, with a
/// nonnegative content time on a sliding window or position on a replay.
fn mark_clock(sample: Option<&TimingSample>) -> Option<MarkedClock> {
    let sample = sample.filter(|sample| sample.ready && !sample.playing_ad)?;
    let clock_ms = sample.own_clock_ms().filter(|clock| *clock >= 0)?;
    Some(MarkedClock {
        clock_ms,
        sliding: sample.sliding(),
        timeline: None,
    })
}

fn clear_marks(state: &mut EventMarksState) {
    state.a = None;
    state.b = None;
}

/// Advance a known continuity witness without changing the event clock. An
/// unknown comparison never upgrades an old mark with new timeline evidence.
fn observe_timelines(
    state: &mut EventMarksState,
    a_timeline: &Option<TimelineEvidence>,
    b_timeline: &Option<TimelineEvidence>,
) {
    let compare = |mark: &Option<MarkedClock>, current: &Option<TimelineEvidence>| {
        mark.as_ref()
            .map(|mark| compare_timeline_evidence(mark.timeline.clone(), current.clone()))
    };
    let a = compare(&state.a, a_timeline);
    let b = compare(&state.b, b_timeline);
    if a == Some(TimelineConsistency::Changed) || b == Some(TimelineConsistency::Changed) {
        clear_marks(state);
        return;
    }
    if a == Some(TimelineConsistency::Consistent)
        && let Some(mark) = state.a.as_mut()
    {
        mark.timeline = a_timeline.clone();
    }
    if b == Some(TimelineConsistency::Consistent)
        && let Some(mark) = state.b.as_mut()
    {
        mark.timeline = b_timeline.clone();
    }
}

/// Whether a mark's clock kind (live or replay) differs from the feed's now.
fn kind_changed(state: &EventMarksState, a: &MarkedClock, b: &MarkedClock) -> bool {
    state
        .a
        .as_ref()
        .is_some_and(|mark| mark.sliding != a.sliding)
        || state
            .b
            .as_ref()
            .is_some_and(|mark| mark.sliding != b.sliding)
}

/// Marks of one user-identified event in both feeds. Each feed's progress
/// since its own mark is measured on its own clock; unrelated providers'
/// clocks are never compared. No mark seeks, pauses or saves media.
#[export]
pub fn event_marks_apply(
    state: Option<EventMarksState>,
    events: Vec<EventMarksEvent>,
) -> EventMarksUpdate {
    let mut state = state.unwrap_or(EventMarksState { a: None, b: None });
    let outcomes = events
        .into_iter()
        .map(|event| match event {
            EventMarksEvent::Clear => {
                clear_marks(&mut state);
                EventMarksOutcome::Done
            }
            EventMarksEvent::CanMark {
                a,
                b,
                a_timeline,
                b_timeline,
            } => {
                observe_timelines(&mut state, &a_timeline, &b_timeline);
                EventMarksOutcome::Answer {
                    value: mark_clock(a.as_ref()).is_some() && mark_clock(b.as_ref()).is_some(),
                }
            }
            EventMarksEvent::Mark {
                side,
                a,
                b,
                a_timeline,
                b_timeline,
            } => {
                let marked = match side {
                    FeedSide::A => state.a.is_some(),
                    FeedSide::B => state.b.is_some(),
                };
                if marked {
                    clear_marks(&mut state);
                    return EventMarksOutcome::Answer { value: true };
                }
                let (Some(clock_a), Some(clock_b)) =
                    (mark_clock(a.as_ref()), mark_clock(b.as_ref()))
                else {
                    observe_timelines(&mut state, &a_timeline, &b_timeline);
                    return EventMarksOutcome::Answer { value: false };
                };
                observe_timelines(&mut state, &a_timeline, &b_timeline);
                if kind_changed(&state, &clock_a, &clock_b) {
                    clear_marks(&mut state);
                }
                match side {
                    FeedSide::A => {
                        state.a = Some(MarkedClock {
                            timeline: a_timeline,
                            ..clock_a
                        });
                    }
                    FeedSide::B => {
                        state.b = Some(MarkedClock {
                            timeline: b_timeline,
                            ..clock_b
                        });
                    }
                }
                EventMarksOutcome::Answer { value: true }
            }
            EventMarksEvent::Offset {
                a,
                b,
                a_timeline,
                b_timeline,
            } => {
                observe_timelines(&mut state, &a_timeline, &b_timeline);
                EventMarksOutcome::Offset {
                    offset_ms: marked_offset(&mut state, a.as_ref(), b.as_ref()),
                }
            }
        })
        .collect();
    EventMarksUpdate { state, outcomes }
}

fn marked_offset(
    state: &mut EventMarksState,
    a: Option<&TimingSample>,
    b: Option<&TimingSample>,
) -> Option<i64> {
    let clock_a = mark_clock(a)?;
    let clock_b = mark_clock(b)?;
    if kind_changed(state, &clock_a, &clock_b) {
        clear_marks(state);
        return None;
    }
    let (Some(marked_a), Some(marked_b)) = (&state.a, &state.b) else {
        return None;
    };
    event_mark_offset_ms(
        marked_a.clock_ms,
        clock_a.clock_ms,
        marked_b.clock_ms,
        clock_b.clock_ms,
    )
}

/// What the second mark's alignment request came to, for the Mark line.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MarkAlignment {
    /// The estimate is unavailable or too large to align.
    Unavailable,
    /// The marks show no gap.
    NotNeeded,
    /// Refused during an advertisement.
    AdBlocked,
    /// The full correction doesn't fit the current playback window.
    WindowUnavailable,
    /// The alignment was requested.
    Requested,
    /// The requested alignment settled; the marks were cleared.
    Applied,
    /// The marks showed no gap; they were cleared.
    NotNeededCleared,
}

/// The second mark's message: `offset_ms` is the marked estimate and
/// `outcome` the alignment request's (`None` when nothing was requested).
#[export]
pub fn mark_alignment(offset_ms: Option<i64>, outcome: Option<SeekOutcome>) -> MarkAlignment {
    let Some(adjustment) = offset_ms.and_then(i64::checked_neg) else {
        return MarkAlignment::Unavailable;
    };
    if adjustment == 0 && matches!(outcome, None | Some(SeekOutcome::NoChange)) {
        return MarkAlignment::NotNeeded;
    }
    match outcome {
        Some(SeekOutcome::AdBlocked) => MarkAlignment::AdBlocked,
        Some(
            SeekOutcome::Unavailable
            | SeekOutcome::Unsupported
            | SeekOutcome::OutsideWindow
            | SeekOutcome::Clamped,
        ) => MarkAlignment::WindowUnavailable,
        _ => MarkAlignment::Requested,
    }
}

/// The Timing panel's line under the Mark buttons.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EventMarkNotice {
    /// Both marked while an adjustment settles.
    Updating,
    /// The marked estimate: positive `offset_ms` means A is ahead of B.
    Estimate {
        alignment: Option<MarkAlignment>,
        offset_ms: i64,
    },
    /// Both marked, waiting for both playback positions.
    Waiting { alignment: Option<MarkAlignment> },
    /// Only `side` is marked.
    Marked { side: FeedSide },
    /// Nothing marked: how to mark, or the last alignment's message.
    Prompt { alignment: Option<MarkAlignment> },
}

/// The Mark line for the marks, whether the pair is adjusting, the current
/// marked estimate and the last alignment message.
#[export]
pub fn event_mark_notice(
    marked_a: bool,
    marked_b: bool,
    busy: bool,
    offset_ms: Option<i64>,
    alignment: Option<MarkAlignment>,
) -> EventMarkNotice {
    let complete = marked_a && marked_b;
    if complete && busy {
        return EventMarkNotice::Updating;
    }
    if let Some(offset_ms) = offset_ms {
        return EventMarkNotice::Estimate {
            alignment,
            offset_ms,
        };
    }
    if complete {
        EventMarkNotice::Waiting { alignment }
    } else if marked_a {
        EventMarkNotice::Marked { side: FeedSide::A }
    } else if marked_b {
        EventMarkNotice::Marked { side: FeedSide::B }
    } else {
        EventMarkNotice::Prompt { alignment }
    }
}
