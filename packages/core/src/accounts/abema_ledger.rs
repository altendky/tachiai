//! ABEMA's renewal ledger document: every saved grant's renewal plan with
//! the identities of the job that runs it, as Android stores it in
//! `no_backup/abema-renewal-jobs-v1.bin` (`AbemaRenewalJobLedger.kt`) and
//! desktop inside its encrypted `abema-renewal-jobs.bin`. Public scheduling
//! metadata only: instance, schedule and job identities, generation numbers,
//! times, attempt counts and dispositions, never a grant.
//!
//! The format is Java's `DataOutputStream`: a version and an entry count
//! (big-endian `int`s), then for each entry the instance and schedule
//! (`writeUTF`: a big-endian `unsigned short` byte length and the text), the
//! job ID (`int`), the generation, its acceptance and expiry, the due time
//! (`long`s), the expired attempts (`int`), the disposition's name
//! (`writeUTF`) and, from version 2, the early attempts (`int`). Version 1
//! predates early attempts; it reads as having none.

use crate::export;

use super::{AbemaGrantGeneration, AbemaRenewalDisposition, AbemaRenewalPlan};

/// The version written.
const VERSION: i32 = 2;
/// A document's byte limit.
const MAX_BYTES: usize = 16 * 1024;
/// The first renewal job ID; one per provider instance follows it.
const FIRST_JOB_ID: i32 = 0x5441_0000;
/// Entries a document may hold: one per provider instance (the model's
/// `MAX_PROVIDER_INSTANCES`).
const MAX_JOBS: i32 = 16;

/// One provider instance's renewal plan and the identities of the job that
/// runs it (Android's `AbemaRenewalJobEntry`): the instance, the schedule (a
/// fresh UUID for each scheduling of the job) and the job ID, within
/// [`AbemaRenewalLedgerLimits`]' range.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct AbemaRenewalJobRecord {
    pub instance: String,
    pub schedule: String,
    pub job_id: i32,
    pub plan: AbemaRenewalPlan,
}

/// Why a renewal ledger document was refused. It never carries the input.
#[export(error)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AbemaRenewalLedgerError {
    /// Over the byte limit, of another version, truncated or followed by
    /// more bytes, with too many entries, an entry whose identities or plan
    /// are invalid, or two entries sharing an instance, schedule or job ID.
    Invalid,
}

/// The ledger's bounds.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct AbemaRenewalLedgerLimits {
    /// A document's byte limit.
    pub bytes: i32,
    /// The first job ID; job IDs run from it for `jobs` IDs.
    pub first_job_id: i32,
    /// Entries a document may hold, and job IDs in the range.
    pub jobs: i32,
}

/// The ledger's bounds.
#[export]
pub fn abema_renewal_ledger_limits() -> AbemaRenewalLedgerLimits {
    AbemaRenewalLedgerLimits {
        bytes: MAX_BYTES as i32,
        first_job_id: FIRST_JOB_ID,
        jobs: MAX_JOBS,
    }
}

const DISPOSITIONS: [(AbemaRenewalDisposition, &str); 11] = [
    (AbemaRenewalDisposition::Due, "DUE"),
    (AbemaRenewalDisposition::Retry, "RETRY"),
    (AbemaRenewalDisposition::Running, "RUNNING"),
    (AbemaRenewalDisposition::Completed, "COMPLETED"),
    (
        AbemaRenewalDisposition::DeferredInterrupted,
        "DEFERRED_INTERRUPTED",
    ),
    (AbemaRenewalDisposition::DeferredStop, "DEFERRED_STOP"),
    (
        AbemaRenewalDisposition::DeferredInteraction,
        "DEFERRED_INTERACTION",
    ),
    (AbemaRenewalDisposition::DeferredStorage, "DEFERRED_STORAGE"),
    (AbemaRenewalDisposition::DeferredFailure, "DEFERRED_FAILURE"),
    (AbemaRenewalDisposition::DeferredCleanup, "DEFERRED_CLEANUP"),
    (AbemaRenewalDisposition::Exhausted, "EXHAUSTED"),
];

fn disposition_name(disposition: AbemaRenewalDisposition) -> &'static str {
    DISPOSITIONS
        .iter()
        .find(|(value, _)| *value == disposition)
        .map(|(_, name)| *name)
        .expect("every disposition has a name")
}

/// Whether `value` is a canonical (lowercase, hyphenated) UUID, as Java's
/// `UUID.fromString(value).toString() == value` (Android's
/// `validProviderInstanceId`).
fn canonical_uuid(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte),
        })
}

/// Android's `AbemaRenewalJobKey` and `AbemaRenewalJobEntry` checks.
fn record_valid(record: &AbemaRenewalJobRecord) -> bool {
    canonical_uuid(&record.instance)
        && canonical_uuid(&record.schedule)
        && (FIRST_JOB_ID..FIRST_JOB_ID + MAX_JOBS).contains(&record.job_id)
        && super::abema_renewal_plan_valid(record.plan)
}

/// At most [`MAX_JOBS`] valid records, no two sharing an instance, schedule
/// or job ID.
fn records_valid(records: &[AbemaRenewalJobRecord]) -> bool {
    records.len() <= MAX_JOBS as usize
        && records.iter().all(record_valid)
        && records.iter().enumerate().all(|(index, record)| {
            records[..index].iter().all(|earlier| {
                earlier.instance != record.instance
                    && earlier.schedule != record.schedule
                    && earlier.job_id != record.job_id
            })
        })
}

