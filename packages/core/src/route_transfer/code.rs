//! The four-character code and the QR text that carries it with the
//! receiver's address.

use std::net::{IpAddr, Ipv6Addr};

use crate::export;

/// The code's symbols: the digits 2 to 9 and the letters A to Z without I, L
/// and O, which look like 1 and 0.
const ALPHABET: &[u8; 31] = b"23456789ABCDEFGHJKMNPQRSTUVWXYZ";
/// The characters in a code.
const CODE_CHARS: usize = 4;
/// The random bytes a host offers to generate one code. A byte is skipped
/// with probability 8 in 256, so 16 bytes run out about once in 10^18.
pub(super) const CODE_RANDOM_BYTES: usize = 16;
/// The bytes below this map evenly onto the alphabet (8 × 31).
const UNBIASED_BELOW: u8 = 248;
/// The QR text's scheme and protocol version, up to its query.
const QR_PREFIX: &str = "tachiai-route:1?c=";
/// The longest text any accepted QR text could be.
const QR_MAX_CHARS: usize = 128;
/// The longest typed text [`route_transfer_code_normalize`] reads.
const TYPED_MAX_CHARS: usize = 64;

/// A new code from the host's random bytes (at least
/// [`RouteTransferLimits::code_random_bytes`](super::RouteTransferLimits)),
/// in upper case. Each byte gives at most one character; bytes that would
/// favour some characters are skipped, so every code is equally likely.
/// `None` when the bytes run out first.
#[export]
pub fn route_transfer_code_generate(random: Vec<u8>) -> Option<String> {
    let code: String = random
        .into_iter()
        .filter(|byte| *byte < UNBIASED_BELOW)
        .take(CODE_CHARS)
        .map(|byte| char::from(ALPHABET[usize::from(byte % 31)]))
        .collect();
    (code.len() == CODE_CHARS).then_some(code)
}

/// A typed code in its canonical form: upper case, with spaces (any white
/// space) and hyphens removed. `None` unless that leaves exactly four of the
/// code's characters; confusable characters (0, 1, I, L, O) are refused, not mapped.
#[export]
pub fn route_transfer_code_normalize(text: String) -> Option<String> {
    normalized(&text)
}

pub(super) fn normalized(text: &str) -> Option<String> {
    if text.chars().count() > TYPED_MAX_CHARS {
        return None;
    }
    let code: String = text
        .chars()
        .filter(|character| !character.is_whitespace() && *character != '-')
        .map(|character| character.to_ascii_uppercase())
        .collect();
    (code.chars().count() == CODE_CHARS && code.bytes().all(|byte| ALPHABET.contains(&byte)))
        .then_some(code)
}

/// What a receiver's QR code carries. The code is a one-time password:
/// never log it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RouteTransferQr {
    /// The code, in canonical form.
    pub code: String,
    /// The receiver's IPv4 or IPv6 address, without brackets.
    pub host: String,
    /// Its listening TCP port, 1 to 65535.
    pub port: i32,
}

/// The QR text for a receiver:
/// `tachiai-route:1?c=<code>&a=<host>:<port>`, with an IPv6 host in
/// brackets. The code may be typed text ([`route_transfer_code_normalize`]);
/// the host is an IPv4 or IPv6 address (no zone, no name) and the port 1 to
/// 65535. `None` for anything else.
#[export]
pub fn route_transfer_qr_text(code: String, host: String, port: i32) -> Option<String> {
    let code = normalized(&code)?;
    let address: IpAddr = host.parse().ok()?;
    let port = u16::try_from(port).ok().filter(|port| *port != 0)?;
    Some(qr_text(&code, address, port))
}

fn qr_text(code: &str, address: IpAddr, port: u16) -> String {
    match address {
        IpAddr::V4(address) => format!("{QR_PREFIX}{code}&a={address}:{port}"),
        IpAddr::V6(address) => format!("{QR_PREFIX}{code}&a=[{address}]:{port}"),
    }
}

