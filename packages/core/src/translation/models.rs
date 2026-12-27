//! Firefox's translation models for the shared translator (#1751): which
//! files translate a language pair, where they come from, how a download is
//! checked, where the files are kept and when the host may fetch them.
//!
//! The models are Mozilla's, listed in the Remote Settings collection
//! `translations-models-v2` and served zstd-compressed from its attachment
//! CDN, as Firefox fetches them. The host does the requests and the file
//! effects; these rules decide what to request, check every byte that
//! arrives and name the files. Text to translate never passes through here.

use std::sync::{Arc, Mutex, MutexGuard};

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::export;

use super::{translation_limits, translation_model_retry_due};

/// The Remote Settings records of Firefox's translation models.
const RECORDS_URL: &str = "https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-models-v2/records";

/// Where the records' attachments are served (the collection server's
/// `capabilities.attachments.base_url`); an attachment's `location` follows.
const ATTACHMENTS_URL: &str = "https://firefox-settings-attachments.cdn.mozilla.net/";

/// The records list is about 260 KB for some 400 records.
const RECORDS_MAX_BYTES: usize = 4 * 1024 * 1024;

/// The largest file is a 60 MB model, 42 MB compressed.
const FILE_MAX_BYTES: i64 = 96 * 1024 * 1024;
const FILE_MAX_DECOMPRESSED_BYTES: i64 = 128 * 1024 * 1024;

/// The records are read again at most once a week while translation is on.
const RECORDS_CHECK_INTERVAL_MS: i64 = 7 * 24 * 60 * 60 * 1000;

/// The newest model format the built-in Bergamot reads. A model of a newer
/// major version may need a newer engine, so it is not chosen.
const MAX_MAJOR_VERSION: u32 = 3;

/// The language every pair can pivot through.
const PIVOT: &str = "en";

/// The directory, under the host's own storage, holding every model.
const MODELS_DIRECTORY: &str = "translation-models";

/// The records list the host last fetched, under its own storage.
const RECORDS_PATH: &str = "translation-models/records.json";

/// The User-Agent model downloads send: generic, with no app, device,
/// account or personal details. Mozilla's attachments CDN answers 406 to any
/// User-Agent naming `Chrome/`, which Electron sends by default (#1951).
const USER_AGENT: &str = "translation-models/1 (on-device translation models)";

/// Where the models come from and the bounds on what is fetched.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranslationModelLimits {
    /// The records list (JSON, `{"data": [...]}`), fetched with a GET.
    pub records_url: String,
    /// The base of every file's URL.
    pub attachments_url: String,
    /// The longest records list read, in bytes.
    pub records_max_bytes: i64,
    /// The largest file downloaded, compressed, in bytes.
    pub file_max_bytes: i64,
    /// The largest file kept, decompressed, in bytes.
    pub file_max_decompressed_bytes: i64,
    /// How long a fetched records list is used before it is read again.
    pub records_check_interval_ms: i64,
    /// After a failed fetch or download, how long before the next try.
    pub retry_after_ms: i64,
    /// The directory under the host's storage that holds the models.
    pub directory: String,
    /// Where the host keeps the records list it fetched, as fetched, under
    /// its storage; its time of fetching goes to
    /// `translation_model_records_due`.
    pub records_path: String,
    /// The User-Agent a host sends with every model download, where its
    /// network stack would otherwise name a browser (desktop).
    pub user_agent: String,
}

/// Where the models come from and the bounds on what is fetched.
#[export]
pub fn translation_model_limits() -> TranslationModelLimits {
    TranslationModelLimits {
        records_url: RECORDS_URL.to_owned(),
        attachments_url: ATTACHMENTS_URL.to_owned(),
        records_max_bytes: RECORDS_MAX_BYTES as i64,
        file_max_bytes: FILE_MAX_BYTES,
        file_max_decompressed_bytes: FILE_MAX_DECOMPRESSED_BYTES,
        records_check_interval_ms: RECORDS_CHECK_INTERVAL_MS,
        retry_after_ms: translation_limits().retry_after_ms,
        directory: MODELS_DIRECTORY.to_owned(),
        records_path: RECORDS_PATH.to_owned(),
        user_agent: USER_AGENT.to_owned(),
    }
}

/// What a model file is for.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum TranslationModelFileType {
    Model,
    /// The lexical shortlist.
    Shortlist,
    /// One vocabulary for both languages.
    Vocabulary,
    SourceVocabulary,
    TargetVocabulary,
}

