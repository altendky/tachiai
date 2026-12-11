//! Text only Android shows (#1496): its screen sharing setup, which other
//! platforms do not offer, and the developer menu's Android version notice
//! (`A/feature/presentation/ScreenSharingSetup.kt`, `MainActivity.kt`).

use super::Text;
use crate::export;

/// A line only Android shows.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AndroidLine {
    /// The picker's ⋮ item and the setup dialog's title.
    ScreenSharing,
    ScreenSharingHelp,
    ScreenSharingInstructions,
    OpenGoogleHome,
    GoogleHomeUnavailable,
    CastSettings,
    CastSettingsUnavailable,
    Close,
    /// The developer menu on an Android older than 9.
    RequiresAndroid9,
}

/// The line's English.
#[export]
pub fn android_text(line: AndroidLine) -> Text {
    use AndroidLine as L;
    Text::from(match line {
        L::ScreenSharing => "Screen sharing",
        L::ScreenSharingHelp => {
            "Use the same Wi-Fi network for your phone and Chromecast. In Google Home, open your \
             TV's device tile and choose Cast my screen. If offered, choose Cast one app and \
             select Tachiai. Android asks you to confirm sharing. Return to Tachiai before \
             tapping Watch. Google Home or Android's sharing control stops mirroring. Keep your \
             phone unlocked; locking can stop sharing. Protected video or account pages may be \
             blank. Both video feeds and their mixed audio need verification on your TV."
        }
        L::ScreenSharingInstructions => {
            "Start sharing before playback. In Google Home, choose your Chromecast and Cast my \
             screen. Return to Tachiai, then tap Watch."
        }
        L::OpenGoogleHome => "Open Google Home",
        L::GoogleHomeUnavailable => {
            "Google Home could not open. Try Cast settings, or install/open Google Home yourself."
        }
        L::CastSettings => "Cast settings",
        L::CastSettingsUnavailable => {
            "Cast settings could not open. Try Google Home or your phone's screen-sharing controls."
        }
        L::Close => "Close",
        L::RequiresAndroid9 => "Tachiai requires Android 9 or later.",
    })
}
