//! Which sign-in profile an ABEMA approval browser uses (#1467), and the
//! document that records which instances have their own.
//!
//! Where the host's browser supports several profiles, each ABEMA instance
//! signs in within its own profile, named [`abema_approval_profile_name`].
//! Instances that signed in before the host had per-instance profiles keep
//! the shared profile (where their login is remembered) until their next
//! interactive sign-in, which moves them to their own. Browser data is never
//! copied between profiles. Where the browser has a single profile, every
//! instance uses the shared one.
//!
//! The moved-instances document is Java's `DataOutputStream`: a version and
//! an entry count (big-endian `int`s), then each instance (`writeUTF`: a
//! big-endian `unsigned short` byte length and the text). An empty document
//! is the state before this record existed: no instance has moved.
//!
//! A WebView profile lives inside one process's WebView data directory and
//! cannot move to another. Android has one approval process, so every
//! profile, the shared one and each instance's own, lives in its data
//! directory (`app_webview_abema-provider-approval`). Version 1 names no
//! process: a later version that assigns instances to several approval
//! processes (#1483) reads version 1 as every moved instance in that one.

use crate::export;

/// The version written.
const VERSION: i32 = 1;
/// Instances a document may hold: one per provider instance (the model's
/// `MAX_PROVIDER_INSTANCES`).
const MAX_INSTANCES: i32 = 16;
/// A document's byte limit: a header and sixteen instances.
const MAX_BYTES: usize = 8 + MAX_INSTANCES as usize * (2 + 36);
/// The prefix of an instance's own profile name.
const PROFILE_PREFIX: &str = "abema-";

/// Which profile one approval browser uses.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaApprovalProfileChoice {
    /// The instance's own profile; otherwise the shared profile.
    pub own: bool,
    /// A sign-in that succeeds in this browser records the instance as moved
    /// to its own profile, so its later renewals use it too.
    pub moves: bool,
}

/// What deleting an ABEMA instance does to the approval profiles.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaApprovalProfileRemoval {
    /// The deleted instance's own profile, deleted once no browser uses it.
    /// Always named: an interactive sign-in that did not finish may have
    /// created it without moving the instance.
    pub delete_profile: String,
    /// Clear the shared profile before its next interactive sign-in: no
    /// remaining instance uses it.
    pub reset_shared: bool,
    /// The moved-instances record afterwards: the remaining moved instances,
    /// in their recorded order.
    pub moved: Vec<String>,
}

/// Why a moved-instances document was refused. It never carries the input.
#[export(error)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaApprovalProfilesError {
    /// Over the byte limit, of another version, truncated or followed by
    /// more bytes, with too many entries, an entry that is not a canonical
    /// instance identity, or a repeated entry.
    Invalid,
}

/// The name of `instance`'s own approval profile.
#[export]
pub fn abema_approval_profile_name(instance: String) -> String {
    format!("{PROFILE_PREFIX}{instance}")
}

/// The profile an approval browser for one instance uses. `supported`: the
/// browser has per-instance profiles. `interactive`: a sign-in the user
/// started, not an automatic renewal. `moved`: the instance is recorded as
/// having its own profile.
///
/// Without per-instance profiles every instance uses the shared profile. An
/// interactive sign-in always uses the instance's own, and a successful one
/// moves an instance that had not moved. A renewal uses the instance's own
/// profile only once it has moved, so a login remembered in the shared
/// profile keeps renewing.
#[export]
pub fn abema_approval_profile(
    supported: bool,
    interactive: bool,
    moved: bool,
) -> AbemaApprovalProfileChoice {
    let own = supported && (interactive || moved);
    AbemaApprovalProfileChoice {
        own,
        moves: own && !moved,
    }
}

