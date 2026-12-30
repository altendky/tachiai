//! The picker's selection and status lines, its cleanup recovery, and its
//! labels and dialogs (#1317, with Android's wording:
//! `A/feature/presentation/PrototypeSourcePicker.kt` and `PrototypeActivity.kt`).

use super::{CatalogNotice, PlaybackNotice, Text, catalog_notice_text, playback_notice_text};
use crate::{
    CatalogResourceKey, CleanupRecovery, PickerLiveStatus, PickerSelectionFailure, PickerStatus,
    StreamAvailability, export, picker_collection_episodes,
};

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

/// The picker's messages below its actions, in order (Android's
/// `PrototypeActivity.showPicker`): the saved setup's message in place of the
/// latest playback message, then the A/B choices' message. Each is shown as
/// the host rendered it; an empty one is left out.
#[export]
pub fn picker_messages(
    setup: Option<String>,
    playback: Option<String>,
    choices: Option<String>,
) -> Vec<Text> {
    let present = |message: Option<String>| message.filter(|message| !message.is_empty());
    present(setup)
        .or_else(|| present(playback))
        .into_iter()
        .chain(present(choices))
        .map(Text::from)
        .collect()
}

/// What holds the picker's playback and what its recovery line says.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PickerPlaybackBlock {
    /// The line below the messages: the recovery incident's, or else that a
    /// stopping route or cleanup holds playback.
    pub line: Option<Text>,
    /// Recovery options is offered beside the line.
    pub recovery_options: bool,
    /// Nothing holds playback: [`picker_status`](crate::picker_status)'s
    /// `playback_available`.
    pub playback_available: bool,
}

/// What holds the picker's playback (Android's
/// `PrototypeActivity.updateRecoveryState`). `recovery_code` is the code of
/// the recovery incident blocking playback until the app restarts;
/// `stopping` that a route or playback cleanup is still stopping; `saving`
/// that the host's own setup saves are in flight, which hold Watch without a
/// line (the web; Android saves setup in its other screens and reads it
/// again when the picker returns, with Watch held until it is read).
#[export]
pub fn picker_playback_block(
    recovery_code: Option<String>,
    stopping: bool,
    saving: bool,
) -> PickerPlaybackBlock {
    let blocked = recovery_code.is_some();
    let line = match recovery_code {
        Some(code) => Some(playback_notice_text(PlaybackNotice::PlaybackBlocked {
            code,
        })),
        None => stopping.then(|| playback_notice_text(PlaybackNotice::RouteStoppingWait)),
    };
    PickerPlaybackBlock {
        line,
        recovery_options: blocked,
        playback_available: !blocked && !stopping && !saving,
    }
}

/// "Playback recovery required"'s explanation (Android's
/// `PrototypeActivity.showRecoveryDialog`): what the incident left behind
/// (`message`, such as [`cleanup_recovery_text`]), its category's details,
/// and after a failed restart, that restart could not be completed.
#[export]
pub fn picker_recovery_body(message: Text, code: String, restart_failed: bool) -> Text {
    let details = playback_notice_text(PlaybackNotice::RecoveryDetails { code });
    let restart = restart_failed.then(|| playback_notice_text(PlaybackNotice::RestartFailed));
    Text::join([message, details].into_iter().chain(restart), "\n\n")
}

/// [`picker_recovery_body`] on iPhone, iPad and Apple TV, where an app cannot
/// start itself again: Restart closes it, and the user opens it (UX-037).
#[export]
pub fn picker_recovery_closing_body(message: Text, code: String) -> Text {
    let details = playback_notice_text(PlaybackNotice::RecoveryDetailsClosing { code });
    Text::join([message, details], "\n\n")
}

/// A collection's episode chosen for a feed, as its stream's row names it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PickerChosenEpisode {
    /// The feed: "A" or "B".
    pub feed: String,
    /// The episode's title as shown.
    pub title: String,
}

/// A configured stream's row in the picker.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PickerStreamRow {
    /// The lines under its title, in order.
    pub lines: Vec<Text>,
    /// The row offers Episodes ›: a collection whose episodes the host lists.
    pub episodes: bool,
}

