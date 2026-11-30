//! Convergence cases found in review: counters, deletions, restores,
//! decisions and records an app version can't store.

use std::collections::BTreeMap;

use serde_json::{Value, json};
use tachiai_sync::schema::{self, PROVIDER};
use tachiai_sync::{
    Decision, DeviceClock, Entry, Export, Item, Liveness, MergeInput, MergeOutcome, Record,
    RecordKey, Resolution, ReviewItem, State, Support, VersionVector, detect_local_changes, merge,
};

const A: &str = "a";
const B: &str = "b";
const C: &str = "c";
const ID: &str = "00000000-0000-0000-0000-000000000001";

fn key() -> RecordKey {
    RecordKey::new(PROVIDER, ID)
}

fn record(fields: &[(&str, Value, VersionVector)]) -> Record {
    let mut record = Record::new(PROVIDER, ID);
    for (name, value, vv) in fields {
        record
            .fields
            .insert((*name).into(), Entry::new(value.clone(), vv.clone()));
    }
    record
}

fn state(record: Record) -> State {
    let mut state = State::new();
    state.insert(record);
    state
}

fn merge_on(
    local: &State,
    remote: &State,
    local_device: &str,
    remote_device: &str,
    decisions: &[Decision],
) -> MergeOutcome {
    merge(MergeInput {
        local,
        remote,
        local_device,
        remote_device,
        decisions,
    })
}

fn export(values: Option<&[(&str, Value)]>, covered: &[&str]) -> Export {
    let mut export = Export::default();
    export.covered.insert(
        PROVIDER.into(),
        covered.iter().map(|name| name.to_string()).collect(),
    );
    if let Some(values) = values {
        export.records.insert(
            key(),
            values
                .iter()
                .map(|(name, value)| (name.to_string(), value.clone()))
                .collect::<BTreeMap<_, _>>(),
        );
    }
    export
}

fn change(
    previous: &State,
    values: Option<&[(&str, Value)]>,
    covered: &[&str],
    device: &str,
) -> State {
    let mut clock = DeviceClock::new(device);
    detect_local_changes(previous, &export(values, covered), &mut clock)
}

/// A deletion must not swallow an edit it never saw, even when the editing
/// device had changed another field of the record before.
#[test]
fn a_deletion_does_not_swallow_an_unseen_edit_to_another_field() {
    let synced = state(record(&[
        (
            "customName",
            json!("Sumo"),
            VersionVector::from([(A, 1), (C, 1)]),
        ),
        (
            "sourceLanguage",
            json!("auto"),
            VersionVector::from([(A, 1)]),
        ),
    ]));
    let covered = ["customName", "sourceLanguage"];
    let on_b = change(&synced, None, &covered, B);
    let on_c = change(
        &synced,
        Some(&[
            ("customName", json!("Sumo")),
            ("sourceLanguage", json!("ja")),
        ]),
        &covered,
        C,
    );
    let outcome = merge_on(&on_c, &on_b, C, B, &[]);
    assert_eq!(
        outcome.review,
        vec![ReviewItem::Deletion {
            record: key(),
            deleted_by: [B.to_owned()].into(),
            changed_by: [C.to_owned()].into(),
            changed_fields: vec!["sourceLanguage".into()],
        }]
    );
    assert!(outcome.merged.get(&key()).unwrap().is_present());
}

/// Restoring after a settled deletion must produce values newer than the ones
/// the deletion replaced, so a device that missed both doesn't win.
#[test]
fn a_restore_after_a_settled_deletion_beats_the_values_it_replaced() {
    let synced = state(record(&[(
        "customName",
        json!("Old"),
        VersionVector::from([(A, 1), (B, 1)]),
    )]));
    let covered = ["customName"];
    let deleted = change(&synced, None, &covered, B);
    let restored = change(&deleted, Some(&[("customName", json!("New"))]), &covered, B);
    for (local, remote, local_device, remote_device) in
        [(&synced, &restored, A, B), (&restored, &synced, B, A)]
    {
        let outcome = merge_on(local, remote, local_device, remote_device, &[]);
        assert!(outcome.review.is_empty());
        assert_eq!(
            outcome.merged.get(&key()).unwrap().value("customName"),
            Some(&json!("New"))
        );
    }
}

/// Once both devices store a pending deletion, they describe it identically
/// and a decision gives both the same result.
#[test]
fn both_devices_agree_on_a_pending_deletion_and_its_decision() {
    let one = VersionVector::from([(A, 1)]);
    let original = state(record(&[("customName", json!("Sumo"), one.clone())]));
    let covered = ["customName"];
    let on_a = change(&original, None, &covered, A);
    let on_b = change(
        &original,
        Some(&[("customName", json!("Grand"))]),
        &covered,
        B,
    );
    let first_a = merge_on(&on_a, &on_b, A, B, &[]).merged;
    let first_b = merge_on(&on_b, &on_a, B, A, &[]).merged;
    assert_eq!(first_a, first_b);
    assert_eq!(
        first_a.get(&key()).unwrap().liveness(),
        Liveness::PendingDeletion
    );

    // Next session, and a mixed one: one side settled, the other pending.
    for (left, right) in [(&first_a, &first_b), (&on_a, &first_b)] {
        let review_a = merge_on(left, right, A, B, &[]).review;
        let review_b = merge_on(right, left, B, A, &[]).review;
        assert_eq!(review_a, review_b);
        for resolution in [Resolution::Keep, Resolution::Delete] {
            let decision = Decision {
                item: Item::Deletion { record: key() },
                resolution: resolution.clone(),
                by: A.into(),
                counter: 9,
            };
            let resolved_a = merge_on(left, right, A, B, std::slice::from_ref(&decision)).merged;
            let resolved_b = merge_on(right, left, B, A, std::slice::from_ref(&decision)).merged;
            assert_eq!(resolved_a, resolved_b);
            assert_eq!(
                resolved_a.get(&key()).unwrap().is_present(),
                resolution == Resolution::Keep
            );
        }
    }
}

