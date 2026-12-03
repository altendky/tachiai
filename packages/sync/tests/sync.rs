use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};
use tachiai_sync::schema::{self, CURRENT, PROVIDER, ROUTE, STREAM};
use tachiai_sync::{
    Change, Compatibility, Decision, DeviceClock, Document, DocumentError, Entry, Export, Item,
    Liveness, MergeInput, Record, RecordKey, Resolution, ReviewItem, SchemaVersion, State, Support,
    VersionVector, Violation, changes, detect_local_changes, merge, prune_tombstones,
};

const TV: &str = "tv-0001";
const PHONE: &str = "phone-0002";
const ABEMA: &str = "00000000-0000-0000-0000-000000000001";
const STREAM_ID: &str = "6f1c8a52-1d3e-4b8c-9a7e-2c1b0f9d8e71";

fn provider_key() -> RecordKey {
    RecordKey::new(PROVIDER, ABEMA)
}

fn record(kind: &str, id: &str, fields: &[(&str, Value, VersionVector)]) -> Record {
    let mut record = Record::new(kind, id);
    for (name, value, vv) in fields {
        record
            .fields
            .insert((*name).to_owned(), Entry::new(value.clone(), vv.clone()));
    }
    record
}

fn state(records: impl IntoIterator<Item = Record>) -> State {
    let mut state = State::new();
    for record in records {
        state.insert(record);
    }
    state
}

fn abema(custom: Value, custom_vv: VersionVector) -> Record {
    record(
        PROVIDER,
        ABEMA,
        &[
            ("service", json!("abema"), VersionVector::from([(TV, 1)])),
            (
                "defaultName",
                json!("ABEMA"),
                VersionVector::from([(TV, 1)]),
            ),
            ("customName", custom, custom_vv),
        ],
    )
}

fn merge_on(
    local: &State,
    remote: &State,
    local_device: &str,
    remote_device: &str,
    decisions: &[Decision],
) -> tachiai_sync::MergeOutcome {
    merge(MergeInput {
        local,
        remote,
        local_device,
        remote_device,
        decisions,
    })
}

/// Both devices run the merge with themselves as the local side.
fn merge_both(
    tv: &State,
    phone: &State,
    decisions: &[Decision],
) -> (tachiai_sync::MergeOutcome, tachiai_sync::MergeOutcome) {
    (
        merge_on(tv, phone, TV, PHONE, decisions),
        merge_on(phone, tv, PHONE, TV, decisions),
    )
}

#[test]
fn a_change_on_one_device_applies_and_both_devices_agree() {
    let base = VersionVector::from([(TV, 1)]);
    let tv = state([abema(json!("Sumo"), base.bumped(TV))]);
    let phone = state([abema(json!(null), base)]);
    let (on_tv, on_phone) = merge_both(&tv, &phone, &[]);
    assert!(on_tv.review.is_empty() && on_phone.review.is_empty());
    assert_eq!(on_tv.merged, on_phone.merged);
    assert_eq!(
        on_phone
            .merged
            .get(&provider_key())
            .unwrap()
            .value("customName"),
        Some(&json!("Sumo"))
    );
}

#[test]
fn changes_to_different_fields_both_survive() {
    let one = VersionVector::from([(TV, 1)]);
    let mut tv_record = abema(json!("Sumo"), one.bumped(TV));
    tv_record.fields.insert(
        "sourceLanguage".into(),
        Entry::new(json!("auto"), one.clone()),
    );
    let mut phone_record = abema(json!(null), one.clone());
    phone_record.fields.insert(
        "sourceLanguage".into(),
        Entry::new(json!("ja"), one.bumped(PHONE)),
    );
    let (on_tv, on_phone) = merge_both(&state([tv_record]), &state([phone_record]), &[]);
    assert!(on_tv.review.is_empty());
    assert_eq!(on_tv.merged, on_phone.merged);
    let merged = on_tv.merged.get(&provider_key()).unwrap();
    assert_eq!(
        (merged.value("customName"), merged.value("sourceLanguage")),
        (Some(&json!("Sumo")), Some(&json!("ja")))
    );
}

