//! A catalog item's listed length and failed catalog requests.

use super::{Text, TextPart};
use crate::{
    CatalogDuration, CatalogFailureNotice, CatalogLimits, CatalogPageEnd, CatalogPageFailure,
    CollectionEpisodesFailure, CollectionEpisodesFooter, catalog_limits, export,
};

/// "1h 58m", "45m", "2h", or "40s" under a minute.
#[export]
pub fn catalog_duration_text(duration: CatalogDuration) -> Text {
    let CatalogDuration {
        hours,
        minutes,
        seconds,
    } = duration;
    Text::from(match (hours, minutes) {
        (0, 0) => format!("{seconds}s"),
        (0, minutes) => format!("{minutes}m"),
        (hours, 0) => format!("{hours}h"),
        (hours, minutes) => format!("{hours}h {minutes}m"),
    })
}

/// A failed catalog request in Find streams.
#[export]
pub fn catalog_failure_text(notice: CatalogFailureNotice) -> Text {
    use CatalogPageFailure as F;
    match notice.failure {
        F::AccessRequired => {
            Text::from("Catalog account access is required. Your configured streams are retained.")
        }
        F::Unsupported => Text::from("This catalog operation is not supported."),
        F::NotVerified => Text::from("Provider catalog access has not been verified."),
        F::NotFound => {
            Text::from("No matching item was found. Your configured streams are retained.")
        }
        F::InvalidInput => Text::from("The input or catalog selection is invalid."),
        F::RateLimited => {
            let text = Text::from("The provider asked us to wait.");
            match notice.retry_at_epoch_ms {
                Some(epoch_ms) => text
                    .push(" Retry after ")
                    .hole(TextPart::DateTime { epoch_ms })
                    .push("."),
                None => text.push(" Try again later."),
            }
        }
        F::Temporary => Text::from(
            "The catalog could not be loaded. Retry; your configured streams are retained.",
        ),
    }
}

/// The end of a Find streams listing that reads no further pages (#1179).
#[export]
pub fn catalog_page_end_text(end: CatalogPageEnd) -> Text {
    match end {
        CatalogPageEnd::Complete => Text::from("No more items."),
        CatalogPageEnd::Truncated => {
            let CatalogLimits { max_results, .. } = catalog_limits();
            Text::from(format!(
                "Showing the first {max_results} results. More results were withheld; narrow your search or choose another collection."
            ))
        }
    }
}

/// Why a collection's episodes could not be listed.
#[export]
pub fn collection_episodes_failure_text(failure: CollectionEpisodesFailure) -> Text {
    Text::from(match failure {
        CollectionEpisodesFailure::NotFound => "This collection was not found.",
        CollectionEpisodesFailure::RateLimited => {
            "The provider is limiting requests. Try again shortly."
        }
        CollectionEpisodesFailure::Unavailable => {
            "Episodes are not available for this collection now. Check its route in Providers."
        }
        CollectionEpisodesFailure::NotLoaded => "Episodes could not be loaded.",
    })
}

/// The button below a collection's episodes.
#[export]
pub fn collection_episodes_footer_text(footer: CollectionEpisodesFooter) -> Text {
    Text::from(match footer {
        CollectionEpisodesFooter::Loading => "Loading episodes…",
        CollectionEpisodesFooter::LoadingMore => "Loading more episodes…",
        CollectionEpisodesFooter::Retry => "Retry",
        CollectionEpisodesFooter::More => "More",
    })
}
