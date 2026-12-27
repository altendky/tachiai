//! The models' lifecycle on a device (#1751; #950, #991): when the shared
//! translator's records list is fetched, when a pair's model set is
//! downloaded or tried again, which sets stay loaded, and when the text
//! recognizer's models are downloaded, from the iPhone's `BergamotEngine`
//! and `FrameTextModels`. The host does the requests, the files and the
//! engine calls, keeps the work it started (tasks, promises) by the same
//! keys and tells the state what happened; the state decides what the host
//! does next. No text, translation or address passes through here.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, MutexGuard};

use crate::export;

use super::{
    frame_text_model_download_due, translation_model_download_due, translation_model_records_due,
};

/// The most sets kept loaded: a pair through English needs two.
const LOADED_MAX: usize = 2;

/// What the host does about the records list.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TranslationModelRecordsStep {
    /// Use the list it has, if any: it is current, no switch is on, or the
    /// last fetch failed recently.
    Keep,
    /// A fetch is under way: wait for it, then use the list.
    Wait,
    /// Fetch it now, then report `RecordsDone`.
    Fetch,
}

/// What the host does about a set's files.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TranslationModelInstallStep {
    /// They are installed.
    Ready,
    /// No switch is on, or the last download for the pair failed within
    /// `retry_after_ms`: the set cannot be installed now.
    NotDue,
    /// Its download is under way: wait for it.
    Wait,
    /// Download it now, then report `InstallDone`.
    Download,
}

/// What the host does to use an installed set.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TranslationModelLoadStep {
    /// It is loaded: use it, now the most recently used.
    Loaded,
    /// Load it, then report `Loaded`.
    Load,
}

/// One change to the translator's models, or one question about them.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TranslationModelLifecycleOperation {
    /// The records list the host read from its storage on first use, and
    /// when it was written (None without one).
    RecordsStored { fetched_at_ms: Option<i64> },
    /// The records list is needed now; `enabled` while a translation
    /// switch is on.
    Records { enabled: bool, now_ms: i64 },
    /// The fetch the state asked for ended: `fetched` when its list was
    /// accepted and stored.
    RecordsDone { fetched: bool, now_ms: i64 },
    /// A set of the pair `source` to `target` (as the host asked for
    /// them) is needed on the device; `installed` when its marker is its
    /// own (`translation_model_installed`).
    Install {
        source: String,
        target: String,
        directory: String,
        installed: bool,
        enabled: bool,
        now_ms: i64,
    },
    /// The download the state asked for ended: `installed` when every file
    /// is in place and checked. A failure holds the downloads of each pair
    /// that asked for the set meanwhile (the one that started it and those
    /// that waited) for `retry_after_ms`. Nothing else holds a pair: a
    /// preparation refused because the pair is held, no switch is on or the
    /// list is missing does not (#1872).
    InstallDone {
        directory: String,
        installed: bool,
        now_ms: i64,
    },
    /// An installed set is needed to translate.
    Load { directory: String },
    /// The host loaded the set.
    Loaded { directory: String },
    /// The host is about to delete the set's directory
    /// (`translation_model_stale`).
    Removed { directory: String },
    /// Every loaded set is gone with the engine that held them, as when the
    /// desktop app's text engine process ends (#950): each is loaded again
    /// when next needed.
    EngineEnded,
}

/// The answer to one operation.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TranslationModelLifecycleOutcome {
    Records {
        step: TranslationModelRecordsStep,
    },
    Install {
        step: TranslationModelInstallStep,
    },
    Load {
        step: TranslationModelLoadStep,
    },
    /// The loaded sets to unload and forget, least recently used first.
    Unload {
        directories: Vec<String>,
    },
    /// The change is recorded.
    Done,
}

/// The translator's models on one device: the records list's fetches, each
/// pair's last failed download, the downloads under way and the loaded
/// sets.
#[export(opaque)]
#[derive(Debug)]
pub struct TranslationModelLifecycle {
    state: Mutex<Lifecycle>,
}

#[derive(Debug, Clone, Default)]
struct Lifecycle {
    records_fetched_at_ms: Option<i64>,
    records_failed_at_ms: Option<i64>,
    records_fetching: bool,
    /// Each pair's last failed download, by source and target.
    failed_at_ms: HashMap<(String, String), i64>,
    /// Sets being downloaded, by directory, with the pairs that asked for
    /// each meanwhile.
    installing: HashMap<String, HashSet<(String, String)>>,
    /// Loaded sets' directories, least recently used first.
    loaded: Vec<String>,
}

/// The models' state before anything is read, fetched or loaded.
#[export]
pub fn translation_model_lifecycle_new() -> Arc<TranslationModelLifecycle> {
    Arc::new(TranslationModelLifecycle {
        state: Mutex::new(Lifecycle::default()),
    })
}

