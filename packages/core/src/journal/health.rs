//! The playback health journal (#1380, Android's `PlaybackHealthJournal.kt`):
//! the newest few observations of each feed's playback health, kept so a
//! stall can be explained after the fact. Closed names and scalar
//! observations only: no URI, host, provider or account identity, exception,
//! format metadata, absolute content clock or free text. Version 1 text,
//! unchanged byte for byte.

use serde::{Serialize, de::DeserializeOwned};

use crate::{
    NativePlaybackLivenessState, TransportExceptionKind, TransportFailure, TransportOperation,
    TransportPhase, TransportRecord, export,
};

const HEADER: &str = "tachiai-playback-health-v1";
const MAX_RECORDS: usize = 24;
const MAX_BYTES: usize = 32 * 1024;
const RECORD_FIELDS: usize = 14;

/// The feed a record is about.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PlaybackHealthSlot {
    A,
    B,
}

/// Why the record was written.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PlaybackHealthReason {
    SampleStateChanged,
    FeedFailure,
    RetryRequested,
    FeedPrepared,
    RetryRejoin,
    AutoRetryScheduled,
    AutoRetryStarted,
    AutoRetryExhausted,
}

/// What last set whether the feed should play.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PlaybackHealthIntent {
    Startup,
    UserPlay,
    UserPause,
    FocusLoss,
    /// The device's audio output went away (#1659).
    OutputLoss,
    Timing,
    BackToLive,
    Offset,
    RetryRejoin,
    PlayRefused,
    OffsetUnconfirmed,
    Background,
    Stop,
}

/// Whether what last set the feeds' play intent holds them: the user paused,
/// audio focus or the audio output was lost, the app left the foreground or playback stopped.
/// A held viewer starts no automatic recovery (Android's viewer, #1498).
#[export]
pub fn playback_intent_holds_recovery(intent: PlaybackHealthIntent) -> bool {
    matches!(
        intent,
        PlaybackHealthIntent::UserPause
            | PlaybackHealthIntent::FocusLoss
            | PlaybackHealthIntent::OutputLoss
            | PlaybackHealthIntent::Background
            | PlaybackHealthIntent::Stop
    )
}

/// The native media operation a failure happened in (Android's
/// `NativeFailureStage`).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum NativeFailureStage {
    MediaRequestOpen,
    MediaRequestRead,
    MediaDisconnect,
    BeforePlayerRelease,
    PlayerRelease,
    QualityRelease,
    PlayerError,
    DrmError,
}

/// The feed's player when the record was written. Positions are relative to
/// the playback window and may be negative; ages and decoder counters are
/// scalar observations, never provider or native clock timestamps.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PlaybackHealthPlayer {
    /// Not negative.
    pub sample_age_ms: i64,
    pub released: bool,
    pub play_when_ready: bool,
    pub playing: bool,
    /// A Media3 player state, 0 to 4.
    pub state: i32,
    /// A Media3 suppression reason, -1 to 4.
    pub suppression_reason: i32,
    /// Not negative.
    pub error_code: Option<i32>,
    pub position_ms: Option<i64>,
    /// Not negative.
    pub duration_ms: Option<i64>,
    pub buffered_ms: Option<i64>,
    /// This and the rest are not negative.
    pub clock_progress_age_ms: Option<i64>,
    pub render_progress_age_ms: Option<i64>,
    pub rendered_frames: Option<i64>,
    pub dropped_frames: Option<i64>,
    pub decoder_generation: Option<i64>,
}

/// The feed's last transport failure.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PlaybackHealthTransport {
    /// Not negative.
    pub age_ms: i64,
    pub evidence: TransportRecord,
    pub stage: Option<NativeFailureStage>,
}