/// One file of a model, with where to fetch it, how to check it and where
/// to keep it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranslationModelFile {
    pub file_type: TranslationModelFileType,
    /// Its name once decompressed, such as `model.jaen.intgemm.alphas.bin`.
    pub name: String,
    /// Where to fetch it, zstd-compressed.
    pub url: String,
    /// The compressed size in bytes, and its SHA-256 in lower-case hex.
    pub size: i64,
    pub sha256: String,
    /// The decompressed size and SHA-256.
    pub decompressed_size: i64,
    pub decompressed_sha256: String,
    /// Where to keep it decompressed, relative to the host's storage:
    /// the set's directory and the name.
    pub path: String,
}

/// The files that translate one language pair directly.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranslationModelSet {
    pub source: String,
    pub target: String,
    /// The model's version, such as `3.1`.
    pub version: String,
    /// Mozilla's size class: `base`, `base-memory` or `tiny`.
    pub architecture: String,
    /// The directory holding its files, relative to the host's storage:
    /// `translation-models/<source>-<target>/<version>-<architecture>`.
    pub directory: String,
    /// The model, the shortlist and the vocabulary (or the source and
    /// target vocabularies), in that order.
    pub files: Vec<TranslationModelFile>,
}

/// How a language pair is translated.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TranslationModelChoice {
    /// No released model translates the pair, directly or through English.
    Unsupported,
    /// The models to apply in order: one, or two through English.
    Sets { sets: Vec<TranslationModelSet> },
}

/// Why a records list or a file was refused. No variant carries a value
/// from the input.
#[export(error)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TranslationModelError {
    /// The records list is longer than `records_max_bytes`.
    RecordsTooLarge,
    /// The records list is not JSON with a `data` list.
    RecordsUnreadable,
    /// More bytes arrived, or decompressed, than the record states.
    FileTooLarge,
    /// The bytes are not one well-formed zstd frame.
    FileCorrupt,
    /// The file is complete but its sizes or SHA-256 differ from the record.
    FileMismatch,
    /// The download was already finished.
    FileFinished,
}

/// Which records the host's filter expressions select: Firefox's records
/// for Android carry the models sized for phones.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Filter {
    Any,
    Android,
    NotAndroid,
}

impl Filter {
    /// The filter expressions in the collection; any other excludes the
    /// record (such as one limited to Firefox's Nightly channel).
    fn parse(expression: &str) -> Option<Self> {
        match expression.trim() {
            "" => Some(Self::Any),
            "env.appinfo.OS == 'Android'" => Some(Self::Android),
            "env.appinfo.OS != 'Android'" => Some(Self::NotAndroid),
            _ => None,
        }
    }

    fn selects(self, low_memory: bool) -> bool {
        match self {
            Self::Any => true,
            Self::Android => low_memory,
            Self::NotAndroid => !low_memory,
        }
    }
}

/// One usable record.
#[derive(Debug, Clone)]
struct Record {
    source: String,
    target: String,
    version: (u32, u32),
    version_text: String,
    architecture: String,
    filter: Filter,
    file: TranslationModelFile,
}

fn is_hex_sha256(text: &str) -> bool {
    text.len() == 64
        && text
            .bytes()
            .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

/// A language tag as the collection writes them: `ja`, or `zh-Hans`.
fn is_language(tag: &str) -> bool {
    let mut parts = tag.split('-');
    let language = parts.next().unwrap_or_default();
    let script = parts.next();
    (2..=3).contains(&language.len())
        && language.bytes().all(|byte| byte.is_ascii_lowercase())
        && parts.next().is_none()
        && script.is_none_or(|script| {
            script.len() == 4
                && script
                    .bytes()
                    .next()
                    .is_some_and(|byte| byte.is_ascii_uppercase())
                && script.bytes().skip(1).all(|byte| byte.is_ascii_lowercase())
        })
}

/// A file or directory name that is safe on every host: letters, digits,
/// `.`, `_` and `-`, not starting with a dot, at most 128 bytes.
fn is_safe_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && !name.starts_with('.')
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
}

/// A released version, `major.minor`; prereleases such as `3.0a1` are not.
fn parse_version(text: &str) -> Option<(u32, u32)> {
    let (major, minor) = text.split_once('.')?;
    let number = |part: &str| {
        (!part.is_empty() && part.len() <= 4 && part.bytes().all(|byte| byte.is_ascii_digit()))
            .then(|| part.parse().ok())
            .flatten()
    };
    Some((number(major)?, number(minor)?))
}

