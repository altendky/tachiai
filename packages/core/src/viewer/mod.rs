//! The viewer's own composition rules (#991): which line a feed's pane shows
//! and its recovery button, what the Timing panel's pair offset controls
//! read, a feed's quality requests and the Quality panel, and the stage:
//! the mix's gains, where the feeds and panels sit, and brief notices, the
//! pair's transport status and transport controller, and what each control
//! shows. Ported from Android's viewer, whose wording and behaviour are the
//! shared rule.
//!
//! Decisions only. Hosts keep their players, retries, waiting checks, route
//! runs and pair offset sessions, and pass what they observe; the core picks
//! what is shown and the text functions word it.

mod audio_output;
mod av_player_quality;
mod controls;
mod layout;
mod lines;
mod pair_offset;
mod pane;
mod quality;
mod status;
mod stream_removed;
mod transport;

pub use audio_output::*;
pub use av_player_quality::*;
pub use controls::*;
pub use layout::*;
pub use lines::*;
pub use pair_offset::*;
pub use pane::*;
pub use quality::*;
pub use status::*;
pub use stream_removed::*;
pub use transport::*;
