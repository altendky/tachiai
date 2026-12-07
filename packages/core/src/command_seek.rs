//! Whether a host's command seek landed, and when to issue it again.
//!
//! A web player's gap jumper can move the playhead from a command seek's
//! target to the next buffered range before the player has seen that
//! seek's `seeking` event (#1251). It is then still working from the
//! previous seek's state, and takes the unbuffered target for a gap. The
//! host issues the seek again; once the player knew of the seek, a jump is
//! its own and the seek settles where it lands.

use crate::export;

/// How often a command seek is issued again after a gap jumper moved it
/// before the player knew of it. Each segment the player appends before the
/// seek's `seeking` event can move it again (three times in one trace), so
/// this only bounds a player that keeps moving it.
pub const COMMAND_SEEK_REISSUE_LIMIT: u32 = 8;

/// What the media element reported while a command seek was pending.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandSeekReport {
    /// The element finished seeking. `settled`: the player is ready and the
    /// element no longer seeks. `landed`: the position is within the
    /// command's tolerance of its target.
    Seeked { settled: bool, landed: bool },
    /// The player's gap jumper moved the playhead. `landed`: still within
    /// the command's tolerance of its target. `seeking_seen`: the element
    /// had already fired this seek's `seeking` event, so the player knew of
    /// the seek.
    GapJumped { landed: bool, seeking_seen: bool },
}

/// What the host does with its pending command seek.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CommandSeekStep {
    /// The seek landed.
    Completed,
    /// The seek settled elsewhere.
    Failed,
    /// Seek to the same target again; the seek stays pending.
    Reissue,
    /// Keep waiting for the seek to settle.
    Wait,
}

/// The next step for a command seek already issued again `reissues` times.
#[export]
pub fn command_seek_step(reissues: u32, report: CommandSeekReport) -> CommandSeekStep {
    match report {
        CommandSeekReport::Seeked {
            settled: true,
            landed: true,
        } => CommandSeekStep::Completed,
        CommandSeekReport::Seeked { .. } => CommandSeekStep::Failed,
        CommandSeekReport::GapJumped {
            landed: false,
            seeking_seen: false,
        } if reissues < COMMAND_SEEK_REISSUE_LIMIT => CommandSeekStep::Reissue,
        CommandSeekReport::GapJumped { .. } => CommandSeekStep::Wait,
    }
}