fn file_type(text: &str) -> Option<TranslationModelFileType> {
    Some(match text {
        "model" => TranslationModelFileType::Model,
        "lex" => TranslationModelFileType::Shortlist,
        "vocab" => TranslationModelFileType::Vocabulary,
        "srcvocab" => TranslationModelFileType::SourceVocabulary,
        "trgvocab" => TranslationModelFileType::TargetVocabulary,
        _ => return None,
    })
}

fn set_directory(source: &str, target: &str, version: &str, architecture: &str) -> String {
    format!("{MODELS_DIRECTORY}/{source}-{target}/{version}-{architecture}")
}

/// A record the rules can use, or None: every field present and well formed,
/// a released version the engine reads, a zstd attachment within the limits.
fn record(value: &Value) -> Option<Record> {
    let text = |key: &str| value.get(key)?.as_str();
    let size = |value: &Value, key: &str| value.get(key)?.as_i64().filter(|size| *size > 0);
    let source = text("sourceLanguage")?;
    let target = text("targetLanguage")?;
    let version_text = text("version")?;
    let architecture = text("architecture")?;
    let name = text("name")?;
    let decompressed_sha256 = text("decompressedHash")?;
    let decompressed_size = size(value, "decompressedSize")?;
    let attachment = value.get("attachment")?;
    let sha256 = attachment.get("hash")?.as_str()?;
    let compressed_size = size(attachment, "size")?;
    let location = attachment.get("location")?.as_str()?;
    let version = parse_version(version_text)?;
    let architecture_ok = !architecture.is_empty()
        && architecture
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-');
    let usable = is_language(source)
        && is_language(target)
        && source != target
        && version.0 <= MAX_MAJOR_VERSION
        && architecture_ok
        && is_safe_name(name)
        && is_hex_sha256(sha256)
        && is_hex_sha256(decompressed_sha256)
        && compressed_size <= FILE_MAX_BYTES
        && decompressed_size <= FILE_MAX_DECOMPRESSED_BYTES
        && attachment.get("mimetype").and_then(Value::as_str) == Some("application/zstd")
        && !location.is_empty()
        && !location.starts_with('/')
        && location.split('/').all(is_safe_name);
    if !usable {
        return None;
    }
    let filter = Filter::parse(
        value
            .get("filter_expression")
            .and_then(Value::as_str)
            .unwrap_or(""),
    )?;
    let directory = set_directory(source, target, version_text, architecture);
    Some(Record {
        source: source.to_owned(),
        target: target.to_owned(),
        version,
        version_text: version_text.to_owned(),
        architecture: architecture.to_owned(),
        filter,
        file: TranslationModelFile {
            file_type: file_type(text("fileType")?)?,
            name: name.to_owned(),
            url: format!("{ATTACHMENTS_URL}{location}"),
            size: compressed_size,
            sha256: sha256.to_owned(),
            decompressed_size,
            decompressed_sha256: decompressed_sha256.to_owned(),
            path: format!("{directory}/{name}"),
        },
    })
}

fn records(body: &str) -> Result<Vec<Record>, TranslationModelError> {
    if body.len() > RECORDS_MAX_BYTES {
        return Err(TranslationModelError::RecordsTooLarge);
    }
    let value: Value =
        serde_json::from_str(body).map_err(|_| TranslationModelError::RecordsUnreadable)?;
    let data = value
        .get("data")
        .and_then(Value::as_array)
        .ok_or(TranslationModelError::RecordsUnreadable)?;
    Ok(data.iter().filter_map(record).collect())
}

/// How strongly the host prefers a size class: the memory-saving models on
/// phones and TVs, the larger ones elsewhere; unknown classes last.
fn architecture_rank(architecture: &str, low_memory: bool) -> usize {
    let order: &[&str] = if low_memory {
        &["base-memory", "tiny", "base"]
    } else {
        &["base", "base-memory", "tiny"]
    };
    order
        .iter()
        .position(|known| *known == architecture)
        .unwrap_or(order.len())
}

