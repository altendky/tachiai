//! OpenVPN (`openvpn`), following `A/platform/network/OpenVpnRouteProtocol.kt`:
//! a certificate-only client configuration with one numeric remote and
//! inline CA, certificate and key.

use super::ip::strict_ipv4;
use super::{KnownKind, Parsed, RouteImportCategory, RouteImportError, check, fail};
use crate::limits::ROUTE_IMPORT_LIMIT;

const REQUIRED: [&str; 7] = [
    "client",
    "dev",
    "proto",
    "remote",
    "remote-cert-tls",
    "verify-x509-name",
    "tls-version-min",
];
const BLOCKS: [&str; 3] = ["ca", "cert", "key"];

fn trim_line(line: &str) -> &str {
    line.trim_matches([' ', '\t', '\r'])
}

/// A LF-split line, trimmed of space, tab and CR, is `client`.
pub(crate) fn recognizes(text: &str) -> bool {
    text.split('\n').any(|line| trim_line(line) == "client")
}

pub(crate) fn parse(text: &str) -> Result<Parsed, RouteImportError> {
    if text.len() > ROUTE_IMPORT_LIMIT as usize {
        return fail(RouteImportCategory::Size);
    }
    check(!text.is_empty())?;
    if text
        .chars()
        .any(|character| u32::from(character) < 32 && !matches!(character, '\r' | '\n' | '\t'))
    {
        return fail(RouteImportCategory::Text);
    }
    let mut seen: Vec<String> = Vec::new();
    let mut options: Vec<(String, String)> = Vec::new();
    let mut blocks: Vec<(String, Vec<String>)> = Vec::new();
    let mut block: Option<String> = None;
    let mut add_seen = |name: &str| {
        let fresh = !seen.iter().any(|existing| existing == name);
        if fresh {
            seen.push(name.to_owned());
        }
        fresh
    };
    for raw in text.split('\n') {
        let line = trim_line(raw);
        if line.is_empty() {
            continue;
        }
        if let Some(current) = block.clone() {
            if line == format!("</{current}>") {
                block = None;
            } else {
                check(!line.contains('<') && !line.contains("ENCRYPTED"))?;
                let lines = &mut blocks
                    .iter_mut()
                    .find(|(name, _)| *name == current)
                    .expect("open block")
                    .1;
                lines.push(line.to_owned());
            }
            continue;
        }
        if line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if let Some(name) = BLOCKS.iter().find(|name| line == format!("<{name}>")) {
            check(add_seen(name))?;
            blocks.push(((*name).to_owned(), Vec::new()));
            block = Some((*name).to_owned());
            continue;
        }
        let args: Vec<&str> = line
            .split([' ', '\t', '\r'])
            .filter(|part| !part.is_empty())
            .collect();
        let name = args[0];
        check(add_seen(name))?;
        match name {
            "client" | "nobind" => check(args.len() == 1)?,
            "dev" => check(args.len() == 2 && args[1] == "tun")?,
            "proto" => check(args.len() == 2 && matches!(args[1], "udp" | "tcp-client"))?,
            "remote" => {
                check(args.len() == 3)?;
                let address = numeric_remote(args[1])
                    .ok_or(RouteImportError::new(RouteImportCategory::Value))?;
                check(
                    (1..=5).contains(&args[2].len())
                        && args[2].bytes().all(|byte| byte.is_ascii_digit()),
                )?;
                let port: u32 = args[2].parse().expect("digits");
                check((1..=65535).contains(&port))?;
                options.push((name.to_owned(), format!("remote {address} {port}")));
                continue;
            }
            "remote-cert-tls" => check(args.len() == 2 && args[1] == "server")?,
            "verify-x509-name" => check(
                args.len() == 3
                    && (1..=253).contains(&args[1].len())
                    && args[1].bytes().all(|byte| {
                        byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'-')
                    })
                    && args[2] == "name",
            )?,
            "tls-version-min" => check(args.len() == 2 && matches!(args[1], "1.2" | "1.3"))?,
            _ => return fail(RouteImportCategory::Option),
        }
        options.push((name.to_owned(), args.join(" ")));
    }
    let option = |name: &str| {
        options
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.clone())
    };
    let block_lines = |name: &str| {
        blocks
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, lines)| lines.clone())
    };
    check(
        block.is_none()
            && REQUIRED.iter().all(|name| option(name).is_some())
            && BLOCKS.iter().all(|name| block_lines(name).is_some()),
    )?;
    let mut parts: Vec<String> = REQUIRED
        .iter()
        .map(|name| option(name).expect("required"))
        .collect();
    parts.extend(option("nobind"));
    for name in BLOCKS {
        parts.push(format!(
            "<{name}>\n{}\n</{name}>",
            block_lines(name).expect("block").join("\n")
        ));
    }
    let canonical = parts.join("\n");
    if canonical.len() > ROUTE_IMPORT_LIMIT as usize {
        return fail(RouteImportCategory::Size);
    }
    let remote = option("remote").expect("required");
    let remote: Vec<&str> = remote.split(' ').collect();
    let endpoint = if remote[1].contains(':') {
        format!("[{}]:{}", remote[1], remote[2])
    } else {
        format!("{}:{}", remote[1], remote[2])
    };
    Ok(Parsed {
        kind: KnownKind::Openvpn,
        endpoint,
        configuration: canonical,
    })
}

