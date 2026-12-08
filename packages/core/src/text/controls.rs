//! The viewer controls' labels and states (#1304).

use super::Text;
use crate::ControlWords;

pub(crate) fn control_text(words: ControlWords) -> Text {
    let paired_layout = |landscape| {
        if landscape {
            "Portrait / stacked layout"
        } else {
            "Landscape / PiP layout"
        }
    };
    let single_layout = |landscape| {
        if landscape {
            "Portrait layout"
        } else {
            "Landscape layout"
        }
    };
    Text::from(match words {
        ControlWords::Play => "Play",
        ControlWords::Pause => "Pause",
        ControlWords::Mark => "Mark",
        ControlWords::Marked => "Marked",
        ControlWords::EventMarked => "Event marked; activate to clear both marks",
        ControlWords::EventNotMarked => "Event not marked",
        ControlWords::AdjustmentInProgress => "Adjustment in progress",
        ControlWords::AddsToDelay => "Building delay; adds to the delay",
        ControlWords::ReducesDelay => "Building delay; reduces the delay",
        ControlWords::StartOver => "Start over",
        ControlWords::PlaybackStatus => "Playback status",
        ControlWords::Quality => "Quality",
        ControlWords::Layout { paired, landscape } if paired => paired_layout(landscape),
        ControlWords::Layout { landscape, .. } => single_layout(landscape),
        ControlWords::Swap => "Swap primary feed",
        // The host's feed label, which already names its slot in a pair.
        ControlWords::BackToLive { paired, label } if paired => {
            return Text::from(format!("Back to live {label}"));
        }
        ControlWords::BackToLive { label, .. } => {
            return Text::from(format!("Back to live · {label}"));
        }
        ControlWords::Stop { paired } if paired => "Stop both",
        ControlWords::Stop { .. } => "Stop playback",
    })
}
