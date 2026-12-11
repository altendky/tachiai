//! Real replay lengths of listed broadcasts (#672), as Android's
//! `ReplayLengths.kt` requests them: a provider may list a broadcast with
//! its scheduled span, so its listing owner asks for the real lengths a
//! page at a time, each broadcast once until the listing is reloaded.
//!
//! Hosts keep the lengths read (display metadata, in memory) and each
//! owner's tried broadcasts, ask the provider, and call these rules.

use std::collections::HashSet;

use super::{CatalogPageFailure, CatalogResourceKey, MAX_DURATION_SECONDS};
use crate::export;

/// Broadcasts in one request: a listing page.
pub(crate) const REPLAY_LENGTH_REQUEST_SIZE: usize = 20;
/// Runs one listing page's ABEMA lengths take: each reads what its time
/// limit allows and leaves the rest unread for the next.
pub(crate) const ABEMA_REPLAY_LENGTH_RUNS: i32 = 3;

/// How many replay lengths are kept, and how ABEMA's are read (Android's
/// `ReplayLengthCache` and `AbemaMetadataRuntimeCoordinator`).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ReplayLengthLimits {
    /// Lengths kept in memory for the app's session: the most recently used.
    pub cached_lengths: i32,
    /// Broadcasts asked for in one request: a listing page.
    pub request_size: i32,
    /// Runs one listing page's ABEMA lengths take, each continuing with the
    /// broadcasts the last never started.
    pub abema_runs: i32,
    /// ABEMA broadcasts read at once in one request.
    pub abema_workers: i32,
    /// No ABEMA broadcast starts this long after its request began.
    pub abema_start_ms: i64,
    /// One ABEMA slot, selection or manifest request is abandoned after this.
    pub abema_request_ms: i64,
}

/// The replay-length limits.
#[export]
pub fn replay_length_limits() -> ReplayLengthLimits {
    ReplayLengthLimits {
        cached_lengths: 2000,
        request_size: REPLAY_LENGTH_REQUEST_SIZE as i32,
        abema_runs: ABEMA_REPLAY_LENGTH_RUNS,
        abema_workers: 5,
        abema_start_ms: 16_000,
        abema_request_ms: 7000,
    }
}

/// A listed entry, for choosing the next request.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ReplayLengthCandidate {
    pub key: CatalogResourceKey,
    /// Its length is already known.
    pub known: bool,
    /// Its owner already asked for it since the listing was loaded.
    pub tried: bool,
}

/// The next request, by index into `candidates` (a listing's entries in
/// order): up to 20 broadcasts (intent `BROADCAST`) whose length is neither
/// known nor tried, each once at its first place. The host marks them
/// tried.
#[export]
pub fn replay_length_next(candidates: Vec<ReplayLengthCandidate>) -> Vec<i32> {
    let mut chosen = HashSet::new();
    candidates
        .iter()
        .enumerate()
        .filter(|(_, candidate)| {
            candidate.key.intent == "BROADCAST" && !candidate.known && !candidate.tried
        })
        .filter(|(_, candidate)| chosen.insert(&candidate.key))
        .take(REPLAY_LENGTH_REQUEST_SIZE)
        .map(|(index, _)| index as i32)
        .collect()
}

/// A length a provider answered.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ReplayLength {
    pub key: CatalogResourceKey,
    pub seconds: i64,
}

/// The answered lengths to keep, by index into `found`: those of broadcasts
/// in `asked` that are 1 second to 7 days.
#[export]
pub fn replay_length_accepted(
    asked: Vec<CatalogResourceKey>,
    found: Vec<ReplayLength>,
) -> Vec<i32> {
    let asked: HashSet<_> = asked.iter().collect();
    found
        .iter()
        .enumerate()
        .filter(|(_, length)| {
            asked.contains(&length.key) && (1..=MAX_DURATION_SECONDS).contains(&length.seconds)
        })
        .map(|(index, _)| index as i32)
        .collect()
}

/// How a length request ended.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ReplayLengthOutcome {
    /// The provider answered (its lengths were kept first).
    Read,
    /// The provider's request failed.
    Failed { failure: CatalogPageFailure },
    /// The request never reached the provider.
    NotSent,
}

/// Which asked broadcasts are tried again.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ReplayLengthRetry {
    /// None: each stays tried until the listing is reloaded.
    StayTried,
    /// Those whose length is still unknown.
    Unknown,
    /// Every one.
    All,
}

/// What follows a finished length request.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ReplayLengthFinish {
    pub retry: ReplayLengthRetry,
    /// The owner may ask for the listing's next page of broadcasts.
    pub next_page: bool,
}

/// What follows a length request that ended with `outcome`; `current` is
/// false once it was cancelled. An answer to a current request moves on to
/// the next page. A cancelled answer may hold only part of its page, so the
/// broadcasts still unknown are tried again. A request that never reached
/// the provider, or failed as temporary or for lost access, tries its
/// broadcasts again; any other failure does not.
#[export]
pub fn replay_length_finish(outcome: ReplayLengthOutcome, current: bool) -> ReplayLengthFinish {
    let (retry, next_page) = match outcome {
        ReplayLengthOutcome::Read if current => (ReplayLengthRetry::StayTried, true),
        ReplayLengthOutcome::Read => (ReplayLengthRetry::Unknown, false),
        ReplayLengthOutcome::NotSent
        | ReplayLengthOutcome::Failed {
            failure: CatalogPageFailure::Temporary | CatalogPageFailure::AccessRequired,
        } => (ReplayLengthRetry::All, false),
        ReplayLengthOutcome::Failed { .. } => (ReplayLengthRetry::StayTried, false),
    };
    ReplayLengthFinish { retry, next_page }
}
