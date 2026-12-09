//! Public-link parsing for ABEMA and Twitch.
//!
//! Both parsers follow Android with decision Q2: the raw input is 1..=2048
//! UTF-16 units; Unicode `White_Space` (including tab, carriage return and
//! line feed) is trimmed from both ends first, and any control (Cc) or BMP
//! format (Cf) character left after trimming is refused; the scheme is
//! `https` in any letter case. Authority and path checks emulate the parts of
//! `java.net.URI` Android relies on: an empty or bare port (`:`), a port with
//! leading zeros (`:0443`), and refusing any userinfo (even empty) and any
//! query or fragment (even a bare `?` or `#`).

pub mod abema;
pub mod twitch;

use crate::export;
use crate::limits::MAX_LINK_INPUT;
use crate::resource::Resource;
use crate::text::{is_forbidden, utf16_len};

/// Why a public link was refused. Value-free: the input is never repeated.
#[export(error)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LinkError {
    InvalidInput,
}

/// A recognized public link: its resource and Tachiai's own title before
/// provider metadata. Availability is unknown until metadata is fetched.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublicLinkEntry {
    pub resource: Resource,
    pub title: String,
}

/// The length check, trim and character check shared by both parsers.
pub(crate) fn prepare(input: &str) -> Result<&str, LinkError> {
    let length = utf16_len(input);
    if length == 0 || length > MAX_LINK_INPUT as usize {
        return Err(LinkError::InvalidInput);
    }
    let value = input.trim();
    if value.chars().any(is_forbidden) {
        return Err(LinkError::InvalidInput);
    }
    Ok(value)
}

/// What the Add-by-link field submits (Android's `StreamManagementController`):
/// the input trimmed of white space, or `None` when it is empty after trimming,
/// longer than 2048 UTF-16 units, or holds a control (Cc) or BMP format (Cf)
/// character anywhere, surrounding white space included.
#[export]
pub fn link_input(input: String) -> Option<String> {
    let length = utf16_len(&input);
    if length == 0 || length > MAX_LINK_INPUT as usize || input.chars().any(is_forbidden) {
        return None;
    }
    let value = input.trim();
    (!value.is_empty()).then(|| value.to_owned())
}

/// A hierarchical `https` URI's host and raw path, as `java.net.URI` reads
/// them, or `None` when the URI has a different scheme, any userinfo, query
/// or fragment, a port other than absent, empty or 443, or no host.
///
/// The host is returned as written; callers compare it ignoring ASCII case.
/// The path is not validated here: callers match it against their forms,
/// which admit only characters `java.net.URI` accepts.
pub(crate) fn https_parts(value: &str) -> Option<(&str, &str)> {
    let bytes = value.as_bytes();
    if bytes.len() < 8 || !bytes[..5].eq_ignore_ascii_case(b"https") || &bytes[5..8] != b"://" {
        return None;
    }
    let rest = &value[8..];
    // Any `?` or `#` gives a (possibly empty) query or fragment.
    if rest.contains(['?', '#']) {
        return None;
    }
    let authority_end = rest.find('/').unwrap_or(rest.len());
    let (authority, path) = rest.split_at(authority_end);
    // Userinfo, even empty, or a registry-based authority.
    if authority.contains('@') {
        return None;
    }
    let (host, port) = match authority.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (authority, None),
    };
    match port {
        None | Some("") => {}
        Some(port) => {
            // Digits only, parsed as a Java int: anything else is not a
            // server authority, so the URI has no host.
            if !port.bytes().all(|byte| byte.is_ascii_digit()) {
                return None;
            }
            if port.parse::<i32>().ok()? != 443 {
                return None;
            }
        }
    }
    if host.is_empty() {
        return None;
    }
    Some((host, path))
}
