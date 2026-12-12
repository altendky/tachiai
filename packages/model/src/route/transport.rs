//! The values a native route process runs a saved route with (#1499).
//!
//! A route's text is stored as the user gave it. When the route is used, the
//! model parses that text into canonical values and hands them to the native
//! transport (`routebridge`, on Android and in the desktop sidecar) as one
//! JSON object, so the transports keep no grammar of their own. A stored
//! route is refused here where a transport refused it at start: the
//! WireGuard admit rules, an unspecified or single-label WireGuard endpoint,
//! HTTP credentials that cannot form a header, and text over the import
//! limit. Spellings the transports could not read but the model can (a
//! WireGuard prefix written `/+24` or `/024`) run with their canonical value.
//!
//! The objects, with every field always present (`null` when absent):
//!
//! - `wireguard`: `privateKey`, `publicKey` and `presharedKey` as lowercase
//!   hex; `endpointHost` (a canonical IP literal or a lowercase multi-label
//!   name) and `endpointPort`; `addresses` and `dns` as canonical IP
//!   literals; `mtu`; `allowedIps` as masked canonical prefixes;
//!   `persistentKeepalive` in seconds.
//! - `http-connect`: `host`, `port` and `authorization`, the
//!   `Proxy-Authorization` value for the proxy's own credentials.
//! - `socks5`: `host`, `port`, and the decoded `username` and `password`.
//! - `openconnect`: `server`, `bootstrap`, and the `ca`, `cert` and `key` PEM
//!   blocks (each line followed by a line feed).
//! - `openvpn`: `profile`, the canonical text, which the native OpenVPN
//!   client reads.

use std::net::{Ipv4Addr, Ipv6Addr};

use super::ip::{address_bytes, ipv6_literal, kotlin_to_int, literal_ip, strict_ipv4};
use super::{
    KnownKind, RouteImportCategory, RouteImportError, check, openconnect, proxy, wireguard,
};
use crate::encoding::{from_base64, hex, to_base64};
use crate::json::{self, Json, ObjectWriter};
use crate::limits::ROUTE_IMPORT_LIMIT;

fn refused() -> RouteImportError {
    RouteImportError::new(RouteImportCategory::Value)
}

/// A literal's canonical spelling (`std::net` display: IPv6 compressed and
/// lowercase).
fn canonical_ip(value: &str) -> Option<String> {
    if value.contains(':') {
        ipv6_literal(value).map(|address| address.to_string())
    } else {
        strict_ipv4(value).map(|octets| Ipv4Addr::from(octets).to_string())
    }
}

/// A literal's canonical spelling, or a hostname lowercased.
fn canonical_host(value: &str) -> String {
    canonical_ip(value).unwrap_or_else(|| value.to_ascii_lowercase())
}

fn strings(values: Vec<String>) -> Json {
    Json::Array(values.into_iter().map(Json::String).collect())
}

fn optional(value: Option<String>) -> Json {
    value.map_or(Json::Null, Json::String)
}

/// A strict base64 key of 32 bytes, not all zero, as lowercase hex.
fn key_hex(value: &str) -> Result<String, RouteImportError> {
    let bytes = zeroize::Zeroizing::new(from_base64(value).ok_or_else(refused)?);
    check(bytes.len() == 32 && bytes.iter().any(|byte| *byte != 0) && to_base64(&bytes) == value)?;
    Ok(hex(&bytes))
}

/// A prefix as its masked canonical network and length.
fn masked_prefix(value: &str) -> Result<String, RouteImportError> {
    let (address, bits) = value.split_once('/').ok_or_else(refused)?;
    let mut bytes = address_bytes(address).ok_or_else(refused)?;
    let bits = kotlin_to_int(bits).ok_or_else(refused)?;
    check((0..=bytes.len() as i32 * 8).contains(&bits))?;
    for (index, byte) in bytes.iter_mut().enumerate() {
        let kept = (bits - index as i32 * 8).clamp(0, 8);
        *byte &= (0xFFu16 << (8 - kept)) as u8;
    }
    Ok(if let Ok(octets) = <[u8; 4]>::try_from(bytes.as_slice()) {
        format!("{}/{bits}", Ipv4Addr::from(octets))
    } else {
        let octets = <[u8; 16]>::try_from(bytes.as_slice()).map_err(|_| refused())?;
        format!("{}/{bits}", Ipv6Addr::from(octets))
    })
}

