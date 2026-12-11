//! WireGuard (`wireguard`), following `A/platform/network/WireGuardRouteProtocol.kt`.

use std::collections::BTreeMap;

use super::ip::{address_bytes, endpoint_host, kotlin_lines, kotlin_to_int, literal_ip};
use super::{
    KnownKind, Parsed, RouteImportCategory, RouteImportDetail, RouteImportError, check, fail,
};
use crate::encoding::{from_base64, to_base64};

/// Some line, with `#` comments removed and trimmed, is `[Interface]`.
pub(crate) fn recognizes(text: &str) -> bool {
    kotlin_lines(text)
        .iter()
        .any(|line| line.split('#').next().unwrap_or_default().trim() == "[Interface]")
}

fn peers() -> RouteImportError {
    RouteImportError::Refused {
        category: RouteImportCategory::Peers,
        detail: RouteImportDetail::WireGuardOnePeer,
    }
}

const INTERFACE_FIELDS: [&str; 4] = ["PrivateKey", "Address", "DNS", "MTU"];
const PEER_FIELDS: [&str; 5] = [
    "PublicKey",
    "PresharedKey",
    "AllowedIPs",
    "Endpoint",
    "PersistentKeepalive",
];

/// Strict base64 of 32 bytes, not all zero, re-encoding identically.
fn key_bytes(value: &str) -> bool {
    from_base64(value).is_some_and(|bytes| {
        bytes.len() == 32 && bytes.iter().any(|byte| *byte != 0) && to_base64(&bytes) == value
    })
}

fn list_values(value: &str) -> Result<Vec<&str>, RouteImportError> {
    let values: Vec<&str> = value.split(',').map(str::trim).collect();
    check((1..=16).contains(&values.len()) && values.iter().all(|item| !item.is_empty()))?;
    Ok(values)
}

fn cidr(value: &str) -> bool {
    let address = value.split('/').next().unwrap_or_default();
    let Some(prefix) = value
        .split_once('/')
        .and_then(|(_, prefix)| kotlin_to_int(prefix))
    else {
        return false;
    };
    literal_ip(address) && (0..=if address.contains(':') { 128 } else { 32 }).contains(&prefix)
}

pub(crate) fn parse(text: &str) -> Result<Parsed, RouteImportError> {
    let mut fields: Vec<(String, String)> = Vec::new();
    let mut section = "";
    let mut interfaces = 0;
    let mut peer_count = 0;
    for raw in kotlin_lines(text) {
        let line = raw.split('#').next().unwrap_or_default().trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with('[') {
            section = match line {
                "[Interface]" => {
                    interfaces += 1;
                    check(interfaces == 1 && peer_count == 0)?;
                    "Interface"
                }
                "[Peer]" => {
                    peer_count += 1;
                    if peer_count != 1 {
                        return Err(peers());
                    }
                    check(interfaces == 1)?;
                    "Peer"
                }
                _ => return fail(RouteImportCategory::Option),
            };
        } else {
            check(line.contains('=') && !section.is_empty())?;
            let (name, value) = line.split_once('=').expect("contains =");
            let (name, value) = (name.trim(), value.trim());
            let known: &[&str] = if section == "Interface" {
                &INTERFACE_FIELDS
            } else {
                &PEER_FIELDS
            };
            if !known.contains(&name) {
                return fail(RouteImportCategory::Option);
            }
            let key = format!("{section}.{name}");
            check(!value.is_empty() && !fields.iter().any(|(existing, _)| *existing == key))?;
            fields.push((key, value.to_owned()));
        }
    }
    check(interfaces == 1)?;
    if peer_count != 1 {
        return Err(peers());
    }
    let field = |name: &str| {
        fields
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    };
    let required =
        |name: &str| field(name).ok_or(RouteImportError::new(RouteImportCategory::Value));
    check(key_bytes(required("Interface.PrivateKey")?) && key_bytes(required("Peer.PublicKey")?))?;
    if let Some(preshared) = field("Peer.PresharedKey") {
        check(key_bytes(preshared))?;
    }
    check(
        list_values(required("Interface.Address")?)?
            .iter()
            .all(|item| cidr(item)),
    )?;
    check(
        list_values(required("Peer.AllowedIPs")?)?
            .iter()
            .all(|item| cidr(item)),
    )?;
    if let Some(dns) = field("Interface.DNS") {
        check(list_values(dns)?.iter().all(|item| literal_ip(item)))?;
    }
    if let Some(mtu) = field("Interface.MTU") {
        check(kotlin_to_int(mtu).is_some_and(|mtu| (576..=9000).contains(&mtu)))?;
    }
    if let Some(keepalive) = field("Peer.PersistentKeepalive") {
        check(
            keepalive == "off"
                || kotlin_to_int(keepalive).is_some_and(|value| (0..=65535).contains(&value)),
        )?;
    }
    let endpoint = required("Peer.Endpoint")?;
    let host = if endpoint.starts_with('[') {
        let inner = endpoint.split(']').next().unwrap_or_default();
        inner.strip_prefix('[').unwrap_or(inner)
    } else {
        endpoint.rsplit_once(':').map_or(endpoint, |(host, _)| host)
    };
    let port = kotlin_to_int(endpoint.rsplit(':').next().unwrap_or_default());
    let respelled = port.map(|port| {
        if host.contains(':') {
            format!("[{host}]:{port}")
        } else {
            format!("{host}:{port}")
        }
    });
    check(
        port.is_some_and(|port| (1..=65535).contains(&port))
            && endpoint_host(host)
            && respelled.as_deref() == Some(endpoint),
    )?;
    let section_text = |group: &str| {
        let prefix = format!("{group}.");
        let lines: Vec<String> = fields
            .iter()
            .filter_map(|(key, value)| {
                key.strip_prefix(&prefix)
                    .map(|name| format!("{name} = {value}"))
            })
            .collect();
        format!("[{group}]\n{}", lines.join("\n"))
    };
    let canonical = format!("{}\n\n{}", section_text("Interface"), section_text("Peer"));
    Ok(Parsed {
        kind: KnownKind::Wireguard,
        endpoint: endpoint.to_owned(),
        configuration: canonical,
    })
}

