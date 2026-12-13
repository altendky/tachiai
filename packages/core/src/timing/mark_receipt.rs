//! Mark's alignment transaction (#1377, Android's `NativePairViewer.markEvent`
//! and `reconcileMarkAlignment`): the second mark's request is tied to the
//! timing settlement it must produce, and the marks clear only when that
//! settlement is observed, or at once when no movement is needed.

use super::SeekOutcome;
use crate::export;

/// A settled timing transaction of a pair: its revision, counting from 1,
/// and the relative movement it applied (A relative to B, positive: A later).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TimingSettlement {
    pub revision: i64,
    pub delta_ms: i64,
}

/// The settlement a pair records as a timing transaction of `delta_ms`
/// settles after `last`; `None`, recording nothing, past the last revision.
#[export]
pub fn timing_settlement(
    last: Option<TimingSettlement>,
    delta_ms: i64,
) -> Option<TimingSettlement> {
    let revision = last.map_or(0, |last| last.revision).checked_add(1)?;
    Some(TimingSettlement { revision, delta_ms })
}

/// The settlement a Mark alignment waits for: the pair's next revision with
/// the requested movement.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MarkReceipt {
    pub revision: i64,
    pub delta_ms: i64,
}

/// The receipt for a Mark alignment of `adjustment_ms` after the pair's
/// `last` settlement; `None` without an adjustment or past the last revision.
#[export]
pub fn mark_receipt(
    last: Option<TimingSettlement>,
    adjustment_ms: Option<i64>,
) -> Option<MarkReceipt> {
    let TimingSettlement { revision, delta_ms } = timing_settlement(last, adjustment_ms?)?;
    Some(MarkReceipt { revision, delta_ms })
}

/// What a dispatched Mark alignment does next.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MarkDispatch {
    /// No gap and nothing moved: the marks clear (`NotNeededCleared`).
    Cleared,
    /// A requested movement: wait for its settlement.
    Await,
    /// Refused: the marks stay, and no settlement is awaited.
    Drop,
}

/// After the request: `outcome` is the alignment request's (`None` when the
/// host asked for nothing, or its request reported nothing), and `attempted`
/// whether a timing transaction began anyway.
#[export]
pub fn mark_dispatch(
    adjustment_ms: i64,
    outcome: Option<SeekOutcome>,
    attempted: bool,
) -> MarkDispatch {
    if adjustment_ms == 0 && matches!(outcome, None | Some(SeekOutcome::NoChange)) {
        MarkDispatch::Cleared
    } else if outcome == Some(SeekOutcome::Requested) || outcome.is_none() && attempted {
        MarkDispatch::Await
    } else {
        MarkDispatch::Drop
    }
}

/// An awaited receipt, checked on each refresh.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MarkReceiptCheck {
    /// Its own settlement arrived: the marks clear (`Applied`).
    Applied,
    /// Still settling.
    Wait,
    /// Superseded, cancelled or refused: stop waiting; the marks stay.
    Drop,
}

/// `current` is whether the receipt still belongs to the same pair, the same
/// complete marks and the same timing transaction; `busy` whether the pair is
/// still in a transaction. A cancelled or refused transaction never acquires a
/// later settlement, even one with the same movement.
#[export]
pub fn mark_receipt_check(
    receipt: MarkReceipt,
    current: bool,
    busy: bool,
    settlement: Option<TimingSettlement>,
) -> MarkReceiptCheck {
    if !current {
        return MarkReceiptCheck::Drop;
    }
    match settlement {
        Some(settlement)
            if !busy
                && settlement.revision == receipt.revision
                && settlement.delta_ms == receipt.delta_ms =>
        {
            MarkReceiptCheck::Applied
        }
        Some(settlement) if settlement.revision >= receipt.revision => MarkReceiptCheck::Drop,
        _ if !busy => MarkReceiptCheck::Drop,
        _ => MarkReceiptCheck::Wait,
    }
}