/// The complete set for one direct pair: the newest released version, then
/// the preferred size class. A set is complete with exactly one model, one
/// shortlist and either one shared vocabulary or one source and one target
/// vocabulary.
fn direct_set(
    records: &[Record],
    source: &str,
    target: &str,
    low_memory: bool,
) -> Option<TranslationModelSet> {
    let mut groups: Vec<(&(u32, u32), &str, Vec<&Record>)> = Vec::new();
    for record in records.iter().filter(|record| {
        record.source == source && record.target == target && record.filter.selects(low_memory)
    }) {
        match groups.iter_mut().find(|(version, architecture, _)| {
            **version == record.version && *architecture == record.architecture
        }) {
            Some((_, _, members)) => members.push(record),
            None => groups.push((&record.version, &record.architecture, vec![record])),
        }
    }
    groups
        .into_iter()
        .filter_map(|(_, _, members)| complete(members))
        .max_by(|left, right| {
            parse_version(&left.version)
                .cmp(&parse_version(&right.version))
                .then_with(|| {
                    architecture_rank(&right.architecture, low_memory)
                        .cmp(&architecture_rank(&left.architecture, low_memory))
                })
                .then_with(|| right.architecture.cmp(&left.architecture))
        })
}

fn complete(members: Vec<&Record>) -> Option<TranslationModelSet> {
    use TranslationModelFileType as T;
    let count = |file_type: T| {
        members
            .iter()
            .filter(|record| record.file.file_type == file_type)
            .count()
    };
    let shared = count(T::Vocabulary);
    let separate = (count(T::SourceVocabulary), count(T::TargetVocabulary));
    let vocabularies_ok =
        (shared == 1 && separate == (0, 0)) || (shared == 0 && separate == (1, 1));
    if count(T::Model) != 1 || count(T::Shortlist) != 1 || !vocabularies_ok {
        return None;
    }
    let mut files: Vec<TranslationModelFile> =
        members.iter().map(|record| record.file.clone()).collect();
    files.sort_by_key(|file| file.file_type);
    // Two files of one set must not share a name, which is their path.
    let mut names: Vec<&str> = files.iter().map(|file| file.name.as_str()).collect();
    names.sort_unstable();
    names.dedup();
    if names.len() != files.len() {
        return None;
    }
    let first = members.first()?;
    Some(TranslationModelSet {
        source: first.source.clone(),
        target: first.target.clone(),
        version: first.version_text.clone(),
        architecture: first.architecture.clone(),
        directory: set_directory(
            &first.source,
            &first.target,
            &first.version_text,
            &first.architecture,
        ),
        files,
    })
}

/// How to translate from `source` to `target` with the models in the
/// records list (`records`, the collection's JSON as fetched). `low_memory`
/// hosts (phones and TVs) take Firefox's Android models. A pair without
/// its own model is translated through English when both halves exist.
#[export]
pub fn translation_model_choice(
    records: String,
    source: String,
    target: String,
    low_memory: bool,
) -> Result<TranslationModelChoice, TranslationModelError> {
    let records = self::records(&records)?;
    if source == target || !is_language(&source) || !is_language(&target) {
        return Ok(TranslationModelChoice::Unsupported);
    }
    if let Some(set) = direct_set(&records, &source, &target, low_memory) {
        return Ok(TranslationModelChoice::Sets { sets: vec![set] });
    }
    if source == PIVOT || target == PIVOT {
        return Ok(TranslationModelChoice::Unsupported);
    }
    Ok(
        match (
            direct_set(&records, &source, PIVOT, low_memory),
            direct_set(&records, PIVOT, &target, low_memory),
        ) {
            (Some(first), Some(second)) => TranslationModelChoice::Sets {
                sets: vec![first, second],
            },
            _ => TranslationModelChoice::Unsupported,
        },
    )
}

/// The collection's tag for a plain language subtag as the translation
/// rules use it (a Source language, a detected language or the device
/// language): Chinese is Simplified Chinese (`zh-Hans`), Norwegian is
/// Bokmål (`nb`), and Java's former codes for Hebrew, Indonesian and
/// Filipino are today's. Others are the collection's as they are.
#[export]
pub fn translation_model_language(language: String) -> String {
    match language.as_str() {
        "zh" => "zh-Hans".to_owned(),
        "no" => "nb".to_owned(),
        "iw" => "he".to_owned(),
        "in" => "id".to_owned(),
        "fil" => "tl".to_owned(),
        _ => language,
    }
}

