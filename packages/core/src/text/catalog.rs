//! A catalog item's listed length.

use super::Text;
use crate::{CatalogDuration, export};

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
