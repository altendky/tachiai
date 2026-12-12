//! The provider browser pane's rules (Android's `platform/web`): its status
//! lines, how long a command's acknowledgment is awaited, the user agent it
//! presents and its popup policy. The host keeps the browser itself: it
//! loads pages, runs the provider adapter's scripts and parses addresses.

use crate::{Text, export};

/// What the pane shows about its page or its last command.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum BrowserPaneStatus {
    Loading,
    Ready,
    /// The page failed to load, with the host's short description.
    Failed {
        detail: String,
    },
    RendererGone,
    Reloading,
    SurfaceUnavailable,
    ControlsUnavailable,
    AwaitingAcknowledgment,
    NotAcknowledged,
    /// A command's outcome as the provider's player reported it, if it did.
    Outcome {
        outcome: Option<String>,
    },
}

/// The status's English.
#[export]
pub fn browser_pane_status_text(status: BrowserPaneStatus) -> Text {
    use BrowserPaneStatus as S;
    Text::from(match status {
        S::Loading => "Loading provider page".to_owned(),
        S::Ready => "Ready for user interaction".to_owned(),
        S::Failed { detail } => format!("Provider page failed to load ({detail})"),
        S::RendererGone => "Browser renderer stopped; recreating the pane".to_owned(),
        S::Reloading => "Reloading provider page".to_owned(),
        S::SurfaceUnavailable => "Browser surface is unavailable".to_owned(),
        S::ControlsUnavailable => "Provider controls are unavailable on this page".to_owned(),
        S::AwaitingAcknowledgment => "Waiting for player acknowledgment".to_owned(),
        S::NotAcknowledged => {
            "Player did not acknowledge the command; use its own controls".to_owned()
        }
        S::Outcome { outcome } => outcome_text(outcome.as_deref()),
    })
}

fn outcome_text(outcome: Option<&str>) -> String {
    match outcome {
        None | Some("null") => "Command sent; outcome unknown",
        Some("not ready") => "Player is not ready; use its Start control",
        Some("failed") => "Player command failed",
        Some(value) if value.contains("unavailable") => {
            "The provider player is not currently visible"
        }
        Some(value) if value.contains("blocked") => {
            "Playback requires interaction with the provider player"
        }
        Some("paused") => "Paused",
        Some("muted") => "Muted",
        Some("unmuted") => "Unmuted",
        Some(value) if value.starts_with("volume ") => return format!("Provider V{}", &value[1..]),
        Some("play requested" | "playing") => "Play requested",
        Some("pause requested") => "Pause requested",
        Some("mute requested") => "Mute requested",
        Some("unmute requested") => "Sound requested",
        Some(_) => "Command sent",
    }
    .to_owned()
}

/// How a pending command's acknowledgment is awaited: `attempts` reads,
/// `interval_ms` apart, before the pane says it was not acknowledged.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct BrowserCommandPoll {
    pub attempts: u32,
    pub interval_ms: u32,
}

/// The acknowledgment wait: 15 reads, 200 ms apart.
#[export]
pub fn browser_command_poll() -> BrowserCommandPoll {
    BrowserCommandPoll {
        attempts: 15,
        interval_ms: 200,
    }
}

/// The browser a provider page is shown as.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BrowserAgentIdentity {
    /// The platform browser's own user agent.
    Default,
    /// The platform's mobile Chrome, without its embedded-view markers.
    MobileChrome,
    /// Desktop Chrome on Windows, at the platform browser's Chrome version.
    DesktopChrome,
}

