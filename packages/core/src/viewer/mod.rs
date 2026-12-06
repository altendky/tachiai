//! The viewer's own composition rules (#991): which line a feed's pane shows
//! and its recovery button, what the Timing panel's pair offset controls
//! read, and a feed's quality requests and the Quality panel. Ported from
//! Android's viewer, whose wording and behaviour are the shared rule.
//!
//! Decisions only. Hosts keep their players, retries, waiting checks, route
//! runs and pair offset sessions, and pass what they observe; the core picks
//! what is shown and the text functions word it.

mod pair_offset;
mod pane;
mod quality;

pub use pair_offset::*;
pub use pane::*;
pub use quality::*;