/// Android's numeric remote: unicast IPv4, or IPv6 re-emitted compressed and
/// lowercase; hostnames are refused.
pub(crate) fn numeric_remote(value: &str) -> Option<String> {
    if !value.contains(':') {
        let octets = strict_ipv4(value)?;
        if octets[0] == 0
            || (224..=239).contains(&octets[0])
            || octets.iter().all(|octet| *octet == 255)
        {
            return None;
        }
        return Some(value.to_owned());
    }
    if value.len() > 45
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() || byte == b':' || byte == b'.')
    {
        return None;
    }
    let halves: Vec<&str> = value.split("::").collect();
    if halves.len() > 2 {
        return None;
    }
    fn words(part: &str, dotted_tail: bool) -> Option<Vec<u16>> {
        if part.is_empty() {
            return Some(Vec::new());
        }
        let tokens: Vec<&str> = part.split(':').collect();
        let mut result = Vec::new();
        for (index, token) in tokens.iter().enumerate() {
            if token.contains('.') {
                if !dotted_tail || index != tokens.len() - 1 {
                    return None;
                }
                let octets = strict_ipv4(token)?;
                result.push(u16::from(octets[0]) << 8 | u16::from(octets[1]));
                result.push(u16::from(octets[2]) << 8 | u16::from(octets[3]));
            } else {
                if !(1..=4).contains(&token.len())
                    || !token.bytes().all(|byte| byte.is_ascii_hexdigit())
                {
                    return None;
                }
                result.push(u16::from_str_radix(token, 16).ok()?);
            }
        }
        Some(result)
    }
    let left = words(halves[0], halves.len() == 1)?;
    let address = if halves.len() == 1 {
        if left.len() != 8 {
            return None;
        }
        left
    } else {
        let right = words(halves[1], true)?;
        let missing = 8i32 - left.len() as i32 - right.len() as i32;
        if missing < 1 {
            return None;
        }
        let mut address = left;
        address.extend(std::iter::repeat_n(0, missing as usize));
        address.extend(right);
        address
    };
    if address.iter().all(|word| *word == 0)
        || address[0] & 0xFF00 == 0xFF00
        || address[0] & 0xFFC0 == 0xFE80
        || (address[..5].iter().all(|word| *word == 0) && address[5] == 0xFFFF)
    {
        return None;
    }
    let (mut best_start, mut best_length) = (None, 1);
    let mut index = 0;
    while index < address.len() {
        if address[index] != 0 {
            index += 1;
            continue;
        }
        let start = index;
        while index < address.len() && address[index] == 0 {
            index += 1;
        }
        if index - start > best_length {
            best_start = Some(start);
            best_length = index - start;
        }
    }
    let join = |words: &[u16]| {
        words
            .iter()
            .map(|word| format!("{word:x}"))
            .collect::<Vec<_>>()
            .join(":")
    };
    Some(match best_start {
        None => join(&address),
        Some(start) => format!(
            "{}::{}",
            join(&address[..start]),
            join(&address[start + best_length..])
        ),
    })
}
