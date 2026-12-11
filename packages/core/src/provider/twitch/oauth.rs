//! Twitch's OAuth requests and device challenge fields, as Android's catalog
//! connection makes and checks them (`TwitchCatalogAuthTransport.kt`,
//! `TwitchDeviceAuthorization.kt`): the endpoints, the form bodies, the
//! accepted user code, device code and verification URI, and the activation
//! link.
//!
//! The client and scope are the account policy's
//! ([`crate::twitch_account_policy`]). Device codes and tokens come in as
//! arguments and leave only in the form or header a `reveal_` function
//! returns.

use crate::accounts::{CATALOG_SCOPE, SMART_TV_CLIENT_ID};
use crate::export;
use crate::provider::text;

/// The longest verification URI, in UTF-16 code units.
const MAX_VERIFICATION_URI: usize = 2048;
/// The longest token, refresh token or device code.
const MAX_TOKEN: usize = 2048;
const DEVICE_CODE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";
/// Twitch's activation page, without its query.
pub(crate) const ACTIVATION_ORIGIN: &str = "https://www.twitch.tv";
const ACTIVATION_PATH: &str = "/activate";

/// One of Twitch's OAuth endpoints.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TwitchOauthEndpoint {
    /// Starts a device authorization (POST).
    Device,
    /// Polls a device code or refreshes a grant (POST).
    Token,
    /// Validates an access token (GET).
    Validate,
    /// Revokes an access token (POST).
    Revoke,
}

/// The endpoint's URL.
#[export]
pub fn twitch_oauth_url(endpoint: TwitchOauthEndpoint) -> String {
    let path = match endpoint {
        TwitchOauthEndpoint::Device => "device",
        TwitchOauthEndpoint::Token => "token",
        TwitchOauthEndpoint::Validate => "validate",
        TwitchOauthEndpoint::Revoke => "revoke",
    };
    format!("https://id.twitch.tv/oauth2/{path}")
}

/// Whether a host reads the body of `endpoint`'s answer with `status`
/// (Android's `TwitchCatalogAuthTransport`): only a 200 or 400 answer of the
/// device, token or validate endpoint. Any other answer, and every
/// revocation's, is judged by its status alone, as an answer without fields,
/// so the sign-in and validation still classify it; a redirect target or
/// arbitrary error text is never read.
#[export]
pub fn twitch_oauth_reads_body(endpoint: TwitchOauthEndpoint, status: i32) -> bool {
    endpoint != TwitchOauthEndpoint::Revoke && matches!(status, 200 | 400)
}

/// An access token Twitch may issue: 1 to 2,048 of `A-Za-z0-9._~+/=-`.
#[export]
pub fn twitch_access_token_valid(token: String) -> bool {
    (1..=MAX_TOKEN).contains(&token.len())
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._~+/=-".contains(&byte))
}

/// 1 to 2,048 printable ASCII characters (`!` to `~`).
fn printable(value: &str) -> bool {
    (1..=MAX_TOKEN).contains(&value.len())
        && value.bytes().all(|byte| (0x21..=0x7E).contains(&byte))
}

/// A refresh token Twitch may issue: 1 to 2,048 printable ASCII characters.
#[export]
pub fn twitch_refresh_token_valid(token: String) -> bool {
    printable(&token)
}

/// A device code Twitch may issue: 1 to 2,048 printable ASCII characters.
#[export]
pub fn twitch_device_code_valid(device_code: String) -> bool {
    printable(&device_code)
}

/// A user code Twitch may show: 4 to 64 of `A-Za-z0-9-`.
#[export]
pub fn twitch_user_code_valid(user_code: String) -> bool {
    user_code_valid(&user_code)
}

