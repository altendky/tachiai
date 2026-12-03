//! Observers of an applied pair offset: the diagnostic drift observer and the
//! deviation guard that recovers an offset after a feed moved on its own.

use super::{
    MAX_PAIR_OFFSET_MS, PairOffsetClockPoint, TimelineConsistency, TimelineEvidence,
    compare_timeline_evidence, in_offset_range, pair_offset_clock_point,
    pair_offset_restore_delta_ms,
};
use crate::timing::{PlaybackSpeed, TimingSample};
use crate::{event_mark_offset_ms, export};

/// What the drift observer could say about the pair's relative progress.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairOffsetDriftStatus {
    Unknown,
    /// The pair, its intent or its timing changed: a new baseline began.
    Changed,
    /// Playback isn't plainly running in both feeds.
    Blocked,
    Measuring,
}

/// Relative progress only: positive drift means A progressed farther than B
/// since the baseline `baseline_age_ms` ago. `segment` counts baselines.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PairOffsetDriftSample {
    pub status: PairOffsetDriftStatus,
    pub drift_ms: Option<i64>,
    pub baseline_age_ms: Option<i64>,
    pub segment: i64,
}

/// One feed's clock at the baseline: content time on a live window, the
/// position on a replay.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DriftPoint {
    pub clock_ms: i64,
    pub live: bool,
}

/// The fixed baseline clocks and the latest consistent witnesses.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DriftBaseline {
    pub at_ms: i64,
    pub a: DriftPoint,
    pub b: DriftPoint,
    pub a_witness: TimelineEvidence,
    pub b_witness: TimelineEvidence,
    pub last_a_ms: i64,
    pub last_b_ms: i64,
}

/// The drift observer's memory. `pair` and `timing` are host ids of the pair
/// and of its timing anchor.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetDriftState {
    pub pair: Option<i64>,
    pub revision: Option<i64>,
    pub timing: Option<i64>,
    pub baseline: Option<DriftBaseline>,
    pub last_now_ms: Option<i64>,
    pub segment: i64,
}

/// Something that happened to the drift observer.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(clippy::large_enum_variant)]
pub enum PairOffsetDriftEvent {
    Clear,
    /// One sample of both feeds; `pair` `None` when no pair is bound.
    Observe {
        pair: Option<i64>,
        intent_revision: i64,
        timing: Option<i64>,
        a: Option<TimingSample>,
        b: Option<TimingSample>,
        a_timeline: Option<TimelineEvidence>,
        b_timeline: Option<TimelineEvidence>,
        now_ms: i64,
        blocked: bool,
    },
}

/// The observer's new memory and each observation's sample (`None` for Clear).
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetDriftUpdate {
    pub state: PairOffsetDriftState,
    pub outcomes: Vec<Option<PairOffsetDriftSample>>,
}

fn drift_point(sample: &TimingSample) -> Option<DriftPoint> {
    let live = sample.sliding();
    let clock_ms = sample.own_clock_ms().filter(|clock| *clock >= 0)?;
    Some(DriftPoint { clock_ms, live })
}

fn drift_ready(sample: Option<&TimingSample>) -> bool {
    sample.is_some_and(|sample| {
        sample.ready
            && sample.playing
            && sample.play_requested
            && !sample.playing_ad
            && sample.speed != PlaybackSpeed::Stopped
    })
}

/// Diagnostic observation, never alignment authority or a reason to seek.
/// Each feed's content clock is compared only with its own baseline;
/// consistent timeline witnesses advance while the baseline clocks stay fixed.
#[export]
pub fn pair_offset_drift_apply(
    state: Option<PairOffsetDriftState>,
    events: Vec<PairOffsetDriftEvent>,
) -> PairOffsetDriftUpdate {
    let mut state = state.unwrap_or(PairOffsetDriftState {
        pair: None,
        revision: None,
        timing: None,
        baseline: None,
        last_now_ms: None,
        segment: 0,
    });
    let outcomes = events
        .into_iter()
        .map(|event| match event {
            PairOffsetDriftEvent::Clear => {
                clear_drift(&mut state);
                None
            }
            PairOffsetDriftEvent::Observe {
                pair,
                intent_revision,
                timing,
                a,
                b,
                a_timeline,
                b_timeline,
                now_ms,
                blocked,
            } => Some(observe_drift(
                &mut state,
                pair,
                intent_revision,
                timing,
                a.as_ref(),
                b.as_ref(),
                a_timeline,
                b_timeline,
                now_ms,
                blocked,
            )),
        })
        .collect();
    PairOffsetDriftUpdate { state, outcomes }
}

