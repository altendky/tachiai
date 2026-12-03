//! How choices change the A and B feeds, and what a removed stream leaves.

use crate::{FeedSide, export};

use super::{PickerAssignments, PickerChoice, PickerEpisode, PickerSlot, PickerStream};

/// One change to the picker's feeds.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
#[allow(clippy::large_enum_variant)]
pub enum PickerAssignmentEvent {
    /// The user checks (`checked`) or unchecks a stream for one feed.
    /// Checking another stream replaces the feed's stream and clears its
    /// episode; checking the same stream again keeps it. Unchecking the feed's
    /// stream empties the feed; unchecking any other stream changes nothing.
    Assign {
        side: FeedSide,
        choice: PickerChoice,
        checked: bool,
    },
    /// The user checks or unchecks one episode of a collection stream for one
    /// feed. Checking assigns that stream and episode. Unchecking empties the
    /// feed only when it holds that stream and the same episode (by identity,
    /// so a retitled episode still unchecks).
    AssignEpisode {
        side: FeedSide,
        choice: PickerChoice,
        episode: PickerEpisode,
        checked: bool,
    },
    /// The configured streams were read. A feed whose stream is gone (or no
    /// longer unique) becomes empty and is never substituted; an episode
    /// stays only while its stream still holds the same collection.
    SetupRead { streams: Vec<PickerStream> },
}

/// The result of one [`PickerAssignmentEvent`].
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PickerAssignmentOutcome {
    Changed,
    Unchanged,
}

/// Feeds after events, with one outcome per event.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PickerAssignmentsApplied {
    pub state: PickerAssignments,
    pub outcomes: Vec<PickerAssignmentOutcome>,
}

impl PickerAssignments {
    fn slot(&mut self, side: FeedSide) -> &mut Option<PickerSlot> {
        match side {
            FeedSide::A => &mut self.a,
            FeedSide::B => &mut self.b,
        }
    }
}

fn assign(slot: &mut Option<PickerSlot>, choice: PickerChoice, checked: bool) {
    let same = slot.as_ref().is_some_and(|held| held.choice == choice);
    if checked {
        let episode = slot.take().filter(|_| same).and_then(|held| held.episode);
        *slot = Some(PickerSlot { choice, episode });
    } else if same {
        *slot = None;
    }
}

fn assign_episode(
    slot: &mut Option<PickerSlot>,
    choice: PickerChoice,
    episode: PickerEpisode,
    checked: bool,
) {
    if checked {
        *slot = Some(PickerSlot {
            choice,
            episode: Some(episode),
        });
    } else if slot.as_ref().is_some_and(|held| {
        held.choice == choice
            && held
                .episode
                .as_ref()
                .is_some_and(|chosen| chosen.same_episode(&episode))
    }) {
        *slot = None;
    }
}

fn resolve_in(slot: &mut Option<PickerSlot>, streams: &[PickerStream]) {
    let Some(held) = slot.as_mut() else {
        return;
    };
    let Some((_, stream)) = held.choice.resolve(streams) else {
        *slot = None;
        return;
    };
    if held
        .episode
        .as_ref()
        .is_some_and(|episode| episode.collection != stream.resource)
    {
        held.episode = None;
    }
}

/// Apply changes in order to the feeds (`None`: both empty) and return them
/// with one outcome per event. The feeds are independent: a change to one
/// never changes the other.
#[export]
pub fn picker_assignments_apply(
    state: Option<PickerAssignments>,
    events: Vec<PickerAssignmentEvent>,
) -> PickerAssignmentsApplied {
    let mut state = state.unwrap_or_default();
    let outcomes = events
        .into_iter()
        .map(|event| {
            let before = state.clone();
            match event {
                PickerAssignmentEvent::Assign {
                    side,
                    choice,
                    checked,
                } => assign(state.slot(side), choice, checked),
                PickerAssignmentEvent::AssignEpisode {
                    side,
                    choice,
                    episode,
                    checked,
                } => assign_episode(state.slot(side), choice, episode, checked),
                PickerAssignmentEvent::SetupRead { streams } => {
                    resolve_in(&mut state.a, &streams);
                    resolve_in(&mut state.b, &streams);
                }
            }
            if state == before {
                PickerAssignmentOutcome::Unchanged
            } else {
                PickerAssignmentOutcome::Changed
            }
        })
        .collect();
    PickerAssignmentsApplied { state, outcomes }
}
