//! Whether a playing feed's stream was deleted from the setup (#1381), with
//! Android's rule (`PrototypeActivity.processRouteSettings`): only a stream
//! that left its provider instance's readable list stops its feed.

use crate::export;

/// One provider instance's configured streams as the setup now reads them.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ConfiguredStreams {
    pub instance_id: String,
    /// The instance's stream ids; `None` when its list could not be read.
    pub stream_ids: Option<Vec<String>>,
}

/// Whether the feed playing stream `stream_id` of instance `instance_id` was
/// removed, given the setup's instances (`None` when the setup could not be
/// read).
///
/// Only a stream missing from its instance's readable list was removed. An
/// unreadable setup or stream list removes nothing; a missing instance is a
/// removed provider, which the route engine reports itself. A stream whose
/// link was edited keeps its id, so it keeps playing what it already has.
#[export]
pub fn configured_stream_removed(
    instance_id: String,
    stream_id: String,
    instances: Option<Vec<ConfiguredStreams>>,
) -> bool {
    let Some(instances) = instances else {
        return false;
    };
    let mut matching = instances
        .iter()
        .filter(|instance| instance.instance_id == instance_id);
    let (Some(instance), None) = (matching.next(), matching.next()) else {
        return false;
    };
    instance
        .stream_ids
        .as_ref()
        .is_some_and(|ids| !ids.contains(&stream_id))
}
