//! Links the desktop hands to the user's default browser (#877, #1500):
//! Twitch's activation and public pages, ABEMA's pages, and the VPN
//! services' route setup pages. Android opens its links with intents and the
//! web page with `window.open`; the desktop asks this rule, which reads the
//! link as the browser that opens it will.

use crate::export;
use crate::routes::{RouteSetupService, route_setup_url};

use super::route_hosts::ABEMA_PAGE;
use super::twitch::ACTIVATION_ORIGIN;

/// Twitch's public pages without `www.`; the activation page has it.
const TWITCH_PAGE: &str = "twitch.tv";

/// Whether the desktop may open `url` in the user's browser: an `https` URL
/// with no user name or password and the default port, whose host is
/// Twitch's or ABEMA's page host or a route setup page's host
/// ([`route_setup_url`]).
///
/// The text is read as the URL Standard (WHATWG) reads it, as the browser
/// will: leading and trailing C0 controls and spaces are dropped and tabs and
/// newlines removed; the scheme is any case; any slashes or backslashes may
/// precede the authority, which ends at `/`, `\`, `?` or `#`; the user
/// information is everything before its last `@`; an explicit port of 443,
/// leading zeros included, is the default; and the host is percent-decoded
/// and lowercased. A host that is not ASCII once decoded is refused: the URL
/// Standard maps it with IDNA, which this rule does not, so such a link may
/// name an allowed host in the browser and still be refused here, never the
/// reverse.
#[export]
pub fn external_open_allowed(url: String) -> bool {
    whatwg_https_host(&url).is_some_and(|host| {
        let setup = [RouteSetupService::Proton, RouteSetupService::Windscribe]
            .map(|service| whatwg_https_host(&route_setup_url(service)));
        host == TWITCH_PAGE
            || Some(host.as_str()) == ACTIVATION_ORIGIN.strip_prefix("https://")
            || host == ABEMA_PAGE
            || setup
                .iter()
                .any(|page| page.as_deref() == Some(host.as_str()))
    })
}

/// The host of an `https` URL with empty user information and the default
/// port, as a WHATWG `URL` reads it; `None` for any other URL, and for a host
/// that is not ASCII once percent-decoded.
fn whatwg_https_host(text: &str) -> Option<String> {
    let input: String = text
        .trim_matches(|character: char| character <= ' ')
        .chars()
        .filter(|character| !matches!(character, '\t' | '\n' | '\r'))
        .collect();
    let (scheme, rest) = input.split_once(':')?;
    if !scheme.eq_ignore_ascii_case("https") {
        return None;
    }
    let rest = rest.trim_start_matches(['/', '\\']);
    let authority = &rest[..rest.find(['/', '\\', '?', '#']).unwrap_or(rest.len())];
    let host_port = match authority.rsplit_once('@') {
        // `user:password@`: only an empty user name and password, written
        // `@` or `:@`, leave none.
        Some((user, host_port)) => (user.is_empty() || user == ":").then_some(host_port)?,
        None => authority,
    };
    // A bracketed IPv6 address is never an allowed host.
    if host_port.contains(['[', ']']) {
        return None;
    }
    let (host, port) = host_port.split_once(':').unwrap_or((host_port, ""));
    if host.is_empty() || !port.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let significant = port.trim_start_matches('0');
    if !port.is_empty() && significant != "443" {
        return None;
    }
    let decoded = percent_decoded(host);
    decoded
        .is_ascii()
        .then(|| String::from_utf8_lossy(&decoded).to_ascii_lowercase())
}

/// The URL Standard's percent-decode: `%` and two hex digits is that byte;
/// any other `%` stays.
fn percent_decoded(text: &str) -> Vec<u8> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        let escape = bytes[at] == b'%'
            && bytes
                .get(at + 1..at + 3)
                .is_some_and(|digits| digits.iter().all(u8::is_ascii_hexdigit));
        if escape {
            let high = char::from(bytes[at + 1]).to_digit(16).unwrap_or(0);
            let low = char::from(bytes[at + 2]).to_digit(16).unwrap_or(0);
            out.push(u8::try_from(high * 16 + low).unwrap_or(0));
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    out
}
