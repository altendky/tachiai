//! The Timing panel's pair offset controls: the toggle, its state and the
//! readback lines.

use crate::{PairOffsetMessage, TimelineConsistency, export};

/// The readback's last line, besides the offsets.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairOffsetReadbackMessage {
    /// "Loading pair offset…"
    Loading,
    /// "Pair offset could not be read; saved data was not replaced."
    ReadFailed,
    /// "Waiting for both feeds."
    WaitingForFeeds,
    /// The session's status line.
    Session { message: PairOffsetMessage },
    /// A line the host words itself.
    Host,
}

/// What the pair offset session shows: its offset value, the confirmed
/// applied offset (unknown is `None`; a seek is never assumed complete) and
/// whether a change can be made now.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PairOffsetReadback {
    /// The offset value to apply: positive advances A relative to B.
    pub saved_offset_ms: Option<i64>,
    pub enabled: bool,
    pub applied_offset_ms: Option<i64>,
    pub busy: bool,
    pub available: bool,
    /// Whether the saved offset is applied, when the session knows; otherwise
    /// any nonzero applied offset counts.
    pub offset_active: Option<bool>,
    /// The offset has marked timestamps.
    pub has_correspondence: bool,
    /// Whether the marked timestamps' timelines still agree, when they exist.
    pub timeline: Option<TimelineConsistency>,
    pub message: Option<PairOffsetReadbackMessage>,
}

/// The toggle's label.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PairOffsetToggle {
    /// "Offset: On"
    On,
    /// "Offset: Off"
    Off,
    /// "Apply offset"
    Apply,
}

/// The toggle's state for accessibility.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PairOffsetToggleState {
    /// "Offset applied"
    Applied,
    /// "Current offset unknown"
    Unknown,
    /// "Offset off"
    Off,
    /// "Offset not applied"
    NotApplied,
}

/// One readback line.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairOffsetReadbackLine {
    /// "Offset value: advance A by 2.5 s relative to B."
    OffsetValue {
        offset_ms: i64,
    },
    /// "No offset value to apply."
    NoOffsetValue,
    /// "Current offset is unknown."
    AppliedUnknown,
    /// "No offset applied."
    NoneApplied,
    /// "Applied offset: advance B by 0.25 s relative to A."
    Applied {
        offset_ms: i64,
    },
    /// "Offset value is retained."
    Retained,
    /// Marked timestamps and their timelines.
    Timeline {
        consistency: TimelineConsistency,
    },
    /// "Updating offset…"
    Updating,
    /// "Offset changes are unavailable right now."
    Unavailable,
    Message {
        message: PairOffsetReadbackMessage,
    },
}

/// The controls as shown.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairOffsetReadbackView {
    pub toggle: PairOffsetToggle,
    /// The toggle is selected.
    pub on: bool,
    pub state: PairOffsetToggleState,
    /// What the toggle asks for: `true` to turn the offset on, `false` to turn
    /// it off, `None` when it offers nothing. The host also disables it while
    /// its pair is busy.
    pub action: Option<bool>,
    pub lines: Vec<PairOffsetReadbackLine>,
}

/// The pair offset controls for a readback.
#[export]
pub fn pair_offset_readback_view(readback: PairOffsetReadback) -> PairOffsetReadbackView {
    let applied = readback.applied_offset_ms;
    let saved = readback.saved_offset_ms;
    let on = readback
        .offset_active
        .unwrap_or(applied.is_some_and(|offset| offset != 0));
    let nothing_saved = saved.is_none_or(|offset| offset == 0);
    let toggle = if on {
        PairOffsetToggle::On
    } else if (!readback.has_correspondence && nothing_saved)
        || (!readback.enabled && applied == Some(0))
    {
        PairOffsetToggle::Off
    } else {
        PairOffsetToggle::Apply
    };
    let state = match applied {
        _ if on => PairOffsetToggleState::Applied,
        None => PairOffsetToggleState::Unknown,
        Some(0) => PairOffsetToggleState::Off,
        Some(_) => PairOffsetToggleState::NotApplied,
    };
    let action = match applied {
        _ if !readback.available || readback.busy => None,
        None => None,
        Some(offset) if readback.offset_active.unwrap_or(offset != 0) => Some(false),
        Some(_) => (readback.has_correspondence || !nothing_saved).then_some(true),
    };
    let mut lines = vec![
        saved.map_or(PairOffsetReadbackLine::NoOffsetValue, |offset_ms| {
            PairOffsetReadbackLine::OffsetValue { offset_ms }
        }),
        match applied {
            None => PairOffsetReadbackLine::AppliedUnknown,
            Some(0) => PairOffsetReadbackLine::NoneApplied,
            Some(offset_ms) => PairOffsetReadbackLine::Applied { offset_ms },
        },
    ];
    if saved.is_some() && !on {
        lines.push(PairOffsetReadbackLine::Retained);
    }
    if let Some(consistency) = readback.timeline.filter(|_| readback.has_correspondence) {
        lines.push(PairOffsetReadbackLine::Timeline { consistency });
    }
    if readback.busy {
        lines.push(PairOffsetReadbackLine::Updating);
    } else if !readback.available {
        lines.push(PairOffsetReadbackLine::Unavailable);
    }
    if let Some(message) = readback.message {
        lines.push(PairOffsetReadbackLine::Message { message });
    }
    PairOffsetReadbackView {
        toggle,
        on,
        state,
        action,
        lines,
    }
}