fn wireguard(configuration: &str) -> Result<Json, RouteImportError> {
    // A route saved before the admit rules tightened stays readable, but its
    // transport has always refused it.
    wireguard::admit(configuration)?;
    let fields = wireguard::fields(configuration);
    let get = |name: &str| fields.get(name).map(String::as_str);
    let required = |name: &str| get(name).ok_or_else(refused);
    let list = |name: &str| -> Vec<&str> {
        get(name).map_or_else(Vec::new, |value| value.split(',').collect())
    };
    let addresses = list("[Interface].Address")
        .into_iter()
        .map(|item| canonical_ip(item.split('/').next().unwrap_or_default()).ok_or_else(refused))
        .collect::<Result<Vec<_>, _>>()?;
    let dns = list("[Interface].DNS")
        .into_iter()
        .map(|item| canonical_ip(item).ok_or_else(refused))
        .collect::<Result<Vec<_>, _>>()?;
    let allowed = list("[Peer].AllowedIPs")
        .into_iter()
        .map(masked_prefix)
        .collect::<Result<Vec<_>, _>>()?;
    let mtu = get("[Interface].MTU")
        .map_or(Some(1280), kotlin_to_int)
        .ok_or_else(refused)?;
    let keepalive = match get("[Peer].PersistentKeepalive") {
        None => None,
        Some("off") => Some(0),
        Some(value) => Some(kotlin_to_int(value).ok_or_else(refused)?),
    };
    // The canonical endpoint is `host:port` or `[v6]:port`, lowercased.
    let endpoint = required("[Peer].Endpoint")?;
    let (host, port) = endpoint.rsplit_once(':').ok_or_else(refused)?;
    let host = host
        .strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host);
    let port = kotlin_to_int(port)
        .filter(|port| (1..=65535).contains(port))
        .ok_or_else(refused)?;
    // An IP literal must name a host; a name must have several labels, as the
    // transport's host grammar requires.
    if literal_ip(host) {
        check(!wireguard::unspecified(host))?;
    } else {
        check(host.contains('.'))?;
    }
    let mut writer = ObjectWriter::new()
        .string("privateKey", &key_hex(required("[Interface].PrivateKey")?)?)
        .string("publicKey", &key_hex(required("[Peer].PublicKey")?)?);
    writer = writer.field(
        "presharedKey",
        optional(get("[Peer].PresharedKey").map(key_hex).transpose()?),
    );
    Ok(writer
        .string("endpointHost", &canonical_host(host))
        .int("endpointPort", port.into())
        .field("addresses", strings(addresses))
        .field("dns", strings(dns))
        .int("mtu", mtu.into())
        .field("allowedIps", strings(allowed))
        .optional_int("persistentKeepalive", keepalive.map(i64::from))
        .build())
}

/// `%HH` decoded; the parser has already checked every escape.
fn percent_decoded(value: &str) -> Result<Vec<u8>, RouteImportError> {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let pair = bytes.get(at + 1..at + 3).ok_or_else(refused)?;
            let pair = std::str::from_utf8(pair).map_err(|_| refused())?;
            decoded.push(u8::from_str_radix(pair, 16).map_err(|_| refused())?);
            at += 3;
        } else {
            decoded.push(bytes[at]);
            at += 1;
        }
    }
    Ok(decoded)
}

fn http_connect(configuration: &str) -> Result<Json, RouteImportError> {
    let parts = proxy::http_parts(configuration)?;
    let authorization = match parts.user_info {
        None => None,
        Some(raw) => {
            let (user, password) = raw.split_once(':').ok_or_else(refused)?;
            let user = zeroize::Zeroizing::new(percent_decoded(user)?);
            let password = zeroize::Zeroizing::new(percent_decoded(password)?);
            // Basic credentials: a user name without a colon, and nothing
            // that could end the header line.
            let breaks = |bytes: &[u8]| bytes.iter().any(|byte| matches!(byte, b'\r' | b'\n' | 0));
            check(
                !user.is_empty() && !user.contains(&b':') && !breaks(&user) && !breaks(&password),
            )?;
            let mut pair =
                zeroize::Zeroizing::new(Vec::with_capacity(user.len() + password.len() + 1));
            pair.extend_from_slice(&user);
            pair.push(b':');
            pair.extend_from_slice(&password);
            Some(format!("Basic {}", to_base64(&pair)))
        }
    };
    Ok(ObjectWriter::new()
        .string("host", &canonical_host(parts.host))
        .int("port", parts.port.into())
        .field("authorization", optional(authorization))
        .build())
}

fn socks5(configuration: &str) -> Result<Json, RouteImportError> {
    let parts = proxy::socks5_parts(configuration)?;
    let (username, password) = match parts.credentials {
        Some((user, password)) => (Some(user), Some(password)),
        None => (None, None),
    };
    Ok(ObjectWriter::new()
        .string("host", &canonical_host(&parts.host))
        .int("port", parts.port.into())
        .field("username", optional(username))
        .field("password", optional(password))
        .build())
}

fn openconnect(configuration: &str) -> Result<Json, RouteImportError> {
    let fields = openconnect::fields(configuration)?;
    let [ca, cert, key] = fields.pem;
    Ok(ObjectWriter::new()
        .string("server", &fields.server)
        .string("bootstrap", &fields.bootstrap)
        .field("ca", Json::String(ca))
        .field("cert", Json::String(cert))
        .field("key", Json::String(key))
        .build())
}

/// The transport document of a parsed route's canonical configuration.
pub(crate) fn document(kind: KnownKind, configuration: &str) -> Result<String, RouteImportError> {
    let mut value = match kind {
        KnownKind::Wireguard | KnownKind::HttpConnect | KnownKind::Socks5 => {
            // The transports' bound on the text they were given.
            check(configuration.len() <= ROUTE_IMPORT_LIMIT as usize)?;
            match kind {
                KnownKind::Wireguard => wireguard(configuration),
                KnownKind::HttpConnect => http_connect(configuration),
                _ => socks5(configuration),
            }?
        }
        KnownKind::Openconnect => openconnect(configuration)?,
        KnownKind::Openvpn => ObjectWriter::new().string("profile", configuration).build(),
    };
    let bytes = zeroize::Zeroizing::new(json::to_bytes(&value));
    json::wipe(&mut value);
    Ok(String::from_utf8(bytes.to_vec()).expect("canonical JSON is UTF-8"))
}
