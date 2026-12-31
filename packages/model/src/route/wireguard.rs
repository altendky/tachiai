//! WireGuard (`wireguard`), following `A/platform/network/WireGuardRouteProtocol.kt`.

use std::collections::BTreeMap;

use super::ip::{address_bytes, endpoint_host, kotlin_lines, kotlin_to_int, literal_ip};
use super::{
    KnownKind, Parsed, RouteImportCategory, RouteImportDetail, RouteImportError, check, fail,
};
use crate::encoding::{from_base64, to_base64};

/// Some line, with `#` comments removed and trimmed, is `[Interface]`; or
/// the text is one line that parses once its lines are rebuilt
/// ([`one_line`]).
pub(crate) fn recognizes(text: &str) -> bool {
    recognizes_lines(text) || one_line(text).is_some()
}

fn recognizes_lines(text: &str) -> bool {
    kotlin_lines(text)
        .iter()
        .any(|line| line.split('#').next().unwrap_or_default().trim() == "[Interface]")
}

const HEADERS: [&str; 2] = ["[Interface]", "[Peer]"];

/// A configuration whose line breaks were lost (#2054: Apple TV's keyboard
/// has no Return), parsed once its lines are rebuilt. `None` when the text
/// has a line break, lacks either section header, or still does not parse;
/// the caller then refuses it as before.
///
/// A line starts at each section header and at each known key name followed
/// by `=` (white space allowed before the `=`), wherever it falls, so the
/// breaks may have become spaces or nothing at all. Values keep their spaces
/// and commas. A `#` starts a comment that runs to the next line start, as
/// on a line of its own; no accepted value can hold a `#`. A key entry whose
/// value would be blank, or only a comment, is not a line start: that is the
/// end of a base64 key, whose padding `=` can follow letters such as `MTU`
/// or `Address`, so it stays in the previous value. A comment that holds a
/// known key name and `=` (a disabled `# DNS = 1.1.1.1`) therefore ends there
/// and the setting is read as written.
fn one_line(text: &str) -> Option<Parsed> {
    if text.contains(['\n', '\r']) || !HEADERS.iter().all(|header| text.contains(header)) {
        return None;
    }
    let names = || INTERFACE_FIELDS.iter().chain(PEER_FIELDS.iter());
    // Each candidate's start, the end of its header or `=`, and whether it
    // is a header.
    let mut candidates: Vec<(usize, usize, bool)> = Vec::new();
    let mut at = 0;
    while at < text.len() {
        let rest = &text[at..];
        let header = HEADERS
            .iter()
            .find(|header| rest.starts_with(**header))
            .map(|header| (header.len(), true));
        let entry = || {
            names().find_map(|name| {
                let equals = rest.strip_prefix(name)?.trim_start().strip_prefix('=')?;
                Some((rest.len() - equals.len(), false))
            })
        };
        match header.or_else(entry) {
            Some((length, header)) => {
                candidates.push((at, at + length, header));
                at += length;
            }
            None => at += rest.chars().next().map_or(1, char::len_utf8),
        }
    }
    let mut starts = Vec::new();
    let mut next = text.len();
    for &(start, end, header) in candidates.iter().rev() {
        let value = text[end..next].split('#').next().unwrap_or_default();
        if header || !value.trim().is_empty() {
            starts.push(start);
            next = start;
        }
    }
    starts.push(0);
    starts.reverse();
    starts.dedup();
    starts.push(text.len());
    let mut rebuilt = zeroize::Zeroizing::new(String::with_capacity(text.len() + starts.len()));
    for pair in starts.windows(2) {
        rebuilt.push_str(&text[pair[0]..pair[1]]);
        rebuilt.push('\n');
    }
    parse_lines(&rebuilt).ok()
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
    // One line before the comment can read as `[Interface]` alone.
    one_line(text).map_or_else(|| parse_lines(text), Ok)
}