#[test]
fn the_same_change_on_both_devices_is_not_a_conflict() {
    let one = VersionVector::from([(TV, 1)]);
    let tv = state([abema(json!("Sumo"), one.bumped(TV))]);
    let phone = state([abema(json!("Sumo"), one.bumped(PHONE))]);
    let (on_tv, on_phone) = merge_both(&tv, &phone, &[]);
    assert!(on_tv.review.is_empty());
    assert_eq!(on_tv.merged, on_phone.merged);
}

#[test]
fn concurrent_different_values_need_a_choice_and_resolve_identically() {
    let one = VersionVector::from([(TV, 1)]);
    let tv = state([abema(json!("Sumo"), one.bumped(TV))]);
    let phone = state([abema(json!("Grand Sumo"), one.bumped(PHONE))]);

    let (on_tv, on_phone) = merge_both(&tv, &phone, &[]);
    assert_eq!(
        on_tv.review,
        vec![ReviewItem::Field {
            record: provider_key(),
            field: "customName".into(),
            local: json!("Sumo"),
            remote: json!("Grand Sumo")
        }]
    );
    // Undecided: each device keeps its own value, so the conflict returns next time.
    assert_eq!(
        on_tv
            .merged
            .get(&provider_key())
            .unwrap()
            .value("customName"),
        Some(&json!("Sumo"))
    );
    assert_eq!(
        on_phone
            .merged
            .get(&provider_key())
            .unwrap()
            .value("customName"),
        Some(&json!("Grand Sumo"))
    );
    assert_eq!(
        merge_both(&on_tv.merged, &on_phone.merged, &[])
            .0
            .review
            .len(),
        1
    );

    for resolution in [
        Resolution::Device(PHONE.into()),
        Resolution::Value(json!("Grand Sumo (TV)")),
    ] {
        // The choice is made on the TV and sent to the phone.
        let decision = Decision {
            item: on_tv.review[0].item(),
            resolution: resolution.clone(),
            by: TV.into(),
            counter: 5,
        };
        let (on_tv, on_phone) = merge_both(&tv, &phone, std::slice::from_ref(&decision));
        assert!(on_tv.review.is_empty() && on_phone.review.is_empty());
        assert_eq!(on_tv.merged, on_phone.merged);
        let expected = match resolution {
            Resolution::Value(value) => value,
            _ => json!("Grand Sumo"),
        };
        assert_eq!(
            on_tv
                .merged
                .get(&provider_key())
                .unwrap()
                .value("customName"),
            Some(&expected)
        );
        // The resolution is a newer change, so later syncs accept it silently.
        let later = merge_both(&on_tv.merged, &phone, &[]).0;
        assert!(later.review.is_empty());
    }
}

#[test]
fn a_deletion_that_saw_every_edit_applies_without_asking() {
    let one = VersionVector::from([(TV, 1)]);
    let phone_before = state([abema(json!(null), one.clone())]);
    let mut export = Export::default();
    export
        .covered
        .insert(PROVIDER.into(), ["customName".to_owned()].into());
    let phone = detect_local_changes(&phone_before, &export, &mut DeviceClock::new(PHONE));
    assert_eq!(
        phone.get(&provider_key()).unwrap().liveness(),
        Liveness::Deleted
    );

    let (on_tv, on_phone) = merge_both(&phone_before, &phone, &[]);
    assert!(on_tv.review.is_empty());
    assert_eq!(on_tv.merged, on_phone.merged);
    assert!(!on_tv.merged.get(&provider_key()).unwrap().is_present());
}