/// Applies operations in order, answering each.
#[export]
pub fn translation_model_lifecycle_apply(
    state: &TranslationModelLifecycle,
    operations: Vec<TranslationModelLifecycleOperation>,
) -> Vec<TranslationModelLifecycleOutcome> {
    let mut state = state.lock();
    operations
        .into_iter()
        .map(|operation| state.apply(operation))
        .collect()
}

/// The loaded sets' directories, least recently used first.
#[export]
pub fn translation_model_lifecycle_loaded(state: &TranslationModelLifecycle) -> Vec<String> {
    state.lock().loaded.clone()
}

/// A copy with the same contents (a binding hands a new handle over by
/// value).
impl Clone for TranslationModelLifecycle {
    fn clone(&self) -> Self {
        Self {
            state: Mutex::new(self.lock().clone()),
        }
    }
}

impl TranslationModelLifecycle {
    fn lock(&self) -> MutexGuard<'_, Lifecycle> {
        // A panic while held leaves no partial rule to protect; keep serving.
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl Lifecycle {
    fn apply(
        &mut self,
        operation: TranslationModelLifecycleOperation,
    ) -> TranslationModelLifecycleOutcome {
        use TranslationModelLifecycleOperation as O;
        use TranslationModelLifecycleOutcome as Outcome;
        match operation {
            O::RecordsStored { fetched_at_ms } => {
                self.records_fetched_at_ms = fetched_at_ms;
                Outcome::Done
            }
            O::Records { enabled, now_ms } => {
                let due = translation_model_records_due(self.records_fetched_at_ms, now_ms)
                    && translation_model_download_due(enabled, self.records_failed_at_ms, now_ms);
                let step = if !due {
                    TranslationModelRecordsStep::Keep
                } else if self.records_fetching {
                    TranslationModelRecordsStep::Wait
                } else {
                    self.records_fetching = true;
                    TranslationModelRecordsStep::Fetch
                };
                Outcome::Records { step }
            }
            O::RecordsDone { fetched, now_ms } => {
                self.records_fetching = false;
                if fetched {
                    self.records_fetched_at_ms = Some(now_ms);
                    self.records_failed_at_ms = None;
                } else {
                    self.records_failed_at_ms = Some(now_ms);
                }
                Outcome::Done
            }
            O::Install {
                source,
                target,
                directory,
                installed,
                enabled,
                now_ms,
            } => {
                let pair = (source, target);
                let failed = self.failed_at_ms.get(&pair).copied();
                let step = if installed {
                    TranslationModelInstallStep::Ready
                } else if !translation_model_download_due(enabled, failed, now_ms) {
                    TranslationModelInstallStep::NotDue
                } else if let Some(pairs) = self.installing.get_mut(&directory) {
                    pairs.insert(pair);
                    TranslationModelInstallStep::Wait
                } else {
                    self.installing.insert(directory, HashSet::from([pair]));
                    TranslationModelInstallStep::Download
                };
                Outcome::Install { step }
            }
            O::InstallDone {
                directory,
                installed,
                now_ms,
            } => {
                let pairs = self.installing.remove(&directory).unwrap_or_default();
                if !installed {
                    for pair in pairs {
                        self.failed_at_ms.insert(pair, now_ms);
                    }
                }
                Outcome::Done
            }
            O::Load { directory } => {
                let step = match self.loaded.iter().position(|loaded| *loaded == directory) {
                    Some(index) => {
                        let entry = self.loaded.remove(index);
                        self.loaded.push(entry);
                        TranslationModelLoadStep::Loaded
                    }
                    None => TranslationModelLoadStep::Load,
                };
                Outcome::Load { step }
            }
            O::Loaded { directory } => {
                self.loaded.retain(|loaded| *loaded != directory);
                self.loaded.push(directory);
                let excess = self.loaded.len().saturating_sub(LOADED_MAX);
                Outcome::Unload {
                    directories: self.loaded.drain(..excess).collect(),
                }
            }
            O::Removed { directory } => {
                let directories = if self.loaded.contains(&directory) {
                    self.loaded.retain(|loaded| *loaded != directory);
                    vec![directory]
                } else {
                    Vec::new()
                };
                Outcome::Unload { directories }
            }
            O::EngineEnded => Outcome::Unload {
                directories: std::mem::take(&mut self.loaded),
            },
        }
    }
}

/// One change to the text recognizer's models, or one question about them.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameTextModelLifecycleOperation {
    /// The set is needed on the device; `installed` when its marker is its
    /// own (`frame_text_model_installed`), `enabled` while Translate text
    /// in video is on.
    Install {
        installed: bool,
        enabled: bool,
        now_ms: i64,
    },
    /// The download the state asked for ended: `ready` when every file is
    /// in place and checked. A failure holds downloads for
    /// `retry_after_ms`.
    InstallDone { ready: bool, now_ms: i64 },
}

/// The answer to one operation.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FrameTextModelLifecycleOutcome {
    Install {
        step: TranslationModelInstallStep,
    },
    /// The change is recorded.
    Done,
}

