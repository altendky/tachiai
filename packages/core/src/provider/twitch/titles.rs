//! Tachiai's own titles for Twitch items whose metadata it does not have
//! (#643: never translated, since they are saved as the item's title).

use crate::export;

/// The title of a video or channel Twitch no longer returns.
#[export]
pub fn twitch_unavailable_title(video: bool, identity: String) -> String {
    format!(
        "Unavailable Twitch {} {identity}",
        if video { "video" } else { "channel" }
    )
}

/// The title of a public video link imported without metadata.
#[export]
pub fn twitch_unchecked_video_title(id: String) -> String {
    format!("Public Twitch video {id} (metadata not checked)")
}
