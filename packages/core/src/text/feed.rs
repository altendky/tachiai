//! Feed failures, recovery actions and waiting panes.

use super::{Text, TextPart, moment, time_or_weekday_time};
use crate::{
    FailureRoute, FeedFailureLine, FeedFailureMessage, FeedFailureReason, FeedRecoveryAction,
    FeedWaitingLine, FeedWaitingMessage, FeedWaitingProgramLine, WaitingRemaining, export,
};

const NO_SYSTEM_NETWORK_FALLBACK: &str = "Tachiai doesn't fall back to the System network.";

/// A route by its user's display name, or the System network's.
pub(crate) fn route_name(route: &FailureRoute) -> &str {
    match route {
        FailureRoute::SystemNetwork => "System network",
        FailureRoute::Imported { title } => title,
    }
}

/// Each reason's own text.
fn reason_text(reason: FeedFailureReason) -> &'static str {
    use FeedFailureReason as R;
    match reason {
        R::LoginMissing => "No saved Twitch login is available. Connect in Providers → Twitch.",
        R::LoginExpired => "The saved Twitch login expired. Reconnect in Providers → Twitch.",
        R::LoginUnavailable => {
            "The saved Twitch login could not be read. Reconnect in Providers → Twitch."
        }
        R::LoginRejected => "Twitch rejected the saved login. Reconnect in Providers → Twitch.",
        R::AbemaAccountUnavailable => {
            "The saved ABEMA account is unavailable. Open ABEMA account in Providers to check the connection."
        }
        R::CatalogConnectionRequired => "Connect or reconnect the Twitch account in Providers.",
        R::CatalogUnavailable => {
            "Twitch channel discovery is unavailable. Check its connection in Providers."
        }
        R::CatalogRateLimited => "Twitch channel discovery is rate limited. Try again later.",
        R::MediaNotFound => "The stream could not be found. A live channel may be offline.",
        R::HttpRejected => "The provider rejected a playback request.",
        R::NetworkFailed => "A playback network request failed. Check your connection.",
        R::NetworkSecurityFailed => "A secure playback connection could not be established.",
        // The feed names its route; this is the fallback without one.
        R::RouteFailed => "The selected route could not be prepared.",
        R::RouteSwitching => "Switching to another configured route.",
        // The feed names its routes; this is the fallback without them.
        R::RoutesExhausted => "No configured route is working.",
        R::MediaBlocked => "A media destination was blocked by this prototype's network policy.",
        R::MediaApprovalRequired => "A new media destination is blocked pending approval.",
        R::UnsupportedMedia => {
            "This prototype cannot play the media format or provider configuration."
        }
        R::LicenseFailed => "The video license could not be prepared.",
        R::PreparationTimeout => "The feed did not finish preparing in time.",
        R::PreparationFailed => "The provider could not prepare this feed.",
        // One sentence per line keeps it readable beside a floating feed.
        R::ChannelNotAiring => {
            "This channel isn't showing a program Tachiai can play right now.\n\
             It may be between broadcasts. Try again when the program starts."
        }
        R::ChannelNotOpen => {
            "This channel isn't open for viewing right now.\n\
             It may be between broadcasts. Try again when the program starts."
        }
        R::NotLiveYet => "This show hasn't started yet.",
        R::PlayerFailed => "The video player could not continue.",
        R::ReplayEnded => "This replay has ended.",
        R::BroadcastEnded => "This broadcast has ended.",
        R::PlaybackLimit => "A playback time or media size limit was reached.",
        R::LivePositionFailed => "The current live position could not be prepared.",
        R::LiveWindowExpired => "The live position is outside or missing from the current window.",
        R::OriginalPlayerNotPaused => "The original provider player could not be paused.",
        R::CleanupFailed => "Playback could not be safely stopped. Close and reopen Tachiai.",
        R::Stopped => "Playback stopped.",
        R::ProviderRemoved => "This provider was removed.",
        R::StreamRemoved => "This stream was removed.",
        // ABEMA's own refusals of a broadcast or replay (#1753).
        R::AbemaNotFree => "ABEMA doesn't offer this free to watch. It may need ABEMA Premium.",
        R::AbemaWindowEnded => "ABEMA's free viewing period for this has ended.",
        R::AbemaRegionRefused => {
            "ABEMA's region check didn't confirm this connection is in Japan. \
             Check ABEMA's route in Providers."
        }
        R::AbemaRestricted => "ABEMA restricts how this can be watched, and Tachiai can't play it.",
    }
}

