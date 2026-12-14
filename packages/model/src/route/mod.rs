//! Saved route profiles: import, restore and the inventory.
//!
//! Follows Android (`A/platform/network/ConnectionProfile.kt`,
//! `RouteProtocol.kt` and the five protocol handlers). A new import is
//! *admitted*: size, strict UTF-8, one leading byte-order mark removed, Kotlin
//! trim, no control characters other than CR, LF and tab, exactly one
//! recognizing kind, that kind's parse, its admit rules (WireGuard's), then
//! the host's offered kinds. A stored profile is *restored* with the parse
//! rules of its stored kind only, so a profile saved before a rule tightened
//! stays usable.

pub mod inventory;
pub mod ip;
mod java_uri;
mod messages;
pub mod openconnect;
pub mod openvpn;
pub mod proxy;
mod transport;
pub mod wireguard;
mod x25519;

use std::sync::Arc;

use sha2::{Digest, Sha256};

use crate::encoding::hex;
use crate::export;
use crate::id::is_token;
use crate::limits::ROUTE_IMPORT_LIMIT;
use crate::secret::Secret;

pub use inventory::RouteInventory;
pub use messages::*;

/// A saved route's protocol. Unknown well-formed tokens are kept.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum RouteKind {
    Wireguard,
    HttpConnect,
    Socks5,
    Openvpn,
    Openconnect,
    Unsupported { token: String },
}

impl RouteKind {
    /// The canonical token (`wireguard`, `http-connect`, …).
    pub fn token(&self) -> &str {
        match self {
            RouteKind::Wireguard => "wireguard",
            RouteKind::HttpConnect => "http-connect",
            RouteKind::Socks5 => "socks5",
            RouteKind::Openvpn => "openvpn",
            RouteKind::Openconnect => "openconnect",
            RouteKind::Unsupported { token } => token,
        }
    }

    pub fn from_token(token: &str) -> Option<Self> {
        Some(match token {
            "wireguard" => RouteKind::Wireguard,
            "http-connect" => RouteKind::HttpConnect,
            "socks5" => RouteKind::Socks5,
            "openvpn" => RouteKind::Openvpn,
            "openconnect" => RouteKind::Openconnect,
            _ if is_token(token) => RouteKind::Unsupported {
                token: token.to_owned(),
            },
            _ => return None,
        })
    }

    fn known(&self) -> Option<KnownKind> {
        KNOWN.iter().copied().find(|kind| kind.kind() == *self)
    }
}

/// The five kinds this version parses, in Android's registry order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum KnownKind {
    Wireguard,
    HttpConnect,
    Socks5,
    Openvpn,
    Openconnect,
}

const KNOWN: [KnownKind; 5] = [
    KnownKind::Wireguard,
    KnownKind::HttpConnect,
    KnownKind::Socks5,
    KnownKind::Openvpn,
    KnownKind::Openconnect,
];

impl KnownKind {
    pub(crate) fn kind(self) -> RouteKind {
        match self {
            KnownKind::Wireguard => RouteKind::Wireguard,
            KnownKind::HttpConnect => RouteKind::HttpConnect,
            KnownKind::Socks5 => RouteKind::Socks5,
            KnownKind::Openvpn => RouteKind::Openvpn,
            KnownKind::Openconnect => RouteKind::Openconnect,
        }
    }

    fn recognizes(self, text: &str) -> bool {
        match self {
            KnownKind::Wireguard => wireguard::recognizes(text),
            KnownKind::HttpConnect => text.starts_with("http://"),
            KnownKind::Socks5 => text.starts_with("socks5://"),
            KnownKind::Openvpn => openvpn::recognizes(text),
            KnownKind::Openconnect => openconnect::recognizes(text),
        }
    }

    fn parse(self, text: &str) -> Result<Parsed, RouteImportError> {
        match self {
            KnownKind::Wireguard => wireguard::parse(text),
            KnownKind::HttpConnect => proxy::parse_http(text),
            KnownKind::Socks5 => proxy::parse_socks5(text),
            KnownKind::Openvpn => openvpn::parse(text),
            KnownKind::Openconnect => openconnect::parse(text),
        }
    }
}

/// The category of a refused import, as Android reports it (its `SOURCE`
/// category, for content-URI read failures, stays native), plus `Kind` for a
/// kind the host does not offer.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RouteImportCategory {
    Size,
    Text,
    Format,
    Option,
    Peers,
    Value,
    Kind,
}

/// A fixed detail beyond the category, for the few messages that differ.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RouteImportDetail {
    /// The category's own message.
    General,
    /// WireGuard supports exactly one peer.
    WireGuardOnePeer,
    /// WireGuard needs DNS servers routed through the peer for its interface
    /// addresses (the admit rules).
    WireGuardDnsNotRouted,
}

/// A refused route import or restore. It never holds imported text.
#[export(error)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RouteImportError {
    Refused {
        category: RouteImportCategory,
        detail: RouteImportDetail,
    },
}

