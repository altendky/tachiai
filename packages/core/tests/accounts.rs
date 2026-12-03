//! Account schedules at the limits the JSON vectors cannot carry (values
//! outside JavaScript's safe-integer range) and the policy's own consistency.

use tachiai_core::*;

fn generation(accepted_wall_ms: i64, expires_wall_ms: i64) -> AbemaGrantGeneration {
    AbemaGrantGeneration {
        generation: 1,
        accepted_wall_ms,
        expires_wall_ms,
    }
}

fn running(generation: AbemaGrantGeneration, due_wall_ms: i64, attempts: i32) -> AbemaRenewalPlan {
    AbemaRenewalPlan {
        generation,
        due_wall_ms,
        attempts,
        early_attempts: 0,
        disposition: AbemaRenewalDisposition::Running,
    }
}

#[test]
fn the_policy_matches_the_rules_it_describes() {
    let policy = abema_renewal_policy();
    assert_eq!(policy.early_steps_ms[0], policy.lead_ms);
    let long = generation(0, 4 * 3_600_000);
    assert_eq!(
        abema_renewal_due_times(long),
        policy
            .early_steps_ms
            .iter()
            .map(|step| long.expires_wall_ms - step)
            .collect::<Vec<_>>()
    );
    let twitch = twitch_account_policy();
    assert_eq!(
        twitch_device_challenge(
            TwitchNumberField::Integer { value: 60 },
            TwitchNumberField::Omitted
        )
        .map(|timing| timing.interval_ms),
        Some(twitch.device_default_interval_ms)
    );
    assert_eq!(
        twitch_maintenance_retry_at_ms(0),
        twitch.maintenance_retry_ms
    );
    assert_eq!(twitch_admission_deadline_ms(0), Some(twitch.acceptance_ms));
}

#[test]
fn an_expired_retry_past_the_range_defers_as_a_failure() {
    let grant = generation(1_000, 10_000);
    let attempt = AbemaRenewalAttempt {
        number: 1,
        early: false,
    };
    for due in [i64::MAX - 120_000 + 1, i64::MAX] {
        let settled = abema_renewal_settle(
            running(grant, due, 1),
            attempt,
            AbemaRenewalDisposition::DeferredFailure,
            10_000,
            true,
        )
        .expect("a settlement");
        assert_eq!(
            settled.plan.disposition,
            AbemaRenewalDisposition::DeferredFailure
        );
        assert!(!settled.reschedule);
    }
    let settled = abema_renewal_settle(
        running(grant, i64::MAX - 120_000, 1),
        attempt,
        AbemaRenewalDisposition::DeferredFailure,
        10_000,
        true,
    )
    .expect("a settlement");
    assert_eq!(settled.plan.due_wall_ms, i64::MAX);
    assert_eq!(settled.plan.disposition, AbemaRenewalDisposition::Retry);
}

#[test]
fn renewal_arithmetic_wraps_like_android_long() {
    // Kotlin's Long arithmetic wraps; the rules keep that at the limits.
    assert!(!abema_renewal_lead_reached(i64::MIN, i64::MIN, 900_000));
    assert!(abema_renewal_lead_reached(i64::MIN, i64::MIN, 0));
    let times = abema_renewal_due_times(generation(i64::MIN, i64::MAX));
    assert_eq!(
        times,
        vec![i64::MAX - 900_000, i64::MAX - 600_000, i64::MAX - 300_000]
    );
    assert_eq!(
        abema_renewal_timer_wait_ms(i64::MAX, 300_000),
        Some(300_000)
    );
    assert_eq!(abema_renewal_timer_wait_ms(i64::MIN, 300_000), Some(0));

    // A deadline near the start of the range wraps below the minimum attempt.
    let failed = abema_renewal_retry_apply(
        abema_renewal_policy().retry,
        None,
        vec![
            AbemaRenewalRetryEvent::Completed {
                now_ms: Some(0),
                success: false,
                reason: Some(AbemaRenewalRetryReason::TemporaryFailure),
            },
            AbemaRenewalRetryEvent::Decide {
                now_ms: Some(2_000),
                deadline_ms: i64::MIN,
            },
        ],
    );
    assert_eq!(
        failed.outcomes[1],
        AbemaRenewalRetryOutcome::Relaunch {
            attempt: 1,
            reason: AbemaRenewalRetryReason::TemporaryFailure,
        }
    );
}

#[test]
fn twitch_deadlines_refuse_the_end_of_the_range() {
    assert_eq!(
        twitch_validation_deadline_ms(i64::MAX - 3_600_000 + 1, None),
        None
    );
    assert_eq!(
        twitch_validation_deadline_ms(i64::MAX - 3_600_000, None),
        Some(i64::MAX)
    );
    assert_eq!(
        twitch_admission_deadline_ms(i64::MAX - 30_000),
        Some(i64::MAX)
    );
    assert_eq!(twitch_admission_deadline_ms(i64::MAX - 29_999), None);
    assert_eq!(twitch_maintenance_retry_at_ms(i64::MAX - 1), i64::MAX);
    assert_eq!(twitch_device_deadline_ms(i64::MAX, 1), None);
    assert_eq!(
        twitch_device_acceptance(i64::MAX - 1_000, Some(2_000)),
        None
    );
    assert_eq!(twitch_device_acceptance(i64::MAX - 29_999, None), None);
    assert_eq!(
        twitch_device_wait(i64::MIN, i64::MAX, 5_000),
        TwitchDeviceWait::Wait { ms: 1 }
    );
    assert_eq!(
        twitch_validation_proof(i64::MAX - 3_600_000 + 1, i64::MAX, i64::MAX),
        TwitchValidationProof::Invalid
    );
    assert_eq!(
        twitch_validation_proof(i64::MAX - 3_600_000, i64::MAX, i64::MAX - 1),
        TwitchValidationProof::Current
    );
}

#[test]
fn twitch_lifetimes_beyond_32_bits_are_refused() {
    for value in [i64::MAX, i64::MIN, i64::from(i32::MAX) + 1] {
        let field = TwitchNumberField::Integer { value };
        assert_ne!(twitch_lifetime_shape(field), TwitchLifetimeShape::Positive);
        assert_eq!(
            twitch_device_challenge(field, TwitchNumberField::Omitted),
            None
        );
        let outcome = twitch_token_response(TwitchTokenResponse {
            status: 200,
            error_fields: false,
            token_type: Some("bearer".to_owned()),
            scope: Some(vec![twitch_account_policy().catalog_scope]),
            credentials_valid: true,
            expires_in: field,
        });
        assert_eq!(
            outcome,
            TwitchResponseOutcome::Failed {
                failure: TwitchAuthFailure::InvalidResponse
            }
        );
    }
}