fn parse_lines(text: &str) -> Result<Parsed, RouteImportError> {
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

#[cfg(test)]
mod tests {
    use super::*;

    // Obviously fake keys: base64 of 32 repeated bytes.
    const PRIVATE: &str = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=";
    const PUBLIC: &str = "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI=";
    const PRESHARED: &str = "AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM=";

    fn lines(private: &str) -> Vec<String> {
        vec![
            "[Interface]".to_owned(),
            format!("PrivateKey = {private}"),
            "Address = 192.0.2.2/32, 2001:db8::2/128".to_owned(),
            "DNS = 192.0.2.1, 2001:db8::1".to_owned(),
            "MTU = 1280".to_owned(),
            "[Peer]".to_owned(),
            format!("PublicKey = {PUBLIC}"),
            format!("PresharedKey = {PRESHARED}"),
            "AllowedIPs = 0.0.0.0/0, ::/0".to_owned(),
            "Endpoint = vpn.example.test:51820".to_owned(),
            "PersistentKeepalive = 25".to_owned(),
        ]
    }

    fn canonical(text: &str) -> Result<String, RouteImportError> {
        if !recognizes(text) {
            return fail(RouteImportCategory::Format);
        }
        parse(text).map(|parsed| parsed.configuration)
    }

    #[test]
    fn one_line_parses_as_its_lines() {
        let expected = canonical(&lines(PRIVATE).join("\n")).unwrap();
        for separator in [" ", "", "\t", "  "] {
            assert_eq!(
                canonical(&lines(PRIVATE).join(separator)).as_ref(),
                Ok(&expected),
                "separator {separator:?}"
            );
        }
        let tight: Vec<String> = lines(PRIVATE)
            .iter()
            .map(|line| line.replacen(" = ", "=", 1))
            .collect();
        assert_eq!(canonical(&tight.join("")), Ok(expected));
    }

    /// A base64 key's padding can follow a key name; the entry would be
    /// blank there, so the name stays in the key.
    #[test]
    fn key_ending_in_a_key_name() {
        for private in [
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAddress=",
            "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMTU=",
        ] {
            let expected = canonical(&lines(private).join("\n")).unwrap();
            assert!(expected.contains(private));
            for separator in [" ", ""] {
                assert_eq!(
                    canonical(&lines(private).join(separator)).as_ref(),
                    Ok(&expected)
                );
            }
        }
    }

    /// Proton's export comments: each runs to the next header or key.
    fn proton(private: &str) -> Vec<String> {
        let mut lines = lines(private);
        for (at, comment) in [
            (1, "# Key for CANARY-device"),
            (2, "# Bouncing = 12"),
            (3, "# NetShield = 1"),
            (4, "# VPN Accelerator = on"),
            (10, "# NL#123"),
        ] {
            lines.insert(at, comment.to_owned());
        }
        lines
    }

    #[test]
    fn one_line_comments_end_at_the_next_line_start() {
        for private in [PRIVATE, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMTU="] {
            let expected = canonical(&lines(private).join("\n")).unwrap();
            assert_eq!(
                canonical(&proton(private).join("\n")).as_ref(),
                Ok(&expected)
            );
            for separator in [" ", ""] {
                assert_eq!(
                    canonical(&proton(private).join(separator)).as_ref(),
                    Ok(&expected)
                );
            }
        }
        // A comment after the padding of a key that ends like a key name.
        let padded = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMTU=";
        let mut commented = lines(padded);
        commented[1].push_str(" # CANARY-comment");
        assert_eq!(
            canonical(&commented.join(" ")),
            canonical(&lines(padded).join("\n"))
        );
        // The accepted risk: a disabled known setting is read as written.
        let mut disabled = lines(PRIVATE);
        disabled.remove(4);
        disabled.insert(4, "# MTU = 1420".to_owned());
        assert!(canonical(&disabled.join("\n")).is_ok_and(|text| !text.contains("1420")));
        assert!(canonical(&disabled.join(" ")).is_ok_and(|text| text.contains("MTU = 1420")));
        // A disabled copy of an active setting is a duplicate.
        let mut duplicate = lines(PRIVATE);
        duplicate.insert(4, "# DNS = 192.0.2.53".to_owned());
        assert!(canonical(&duplicate.join("\n")).is_ok());
        assert_eq!(
            canonical(&duplicate.join(" ")),
            Err(RouteImportError::new(RouteImportCategory::Format))
        );
    }

    #[test]
    fn one_line_refusals_are_unchanged() {
        let format = Err(RouteImportError::new(RouteImportCategory::Format));
        let all = lines(PRIVATE);
        let without_peer: Vec<&str> = all
            .iter()
            .map(String::as_str)
            .filter(|line| *line != "[Peer]")
            .collect();
        let mut unknown = all.clone();
        unknown.insert(2, "ListenPort = 51820".to_owned());
        let mut second_peer = all.clone();
        second_peer.extend(all[5..].iter().cloned());
        for text in [
            without_peer.join(" "),
            unknown.join(" "),
            second_peer.join(" "),
            all[1..].join(" "),
            "[Interface] [Peer] CANARY-garbage".to_owned(),
            "CANARY-garbage [Interface] [Peer]".to_owned(),
        ] {
            assert_eq!(canonical(&text), format);
        }
        // With its line breaks, the same text keeps its own refusal.
        assert_eq!(canonical(&second_peer.join("\n")), Err(peers()));
    }
}
