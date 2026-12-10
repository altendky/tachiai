//! Which sign-in profile an ABEMA approval browser uses (#1467), which
//! approval slot it runs in (#1483), and the document that records each
//! instance's own profile.
//!
//! Where the host's browser supports several profiles, each ABEMA instance
//! signs in within its own profile, named [`abema_approval_profile_name`].
//! Instances that signed in before the host had per-instance profiles keep
//! the shared profile (where their login is remembered) until their next
//! interactive sign-in, which moves them to their own. Browser data is never
//! copied between profiles. Where the browser has a single profile, every
//! instance uses the shared one.
//!
//! Android runs approval browsers in a fixed number of approval processes,
//! the slots, so renewals of instances in different slots run at the same
//! time: a WebView's route (its proxy override) is process-wide, so one
//! process holds one browser. A WebView profile lives inside one process's
//! data directory and cannot move to another, so each instance's own profile
//! stays in the slot where its first interactive sign-in created it, its
//! home. Slot 0 is the original approval process (data directory
//! `app_webview_abema-provider-approval`) and holds the shared profile, so
//! every instance that has not moved, and every instance on a browser
//! without profiles, uses slot 0. A sign-in that moves an instance picks the
//! slot that is home to the fewest instances. Renewals in one slot take
//! turns: the slot is the renewal readiness key
//! ([`abema_approval_slot_key`]).
//!
//! The record is Java's `DataOutputStream`: a version and an entry count
//! (big-endian `int`s), then each entry: the instance (`writeUTF`: a
//! big-endian `unsigned short` byte length and the text) and, from version
//! 2, its home slot (a big-endian `int`). Version 1 (#1467) had one
//! approval process and names no slot: each of its entries is at home in
//! slot 0. An empty document is the state before the record existed: no
//! instance has moved.

use crate::export;

/// The version written.
const VERSION: i32 = 2;
/// The version before slots (#1467), still read.
const VERSION_ONE_PROCESS: i32 = 1;
/// Instances a document may hold: one per provider instance (the model's
/// `MAX_PROVIDER_INSTANCES`).
const MAX_INSTANCES: i32 = 16;
/// The most slots a host may declare.
const MAX_SLOTS: u32 = 8;
/// A document's byte limit: a header and sixteen instances with their slots.
const MAX_BYTES: usize = 8 + MAX_INSTANCES as usize * (2 + 36 + 4);
/// The prefix of an instance's own profile name.
const PROFILE_PREFIX: &str = "abema-";

/// An instance that has its own profile, and the slot holding it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaApprovalHome {
    pub instance: String,
    pub slot: u32,
}

/// Which profile one approval browser uses, and where it runs.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaApprovalProfileChoice {
    /// The instance's own profile; otherwise the shared profile.
    pub own: bool,
    /// A sign-in that succeeds in this browser records the instance as moved
    /// to its own profile in `slot`, so its later renewals use it too.
    pub moves: bool,
    /// The approval slot the browser runs in.
    pub slot: u32,
}

/// What deleting an ABEMA instance does to the approval profiles.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaApprovalProfileRemoval {
    /// The deleted instance's own profile, deleted once no browser uses it.
    /// Always named: an interactive sign-in that did not finish may have
    /// created it without moving the instance.
    pub delete_profile: String,
    /// The slots to delete it from: every slot, since an unfinished sign-in
    /// may have created it in a slot that is not its home.
    pub delete_slots: Vec<u32>,
    /// Clear the shared profile before its next interactive sign-in: no
    /// remaining instance uses it.
    pub reset_shared: bool,
    /// The record afterwards: the remaining instances' homes, in their
    /// recorded order.
    pub homes: Vec<AbemaApprovalHome>,
}

/// Why a profile record was refused. It never carries the input.
#[export(error)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaApprovalProfilesError {
    /// Over the byte limit, of another version, truncated or followed by
    /// more bytes, with too many entries, an entry that is not a canonical
    /// instance identity, a repeated entry, or a slot past the limit.
    Invalid,
}

