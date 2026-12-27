//! Find streams and Episodes notices and a listed item's details, with
//! Android's wording
//! (`A/feature/connections/StreamManagementScreen.kt`,
//! `StreamManagementController.kt` and
//! `A/feature/presentation/CollectionEpisodes.kt`).

use super::{Text, TextPart, time_or_dated_time};
use crate::{StreamAvailability, catalog_duration, export};

/// Whether a catalog list can be read with the provider's current access.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CatalogAccess {
    Available,
    AuthorizationRequired,
    ReconnectRequired,
    ScopeRequired,
    Unsupported,
    NotVerified,
}

/// A Find streams or Episodes line that is not a failed request.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CatalogNotice {
    /// The listing is empty.
    NoItems,
    /// A collection lists no episodes.
    NoEpisodes,
    /// A link names a stream the provider already has.
    AlreadyConfigured,
    /// The provider has as many streams as it may.
    StreamLimit,
    /// Add was pressed with as many streams as the provider may have.
    StreamLimitReached,
    /// A link resolved to another provider's stream.
    OtherProvider,
    /// A linked stream could not be saved.
    StreamSaveFailed,
    /// The configured streams could not be saved.
    StreamsSaveFailed,
    /// The configured streams could not be read.
    StreamsUnreadable,
    /// The configured streams could not be read when listed.
    StreamsUnreadableRetry,
}

/// A list's access, as its tab's description.
#[export]
pub fn catalog_access_text(access: CatalogAccess) -> Text {
    Text::from(match access {
        CatalogAccess::Available => "Available",
        CatalogAccess::AuthorizationRequired => "Connect a catalog account to access this list.",
        CatalogAccess::ReconnectRequired => "Reconnect the catalog account to access this list.",
        CatalogAccess::ScopeRequired => "Additional catalog permission is required for this list.",
        CatalogAccess::Unsupported => "This list is not supported.",
        CatalogAccess::NotVerified => "Access to this list has not been verified.",
    })
}

/// Why Refresh metadata is unavailable for the provider's access; `None`
/// before the access is checked, nothing when it is available.
#[export]
pub fn catalog_metadata_refresh_text(access: Option<CatalogAccess>) -> Option<Text> {
    Some(Text::from(match access {
        Some(CatalogAccess::Available) => return None,
        Some(CatalogAccess::AuthorizationRequired) => {
            "Refresh metadata: Connect a catalog account."
        }
        Some(CatalogAccess::ReconnectRequired) => {
            "Refresh metadata: Reconnect the catalog account."
        }
        Some(CatalogAccess::ScopeRequired) => {
            "Refresh metadata: Additional catalog permission is required."
        }
        Some(CatalogAccess::Unsupported) => "Refresh metadata is not supported by this provider.",
        Some(CatalogAccess::NotVerified) => "Refresh metadata access is not verified.",
        None => "Refresh metadata is unavailable until provider access is checked.",
    }))
}

/// A Find streams or Episodes line.
#[export]
pub fn catalog_notice_text(notice: CatalogNotice) -> Text {
    Text::from(match notice {
        CatalogNotice::NoItems => "No catalog items found.",
        CatalogNotice::NoEpisodes => "This collection has no episodes.",
        CatalogNotice::AlreadyConfigured => "This stream is already configured.",
        CatalogNotice::StreamLimit => "Remove a configured stream before adding another.",
        CatalogNotice::StreamLimitReached => {
            "Stream limit reached. Remove a stream before adding another."
        }
        CatalogNotice::OtherProvider => "This stream belongs to another provider.",
        CatalogNotice::StreamSaveFailed => "This stream could not be saved. Try Add again.",
        CatalogNotice::StreamsSaveFailed => {
            "Configured streams could not be saved. Retry; the list was not replaced."
        }
        CatalogNotice::StreamsUnreadable => {
            "Configured streams could not be read. Nothing was replaced. Retry to continue."
        }
        CatalogNotice::StreamsUnreadableRetry => {
            "Configured streams could not be read. Retry to continue."
        }
    })
}

/// What a catalog item is to playback.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum CatalogEntryIntent {
    Channel,
    Broadcast,
    Video,
    Collection,
}

/// When a listed broadcast airs, from the provider's schedule (#1754).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct CatalogBroadcastTimes {
    pub start_epoch_ms: i64,
    pub end_epoch_ms: i64,
}

/// A configured or listed item's details line.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct CatalogEntryDetails {
    pub intent: CatalogEntryIntent,
    /// A browsable item's action, such as "Browse videos", shown in place of
    /// its intent.
    pub action: Option<String>,
    pub availability: StreamAvailability,
    pub scheduled_start_epoch_ms: Option<i64>,
    /// Its length; one the core cannot list is left out.
    pub duration_seconds: Option<i64>,
    /// A listed broadcast's times; times that do not span forward are left
    /// out.
    pub broadcast_times: Option<CatalogBroadcastTimes>,
    /// The host's clock, which a broadcast's times are shown against.
    pub now_epoch_ms: i64,
}