/// The user agent the pane presents as `identity`, from the platform
/// browser's own `default_user_agent`. One it cannot rewrite stays as it is.
#[export]
pub fn browser_user_agent(identity: BrowserAgentIdentity, default_user_agent: String) -> String {
    match identity {
        BrowserAgentIdentity::Default => default_user_agent,
        BrowserAgentIdentity::MobileChrome => {
            if default_user_agent.contains("; wv")
                && default_user_agent.contains("Version/4.0 ")
                && default_user_agent.contains("Chrome/")
            {
                default_user_agent
                    .replace("; wv", "")
                    .replace("Version/4.0 ", "")
            } else {
                default_user_agent
            }
        }
        BrowserAgentIdentity::DesktopChrome => match chrome_version(&default_user_agent) {
            Some(version) => format!(
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
                 (KHTML, like Gecko) Chrome/{version} Safari/537.36"
            ),
            None => default_user_agent,
        },
    }
}

/// The first non-empty text after a "Chrome/", up to the next space.
fn chrome_version(user_agent: &str) -> Option<&str> {
    user_agent
        .match_indices("Chrome/")
        .find_map(|(at, marker)| {
            let version = user_agent[at + marker.len()..].split(' ').next()?;
            (!version.is_empty()).then_some(version)
        })
}

/// One resource a provider page asks the browser for: protected media (DRM
/// playback's key system), or anything else (camera, microphone, MIDI,
/// fullscreen, the clipboard and the rest).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BrowserPermission {
    ProtectedMedia,
    Other,
}

/// Whether provider content gets what it asked for (Android's
/// `MediaPermissionPolicy`, #1500): protected media only, only for an origin
/// the provider's adapter allows it, and only when it is the sole resource
/// requested. Anything else is refused. The host decides the origin and
/// grants exactly the protected-media resource when this allows it.
#[export]
pub fn browser_permission_granted(requested: Vec<BrowserPermission>, origin_allowed: bool) -> bool {
    origin_allowed && requested == [BrowserPermission::ProtectedMedia]
}

/// Whether a provider page may open a popup: the provider allows some popup
/// hosts, the user asked for it and no popup is open yet.
#[export]
pub fn browser_popup_can_open(has_hosts: bool, user_gesture: bool, already_open: bool) -> bool {
    has_hosts && user_gesture && !already_open
}

/// Where a popup navigates, as the host's address check found it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BrowserPopupAddress {
    /// No readable address.
    Missing,
    /// A new window's initial `about:blank`.
    InitialBlank,
    /// HTTPS on exactly one of the popup's hosts.
    Allowed,
    /// HTTPS on exactly one of another provider's hosts.
    Alternate,
    Other,
}

/// A popup's navigation so far.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub struct BrowserPopupState {
    /// It has reached an allowed HTTPS page.
    pub visited_https: bool,
    /// A refused navigation closed it to any other.
    pub blocked: bool,
}

/// What a popup navigation's start decided.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum BrowserPopupDecision {
    /// The initial blank page loads, but is never displayed.
    Blank,
    /// An allowed page loads and becomes the page that may be displayed.
    Load,
    /// Refused; the popup stays blocked.
    Refuse,
}

/// The popup's next state and decision.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct BrowserPopupStep {
    pub state: BrowserPopupState,
    pub decision: BrowserPopupDecision,
}

/// A popup navigation's start: once refused, every navigation is; its
/// initial blank page loads only before any allowed page; otherwise only an
/// allowed page loads. An alternate provider's page is refused here.
#[export]
pub fn browser_popup_start(
    state: BrowserPopupState,
    address: BrowserPopupAddress,
) -> BrowserPopupStep {
    let decision = match address {
        _ if state.blocked => BrowserPopupDecision::Refuse,
        BrowserPopupAddress::InitialBlank if !state.visited_https => BrowserPopupDecision::Blank,
        BrowserPopupAddress::Allowed => BrowserPopupDecision::Load,
        _ => BrowserPopupDecision::Refuse,
    };
    BrowserPopupStep {
        state: BrowserPopupState {
            visited_https: state.visited_https || decision == BrowserPopupDecision::Load,
            blocked: state.blocked || decision == BrowserPopupDecision::Refuse,
        },
        decision,
    }
}
