//! The picker's selection and status lines, its cleanup recovery, and its
//! labels and dialogs (#1317, with Android's wording:
//! `A/feature/presentation/PrototypeSourcePicker.kt` and `PrototypeActivity.kt`).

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

/// A label or dialog line of the picker and its Episodes page.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum PickerLine {
    Tachiai,
    DeveloperTools,
    OpenSourceLicenses,
    RecoveryOptions,
    /// A provider's feed indicator: `provider` has a stream chosen for `feed`.
    FeedSelected {
        provider: String,
        feed: String,
    },
    FeedNotSelected {
        provider: String,
        feed: String,
    },
    NoConfiguredStreams,
    ChooseEpisode,
    ChooseStreamInProviders,
    Episodes,
    /// A feed checkbox's label.
    Assign {
        title: String,
        feed: String,
    },
    /// The same for a provider instance other than the service's default.
    AssignUsing {
        title: String,
        provider: String,
        feed: String,
    },
    Back,
    EpisodesNewestFirst,
    LoadingEpisodes,
    LoadingMoreEpisodes,
    More,
    StopPlayback,
    StopPlaybackDetail,
    KeepWatching,
    Stop,
    RecoveryRequired,
    Ignore,
}

/// The line's English.
#[export]
pub fn picker_text(line: PickerLine) -> Text {
    use PickerLine as L;
    Text::from(match line {
        L::Tachiai => "Tachiai".to_owned(),
        L::DeveloperTools => "Developer tools".to_owned(),
        L::OpenSourceLicenses => "Open-source licenses".to_owned(),
        L::RecoveryOptions => "Recovery options".to_owned(),
        L::FeedSelected { provider, feed } => {
            format!("{provider}: a stream is selected for feed {feed}")
        }
        L::FeedNotSelected { provider, feed } => {
            format!("{provider}: no stream selected for feed {feed}")
        }
        L::NoConfiguredStreams => "No configured streams. Add items in Providers.".to_owned(),
        L::ChooseEpisode => "Collection · choose an episode".to_owned(),
        L::ChooseStreamInProviders => "Collection · choose a stream in Providers".to_owned(),
        L::Episodes => "Episodes ›".to_owned(),
        L::Assign { title, feed } => format!("Assign {title} to feed {feed}"),
        L::AssignUsing {
            title,
            provider,
            feed,
        } => format!("Assign {title} using {provider} to feed {feed}"),
        L::Back => "‹ Back".to_owned(),
        L::EpisodesNewestFirst => "Episodes, newest first".to_owned(),
        L::LoadingEpisodes => "Loading episodes…".to_owned(),
        L::LoadingMoreEpisodes => "Loading more episodes…".to_owned(),
        L::More => "More".to_owned(),
        L::StopPlayback => "Stop playback?".to_owned(),
        L::StopPlaybackDetail => "Playback stops and you return to streams.".to_owned(),
        L::KeepWatching => "Keep watching".to_owned(),
        L::Stop => "Stop".to_owned(),
        L::RecoveryRequired => "Playback recovery required".to_owned(),
        L::Ignore => "Ignore".to_owned(),
    })
}
