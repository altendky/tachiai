//! How much one DASH manifest may declare (#1276): the segments of one
//! representation, and the distinct files of the whole manifest with their
//! URLs' characters. Android's player (`BoundedDashManifestParser`,
//! `DeclaredDashMediaPolicy`) and the browser's (`AbemaDashPolicy`) admit
//! exactly the declared files and keep them in memory, so these limits bound
//! that memory. They are derived from durations, not counts, so that the
//! longest provider programmes are admitted on every platform alike.

use crate::export;

/// The longest window one representation may describe: a replay's whole
/// presentation or a live DVR window, 24 h.
const WINDOW_MS: i64 = 24 * 60 * 60 * 1000;
/// The shortest average segment the limits budget for, 2 s.
const SEGMENT_MS: i64 = 2_000;
/// The longest programme a manifest may describe in all its representations,
/// 8 h: a sumo day runs about 7 h 40 min.
const PROGRAMME_MS: i64 = 8 * 60 * 60 * 1000;
/// The representations such a programme may carry: an observed ABEMA
/// episode manifest had ten.
const REPRESENTATIONS: i64 = 12;
/// The average characters budgeted for one declared file's URL.
const URL_CHARS: i64 = 192;

const SEGMENTS: i64 = WINDOW_MS / SEGMENT_MS;
// Each representation's segments and its initialization file.
const FILES: i64 = (PROGRAMME_MS / SEGMENT_MS + 1) * REPRESENTATIONS;

/// The most one DASH manifest may declare. A manifest that declares more is
/// refused before any of its media is requested.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct DashAdmissionLimits {
    /// Media segments of one representation in the window a player declares
    /// (a static manifest's whole presentation, a live manifest's DVR
    /// window): 24 h of 2 s segments. Also the most one timeline element may
    /// repeat to.
    pub segments: i32,
    /// Distinct files (initialization and media segments) of the whole
    /// manifest: 8 h of 2 s segments in 12 representations, each with its
    /// initialization file. A 24 h window fits in four representations of
    /// 2 s segments, or ten of 5 s. Also the most segment timeline entries
    /// the manifest may expand to.
    pub files: i32,
    /// The characters of those files' URLs together.
    pub url_chars: i32,
}

/// The most one DASH manifest may declare.
#[export]
pub fn dash_admission_limits() -> DashAdmissionLimits {
    DashAdmissionLimits {
        segments: SEGMENTS as i32,
        files: FILES as i32,
        url_chars: (FILES * URL_CHARS) as i32,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fits(hours_x100: i64, segment_ms: i64, representations: i64) -> bool {
        let limits = dash_admission_limits();
        let segments = hours_x100 * 36_000 / segment_ms;
        segments <= i64::from(limits.segments)
            && (segments + 1) * representations <= i64::from(limits.files)
    }

    #[test]
    fn long_programmes_are_admitted() {
        // A sumo day (7 h 40 min) in ABEMA's ten representations of 2 s.
        assert!(fits(767, 2_000, 10));
        // 8 h of 2 s segments in five video representations and one audio.
        assert!(fits(800, 2_000, 6));
        // A 24 h live window: four representations of 2 s, or ten of 5 s.
        assert!(fits(2_400, 2_000, 4));
        assert!(fits(2_400, 5_000, 10));
    }

    #[test]
    fn longer_windows_are_refused() {
        assert!(!fits(2_401, 2_000, 1));
        assert!(!fits(2_400, 2_000, 5));
        assert!(!fits(1_600, 1_000, 10));
    }

    #[test]
    fn limits_fit_javascript_and_kotlin_integers() {
        let limits = dash_admission_limits();
        assert_eq!(
            (limits.segments, limits.files, limits.url_chars),
            (43_200, 172_812, 33_179_904)
        );
    }
}
