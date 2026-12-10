//! What Watch does when the app leaves the foreground (#1249), with
//! Android's rules (`A/feature/presentation/PrototypeActivity.kt` `onPause`).
//!
//! Android's background is its activity pausing. On desktop it is the app
//! window being hidden or minimized, and on the web the tab being hidden
//! (the user's decision of 2026-12-06, "Match Android fully"). Each host
//! reports where Watch is; the core decides what stops and the picker's line. The return to the
//! foreground starts nothing again: the picker shows the line decided here,
//! and the picker's live status (`picker_live_visible`) and the account
//! section (`abema_account_foreground_action`) decide their own checks.

use crate::{PlaybackNotice, export};

/// Where Watch is when the app leaves the foreground.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum WatchPhase {
    /// No Watch: the picker is shown, or a closed viewer's cleanup is ending.
    Idle,
    /// Watch checks provider connections and walks routes; no viewer exists
    /// yet (Android's `checkingAccount`).
    Starting,
    /// Watch waits for ABEMA's sign-in page, which took the app to the
    /// background on purpose, to return (Android's account handoff).
    AwaitingSignIn,
    /// A viewer exists: preparing its feeds or playing, paused included
    /// (Android's playback budget).
    Viewing,
}

/// What Watch does as the app leaves the foreground.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum WatchBackgroundAction {
    /// Nothing stops.
    Keep,
    /// The start ends: its connection checks and route walks are abandoned
    /// and no viewer opens. The picker's startup line is cleared, so the
    /// picker returns to its idle state (#1262). A "Stop playback?" asked
    /// during the start stays open through the return; its Stop then stops
    /// to the picker (without a line, `playback_stopped_text`) and Keep
    /// watching only closes it.
    AbandonStart,
    /// The viewer stops as Stop stops it: its players, DRM sessions, routes,
    /// media session and keep-awake are released and the replay positions
    /// are saved. The picker shows a notice on return; playback does not
    /// start again by itself.
    StopViewer,
}

/// The picker's line once Watch has ended this way.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum WatchLine {
    /// The line stays as it was.
    Unchanged,
    /// The picker shows no line about Watch: its idle state.
    Cleared,
    /// The picker shows `notice`.
    Shown { notice: PlaybackNotice },
}

/// The background's action and the picker's line on return.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct WatchBackground {
    pub action: WatchBackgroundAction,
    pub line: WatchLine,
}

/// What Watch does when the app leaves the foreground in `phase`.
#[export]
pub fn watch_background(phase: WatchPhase) -> WatchBackground {
    let (action, line) = match phase {
        WatchPhase::Idle | WatchPhase::AwaitingSignIn => {
            (WatchBackgroundAction::Keep, WatchLine::Unchanged)
        }
        WatchPhase::Starting => (WatchBackgroundAction::AbandonStart, WatchLine::Cleared),
        WatchPhase::Viewing => (
            WatchBackgroundAction::StopViewer,
            WatchLine::Shown {
                notice: PlaybackNotice::StoppedInBackground,
            },
        ),
    };
    WatchBackground { action, line }
}

/// Where the picker goes while Watch may be running (Android's picker and
/// the activities it opens).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PickerDestination {
    /// The picker's streams, as Episodes closes back to them.
    Streams,
    /// A collection's Episodes, part of Android's picker.
    Episodes,
    /// Providers or a provider's settings (Android's `ProvidersActivity`).
    Providers,
    /// Routes (Android's Connections, `ConnectionProfilesActivity`).
    Routes,
    /// Open-source licenses (Android's `OpenSourceLicensesActivity`).
    Licenses,
}

/// What Watch does when the picker goes to `destination` in `phase`
/// (#1249). Episodes and the streams it returns to are part of Android's
/// picker, so Watch keeps going and the viewer closes Episodes when it
/// opens. Providers, Routes and Open-source licenses are other activities
/// on Android, which pause the picker's: Watch ends as in the background
/// (`watch_background`), so a start is abandoned and the picker's line
/// cleared.
#[export]
pub fn watch_navigation(destination: PickerDestination, phase: WatchPhase) -> WatchBackground {
    match destination {
        PickerDestination::Streams | PickerDestination::Episodes => WatchBackground {
            action: WatchBackgroundAction::Keep,
            line: WatchLine::Unchanged,
        },
        PickerDestination::Providers | PickerDestination::Routes | PickerDestination::Licenses => {
            watch_background(phase)
        }
    }
}