#[test]
fn delete_versus_edit_is_kept_until_the_user_chooses() {
    let one = VersionVector::from([(TV, 1)]);
    let tv = state([abema(json!("Sumo"), one.bumped(TV))]);
    let mut deleted = abema(json!(null), one.clone());
    deleted.deleted = Some(Entry::new(json!(true), one.bumped(PHONE)));
    deleted.fields.clear();
    let phone = state([deleted]);

    let (on_tv, on_phone) = merge_both(&tv, &phone, &[]);
    // Both devices describe the conflict identically, naming who did what.
    let expected = vec![ReviewItem::Deletion {
        record: provider_key(),
        deleted_by: [PHONE.to_owned()].into(),
        changed_by: [TV.to_owned()].into(),
        changed_fields: vec!["customName".into()],
    }];
    assert_eq!(on_tv.review, expected);
    assert_eq!(on_phone.review, expected);
    for outcome in [&on_tv, &on_phone] {
        let record = outcome.merged.get(&provider_key()).unwrap();
        assert_eq!(record.liveness(), Liveness::PendingDeletion);
        assert!(record.is_present());
    }

    // While pending, the record stays in local storage. Exporting it again is
    // not a restore, so the next sync still asks.
    let mut export = Export::default();
    export
        .covered
        .insert(PROVIDER.into(), ["customName".to_owned()].into());
    export.records.insert(
        provider_key(),
        BTreeMap::from([("customName".to_owned(), json!("Sumo"))]),
    );
    let phone_again = detect_local_changes(&on_phone.merged, &export, &mut DeviceClock::new(PHONE));
    assert_eq!(
        merge_both(&on_tv.merged, &phone_again, &[]).0.review.len(),
        1
    );

    for (resolution, present) in [(Resolution::Keep, true), (Resolution::Delete, false)] {
        let decision = Decision {
            item: Item::Deletion {
                record: provider_key(),
            },
            resolution,
            by: PHONE.into(),
            counter: 5,
        };
        let (on_tv, on_phone) = merge_both(&tv, &phone, std::slice::from_ref(&decision));
        assert!(on_tv.review.is_empty());
        assert_eq!(on_tv.merged, on_phone.merged);
        let record = on_tv.merged.get(&provider_key()).unwrap();
        assert_eq!(record.is_present(), present);
        assert!(merge_both(&on_tv.merged, &tv, &[]).0.review.is_empty());
    }
    // "This" and "that" are sent as Keep or Delete; a device choice stays open.
    let relative = Decision {
        item: Item::Deletion {
            record: provider_key(),
        },
        resolution: Resolution::Device(PHONE.into()),
        by: PHONE.into(),
        counter: 5,
    };
    assert_eq!(merge_both(&tv, &phone, &[relative]).0.review.len(), 1);
}

#[test]
fn an_older_app_carries_fields_and_records_it_does_not_know() {
    let one = VersionVector::from([(TV, 1)]);
    // A newer TV app writes a field and a record type this version lacks.
    let mut newer = abema(json!(null), one.clone());
    newer.fields.insert(
        "accentColor".into(),
        Entry::new(json!("#ff8800"), one.clone()),
    );
    let future = record(
        "watchParty",
        "8b0e1c43-2f6a-4d8e-b1c9-7a3e5d0f2b64",
        &[("host", json!("tv"), one.clone())],
    );
    let tv = state([newer, future.clone()]);

    // The older phone syncs it, renames the provider locally and exports only
    // the fields it stores.
    let phone_synced = merge_on(&State::new(), &tv, PHONE, TV, &[]).merged;
    let mut export = Export::default();
    export.covered.insert(
        PROVIDER.into(),
        ["service", "defaultName", "customName"]
            .map(String::from)
            .into(),
    );
    export.records.insert(
        provider_key(),
        BTreeMap::from([
            ("service".to_owned(), json!("abema")),
            ("defaultName".to_owned(), json!("ABEMA")),
            ("customName".to_owned(), json!("Sumo")),
        ]),
    );
    let phone = detect_local_changes(&phone_synced, &export, &mut DeviceClock::new(PHONE));
    let provider = phone.get(&provider_key()).unwrap();
    assert_eq!(provider.value("accentColor"), Some(&json!("#ff8800")));
    assert!(!schema::is_known_field(PROVIDER, "accentColor"));
    assert_eq!(schema::check_record(&future).unwrap(), Support::UnknownType);

    // Round trip: the TV gets the rename and keeps everything it wrote.
    let back = merge_on(&tv, &phone, TV, PHONE, &[]);
    assert!(back.review.is_empty());
    let provider = back.merged.get(&provider_key()).unwrap();
    assert_eq!(provider.value("customName"), Some(&json!("Sumo")));
    assert_eq!(provider.value("accentColor"), Some(&json!("#ff8800")));
    assert_eq!(back.merged.get(&future.key()), Some(&future));
}