/// One observation of a feed's playback health.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PlaybackHealthRecord {
    /// Not negative.
    pub timestamp_ms: i64,
    pub slot: PlaybackHealthSlot,
    pub reason: PlaybackHealthReason,
    pub health: NativePlaybackLivenessState,
    pub intent: PlaybackHealthIntent,
    /// Not negative.
    pub intent_revision: i64,
    pub app_desired_playing: bool,
    pub prepared: bool,
    pub retry_requested: bool,
    pub retrying: bool,
    pub timing_busy: bool,
    pub offset_busy: bool,
    pub barrier_pending: bool,
    pub player: Option<PlaybackHealthPlayer>,
    pub transport: Option<PlaybackHealthTransport>,
}

/// The journal's header line and bounds.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct PlaybackHealthJournalLimits {
    pub header: String,
    pub records: i32,
    pub bytes: i32,
}

/// A record or journal text outside the version 1 format.
#[export(error)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum HealthJournalError {
    Invalid,
}

/// The journal's header and bounds: 24 records in at most 32 KiB.
#[export]
pub fn playback_health_journal_limits() -> PlaybackHealthJournalLimits {
    PlaybackHealthJournalLimits {
        header: HEADER.into(),
        records: MAX_RECORDS as i32,
        bytes: MAX_BYTES as i32,
    }
}

/// Whether a record can be kept: a timestamp, intent revision, sample age,
/// duration, error code, progress ages and decoder counters that are not
/// negative, a player state of 0 to 4, a suppression reason of -1 to 4 and a
/// transport age that is not negative.
#[export]
pub fn playback_health_record_is_valid(record: PlaybackHealthRecord) -> bool {
    valid(&record)
}

/// The records kept after `value` is added: the newest 24.
#[export]
pub fn playback_health_journal_append(
    records: Vec<PlaybackHealthRecord>,
    value: PlaybackHealthRecord,
) -> Vec<PlaybackHealthRecord> {
    let mut records = records;
    records.push(value);
    let excess = records.len().saturating_sub(MAX_RECORDS);
    records.split_off(excess)
}

/// The journal's text for at most 24 valid records, refused when it would
/// be over 32 KiB.
#[export]
pub fn playback_health_journal_encode(
    records: Vec<PlaybackHealthRecord>,
) -> Result<String, HealthJournalError> {
    if records.len() > MAX_RECORDS || !records.iter().all(valid) {
        return Err(HealthJournalError::Invalid);
    }
    let mut text = format!("{HEADER}\n");
    for record in &records {
        let mut fields = vec![
            record.timestamp_ms.to_string(),
            name(&record.slot),
            name(&record.reason),
            name(&record.health),
            name(&record.intent),
            record.intent_revision.to_string(),
            flag(record.app_desired_playing),
            flag(record.prepared),
            flag(record.retry_requested),
            flag(record.retrying),
            flag(record.timing_busy),
            flag(record.offset_busy),
            flag(record.barrier_pending),
            flag(record.player.is_some()),
        ];
        if let Some(player) = &record.player {
            fields.extend([
                player.sample_age_ms.to_string(),
                flag(player.released),
                flag(player.play_when_ready),
                flag(player.playing),
                player.state.to_string(),
                player.suppression_reason.to_string(),
                optional(player.error_code),
                optional(player.position_ms),
                optional(player.duration_ms),
                optional(player.buffered_ms),
                optional(player.clock_progress_age_ms),
                optional(player.render_progress_age_ms),
                optional(player.rendered_frames),
                optional(player.dropped_frames),
                optional(player.decoder_generation),
            ]);
        }
        fields.push(flag(record.transport.is_some()));
        if let Some(transport) = &record.transport {
            let evidence = &transport.evidence;
            fields.extend([
                transport.age_ms.to_string(),
                transport
                    .stage
                    .as_ref()
                    .map_or_else(|| "-".to_owned(), name),
                name(&evidence.failure),
                name(&evidence.phase),
                flag(evidence.local_cancellation),
                name(&evidence.exception_kind),
                name(&evidence.operation),
                flag(evidence.phase_available),
                flag(evidence.proxy_present),
            ]);
        }
        text.push_str(&fields.join("\t"));
        text.push('\n');
    }
    if text.len() > MAX_BYTES {
        return Err(HealthJournalError::Invalid);
    }
    Ok(text)
}

