//! The text recognizer's models for reading text in the video (#1751,
//! #664): which files the shared recognizer (`tachiai-ocr`) needs, where they
//! come from, how a download is checked, where the files are kept and when
//! the host may fetch them.
//!
//! The models are PaddleOCR's PP-OCRv5 mobile detection and recognition
//! models (Apache-2.0) as RapidOCR converts them to ONNX, the conversion the
//! #1751 spike measured; the recognition model carries its character
//! dictionary. They are fetched from RapidOCR's ModelScope repository at a
//! fixed tag, which redirects once to a signed address on ModelScope's
//! download CDN, and checked against the sizes and SHA-256 built in here
//! (user decision, 2026-12-18, #1751). The host does the requests and the
//! file effects; these rules name the files, say which redirect to follow
//! and check every byte that arrives. Frames and text never pass through
//! here.

use std::sync::{Arc, Mutex, MutexGuard};

use sha2::{Digest, Sha256};

use crate::export;
use crate::provider::url::{dns_label, https};

use super::translation_model_retry_due;

/// Where every file's URL starts: RapidOCR's models at tag v3.4.0.
const URL_PREFIX: &str =
    "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.4.0/onnx/PP-OCRv5/";

/// The directory, under the host's own storage, holding every model.
const MODELS_DIRECTORY: &str = "text-recognition-models";

/// This set's directory name: the models and the tag they come from.
const SET_NAME: &str = "pp-ocrv5-mobile-rapidocr-3.4.0";

/// ModelScope's download CDN: one label starting `cdn-` before this
/// (`cdn-lfs-cn-1.modelscope.cn` in December 2026).
const CDN_SUFFIX: &str = ".modelscope.cn";

/// The longest redirect address followed; ModelScope's signed ones are about
/// 310 characters.
const REDIRECT_MAX_CHARS: usize = 2048;

/// The largest file is the 16.6 MB recognition model.
const FILE_MAX_BYTES: i64 = 32 * 1024 * 1024;

/// Where the models come from and the bounds on what is fetched.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextModelLimits {
    /// Every file's URL starts with this.
    pub url_prefix: String,
    /// The largest file downloaded, in bytes.
    pub file_max_bytes: i64,
    /// After a failed download, how long before the next try.
    pub retry_after_ms: i64,
    /// The directory under the host's storage that holds the models.
    pub directory: String,
}

/// Where the models come from and the bounds on what is fetched.
#[export]
pub fn frame_text_model_limits() -> FrameTextModelLimits {
    FrameTextModelLimits {
        url_prefix: URL_PREFIX.to_owned(),
        file_max_bytes: FILE_MAX_BYTES,
        retry_after_ms: super::translation_limits().retry_after_ms,
        directory: MODELS_DIRECTORY.to_owned(),
    }
}

/// What a model file is for.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum FrameTextModelFileType {
    /// Finds the text lines (the recognizer's `detection`).
    Detection,
    /// Reads each line (the recognizer's `recognition`).
    Recognition,
}

/// One model file, with where to fetch it, how to check it and where to
/// keep it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextModelFile {
    pub file_type: FrameTextModelFileType,
    pub name: String,
    pub url: String,
    /// Its size in bytes, and its SHA-256 in lower-case hex.
    pub size: i64,
    pub sha256: String,
    /// Where to keep it, relative to the host's storage: the set's directory
    /// and the name.
    pub path: String,
}

/// The files the text recognizer loads.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextModelSet {
    /// The directory holding its files, relative to the host's storage:
    /// `text-recognition-models/<set>`.
    pub directory: String,
    /// The detection model, then the recognition model.
    pub files: Vec<FrameTextModelFile>,
}

