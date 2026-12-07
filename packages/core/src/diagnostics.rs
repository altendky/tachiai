//! Diagnostic lines (#1206): one redacted line per provider, playback, route
//! or feed event, in the vocabulary of Android's logcat lines, so the same
//! search finds the same event on every platform.
//!
//! A line is its tag followed by `key=value` fields in the caller's order:
//! `TachiaiPrototypeTwitch phase=ACCESS http=200`. Hosts write it to their
//! own sink (logcat, the desktop's diagnostics file, the browser console) and
//! add their own timestamp.
//!
//! Redaction is built in. Tags and keys are closed sets, each key takes one
//! kind of value, and only closed values pass: enum-like names, bounded
//! numbers and flags. Any other value is written `REDACTED`, so a URL, query
//! string, token, cookie, key, account identifier, password, license payload
//! or text derived from frames or audio cannot reach a line even when a host
//! passes one by mistake. Hosts and paths are never written.

use crate::export;

/// A line's source, named as Android's logcat tag for the same events.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DiagnosticTag {
    /// The viewer: a slot's feed events and failures and route switches
    /// (`TachiaiPrototype`).
    Viewer,
    /// ABEMA playback preparation: account, startup, program, manifest,
    /// media and license steps (`TachiaiCachedAbema`).
    AbemaPlayback,
    /// Twitch playback preparation: phases and their HTTP status
    /// (`TachiaiPrototypeTwitch`).
    TwitchPlayback,
    /// ABEMA account steps (`TachiaiAbemaAccount`).
    AbemaAccount,
    /// Twitch account steps (`TachiaiTwitchAuth`).
    TwitchAccount,
    /// Catalog reads (`TachiaiCatalog`).
    Catalog,
    /// The route engine and its route processes (`TachiaiRouteEngine`).
    RouteEngine,
}

impl DiagnosticTag {
    /// The tag as written at the start of a line.
    pub fn name(self) -> &'static str {
        match self {
            Self::Viewer => "TachiaiPrototype",
            Self::AbemaPlayback => "TachiaiCachedAbema",
            Self::TwitchPlayback => "TachiaiPrototypeTwitch",
            Self::AbemaAccount => "TachiaiAbemaAccount",
            Self::TwitchAccount => "TachiaiTwitchAuth",
            Self::Catalog => "TachiaiCatalog",
            Self::RouteEngine => "TachiaiRouteEngine",
        }
    }
}

/// A field's key. Each takes one kind of value ([`DiagnosticValue`]).
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DiagnosticKey {
    // Names.
    /// The provider (`ABEMA`, `TWITCH`).
    Provider,
    /// The playback kind (`LIVE`, `REPLAY`) or a route kind.
    Kind,
    /// The viewer slot (`A`, `B`).
    Slot,
    /// A provider phase or request step.
    Phase,
    /// A preparation's stage.
    Stage,
    /// The provider helper's state (`FAILED`, …).
    Helper,
    /// A playback preparation step's outcome.
    Startup,
    /// A manifest step's outcome.
    Manifest,
    /// A license exchange step's outcome.
    License,
    /// A media event.
    Media,
    /// A feed or account event.
    Event,
    /// A state.
    State,
    /// An outcome.
    Outcome,
    /// A failure reason.
    Failure,
    /// A reason.
    Reason,
    /// A failure or response category.
    Category,
    /// A status.
    Status,
    /// A catalog read (`SERIES`, `SEARCH`, …).
    Read,
    /// A media source's policy decision (`ALLOWED`, `REFUSED`).
    Source,
    /// A route switch or route walk step.
    RouteSwitch,
    /// A route process (`SIDECAR`, `DISPATCHER`, …).
    Process,
    /// A failed feed's automatic recovery decision.
    AutoRecovery,
    /// The step ABEMA's provider worker refused in on desktop and web
    /// (`SOURCE`, `GUEST_DTO`, …). Android has no such worker.
    Worker,
    // Numbers.
    /// An HTTP status, 0 when none was received.
    Http,
    /// A route's ordinal in the saved routes, 0 for a direct connection.
    Route,
    /// The route a switch left.
    From,
    /// The route a switch reached.
    To,
    /// An attempt number.
    Attempt,
    /// A count.
    Count,
    /// An elapsed time in milliseconds.
    ElapsedMs,
    // Flags.
    /// Whether the step is a retry.
    Retry,
    /// Whether no configured route was working.
    Exhausted,
}

/// How a key's value is checked.
enum ValueKind {
    Name,
    /// An integer in `0..=max`.
    Number(i64),
    Flag,
}