/// The name of `instance`'s own approval profile.
#[export]
pub fn abema_approval_profile_name(instance: String) -> String {
    format!("{PROFILE_PREFIX}{instance}")
}

/// The renewal readiness key of an approval slot: renewals with the same key
/// take turns, as one slot holds one browser at a time.
#[export]
pub fn abema_approval_slot_key(slot: u32) -> String {
    format!("slot-{slot}")
}

/// The home of `instance` among `homes`, if it is one of the `slots` the
/// host declares. A home past them (a host that declares fewer slots than
/// the one that recorded it) is no home: the instance moves again.
fn home(instance: &str, homes: &[AbemaApprovalHome], slots: u32) -> Option<u32> {
    homes
        .iter()
        .find(|home| home.instance == instance)
        .map(|home| home.slot)
        .filter(|slot| *slot < slots)
}

/// The profile and slot of an approval browser for `instance`.
/// `supported`: the browser has per-instance profiles. `interactive`: a
/// sign-in the user started, not an automatic renewal. `homes`: the record.
/// `slots`: how many approval slots the host declares (at least one).
///
/// Without per-instance profiles every instance uses the shared profile in
/// slot 0. An interactive sign-in always uses the instance's own profile:
/// in its home, or, for an instance that has no home, in the slot home to
/// the fewest instances (the lowest such slot), and a successful one
/// records that home. A renewal uses the instance's own profile, in its
/// home, only once it has one, so a login remembered in the shared profile
/// keeps renewing.
#[export]
pub fn abema_approval_profile(
    supported: bool,
    interactive: bool,
    instance: String,
    homes: Vec<AbemaApprovalHome>,
    slots: u32,
) -> AbemaApprovalProfileChoice {
    let slots = slots.clamp(1, MAX_SLOTS);
    let found = home(&instance, &homes, slots);
    let own = supported && (interactive || found.is_some());
    let moves = own && found.is_none();
    let slot = match found {
        Some(slot) if own => slot,
        _ if moves => (0..slots)
            .min_by_key(|slot| {
                homes
                    .iter()
                    .filter(|home| home.instance != instance && home.slot == *slot)
                    .count()
            })
            .unwrap_or(0),
        _ => 0,
    };
    AbemaApprovalProfileChoice { own, moves, slot }
}

/// Deleting `instance`, with `homes` the record, `remaining` the ABEMA
/// instances left and `slots` the host's slot count. The shared profile is
/// cleared once no remaining instance uses it: none remains, or, with
/// per-instance profiles (`supported`), every remaining instance has a home.
#[export]
pub fn abema_approval_profile_removal(
    instance: String,
    supported: bool,
    homes: Vec<AbemaApprovalHome>,
    remaining: Vec<String>,
    slots: u32,
) -> AbemaApprovalProfileRemoval {
    let slots = slots.clamp(1, MAX_SLOTS);
    let reset_shared = remaining
        .iter()
        .all(|other| supported && home(other, &homes, slots).is_some());
    let mut kept: Vec<AbemaApprovalHome> = Vec::new();
    for value in homes {
        if value.instance != instance
            && remaining.contains(&value.instance)
            && !kept.iter().any(|home| home.instance == value.instance)
        {
            kept.push(value);
        }
    }
    AbemaApprovalProfileRemoval {
        delete_profile: abema_approval_profile_name(instance),
        delete_slots: (0..slots).collect(),
        reset_shared,
        homes: kept,
    }
}