#[test]
fn unknown_values_are_unsupported_not_invalid() {
    let one = VersionVector::from([(TV, 1)]);
    let mut provider = abema(json!(null), one.clone());
    provider
        .fields
        .insert("service".into(), Entry::new(json!("newtube"), one.clone()));
    assert_eq!(
        schema::check_record(&provider).unwrap(),
        Support::Unsupported("service newtube".into())
    );

    let route = record(
        ROUTE,
        "3f9c2b1a-7d4e-4c8b-a1f2-9e0d3c5b7a61",
        &[
            ("name", json!("Tokyo"), one.clone()),
            ("protocol", json!("wireguard2"), one.clone()),
        ],
    );
    assert!(matches!(
        schema::check_record(&route).unwrap(),
        Support::Unsupported(_)
    ));

    for (field, value) in [
        ("customName", json!(" padded")),
        ("customName", json!("")),
        ("routes", json!([{ "route": "nope" }])),
        ("routes", json!([{ "system": true }, { "system": true }])),
    ] {
        let mut bad = abema(json!(null), one.clone());
        bad.fields
            .insert(field.into(), Entry::new(value, one.clone()));
        assert!(schema::check_record(&bad).is_err(), "{field}");
    }

    let stream = record(
        STREAM,
        STREAM_ID,
        &[
            ("provider", json!(ABEMA), one.clone()),
            (
                "resource",
                json!({ "kind": "slot", "identity": "abema-sumo/abc", "intent": "broadcast" }),
                one.clone(),
            ),
            ("title", json!("大相撲"), one.clone()),
            (
                "quality",
                json!({ "video": { "codec": "avc", "width": 1920, "height": 1080 }, "audio": null }),
                one.clone(),
            ),
        ],
    );
    assert_eq!(schema::check_record(&stream).unwrap(), Support::Supported);
}

#[test]
fn version_compatibility_follows_the_previous_major_rule() {
    let v = |major, minor| SchemaVersion { major, minor };
    assert_eq!(
        schema::compatibility(v(1, 0), v(1, 4)),
        Compatibility::Compatible
    );
    assert_eq!(
        schema::compatibility(v(2, 0), v(1, 9)),
        Compatibility::Compatible
    );
    assert_eq!(
        schema::compatibility(v(1, 0), v(2, 0)),
        Compatibility::Compatible
    );
    assert_eq!(
        schema::compatibility(v(1, 0), v(3, 0)),
        Compatibility::UpdateLocal
    );
    assert_eq!(
        schema::compatibility(v(3, 0), v(1, 0)),
        Compatibility::UpdateRemote
    );
}