/// A scanned QR text's code and address. Only the exact form
/// [`route_transfer_qr_text`] writes is accepted: the scheme and version,
/// the code in canonical form, then the address, with nothing else. `None`
/// for any other text, so a scanned code from something else is never tried.
#[export]
pub fn route_transfer_qr_parse(text: String) -> Option<RouteTransferQr> {
    if text.len() > QR_MAX_CHARS {
        return None;
    }
    let rest = text.strip_prefix(QR_PREFIX)?;
    let (code, address) = rest.split_once("&a=")?;
    let canonical = normalized(code).filter(|canonical| canonical == code)?;
    let (host, port) = address.rsplit_once(':')?;
    let address: IpAddr = match host.strip_prefix('[') {
        Some(bracketed) => IpAddr::V6(bracketed.strip_suffix(']')?.parse::<Ipv6Addr>().ok()?),
        None => IpAddr::V4(host.parse().ok()?),
    };
    if !port.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let port = port.parse::<u16>().ok().filter(|port| *port != 0)?;
    // The canonical form only: no leading zeros, IPv6 as RFC 5952 writes it.
    (qr_text(&canonical, address, port) == text).then(|| RouteTransferQr {
        code: canonical,
        host: address.to_string(),
        port: i32::from(port),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_alphabet_has_no_confusable_characters() {
        assert_eq!(ALPHABET.len(), 31);
        for excluded in b"01ILO" {
            assert!(!ALPHABET.contains(excluded));
        }
        let mut sorted = ALPHABET.to_vec();
        sorted.dedup();
        assert_eq!(sorted.len(), 31);
    }

    #[test]
    fn generation_is_unbiased() {
        // Every accepted byte value maps to each symbol exactly eight times.
        let mut counts = [0; 31];
        for byte in 0..=u8::MAX {
            if let Some(code) = route_transfer_code_generate(vec![byte; 4]) {
                let index = ALPHABET
                    .iter()
                    .position(|symbol| *symbol == code.as_bytes()[0])
                    .unwrap();
                counts[index] += 1;
            }
        }
        assert_eq!(counts, [8; 31]);
        // Bytes 248 to 255 are skipped.
        assert_eq!(
            route_transfer_code_generate(vec![248, 255, 0, 1, 2, 30]),
            Some("234Z".into())
        );
    }

    #[test]
    fn generation_needs_enough_bytes() {
        assert_eq!(route_transfer_code_generate(vec![]), None);
        assert_eq!(route_transfer_code_generate(vec![0, 1, 2]), None);
        assert_eq!(route_transfer_code_generate(vec![0, 1, 2, 250]), None);
        assert_eq!(
            route_transfer_code_generate(vec![0, 1, 2, 250, 3]),
            Some("2345".into())
        );
        assert_eq!(
            route_transfer_code_generate(vec![31, 62, 247, 30, 99]),
            Some("22ZZ".into())
        );
    }

    #[test]
    fn normalization_accepts_typed_forms() {
        for typed in [
            "AB3X",
            "ab3x",
            "a b-3 x",
            "-AB-3X-",
            " ab3X\n",
            "A\u{3000}B3X",
        ] {
            assert_eq!(
                route_transfer_code_normalize(typed.into()),
                Some("AB3X".into())
            );
        }
    }

    #[test]
    fn normalization_refuses_confusable_characters_and_lengths() {
        for typed in [
            "", "AB3", "AB3XY", "AB0X", "AB1X", "ABIX", "ABLX", "ABOX", "abox", "AB_X", "ÅB3X",
            "AB3X!",
        ] {
            assert_eq!(route_transfer_code_normalize(typed.into()), None, "{typed}");
        }
        let long = format!("AB3X{}", " ".repeat(TYPED_MAX_CHARS));
        assert_eq!(route_transfer_code_normalize(long), None);
    }

    #[test]
    fn qr_text_round_trips() {
        let text = route_transfer_qr_text("ab-3x".into(), "192.168.1.20".into(), 40123).unwrap();
        assert_eq!(text, "tachiai-route:1?c=AB3X&a=192.168.1.20:40123");
        assert_eq!(
            route_transfer_qr_parse(text),
            Some(RouteTransferQr {
                code: "AB3X".into(),
                host: "192.168.1.20".into(),
                port: 40123,
            })
        );
        let text = route_transfer_qr_text("AB3X".into(), "fe80::0:1".into(), 1).unwrap();
        assert_eq!(text, "tachiai-route:1?c=AB3X&a=[fe80::1]:1");
        assert_eq!(
            route_transfer_qr_parse(text),
            Some(RouteTransferQr {
                code: "AB3X".into(),
                host: "fe80::1".into(),
                port: 1,
            })
        );
        assert!(route_transfer_qr_text("AB3X".into(), "::1".into(), 65535).is_some());
    }

    #[test]
    fn qr_text_refuses_bad_parts() {
        for (code, host, port) in [
            ("AB0X", "192.168.1.20", 40123),
            ("AB3X", "example.com", 40123),
            ("AB3X", "[::1]", 40123),
            ("AB3X", "fe80::1%wlan0", 40123),
            ("AB3X", "192.168.1.20", 0),
            ("AB3X", "192.168.1.20", 65536),
            ("AB3X", "192.168.1.20", -1),
            ("AB3X", "", 40123),
        ] {
            assert_eq!(
                route_transfer_qr_text(code.into(), host.into(), port),
                None,
                "{code} {host} {port}"
            );
        }
    }

    #[test]
    fn qr_parse_is_strict() {
        for text in [
            "",
            "tachiai-route:1?c=ab3x&a=192.168.1.20:40123",
            "tachiai-route:2?c=AB3X&a=192.168.1.20:40123",
            "TACHIAI-ROUTE:1?c=AB3X&a=192.168.1.20:40123",
            "tachiai-route:1?a=192.168.1.20:40123&c=AB3X",
            "tachiai-route:1?c=AB3X&a=192.168.1.20:40123&x=1",
            "tachiai-route:1?c=AB3X&a=192.168.1.20",
            "tachiai-route:1?c=AB3X&a=192.168.1.20:0",
            "tachiai-route:1?c=AB3X&a=192.168.1.20:65536",
            "tachiai-route:1?c=AB3X&a=192.168.1.20:040123",
            "tachiai-route:1?c=AB3X&a=192.168.1.20:+4012",
            "tachiai-route:1?c=AB3X&a=192.168.001.20:40123",
            "tachiai-route:1?c=AB3X&a=fe80::1:40123",
            "tachiai-route:1?c=AB3X&a=[fe80:0::1]:40123",
            "tachiai-route:1?c=AB3X&a=[192.168.1.20]:40123",
            "tachiai-route:1?c=AB3X&a=example.com:40123",
            "tachiai-route:1?c=AB-3X&a=192.168.1.20:40123",
            "tachiai-route:1?c=AB0X&a=192.168.1.20:40123",
            " tachiai-route:1?c=AB3X&a=192.168.1.20:40123",
            "tachiai-route:1?c=AB3X&a=192.168.1.20:40123\n",
        ] {
            assert_eq!(route_transfer_qr_parse(text.into()), None, "{text}");
        }
    }
}
