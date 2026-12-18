//! A broadcast slot's Premium and Chase authority on Android's native path
//! (#1374): the receipt a saved account's candidate becomes for one run,
//! and the source mode a slot run selects once. Android's
//! `AbemaSlotAuthorityReceipt.kt`, `AbemaSlotChaseAdmission.kt` and
//! `AbemaSlotLinearAdmission.kt` held these rules; the host keeps the scope
//! identity, the clocks and the lock.
//!
//! A run's whole authority from its account (#1813) composes these rules
//! as Android's `CachedPrototypeAbemaSession` does: what the account's fresh
//! subscription profile publishes, what its source binding selects, and
//! what each later check finds.

use super::{AbemaBootstrapSlotAccount, AbemaChaseField, AbemaSubscriptionProfile};
use crate::{AbemaAccountFailure, AbemaBootstrapRefusal, export};

/// JavaScript's largest safe integer: the latest expiry a receipt holds.
const MAX_SAFE_MS: i64 = 9_007_199_254_740_991;

/// One run's authority receipt: its expiry and playback deadline, the
/// latest wall and elapsed clocks it has seen, and whether it was refused.
/// RAM only; a refusal is permanent.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaSlotReceipt {
    pub expires_at_ms: i64,
    pub playback_deadline: i64,
    pub minimum_wall: i64,
    pub minimum_elapsed: i64,
    pub refused: bool,
}

/// The run a receipt belongs to: its number (positive), the wall
/// (positive) and elapsed clocks it began at, and its readiness and playback
/// deadlines on the elapsed clock.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaSlotReceiptRun {
    pub run: i64,
    pub began_wall: i64,
    pub began_elapsed: i64,
    pub readiness_deadline: i64,
    pub playback_deadline: i64,
}

/// The receipt a candidate expiry becomes when it is published for `run` at
/// `wall` and `elapsed`: only before the readiness deadline, which is within
/// the playback deadline, with clocks that have not gone back, and for an
/// expiry after `wall` and at most JavaScript's largest safe integer.
/// `None` grants no authority.
#[export]
pub fn abema_slot_receipt(
    run: AbemaSlotReceiptRun,
    expires_at_ms: i64,
    wall: i64,
    elapsed: i64,
) -> Option<AbemaSlotReceipt> {
    let AbemaSlotReceiptRun {
        run,
        began_wall,
        began_elapsed,
        readiness_deadline,
        playback_deadline,
    } = run;
    let publishable = began_wall > 0
        && began_elapsed >= 0
        && run > 0
        && readiness_deadline > began_elapsed
        && readiness_deadline <= playback_deadline
        && wall >= began_wall
        && elapsed >= began_elapsed
        && elapsed < readiness_deadline
        && expires_at_ms > wall
        && expires_at_ms <= MAX_SAFE_MS;
    if !publishable {
        return None;
    }
    let receipt = AbemaSlotReceipt {
        expires_at_ms,
        playback_deadline,
        minimum_wall: began_wall,
        minimum_elapsed: began_elapsed,
        refused: false,
    };
    let check = abema_slot_receipt_check(receipt, true, wall, elapsed);
    check.current.then_some(check.receipt)
}

/// A receipt's check and the receipt after it.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaSlotReceiptCheck {
    pub current: bool,
    pub receipt: AbemaSlotReceipt,
}

/// Whether `receipt` still grants authority at `wall` and `elapsed` for the
/// run's own scope (`same_scope`): not refused, neither clock behind the
/// latest seen, before its expiry and its playback deadline. A failed check
/// refuses the receipt for good; the latest clocks advance either way.
#[export]
pub fn abema_slot_receipt_check(
    receipt: AbemaSlotReceipt,
    same_scope: bool,
    wall: i64,
    elapsed: i64,
) -> AbemaSlotReceiptCheck {
    let current = !receipt.refused
        && same_scope
        && wall >= receipt.minimum_wall
        && elapsed >= receipt.minimum_elapsed
        && wall < receipt.expires_at_ms
        && elapsed < receipt.playback_deadline;
    AbemaSlotReceiptCheck {
        current,
        receipt: AbemaSlotReceipt {
            refused: receipt.refused || !current,
            minimum_wall: receipt.minimum_wall.max(wall),
            minimum_elapsed: receipt.minimum_elapsed.max(elapsed),
            ..receipt
        },
    }
}

/// A slot run's source mode: unselected, an ordinary catch-up or live
/// source, Chase, a continuous run's live channel, or refused for good.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaSlotMode {
    Unselected,
    Ordinary,
    Chase,
    Linear,
    Refused,
}

/// The mode after the run's source binding selects `selected`: refused when
/// already refused, when it differs from an earlier selection, or for
/// `Linear` when the run is not `continuous`. `Unselected` and `Refused`
/// are not selections and refuse.
#[export]
pub fn abema_slot_mode_select(
    mode: AbemaSlotMode,
    selected: AbemaSlotMode,
    continuous: bool,
) -> AbemaSlotMode {
    let selection = matches!(
        selected,
        AbemaSlotMode::Ordinary | AbemaSlotMode::Chase | AbemaSlotMode::Linear
    );
    let refused = !selection
        || mode == AbemaSlotMode::Refused
        || selected == AbemaSlotMode::Linear && !continuous
        || mode != AbemaSlotMode::Unselected && mode != selected;
    if refused {
        AbemaSlotMode::Refused
    } else {
        selected
    }
}

