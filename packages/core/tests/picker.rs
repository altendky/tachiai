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