fn clear_drift(state: &mut PairOffsetDriftState) {
    state.pair = None;
    state.revision = None;
    state.timing = None;
    state.baseline = None;
    state.last_now_ms = None;
}

#[allow(clippy::too_many_arguments)]
fn observe_drift(
    state: &mut PairOffsetDriftState,
    pair: Option<i64>,
    intent_revision: i64,
    timing: Option<i64>,
    a: Option<&TimingSample>,
    b: Option<&TimingSample>,
    a_timeline: Option<TimelineEvidence>,
    b_timeline: Option<TimelineEvidence>,
    now_ms: i64,
    blocked: bool,
) -> PairOffsetDriftSample {
    let sample = |status, segment| PairOffsetDriftSample {
        status,
        drift_ms: None,
        baseline_age_ms: None,
        segment,
    };
    let retire = |state: &mut PairOffsetDriftState, status| {
        state.baseline = None;
        sample(status, state.segment)
    };
    if pair.is_none() {
        clear_drift(state);
        return sample(PairOffsetDriftStatus::Unknown, state.segment);
    }
    if now_ms < 0 || intent_revision < 0 || state.last_now_ms.is_some_and(|last| now_ms < last) {
        return retire(state, PairOffsetDriftStatus::Unknown);
    }
    state.last_now_ms = Some(now_ms);
    let different =
        state.pair != pair || state.revision != Some(intent_revision) || state.timing != timing;
    let changed = state.pair.is_some() && different;
    if different {
        state.baseline = None;
    }
    state.pair = pair;
    state.revision = Some(intent_revision);
    state.timing = timing;
    if blocked || !drift_ready(a) || !drift_ready(b) {
        return retire(state, PairOffsetDriftStatus::Blocked);
    }
    let (Some(pa), Some(pb)) = (a.and_then(drift_point), b.and_then(drift_point)) else {
        return retire(state, PairOffsetDriftStatus::Unknown);
    };
    let (Some(a_timeline), Some(b_timeline)) = (a_timeline, b_timeline) else {
        return retire(state, PairOffsetDriftStatus::Unknown);
    };
    // Taken out: every refusal below retires it.
    let Some(mut saved) = state.baseline.take() else {
        if state.segment == i64::MAX {
            return retire(state, PairOffsetDriftStatus::Unknown);
        }
        state.segment += 1;
        state.baseline = Some(DriftBaseline {
            at_ms: now_ms,
            a: pa,
            b: pb,
            a_witness: a_timeline,
            b_witness: b_timeline,
            last_a_ms: pa.clock_ms,
            last_b_ms: pb.clock_ms,
        });
        return PairOffsetDriftSample {
            status: if changed {
                PairOffsetDriftStatus::Changed
            } else {
                PairOffsetDriftStatus::Measuring
            },
            drift_ms: (!changed).then_some(0),
            baseline_age_ms: Some(0),
            segment: state.segment,
        };
    };
    if pa.live != saved.a.live
        || pb.live != saved.b.live
        || pa.clock_ms < saved.last_a_ms
        || pb.clock_ms < saved.last_b_ms
    {
        return retire(state, PairOffsetDriftStatus::Changed);
    }
    let ca = compare_timeline_evidence(Some(saved.a_witness.clone()), Some(a_timeline.clone()));
    let cb = compare_timeline_evidence(Some(saved.b_witness.clone()), Some(b_timeline.clone()));
    if ca == TimelineConsistency::Changed || cb == TimelineConsistency::Changed {
        return retire(state, PairOffsetDriftStatus::Changed);
    }
    if ca != TimelineConsistency::Consistent || cb != TimelineConsistency::Consistent {
        return retire(state, PairOffsetDriftStatus::Unknown);
    }
    let Some(drift) =
        event_mark_offset_ms(saved.a.clock_ms, pa.clock_ms, saved.b.clock_ms, pb.clock_ms)
            .filter(|drift| (-MAX_PAIR_OFFSET_MS..=MAX_PAIR_OFFSET_MS).contains(drift))
    else {
        return retire(state, PairOffsetDriftStatus::Unknown);
    };
    saved.a_witness = a_timeline;
    saved.b_witness = b_timeline;
    saved.last_a_ms = pa.clock_ms;
    saved.last_b_ms = pb.clock_ms;
    let baseline_age_ms = Some(now_ms.wrapping_sub(saved.at_ms));
    state.baseline = Some(saved);
    PairOffsetDriftSample {
        status: PairOffsetDriftStatus::Measuring,
        drift_ms: Some(drift),
        baseline_age_ms,
        segment: state.segment,
    }
}

