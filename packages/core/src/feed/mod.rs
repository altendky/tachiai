//! Feed failures: the reasons a feed stops, which observed cause wins, the
//! recovery actions offered, waiting for live shows, automatic feed recovery
//! and ended feeds (#991 phase 3).
//!
//! Decisions only. Hosts normalize their player, network and provider
//! evidence into these inputs, keep their own timers and players, and render
//! the structured messages in their own text tables until the shared text
//! catalog replaces them. Local time formatting stays with the host.

mod airing;
mod auto_recovery;
mod dash_admission;
mod failure;
mod latch;
mod media_retry;
mod outcome;
mod retry_intent;
mod waiting;

pub use airing::*;
pub use auto_recovery::*;
pub use dash_admission::*;
pub use failure::*;
pub use latch::*;
pub use media_retry::*;
pub use outcome::*;
pub use retry_intent::*;
pub use waiting::*;