/// The records in a journal's text, refusing anything outside the format:
/// bytes other than tab, newline and printable ASCII, more than 32 KiB, a
/// missing header or final newline, more than 24 records, numbers with
/// leading zeros or out of range, unknown names, extra or missing fields and
/// invalid records.
#[export]
pub fn playback_health_journal_decode(
    text: String,
) -> Result<Vec<PlaybackHealthRecord>, HealthJournalError> {
    decode(&text).ok_or(HealthJournalError::Invalid)
}

fn valid(record: &PlaybackHealthRecord) -> bool {
    let not_negative = |value: Option<i64>| value.is_none_or(|value| value >= 0);
    record.timestamp_ms >= 0
        && record.intent_revision >= 0
        && record.player.as_ref().is_none_or(|player| {
            player.sample_age_ms >= 0
                && (0..=4).contains(&player.state)
                && (-1..=4).contains(&player.suppression_reason)
                && player.error_code.is_none_or(|code| code >= 0)
                && not_negative(player.duration_ms)
                && [
                    player.clock_progress_age_ms,
                    player.render_progress_age_ms,
                    player.rendered_frames,
                    player.dropped_frames,
                    player.decoder_generation,
                ]
                .into_iter()
                .all(not_negative)
        })
        && record
            .transport
            .as_ref()
            .is_none_or(|transport| transport.age_ms >= 0)
}

/// A variant's name as Android writes an enum's name: `READY_NOT_PLAYING`.
fn name<T: Serialize>(value: &T) -> String {
    let serialized = serde_json::to_value(value).ok();
    let camel = serialized
        .as_ref()
        .and_then(|value| value.as_str())
        .unwrap_or_default();
    let mut text = String::with_capacity(camel.len() + 4);
    for (index, character) in camel.chars().enumerate() {
        if character.is_ascii_uppercase() && index > 0 {
            text.push('_');
        }
        text.push(character.to_ascii_uppercase());
    }
    text
}

/// The variant a name writes, only when written exactly as [`name`] does.
fn parse<T: Serialize + DeserializeOwned>(text: &str) -> Option<T> {
    if text.is_empty()
        || !text
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte == b'_')
    {
        return None;
    }
    let mut camel = String::with_capacity(text.len());
    let mut upper = false;
    for character in text.chars() {
        if character == '_' {
            upper = true;
        } else if upper {
            camel.push(character);
            upper = false;
        } else {
            camel.push(character.to_ascii_lowercase());
        }
    }
    let value: T = serde_json::from_value(serde_json::Value::String(camel)).ok()?;
    (name(&value) == text).then_some(value)
}

fn optional<T: ToString>(value: Option<T>) -> String {
    value.map_or_else(|| "-".to_owned(), |value| value.to_string())
}

fn flag(value: bool) -> String {
    if value { "1" } else { "0" }.to_owned()
}

/// Kotlin's `0|-?[1-9][0-9]{0,18}` read as a 64-bit number.
fn number(value: &str) -> Option<i64> {
    let digits = value.strip_prefix('-').unwrap_or(value);
    let canonical = value == "0"
        || (!digits.is_empty()
            && digits.len() <= 19
            && !digits.starts_with('0')
            && digits.bytes().all(|byte| byte.is_ascii_digit()));
    canonical.then(|| value.parse().ok()).flatten()
}

fn integer(value: &str) -> Option<i32> {
    i32::try_from(number(value)?).ok()
}

fn boolean(value: &str) -> Option<bool> {
    match value {
        "0" => Some(false),
        "1" => Some(true),
        _ => None,
    }
}

fn optional_with<T>(value: &str, read: impl Fn(&str) -> Option<T>) -> Option<Option<T>> {
    if value == "-" {
        Some(None)
    } else {
        read(value).map(Some)
    }
}

