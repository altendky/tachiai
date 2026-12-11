//! The restart relays' and the feed preparation page's English and timing,
//! and how a feed is labelled in the viewer (#1381), with Android's wording
//! (`PlaybackRestartActivity`, `MainProcessRestartActivity`, `RestartRelay`,
//! `PrototypeRecovery` and `PrototypeActivity`).

use super::Text;
use crate::export;

/// A line of a restart relay: the page shown while the player's process
/// (#784) or the whole app (#773) restarts.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RestartRelayLine {
    PlayerRestarting,
    PlayerRestartFailed,
    AppRestarting,
    AppRestartFailed,
    /// The button that checks the restart again.
    CheckAgain,
    /// The button that closes the relay.
    Close,
}

/// A restart relay's English.
#[export]
pub fn restart_relay_text(line: RestartRelayLine) -> Text {
    Text::from(match line {
        RestartRelayLine::PlayerRestarting => "Restarting the player…",
        RestartRelayLine::PlayerRestartFailed => {
            "The player could not be restarted safely. Saved setup and picker choices have been kept."
        }
        RestartRelayLine::AppRestarting => "Restarting Tachiai…",
        RestartRelayLine::AppRestartFailed => {
            "Tachiai could not be restarted safely. Saved app data has been kept."
        }
        RestartRelayLine::CheckAgain => "Check again",
        RestartRelayLine::Close => "Close",
    })
}

/// A restart relay's timing.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct RestartRelayLimits {
    /// The restarting process ends once the relay covers its page, or after
    /// this long at most.
    pub cover_limit_ms: i64,
    /// Once the old process has ended, the relay's message stays at least
    /// this long after it first showed, so it can be read.
    pub message_min_ms: i64,
    /// A message that has not shown delays the restart by at most this long
    /// after the old process ended.
    pub message_wait_ms: i64,
    /// The player's restart relay waits at most this long for the old
    /// player process to exit before it fails.
    pub exit_wait_ms: i64,
    /// How often a relay checks the old process and its message again.
    pub poll_ms: i64,
    /// How long a restarting process waits for failure records already
    /// reported to be written before it ends.
    pub journal_flush_ms: i64,
}

/// A restart relay's timing.
#[export]
pub fn restart_relay_limits() -> RestartRelayLimits {
    RestartRelayLimits {
        cover_limit_ms: 2_000,
        message_min_ms: 500,
        message_wait_ms: 1_000,
        exit_wait_ms: 10_000,
        poll_ms: 50,
        journal_flush_ms: 1_000,
    }
}

/// Whether a relay may go on with the restart at `now_ms`: its message has
/// shown for [`RestartRelayLimits::message_min_ms`] since `drawn_at_ms`, or,
/// never drawn, the old process ended (`ready_at_ms`)
/// [`RestartRelayLimits::message_wait_ms`] ago.
#[export]
pub fn restart_message_shown(now_ms: i64, drawn_at_ms: Option<i64>, ready_at_ms: i64) -> bool {
    let limits = restart_relay_limits();
    match drawn_at_ms {
        Some(drawn) => now_ms.saturating_sub(drawn) >= limits.message_min_ms,
        None => now_ms.saturating_sub(ready_at_ms) >= limits.message_wait_ms,
    }
}

/// "Playback recovery required"'s English when the saved picker choices
/// could not be restored.
#[export]
pub fn picker_restore_failed_text() -> Text {
    Text::from(
        "The saved picker choices could not be restored. Choose the feeds again, then restart Tachiai. Saved routes and authorization will be kept.",
    )
}

/// A line of the page shown while the viewer's feeds prepare.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PreparingFeedsLine {
    Heading,
    /// The heading's button back to the picker.
    BackToSources,
    /// What is happening: one feed, or a pair whose ABEMA feed uses the
    /// cached provider modules or may need its web player.
    Notice {
        pair: bool,
        cached_abema: bool,
    },
}

/// The feed preparation page's English.
#[export]
pub fn preparing_feeds_text(line: PreparingFeedsLine) -> Text {
    Text::from(match line {
        PreparingFeedsLine::Heading => "Preparing feeds",
        PreparingFeedsLine::BackToSources => "Back to sources",
        PreparingFeedsLine::Notice { pair: false, .. } => "Preparing your feed…",
        PreparingFeedsLine::Notice {
            cached_abema: true, ..
        } => {
            "Preparing your feeds… ABEMA uses cached provider modules, without opening its player page. No account entry is needed."
        }
        PreparingFeedsLine::Notice { .. } => {
            "Preparing your feeds… ABEMA may ask you to keep using the web player. No account entry is needed for these fixed sources."
        }
    })
}

/// A selected stream as the viewer names it: its provider instance's
/// display names (the model's `provider_display_names`) and its title,
/// "Tokyo · Twitch · Title".
#[export]
pub fn viewer_source_label(primary: String, provider: Option<String>, title: String) -> String {
    format!(
        "{} · {title}",
        super::provider_inline_name(primary, provider)
    )
}

/// A feed's label in the viewer: its side and its stream's label, or that
/// no stream is selected ("A · No source selected").
#[export]
pub fn viewer_feed_label(feed: String, source_label: Option<String>) -> String {
    format!(
        "{feed} · {}",
        source_label.as_deref().unwrap_or("No source selected")
    )
}