/// The record for `homes`, in order, at the current version. Refused: more
/// entries than the limit, an entry that is not a canonical instance
/// identity, a repeated entry or a slot past the limit; what is written
/// always reads back.
#[export]
pub fn abema_approval_profiles_encode(
    homes: Vec<AbemaApprovalHome>,
) -> Result<Vec<u8>, AbemaApprovalProfilesError> {
    if !entries_valid(&homes) {
        return Err(AbemaApprovalProfilesError::Invalid);
    }
    let mut out = Vec::with_capacity(8 + homes.len() * 42);
    out.extend_from_slice(&VERSION.to_be_bytes());
    out.extend_from_slice(&(homes.len() as i32).to_be_bytes());
    for home in &homes {
        out.extend_from_slice(&(home.instance.len() as u16).to_be_bytes());
        out.extend_from_slice(home.instance.as_bytes());
        out.extend_from_slice(&(home.slot as i32).to_be_bytes());
    }
    Ok(out)
}

/// The homes a record holds, in order. An empty document (none written
/// yet) holds none; a version 1 document's instances are at home in slot 0.
#[export]
pub fn abema_approval_profiles_decode(
    document: Vec<u8>,
) -> Result<Vec<AbemaApprovalHome>, AbemaApprovalProfilesError> {
    if document.is_empty() {
        return Ok(Vec::new());
    }
    decode(&document).ok_or(AbemaApprovalProfilesError::Invalid)
}

fn decode(document: &[u8]) -> Option<Vec<AbemaApprovalHome>> {
    if document.len() > MAX_BYTES {
        return None;
    }
    let (version, rest) = document.split_first_chunk::<4>()?;
    let slotted = match i32::from_be_bytes(*version) {
        VERSION => true,
        VERSION_ONE_PROCESS => false,
        _ => return None,
    };
    let (count, mut rest) = rest.split_first_chunk::<4>()?;
    let count = i32::from_be_bytes(*count);
    if !(0..=MAX_INSTANCES).contains(&count) {
        return None;
    }
    let mut homes = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let (length, tail) = rest.split_first_chunk::<2>()?;
        let length = usize::from(u16::from_be_bytes(*length));
        let text = tail.get(..length)?;
        rest = &tail[length..];
        let slot = if slotted {
            let (slot, tail) = rest.split_first_chunk::<4>()?;
            rest = tail;
            u32::try_from(i32::from_be_bytes(*slot)).ok()?
        } else {
            0
        };
        homes.push(AbemaApprovalHome {
            instance: std::str::from_utf8(text).ok()?.to_owned(),
            slot,
        });
    }
    (rest.is_empty() && entries_valid(&homes)).then_some(homes)
}

fn entries_valid(homes: &[AbemaApprovalHome]) -> bool {
    homes.len() <= MAX_INSTANCES as usize
        && homes
            .iter()
            .all(|home| canonical_uuid(&home.instance) && home.slot < MAX_SLOTS)
        && homes.iter().enumerate().all(|(index, value)| {
            !homes[..index]
                .iter()
                .any(|home| home.instance == value.instance)
        })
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

    fn at(instance: &str, slot: u32) -> AbemaApprovalHome {
        AbemaApprovalHome {
            instance: instance.to_owned(),
            slot,
        }
    }

    #[test]
    fn a_written_document_reads_back() {
        let homes = vec![at(A, 2), at(B, 0)];
        let document = abema_approval_profiles_encode(homes.clone()).unwrap();
        assert_eq!(abema_approval_profiles_decode(document), Ok(homes));
    }

    #[test]
    fn the_largest_document_fits_the_limit() {
        let homes: Vec<AbemaApprovalHome> = (0..MAX_INSTANCES)
            .map(|index| {
                at(
                    &format!("00000000-0000-4000-8000-{index:012}"),
                    MAX_SLOTS - 1,
                )
            })
            .collect();
        let document = abema_approval_profiles_encode(homes).unwrap();
        assert_eq!(document.len(), MAX_BYTES);
    }

    #[test]
    fn a_moving_sign_in_never_counts_its_own_stale_home() {
        // A home past the declared slots is no home, and not counted.
        let choice = abema_approval_profile(true, true, A.to_owned(), vec![at(A, 5), at(B, 0)], 2);
        assert_eq!(
            choice,
            AbemaApprovalProfileChoice {
                own: true,
                moves: true,
                slot: 1
            }
        );
    }
}
