//! When a viewer restores a pair's saved offset (#1308): Android's
//! `processPairOffset`. The host keeps the session, the deviation guard and
//! its players, and dispatches the commands they plan.

use crate::export;

/// What a viewer knows about a bound pair on one poll.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct PairOffsetRestoreInput {
    /// The caller may start a restore; false while the Offset control
    /// toggles the offset.
    pub allow_startup: bool,
    /// Play is requested.
    pub desired_playing: bool,
    /// The viewer is in the foreground and its playback is active.
    pub playback_active: bool,
    /// A user pause, focus loss, the background or Stop holds playback.
    pub explicit_playback_held: bool,
    /// A timing or transport move holds the pair.
    pub pair_busy: bool,
    /// The pair offset session is busy (`PairOffsetSessionState.busy`), or its
    /// saved offset is still loading.
    pub session_busy: bool,
    /// The saved offset is enabled and applied (`enabled_applied`).
    pub enabled_applied: bool,
    /// A feed failed or was replaced since the offset was applied, so the
    /// pair's applied offset is unknown.
    pub baseline_lost: bool,
    /// An explicit Play, Pause, timing change or toggle, or the retry's
    /// intent ([`viewer_retry_intent_apply`](crate::viewer_retry_intent_apply)),
    /// superseded the automatic restore.
    pub skip_startup: bool,
    /// Both feeds finished preparing.
    pub all_prepared: bool,
    /// A feed failed.
    pub any_failed: bool,
    /// Both feeds are ready and neither plays an advertisement. A host
    /// without an advertisement signal reports none.
    pub feeds_ready: bool,
    /// Both feeds play, with play requested.
    pub feeds_playing: bool,
    /// A restore deferred because it has to build delay waits for both
    /// feeds to play (#618). A host without building delay passes false.
    pub restore_awaits_play: bool,
}

/// How the saved offset is restored when no moved-feed recovery is planned.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PairOffsetRestoreStart {
    /// Nothing this poll.
    None,
    /// The session's startup restore (`plan_startup`), with the host's
    /// timeline correction when it has one.
    Startup,
    /// After a feed retry, the saved offset is reapplied as an estimate once
    /// both feeds play (`plan_restart`).
    Restart,
}

/// One poll's decisions for a bound pair's saved offset.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct PairOffsetRestoreStep {
    /// The deviation guard's `running`: a settled offset whose feeds later
    /// moved on their own is restored ([`pair_offset_deviation_apply`](crate::pair_offset_deviation_apply)).
    pub recovery_running: bool,
    /// What restores the saved offset when the guard plans no recovery.
    pub start: PairOffsetRestoreStart,
}

/// One poll's decisions for a bound pair's saved offset (Android's
/// `processPairOffset`).
#[export]
pub fn pair_offset_restore_step(input: PairOffsetRestoreInput) -> PairOffsetRestoreStep {
    let open = input.allow_startup
        && input.desired_playing
        && input.playback_active
        && !input.pair_busy
        && !input.session_busy
        && input.all_prepared
        && !input.any_failed;
    let recovery_running =
        open && input.enabled_applied && !input.baseline_lost && !input.explicit_playback_held;
    let start = if !open || !input.feeds_ready || input.restore_awaits_play && !input.feeds_playing
    {
        PairOffsetRestoreStart::None
    } else if input.baseline_lost && !input.skip_startup && input.feeds_playing {
        PairOffsetRestoreStart::Restart
    } else {
        PairOffsetRestoreStart::Startup
    };
    PairOffsetRestoreStep {
        recovery_running,
        start,
    }
}