/// The models' files: about 21 MB in all, fetched once.
#[export]
pub fn frame_text_model_set() -> FrameTextModelSet {
    let directory = format!("{MODELS_DIRECTORY}/{SET_NAME}");
    let file = |file_type, location: &str, size, sha256: &str| {
        let name = location.rsplit('/').next().unwrap_or(location).to_owned();
        FrameTextModelFile {
            file_type,
            url: format!("{URL_PREFIX}{location}"),
            size,
            sha256: sha256.to_owned(),
            path: format!("{directory}/{name}"),
            name,
        }
    };
    let files = vec![
        file(
            FrameTextModelFileType::Detection,
            "det/ch_PP-OCRv5_mobile_det.onnx",
            4_819_576,
            "4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae",
        ),
        file(
            FrameTextModelFileType::Recognition,
            "rec/ch_PP-OCRv5_rec_mobile_infer.onnx",
            16_631_306,
            "5825fc7ebf84ae7a412be049820b4d86d77620f204a041697b0494669b1742c5",
        ),
    ];
    FrameTextModelSet { directory, files }
}

/// Whether the host may fetch the models now: only while the user has
/// Translate text in video on, as the translator's models (#643), and not
/// within `retry_after_ms` of the last failure.
#[export]
pub fn frame_text_model_download_due(
    enabled: bool,
    failed_at_ms: Option<i64>,
    now_ms: i64,
) -> bool {
    enabled && failed_at_ms.is_none_or(|failed| translation_model_retry_due(failed, now_ms))
}

/// Whether the host may fetch a set's file: only from the models' address
/// and within `file_max_bytes`. The file is then copied into place through
/// `frame_text_model_download_push`, which checks its size and SHA-256.
#[export]
pub fn frame_text_model_fetch_allowed(file: FrameTextModelFile) -> bool {
    file.url.starts_with(URL_PREFIX) && file.size <= FILE_MAX_BYTES
}

/// The files the text recognizer loads from the installed set, relative to
/// the host's storage as the set's files name them.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextModelEngineFiles {
    pub detection: String,
    pub recognition: String,
}

/// Which of the set's files the recognizer loads as what: the first of
/// each type. None when one is missing.
#[export]
pub fn frame_text_model_engine_files(set: FrameTextModelSet) -> Option<FrameTextModelEngineFiles> {
    let path = |file_type| {
        set.files
            .iter()
            .find(|file| file.file_type == file_type)
            .map(|file| file.path.clone())
    };
    Some(FrameTextModelEngineFiles {
        detection: path(FrameTextModelFileType::Detection)?,
        recognition: path(FrameTextModelFileType::Recognition)?,
    })
}

/// Whether the host may follow a redirect while it fetches the set's
/// files: only from one of the set's own addresses (so at most one redirect
/// per file) to a strict `https` address (no user info, at most `:443`, no
/// odd characters, at most 2048 characters) on ModelScope's download CDN, a
/// host `cdn-<name>.modelscope.cn`. Every other redirect is refused. The
/// address carries a time-limited key: a host never logs or keeps it.
#[export]
pub fn frame_text_model_redirect_allowed(set: FrameTextModelSet, from: String, to: String) -> bool {
    set.files.iter().any(|file| file.url == from)
        && https(&to, REDIRECT_MAX_CHARS).is_some_and(|url| {
            url.host
                .strip_suffix(CDN_SUFFIX)
                .is_some_and(|label| label.starts_with("cdn-") && dns_label(label))
        })
}

/// The marker a host writes as `installed` in the set's directory once
/// every file is in place and checked: the files and their SHA-256, one per
/// line.
#[export]
pub fn frame_text_model_installed_text(set: FrameTextModelSet) -> String {
    let mut text = format!("tachiai text recognition model 1\n{}\n", set.directory);
    for file in &set.files {
        text.push_str(&format!("{} {} {}\n", file.name, file.size, file.sha256));
    }
    text
}

/// Whether the set is installed: its directory's marker (as read, or None
/// without one) is the set's own.
#[export]
pub fn frame_text_model_installed(set: FrameTextModelSet, marker: Option<String>) -> bool {
    marker.is_some_and(|marker| marker == frame_text_model_installed_text(set))
}

