//! A listed item's length as shown (#608): display metadata only.

use crate::export;

/// The longest listed length, seven days; longer values are not display
/// metadata.
pub(crate) const MAX_DURATION_SECONDS: i64 = 7 * 24 * 60 * 60;

/// A listed length as shown: whole seconds under a minute, otherwise minutes
/// rounded to the nearest, as hours and minutes. Unused fields are zero.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct CatalogDuration {
    pub hours: i64,
    pub minutes: i64,
    pub seconds: i64,
}

/// A listed length of `1..=604800` seconds as shown, or `None` outside that
/// range. Ported from Android's `formatCatalogDuration`.
#[export]
pub fn catalog_duration(seconds: i64) -> Option<CatalogDuration> {
    if !(1..=MAX_DURATION_SECONDS).contains(&seconds) {
        return None;
    }
    if seconds < 60 {
        return Some(CatalogDuration {
            hours: 0,
            minutes: 0,
            seconds,
        });
    }
    let minutes = (seconds + 30) / 60;
    Some(CatalogDuration {
        hours: minutes / 60,
        minutes: minutes % 60,
        seconds: 0,
    })
}
