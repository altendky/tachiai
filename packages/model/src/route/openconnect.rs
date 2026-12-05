//! OpenConnect (`openconnect`), following
//! `A/platform/network/OpenConnectRouteProtocol.kt`: a certificate-only
//! configuration with an HTTPS server, a numeric IPv4 bootstrap address and
//! inline PEM CA, certificate and key.

use super::ip::{dns_label, kotlin_lines, strict_ipv4};
use super::{KnownKind, Parsed, RouteImportCategory, RouteImportError, check, fail};
use crate::limits::ROUTE_IMPORT_LIMIT;

const BLOCKS: [&str; 3] = ["ca", "cert", "key"];

fn trim_line(line: &str) -> &str {
    line.trim_matches([' ', '\t', '\r'])
}

/// A line split at CR, LF or CRLF, trimmed of space, tab and CR, is
/// `[OpenConnect]`. Parsing splits on LF only, so a CR-only file is
/// recognized and then refused with `Value`, as on Android.
pub(crate) fn recognizes(text: &str) -> bool {
    kotlin_lines(text)
        .iter()
        .any(|line| trim_line(line) == "[OpenConnect]")
}

pub(crate) fn parse(text: &str) -> Result<Parsed, RouteImportError> {
    let fields = fields(text)?;
    Ok(Parsed {
        kind: KnownKind::Openconnect,
        endpoint: fields.endpoint,
        configuration: fields.canonical,
    })
}

/// A parsed configuration's parts: the canonical server and bootstrap
/// address, each PEM block's lines (each followed by a line feed), the
/// canonical text and the display endpoint.
pub(crate) struct Fields {
    pub server: String,
    pub bootstrap: String,
    /// `ca`, `cert` and `key`, in that order.
    pub pem: [String; 3],
    pub canonical: String,
    pub endpoint: String,
}

pub(crate) fn fields(text: &str) -> Result<Fields, RouteImportError> {
    if text.len() > ROUTE_IMPORT_LIMIT as usize {
        return fail(RouteImportCategory::Size);
    }
    if text
        .chars()
        .any(|character| character.is_control() && !matches!(character, '\r' | '\n' | '\t'))
    {
        return fail(RouteImportCategory::Text);
    }
    let mut header = false;
    let mut block: Option<&str> = None;
    let mut options: Vec<(String, String)> = Vec::new();
    let mut blocks: Vec<(&str, Vec<String>)> = Vec::new();
    for raw in text.split('\n') {
        let line = trim_line(raw);
        if line.is_empty() {
            continue;
        }
        if let Some(current) = block {
            if line == format!("</{current}>") {
                block = None;
            } else {
                blocks
                    .iter_mut()
                    .find(|(name, _)| *name == current)
                    .expect("open block")
                    .1
                    .push(line.to_owned());
            }
            continue;
        }
        if line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if line == "[OpenConnect]" {
            check(!header && options.is_empty() && blocks.is_empty())?;
            header = true;
            continue;
        }
        check(header)?;
        if let Some(name) = BLOCKS.iter().find(|name| line == format!("<{name}>")) {
            check(!blocks.iter().any(|(existing, _)| existing == name))?;
            blocks.push((name, Vec::new()));
            block = Some(name);
            continue;
        }
        let separator = line.find('=');
        check(separator.is_some_and(|at| at > 0))?;
        let (name, value) = line.split_at(separator.expect("checked"));
        let name = name.trim_matches([' ', '\t']);
        if !matches!(name, "Server" | "Bootstrap") {
            return fail(RouteImportCategory::Option);
        }
        check(!options.iter().any(|(existing, _)| existing == name))?;
        options.push((
            name.to_owned(),
            value[1..].trim_matches([' ', '\t']).to_owned(),
        ));
    }
    let option = |name: &str| {
        options
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.as_str())
    };
    let block_lines = |name: &str| {
        blocks
            .iter()
            .find(|(key, _)| *key == name)
            .map(|(_, lines)| lines)
    };
    check(
        header
            && block.is_none()
            && options.len() == 2
            && option("Server").is_some()
            && option("Bootstrap").is_some()
            && blocks.len() == 3,
    )?;
    let server = server(option("Server").expect("checked"))?;
    let bootstrap = strict_ipv4(option("Bootstrap").expect("checked"))
        .ok_or(RouteImportError::new(RouteImportCategory::Value))?;
    check(
        bootstrap[0] != 0
            && !(224..=239).contains(&bootstrap[0])
            && bootstrap.iter().any(|octet| *octet != 255),
    )?;
    let bootstrap = bootstrap.map(|octet| octet.to_string()).join(".");
    let mut parts = vec![
        "[OpenConnect]".to_owned(),
        format!("Server={server}"),
        format!("Bootstrap={bootstrap}"),
    ];
    let mut blocks_pem: [String; 3] = Default::default();
    for (index, name) in BLOCKS.into_iter().enumerate() {
        let pem = pem(block_lines(name).expect("checked"), name == "key")?;
        parts.push(format!(
            "<{name}>\n{}\n</{name}>",
            pem.trim_end_matches('\n')
        ));
        blocks_pem[index] = pem;
    }
    let canonical = parts.join("\n");
    if canonical.len() > ROUTE_IMPORT_LIMIT as usize {
        return fail(RouteImportCategory::Size);
    }
    let endpoint = server
        .strip_prefix("https://")
        .expect("canonical server")
        .split('/')
        .next()
        .unwrap_or_default()
        .to_owned();
    Ok(Fields {
        server,
        bootstrap,
        pem: blocks_pem,
        canonical,
        endpoint,
    })
}

