//! The viewer's own composition rules (#991): which line a feed's pane shows
//! and its recovery button, and what the Timing panel's pair offset controls
//! read. Ported from Android's viewer, whose wording and behaviour are the
//! shared rule.
//!
//! Decisions only. Hosts keep their players, retries, waiting checks, route
//! runs and pair offset sessions, and pass what they observe; the core picks
//! what is shown and the text functions word it.

mod pair_offset;
mod pane;

pub use pair_offset::*;
pub use pane::*;