/// A Delete decision covers everything both sides had seen, including a field
/// conflict still open, so a stale copy can't reopen the deletion.
#[test]
fn a_delete_decision_with_an_open_field_conflict_converges() {
    let one = VersionVector::from([(A, 1)]);
    let mut on_a = record(&[("customName", json!("X"), one.bumped(A))]);
    on_a.deleted = Some(Entry::new(
        json!(true),
        VersionVector::from([(A, 1), (C, 1)]),
    ));
    let on_b = record(&[("customName", json!("Y"), one.bumped(B))]);
    let (a, b) = (state(on_a), state(on_b.clone()));
    let decision = Decision {
        item: Item::Deletion { record: key() },
        resolution: Resolution::Delete,
        by: A.into(),
        counter: 9,
    };
    let resolved_a = merge_on(&a, &b, A, B, std::slice::from_ref(&decision)).merged;
    let resolved_b = merge_on(&b, &a, B, A, std::slice::from_ref(&decision)).merged;
    assert_eq!(resolved_a, resolved_b);
    // A third device still holding B's edit doesn't bring the record back.
    let stale = merge_on(&resolved_a, &state(on_b), A, C, &[]);
    assert!(stale.review.is_empty());
    assert!(!stale.merged.get(&key()).unwrap().is_present());
}

/// A record this version can't store locally is missing from the export, and
/// that must not read as a deletion.
#[test]
fn an_unsupported_record_missing_from_the_export_is_kept() {
    let synced = state(record(&[(
        "service",
        json!("newtube"),
        VersionVector::from([(A, 1)]),
    )]));
    assert!(matches!(
        schema::check_record(synced.get(&key()).unwrap()),
        Ok(Support::Unsupported(_))
    ));
    let after = change(&synced, None, &["service"], B);
    assert_eq!(after, synced);
}

/// Three devices sync in a chain with a decision in the middle and end up identical.
#[test]
fn three_devices_converge_through_chained_syncs() {
    let one = VersionVector::from([(A, 1)]);
    let original = state(record(&[
        ("customName", json!("Sumo"), one.clone()),
        ("sourceLanguage", json!("auto"), one.clone()),
    ]));
    let covered = ["customName", "sourceLanguage"];
    let mut a = change(
        &original,
        Some(&[
            ("customName", json!("Grand Sumo")),
            ("sourceLanguage", json!("auto")),
        ]),
        &covered,
        A,
    );
    let mut b = change(
        &original,
        Some(&[
            ("customName", json!("Sumo")),
            ("sourceLanguage", json!("ja")),
        ]),
        &covered,
        B,
    );
    let mut c = change(&original, None, &covered, C);

    let sync = |left: &State, right: &State, l: &str, r: &str, decisions: &[Decision]| {
        (
            merge_on(left, right, l, r, decisions),
            merge_on(right, left, r, l, decisions),
        )
    };
    // A and B: different fields, so both edits survive.
    let (on_a, on_b) = sync(&a, &b, A, B, &[]);
    assert!(on_a.review.is_empty());
    (a, b) = (on_a.merged, on_b.merged);
    assert_eq!(a, b);
    // B and C: C's deletion meets both edits. The user keeps it, deciding on C.
    let (bc, _) = sync(&b, &c, B, C, &[]);
    assert_eq!(bc.review.len(), 1);
    let mut clock = DeviceClock::new(C);
    clock.observe(&c);
    let keep = Decision::new(
        Item::Deletion { record: key() },
        Resolution::Keep,
        &mut clock,
    );
    let (bc, cb) = sync(&b, &c, B, C, std::slice::from_ref(&keep));
    (b, c) = (bc.merged, cb.merged);
    assert_eq!(b, c);
    // C and A: A learns the decision without being asked.
    let (ca, ac) = sync(&c, &a, C, A, &[]);
    assert!(ca.review.is_empty() && ac.review.is_empty());
    (c, a) = (ca.merged, ac.merged);
    assert_eq!(a, b);
    assert_eq!(b, c);
    let provider = a.get(&key()).unwrap();
    assert!(provider.is_present());
    assert_eq!(provider.value("customName"), Some(&json!("Grand Sumo")));
    assert_eq!(provider.value("sourceLanguage"), Some(&json!("ja")));
}
