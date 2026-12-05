//! Account notices.

use super::Text;
use crate::{TwitchForgetNotice, export};

/// What Forget says about a Twitch account (Android's Forget messages; the
/// web's wording for an unconfirmed revocation).
#[export]
pub fn twitch_forget_notice_text(notice: TwitchForgetNotice) -> Text {
    Text::from(match notice {
        TwitchForgetNotice::Forgotten => "Twitch account forgotten on this device.",
        TwitchForgetNotice::RevocationUnconfirmed => {
            "Account cleared locally; Twitch revocation could not be confirmed."
        }
        TwitchForgetNotice::NotCleared => {
            "Twitch account could not be cleared. Access remains blocked. Retry Forget."
        }
    })
}
