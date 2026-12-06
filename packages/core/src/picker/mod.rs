//! The picker: which configured streams feed A and B, and whether they can be
//! watched (#991 phase 3, "Picker"). Ported from Android's source picker.
//!
//! Decisions only. Hosts keep their configured streams, provider instances,
//! saved selection and text, and pass each stream's public identity
//! ([`CatalogResourceKey`]) and cached availability. The core decides how a
//! choice changes a slot, what happens to a slot whose stream was removed,
//! how a selection (including a collection's chosen episode) resolves to
//! playable feeds, why it cannot, and whether Watch is allowed.
//!
//! Stateful rules follow `*_apply(state, events)`: `None` is a new state, and
//! each event has one outcome.

mod assignments;
mod legacy;
mod lifecycle;
mod live;
mod recovery;
mod selection;

pub use assignments::*;
pub use legacy::*;
pub use lifecycle::*;
pub use live::*;
pub use recovery::*;
pub use selection::*;

use crate::{CatalogResourceKey, export};

/// One feed's chosen configured stream: its id and its provider instance's
/// id. Both must match; a stream is never found through another instance.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PickerChoice {
    pub stream: String,
    pub instance: String,
}

/// An exact episode or broadcast chosen from a configured collection for one
/// feed (#550, #622). It is bound to that collection's identity and is not a
/// configured stream. `title` is the provider's, shown only; two choices are
/// the same episode when their collection and episode match.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PickerEpisode {
    pub collection: CatalogResourceKey,
    pub episode: CatalogResourceKey,
    pub title: String,
}

impl PickerEpisode {
    fn same_episode(&self, other: &PickerEpisode) -> bool {
        self.collection == other.collection && self.episode == other.episode
    }
}

/// One assigned feed: its stream and, for a collection, its chosen episode.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PickerSlot {
    pub choice: PickerChoice,
    pub episode: Option<PickerEpisode>,
}

/// The picker's A and B feeds; an empty feed is `None`. Both may name the
/// same stream. There is no default: a new picker has both feeds empty.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash, Default)]
pub struct PickerAssignments {
    pub a: Option<PickerSlot>,
    pub b: Option<PickerSlot>,
}

/// A configured stream's cached availability, from its catalog listing.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum StreamAvailability {
    Unknown,
    Upcoming,
    Live,
    Offline,
    Available,
    Expired,
    Unavailable,
}

/// A configured stream as the picker sees it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PickerStream {
    pub id: String,
    /// Its provider instance's id.
    pub instance: String,
    pub resource: CatalogResourceKey,
    pub availability: StreamAvailability,
}

impl PickerChoice {
    /// The one stream this choice names, or `None` when none or several match.
    fn resolve<'a>(&self, streams: &'a [PickerStream]) -> Option<(usize, &'a PickerStream)> {
        let mut found = streams
            .iter()
            .enumerate()
            .filter(|(_, stream)| stream.id == self.stream && stream.instance == self.instance);
        let first = found.next()?;
        found.next().is_none().then_some(first)
    }
}