/// "Ongoing channel · Live", then a scheduled start in the medium local date
/// and time, a broadcast's times and a listed length, each when known.
///
/// A broadcast's times read "9:00 PM–10:00 PM" when it starts on the local
/// day of `now_epoch_ms`, otherwise "Tue Dec 8 9:00 PM–10:00 PM": the
/// date tells a day a week away from today's weekday (#1754). They follow
/// "Scheduled now · " while `now_epoch_ms` is within
/// them (the waiting pane's "Scheduled now" and the channel's airing rule:
/// from its start until before its end).
#[export]
pub fn catalog_entry_details_text(details: CatalogEntryDetails) -> Text {
    let intent = match details.action {
        Some(action) => format!("{action} ›"),
        None => match details.intent {
            CatalogEntryIntent::Channel => "Ongoing channel",
            CatalogEntryIntent::Broadcast => "Specific broadcast",
            CatalogEntryIntent::Video => "On-demand video",
            CatalogEntryIntent::Collection => "Show / series · choose an item before playback",
        }
        .to_owned(),
    };
    let availability = match details.availability {
        StreamAvailability::Unknown => "Availability unknown",
        StreamAvailability::Upcoming => "Upcoming",
        StreamAvailability::Live => "Live",
        StreamAvailability::Offline => "Offline",
        StreamAvailability::Available => "Available",
        StreamAvailability::Expired => "Expired",
        StreamAvailability::Unavailable => "Unavailable",
    };
    let text = Text::from(format!("{intent} · {availability}"));
    let text = match details.scheduled_start_epoch_ms {
        Some(epoch_ms) => text
            .push(" · Scheduled ")
            .hole(TextPart::DateTime { epoch_ms }),
        None => text,
    };
    let now = details.now_epoch_ms;
    let text = match details.broadcast_times {
        Some(CatalogBroadcastTimes {
            start_epoch_ms: start,
            end_epoch_ms: end,
        }) if start < end => {
            let text = text.push(" · ");
            if start <= now && now < end {
                text.push("Scheduled now · ")
            } else {
                text
            }
            .hole(time_or_dated_time(start, now))
            .push("–")
            .hole(TextPart::Time { epoch_ms: end })
        }
        _ => text,
    };
    match details.duration_seconds.and_then(catalog_duration) {
        Some(duration) => text
            .push(" · ")
            .append(super::catalog_duration_text(duration)),
        None => text,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::TextDayPart;

    const HOUR_MS: i64 = 3_600_000;

    fn broadcast(start: i64, end: i64, now: i64) -> Text {
        catalog_entry_details_text(CatalogEntryDetails {
            intent: CatalogEntryIntent::Broadcast,
            action: None,
            availability: StreamAvailability::Unknown,
            scheduled_start_epoch_ms: None,
            duration_seconds: Some((end - start) / 1000),
            broadcast_times: Some(CatalogBroadcastTimes {
                start_epoch_ms: start,
                end_epoch_ms: end,
            }),
            now_epoch_ms: now,
        })
    }

    fn literal(text: &str) -> TextPart {
        TextPart::Literal {
            text: text.to_owned(),
        }
    }

    fn start(epoch_ms: i64, now_epoch_ms: i64) -> TextPart {
        TextPart::LocalDay {
            epoch_ms,
            now_epoch_ms,
            same_day: vec![TextDayPart::Time { epoch_ms }],
            other_day: vec![
                TextDayPart::Weekday { epoch_ms },
                TextDayPart::Literal {
                    text: " ".to_owned(),
                },
                TextDayPart::Date { epoch_ms },
                TextDayPart::Literal {
                    text: " ".to_owned(),
                },
                TextDayPart::Time { epoch_ms },
            ],
        }
    }

    #[test]
    fn a_broadcast_shows_its_times_before_its_length() {
        let (from, to, now) = (21 * HOUR_MS, 22 * HOUR_MS, 8 * HOUR_MS);
        assert_eq!(
            broadcast(from, to, now).parts,
            vec![
                literal("Specific broadcast · Availability unknown · "),
                start(from, now),
                literal("–"),
                TextPart::Time { epoch_ms: to },
                literal(" · 1h"),
            ]
        );
    }

    #[test]
    fn a_broadcast_on_now_is_marked_from_its_start_until_its_end() {
        let (from, to) = (6 * HOUR_MS, 9 * HOUR_MS);
        let marked = |now| {
            broadcast(from, to, now).parts.contains(&literal(
                "Specific broadcast · Availability unknown · Scheduled now · ",
            ))
        };
        assert!(!marked(from - 1));
        assert!(marked(from));
        assert!(marked(to - 1));
        assert!(!marked(to));
    }

    #[test]
    fn times_that_do_not_span_forward_are_left_out() {
        for (from, to) in [(HOUR_MS, HOUR_MS), (2 * HOUR_MS, HOUR_MS)] {
            assert_eq!(
                broadcast(from, to, 0),
                Text::from("Specific broadcast · Availability unknown")
            );
        }
    }
}
