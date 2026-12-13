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
    /// References to those files: every representation's use of a file
    /// counts, so twice the files lets two share each.
    pub generated_references: i32,
}

/// The most one DASH manifest may declare.
#[export]
pub fn dash_admission_limits() -> DashAdmissionLimits {
    DashAdmissionLimits {
        segments: SEGMENTS as i32,
        files: FILES as i32,
        url_chars: (FILES * URL_CHARS) as i32,
        generated_references: (FILES * 2) as i32,
    }
}

/// Everything in a manifest besides its segment timelines: periods,
/// adaptation sets, representations, templates, protection and the rest.
const STRUCTURE_BYTES: i64 = 256 * 1024;
const STRUCTURE_ELEMENTS: i64 = 8192;
/// One uncompressed timeline entry at most: an `<S>` element with a 16-digit
/// start and duration, its repeat and its indentation.
const TIMELINE_ENTRY_BYTES: i64 = 64;
/// How many manifests a source may load: a replay's (static) in all, its
/// one load and that load's retries (#1279), and a live (dynamic) one's in
/// any minute, one a second. Every attempt is a load.
const STATIC_LOADS: i32 = 1 + super::media_retry::RETRIES;
const LIVE_LOADS_PER_MINUTE: i32 = 60;

/// The bounds on one DASH manifest's document and its loads, which both
/// players check before the SDK parses it (#1276). The size and element
/// count follow from [`dash_admission_limits`]: a manifest whose timelines
/// are written out one entry per segment, up to the most files a manifest
/// may declare, fits.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct DashManifestLimits {
    /// UTF-8 bytes of one manifest: its structure, and one timeline entry for
    /// each file a manifest may declare.
    pub bytes: i32,
    /// XML elements, counted the same way.
    pub elements: i32,
    /// Nesting depth, the root element at 1.
    pub depth: i32,
    /// Attributes of one element, not counting namespace declarations.
    pub attributes: i32,
    /// Periods of one manifest.
    pub periods: i32,
    /// Representations of one manifest, in all its periods.
    pub representations: i32,
    /// Base URLs one representation (or one segment reference) resolves to.
    pub base_urls: i32,
    /// `BaseURL` elements of one manifest.
    pub base_url_elements: i32,
    /// Distinct default key IDs of a protected manifest.
    pub key_ids: i32,
    /// Loads of a replay's (static) manifest, each attempt counted: one
    /// load and its retries.
    pub static_loads: i32,
    /// Loads of a live (dynamic) manifest in any minute.
    pub live_loads_per_minute: i32,
}

/// The bounds on one DASH manifest's document and its loads.
#[export]
pub fn dash_manifest_limits() -> DashManifestLimits {
    DashManifestLimits {
        bytes: (STRUCTURE_BYTES + FILES * TIMELINE_ENTRY_BYTES) as i32,
        elements: (STRUCTURE_ELEMENTS + FILES) as i32,
        depth: 32,
        attributes: 64,
        periods: 16,
        representations: 64,
        base_urls: 16,
        base_url_elements: 64,
        key_ids: 16,
        static_loads: STATIC_LOADS,
        live_loads_per_minute: LIVE_LOADS_PER_MINUTE,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An ABEMA-shaped manifest: two protected adaptation sets and
    /// `representations` representations, each with its own timeline
    /// written out one entry per segment, with 15-digit start times.
    fn uncompressed(representations: usize, segments: usize) -> (usize, usize) {
        let mut text = String::from(
            "<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<MPD xmlns=\"urn:mpeg:dash:schema:mpd:2011\" \
             xmlns:cenc=\"urn:mpeg:cenc:2013\" type=\"static\" mediaPresentationDuration=\"PT86400S\" \
             minBufferTime=\"PT4S\">\n\t<Period id=\"0\" start=\"PT0S\">\n",
        );
        let mut elements = 2;
        for (set, count) in [(0, representations - 1), (1, 1)] {
            text += &format!(
                "\t\t<AdaptationSet id=\"{set}\" contentType=\"video\" segmentAlignment=\"true\">\n\
                 \t\t\t<ContentProtection schemeIdUri=\"urn:mpeg:dash:mp4protection:2011\" value=\"cenc\" \
                 cenc:default_KID=\"00112233-4455-6677-8899-aabbccddeeff\"/>\n"
            );
            elements += 2;
            for index in 0..count {
                text += &format!(
                    "\t\t\t<Representation id=\"r{set}{index}\" mimeType=\"video/mp4\" \
                     codecs=\"avc1.640028\" bandwidth=\"8000000\" width=\"1920\" height=\"1080\">\n\
                     \t\t\t\t<SegmentTemplate timescale=\"90000\" initialization=\"$RepresentationID$/init.mp4\" \
                     media=\"$RepresentationID$/$Time$.mp4\">\n\t\t\t\t\t<SegmentTimeline>\n"
                );
                elements += 3;
                for segment in 0..segments {
                    let start = 153_000_000_000_000_u64 + segment as u64 * 180_000;
                    text += &format!("\t\t\t\t\t\t<S t=\"{start}\" d=\"180000\" />\n");
                }
                elements += segments;
                text += "\t\t\t\t\t</SegmentTimeline>\n\t\t\t\t</SegmentTemplate>\n\t\t\t</Representation>\n";
            }
            text += "\t\t</AdaptationSet>\n";
        }
        text += "\t</Period>\n</MPD>\n";
        (text.len(), elements)
    }

    /// Whether a manifest the admission limits admit fits the manifest limits.
    fn fits_document(representations: usize, segments: usize) -> bool {
        let admission = dash_admission_limits();
        let manifest = dash_manifest_limits();
        assert!(segments <= admission.segments as usize);
        assert!((segments + 1) * representations <= admission.files as usize);
        let (bytes, elements) = uncompressed(representations, segments);
        bytes <= manifest.bytes as usize && elements <= manifest.elements as usize
    }

    #[test]
    fn uncompressed_timelines_the_admission_limits_admit_fit() {
        // 8 h of 2 s segments in ten representations.
        assert!(fits_document(10, 14_400));
        // 24 h of 5 s segments in ten, and of 2 s segments in four.
        assert!(fits_document(10, 17_280));
        assert!(fits_document(4, 43_200));
        // 8 h of 2 s segments in twelve: the most files.
        assert!(fits_document(12, 14_400));
    }

    #[test]
    fn manifest_limits_fit_javascript_and_kotlin_integers() {
        let limits = dash_manifest_limits();
        assert_eq!((limits.bytes, limits.elements), (11_322_112, 181_004));
    }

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