/// The entries a host deletes, given those it found directly below
/// `text-recognition-models/` (relative to the host's storage, such as
/// `text-recognition-models/pp-ocrv5-mobile-rapidocr-3.4.0`): every one but
/// the set's own directory. Paths of any other shape are never named.
#[export]
pub fn frame_text_model_stale(set: FrameTextModelSet, entries: Vec<String>) -> Vec<String> {
    entries
        .into_iter()
        .filter(|entry| {
            let parts: Vec<&str> = entry.split('/').collect();
            matches!(parts[..], [root, name] if root == MODELS_DIRECTORY
                && !name.is_empty() && name != "." && name != "..")
                && *entry != set.directory
        })
        .collect()
}

// ---- Downloads ----

/// Why a download was refused. No variant carries a value from the input.
#[export(error)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum FrameTextModelError {
    /// More bytes arrived than the file has.
    FileTooLarge,
    /// The file is complete but its size or SHA-256 differ.
    FileMismatch,
    /// The download was already finished.
    FileFinished,
}

/// One file's download, checked as it arrives: the host writes the bytes it
/// pushes, and the last push compares the size and SHA-256 with the file's.
///
/// A clone (which a binding may make to hand the handle over by value)
/// continues the same download.
#[export(opaque)]
#[derive(Debug, Clone)]
pub struct FrameTextModelDownload {
    state: Arc<Mutex<Download>>,
}

#[derive(Debug)]
struct Download {
    size: i64,
    sha256: String,
    received: i64,
    hash: Sha256,
    /// Finished, or failed: no more input is taken.
    done: bool,
}

