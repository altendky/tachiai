//! Picker properties across many inputs, beside the conformance vectors in
//! `conformance/picker`.

use tachiai_core::*;

fn resource(provider: &str, kind: &str, identity: &str, intent: &str) -> CatalogResourceKey {
    CatalogResourceKey {
        provider: provider.into(),
        kind: kind.into(),
        identity: identity.into(),
        intent: intent.into(),
    }
}

fn stream(id: &str, instance: &str, resource: CatalogResourceKey) -> PickerStream {
    PickerStream {
        id: id.into(),
        instance: instance.into(),
        resource,
        availability: StreamAvailability::Unknown,
    }
}

fn slot(stream: &PickerStream, episode: Option<PickerEpisode>) -> PickerSlot {
    PickerSlot {
        choice: PickerChoice {
            stream: stream.id.clone(),
            instance: stream.instance.clone(),
        },
        episode,
    }
}

const ALL: PickerCapabilities = PickerCapabilities {
    collection_episodes: true,
    abema_episodes: true,
    abema_channels: true,
    abema_slots: true,
};

#[test]
fn identities_are_ascii_only() {
    for identity in ["１２３", "12３", "ａbema", "abc\u{301}"] {
        assert_eq!(
            picker_playback(resource("twitch", "video", identity, "VIDEO")),
            None
        );
        assert_eq!(
            picker_playback(resource("abema", "channel", identity, "CHANNEL")),
            None
        );
        assert!(!picker_collection_episodes(resource(
            "abema",
            "series",
            identity,
            "COLLECTION"
        )));
    }
    // Two-byte characters cannot pass the broadcast length bound either.
    let wide = format!("{}/{}", "é".repeat(40), "b");
    assert_eq!(
        picker_playback(resource("abema", "slot", &wide, "BROADCAST")),
        None
    );
}

#[test]
fn events_apply_the_same_together_or_one_at_a_time() {
    let series = stream(
        "s",
        "i",
        resource("abema", "series", "394-72", "COLLECTION"),
    );
    let video = stream("v", "j", resource("twitch", "video", "1", "VIDEO"));
    let episode = PickerEpisode {
        collection: series.resource.clone(),
        episode: resource("abema", "episode", "394-72_p1", "VIDEO"),
        title: "Day 1".into(),
    };
    let choice = |stream: &PickerStream| slot(stream, None).choice;
    let events = vec![
        PickerAssignmentEvent::AssignEpisode {
            side: FeedSide::A,
            choice: choice(&series),
            episode: episode.clone(),
            checked: true,
        },
        PickerAssignmentEvent::Assign {
            side: FeedSide::B,
            choice: choice(&video),
            checked: true,
        },
        PickerAssignmentEvent::SetupRead {
            streams: vec![series.clone()],
        },
        PickerAssignmentEvent::Assign {
            side: FeedSide::A,
            choice: choice(&series),
            checked: false,
        },
    ];
    let together = picker_assignments_apply(None, events.clone());
    let mut state = None;
    let mut outcomes = Vec::new();
    for event in events {
        let applied = picker_assignments_apply(state, vec![event]);
        outcomes.extend(applied.outcomes);
        state = Some(applied.state);
    }
    assert_eq!(together.outcomes, outcomes);
    assert_eq!(Some(together.state), state);
    assert_eq!(
        together.outcomes,
        [
            PickerAssignmentOutcome::Changed,
            PickerAssignmentOutcome::Changed,
            PickerAssignmentOutcome::Changed,
            PickerAssignmentOutcome::Changed,
        ]
    );
}

#[test]
fn ready_feeds_index_their_own_streams() {
    let instances = vec![
        PickerInstance {
            id: "abema".into(),
            provider: "abema".into(),
            route_chosen: true,
        },
        PickerInstance {
            id: "twitch".into(),
            provider: "twitch".into(),
            route_chosen: true,
        },
    ];
    let streams = vec![
        stream("1", "twitch", resource("twitch", "video", "12", "VIDEO")),
        stream(
            "2",
            "abema",
            resource("abema", "channel", "news", "CHANNEL"),
        ),
        stream(
            "3",
            "twitch",
            resource("twitch", "broadcaster", "7", "CHANNEL"),
        ),
        stream(
            "4",
            "abema",
            resource("abema", "slot", "sumo/day15", "BROADCAST"),
        ),
    ];
    for a in &streams {
        for b in &streams {
            for (a, b) in [(Some(a), Some(b)), (Some(a), None), (None, Some(b))] {
                let assignments = PickerAssignments {
                    a: a.map(|stream| slot(stream, None)),
                    b: b.map(|stream| slot(stream, None)),
                };
                let PickerSelection::Ready { a: fa, b: fb } =
                    picker_selection(assignments, streams.clone(), instances.clone(), ALL)
                else {
                    panic!("every configured stream plays");
                };
                for (chosen, feed) in [(a, fa), (b, fb)] {
                    assert_eq!(chosen.is_some(), feed.is_some());
                    if let (Some(chosen), Some(feed)) = (chosen, feed) {
                        assert_eq!(&streams[feed.stream as usize], chosen);
                        assert_eq!(feed.resource, chosen.resource);
                        assert_eq!(feed.collection, None);
                    }
                }
            }
        }
    }
}