/// The collection's tag for the device language as the translation target,
/// from its locale's BCP-47 tag, or None when it is not a plain language
/// (`translation_target_language`). Chinese is Traditional (`zh-Hant`) with
/// the `Hant` script, or without a script in Taiwan, Hong Kong or Macao,
/// and Simplified otherwise.
#[export]
pub fn translation_model_target(locale_tag: String) -> Option<String> {
    let language = super::translation_target_language(locale_tag.clone())?;
    if language != "zh" {
        return Some(translation_model_language(language));
    }
    let subtags: Vec<String> = locale_tag
        .split('-')
        .skip(1)
        .map(|subtag| subtag.to_ascii_lowercase())
        .collect();
    let has = |wanted: &[&str]| {
        subtags
            .iter()
            .any(|subtag| wanted.contains(&subtag.as_str()))
    };
    let traditional = has(&["hant"]) || (!has(&["hans"]) && has(&["tw", "hk", "mo"]));
    Some(if traditional { "zh-Hant" } else { "zh-Hans" }.to_owned())
}

/// Whether the records list has a model into `target` (a collection tag),
/// so that some source language can be translated into it, directly or
/// through English. False means the device language is not supported.
#[export]
pub fn translation_model_target_supported(
    records: String,
    target: String,
    low_memory: bool,
) -> Result<bool, TranslationModelError> {
    let records = self::records(&records)?;
    let mut sources: Vec<&str> = records
        .iter()
        .filter(|record| record.target == target)
        .map(|record| record.source.as_str())
        .collect();
    sources.sort_unstable();
    sources.dedup();
    Ok(sources
        .into_iter()
        .any(|source| direct_set(&records, source, &target, low_memory).is_some()))
}

/// Whether the host may fetch the records list or a model file now: only
/// while the user has a translation switch on (#643), and not within
/// `retry_after_ms` of the last failure.
#[export]
pub fn translation_model_download_due(
    enabled: bool,
    failed_at_ms: Option<i64>,
    now_ms: i64,
) -> bool {
    enabled && failed_at_ms.is_none_or(|failed| translation_model_retry_due(failed, now_ms))
}

/// Whether a stored records list should be fetched again: there is none, it
/// is a week old, or it is from the future (the clock moved back).
#[export]
pub fn translation_model_records_due(fetched_at_ms: Option<i64>, now_ms: i64) -> bool {
    fetched_at_ms.is_none_or(|fetched| {
        let age = now_ms.saturating_sub(fetched);
        !(0..RECORDS_CHECK_INTERVAL_MS).contains(&age)
    })
}

/// The records list a host keeps from a fetch that answered `200`: its
/// body as text when it is at most `records_max_bytes`, UTF-8 and a list
/// these rules read. None refuses it; the host then keeps the list it had,
/// and writes the body, as fetched, to `records_path` only when accepted.
#[export]
pub fn translation_model_records_accepted(body: Vec<u8>) -> Option<String> {
    if body.len() > RECORDS_MAX_BYTES {
        return None;
    }
    let text = String::from_utf8(body).ok()?;
    records(&text).ok()?;
    Some(text)
}

/// Whether the host may fetch a set's file: only from the attachments
/// server the records name.
#[export]
pub fn translation_model_fetch_allowed(file: TranslationModelFile) -> bool {
    file.url.starts_with(ATTACHMENTS_URL)
}

/// Whether a fetched file (an answer of `200`) goes on to be decompressed
/// and checked (`translation_model_download_push`): its size as stored is
/// known and at most the record's, and the record's is within
/// `file_max_bytes`. Otherwise the download failed.
#[export]
pub fn translation_model_fetched_accepted(file: TranslationModelFile, size: Option<i64>) -> bool {
    size.is_some_and(|size| (0..=file.size).contains(&size)) && file.size <= FILE_MAX_BYTES
}

/// The files the translator loads from an installed set, relative to the
/// host's storage as the set's files name them.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranslationModelEngineFiles {
    pub model: String,
    pub shortlist: String,
    /// The shared vocabulary, or the source language's own.
    pub source_vocabulary: String,
    /// The shared vocabulary, or the target language's own.
    pub target_vocabulary: String,
}