#[test]
fn documents_round_trip_and_invalid_ones_are_rejected() {
    let one = VersionVector::from([(TV, 1)]);
    let document = Document::new(CURRENT, TV, &state([abema(json!("Sumo"), one.clone())]));
    let parsed = Document::parse(&document.to_bytes()).unwrap();
    assert_eq!(parsed, document);
    assert_eq!(
        parsed
            .state()
            .get(&provider_key())
            .unwrap()
            .value("customName"),
        Some(&json!("Sumo"))
    );

    let encoded: Value = serde_json::from_slice(&document.to_bytes()).unwrap();
    let mutate = |change: &dyn Fn(&mut Value)| {
        let mut value = encoded.clone();
        change(&mut value);
        Document::parse(&serde_json::to_vec(&value).unwrap())
    };
    assert_eq!(
        mutate(&|v| v["format"] = json!("other")),
        Err(DocumentError::WrongFormat)
    );
    assert_eq!(
        mutate(&|v| v["device"] = json!("TV One")),
        Err(DocumentError::InvalidDevice)
    );
    assert_eq!(
        mutate(&|v| v["extra"] = json!(1)),
        Err(DocumentError::Malformed)
    );
    assert!(matches!(
        mutate(&|v| v["records"][0]["fields"]["customName"]["vv"] = json!({ "tv-0001": 0 })),
        Err(DocumentError::InvalidField(..))
    ));
    assert!(matches!(
        mutate(&|v| v["records"][0]["fields"]["customName"]["vv"] = json!({})),
        Err(DocumentError::InvalidField(..))
    ));
    assert!(matches!(
        mutate(&|v| v["records"][0]["deleted"] = json!({ "value": "yes", "vv": { "tv-0001": 1 } })),
        Err(DocumentError::InvalidField(..))
    ));
    assert!(matches!(
        mutate(&|v| {
            let copy = v["records"][0].clone();
            v["records"].as_array_mut().unwrap().push(copy);
        }),
        Err(DocumentError::DuplicateRecord(_))
    ));
    assert!(matches!(
        mutate(&|v| v["records"][0]["fields"]["Bad-Name"] =
            json!({ "value": 1, "vv": { "tv-0001": 1 } })),
        Err(DocumentError::InvalidField(..))
    ));
    assert_eq!(
        Document::parse(&vec![b' '; tachiai_sync::document::MAX_DOCUMENT_BYTES + 1]),
        Err(DocumentError::TooLarge)
    );
}

#[test]
fn merging_separate_setups_reports_broken_uniqueness_rules() {
    let one = VersionVector::from([(TV, 1)]);
    let second = "9d2f4e6a-1b3c-4d5e-8f7a-0b1c2d3e4f5a";
    let mut other = abema(json!("abema"), VersionVector::from([(PHONE, 1)]));
    other.id = second.into();
    let resource = json!({ "kind": "channel", "identity": "abema-sumo", "intent": "channel" });
    let stream = |id: &str, device: &str| {
        let vv = VersionVector::from([(device, 1)]);
        record(
            STREAM,
            id,
            &[
                ("provider", json!(ABEMA), vv.clone()),
                ("resource", resource.clone(), vv.clone()),
                ("title", json!("Sumo"), vv),
            ],
        )
    };
    let tv = state([abema(json!(null), one), stream(STREAM_ID, TV)]);
    let phone = state([other, stream("1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d", PHONE)]);
    let merged = merge_on(&tv, &phone, TV, PHONE, &[]).merged;
    let violations = schema::violations(&merged);
    assert!(violations.contains(&Violation::DuplicateProviderName {
        service: "abema".into(),
        name: "abema".into(),
        providers: vec![ABEMA.into(), second.into()],
    }));
    assert!(
        violations
            .iter()
            .any(|v| matches!(v, Violation::DuplicateStream { streams, .. } if streams.len() == 2))
    );
}

#[test]
fn order_keeps_the_chosen_order_and_appends_missing_items_deterministically() {
    let present: BTreeSet<String> = ["c", "a", "b", "d"].map(String::from).into();
    let order = json!(["d", "gone", "b", "d"]);
    assert_eq!(
        schema::normalized_order(Some(&order), &present),
        ["d", "b", "a", "c"]
    );
    assert_eq!(
        schema::normalized_order(None, &present),
        ["a", "b", "c", "d"]
    );
}