/// The text recognizer's models on one device: the download under way and
/// the last failure.
#[export(opaque)]
#[derive(Debug)]
pub struct FrameTextModelLifecycle {
    state: Mutex<FrameLifecycle>,
}

#[derive(Debug, Clone, Default)]
struct FrameLifecycle {
    failed_at_ms: Option<i64>,
    installing: bool,
}

/// The models' state before anything is fetched.
#[export]
pub fn frame_text_model_lifecycle_new() -> Arc<FrameTextModelLifecycle> {
    Arc::new(FrameTextModelLifecycle {
        state: Mutex::new(FrameLifecycle::default()),
    })
}

/// Applies operations in order, answering each.
#[export]
pub fn frame_text_model_lifecycle_apply(
    state: &FrameTextModelLifecycle,
    operations: Vec<FrameTextModelLifecycleOperation>,
) -> Vec<FrameTextModelLifecycleOutcome> {
    let mut state = state.lock();
    operations
        .into_iter()
        .map(|operation| state.apply(operation))
        .collect()
}

/// When the last download failed, or None since one succeeded.
#[export]
pub fn frame_text_model_lifecycle_failed_at(state: &FrameTextModelLifecycle) -> Option<i64> {
    state.lock().failed_at_ms
}

/// A copy with the same contents (a binding hands a new handle over by
/// value).
impl Clone for FrameTextModelLifecycle {
    fn clone(&self) -> Self {
        Self {
            state: Mutex::new(self.lock().clone()),
        }
    }
}

impl FrameTextModelLifecycle {
    fn lock(&self) -> MutexGuard<'_, FrameLifecycle> {
        // A panic while held leaves no partial rule to protect; keep serving.
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

impl FrameLifecycle {
    fn apply(
        &mut self,
        operation: FrameTextModelLifecycleOperation,
    ) -> FrameTextModelLifecycleOutcome {
        use FrameTextModelLifecycleOperation as O;
        match operation {
            O::Install {
                installed,
                enabled,
                now_ms,
            } => {
                let step = if installed {
                    TranslationModelInstallStep::Ready
                } else if !frame_text_model_download_due(enabled, self.failed_at_ms, now_ms) {
                    TranslationModelInstallStep::NotDue
                } else if self.installing {
                    TranslationModelInstallStep::Wait
                } else {
                    self.installing = true;
                    TranslationModelInstallStep::Download
                };
                FrameTextModelLifecycleOutcome::Install { step }
            }
            O::InstallDone { ready, now_ms } => {
                self.installing = false;
                self.failed_at_ms = if ready { None } else { Some(now_ms) };
                FrameTextModelLifecycleOutcome::Done
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn apply(
        state: &TranslationModelLifecycle,
        operation: TranslationModelLifecycleOperation,
    ) -> TranslationModelLifecycleOutcome {
        translation_model_lifecycle_apply(state, vec![operation]).remove(0)
    }

    fn loaded(state: &TranslationModelLifecycle, directory: &str) -> Vec<String> {
        match apply(
            state,
            TranslationModelLifecycleOperation::Loaded {
                directory: directory.to_owned(),
            },
        ) {
            TranslationModelLifecycleOutcome::Unload { directories } => directories,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn the_least_recently_used_set_is_unloaded_past_two() {
        let state = translation_model_lifecycle_new();
        assert!(loaded(&state, "a").is_empty());
        assert!(loaded(&state, "b").is_empty());
        apply(
            &state,
            TranslationModelLifecycleOperation::Load {
                directory: "a".to_owned(),
            },
        );
        assert_eq!(loaded(&state, "c"), ["b"]);
        assert_eq!(translation_model_lifecycle_loaded(&state), ["a", "c"]);
    }

    #[test]
    fn an_ended_engine_unloads_every_set() {
        let state = translation_model_lifecycle_new();
        loaded(&state, "a");
        loaded(&state, "b");
        assert_eq!(
            apply(&state, TranslationModelLifecycleOperation::EngineEnded),
            TranslationModelLifecycleOutcome::Unload {
                directories: vec!["a".to_owned(), "b".to_owned()]
            }
        );
        assert!(translation_model_lifecycle_loaded(&state).is_empty());
        assert_eq!(
            apply(
                &state,
                TranslationModelLifecycleOperation::Load {
                    directory: "a".to_owned(),
                },
            ),
            TranslationModelLifecycleOutcome::Load {
                step: TranslationModelLoadStep::Load
            }
        );
    }

    #[test]
    fn a_clone_has_the_same_contents() {
        let state = translation_model_lifecycle_new();
        loaded(&state, "a");
        let copy = state.clone();
        assert_eq!(translation_model_lifecycle_loaded(&copy), ["a"]);
        let frame = frame_text_model_lifecycle_new();
        frame_text_model_lifecycle_apply(
            &frame,
            vec![FrameTextModelLifecycleOperation::InstallDone {
                ready: false,
                now_ms: 5,
            }],
        );
        assert_eq!(
            frame_text_model_lifecycle_failed_at(&frame.clone()),
            Some(5)
        );
    }
}