/// The deviation guard's tuning.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PairOffsetDeviationConfig {
    /// A deviation this large (smooth clocks on both feeds) is a candidate.
    pub threshold_ms: i64,
    /// The threshold when a feed's clock saws with window refreshes.
    pub coarse_threshold_ms: i64,
    /// How long a deviation must last.
    pub sustain_ms: i64,
    /// How closely a smooth clock must follow real time to be steady.
    pub steady_tolerance_ms: i64,
    /// The shortest step between steadiness checks.
    pub steady_step_ms: i64,
    /// A longer gap between samples is not steady.
    pub max_sample_gap_ms: i64,
    /// The least time between corrections.
    pub cooldown_ms: i64,
    /// The most corrections within `attempt_window_ms`.
    pub max_attempts: i64,
    pub attempt_window_ms: i64,
}

/// The guard's default tuning.
#[export]
pub fn pair_offset_deviation_defaults() -> PairOffsetDeviationConfig {
    PairOffsetDeviationConfig {
        threshold_ms: 3_000,
        coarse_threshold_ms: 10_000,
        sustain_ms: 2_000,
        steady_tolerance_ms: 400,
        steady_step_ms: 1_000,
        max_sample_gap_ms: 3_000,
        cooldown_ms: 15_000,
        max_attempts: 3,
        attempt_window_ms: 600_000,
    }
}

/// Both feeds' clock points at one time.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PairClockSample {
    pub a: PairOffsetClockPoint,
    pub b: PairOffsetClockPoint,
    pub at_ms: i64,
}

/// The guard's memory. `pair` is the host id of the bound pair.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetDeviationState {
    pub config: PairOffsetDeviationConfig,
    pub pair: Option<i64>,
    pub intent_revision: i64,
    pub settlement_revision: i64,
    /// The frozen relationship, from a steady sample.
    pub reference: Option<PairClockSample>,
    /// The last step sample at least `steady_step_ms` old.
    pub previous: Option<PairClockSample>,
    pub steady: bool,
    pub deviating_since_ms: Option<i64>,
    pub last_attempt_ms: Option<i64>,
    pub attempts: Vec<i64>,
}

/// A new guard with this tuning.
#[export]
pub fn pair_offset_deviation_start(config: PairOffsetDeviationConfig) -> PairOffsetDeviationState {
    PairOffsetDeviationState {
        config,
        pair: None,
        intent_revision: -1,
        settlement_revision: -1,
        reference: None,
        previous: None,
        steady: false,
        deviating_since_ms: None,
        last_attempt_ms: None,
        attempts: Vec::new(),
    }
}

/// Whether the rolling attempt cap is reached.
#[export]
pub fn pair_offset_deviation_exhausted(state: PairOffsetDeviationState) -> bool {
    state.attempts.len() as i64 >= state.config.max_attempts
}

/// Something that happened to the guard.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(clippy::large_enum_variant)]
pub enum PairOffsetDeviationEvent {
    /// One sample; `active` only while the offset is settled and applied and
    /// playback plainly runs. The outcome is the correction to dispatch.
    Observe {
        pair: Option<i64>,
        intent_revision: i64,
        settlement_revision: i64,
        active: bool,
        a: Option<TimingSample>,
        b: Option<TimingSample>,
        now_ms: i64,
    },
    /// The host dispatched a recommended correction; only these count
    /// toward the cooldown and cap.
    Attempted { now_ms: i64 },
}

/// The guard's new memory and each observation's correction.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetDeviationUpdate {
    pub state: PairOffsetDeviationState,
    pub outcomes: Vec<Option<i64>>,
}

/// Recovers an applied pair offset after a feed moved on its own (on the
/// SHIELD, ABEMA's player jumped 16 s toward live after a commercial pod).
/// After the offset settles, the first steady playing sample freezes the A/B
/// relationship; a new pair, playback intent or timing settlement discards
/// it. A correction is recommended only when both clocks advanced in step
/// with real time, the relationship moved beyond the threshold and stayed
/// there for the sustain time. Attempts are spaced by a cooldown and capped
/// within a rolling window. A heuristic over player clocks, not proof of
/// content synchronization.
#[export]
pub fn pair_offset_deviation_apply(
    state: PairOffsetDeviationState,
    events: Vec<PairOffsetDeviationEvent>,
) -> PairOffsetDeviationUpdate {
    let mut state = state;
    let outcomes = events
        .into_iter()
        .map(|event| match event {
            PairOffsetDeviationEvent::Observe {
                pair,
                intent_revision,
                settlement_revision,
                active,
                a,
                b,
                now_ms,
            } => observe_deviation(
                &mut state,
                pair,
                intent_revision,
                settlement_revision,
                active,
                a,
                b,
                now_ms,
            ),
            PairOffsetDeviationEvent::Attempted { now_ms } => {
                state.attempts.push(now_ms);
                state.last_attempt_ms = Some(now_ms);
                state.deviating_since_ms = None;
                None
            }
        })
        .collect();
    PairOffsetDeviationUpdate { state, outcomes }
}