/// The Chase mode after its candidate is checked: Chase refuses for good
/// once its candidate is no longer current; other modes do not depend on
/// it.
#[export]
pub fn abema_slot_chase_current(mode: AbemaSlotMode, candidate_current: bool) -> AbemaSlotMode {
    if mode == AbemaSlotMode::Chase && !candidate_current {
        AbemaSlotMode::Refused
    } else {
        mode
    }
}

/// Whether a run in `mode` still depends on its unused Premium candidate:
/// an ended or default source does, unless the run is `continuous` and has
/// not selected yet, or plays its live channel.
#[export]
pub fn abema_slot_needs_premium(mode: AbemaSlotMode, continuous: bool) -> bool {
    !(mode == AbemaSlotMode::Linear || continuous && mode == AbemaSlotMode::Unselected)
}

/// The mode after the Premium check of [`abema_slot_needs_premium`]: refused
/// for good without a current candidate.
#[export]
pub fn abema_slot_premium_current(mode: AbemaSlotMode, premium_current: bool) -> AbemaSlotMode {
    if premium_current {
        mode
    } else {
        AbemaSlotMode::Refused
    }
}

/// A broadcast slot run's authority from its saved account (#1813): the
/// Premium and Chase receipts its subscription profile published, the
/// source mode its binding selected, and whether the run is continuous
/// (an airing slot plays its live channel). RAM only.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaSlotAuthority {
    pub premium: Option<AbemaSlotReceipt>,
    pub chase: Option<AbemaSlotReceipt>,
    pub mode: AbemaSlotMode,
    pub continuous: bool,
}

/// What a saved account's fresh subscription profile gives one slot run.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum AbemaSlotAccountStart {
    /// The account cannot play the slot: the feed fails with `failure`.
    Failed { failure: AbemaAccountFailure },
    /// The run's authority, and what the slot's read is given
    /// ([`crate::abema_bootstrap_slot`]): the published receipts' expiries
    /// and, with a Chase receipt, its authority IDs.
    Granted {
        authority: AbemaSlotAuthority,
        account: AbemaBootstrapSlotAccount,
    },
}

/// A slot run's authority from the account's subscription `profile`
/// (`None`: the profile was refused or inconclusive) and its Chase
/// authority IDs (parallel to the profile's Chase expiries), published for
/// `run` at `wall` and `elapsed` by [`abema_slot_receipt`], as Android's
/// account step does for a slot:
///
/// - No profile, or IDs that do not match its Chase claims: not verified.
/// - A Premium subscription publishes its expiry. A receipt that cannot be
///   published grants no Premium; outside a continuous run it fails the
///   feed as expired.
/// - A verified Chase field publishes its claims' earliest expiry, with
///   their distinct IDs in claim order. One that cannot be published
///   grants no Chase; an unused Chase never fails the feed.
///
/// The mode starts unselected.
#[export]
pub fn abema_slot_account_start(
    profile: Option<AbemaSubscriptionProfile>,
    chase_ids: Vec<String>,
    run: AbemaSlotReceiptRun,
    continuous: bool,
    wall: i64,
    elapsed: i64,
) -> AbemaSlotAccountStart {
    let failed = |failure| AbemaSlotAccountStart::Failed { failure };
    let Some(profile) = profile else {
        return failed(AbemaAccountFailure::NotVerified);
    };
    if chase_ids.len() != profile.chase_expires_at_ms.len() {
        return failed(AbemaAccountFailure::NotVerified);
    }
    let premium = match profile.premium_expires_at_ms {
        None => None,
        Some(expiry) => {
            let receipt = abema_slot_receipt(run, expiry, wall, elapsed);
            if receipt.is_none() && !continuous {
                return failed(AbemaAccountFailure::Expired);
            }
            receipt
        }
    };
    let chase = if profile.chase == AbemaChaseField::Verified {
        profile
            .chase_expires_at_ms
            .iter()
            .copied()
            .min()
            .and_then(|expiry| abema_slot_receipt(run, expiry, wall, elapsed))
    } else {
        None
    };
    let mut ids: Vec<String> = Vec::new();
    if chase.is_some() {
        for id in chase_ids {
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
    }
    AbemaSlotAccountStart::Granted {
        authority: AbemaSlotAuthority {
            premium,
            chase,
            mode: AbemaSlotMode::Unselected,
            continuous,
        },
        account: AbemaBootstrapSlotAccount {
            premium_expires_at_ms: premium.map(|receipt| receipt.expires_at_ms),
            chase_expires_at_ms: chase.map(|receipt| receipt.expires_at_ms),
            chase_authority_ids: ids,
        },
    }
}

/// An authority's check, and the authority after it: `refusal` names the
/// first check that failed, or is `None` while it still grants the run.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaSlotAuthorityCheck {
    pub authority: AbemaSlotAuthority,
    pub refusal: Option<AbemaBootstrapRefusal>,
}

