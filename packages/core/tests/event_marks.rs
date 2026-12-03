use tachiai_core::{
    EventMarksEvent, EventMarksOutcome, FeedSide, PlaybackSpeed, SeekOutcome, TimingSample,
    event_mark_offset_ms, event_marks_apply, marked_alignment_plan,
};

#[test]
fn equal_progress_has_zero_offset_despite_unrelated_clock_origins() {
    assert_eq!(
        event_mark_offset_ms(100, 150, 9_000_000, 9_000_050),
        Some(0)
    );
    assert_eq!(event_mark_offset_ms(0, 0, i64::MAX, i64::MAX), Some(0));
}

#[test]
fn positive_means_a_ahead_and_negative_means_b_ahead() {
    assert_eq!(event_mark_offset_ms(100, 175, 5_000, 5_050), Some(25));
    assert_eq!(event_mark_offset_ms(100, 150, 5_000, 5_075), Some(-25));
}

#[test]
fn observed_progress_includes_pauses_and_backward_or_forward_seeks() {
    assert_eq!(event_mark_offset_ms(100, 100, 5_000, 5_025), Some(-25));
    assert_eq!(event_mark_offset_ms(100, 75, 5_000, 5_000), Some(-25));
    assert_eq!(event_mark_offset_ms(100, 125, 5_000, 5_000), Some(25));
    assert_eq!(event_mark_offset_ms(100, 75, 5_000, 4_975), Some(0));
}

#[test]
fn every_input_must_be_a_nonnegative_clock() {
    for field in 0..4 {
        for invalid in [-1, i64::MIN] {
            let mut clocks = [0; 4];
            clocks[field] = invalid;
            assert_eq!(
                event_mark_offset_ms(clocks[0], clocks[1], clocks[2], clocks[3]),
                None
            );
        }
    }
}

#[test]
fn difference_overflow_is_unavailable_instead_of_saturated() {
    assert_eq!(event_mark_offset_ms(0, i64::MAX, 1, 0), None);
    assert_eq!(event_mark_offset_ms(i64::MAX, 0, 0, 2), None);
    assert_eq!(event_mark_offset_ms(0, i64::MAX, 0, 0), Some(i64::MAX));
    assert_eq!(event_mark_offset_ms(i64::MAX, 0, 0, 1), Some(i64::MIN));
}

#[test]
fn marks_report_overflow_as_unavailable() {
    let replay = |position| TimingSample {
        position_ms: Some(position),
        duration_ms: Some(i64::MAX),
        buffered_ms: Some(position),
        live_offset_ms: None,
        target_live_offset_ms: None,
        window_start_ms: None,
        default_position_ms: None,
        live: false,
        dynamic: false,
        seekable: true,
        can_seek_default: true,
        playing_ad: false,
        ready: true,
        play_requested: true,
        playing: true,
        speed: PlaybackSpeed::Normal,
    };
    let mark = |side, a, b| EventMarksEvent::Mark {
        side,
        a: Some(replay(a)),
        b: Some(replay(b)),
        a_timeline: None,
        b_timeline: None,
    };
    let update = event_marks_apply(
        None,
        vec![
            mark(FeedSide::A, 0, 0),
            mark(FeedSide::B, i64::MAX, i64::MAX),
            EventMarksEvent::Offset {
                a: Some(replay(i64::MAX)),
                b: Some(replay(0)),
                a_timeline: None,
                b_timeline: None,
            },
        ],
    );
    assert_eq!(
        update.outcomes[2],
        EventMarksOutcome::Offset { offset_ms: None }
    );
}

#[test]
fn marked_alignment_refuses_unrepresentable_steps() {
    let live = TimingSample {
        position_ms: Some(20_500),
        duration_ms: Some(60_000),
        buffered_ms: Some(20_500),
        live_offset_ms: None,
        target_live_offset_ms: None,
        window_start_ms: Some(1_000_000),
        default_position_ms: None,
        live: true,
        dynamic: true,
        seekable: true,
        can_seek_default: true,
        playing_ad: false,
        ready: true,
        play_requested: false,
        playing: false,
        speed: PlaybackSpeed::Normal,
    };
    for delta in [i64::MIN, i64::MAX] {
        assert_eq!(
            marked_alignment_plan(Some(live), Some(live), delta).outcome,
            SeekOutcome::Unavailable
        );
    }
    let far = TimingSample {
        window_start_ms: Some(i64::MAX),
        ..live
    };
    let b = TimingSample {
        position_ms: Some(50_000),
        window_start_ms: Some(9_000_000),
        ..live
    };
    assert_eq!(
        marked_alignment_plan(Some(far), Some(b), -26_400).outcome,
        SeekOutcome::Unavailable
    );
}