fn user_code_valid(value: &str) -> bool {
    (4..=64).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

/// `application/x-www-form-urlencoded`, as Java's `URLEncoder` and the URL
/// standard's `URLSearchParams` both write it.
pub(super) fn form_encoded(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'*' | b'-' | b'.' | b'_' => {
                encoded.push(char::from(byte));
            }
            b' ' => encoded.push('+'),
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    encoded
}

fn form(fields: &[(&str, &str)]) -> String {
    fields
        .iter()
        .map(|(key, value)| format!("{}={}", form_encoded(key), form_encoded(value)))
        .collect::<Vec<_>>()
        .join("&")
}

/// The device authorization request's form body.
#[export]
pub fn twitch_device_form() -> String {
    form(&[("client_id", SMART_TV_CLIENT_ID), ("scopes", CATALOG_SCOPE)])
}

/// The token request polling `device_code`, or `None` for an invalid code.
#[export]
pub fn reveal_twitch_device_token_form(device_code: String) -> Option<String> {
    printable(&device_code).then(|| {
        form(&[
            ("client_id", SMART_TV_CLIENT_ID),
            ("scopes", CATALOG_SCOPE),
            ("device_code", &device_code),
            ("grant_type", DEVICE_CODE_GRANT),
        ])
    })
}

/// The token request refreshing a grant, or `None` for an invalid token.
#[export]
pub fn reveal_twitch_refresh_form(refresh_token: String) -> Option<String> {
    printable(&refresh_token).then(|| {
        form(&[
            ("client_id", SMART_TV_CLIENT_ID),
            ("grant_type", "refresh_token"),
            ("refresh_token", &refresh_token),
        ])
    })
}

/// The revocation request for an access token, or `None` for an invalid one.
#[export]
pub fn reveal_twitch_revoke_form(access_token: String) -> Option<String> {
    twitch_access_token_valid(access_token.clone())
        .then(|| form(&[("client_id", SMART_TV_CLIENT_ID), ("token", &access_token)]))
}

/// The validation request's `Authorization` header value, or `None` for an
/// invalid token.
#[export]
pub fn reveal_twitch_validate_authorization(access_token: String) -> Option<String> {
    twitch_access_token_valid(access_token.clone()).then(|| format!("OAuth {access_token}"))
}

fn hex(byte: u8) -> Option<u8> {
    char::from(byte)
        .to_digit(16)
        .and_then(|digit| u8::try_from(digit).ok())
}

/// Java's `URLDecoder`: `+` is a space and `%XX` runs are UTF-8 (malformed
/// bytes become U+FFFD). The escapes were checked when the URI was read.
fn form_decoded(part: &str) -> String {
    let mut bytes = Vec::with_capacity(part.len());
    let raw = part.as_bytes();
    let mut index = 0;
    while index < raw.len() {
        match raw[index] {
            b'+' => {
                bytes.push(b' ');
                index += 1;
            }
            b'%' => {
                bytes
                    .push(hex(raw[index + 1]).unwrap_or(0) * 16 + hex(raw[index + 2]).unwrap_or(0));
                index += 3;
            }
            other => {
                bytes.push(other);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// Whether Java's `URI` reads `query` as a query: RFC 2396 characters, `[`
/// and `]`, valid `%XX` escapes, and other characters beyond U+0080 that are
/// neither controls nor Unicode space separators. A `#` would start a
/// fragment.
fn java_query(query: &str) -> bool {
    let bytes = query.as_bytes();
    let mut index = 0;
    for (offset, character) in query.char_indices() {
        if offset < index {
            continue;
        }
        index = offset + character.len_utf8();
        let allowed = match character {
            'A'..='Z' | 'a'..='z' | '0'..='9' => true,
            '-' | '_' | '.' | '!' | '~' | '*' | '\'' | '(' | ')' => true,
            ';' | '/' | '?' | ':' | '@' | '&' | '=' | '+' | '$' | ',' | '[' | ']' => true,
            '%' => {
                let escape = bytes.get(offset + 1..offset + 3);
                if escape.is_some_and(|pair| pair.iter().all(u8::is_ascii_hexdigit)) {
                    index = offset + 3;
                    true
                } else {
                    false
                }
            }
            _ => {
                u32::from(character) > 0x80
                    && !character.is_control()
                    && !space_separator(character)
            }
        };
        if !allowed {
            return false;
        }
    }
    true
}

/// Java's `Character.isSpaceChar`: Unicode Zs, Zl and Zp.
fn space_separator(character: char) -> bool {
    matches!(
        character,
        '\u{00A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}' | '\u{2028}' | '\u{2029}' | '\u{202F}' | '\u{205F}' | '\u{3000}'
    )
}

/// The verification URI's query when it is Twitch's activation page for
/// `user_code`: exactly `https://www.twitch.tv/activate`, an optional port
/// 443 or empty port, and only `public=true` and `device-code=<user_code>`,
/// each at most once, in any order and form-encoded. `Some("")` is no query.
fn activation_query<'a>(verification_uri: &'a str, user_code: &str) -> Option<&'a str> {
    if !user_code_valid(user_code)
        || !(1..=MAX_VERIFICATION_URI).contains(&text::utf16_len(verification_uri))
    {
        return None;
    }
    let rest = verification_uri.strip_prefix(ACTIVATION_ORIGIN)?;
    let rest = match rest.strip_prefix(':') {
        Some(port) => {
            let end = port
                .find(|c: char| !c.is_ascii_digit())
                .unwrap_or(port.len());
            let digits = port[..end].trim_start_matches('0');
            if !(end == 0 || digits == "443") {
                return None;
            }
            &port[end..]
        }
        None => rest,
    };
    let rest = rest.strip_prefix(ACTIVATION_PATH)?;
    if rest.is_empty() {
        return Some("");
    }
    let query = rest.strip_prefix('?')?;
    if query.is_empty() || !java_query(query) {
        return None;
    }
    let (mut public, mut code) = (false, false);
    for part in query.split('&') {
        let (key, value) = part.split_once('=')?;
        let (key, value) = (form_decoded(key), form_decoded(value));
        let seen = match key.as_str() {
            "public" if value == "true" => &mut public,
            "device-code" if value == user_code => &mut code,
            _ => return None,
        };
        if std::mem::replace(seen, true) {
            return None;
        }
    }
    Some(query)
}

/// The link and QR code that open Twitch's activation page for `user_code`,
/// from the challenge's `verification_uri`; `None` when either is not
/// accepted. A URI that already names the code is used as it is; otherwise
/// `device-code` is added, Twitch's documented prefill parameter.
#[export]
pub fn twitch_activation_link(verification_uri: String, user_code: String) -> Option<String> {
    let query = activation_query(&verification_uri, &user_code)?;
    let named = !query.is_empty()
        && query
            .split('&')
            .any(|part| form_decoded(part.split('=').next().unwrap_or("")) == "device-code");
    if named {
        return Some(verification_uri);
    }
    let separator = if query.is_empty() { '?' } else { '&' };
    // The added code must keep the link within the verification URI's bound.
    let link = format!("{verification_uri}{separator}device-code={user_code}");
    (text::utf16_len(&link) <= MAX_VERIFICATION_URI).then_some(link)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn form_encoding_follows_url_encoder() {
        assert_eq!(
            form_encoded("a b+c/&=?*-._~é:"),
            "a+b%2Bc%2F%26%3D%3F*-._%7E%C3%A9%3A"
        );
    }

    #[test]
    fn decoding_follows_url_decoder() {
        assert_eq!(form_decoded("a+b%41%c3%a9%ff"), "a bAé\u{FFFD}");
    }
}
