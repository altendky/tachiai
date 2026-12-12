//! HTTP CONNECT (`http-connect`) and SOCKS5 (`socks5`) proxy URLs
//! (`A/platform/network/HttpProxyRouteProtocol.kt`, `Socks5RouteProtocol.kt`).

use super::ip::endpoint_host;
use super::{KnownKind, Parsed, RouteImportError, check, java_uri};

fn endpoint(host: &str, port: i32) -> String {
    if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn unbracketed(host: &str) -> &str {
    let host = host.strip_prefix('[').unwrap_or(host);
    host.strip_suffix(']').unwrap_or(host)
}

/// An HTTP CONNECT proxy URL's parts.
pub(crate) struct HttpParts<'a> {
    /// Unbracketed, case kept.
    pub host: &'a str,
    pub port: i32,
    /// Still percent-encoded.
    pub user_info: Option<&'a str>,
}

/// `http://[user:password@]host:port[/]`.
pub(crate) fn http_parts(text: &str) -> Result<HttpParts<'_>, RouteImportError> {
    let uri = java_uri::parse(text, "http://");
    let uri = match uri {
        Some(uri) if (1..=65535).contains(&uri.port) => uri,
        _ => return Err(RouteImportError::new(super::RouteImportCategory::Value)),
    };
    let host = unbracketed(uri.host);
    check(endpoint_host(host))?;
    if let Some(user_info) = uri.raw_user_info {
        check(
            !user_info.is_empty()
                && user_info
                    .split_once(':')
                    .is_some_and(|(user, _)| !user.is_empty()),
        )?;
    }
    Ok(HttpParts {
        host,
        port: uri.port,
        user_info: uri.raw_user_info,
    })
}

/// `http://[user:password@]host:port[/]`; the canonical text is the input
/// with non-ASCII percent-encoded, host case kept.
pub(crate) fn parse_http(text: &str) -> Result<Parsed, RouteImportError> {
    let parts = http_parts(text)?;
    Ok(Parsed {
        kind: KnownKind::HttpConnect,
        endpoint: endpoint(parts.host, parts.port),
        configuration: java_uri::to_ascii_string(text),
    })
}

fn unreserved(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~')
}

fn decode_credential(raw: &str) -> Result<String, RouteImportError> {
    let bytes = raw.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            check(at + 2 < bytes.len())?;
            let value = std::str::from_utf8(&bytes[at + 1..at + 3])
                .ok()
                .and_then(|pair| u8::from_str_radix(pair, 16).ok());
            check(value.is_some())?;
            decoded.extend(value);
            at += 3;
        } else {
            check(unreserved(bytes[at]))?;
            decoded.push(bytes[at]);
            at += 1;
        }
    }
    check((1..=255).contains(&decoded.len()))?;
    let text = String::from_utf8(decoded)
        .map_err(|_| RouteImportError::new(super::RouteImportCategory::Value))?;
    // Per code point here (supplementary Cf included), unlike the name rule.
    check(
        !text
            .chars()
            .any(|character| character.is_control() || is_format(character)),
    )?;
    Ok(text)
}

/// General category Cf in any plane (Unicode 16.0).
fn is_format(character: char) -> bool {
    crate::text::is_bmp_format(character)
        || matches!(
            u32::from(character),
            0x110BD | 0x110CD | 0x13430..=0x1343F | 0x1BCA0..=0x1BCA3 | 0x1D173..=0x1D17A | 0xE0001 | 0xE0020..=0xE007F
        )
}

fn encode_credential(value: &str) -> String {
    value
        .bytes()
        .map(|byte| {
            if unreserved(byte) {
                (byte as char).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect()
}

/// A SOCKS5 proxy URL's parts: the lowercased host, the port and the
/// decoded user name and password.
pub(crate) struct Socks5Parts {
    pub host: String,
    pub port: i32,
    pub credentials: Option<(String, String)>,
}

/// `socks5://[user:password@]host:port[/]`.
pub(crate) fn socks5_parts(text: &str) -> Result<Socks5Parts, RouteImportError> {
    let uri = java_uri::parse(text, "socks5://");
    let uri = match uri {
        Some(uri) if (1..=65535).contains(&uri.port) => uri,
        _ => return Err(RouteImportError::new(super::RouteImportCategory::Value)),
    };
    let host = unbracketed(uri.host).to_ascii_lowercase();
    check(endpoint_host(&host))?;
    let raw_port = uri.raw_authority.rsplit(':').next().unwrap_or_default();
    check((1..=5).contains(&raw_port.len()) && raw_port.bytes().all(|byte| byte.is_ascii_digit()))?;
    let credentials = match uri.raw_user_info {
        None => None,
        Some(raw) => {
            check(raw.matches(':').count() == 1)?;
            let (user, password) = raw.split_once(':').expect("one colon");
            Some((decode_credential(user)?, decode_credential(password)?))
        }
    };
    Ok(Socks5Parts {
        host,
        port: uri.port,
        credentials,
    })
}

/// `socks5://[user:password@]host:port[/]`, host lowercased, credentials
/// re-encoded, port normalized.
pub(crate) fn parse_socks5(text: &str) -> Result<Parsed, RouteImportError> {
    let Socks5Parts {
        host,
        port,
        credentials,
    } = socks5_parts(text)?;
    let credentials = match credentials {
        None => String::new(),
        Some((user, password)) => format!(
            "{}:{}@",
            encode_credential(&user),
            encode_credential(&password)
        ),
    };
    let endpoint = endpoint(&host, port);
    Ok(Parsed {
        kind: KnownKind::Socks5,
        configuration: format!("socks5://{credentials}{endpoint}"),
        endpoint,
    })
}