#[test]
fn local_edits_are_detected_against_the_last_sync() {
    let one = VersionVector::from([(TV, 1)]);
    let previous = state([abema(json!(null), one.clone())]);
    let mut export = Export::default();
    export.covered.insert(
        PROVIDER.into(),
        ["service", "defaultName", "customName"]
            .map(String::from)
            .into(),
    );
    export.covered.insert(
        STREAM.into(),
        ["provider", "title"].map(String::from).into(),
    );
    let fields = |custom: Value| {
        BTreeMap::from([
            ("service".to_owned(), json!("abema")),
            ("defaultName".to_owned(), json!("ABEMA")),
            ("customName".to_owned(), custom),
        ])
    };
    export.records.insert(provider_key(), fields(json!("Sumo")));
    export.records.insert(
        RecordKey::new(STREAM, STREAM_ID),
        BTreeMap::from([
            ("provider".to_owned(), json!(ABEMA)),
            ("title".to_owned(), json!("Sumo")),
        ]),
    );

    let current = detect_local_changes(&previous, &export, &mut DeviceClock::new(PHONE));
    let provider = current.get(&provider_key()).unwrap();
    let renamed = &provider.fields["customName"].vv;
    assert!(renamed.covers(&one) && renamed.get(PHONE) > 0);
    assert_eq!(
        provider.fields["service"].vv, one,
        "unchanged fields keep their history"
    );
    let added = &current
        .get(&RecordKey::new(STREAM, STREAM_ID))
        .unwrap()
        .fields["title"]
        .vv;
    assert_eq!(added.devices().collect::<Vec<_>>(), [PHONE]);
    assert_ne!(
        added.get(PHONE),
        renamed.get(PHONE),
        "every change gets its own tick"
    );
    assert_eq!(
        changes(&previous, &current),
        vec![
            (provider_key(), Change::Changed(vec!["customName".into()])),
            (RecordKey::new(STREAM, STREAM_ID), Change::Added),
        ]
    );

    // Deleting locally, then restoring, are both changes.
    export.records.remove(&provider_key());
    let deleted = detect_local_changes(&current, &export, &mut DeviceClock::new(PHONE));
    assert_eq!(
        deleted.get(&provider_key()).unwrap().liveness(),
        Liveness::Deleted
    );
    assert_eq!(
        changes(&current, &deleted),
        vec![(provider_key(), Change::Removed)]
    );
    export.records.insert(provider_key(), fields(json!("Sumo")));
    let restored = detect_local_changes(&deleted, &export, &mut DeviceClock::new(PHONE));
    assert!(restored.get(&provider_key()).unwrap().is_present());
    assert!(
        merge_on(&deleted, &restored, TV, PHONE, &[])
            .merged
            .get(&provider_key())
            .unwrap()
            .is_present()
    );
}

#[test]
fn tombstones_are_dropped_once_every_peer_has_seen_them() {
    let mut deleted = Record::new(PROVIDER, ABEMA);
    deleted.deleted = Some(Entry::new(json!(true), VersionVector::from([(PHONE, 2)])));
    let mut mine = state([deleted.clone()]);
    let seen = state([deleted.clone()]);
    let unseen = State::new();
    assert_eq!(prune_tombstones(&mut mine, &[&seen, &unseen]), 0);
    assert_eq!(prune_tombstones(&mut mine, &[&seen]), 1);
    assert!(mine.is_empty());
}

#[test]
fn text_follows_the_model_rule() {
    let one = VersionVector::from([(TV, 1)]);
    let check = |name: Value| {
        let mut provider = abema(json!(null), one.clone());
        provider
            .fields
            .insert("customName".into(), Entry::new(name, one.clone()));
        schema::check_record(&provider).is_ok()
    };
    // Lengths are UTF-16 code units, as Kotlin and JavaScript count them.
    assert!(check(json!("a".repeat(62) + "😀")));
    assert!(!check(json!("a".repeat(63) + "😀")));
    assert!(check(json!("あ".repeat(64))));
    // BMP format characters are refused; supplementary ones (flag tags) are not.
    assert!(!check(json!("Sumo\u{200B}")));
    assert!(!check(json!("\u{FEFF}Sumo")));
    assert!(check(json!(
        "🏴\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}"
    )));
    assert!(!check(json!("Sumo\u{0085}")));
    assert!(!check(json!("Sumo\u{00A0}")));
}

#[test]
fn a_retired_or_new_service_is_carried_as_unsupported() {
    let one = VersionVector::from([(TV, 1)]);
    let mut provider = abema(json!(null), one.clone());
    provider
        .fields
        .insert("service".into(), Entry::new(json!("youtube"), one.clone()));
    assert_eq!(
        schema::check_record(&provider).unwrap(),
        Support::Unsupported("service youtube".into())
    );
}

