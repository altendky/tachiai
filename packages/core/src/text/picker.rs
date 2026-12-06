//! The picker's selection and status lines, and its cleanup recovery.

use super::Text;
use crate::{CleanupRecovery, PickerLiveStatus, PickerSelectionFailure, PickerStatus, export};

/// Why a selection cannot play.
#[export]
pub fn picker_selection_failure_text(failure: PickerSelectionFailure) -> Text {
    use PickerSelectionFailure as F;
    Text::from(match failure {
        F::MissingChoice => "Choose at least one configured stream before opening the viewer.",
        F::StaleItem => "A selected item was removed. Choose another configured stream.",
        F::StaleInstance => "A selected provider instance was removed. Choose another instance.",
        F::ProviderMismatch => {
            "A selected item does not belong to its provider. Review it in Providers."
        }
        F::RouteRequired => "Choose the selected provider's route in Providers before playback.",
        F::Unavailable => "A selected item is not available now. It stays configured for later.",
        F::Collection => "A collection is selected. Choose a playable item in Providers.",
        F::EpisodeRequired => "Choose an episode for the selected collection with Episodes ›.",
        F::Unsupported => "Playback for a selected item is not supported yet. It stays configured.",
    })
}

/// A live channel's label under its title in the picker (#1223), lower case
/// like the saved availability labels it replaces. While its check runs the
/// label is a quiet placeholder.
#[export]
pub fn picker_live_status_text(status: PickerLiveStatus) -> Text {
    Text::from(match status {
        PickerLiveStatus::Checking => "checking\u{2026}",
        PickerLiveStatus::Live => "live",
        PickerLiveStatus::Offline => "offline",
        PickerLiveStatus::Unknown => "status unknown",
    })
}

/// The picker's status lines below its feeds, in order.
#[export]
pub fn picker_status_lines(status: PickerStatus) -> Vec<Text> {
    let setup = status
        .setup_unread
        .then(|| Text::from("Provider setup must be read successfully before playback."));
    status
        .selection
        .map(picker_selection_failure_text)
        .into_iter()
        .chain(setup)
        .collect()
}

/// What "Playback recovery required" says a category's cleanup left behind
/// (Android's `PrototypeRecoveryKind` messages).
#[export]
pub fn cleanup_recovery_text(recovery: CleanupRecovery) -> Text {
    Text::from(match recovery {
        CleanupRecovery::PlaybackCleanupUnconfirmed => {
            "Playback could not be safely stopped. Restart Tachiai before opening the viewer again. Saved app data will be kept."
        }
        CleanupRecovery::RouteCleanupUnconfirmed => {
            "Route cleanup could not be confirmed. Restart Tachiai before opening the viewer again. Saved app data will be kept."
        }
    })
}