/// Which of a set's files the translator loads as what: the first of each
/// type, a shared vocabulary serving both languages before separate ones.
/// None when one is missing, as the set is then unusable.
#[export]
pub fn translation_model_engine_files(
    set: TranslationModelSet,
) -> Option<TranslationModelEngineFiles> {
    let path = |file_type| {
        set.files
            .iter()
            .find(|file| file.file_type == file_type)
            .map(|file| file.path.clone())
    };
    use TranslationModelFileType as T;
    Some(TranslationModelEngineFiles {
        model: path(T::Model)?,
        shortlist: path(T::Shortlist)?,
        source_vocabulary: path(T::Vocabulary).or_else(|| path(T::SourceVocabulary))?,
        target_vocabulary: path(T::Vocabulary).or_else(|| path(T::TargetVocabulary))?,
    })
}

/// The marker a host writes as `installed` in a set's directory once every
/// file is in place and checked: the set's files and their decompressed
/// SHA-256, one per line.
#[export]
pub fn translation_model_installed_text(set: TranslationModelSet) -> String {
    let mut text = format!(
        "tachiai translation model 1\n{} {} {} {}\n",
        set.source, set.target, set.version, set.architecture
    );
    for file in &set.files {
        text.push_str(&format!(
            "{} {} {}\n",
            file.name, file.decompressed_size, file.decompressed_sha256
        ));
    }
    text
}

/// Whether a set is installed: its directory's marker (as read, or None
/// without one) is the set's own.
#[export]
pub fn translation_model_installed(set: TranslationModelSet, marker: Option<String>) -> bool {
    marker.is_some_and(|marker| marker == translation_model_installed_text(set))
}

/// The directories a host deletes, given the sets it uses and the entries
/// it found two levels below `translation-models/` (relative to the host's
/// storage, such as `translation-models/ja-en/3.0-base`): every other
/// version of a pair it uses, and entries whose names no set has. Pairs it
/// no longer uses stay, as another provider may use them; paths of any
/// other shape are never named.
#[export]
pub fn translation_model_stale(
    sets: Vec<TranslationModelSet>,
    directories: Vec<String>,
) -> Vec<String> {
    directories
        .into_iter()
        .filter(|directory| {
            let parts: Vec<&str> = directory.split('/').collect();
            let [root, pair, version] = parts[..] else {
                return false;
            };
            if root != MODELS_DIRECTORY || pair.is_empty() || version.is_empty() {
                return false;
            }
            if !is_safe_name(pair) || !is_safe_name(version) {
                return true;
            }
            let used_pair = sets
                .iter()
                .any(|set| format!("{}-{}", set.source, set.target) == pair);
            used_pair && !sets.iter().any(|set| set.directory == *directory)
        })
        .collect()
}

// ---- Downloads ----

/// The longest zstd frame header.
const FRAME_HEADER_MAX: usize = 18;

/// One file's download, checked as it arrives: the compressed bytes go in,
/// the decompressed bytes come out for the host to write, and the last call
/// compares both sizes and SHA-256 with the record.
///
/// A clone (which a binding may make to hand the handle over by value)
/// continues the same download: the decoder cannot be copied.
#[export(opaque)]
#[derive(Debug, Clone)]
pub struct TranslationModelDownload {
    state: Arc<Mutex<Download>>,
}

struct Download {
    file: TranslationModelFile,
    decoder: ruzstd::decoding::FrameDecoder,
    started: bool,
    /// Compressed bytes not yet decoded.
    pending: Vec<u8>,
    received: i64,
    produced: i64,
    compressed: Sha256,
    decompressed: Sha256,
    /// Finished, or failed: no more input is taken.
    done: bool,
}

impl std::fmt::Debug for Download {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Download")
            .field("name", &self.file.name)
            .field("received", &self.received)
            .field("produced", &self.produced)
            .field("done", &self.done)
            .finish()
    }
}