impl DiagnosticKey {
    fn name(self) -> &'static str {
        match self {
            Self::Provider => "provider",
            Self::Kind => "kind",
            Self::Slot => "slot",
            Self::Phase => "phase",
            Self::Stage => "stage",
            Self::Helper => "helper",
            Self::Startup => "startup",
            Self::Manifest => "manifest",
            Self::License => "license",
            Self::Media => "media",
            Self::Event => "event",
            Self::State => "state",
            Self::Outcome => "outcome",
            Self::Failure => "failure",
            Self::Reason => "reason",
            Self::Category => "category",
            Self::Status => "status",
            Self::Read => "read",
            Self::Source => "source",
            Self::RouteSwitch => "routeSwitch",
            Self::Process => "process",
            Self::AutoRecovery => "autoRecovery",
            Self::Worker => "worker",
            Self::Http => "http",
            Self::Route => "route",
            Self::From => "from",
            Self::To => "to",
            Self::Attempt => "attempt",
            Self::Count => "count",
            Self::ElapsedMs => "elapsedMs",
            Self::Retry => "retry",
            Self::Exhausted => "exhausted",
        }
    }

    fn kind(self) -> ValueKind {
        match self {
            Self::Http => ValueKind::Number(999),
            Self::Route | Self::From | Self::To => ValueKind::Number(MAX_ORDINAL),
            Self::Attempt | Self::Count => ValueKind::Number(MAX_COUNT),
            Self::ElapsedMs => ValueKind::Number(MAX_ELAPSED_MS),
            Self::Retry | Self::Exhausted => ValueKind::Flag,
            _ => ValueKind::Name,
        }
    }
}

/// A field's value as the host has it; [`diagnostic_line`] checks it against
/// its key.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum DiagnosticValue {
    /// An enum-like name, `SCREAMING_SNAKE_CASE` or `camelCase`; written in
    /// `SCREAMING_SNAKE_CASE`, as Android writes an enum's name.
    Name {
        value: String,
    },
    Number {
        value: i64,
    },
    Flag {
        value: bool,
    },
}

/// One `key=value` field.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DiagnosticField {
    pub key: DiagnosticKey,
    pub value: DiagnosticValue,
}

/// What replaces a value that is not closed, or not of its key's kind.
const REDACTED: &str = "REDACTED";

const MAX_ORDINAL: i64 = 999;
const MAX_COUNT: i64 = 1_000_000;
/// One day.
const MAX_ELAPSED_MS: i64 = 86_400_000;
/// Fields after this many are left out.
const MAX_FIELDS: usize = 16;
const MAX_NAME_LENGTH: usize = 40;
const MAX_NAME_WORDS: usize = 6;
const MAX_WORD_LENGTH: usize = 20;
const MAX_NAME_DIGITS: usize = 4;

/// The line for an event: `tag key=value …`, every value checked against its
/// key and anything else written `REDACTED`. At most 16 fields are written.
#[export]
pub fn diagnostic_line(tag: DiagnosticTag, fields: Vec<DiagnosticField>) -> String {
    let mut line = String::from(tag.name());
    for field in fields.iter().take(MAX_FIELDS) {
        line.push(' ');
        line.push_str(field.key.name());
        line.push('=');
        line.push_str(&value_text(field.key, &field.value));
    }
    line
}

fn value_text(key: DiagnosticKey, value: &DiagnosticValue) -> String {
    let text = match (key.kind(), value) {
        (ValueKind::Name, DiagnosticValue::Name { value }) => name(value),
        (ValueKind::Number(max), DiagnosticValue::Number { value }) => {
            (0..=max).contains(value).then(|| value.to_string())
        }
        (ValueKind::Flag, DiagnosticValue::Flag { value }) => Some(value.to_string()),
        _ => None,
    };
    text.unwrap_or_else(|| REDACTED.to_owned())
}

/// An enum-like name in `SCREAMING_SNAKE_CASE`, or `None`.
///
/// Only short names of a few short words with few digits pass: a token, key,
/// hash or identifier is one long run of letters and digits, or (mixed case)
/// splits into many short words, and a URL, JWT, base64 or UUID holds
/// punctuation.
fn name(value: &str) -> Option<String> {
    let words = words(value)?;
    let digits = value.bytes().filter(u8::is_ascii_digit).count();
    let fits = !words.is_empty()
        && words.len() <= MAX_NAME_WORDS
        && words.iter().all(|word| word.len() <= MAX_WORD_LENGTH)
        && digits <= MAX_NAME_DIGITS;
    let joined = words.join("_");
    (fits && joined.len() <= MAX_NAME_LENGTH).then_some(joined)
}

/// The upper-case words of a `SCREAMING_SNAKE_CASE` or `camelCase` name that
/// starts with a letter, or `None` for any other shape.
fn words(value: &str) -> Option<Vec<String>> {
    let first = value.chars().next()?;
    if !first.is_ascii_alphabetic() || !value.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return None;
    }
    if first.is_ascii_uppercase() {
        // SCREAMING_SNAKE_CASE: no lower case, no empty word.
        if value.chars().any(|c| c.is_ascii_lowercase()) {
            return None;
        }
        let words: Vec<String> = value.split('_').map(str::to_owned).collect();
        return words.iter().all(|word| !word.is_empty()).then_some(words);
    }
    // camelCase: a new word at each upper-case letter.
    if value.contains('_') {
        return None;
    }
    let mut words = Vec::new();
    let mut word = String::new();
    for c in value.chars() {
        if c.is_ascii_uppercase() && !word.is_empty() {
            words.push(std::mem::take(&mut word));
        }
        word.push(c.to_ascii_uppercase());
    }
    words.push(word);
    Some(words)
}