/// A failed feed's text: its line, the HTTP status and player error when
/// shown, then when an off-air channel was last checked (#557).
#[export]
pub fn feed_failure_text(message: FeedFailureMessage) -> Text {
    let mut text = match &message.line {
        FeedFailureLine::Reason { reason } => Text::from(reason_text(*reason)),
        FeedFailureLine::RouteFailed { route } => match route {
            FailureRoute::SystemNetwork => {
                Text::from("The System network connection could not be prepared.")
            }
            FailureRoute::Imported { title } => Text::from("The route ")
                .push(title)
                .push(" could not be prepared. ")
                .push(NO_SYSTEM_NETWORK_FALLBACK),
        },
        FeedFailureLine::RoutesExhausted {
            routes,
            no_system_fallback,
        } => {
            let names: Vec<&str> = routes.iter().map(route_name).collect();
            let text = Text::from("No configured route is working (")
                .push(&names.join(", "))
                .push(").");
            if *no_system_fallback {
                text.push(" ").push(NO_SYSTEM_NETWORK_FALLBACK)
            } else {
                text
            }
        }
        FeedFailureLine::FellBehindLive => Text::from("Playback fell behind live."),
        FeedFailureLine::ConnectionInterrupted => Text::from("Playback connection interrupted."),
    };
    if let Some(status) = message.http_status {
        text = text.push(&format!(" HTTP {status}."));
    }
    if let Some(code) = message.player_code {
        text = text.push(&format!(" Player error {code}."));
    }
    if let Some(epoch_ms) = message.checked_at_epoch_ms {
        text = text
            .push("\nLast checked at ")
            .hole(TextPart::TimeWithSeconds { epoch_ms })
            .push(".");
    }
    text
}

/// A recovery action's button label.
#[export]
pub fn feed_recovery_action_text(action: FeedRecoveryAction) -> Text {
    Text::from(match action {
        FeedRecoveryAction::GoLive => "Go live",
        FeedRecoveryAction::Retry => "Retry",
        FeedRecoveryAction::CheckConnection => "Check connection",
        FeedRecoveryAction::PlayAgain => "Play again",
        FeedRecoveryAction::CheckNow => "Check now",
    })
}

/// "45 s", "30 min", "2 h 5 min" or "23 h".
#[export]
pub fn waiting_remaining_text(remaining: WaitingRemaining) -> Text {
    Text::from(match remaining {
        WaitingRemaining::Seconds { seconds } => format!("{seconds} s"),
        WaitingRemaining::Minutes { minutes } => format!("{minutes} min"),
        WaitingRemaining::HoursMinutes { hours, minutes } => format!("{hours} h {minutes} min"),
        WaitingRemaining::Hours { hours } => format!("{hours} h"),
    })
}

/// A waiting feed's pane: its first line, a waiting channel's scheduled
/// program, then when it was last checked, one per line. `title` is the
/// program's title, which the host has when the message names a program.
/// A time on another local day than the message's now names its weekday.
#[export]
pub fn feed_waiting_text(message: FeedWaitingMessage, title: String) -> Text {
    let now = message.now_epoch_ms;
    let line = match message.line {
        FeedWaitingLine::ChannelWaiting => Text::from("Waiting for this channel to go live."),
        FeedWaitingLine::ChannelNotOpen => {
            Text::from("This channel isn't open for viewing right now. Waiting for it to open.")
        }
        FeedWaitingLine::BroadcastWaiting => Text::from("Waiting for this broadcast to start."),
        FeedWaitingLine::StartsAt {
            start_epoch_ms,
            remaining,
        } => Text::from("Not live yet. Starts ")
            .hole(moment(start_epoch_ms, now))
            .push(" (in ")
            .append(waiting_remaining_text(remaining))
            .push(")."),
        FeedWaitingLine::ShouldHaveStarted { start_epoch_ms } => {
            Text::from("Not live yet. Should have started ")
                .hole(moment(start_epoch_ms, now))
                .push(".")
        }
    };
    let program = message.program.map(|program| match program {
        FeedWaitingProgramLine::ScheduledNow { end_epoch_ms } => Text::from("Scheduled now: ")
            .push(&title)
            .push(" (until ")
            .hole(time_or_weekday_time(end_epoch_ms, now))
            .push(")."),
        FeedWaitingProgramLine::Next {
            start_epoch_ms,
            remaining,
        } => Text::from("Next: ")
            .push(&title)
            .push(" ")
            .hole(moment(start_epoch_ms, now))
            .push(" (in ")
            .append(waiting_remaining_text(remaining))
            .push(")."),
    });
    let checked = message
        .last_checked_epoch_ms
        .map(|epoch_ms| Text::from("Last checked ").hole(TextPart::Time { epoch_ms }));
    Text::join([Some(line), program, checked].into_iter().flatten(), "\n")
}
