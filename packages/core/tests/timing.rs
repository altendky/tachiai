//! Timing behavior at the signed 64-bit limits, which the shared vectors
//! cannot carry (JavaScript safe integers). Android's Long arithmetic is the
//! reference: checked where it refused on overflow, wrapping where it did not.

use tachiai_core::*;

fn sample(position_ms: i64, duration_ms: i64, live: bool) -> TimingSample {
    TimingSample {
        position_ms: Some(position_ms),
        duration_ms: Some(duration_ms),
        buffered_ms: Some(position_ms),
        live_offset_ms: None,
        target_live_offset_ms: None,
        window_start_ms: live.then_some(1_000_000),
        default_position_ms: Some(duration_ms),
        live,
        dynamic: live,
        seekable: true,
        can_seek_default: live,
        playing_ad: false,
        ready: true,
        play_requested: true,
        playing: true,
        speed: PlaybackSpeed::Normal,
    }
}

fn feeds(a: TimingSample, b: TimingSample) -> Vec<FeedSample> {
    vec![
        FeedSample {
            side: FeedSide::A,
            sample: Some(a),
        },
        FeedSample {
            side: FeedSide::B,
            sample: Some(b),
        },
    ]
}

#[test]
fn advance_has_no_full_step_for_the_most_negative_delta() {
    let replay = sample(60_000, 600_000, false);
    let plan = relative_nudge_plan(Some(replay), Some(replay), i64::MIN);
    assert_eq!(plan.outcome, RelativeNudgeOutcome::NoFullStep);
    assert!(!nudge_delay_limited(Some(replay), Some(replay), i64::MIN));
    let unavailable = delay_build_plan(Some(replay), Some(replay), i64::MIN);
    assert_eq!(unavailable.outcome, DelayBuildOutcome::Unavailable);
}

#[test]
fn extreme_skips_saturate_within_the_feeds() {
    let a = sample(120_000, 600_000, false);
    let b = sample(30_000, 600_000, false);
    // Start over: every feed moves back by the earliest feed's distance from its start.
    let back = pair_skip_plan(feeds(a, b), START_OVER_MS);
    assert_eq!(back.outcome, SeekOutcome::Clamped);
    assert_eq!(back.movement_ms, -30_000);
    assert_eq!(back.limited_by, Some(FeedSide::B));
    let most_negative = pair_skip_plan(feeds(a, b), i64::MIN);
    assert_eq!(most_negative.movement_ms, -30_000);
    // Forward stops before the nearer end, keeping the offset.
    let forward = pair_skip_plan(feeds(a, b), i64::MAX);
    assert_eq!(forward.movement_ms, 600_000 - 1_000 - 120_000);
    assert_eq!(forward.limited_by, Some(FeedSide::A));
    // Live reports the movement it planned, never its unbounded request.
    let live = live_plan(feeds(a, b));
    assert_eq!(live.outcome, SeekOutcome::Requested);
    assert_eq!(live.movement_ms, forward.movement_ms);
}

#[test]
fn skip_amounts_and_tolerances_follow_long_arithmetic() {
    assert_eq!(skip_amount(i64::MIN), skip_amount(-i64::MAX));
    assert!(skip_amount(i64::MIN).backward);
    // Android's abs(Long.MIN_VALUE) stays negative; no tolerance admits a clock.
    assert!(settle_tolerance_ms(i64::MIN) < 0);
    assert!(!target_settled(
        sample(0, 1_000, false),
        0,
        false,
        settle_tolerance_ms(i64::MIN)
    ));
    // A countdown of the largest remaining time wraps as Android's did.
    assert_eq!(
        delay_build_countdown(i64::MAX),
        CountdownClock {
            minutes: (i64::MAX.wrapping_add(999) / 1_000) / 60,
            seconds: (i64::MAX.wrapping_add(999) / 1_000) % 60,
        }
    );
}

#[test]
fn delay_build_arithmetic_refuses_overflow() {
    assert_eq!(delay_build_need_ms(-10_000, i64::MIN, 1), 0);
    assert_eq!(delay_build_need_ms(i64::MIN, 0, 0), i64::MAX);
    assert_eq!(delay_build_need_ms(i64::MIN, -1, 0), 0);
    assert_eq!(delay_build_recorded_ms(Some(i64::MAX), i64::MIN), 0);
    assert_eq!(delay_build_recorded_ms(Some(i64::MAX), -10_000), 9_999);
    let anchor = DelayBuildAnchor {
        held_clock_ms: i64::MIN,
        peer_clock_ms: 0,
        peer_live: false,
    };
    let held = sample(10_000, 60_000, true);
    let peer = sample(10_000, 60_000, false);
    assert_eq!(delay_build_progress(anchor, -1, held, peer), None);
    assert_eq!(
        delay_build_restore_shift_ms(anchor, Some(held), Some(peer)),
        None
    );
}

#[test]
fn pair_offsets_refuse_unrepresentable_values() {
    assert_eq!(pair_offset_orient_offset(i64::MIN, true), None);
    assert_eq!(pair_offset_orient_offset(i64::MIN, false), Some(i64::MIN));
    let mut live = sample(10_000, 60_000, true);
    live.live_offset_ms = Some(i64::MIN);
    assert_eq!(pair_offset_clock_point(Some(live), 1), None);
    let mut window = sample(i64::MAX - 1, i64::MAX, true);
    window.live_offset_ms = None;
    assert_eq!(
        pair_offset_clock_point(Some(window), 0).map(|point| point.clock_ms),
        Some(-1)
    );
    let point = |clock_ms| PairOffsetClockPoint {
        clock_ms,
        sliding: false,
        live_offset: false,
    };
    assert_eq!(
        pair_offset_restore_delta_ms(point(i64::MIN), point(0), point(1), point(0)),
        None
    );
    assert_eq!(
        pair_offset_restore_delta_ms(point(0), point(0), point(0), point(86_400_001)),
        None
    );
}

#[test]
fn a_session_refuses_offsets_beyond_a_day() {
    let start = pair_offset_session_apply(
        Some(pair_offset_session_start(Some(PairOffsetPreference {
            offset_ms: 1_000,
            enabled: true,
            correspondence: None,
        }))),
        vec![
            PairOffsetSessionEvent::Bind {
                pair: 1,
                initial_applied_ms: Some(0),
            },
            PairOffsetSessionEvent::PlanManual {
                pair: 1,
                delta_ms: i64::MAX,
                before_revision: 0,
                marked: None,
            },
        ],
    );
    assert_eq!(
        start.outcomes[1],
        PairOffsetSessionOutcome::Planned { command: None }
    );
    assert_eq!(start.state.message, Some(PairOffsetMessage::OutOfRange));
    let revision = pair_offset_session_apply(
        Some(start.state),
        vec![PairOffsetSessionEvent::PlanManual {
            pair: 1,
            delta_ms: 1_000,
            before_revision: i64::MAX,
            marked: None,
        }],
    );
    assert_eq!(
        revision.outcomes[0],
        PairOffsetSessionOutcome::Planned { command: None }
    );
}