/// A configured stream's row under its title (Android's
/// `PrototypeSourcePicker`). A collection the host lists episodes of
/// (`episodes_listed`, Android: API 28 and an episode lister) names each
/// feed's chosen episode of it (`chosen`, A before B) or asks for one; any
/// other collection says to choose a stream in Providers. Any other stream
/// shows its live status while it has one (#1223), or else its saved
/// availability when known.
#[export]
pub fn picker_stream_row(
    resource: CatalogResourceKey,
    episodes_listed: bool,
    chosen: Vec<PickerChosenEpisode>,
    live: Option<PickerLiveStatus>,
    availability: StreamAvailability,
) -> PickerStreamRow {
    let episodes = episodes_listed && picker_collection_episodes(resource.clone());
    let lines = if episodes {
        if chosen.is_empty() {
            vec![picker_text(PickerLine::ChooseEpisode)]
        } else {
            chosen
                .into_iter()
                .map(|episode| {
                    picker_text(PickerLine::ChosenEpisode {
                        feed: episode.feed,
                        title: episode.title,
                    })
                })
                .collect()
        }
    } else if resource.intent == "COLLECTION" {
        vec![picker_text(PickerLine::ChooseStreamInProviders)]
    } else if let Some(live) = live {
        vec![picker_live_status_text(live)]
    } else if availability != StreamAvailability::Unknown {
        vec![picker_text(PickerLine::Availability { availability })]
    } else {
        Vec::new()
    };
    PickerStreamRow { lines, episodes }
}

/// The Episodes page's lines below its episodes (Android's
/// `CollectionEpisodesPage`): the host's `status` (such as the account check
/// renewing) while a load runs, the load's `failure` once it ended, and that
/// the collection lists no episodes once a load found none.
#[export]
pub fn collection_episodes_lines(
    loading: bool,
    loaded: bool,
    empty: bool,
    status: Option<String>,
    failure: Option<String>,
) -> Vec<Text> {
    let no_episodes = (loaded && !loading && failure.is_none() && empty)
        .then(|| catalog_notice_text(CatalogNotice::NoEpisodes));
    status
        .filter(|_| loading)
        .map(Text::from)
        .into_iter()
        .chain(failure.filter(|_| !loading).map(Text::from))
        .chain(no_episodes)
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
    StopPlayback,
    StopPlaybackDetail,
    KeepWatching,
    Stop,
    RecoveryRequired,
    Ignore,
    Watch,
    /// The ⋮ menu's accessibility name.
    MoreOptions,
    ResetStreamSettings,
    /// A television's feed column heading: "Feed A".
    FeedSlot {
        feed: String,
    },
    /// A television's feed button: "✓ A" when the feed has it, else "A".
    FeedButton {
        feed: String,
        chosen: bool,
    },
    /// A provider's feed indicator when it has the feed's stream.
    FeedSelectedMark,
    /// A stream's saved availability under its title, in lower case.
    Availability {
        availability: StreamAvailability,
    },
    /// A collection's episode chosen for a feed: "A: Title".
    ChosenEpisode {
        feed: String,
        title: String,
    },
    /// The Episodes page's subtitle: its provider's inline name, if known,
    /// then "Episodes, newest first".
    EpisodeSubtitle {
        provider: Option<String>,
    },
    /// The Episodes page's accessibility name.
    EpisodesPage,
    /// The Episodes page's tabs' accessibility name.
    EpisodeGroups,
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
        L::StopPlayback => "Stop playback?".to_owned(),
        L::StopPlaybackDetail => "Playback stops and you return to streams.".to_owned(),
        L::KeepWatching => "Keep watching".to_owned(),
        L::Stop => "Stop".to_owned(),
        L::RecoveryRequired => "Playback recovery required".to_owned(),
        L::Ignore => "Ignore".to_owned(),
        L::Watch => "Watch".to_owned(),
        L::MoreOptions => "More options".to_owned(),
        L::ResetStreamSettings => "Reset stream settings".to_owned(),
        L::FeedSlot { feed } => format!("Feed {feed}"),
        L::FeedButton { feed, chosen } => {
            if chosen {
                format!("✓ {feed}")
            } else {
                feed
            }
        }
        L::FeedSelectedMark => "−".to_owned(),
        L::Availability { availability } => match availability {
            StreamAvailability::Unknown => "unknown",
            StreamAvailability::Upcoming => "upcoming",
            StreamAvailability::Live => "live",
            StreamAvailability::Offline => "offline",
            StreamAvailability::Available => "available",
            StreamAvailability::Expired => "expired",
            StreamAvailability::Unavailable => "unavailable",
        }
        .to_owned(),
        L::ChosenEpisode { feed, title } => format!("{feed}: {title}"),
        L::EpisodeSubtitle { provider } => match provider {
            Some(provider) => format!("{provider} · Episodes, newest first"),
            None => "Episodes, newest first".to_owned(),
        },
        L::EpisodesPage => "Episodes".to_owned(),
        L::EpisodeGroups => "Episode groups".to_owned(),
    })
}

/// A provider instance's name on one line: its display names (the model's
/// `provider_display_names`) joined, "Tokyo · Twitch", or the primary alone.
#[export]
pub fn provider_inline_name(primary: String, provider: Option<String>) -> String {
    match provider {
        Some(provider) => format!("{primary} · {provider}"),
        None => primary,
    }
}
