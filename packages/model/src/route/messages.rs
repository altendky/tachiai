//! The English for route import (#991, core-data-model.md drift 28): the
//! kinds' titles, the import field's label, the Routes help and the refused
//! import messages, with Android's wording (`A/platform/network/
//! ConnectionProfile.kt`, `RouteProtocol.kt`, the five protocol handlers and
//! `A/feature/connections/ConnectionProfilesActivity.kt`).
//!
//! `offered` is the host's kinds; each list names the known ones among them
//! once, in Android's registry order, so every host words them alike.
//! Android's `SOURCE` message (its content-URI file sources) and the web
//! store's messages stay native.

use tachiai_core::{RouteTextPlatform, Text};

use super::{KNOWN, KnownKind, RouteImportCategory, RouteImportDetail, RouteKind, recognize};
use crate::export;

impl KnownKind {
    fn title(self) -> &'static str {
        match self {
            KnownKind::Wireguard => "WireGuard",
            KnownKind::HttpConnect => "HTTP CONNECT proxy",
            KnownKind::Socks5 => "SOCKS5 proxy",
            KnownKind::Openvpn => "OpenVPN",
            KnownKind::Openconnect => "OpenConnect",
        }
    }

    fn label(self) -> &'static str {
        match self {
            KnownKind::Wireguard => "WireGuard configuration",
            KnownKind::HttpConnect => "http:// proxy URL",
            KnownKind::Socks5 => "socks5:// proxy URL",
            KnownKind::Openvpn => "certificate-only OpenVPN configuration",
            KnownKind::Openconnect => "certificate-only OpenConnect configuration",
        }
    }

    fn hint(self) -> &'static str {
        match self {
            KnownKind::Wireguard => "a WireGuard configuration",
            KnownKind::HttpConnect => "an http:// proxy URL with an explicit port",
            KnownKind::Socks5 => "a socks5:// proxy URL with an explicit port",
            KnownKind::Openvpn => {
                "a certificate-only OpenVPN configuration with one numeric remote and inline CA, certificate and key"
            }
            KnownKind::Openconnect => {
                "an [OpenConnect] certificate-only configuration with an HTTPS Server, numeric IPv4 Bootstrap and inline CA, certificate and key"
            }
        }
    }
}

/// The known kinds among `offered`, each once, joined with " or ".
fn listed(offered: &[RouteKind], text: fn(KnownKind) -> &'static str) -> String {
    KNOWN
        .iter()
        .filter(|kind| offered.contains(&kind.kind()))
        .map(|kind| text(*kind))
        .collect::<Vec<_>>()
        .join(" or ")
}

/// A kind's title, such as "HTTP CONNECT proxy"; an unsupported kind's token.
#[export]
pub fn route_kind_title(kind: RouteKind) -> Text {
    match kind.known() {
        Some(known) => Text::from(known.title()),
        None => Text::from(kind.token()),
    }
}

/// The import field's label: the offered kinds' formats.
#[export]
pub fn route_import_label_text(offered: Vec<RouteKind>) -> Text {
    Text::from(listed(&offered, KnownKind::label))
}

/// The Routes page's help, naming the offered kinds.
#[export]
pub fn route_import_help_text(offered: Vec<RouteKind>) -> Text {
    Text::from(format!(
        "Import and save {} route configurations, then assign one in Providers. Saving does not \
         connect or change your system VPN; the native viewer opens the selected route at playback.",
        listed(&offered, KnownKind::title)
    ))
}

/// A refused import's message: the detail's when it has one, otherwise the
/// category's. A kind the host does not offer reads as an unrecognized format.
#[export]
pub fn route_import_failure_text(
    category: RouteImportCategory,
    detail: RouteImportDetail,
    offered: Vec<RouteKind>,
) -> Text {
    Text::from(match detail {
        RouteImportDetail::WireGuardOnePeer => {
            "This first importer supports exactly one WireGuard peer.".to_owned()
        }
        RouteImportDetail::WireGuardDnsNotRouted => "WireGuard needs DNS servers routed through \
            the peer for its interface addresses. Nothing was saved."
            .to_owned(),
        RouteImportDetail::General => match category {
            RouteImportCategory::Size => {
                "Configuration is too large. Maximum size is 8 KiB.".to_owned()
            }
            RouteImportCategory::Text => {
                "Use a UTF-8 text configuration, not an archive or image.".to_owned()
            }
            RouteImportCategory::Format | RouteImportCategory::Kind => {
                format!("Use {}.", listed(&offered, KnownKind::hint))
            }
            RouteImportCategory::Option => "This configuration contains unsupported options. \
                No commands or scripts are executed."
                .to_owned(),
            RouteImportCategory::Peers => {
                "The configuration contains an unsupported number of peers.".to_owned()
            }
            RouteImportCategory::Value => {
                "A required field is missing, duplicated or invalid. Nothing was saved.".to_owned()
            }
        },
    })
}

/// The message for a refused import of a kind this app does not run, where
/// `platform` has one of its own (#1660, #2039); otherwise the refusal's is
/// [`route_import_failure_text`]'s. It says so whatever else is wrong with the
/// configuration, which is only recognized and not parsed.
#[export]
pub fn route_import_kind_refusal_text(
    bytes: Vec<u8>,
    offered: Vec<RouteKind>,
    platform: RouteTextPlatform,
) -> Option<Text> {
    let bytes = zeroize::Zeroizing::new(bytes);
    let device = match platform {
        RouteTextPlatform::Shared => return None,
        RouteTextPlatform::Iphone => "iPhone",
        RouteTextPlatform::Ipad => "iPad",
        RouteTextPlatform::AppleTv => "Apple TV",
    };
    let kind = recognize(&bytes).ok()?;
    (!offered.contains(&kind.kind())).then(|| {
        Text::from(format!(
            "{} isn't supported on {device} yet. Use a WireGuard file or a proxy address instead.",
            kind.title()
        ))
    })
}

/// The message for a configuration that could not be read at all, such as a
/// shared file that could not be opened (Android's `ConnectionProfilesActivity`).
#[export]
pub fn route_import_unreadable_text() -> Text {
    Text::from(
        "Could not read the configuration. Try sharing the downloaded file again, or use Import file.",
    )
}

/// The message for a route of a kind this desktop build does not run
/// (UX-016): the import is refused and nothing is saved.
#[export]
pub fn route_kind_unavailable_text() -> Text {
    Text::from("This kind of route is not available on this computer yet. Nothing was saved.")
}