impl RouteImportError {
    pub(crate) fn new(category: RouteImportCategory) -> Self {
        RouteImportError::Refused {
            category,
            detail: RouteImportDetail::General,
        }
    }

    pub fn category(&self) -> RouteImportCategory {
        match self {
            RouteImportError::Refused { category, .. } => *category,
        }
    }
}

pub(crate) fn fail<T>(category: RouteImportCategory) -> Result<T, RouteImportError> {
    Err(RouteImportError::new(category))
}

/// Android `validateConnectionValue`.
pub(crate) fn check(valid: bool) -> Result<(), RouteImportError> {
    if valid {
        Ok(())
    } else {
        fail(RouteImportCategory::Value)
    }
}

/// One parse result before it becomes a [`ParsedRoute`].
pub(crate) struct Parsed {
    pub kind: KnownKind,
    pub endpoint: String,
    pub configuration: String,
}

/// Android `decodeConnectionText`: size, strict UTF-8, one leading
/// byte-order mark removed, Kotlin trim, then no control character other than
/// CR, LF and tab.
pub(crate) fn decode_text(bytes: &[u8]) -> Result<String, RouteImportError> {
    if bytes.len() > ROUTE_IMPORT_LIMIT as usize {
        return fail(RouteImportCategory::Size);
    }
    let text =
        std::str::from_utf8(bytes).map_err(|_| RouteImportError::new(RouteImportCategory::Text))?;
    let text = ip::kotlin_trim(text.strip_prefix('\u{FEFF}').unwrap_or(text));
    if text
        .chars()
        .any(|character| ip::is_iso_control(character) && !matches!(character, '\r' | '\n' | '\t'))
    {
        return fail(RouteImportCategory::Text);
    }
    Ok(text.to_owned())
}

/// A parsed route: its kind, display endpoint and canonical configuration.
/// Opaque in the bindings: the configuration holds credentials.
#[export(opaque)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedRoute {
    kind: KnownKind,
    endpoint: String,
    configuration: Secret,
}

/// The public part of a parsed route.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedRouteInfo {
    pub kind: RouteKind,
    /// The display endpoint (`host:port`, `[v6]:port`); never credentials.
    pub endpoint: String,
    /// A WireGuard route's public key, derived from its private key.
    pub public_key: Option<String>,
    /// SHA-256 over the kind and the configuration identity, as lowercase
    /// hex: equal for equivalent configurations. Never persisted.
    pub configuration_key: String,
    /// For WireGuard, SHA-256 over the private and peer public keys: two
    /// routes with the same key but different settings conflict.
    pub conflict_key: Option<String>,
}

fn digest(kind: KnownKind, identity: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(kind.kind().token().as_bytes());
    hasher.update(b":");
    hasher.update(identity.as_bytes());
    hex(&hasher.finalize())
}

impl ParsedRoute {
    fn from_parsed(parsed: Parsed) -> Self {
        Self {
            kind: parsed.kind,
            endpoint: parsed.endpoint,
            configuration: Secret::from_string(parsed.configuration),
        }
    }

    pub fn kind(&self) -> RouteKind {
        self.kind.kind()
    }

    pub fn endpoint(&self) -> &str {
        &self.endpoint
    }

    pub(crate) fn configuration(&self) -> &Secret {
        &self.configuration
    }

    pub fn configuration_key(&self) -> String {
        let configuration = self.configuration.reveal();
        match self.kind {
            KnownKind::Wireguard => {
                digest(self.kind, &wireguard::configuration_identity(configuration))
            }
            _ => digest(self.kind, configuration),
        }
    }

    pub fn conflict_key(&self) -> Option<String> {
        match self.kind {
            KnownKind::Wireguard => Some(digest(
                self.kind,
                &wireguard::conflict_identity(self.configuration.reveal()),
            )),
            _ => None,
        }
    }

    pub fn public_key(&self) -> Option<String> {
        match self.kind {
            KnownKind::Wireguard => wireguard::public_key(self.configuration.reveal()),
            _ => None,
        }
    }

    pub fn info(&self) -> ParsedRouteInfo {
        ParsedRouteInfo {
            kind: self.kind(),
            endpoint: self.endpoint.clone(),
            public_key: self.public_key(),
            configuration_key: self.configuration_key(),
            conflict_key: self.conflict_key(),
        }
    }
}

/// The one kind that recognizes new input.
fn recognize(bytes: &[u8]) -> Result<KnownKind, RouteImportError> {
    recognize_text(&decode_text(bytes)?)
}

fn recognize_text(text: &str) -> Result<KnownKind, RouteImportError> {
    let mut recognized = KNOWN.iter().filter(|kind| kind.recognizes(text));
    // An ambiguous recognizer fails closed instead of selecting by order.
    let (Some(kind), None) = (recognized.next(), recognized.next()) else {
        return fail(RouteImportCategory::Format);
    };
    Ok(*kind)
}

