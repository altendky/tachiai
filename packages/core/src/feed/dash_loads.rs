//! A player's DASH manifest loads and the files a manifest declares (#1373),
//! one rule for every platform, from Android's `DeclaredDashMediaPolicy.kt`
//! (`DashManifestLoads`, `publishDeclared`). The limits are
//! [`dash_manifest_limits`](super::dash_manifest_limits) and
//! [`dash_admission_limits`](super::dash_admission_limits).
//!
//! The manifest itself, its parsing and the per-URL provider rule stay with
//! the host; it passes the declared files' URLs and its own clock.

use super::{dash_admission_limits, dash_manifest_limits};
use crate::export;

/// The window a live manifest's loads are counted in.
const LOAD_WINDOW_MS: i64 = 60_000;
/// The longest declared file URL, in UTF-16 units.
const MAX_FILE_URL: usize = 2048;

/// A player's manifest loads so far: a replay's count, or the starts of a
/// live manifest's loads in the last minute, oldest first.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DashManifestLoadHistory {
    pub loads: i32,
    pub recent_ms: Vec<i64>,
}

/// Whether one manifest load may open, and the loads after it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct DashManifestLoadStep {
    pub admitted: bool,
    pub loads: DashManifestLoadHistory,
}

/// Whether one more load of a player's manifest may open, counted as each
/// request opens, retries included (Android's `DashManifestLoads.admit`). A
/// replay's (static) manifest opens at most `static_loads` times in all; a
/// refused open still counts. A live (dynamic) one opens at most
/// `live_loads_per_minute` times in any minute of the host's monotonic
/// clock, `now_ms`; a refused open is not recorded. `loads` is `None` for a
/// player's first load.
#[export]
pub fn dash_manifest_load(
    loads: Option<DashManifestLoadHistory>,
    dynamic: bool,
    now_ms: i64,
) -> DashManifestLoadStep {
    let limits = dash_manifest_limits();
    let mut loads = loads.unwrap_or(DashManifestLoadHistory {
        loads: 0,
        recent_ms: Vec::new(),
    });
    if !dynamic {
        loads.loads = loads.loads.saturating_add(1);
        return DashManifestLoadStep {
            admitted: loads.loads <= limits.static_loads,
            loads,
        };
    }
    let start = now_ms.saturating_sub(LOAD_WINDOW_MS);
    loads.recent_ms.retain(|at| *at > start);
    let admitted =
        loads.recent_ms.len() < usize::try_from(limits.live_loads_per_minute).unwrap_or(0);
    if admitted {
        loads.recent_ms.push(now_ms);
    }
    DashManifestLoadStep { admitted, loads }
}

/// Whether the files one manifest declares may be published
/// (`DeclaredDashMediaPolicy.publishDeclared`): 1 to `files` URLs, each of
/// at most 2048 UTF-16 units and together at most `url_chars`. The host
/// still checks each URL with its provider's rule and admits a request only
/// for a file its current or previous manifest declared, by exact text.
#[export]
pub fn dash_declared_files_allowed(urls: Vec<String>) -> bool {
    let limits = dash_admission_limits();
    let lengths: Vec<usize> = urls.iter().map(|url| url.encode_utf16().count()).collect();
    (1..=usize::try_from(limits.files).unwrap_or(0)).contains(&urls.len())
        && lengths.iter().all(|length| *length <= MAX_FILE_URL)
        && lengths.iter().sum::<usize>() <= usize::try_from(limits.url_chars).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The file and character caps at their limits, too large for vectors.
    #[test]
    fn declared_files_stop_at_the_admission_limits() {
        let limits = dash_admission_limits();
        let files = usize::try_from(limits.files).unwrap();
        assert!(dash_declared_files_allowed(vec!["a".to_owned(); files]));
        assert!(!dash_declared_files_allowed(vec![
            "a".to_owned();
            files + 1
        ]));
        let longest = usize::try_from(limits.url_chars).unwrap() / MAX_FILE_URL;
        assert!(dash_declared_files_allowed(vec![
            "a".repeat(MAX_FILE_URL);
            longest
        ]));
        assert!(!dash_declared_files_allowed(vec![
            "a".repeat(MAX_FILE_URL);
            longest + 1
        ]));
    }
}