#[test]
fn merged_counts_above_the_model_limits_need_review() {
    let one = VersionVector::from([(TV, 1)]);
    let provider = |index: usize| {
        let mut record = abema(json!(format!("ABEMA {index}")), one.clone());
        record.id = format!("00000000-0000-4000-8000-{index:012x}");
        record
    };
    let stream = |index: usize| {
        record(
            STREAM,
            &format!("10000000-0000-4000-8000-{index:012x}"),
            &[
                ("provider", json!(ABEMA), one.clone()),
                (
                    "resource",
                    json!({ "kind": "episode", "identity": format!("e{index}"), "intent": "video" }),
                    one.clone(),
                ),
                ("title", json!("Sumo"), one.clone()),
            ],
        )
    };
    let full = state((1..=16).map(provider).chain((0..32).map(stream)));
    assert!(schema::violations(&full).is_empty());
    let over = state((1..=17).map(provider).chain((0..33).map(stream)));
    let violations = schema::violations(&over);
    assert!(violations.iter().any(
        |violation| matches!(violation, Violation::TooManyProviders { providers } if providers.len() == 17)
    ));
    assert!(violations.iter().any(|violation| matches!(
        violation,
        Violation::TooManyStreams { provider, streams } if provider == ABEMA && streams.len() == 33
    )));
}

#[test]
fn quality_routes_and_languages_follow_the_model() {
    let one = VersionVector::from([(TV, 1)]);
    let stream = |quality: Value| {
        record(
            STREAM,
            STREAM_ID,
            &[
                ("provider", json!(ABEMA), one.clone()),
                ("quality", quality, one.clone()),
            ],
        )
    };
    let video = |track: Value| json!({ "video": track, "audio": null });
    // Dimensions are required and bounded as on Android; bitrate may be null.
    assert_eq!(
        schema::check_record(&stream(video(
            json!({ "codec": "hevc", "bitrateBps": null, "width": 1920, "height": 1080 })
        )))
        .unwrap(),
        Support::Supported
    );
    for track in [
        json!({ "codec": "avc", "height": 1080 }),
        json!({ "codec": "avc", "width": 16385, "height": 1080 }),
        json!({ "codec": "avc", "bitrateBps": 1_000_000_001_u64, "width": 1, "height": 1 }),
        json!({ "codec": "avc", "width": 1920.0, "height": 1080 }),
        json!({ "codec": "AVC", "width": 1920, "height": 1080 }),
    ] {
        assert!(
            schema::check_record(&stream(video(track.clone()))).is_err(),
            "{track}"
        );
    }
    assert!(matches!(
        schema::check_record(&stream(video(
            json!({ "codec": "vvc", "width": 1, "height": 1 })
        )))
        .unwrap(),
        Support::Unsupported(_)
    ));

    let provider = |field: &str, value: Value| {
        let mut record = abema(json!(null), one.clone());
        record
            .fields
            .insert(field.into(), Entry::new(value, one.clone()));
        schema::check_record(&record)
    };
    assert_eq!(
        provider("sourceLanguage", json!("ja")).unwrap(),
        Support::Supported
    );
    assert_eq!(
        provider("sourceLanguage", json!(null)).unwrap(),
        Support::Supported
    );
    assert_eq!(
        provider("sourceLanguage", json!("zh-Hant")).unwrap(),
        Support::Unsupported("source language zh-Hant".into())
    );
    assert!(provider("sourceLanguage", json!("j")).is_err());
    let route = "3f9c2b1a-7d4e-4c8b-a1f2-9e0d3c5b7a61";
    assert!(provider("routes", json!([{ "route": route }, { "system": true }])).is_ok());
    assert!(provider("routes", json!([])).is_ok());
    // The model's name snapshot is local; it never appears in sync records.
    assert!(
        provider(
            "routes",
            json!([{ "route": route, "nameSnapshot": "Tokyo" }])
        )
        .is_err()
    );
    assert!(provider("routes", json!([{ "route": route }, { "route": route }])).is_err());
    let nine: Vec<Value> = (0..9)
        .map(|index| json!({ "route": format!("3f9c2b1a-7d4e-4c8b-a1f2-{index:012x}") }))
        .collect();
    assert!(provider("routes", json!(nine)).is_err());
}