/// Recognizes and parses new input without admitting it.
pub(crate) fn parse_any(bytes: &[u8]) -> Result<ParsedRoute, RouteImportError> {
    let text = decode_text(bytes)?;
    recognize_text(&text)?
        .parse(&text)
        .map(ParsedRoute::from_parsed)
}

/// Admits a new import (Android `parseConnectionProfile`), then checks that
/// the host offers its kind.
pub fn admit(bytes: &[u8], offered: &[RouteKind]) -> Result<ParsedRoute, RouteImportError> {
    let parsed = parse_any(bytes)?;
    if parsed.kind == KnownKind::Wireguard {
        wireguard::admit(parsed.configuration.reveal())?;
    }
    if !offered.contains(&parsed.kind()) {
        return fail(RouteImportCategory::Kind);
    }
    Ok(parsed)
}

/// Restores a stored configuration as `kind` (Android `RouteProtocols.restore`):
/// the decode and control rules, that kind's recognizer and parse, no admit
/// rules and no byte equality.
pub fn restore(kind: &RouteKind, bytes: &[u8]) -> Result<ParsedRoute, RouteImportError> {
    let Some(known) = kind.known() else {
        return fail(RouteImportCategory::Kind);
    };
    let text = decode_text(bytes)?;
    if !known.recognizes(&text) {
        return fail(RouteImportCategory::Format);
    }
    known.parse(&text).map(ParsedRoute::from_parsed)
}

/// Admits a new route import. `offered` lists the kinds this host can run
/// (Android offers all five).
#[export]
pub fn admit_route_import(
    bytes: Vec<u8>,
    offered: Vec<RouteKind>,
) -> Result<Arc<ParsedRoute>, RouteImportError> {
    let bytes = zeroize::Zeroizing::new(bytes);
    admit(&bytes, &offered).map(Arc::new)
}

/// Restores a stored configuration of `kind` with parse rules only.
#[export]
pub fn restore_route(
    kind: RouteKind,
    configuration: Vec<u8>,
) -> Result<Arc<ParsedRoute>, RouteImportError> {
    let configuration = zeroize::Zeroizing::new(configuration);
    restore(&kind, &configuration).map(Arc::new)
}

/// The public part of a parsed route.
#[export]
pub fn parsed_route_info(route: &ParsedRoute) -> ParsedRouteInfo {
    route.info()
}

/// The canonical configuration, for the native route process (sidecar or
/// native engine) only.
#[export]
pub fn reveal_route_configuration(route: &ParsedRoute) -> String {
    route.configuration.reveal().to_owned()
}

/// The canonical values the native route process runs this route with, as
/// one JSON object of its kind's fields (see the `transport` module), for the
/// native route process only. The stored text is parsed here, when the route
/// is used; the transport has no parser of its own. Refused where the
/// transport refuses a stored route at start, such as a WireGuard route
/// saved before its admit rules.
#[export]
pub fn reveal_route_transport(route: &ParsedRoute) -> Result<String, RouteImportError> {
    transport::document(route.kind, route.configuration.reveal())
}

/// An OpenConnect route's public parts, for the native route process: the
/// canonical server URL, the bootstrap address and the CA and client
/// certificate PEM blocks (each line followed by a line feed). The private
/// key is [`reveal_openconnect_key`]'s.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenConnectRouteParts {
    pub server: String,
    pub bootstrap: String,
    pub ca: String,
    pub cert: String,
}

fn openconnect_fields(route: &ParsedRoute) -> Option<openconnect::Fields> {
    match route.kind {
        // The configuration is the parser's own canonical output.
        KnownKind::Openconnect => openconnect::fields(route.configuration.reveal()).ok(),
        _ => None,
    }
}

/// An OpenConnect route's server, bootstrap address and certificates;
/// `None` for another kind.
#[export]
pub fn openconnect_route_parts(route: &ParsedRoute) -> Option<OpenConnectRouteParts> {
    openconnect_fields(route).map(|fields| {
        let [ca, cert, _] = fields.pem;
        OpenConnectRouteParts {
            server: fields.server,
            bootstrap: fields.bootstrap,
            ca,
            cert,
        }
    })
}

/// An OpenConnect route's private key PEM block (each line followed by a
/// line feed), for the native route process only; `None` for another kind.
#[export]
pub fn reveal_openconnect_key(route: &ParsedRoute) -> Option<String> {
    openconnect_fields(route).map(|fields| {
        let [_, _, key] = fields.pem;
        key
    })
}

/// Every kind this version parses, for hosts that offer all of them.
#[export]
pub fn route_kinds() -> Vec<RouteKind> {
    KNOWN.iter().map(|kind| kind.kind()).collect()
}

/// A kind's stored token, such as `http-connect`.
#[export]
pub fn route_kind_token(kind: RouteKind) -> String {
    kind.token().to_owned()
}

/// The kind a stored token names: a known kind, an unsupported kind for
/// another well-formed token, or `None` for a malformed one.
#[export]
pub fn route_kind_from_token(token: String) -> Option<RouteKind> {
    RouteKind::from_token(&token)
}