/// `https://<host>[:<port>][/<path>]`, canonical
/// `https://<lowercase host>:<port><path>`.
fn server(value: &str) -> Result<String, RouteImportError> {
    check(
        (10..=512).contains(&value.len())
            && value.bytes().all(|byte| (32..=126).contains(&byte))
            && value.starts_with("https://"),
    )?;
    let rest = &value["https://".len()..];
    let authority = rest.split('/').next().unwrap_or_default();
    let host = authority.split(':').next().unwrap_or_default();
    check((1..=253).contains(&host.len()))?;
    if host
        .bytes()
        .all(|byte| byte.is_ascii_digit() || byte == b'.')
    {
        check(strict_ipv4(host).is_some())?;
    } else {
        check(host.split('.').all(dns_label))?;
    }
    let port_text = authority.split_once(':').map_or("443", |(_, port)| port);
    check(
        (1..=5).contains(&port_text.len()) && port_text.bytes().all(|byte| byte.is_ascii_digit()),
    )?;
    let port: u32 = port_text.parse().expect("digits");
    check((1..=65535).contains(&port))?;
    let path = match rest.split_once('/') {
        Some((_, path)) => format!("/{path}"),
        None => "/".to_owned(),
    };
    check(
        !path.contains("..")
            && path.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'/' | b'_' | b'.' | b'-')
            }),
    )?;
    let canonical = format!("https://{}:{port}{path}", host.to_ascii_lowercase());
    check(canonical.len() <= 512)?;
    Ok(canonical)
}

/// One or more PEM blocks of the allowed types (exactly one for the key),
/// base64 body lines only, so encrypted keys with headers are refused.
fn pem(lines: &[String], key: bool) -> Result<String, RouteImportError> {
    check(!lines.is_empty())?;
    let types: &[&str] = if key {
        &[
            "PRIVATE KEY",
            "RSA PRIVATE KEY",
            "EC PRIVATE KEY",
            "DSA PRIVATE KEY",
        ]
    } else {
        &["CERTIFICATE"]
    };
    let body = |line: &str| {
        let content = line.trim_end_matches('=');
        line.len() - content.len() <= 2
            && !content.is_empty()
            && content
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || byte == b'+' || byte == b'/')
    };
    let mut position = 0;
    let mut count = 0;
    while position < lines.len() {
        let Some(kind) = types
            .iter()
            .find(|kind| lines[position] == format!("-----BEGIN {kind}-----"))
        else {
            return fail(RouteImportCategory::Value);
        };
        position += 1;
        let first = position;
        while position < lines.len() && body(&lines[position]) {
            position += 1;
        }
        check(
            position > first
                && position < lines.len()
                && lines[position] == format!("-----END {kind}-----"),
        )?;
        position += 1;
        count += 1;
    }
    check(!key || count == 1)?;
    Ok(format!("{}\n", lines.join("\n")))
}