/// Whether `authority` still grants its run at `wall` and `elapsed`, for
/// the run's own scope (`same_scope`), in the core's held-account order
/// ([`crate::abema_admission_checks`]): Premium, then Chase. Premium fails
/// for a refused mode, and for one that needs it
/// ([`abema_slot_needs_premium`]) when its receipt is no longer current
/// (no receipt needs none: Free playback). Chase fails for a Chase source
/// without a current Chase receipt. A receipt is checked only while the
/// run depends on it ([`abema_slot_receipt_check`]); a failure refuses the
/// mode for good.
#[export]
pub fn abema_slot_authority_check(
    authority: AbemaSlotAuthority,
    same_scope: bool,
    wall: i64,
    elapsed: i64,
) -> AbemaSlotAuthorityCheck {
    let mut next = authority;
    let refused = |authority: AbemaSlotAuthority, refusal| AbemaSlotAuthorityCheck {
        authority,
        refusal: Some(refusal),
    };
    if next.mode == AbemaSlotMode::Refused {
        return refused(next, AbemaBootstrapRefusal::Premium);
    }
    if abema_slot_needs_premium(next.mode, next.continuous) {
        let current = match next.premium {
            None => true,
            Some(receipt) => {
                let check = abema_slot_receipt_check(receipt, same_scope, wall, elapsed);
                next.premium = Some(check.receipt);
                check.current
            }
        };
        next.mode = abema_slot_premium_current(next.mode, current);
        if next.mode == AbemaSlotMode::Refused {
            return refused(next, AbemaBootstrapRefusal::Premium);
        }
    }
    if next.mode == AbemaSlotMode::Chase {
        let current = next.chase.is_some_and(|receipt| {
            let check = abema_slot_receipt_check(receipt, same_scope, wall, elapsed);
            next.chase = Some(check.receipt);
            check.current
        });
        next.mode = abema_slot_chase_current(next.mode, current);
        if next.mode == AbemaSlotMode::Refused {
            return refused(next, AbemaBootstrapRefusal::Chase);
        }
    }
    AbemaSlotAuthorityCheck {
        authority: next,
        refusal: None,
    }
}

/// The run's source binding selects `selected` (`Ordinary` for a catch-up,
/// `Chase`, or `Linear` for an airing slot's live channel) by
/// [`abema_slot_mode_select`], then is checked as
/// [`abema_slot_authority_check`]. Any refusal is the account's
/// (`Account`): the slot's account requirement, as Android's source
/// binding refuses it, and the mode is refused for good.
#[export]
pub fn abema_slot_authority_select(
    authority: AbemaSlotAuthority,
    selected: AbemaSlotMode,
    same_scope: bool,
    wall: i64,
    elapsed: i64,
) -> AbemaSlotAuthorityCheck {
    let mode = abema_slot_mode_select(authority.mode, selected, authority.continuous);
    let check = abema_slot_authority_check(
        AbemaSlotAuthority { mode, ..authority },
        same_scope,
        wall,
        elapsed,
    );
    match check.refusal {
        None => check,
        Some(_) => AbemaSlotAuthorityCheck {
            authority: AbemaSlotAuthority {
                mode: AbemaSlotMode::Refused,
                ..check.authority
            },
            refusal: Some(AbemaBootstrapRefusal::Account),
        },
    }
}

/// Until when a slot run's selected source may play (Android's page
/// `playbackAvailability`): the earliest of the source's own window, the
/// Premium receipt's expiry for a source that needs it
/// ([`abema_slot_needs_premium`]), and the Chase receipt's for a Chase
/// source.
#[export]
pub fn abema_slot_available_until(authority: AbemaSlotAuthority, source_expires_at_ms: i64) -> i64 {
    let premium = authority
        .premium
        .filter(|_| abema_slot_needs_premium(authority.mode, authority.continuous))
        .map(|receipt| receipt.expires_at_ms);
    let chase = authority
        .chase
        .filter(|_| authority.mode == AbemaSlotMode::Chase)
        .map(|receipt| receipt.expires_at_ms);
    [Some(source_expires_at_ms), premium, chase]
        .into_iter()
        .flatten()
        .min()
        .unwrap_or(source_expires_at_ms)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_refused_receipt_stays_refused() {
        let receipt = abema_slot_receipt(
            AbemaSlotReceiptRun {
                run: 1,
                began_wall: 1_000,
                began_elapsed: 10,
                readiness_deadline: 100,
                playback_deadline: 200,
            },
            2_000,
            1_000,
            10,
        )
        .unwrap();
        let late = abema_slot_receipt_check(receipt, true, 2_000, 20);
        assert!(!late.current);
        assert!(!abema_slot_receipt_check(late.receipt, true, 1_500, 20).current);
    }
}