impl TranslationModelDownload {
    fn lock(&self) -> MutexGuard<'_, Download> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn hex(digest: &[u8]) -> String {
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

impl Download {
    fn push(&mut self, bytes: &[u8], last: bool) -> Result<Vec<u8>, TranslationModelError> {
        use TranslationModelError as E;
        if self.done {
            return Err(E::FileFinished);
        }
        self.received = self.received.saturating_add(bytes.len() as i64);
        if self.received > self.file.size {
            return Err(E::FileTooLarge);
        }
        self.compressed.update(bytes);
        self.pending.extend_from_slice(bytes);
        let mut output = Vec::new();
        if !self.started {
            if self.pending.len() < FRAME_HEADER_MAX && !last {
                return Ok(output);
            }
            let mut header = self.pending.as_slice();
            self.decoder.init(&mut header).map_err(|_| E::FileCorrupt)?;
            let consumed = self.pending.len() - header.len();
            self.pending.drain(..consumed);
            self.started = true;
        }
        // A block needs at least its 3-byte header. The decoder reports 4
        // bytes read for a frame's trailing checksum even when fewer have
        // arrived; those wait for the next push.
        while self.pending.len() >= 3 && !self.decoder.is_finished() {
            let (read, _) = self
                .decoder
                .decode_from_to(&self.pending, &mut [])
                .map_err(|_| E::FileCorrupt)?;
            if read == 0 || read > self.pending.len() {
                break;
            }
            self.pending.drain(..read);
            self.collect(&mut output)?;
        }
        self.collect(&mut output)?;
        if last {
            self.done = true;
            if !self.decoder.is_finished() || !self.pending.is_empty() {
                return Err(E::FileCorrupt);
            }
            let compressed = hex(&std::mem::take(&mut self.compressed).finalize());
            let decompressed = hex(&std::mem::take(&mut self.decompressed).finalize());
            if self.received != self.file.size
                || self.produced != self.file.decompressed_size
                || compressed != self.file.sha256
                || decompressed != self.file.decompressed_sha256
            {
                return Err(E::FileMismatch);
            }
        }
        Ok(output)
    }

    fn collect(&mut self, output: &mut Vec<u8>) -> Result<(), TranslationModelError> {
        if let Some(bytes) = self.decoder.collect() {
            self.produced = self.produced.saturating_add(bytes.len() as i64);
            if self.produced > self.file.decompressed_size {
                return Err(TranslationModelError::FileTooLarge);
            }
            self.decompressed.update(&bytes);
            output.extend_from_slice(&bytes);
        }
        Ok(())
    }
}

/// Starts checking one file's download.
#[export]
pub fn translation_model_download_new(file: TranslationModelFile) -> Arc<TranslationModelDownload> {
    Arc::new(TranslationModelDownload {
        state: Arc::new(Mutex::new(Download {
            file,
            decoder: ruzstd::decoding::FrameDecoder::new(),
            started: false,
            pending: Vec::new(),
            received: 0,
            produced: 0,
            compressed: Sha256::new(),
            decompressed: Sha256::new(),
            done: false,
        })),
    })
}

/// Takes the next compressed bytes as they arrived and returns the
/// decompressed bytes they complete, which the host appends to the file it
/// writes. With `last`, the download is complete: both sizes and SHA-256
/// must then be the record's, or the host deletes what it wrote. Any error
/// ends the download.
#[export]
pub fn translation_model_download_push(
    download: &TranslationModelDownload,
    bytes: Vec<u8>,
    last: bool,
) -> Result<Vec<u8>, TranslationModelError> {
    let mut state = download.lock();
    let result = state.push(&bytes, last);
    if result.is_err() {
        state.done = true;
    }
    result
}

/// The compressed and decompressed bytes so far, for progress.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TranslationModelProgress {
    pub received: i64,
    pub size: i64,
    pub decompressed: i64,
}

