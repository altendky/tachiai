//! A broadcast slot's Premium and Chase authority on Android's native path
//! (#1374): the receipt a saved account's candidate becomes for one run,
//! and the source mode a slot run selects once. Android's
//! `AbemaSlotAuthorityReceipt.kt`, `AbemaSlotChaseAdmission.kt` and
//! `AbemaSlotLinearAdmission.kt` held these rules; the host keeps the scope
//! identity, the clocks and the lock.

use crate::export;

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