fn forget_deviation(state: &mut PairOffsetDeviationState) {
    state.reference = None;
    state.previous = None;
    state.steady = false;
    state.deviating_since_ms = None;
}

/// A replay position or a live offset is smooth; a live window's
/// duration-minus-position saws by a refresh interval.
fn exact(point: &PairOffsetClockPoint) -> bool {
    !point.sliding || point.live_offset
}

fn in_step(
    config: &PairOffsetDeviationConfig,
    before: &PairOffsetClockPoint,
    after: &PairOffsetClockPoint,
    elapsed_ms: i64,
) -> bool {
    let Some(progressed) = after.clock_ms.checked_sub(before.clock_ms) else {
        return false;
    };
    let tolerance = if exact(after) {
        config.steady_tolerance_ms
    } else {
        config.coarse_threshold_ms
    };
    progressed.wrapping_sub(elapsed_ms).wrapping_abs() <= tolerance
}

#[allow(clippy::too_many_arguments)]
fn observe_deviation(
    state: &mut PairOffsetDeviationState,
    pair: Option<i64>,
    intent_revision: i64,
    settlement_revision: i64,
    active: bool,
    a: Option<TimingSample>,
    b: Option<TimingSample>,
    now_ms: i64,
) -> Option<i64> {
    if pair != state.pair
        || intent_revision != state.intent_revision
        || settlement_revision != state.settlement_revision
    {
        state.pair = pair;
        state.intent_revision = intent_revision;
        state.settlement_revision = settlement_revision;
        forget_deviation(state);
    }
    if pair.is_none() || !active || now_ms < 0 {
        forget_deviation(state);
        return None;
    }
    let (Some(pa), Some(pb)) = (
        pair_offset_clock_point(a, now_ms),
        pair_offset_clock_point(b, now_ms),
    ) else {
        state.previous = None;
        state.steady = false;
        state.deviating_since_ms = None;
        return None;
    };
    let current = PairClockSample {
        a: pa,
        b: pb,
        at_ms: now_ms,
    };
    let config = state.config;
    match state.previous {
        None => {
            state.previous = Some(current);
            state.steady = false;
        }
        Some(last) if now_ms.wrapping_sub(last.at_ms) >= config.steady_step_ms => {
            let elapsed = now_ms.wrapping_sub(last.at_ms);
            state.steady = elapsed <= config.max_sample_gap_ms
                && in_step(&config, &last.a, &pa, elapsed)
                && in_step(&config, &last.b, &pb, elapsed);
            state.previous = Some(current);
        }
        Some(_) => {}
    }
    let Some(saved) = state.reference else {
        if state.steady {
            state.reference = Some(current);
        }
        return None;
    };
    let Some(delta) = pair_offset_restore_delta_ms(saved.a, saved.b, pa, pb) else {
        // A clock kind can flip briefly at a boundary; keep the frozen
        // relationship and wait for comparable samples again.
        state.previous = None;
        state.steady = false;
        state.deviating_since_ms = None;
        return None;
    };
    let threshold = if exact(&pa) && exact(&pb) {
        config.threshold_ms
    } else {
        config.coarse_threshold_ms
    };
    if !state.steady || delta.abs() < threshold {
        state.deviating_since_ms = None;
        return None;
    }
    let since = *state.deviating_since_ms.get_or_insert(now_ms);
    if now_ms.wrapping_sub(since) < config.sustain_ms {
        return None;
    }
    if state
        .last_attempt_ms
        .is_some_and(|last| now_ms.wrapping_sub(last) < config.cooldown_ms)
    {
        return None;
    }
    while state
        .attempts
        .first()
        .is_some_and(|first| now_ms.wrapping_sub(*first) >= config.attempt_window_ms)
    {
        state.attempts.remove(0);
    }
    if state.attempts.len() as i64 >= config.max_attempts {
        return None;
    }
    debug_assert!(in_offset_range(delta));
    Some(delta)
}