impl FrameTextModelDownload {
    fn lock(&self) -> MutexGuard<'_, Download> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// A download's bytes so far.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameTextModelProgress {
    pub received: i64,
    pub size: i64,
}

/// Starts checking one file's download.
#[export]
pub fn frame_text_model_download_new(file: FrameTextModelFile) -> Arc<FrameTextModelDownload> {
    Arc::new(FrameTextModelDownload {
        state: Arc::new(Mutex::new(Download {
            size: file.size,
            sha256: file.sha256,
            received: 0,
            hash: Sha256::new(),
            done: false,
        })),
    })
}

/// Takes the next bytes as they arrived, which the host appends to the file
/// it writes, and returns the progress. With `last`, the download is
/// complete: the size and SHA-256 must then be the file's, or the host
/// deletes what it wrote. Any error ends the download.
#[export]
pub fn frame_text_model_download_push(
    download: &FrameTextModelDownload,
    bytes: Vec<u8>,
    last: bool,
) -> Result<FrameTextModelProgress, FrameTextModelError> {
    let mut state = download.lock();
    if state.done {
        return Err(FrameTextModelError::FileFinished);
    }
    state.received = state.received.saturating_add(bytes.len() as i64);
    if state.received > state.size {
        state.done = true;
        return Err(FrameTextModelError::FileTooLarge);
    }
    state.hash.update(&bytes);
    if last {
        state.done = true;
        let digest: String = std::mem::take(&mut state.hash)
            .finalize()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        if state.received != state.size || digest != state.sha256 {
            return Err(FrameTextModelError::FileMismatch);
        }
    }
    Ok(FrameTextModelProgress {
        received: state.received,
        size: state.size,
    })
}

/// A download's progress.
#[export]
pub fn frame_text_model_download_progress(
    download: &FrameTextModelDownload,
) -> FrameTextModelProgress {
    let state = download.lock();
    FrameTextModelProgress {
        received: state.received,
        size: state.size,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(bytes: &[u8]) -> FrameTextModelFile {
        let sha256 = Sha256::digest(bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        FrameTextModelFile {
            file_type: FrameTextModelFileType::Detection,
            name: "test.onnx".into(),
            url: format!("{URL_PREFIX}det/test.onnx"),
            size: bytes.len() as i64,
            sha256,
            path: format!("{MODELS_DIRECTORY}/{SET_NAME}/test.onnx"),
        }
    }

    #[test]
    fn the_set_names_safe_paths_under_the_prefix() {
        let set = frame_text_model_set();
        assert_eq!(set.files.len(), 2);
        for model in &set.files {
            assert!(model.url.starts_with(URL_PREFIX));
            assert!(model.path.starts_with(&format!("{}/", set.directory)));
            assert!(model.size <= FILE_MAX_BYTES);
            assert_eq!(model.sha256.len(), 64);
        }
    }

    #[test]
    fn any_chunking_checks_the_file() {
        let bytes: Vec<u8> = (0..10_000u32)
            .map(|index| (index * 7 % 251) as u8)
            .collect();
        for chunk in [1, 3, 4096, bytes.len()] {
            let download = frame_text_model_download_new(file(&bytes));
            let chunks: Vec<&[u8]> = bytes.chunks(chunk).collect();
            for (index, part) in chunks.iter().enumerate() {
                let last = index + 1 == chunks.len();
                let progress =
                    frame_text_model_download_push(&download, part.to_vec(), last).unwrap();
                assert_eq!(progress.size, bytes.len() as i64);
            }
            assert_eq!(
                frame_text_model_download_push(&download, Vec::new(), true),
                Err(FrameTextModelError::FileFinished)
            );
        }
    }

    #[test]
    fn a_wrong_or_long_file_fails_and_ends() {
        let bytes = b"model bytes".to_vec();
        let download = frame_text_model_download_new(file(&bytes));
        let mut changed = bytes.clone();
        changed[0] ^= 1;
        assert_eq!(
            frame_text_model_download_push(&download, changed, true),
            Err(FrameTextModelError::FileMismatch)
        );
        let download = frame_text_model_download_new(file(&bytes));
        assert_eq!(
            frame_text_model_download_push(&download, [bytes.clone(), vec![0]].concat(), false),
            Err(FrameTextModelError::FileTooLarge)
        );
        assert_eq!(
            frame_text_model_download_push(&download, Vec::new(), true),
            Err(FrameTextModelError::FileFinished)
        );
        let download = frame_text_model_download_new(file(&bytes));
        assert_eq!(
            frame_text_model_download_push(&download, bytes[..4].to_vec(), true),
            Err(FrameTextModelError::FileMismatch)
        );
    }

    #[test]
    fn only_a_model_address_redirects_and_only_to_the_cdn() {
        let set = frame_text_model_set();
        let model = set.files[1].url.clone();
        let cdn = "https://cdn-lfs-cn-1.modelscope.cn/prod/lfs-objects/58/25/rest?filename=a.onnx&auth_key=1-0-0-ab";
        let allowed = |from: &str, to: &str| {
            frame_text_model_redirect_allowed(set.clone(), from.into(), to.into())
        };
        assert!(allowed(&model, cdn));
        assert!(allowed(
            &set.files[0].url,
            "https://cdn-lfs-us-2.modelscope.cn/x"
        ));
        // From the CDN (a second redirect) or any other address.
        assert!(!allowed(cdn, cdn));
        assert!(!allowed(
            "https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.4.0/onnx/PP-OCRv5/cls/x.onnx",
            cdn
        ));
        assert!(!allowed(&format!("{model}?x"), cdn));
        for to in [
            "http://cdn-lfs-cn-1.modelscope.cn/x",
            "https://www.modelscope.cn/x",
            "https://modelscope.cn/x",
            "https://cdn-lfs-cn-1.modelscope.cn.example.com/x",
            "https://a.cdn-lfs-cn-1.modelscope.cn/x",
            "https://cdn.example.com/x",
            "https://CDN-LFS-CN-1.modelscope.cn/x",
            "https://user@cdn-lfs-cn-1.modelscope.cn/x",
            "https://cdn-lfs-cn-1.modelscope.cn:8443/x",
            "https://cdn-lfs-cn-1.modelscope.cn/a b",
            "https://cdn-lfs-cn-1.modelscope.cn/../x",
            "",
        ] {
            assert!(!allowed(&model, to), "{to}");
        }
        assert!(allowed(&model, "https://cdn-lfs-cn-1.modelscope.cn:443/x"));
        let long = format!("https://cdn-lfs-cn-1.modelscope.cn/{}", "a".repeat(2048));
        assert!(!allowed(&model, &long));
    }
}