fn twitch_channel(id: &str, instance: &str, broadcaster: &str) -> PickerStream {
    stream(
        id,
        instance,
        resource("twitch", "broadcaster", broadcaster, "CHANNEL"),
    )
}

/// The setup is read and the picker comes to the front: a check.
fn live_shown(streams: Vec<PickerStream>, now_ms: i64) -> Vec<PickerLiveEvent> {
    vec![
        PickerLiveEvent::Setup { streams, now_ms },
        PickerLiveEvent::Shown {
            shown: true,
            now_ms,
        },
    ]
}

/// The picker leaves the front and comes back.
fn live_reshown(now_ms: i64) -> Vec<PickerLiveEvent> {
    vec![
        PickerLiveEvent::Shown {
            shown: false,
            now_ms,
        },
        PickerLiveEvent::Shown {
            shown: true,
            now_ms,
        },
    ]
}

#[test]
fn live_results_at_the_clock_limits_are_never_current() {
    // A wall clock at either end of i64 never makes a result current, and
    // never overflows the age.
    for (set, now) in [
        (i64::MIN, i64::MAX),
        (i64::MAX, i64::MIN),
        (i64::MIN, 0),
        (0, i64::MIN),
    ] {
        let channel = twitch_channel("s1", "i1", "101");
        let mut events = live_shown(vec![channel], set);
        events.push(PickerLiveEvent::Batch {
            instance: "i1".into(),
            check: 1,
            ids: vec!["101".into()],
            live: Some(vec!["101".into()]),
            now_ms: set,
        });
        events.extend(live_reshown(now));
        let applied = picker_live_apply(None, events);
        assert_eq!(applied.state.entries[0].status, PickerLiveStatus::Checking);
        assert_eq!(applied.requests.len(), 2);
    }
}

#[test]
fn live_results_answer_only_their_own_check() {
    // Every answer of an abandoned check is ignored once a newer check owns
    // the stream, whatever it says.
    let channels: Vec<_> = (1..=40)
        .map(|n| twitch_channel(&format!("s{n}"), "i1", &format!("{}", 100 + n)))
        .collect();
    let ids: Vec<String> = channels
        .iter()
        .map(|channel| channel.resource.identity.clone())
        .collect();
    let first = picker_live_apply(None, live_shown(channels, 0));
    let second = picker_live_apply(Some(first.state), live_reshown(5_000));
    assert_eq!(second.requests.len(), 1);
    let late = picker_live_apply(
        Some(second.state.clone()),
        vec![
            PickerLiveEvent::Batch {
                instance: "i1".into(),
                check: 1,
                ids: ids.clone(),
                live: Some(ids.clone()),
                now_ms: 5_001,
            },
            PickerLiveEvent::Batch {
                instance: "i1".into(),
                check: 1,
                ids,
                live: None,
                now_ms: 5_002,
            },
            PickerLiveEvent::Ended {
                instance: "i1".into(),
                check: 1,
            },
        ],
    );
    assert_eq!(late.state, second.state);
    assert!(
        late.state
            .entries
            .iter()
            .all(|entry| entry.status == PickerLiveStatus::Checking && entry.sequence == 2)
    );
}

#[test]
fn live_requests_fit_helix_reads() {
    // An instance with every stream it may hold is read in reads of at most
    // 100 broadcasters.
    let channels: Vec<_> = (1..=250)
        .map(|n| twitch_channel(&format!("s{n}"), "i1", &format!("{}", 1000 + n % 210)))
        .collect();
    let applied = picker_live_apply(None, live_shown(channels, 0));
    assert_eq!(applied.requests.len(), 1);
    let batches = twitch_live_batches(applied.requests[0].ids.clone());
    assert_eq!(
        batches.iter().map(Vec::len).collect::<Vec<_>>(),
        [100, 100, 10]
    );
    assert_eq!(batches.concat(), applied.requests[0].ids);
}
