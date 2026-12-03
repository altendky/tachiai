//! Feed engine behavior at the signed 64-bit limits, which the conformance
//! vectors cannot carry (JavaScript safe integers only). Clock arithmetic
//! wraps as the Android implementation's `Long` arithmetic did; nothing
//! panics.

use tachiai_core::*;

fn sample(now: i64, clock: i64) -> FeedPlaybackSample {
    FeedPlaybackSample {
        observed_at_ms: now,
        sample_age_ms: 0,
        released: false,
        activity: PlayerActivity::Ready,
        playing: true,
        play_when_ready: true,
        suppressed: false,
        error: false,
        clock_ms: Some(clock),
        live_clock: Some(true),
        rendered_frames: Some(1),
        decoder_generation: Some(1),
    }
}

fn network_failure(now_ms: i64) -> FeedAutoRecoveryEvent {
    FeedAutoRecoveryEvent::Failed {
        member: Some(1),
        failure: FeedFailure::new(FeedFailureReason::NetworkFailed),
        evidence: FeedFailureEvidence {
            transport: Some(MediaTransportEvidence {
                stage: MediaFailureStage::RequestOpen,
                age_ms: 0,
                failure: TransportFailure::Unknown,
                cause: TransportCause::Io,
                local_cancellation: false,
            }),
            http: None,
            player: None,
            period_boundary_age_ms: None,
        },
        live: true,
        allow_recovery: true,
        restore_offset: true,
        now_ms,
        authorization_refresh_supported: false,
        transient_account_readiness: false,
        request: 1,
    }
}

#[test]
fn an_attempt_deadline_past_the_clock_range_fails_closed() {
    let applied = feed_auto_recovery_apply(
        None,
        vec![
            FeedAutoRecoveryEvent::Observe {
                member: Some(1),
                sample: Some(sample(i64::MAX, 1)),
                now_ms: i64::MAX,
                blocked: false,
                playing_ad: false,
            },
            network_failure(i64::MAX),
        ],
    );
    assert_eq!(
        applied.outcomes[1],
        FeedAutoRecoveryOutcome::Decision {
            decision: FeedAutoRecoveryDecision::Skipped
        }
    );
    assert_eq!(applied.state.pending, None);
}

#[test]
fn waiting_schedules_at_extreme_clocks_without_panicking() {
    for (elapsed, epoch, start) in [
        (i64::MAX, i64::MAX, Some(MAX_SCHEDULED_START_EPOCH_MS)),
        (0, i64::MIN, Some(1)),
        (i64::MAX - 1, 0, None),
    ] {
        let applied = feed_waiting_apply(
            None,
            vec![
                FeedWaitingEvent::Signal {
                    signal: FeedWaitingSignal {
                        kind: FeedWaitingKind::Occurrence,
                        start_epoch_ms: start,
                        not_open: false,
                    },
                    looked_up: true,
                    now_elapsed_ms: elapsed,
                    now_epoch_ms: epoch,
                    jitter: JITTER_SCALE,
                },
                FeedWaitingEvent::TransientFailure {
                    rate_limited: true,
                    now_elapsed_ms: elapsed,
                    now_epoch_ms: epoch,
                    jitter: i64::MAX,
                },
            ],
        );
        assert!(applied.state.active);
    }
}

#[test]
fn a_waiting_message_far_from_now_does_not_panic() {
    let message = feed_waiting_message(
        FeedWaitingKind::Channel,
        Some(i64::MAX),
        None,
        i64::MIN,
        Some(FeedWaitingProgram {
            start_epoch_ms: i64::MAX,
            end_epoch_ms: i64::MAX,
            now: false,
        }),
        false,
    );
    assert!(matches!(message.line, FeedWaitingLine::StartsAt { .. }));
    assert_eq!(
        waiting_remaining(i64::MAX),
        WaitingRemaining::Seconds {
            seconds: i64::MAX.wrapping_add(999) / 1000
        }
    );
}

#[test]
fn schedule_lookups_at_extreme_clocks_do_not_panic() {
    let applied = feed_airing_apply(
        None,
        vec![
            FeedAiringEvent::Begin {
                now_elapsed_ms: i64::MAX,
                now_epoch_ms: i64::MIN,
                lookup: 1,
            },
            FeedAiringEvent::Complete {
                lookup: 1,
                result: FeedAiringResult::Failed {
                    retry_at_epoch_ms: Some(i64::MAX),
                },
                now_elapsed_ms: i64::MAX,
                now_epoch_ms: i64::MIN,
            },
            FeedAiringEvent::Begin {
                now_elapsed_ms: i64::MIN,
                now_epoch_ms: i64::MAX,
                lookup: 2,
            },
        ],
    );
    assert_eq!(applied.state.failures, 1);
    let found = feed_airing_apply(
        None,
        vec![
            FeedAiringEvent::Begin {
                now_elapsed_ms: 0,
                now_epoch_ms: 0,
                lookup: 1,
            },
            FeedAiringEvent::Complete {
                lookup: 1,
                result: FeedAiringResult::Found {
                    airing: FeedAiring {
                        current: Some(FeedAiringProgram {
                            start_epoch_ms: i64::MIN,
                            end_epoch_ms: i64::MAX,
                        }),
                        next: None,
                    },
                },
                now_elapsed_ms: i64::MAX,
                now_epoch_ms: 0,
            },
            FeedAiringEvent::Start {
                now_epoch_ms: i64::MAX,
            },
        ],
    );
    assert_eq!(
        found.outcomes[2],
        FeedAiringOutcome::Start {
            epoch_ms: Some(i64::MIN)
        }
    );
}