/// A download's progress.
#[export]
pub fn translation_model_download_progress(
    download: &TranslationModelDownload,
) -> TranslationModelProgress {
    let state = download.lock();
    TranslationModelProgress {
        received: state.received,
        size: state.file.size,
        decompressed: state.produced,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ruzstd::encoding::{CompressionLevel, compress_to_vec};

    #[test]
    fn downloads_name_no_browser() {
        // The attachments CDN refuses a User-Agent naming Chrome (#1951).
        let agent = translation_model_limits().user_agent;
        assert!(!agent.is_empty());
        assert!(!agent.contains("Chrome/") && !agent.contains("Mozilla/"));
    }

    fn file(compressed: &[u8], decompressed: &[u8]) -> TranslationModelFile {
        TranslationModelFile {
            file_type: TranslationModelFileType::Model,
            name: "model.test.bin".into(),
            url: format!("{ATTACHMENTS_URL}test.zst"),
            size: compressed.len() as i64,
            sha256: hex(&Sha256::digest(compressed)),
            decompressed_size: decompressed.len() as i64,
            decompressed_sha256: hex(&Sha256::digest(decompressed)),
            path: "translation-models/ja-en/3.1-base-memory/model.test.bin".into(),
        }
    }

    /// Text long enough for several zstd blocks (128 KiB each).
    fn sample() -> Vec<u8> {
        (0..60_000u32)
            .flat_map(|index| {
                format!("line {index} {}\n", index.wrapping_mul(2_654_435_761) % 997).into_bytes()
            })
            .collect()
    }

    fn download_in_chunks(
        compressed: &[u8],
        decompressed: &[u8],
        chunk: usize,
    ) -> Result<Vec<u8>, TranslationModelError> {
        let download = translation_model_download_new(file(compressed, decompressed));
        let mut output = Vec::new();
        let chunks: Vec<&[u8]> = compressed.chunks(chunk).collect();
        for (index, bytes) in chunks.iter().enumerate() {
            let last = index + 1 == chunks.len();
            output.extend(translation_model_download_push(
                &download,
                bytes.to_vec(),
                last,
            )?);
        }
        Ok(output)
    }

    #[test]
    fn any_chunking_gives_the_file() {
        let plain = sample();
        for level in [CompressionLevel::Uncompressed, CompressionLevel::Fastest] {
            let packed = compress_to_vec(plain.as_slice(), level);
            for chunk in [1, 2, 3, 7, 17, 4096, 65_536, 200_000, packed.len()] {
                assert_eq!(
                    download_in_chunks(&packed, &plain, chunk).unwrap(),
                    plain,
                    "chunk {chunk}"
                );
            }
        }
    }

    #[test]
    fn an_empty_last_push_finishes() {
        let plain = sample();
        let packed = compress_to_vec(plain.as_slice(), CompressionLevel::Fastest);
        let download = translation_model_download_new(file(&packed, &plain));
        let mut output = translation_model_download_push(&download, packed.clone(), false).unwrap();
        output.extend(translation_model_download_push(&download, Vec::new(), true).unwrap());
        assert_eq!(output, plain);
        assert_eq!(
            translation_model_download_push(&download, Vec::new(), true),
            Err(TranslationModelError::FileFinished)
        );
        let progress = translation_model_download_progress(&download);
        assert_eq!(progress.received, packed.len() as i64);
        assert_eq!(progress.decompressed, plain.len() as i64);
    }

    #[test]
    fn an_error_ends_the_download() {
        let plain = sample();
        let packed = compress_to_vec(plain.as_slice(), CompressionLevel::Fastest);
        let mut record = file(&packed, &plain);
        record.size -= 1;
        let download = translation_model_download_new(record);
        assert_eq!(
            translation_model_download_push(&download, packed, false),
            Err(TranslationModelError::FileTooLarge)
        );
        assert_eq!(
            translation_model_download_push(&download, Vec::new(), true),
            Err(TranslationModelError::FileFinished)
        );
    }

    #[test]
    fn decompressed_bytes_are_bounded_as_they_arrive() {
        let plain = sample();
        let packed = compress_to_vec(plain.as_slice(), CompressionLevel::Fastest);
        let mut record = file(&packed, &plain);
        record.decompressed_size = 1000;
        let download = translation_model_download_new(record);
        assert_eq!(
            translation_model_download_push(&download, packed, false),
            Err(TranslationModelError::FileTooLarge)
        );
    }

    #[test]
    fn records_over_the_limit_are_refused() {
        let body = format!(
            "{{\"data\":[],\"pad\":\"{}\"}}",
            "x".repeat(RECORDS_MAX_BYTES)
        );
        assert_eq!(
            translation_model_choice(body.clone(), "ja".into(), "en".into(), true),
            Err(TranslationModelError::RecordsTooLarge)
        );
        assert_eq!(translation_model_records_accepted(body.into_bytes()), None);
        let fits = format!(
            "{{\"data\":[],\"pad\":\"{}\"}}",
            "x".repeat(RECORDS_MAX_BYTES - 20)
        );
        assert_eq!(fits.len(), RECORDS_MAX_BYTES);
        assert!(translation_model_records_accepted(fits.into_bytes()).is_some());
    }

    #[test]
    fn versions_and_languages() {
        assert_eq!(parse_version("3.1"), Some((3, 1)));
        assert_eq!(parse_version("3.0a1"), None);
        assert_eq!(parse_version("3"), None);
        assert!(is_language("zh-Hant"));
        assert!(!is_language("zh-hant"));
        assert!(!is_language("EN"));
        assert!(!is_safe_name(".."));
        assert!(!is_safe_name("a/b"));
    }
}
