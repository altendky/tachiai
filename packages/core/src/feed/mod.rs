//! Feed failures: the reasons a feed stops, which observed cause wins, the
//! recovery actions offered, waiting for live shows, automatic feed recovery,
//! ended feeds (#991 phase 3) and a viewer's plans around a failed feed (#1308).
//!
//! Decisions only. Hosts normalize their player, network and provider
//! evidence into these inputs, keep their own timers and players, and render
//! the structured messages in their own text tables until the shared text
//! catalog replaces them. Local time formatting stays with the host.

mod abema_admission;
mod airing;
mod auto_recovery;
mod av_player_failure;
mod dash_admission;
mod dash_loads;
mod dash_model;
mod failure;
mod latch;
mod media_attempt;
mod media_response;
mod media_retry;
mod outcome;
mod playback_limits;
mod playback_stage;
mod prepare;
mod retry_intent;
mod viewer_recovery;
mod waiting;

pub use abema_admission::*;
pub use airing::*;
pub use auto_recovery::*;
pub use av_player_failure::*;
pub use dash_admission::*;
pub use dash_loads::*;
pub use dash_model::*;
pub(crate) use dash_model::{java_long, resolve_reference, xs_duration_ms};
pub use failure::*;
pub use latch::*;
pub use media_attempt::*;
pub use media_response::*;
pub use media_retry::*;
pub use outcome::*;
pub use playback_limits::*;
pub use playback_stage::*;
pub use prepare::*;
pub use retry_intent::*;
pub use viewer_recovery::*;
pub use waiting::*;
