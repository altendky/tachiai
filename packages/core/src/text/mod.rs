//! The English for the core's own messages (#991), written once here.
//!
//! Each `*_text` function turns one of the core's structured messages into a
//! [`Text`]: English literals with typed holes for what follows the device's
//! locale. Each platform has one small renderer that fills the holes natively:
//! local times and dates, weekdays, the same-local-day choice and the decimal
//! separator.
//! Counts and codes are ASCII digits, and the playback clock keeps its fixed
//! `h:mm:ss` form, so both are written here as literals.
//!
//! The conformance vectors pin the rendered English in each case's `text`:
//! a suite's `text` names the function that renders its `expected` value.
//! When translations are wanted, this English moves into a catalog.

use crate::export;

mod accounts;
mod android;
mod app_shell;
mod catalog;
mod catalog_notices;
mod controls;
mod desktop;
mod feed;
mod licenses;
mod picker;
mod playback_notices;
mod provider_cleanup;
mod quality;
mod restart;
mod route_settings;
mod routes;
mod settings;
mod status;
mod timing;
mod viewer;

pub use accounts::*;
pub use android::*;
pub use app_shell::*;
pub use catalog::*;
pub use catalog_notices::*;
pub(crate) use controls::*;
pub use controls::{ViewerControlWord, viewer_control_word_text};
pub use desktop::*;
pub use feed::*;
pub use licenses::*;
pub use picker::*;
pub use playback_notices::*;
pub use provider_cleanup::*;
pub use quality::*;
pub use restart::*;
pub use route_settings::*;
pub use routes::*;
pub use settings::*;
pub use status::*;
pub use timing::*;
pub use viewer::*;

/// A message's English: literal text and holes for native formatting, in order.
#[export]
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash)]
pub struct Text {
    pub parts: Vec<TextPart>,
}

/// One piece of a [`Text`].
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TextPart {
    /// English, shown as written.
    Literal { text: String },
    /// A short local time, such as "9:30 PM".
    Time { epoch_ms: i64 },
    /// A local time with seconds.
    TimeWithSeconds { epoch_ms: i64 },
    /// A short local weekday, such as "Sat".
    Weekday { epoch_ms: i64 },
    /// A local date and time with seconds, in the locale's medium style, such
    /// as "Dec 5, 2026, 9:30:15 PM".
    DateTime { epoch_ms: i64 },
    /// A nonnegative number of tenths, with one fraction digit, the locale's
    /// decimal separator and no grouping ("1.3", or "1,3").
    Tenths { tenths: i64 },
    /// `same_day` when `epoch_ms` falls on the local day of `now_epoch_ms`,
    /// otherwise `other_day`.
    LocalDay {
        epoch_ms: i64,
        now_epoch_ms: i64,
        same_day: Vec<TextDayPart>,
        other_day: Vec<TextDayPart>,
    },
}

/// One piece of a [`TextPart::LocalDay`] choice. `Date` is a short local
/// month and day without the year, in the locale's order, such as "Dec 8".
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum TextDayPart {
    Literal { text: String },
    Time { epoch_ms: i64 },
    Weekday { epoch_ms: i64 },
    Date { epoch_ms: i64 },
}

impl Text {
    /// Appends English, joining it to a preceding literal.
    pub(crate) fn push(mut self, text: &str) -> Self {
        if text.is_empty() {
            return self;
        }
        match self.parts.last_mut() {
            Some(TextPart::Literal { text: last }) => last.push_str(text),
            _ => self.parts.push(TextPart::Literal {
                text: text.to_owned(),
            }),
        }
        self
    }

    /// Appends a hole.
    pub(crate) fn hole(mut self, part: TextPart) -> Self {
        match part {
            TextPart::Literal { text } => return self.push(&text),
            part => self.parts.push(part),
        }
        self
    }

    /// Appends another text.
    pub(crate) fn append(self, other: Text) -> Self {
        other.parts.into_iter().fold(self, Text::hole)
    }

    /// Texts joined by `separator`.
    pub(crate) fn join(texts: impl IntoIterator<Item = Text>, separator: &str) -> Self {
        texts
            .into_iter()
            .enumerate()
            .fold(Text::default(), |joined, (index, text)| {
                if index == 0 {
                    joined
                } else {
                    joined.push(separator)
                }
                .append(text)
            })
    }
}

impl From<&str> for Text {
    fn from(text: &str) -> Self {
        Text::default().push(text)
    }
}

impl From<String> for Text {
    fn from(text: String) -> Self {
        Text::default().push(&text)
    }
}

/// "at 9:30 PM" on the same local day as `now_epoch_ms`, else "Sat 9:30 PM".
pub(crate) fn moment(epoch_ms: i64, now_epoch_ms: i64) -> TextPart {
    TextPart::LocalDay {
        epoch_ms,
        now_epoch_ms,
        same_day: vec![
            TextDayPart::Literal {
                text: "at ".to_owned(),
            },
            TextDayPart::Time { epoch_ms },
        ],
        other_day: weekday_time(epoch_ms),
    }
}

/// "9:30 PM" on the same local day as `now_epoch_ms`, else "Sat 9:30 PM".
pub(crate) fn time_or_weekday_time(epoch_ms: i64, now_epoch_ms: i64) -> TextPart {
    TextPart::LocalDay {
        epoch_ms,
        now_epoch_ms,
        same_day: vec![TextDayPart::Time { epoch_ms }],
        other_day: weekday_time(epoch_ms),
    }
}

/// "9:30 PM" on the same local day as `now_epoch_ms`, else "Sat Dec 5
/// 9:30 PM": a day a week away has the same weekday (#1754).
pub(crate) fn time_or_dated_time(epoch_ms: i64, now_epoch_ms: i64) -> TextPart {
    let space = || TextDayPart::Literal {
        text: " ".to_owned(),
    };
    TextPart::LocalDay {
        epoch_ms,
        now_epoch_ms,
        same_day: vec![TextDayPart::Time { epoch_ms }],
        other_day: vec![
            TextDayPart::Weekday { epoch_ms },
            space(),
            TextDayPart::Date { epoch_ms },
            space(),
            TextDayPart::Time { epoch_ms },
        ],
    }
}

fn weekday_time(epoch_ms: i64) -> Vec<TextDayPart> {
    vec![
        TextDayPart::Weekday { epoch_ms },
        TextDayPart::Literal {
            text: " ".to_owned(),
        },
        TextDayPart::Time { epoch_ms },
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    fn literal(text: &str) -> TextPart {
        TextPart::Literal {
            text: text.to_owned(),
        }
    }

    #[test]
    fn adjacent_literals_join_and_empty_ones_vanish() {
        let text = Text::from("a")
            .push("")
            .push("b")
            .hole(TextPart::Time { epoch_ms: 1 })
            .hole(literal("c"))
            .append(Text::from("d").hole(TextPart::Tenths { tenths: 13 }));
        assert_eq!(
            text.parts,
            vec![
                literal("ab"),
                TextPart::Time { epoch_ms: 1 },
                literal("cd"),
                TextPart::Tenths { tenths: 13 },
            ]
        );
        assert_eq!(Text::from(""), Text::default());
    }

    #[test]
    fn join_separates_texts() {
        let joined = Text::join(["a", "b", "c"].map(Text::from), ", ");
        assert_eq!(joined, Text::from("a, b, c"));
        assert_eq!(Text::join(Vec::<Text>::new(), ", "), Text::default());
    }
}