/// Deleting `instance`, with `moved` the recorded moved instances and
/// `remaining` the ABEMA instances left. The shared profile is cleared once
/// no remaining instance uses it: none remains, or, with per-instance
/// profiles (`supported`), every remaining instance has moved.
#[export]
pub fn abema_approval_profile_removal(
    instance: String,
    supported: bool,
    moved: Vec<String>,
    remaining: Vec<String>,
) -> AbemaApprovalProfileRemoval {
    let reset_shared = remaining
        .iter()
        .all(|other| supported && moved.contains(other));
    let mut kept: Vec<String> = Vec::new();
    for value in moved {
        if value != instance && remaining.contains(&value) && !kept.contains(&value) {
            kept.push(value);
        }
    }
    AbemaApprovalProfileRemoval {
        delete_profile: abema_approval_profile_name(instance),
        reset_shared,
        moved: kept,
    }
}

/// The moved-instances document for `moved`, in order. Refused: more
/// entries than the limit, an entry that is not a canonical instance
/// identity, or a repeated entry; what is written always reads back.
#[export]
pub fn abema_approval_profiles_encode(
    moved: Vec<String>,
) -> Result<Vec<u8>, AbemaApprovalProfilesError> {
    if !entries_valid(&moved) {
        return Err(AbemaApprovalProfilesError::Invalid);
    }
    let mut out = Vec::with_capacity(8 + moved.len() * 38);
    out.extend_from_slice(&VERSION.to_be_bytes());
    out.extend_from_slice(&(moved.len() as i32).to_be_bytes());
    for instance in &moved {
        out.extend_from_slice(&(instance.len() as u16).to_be_bytes());
        out.extend_from_slice(instance.as_bytes());
    }
    Ok(out)
}

/// The moved instances a document records, in order. An empty document
/// (none written yet) records none.
#[export]
pub fn abema_approval_profiles_decode(
    document: Vec<u8>,
) -> Result<Vec<String>, AbemaApprovalProfilesError> {
    if document.is_empty() {
        return Ok(Vec::new());
    }
    decode(&document).ok_or(AbemaApprovalProfilesError::Invalid)
}

fn decode(document: &[u8]) -> Option<Vec<String>> {
    if document.len() > MAX_BYTES {
        return None;
    }
    let (version, rest) = document.split_first_chunk::<4>()?;
    if i32::from_be_bytes(*version) != VERSION {
        return None;
    }
    let (count, mut rest) = rest.split_first_chunk::<4>()?;
    let count = i32::from_be_bytes(*count);
    if !(0..=MAX_INSTANCES).contains(&count) {
        return None;
    }
    let mut moved = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let (length, tail) = rest.split_first_chunk::<2>()?;
        let length = usize::from(u16::from_be_bytes(*length));
        let text = tail.get(..length)?;
        rest = &tail[length..];
        moved.push(std::str::from_utf8(text).ok()?.to_owned());
    }
    (rest.is_empty() && entries_valid(&moved)).then_some(moved)
}

fn entries_valid(moved: &[String]) -> bool {
    moved.len() <= MAX_INSTANCES as usize
        && moved.iter().all(|value| canonical_uuid(value))
        && moved
            .iter()
            .enumerate()
            .all(|(index, value)| !moved[..index].contains(value))
}

/// Whether `value` is a canonical (lowercase, hyphenated) UUID, as Android's
/// `validProviderInstanceId`.
fn canonical_uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte),
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "0b5f9d0e-7a3c-4d5e-8f6a-1b2c3d4e5f60";
    const B: &str = "00000000-0000-4000-8000-000000000002";

    #[test]
    fn a_written_document_reads_back() {
        let moved = vec![A.to_owned(), B.to_owned()];
        let document = abema_approval_profiles_encode(moved.clone()).unwrap();
        assert_eq!(abema_approval_profiles_decode(document), Ok(moved));
    }

    #[test]
    fn the_largest_document_fits_the_limit() {
        let moved: Vec<String> = (0..MAX_INSTANCES)
            .map(|index| format!("00000000-0000-4000-8000-{index:012}"))
            .collect();
        let document = abema_approval_profiles_encode(moved).unwrap();
        assert_eq!(document.len(), MAX_BYTES);
    }
}