/// The ledger document Android writes (version 2) for `records`, in order.
/// Refused: more entries than the limit, an entry whose identities or plan
/// Android would refuse, two entries sharing an instance, schedule or job
/// ID, or a document over the byte limit; what is written always reads back.
#[export]
pub fn abema_renewal_ledger_encode(
    records: Vec<AbemaRenewalJobRecord>,
) -> Result<Vec<u8>, AbemaRenewalLedgerError> {
    if !records_valid(&records) {
        return Err(AbemaRenewalLedgerError::Invalid);
    }
    let mut out = Vec::new();
    out.extend_from_slice(&VERSION.to_be_bytes());
    out.extend_from_slice(&(records.len() as i32).to_be_bytes());
    for record in &records {
        let plan = record.plan;
        write_text(&mut out, &record.instance);
        write_text(&mut out, &record.schedule);
        out.extend_from_slice(&record.job_id.to_be_bytes());
        out.extend_from_slice(&plan.generation.generation.to_be_bytes());
        out.extend_from_slice(&plan.generation.accepted_wall_ms.to_be_bytes());
        out.extend_from_slice(&plan.generation.expires_wall_ms.to_be_bytes());
        out.extend_from_slice(&plan.due_wall_ms.to_be_bytes());
        out.extend_from_slice(&plan.attempts.to_be_bytes());
        write_text(&mut out, disposition_name(plan.disposition));
        out.extend_from_slice(&plan.early_attempts.to_be_bytes());
    }
    if out.len() > MAX_BYTES {
        return Err(AbemaRenewalLedgerError::Invalid);
    }
    Ok(out)
}

/// The entries of a ledger document, in order, as Android's
/// `decodeAbemaRenewalJobMetadata` reads them: version 1 (no early attempts)
/// or 2. Refused: over the byte limit, another version, more entries than
/// the limit, truncated or followed by more bytes, an entry whose identities,
/// disposition or plan Android would refuse, or two entries sharing an
/// instance, schedule or job ID.
#[export]
pub fn abema_renewal_ledger_decode(
    document: Vec<u8>,
) -> Result<Vec<AbemaRenewalJobRecord>, AbemaRenewalLedgerError> {
    decode(&document).ok_or(AbemaRenewalLedgerError::Invalid)
}

fn decode(document: &[u8]) -> Option<Vec<AbemaRenewalJobRecord>> {
    if document.len() > MAX_BYTES {
        return None;
    }
    let mut input = Reader(document);
    let version = input.int()?;
    if !(1..=VERSION).contains(&version) {
        return None;
    }
    let count = input.int()?;
    if !(0..=MAX_JOBS).contains(&count) {
        return None;
    }
    let mut records = Vec::with_capacity(count as usize);
    for _ in 0..count {
        let instance = input.text()?;
        let schedule = input.text()?;
        let job_id = input.int()?;
        let generation = AbemaGrantGeneration {
            generation: input.long()?,
            accepted_wall_ms: input.long()?,
            expires_wall_ms: input.long()?,
        };
        let due_wall_ms = input.long()?;
        let attempts = input.int()?;
        let name = input.text()?;
        let disposition = DISPOSITIONS
            .iter()
            .find(|(_, known)| *known == name)
            .map(|(value, _)| *value)?;
        let early_attempts = if version == 1 { 0 } else { input.int()? };
        let record = AbemaRenewalJobRecord {
            instance,
            schedule,
            job_id,
            plan: AbemaRenewalPlan {
                generation,
                due_wall_ms,
                attempts,
                early_attempts,
                disposition,
            },
        };
        if !record_valid(&record) {
            return None;
        }
        records.push(record);
    }
    (input.0.is_empty() && records_valid(&records)).then_some(records)
}

/// `DataOutputStream.writeUTF` for the ASCII text a document holds.
fn write_text(out: &mut Vec<u8>, text: &str) {
    debug_assert!(text.is_ascii() && text.len() <= usize::from(u16::MAX));
    out.extend_from_slice(&(text.len() as u16).to_be_bytes());
    out.extend_from_slice(text.as_bytes());
}

/// `DataInputStream`'s reads over the rest of a document.
struct Reader<'a>(&'a [u8]);

impl Reader<'_> {
    fn take<const N: usize>(&mut self) -> Option<[u8; N]> {
        let (head, rest) = self.0.split_first_chunk::<N>()?;
        self.0 = rest;
        Some(*head)
    }

    fn int(&mut self) -> Option<i32> {
        self.take().map(i32::from_be_bytes)
    }

    fn long(&mut self) -> Option<i64> {
        self.take().map(i64::from_be_bytes)
    }

    /// `readUTF`. Every text a valid entry holds is ASCII, which modified
    /// UTF-8 writes as itself, so other text is refused here or by the
    /// entry's checks.
    fn text(&mut self) -> Option<String> {
        let length = usize::from(u16::from_be_bytes(self.take()?));
        let text = self.0.get(..length)?;
        self.0 = &self.0[length..];
        std::str::from_utf8(text).ok().map(str::to_owned)
    }
}