fn decode(text: &str) -> Option<Vec<PlaybackHealthRecord>> {
    let ascii = text.len() <= MAX_BYTES
        && text
            .bytes()
            .all(|byte| byte == b'\t' || byte == b'\n' || (b' '..=b'~').contains(&byte));
    if !ascii {
        return None;
    }
    let lines: Vec<&str> = text.split('\n').collect();
    if lines.len() < 2
        || lines.len() > MAX_RECORDS + 2
        || lines.first() != Some(&HEADER)
        || lines.last() != Some(&"")
    {
        return None;
    }
    lines[1..lines.len() - 1]
        .iter()
        .map(|line| record(line))
        .collect()
}

/// Reads one record's fields in order.
struct Fields<'a> {
    fields: Vec<&'a str>,
    at: usize,
}

impl<'a> Fields<'a> {
    fn next(&mut self) -> Option<&'a str> {
        let field = self.fields.get(self.at).copied();
        self.at += 1;
        field
    }

    fn number(&mut self) -> Option<i64> {
        number(self.next()?)
    }

    fn optional(&mut self) -> Option<Option<i64>> {
        optional_with(self.next()?, number)
    }

    fn flag(&mut self) -> Option<bool> {
        boolean(self.next()?)
    }

    fn name<T: Serialize + DeserializeOwned>(&mut self) -> Option<T> {
        parse(self.next()?)
    }
}

fn record(line: &str) -> Option<PlaybackHealthRecord> {
    let mut fields = Fields {
        fields: line.split('\t').collect(),
        at: 0,
    };
    if fields.fields.len() < RECORD_FIELDS + 1 {
        return None;
    }
    let timestamp_ms = fields.number()?;
    let slot = fields.name()?;
    let reason = fields.name()?;
    let health = fields.name()?;
    let intent = fields.name()?;
    let intent_revision = fields.number()?;
    let app_desired_playing = fields.flag()?;
    let prepared = fields.flag()?;
    let retry_requested = fields.flag()?;
    let retrying = fields.flag()?;
    let timing_busy = fields.flag()?;
    let offset_busy = fields.flag()?;
    let barrier_pending = fields.flag()?;
    let player = if fields.flag()? {
        Some(PlaybackHealthPlayer {
            sample_age_ms: fields.number()?,
            released: fields.flag()?,
            play_when_ready: fields.flag()?,
            playing: fields.flag()?,
            state: integer(fields.next()?)?,
            suppression_reason: integer(fields.next()?)?,
            error_code: optional_with(fields.next()?, integer)?,
            position_ms: fields.optional()?,
            duration_ms: fields.optional()?,
            buffered_ms: fields.optional()?,
            clock_progress_age_ms: fields.optional()?,
            render_progress_age_ms: fields.optional()?,
            rendered_frames: fields.optional()?,
            dropped_frames: fields.optional()?,
            decoder_generation: fields.optional()?,
        })
    } else {
        None
    };
    let transport = if fields.flag()? {
        let age_ms = fields.number()?;
        let stage = optional_with(fields.next()?, parse::<NativeFailureStage>)?;
        let failure: TransportFailure = fields.name()?;
        let phase: TransportPhase = fields.name()?;
        let local_cancellation = fields.flag()?;
        let exception_kind: TransportExceptionKind = fields.name()?;
        let operation: TransportOperation = fields.name()?;
        Some(PlaybackHealthTransport {
            age_ms,
            stage,
            evidence: TransportRecord {
                failure,
                phase,
                local_cancellation,
                exception_kind,
                operation,
                phase_available: fields.flag()?,
                proxy_present: fields.flag()?,
            },
        })
    } else {
        None
    };
    if fields.at != fields.fields.len() {
        return None;
    }
    let record = PlaybackHealthRecord {
        timestamp_ms,
        slot,
        reason,
        health,
        intent,
        intent_revision,
        app_desired_playing,
        prepared,
        retry_requested,
        retrying,
        timing_busy,
        offset_busy,
        barrier_pending,
        player,
        transport,
    };
    valid(&record).then_some(record)
}
