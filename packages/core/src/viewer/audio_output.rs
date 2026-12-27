//! What the viewer does when the device's audio output changes: headphones
//! unplugged or a Bluetooth device gone, which would otherwise carry the
//! sound on through the speaker (#1659, user approval 2026-12-13).

use crate::{PlaybackHealthIntent, export, playback_intent_holds_recovery};

/// A change of the device's audio output, as its system reports it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AudioOutputEvent {
    /// The output in use went away (Android's becoming-noisy broadcast, an
    /// iPhone's `oldDeviceUnavailable` route change).
    Lost,
    /// Another output was connected, also one that was lost before.
    Connected,
}

/// What the viewer does about it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AudioOutputAction {
    /// Nothing changes.
    Keep,
    /// Pause every feed as the Pause control does, but with the intent
    /// `OutputLoss`.
    Pause,
    /// The user's pause becomes the intent `OutputLoss`; nothing else
    /// changes.
    Hold,
}

/// What an output change does to a viewer whose play intent was last set by
/// `intent`. Losing the output pauses every feed until Play: whatever starts
/// feeds by itself (a start in progress, a Timing step, automatic recovery)
/// is dropped as on Pause. The intent `OutputLoss` also keeps a waiting show
/// from playing when it starts, which a user's pause does not (#587), so a
/// pause becomes one. Connecting an output never pauses or plays anything.
#[export]
pub fn audio_output_action(
    event: AudioOutputEvent,
    intent: PlaybackHealthIntent,
) -> AudioOutputAction {
    match (event, intent) {
        (AudioOutputEvent::Connected, _) => AudioOutputAction::Keep,
        (AudioOutputEvent::Lost, PlaybackHealthIntent::UserPause) => AudioOutputAction::Hold,
        (AudioOutputEvent::Lost, intent) if playback_intent_holds_recovery(intent) => {
            AudioOutputAction::Keep
        }
        (AudioOutputEvent::Lost, _) => AudioOutputAction::Pause,
    }
}