/// Android `wireGuardFields` over the canonical text: `[Section].Name` to its
/// value, lists without spaces after commas, the endpoint lowercased.
pub(crate) fn fields(configuration: &str) -> BTreeMap<String, String> {
    let mut section = "";
    let mut fields = BTreeMap::new();
    for line in kotlin_lines(configuration) {
        if line.starts_with('[') {
            section = line;
        } else if let Some((name, value)) = line.split_once('=') {
            let name = name.trim();
            let mut value = value.trim().to_owned();
            if matches!(name, "Address" | "DNS" | "AllowedIPs") {
                value = value
                    .split(',')
                    .map(str::trim)
                    .collect::<Vec<_>>()
                    .join(",");
            }
            if name == "Endpoint" {
                value = value.to_lowercase();
            }
            fields.insert(format!("{section}.{name}"), value);
        }
    }
    fields
}

/// Every field, sorted, as `key=value` lines.
pub(crate) fn configuration_identity(configuration: &str) -> String {
    fields(configuration)
        .iter()
        .map(|(key, value)| format!("{key}={value}"))
        .collect::<Vec<_>>()
        .join("\n")
}

/// The private key and the peer's public key.
pub(crate) fn conflict_identity(configuration: &str) -> String {
    let fields = fields(configuration);
    ["[Interface].PrivateKey", "[Peer].PublicKey"]
        .iter()
        .map(|key| fields.get(*key).cloned().unwrap_or_default())
        .collect::<Vec<_>>()
        .join("\n")
}

/// The base64 public key of the interface's private key.
pub(crate) fn public_key(configuration: &str) -> Option<String> {
    let fields = fields(configuration);
    let private = from_base64(fields.get("[Interface].PrivateKey")?)?;
    let mut private: [u8; 32] = private.try_into().ok()?;
    let public = super::x25519::public_key(&private);
    zeroize::Zeroize::zeroize(&mut private);
    Some(to_base64(&public))
}

fn cidr_contains(prefix: &str, address: &str) -> bool {
    let (network, bits) = prefix.split_once('/').unwrap_or((prefix, "0"));
    let (Some(network), Some(candidate), Some(bits)) = (
        address_bytes(network),
        address_bytes(address),
        kotlin_to_int(bits),
    ) else {
        return false;
    };
    if network.len() != candidate.len() {
        return false;
    }
    (0..bits as usize).all(|bit| {
        let mask = 0x80u8 >> (bit % 8);
        network[bit / 8] & mask == candidate[bit / 8] & mask
    })
}

pub(crate) fn unspecified(address: &str) -> bool {
    address_bytes(address).is_some_and(|bytes| bytes.iter().all(|byte| *byte == 0))
}

/// The admit rules for new imports: the native backend never invents host
/// DNS, so every DNS server must be routed through the peer in a family the
/// interface has, no address may be unspecified, and IPv6 interfaces need
/// MTU 1280 or more.
pub(crate) fn admit(configuration: &str) -> Result<(), RouteImportError> {
    let fields = fields(configuration);
    let get = |name: &str| fields.get(name).map(String::as_str);
    let addresses: Vec<&str> = get("[Interface].Address")
        .unwrap_or_default()
        .split(',')
        .map(|item| item.split('/').next().unwrap_or_default())
        .collect();
    let allowed: Vec<&str> = get("[Peer].AllowedIPs")
        .unwrap_or_default()
        .split(',')
        .collect();
    let dns: Vec<&str> = get("[Interface].DNS")
        .map(|value| value.split(',').collect())
        .unwrap_or_default();
    let mtu = get("[Interface].MTU")
        .and_then(kotlin_to_int)
        .unwrap_or(1280);
    let routable = !dns.is_empty()
        && dns.iter().all(|server| {
            !unspecified(server)
                && allowed.iter().any(|prefix| cidr_contains(prefix, server))
                && addresses
                    .iter()
                    .any(|address| address.contains(':') == server.contains(':'))
        });
    let ipv6 = addresses.iter().any(|address| address.contains(':'));
    if !routable || addresses.iter().any(|address| unspecified(address)) || (ipv6 && mtu < 1280) {
        return Err(RouteImportError::Refused {
            category: RouteImportCategory::Value,
            detail: RouteImportDetail::WireGuardDnsNotRouted,
        });
    }
    Ok(())
}
