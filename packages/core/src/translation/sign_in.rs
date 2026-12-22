//! Translate a provider's sign-in page (#1936): the header's Translate
//! checkbox, the size of each capture of the page, when the page is captured
//! again, which recognized text is translated and the debug lines. Every
//! implementation that shows a provider's sign-in page uses these rules: it
//! captures the page as shown, recognizes its text on the device and draws
//! the translations over the page where the source text is, as text in the
//! video does (`frame_text_*`). The chips are the video's
//! (`frame_text_requests_*`, `frame_text_chips`, `frame_text_view_box`,
//! `frame_text_chip_place` and `frame_text_chip_text_px`), with the whole
//! page as their area.
//!
//! A capture can show the email being typed. Captures, recognized text and
//! translations pass through here in memory only. The core never logs,
//! stores or sends them, and hosts keep them in memory as well; the lines
//! written here carry fixed names and counts only. Nothing is injected into
//! the page and its DOM is never read.

use crate::{
    DiagnosticField, DiagnosticKey, DiagnosticTag, DiagnosticValue, Text, diagnostic_event_line,
    diagnostic_line, export,
};

use super::frame::{
    FrameTextBlock, FrameTextHeld, FrameTextSize, frame_text_normalized, frame_text_unchanged,
    same_box,
};
use super::letters::kotlin_letter;

// ---- The header's text ----

/// The sign-in header's translation text.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignInTranslationLine {
    /// The header's checkbox.
    Choice,
}

/// The sign-in header's translation wording.
#[export]
pub fn sign_in_translation_text(line: SignInTranslationLine) -> Text {
    Text::from(
        match line {
            SignInTranslationLine::Choice => "Translate",
        }
        .to_owned(),
    )
}

// ---- Tuning ----

/// The tuning of sign-in page translation.
#[export]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SignInTextTuning {
    /// A capture has this many pixels per point of the page…
    pub capture_scale: f64,
    /// …and at most this long an edge, in pixels.
    pub capture_long_edge: i32,
    /// A capture waits until the page has not started or finished loading,
    /// scrolled, zoomed or changed size for this long.
    pub settle_ms: i64,
    /// While the page is still loading, it is captured after this long all
    /// the same, so a page that never finishes is still translated.
    pub load_wait_ms: i64,
    /// Captures are at least this far apart: the throttle.
    pub min_gap_ms: i64,
    /// While nothing moves, the page is captured again this often, for
    /// changes that move nothing, such as the page's own updates.
    pub interval_ms: i64,
    /// Lines shorter than this, in capture pixels, are left as they are.
    pub min_line_height_px: i32,
    /// At most this many blocks are translated from one capture.
    pub max_blocks: i32,
}

const TUNING: SignInTextTuning = SignInTextTuning {
    capture_scale: 2.0,
    capture_long_edge: 1920,
    settle_ms: 500,
    load_wait_ms: 4_000,
    min_gap_ms: 1_000,
    interval_ms: 2_000,
    min_line_height_px: 10,
    max_blocks: 48,
};

/// The tuning of sign-in page translation.
#[export]
pub fn sign_in_text_tuning() -> SignInTextTuning {
    TUNING
}

/// The capture's size in pixels for a page of `width` × `height` points:
/// the tuning's `capture_scale` pixels per point, smaller when that would
/// make its long edge longer than `capture_long_edge`. None for an empty
/// page.
#[export]
pub fn sign_in_text_capture_size(width: i32, height: i32) -> Option<FrameTextSize> {
    if width <= 0 || height <= 0 {
        return None;
    }
    let long_edge = f64::from(width.max(height));
    let scale = TUNING
        .capture_scale
        .min(f64::from(TUNING.capture_long_edge) / long_edge);
    let size = |edge: i32| ((f64::from(edge) * scale).round() as i32).max(1);
    Some(FrameTextSize {
        width: size(width),
        height: size(height),
    })
}

// ---- When to capture ----

/// What happened to the page.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignInTextEvent {
    /// Translation was turned on, or the page was shown with it on.
    Started,
    /// The page started loading another page.
    LoadStarted,
    /// The page finished loading, or failed to.
    Loaded,
    /// The page scrolled, zoomed or changed size, as when the keyboard
    /// shows.
    Moved,
}

/// When the page was last captured and last changed. Start from
/// `sign_in_text_schedule_start`.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SignInTextSchedule {
    /// The page is loading.
    pub loading: bool,
    /// The last event's time.
    pub changed_at_ms: Option<i64>,
    /// When the last capture was taken.
    pub captured_at_ms: Option<i64>,
    /// An event came after the last capture.
    pub changed: bool,
}

/// Nothing captured or seen yet.
#[export]
pub fn sign_in_text_schedule_start() -> SignInTextSchedule {
    SignInTextSchedule {
        loading: false,
        changed_at_ms: None,
        captured_at_ms: None,
        changed: true,
    }
}

/// An event's effect.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SignInTextScheduleUpdate {
    pub schedule: SignInTextSchedule,
    /// The chips are out of place: remove them until the next capture.
    pub clear: bool,
}

/// Notes an event at `now_ms`. Loading and moving remove the chips, which
/// no longer sit over their text; each event puts the next capture off
/// until the page has settled.
#[export]
pub fn sign_in_text_schedule_event(
    schedule: SignInTextSchedule,
    event: SignInTextEvent,
    now_ms: i64,
) -> SignInTextScheduleUpdate {
    let loading = match event {
        SignInTextEvent::LoadStarted => true,
        SignInTextEvent::Loaded => false,
        SignInTextEvent::Started | SignInTextEvent::Moved => schedule.loading,
    };
    SignInTextScheduleUpdate {
        schedule: SignInTextSchedule {
            loading,
            changed_at_ms: Some(now_ms),
            changed: true,
            ..schedule
        },
        clear: event != SignInTextEvent::Started,
    }
}

/// How long after `now_ms` to capture the page, 0 for now: after a change,
/// once the page has settled (`settle_ms`, or `load_wait_ms` while it
/// loads) and at least `min_gap_ms` after the last capture; otherwise
/// `interval_ms` after the last capture.
#[export]
pub fn sign_in_text_schedule_due(schedule: SignInTextSchedule, now_ms: i64) -> i64 {
    let due_at = if schedule.changed {
        let settle = if schedule.loading {
            TUNING.load_wait_ms
        } else {
            TUNING.settle_ms
        };
        let settled = schedule
            .changed_at_ms
            .map_or(now_ms, |at| at.saturating_add(settle));
        let spaced = schedule
            .captured_at_ms
            .map_or(i64::MIN, |at| at.saturating_add(TUNING.min_gap_ms));
        settled.max(spaced)
    } else {
        schedule
            .captured_at_ms
            .map_or(now_ms, |at| at.saturating_add(TUNING.interval_ms))
    };
    due_at.saturating_sub(now_ms).max(0)
}

/// The page was captured at `now_ms`; an event after this one calls for
/// another.
#[export]
pub fn sign_in_text_schedule_captured(
    schedule: SignInTextSchedule,
    now_ms: i64,
) -> SignInTextSchedule {
    SignInTextSchedule {
        captured_at_ms: Some(now_ms),
        changed: false,
        ..schedule
    }
}

// ---- Reading a capture ----

/// What a sign-in page's translation keeps between captures. Start from
/// `sign_in_text_start`; held in memory only.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignInText {
    /// The last capture's `frame_text_signature`.
    pub signature: Option<Vec<i32>>,
    /// The blocks to translate from the last capture read.
    pub held: Vec<FrameTextHeld>,
    pub next_id: i64,
}

/// Nothing read yet.
#[export]
pub fn sign_in_text_start() -> SignInText {
    SignInText {
        signature: None,
        held: Vec::new(),
        next_id: 1,
    }
}

/// One capture, as far as the host has read it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignInTextInput {
    /// The capture's `frame_text_signature`.
    pub signature: Vec<i32>,
    /// What recognition read in the capture (`frame_text_recognized_blocks`),
    /// once `Recognize` asked for it.
    pub recognized: Option<Vec<FrameTextBlock>>,
    /// The page loaded or moved since the last capture read: it is
    /// recognized again even if it looks the same, since a small scroll can
    /// leave the signature within its tolerance while the text moved.
    pub moved: bool,
}

/// The next step of reading one capture. The host calls `sign_in_text_read`
/// again with the same state and the input extended as asked, until `Read`.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SignInTextStep {
    /// The page changed: recognize the capture, then read again with
    /// `recognized`.
    Recognize,
    /// The capture's result.
    Read {
        state: SignInText,
        /// The blocks to translate, in reading order, in capture pixels.
        held: Vec<FrameTextHeld>,
        /// Recognition was skipped: the page looks as it did.
        unchanged: bool,
        /// Blocks recognized in the capture, or reused.
        blocks: i32,
    },
}

/// Reads one capture. Recognition is skipped while the page has not moved
/// and looks as it did at the last capture, whose blocks are kept. Otherwise every recognized
/// block with a letter, whose lines are at least `min_line_height_px` tall,
/// is held at once: the page is captured only once it has settled, so the
/// video's wait for a second sighting is not needed. At most `max_blocks`
/// are held, in reading order. A block with the same text in about the same
/// place as one held before keeps its id, so its chip stays.
#[export]
pub fn sign_in_text_read(state: SignInText, input: SignInTextInput) -> SignInTextStep {
    let SignInText {
        signature,
        held: previous,
        mut next_id,
    } = state;
    if !input.moved && frame_text_unchanged(signature, input.signature.clone()) {
        let blocks = i32::try_from(previous.len()).unwrap_or(i32::MAX);
        return SignInTextStep::Read {
            held: previous.clone(),
            unchanged: true,
            blocks,
            state: SignInText {
                signature: Some(input.signature),
                held: previous,
                next_id,
            },
        };
    }
    let Some(recognized) = input.recognized else {
        return SignInTextStep::Recognize;
    };
    let blocks = i32::try_from(recognized.len()).unwrap_or(i32::MAX);
    let mut held: Vec<FrameTextHeld> = Vec::new();
    for block in recognized {
        if held.len() >= TUNING.max_blocks as usize {
            break;
        }
        let text = frame_text_normalized(block.text);
        if !text.chars().any(kotlin_letter) || block.line_height < TUNING.min_line_height_px {
            continue;
        }
        let id = previous
            .iter()
            .find(|old| {
                old.text == text
                    && same_box(&old.bounds, &block.bounds)
                    && !held.iter().any(|kept| kept.id == old.id)
            })
            .map(|old| old.id)
            .unwrap_or_else(|| {
                next_id += 1;
                next_id - 1
            });
        held.push(FrameTextHeld {
            id,
            text,
            bounds: block.bounds,
            line_height: block.line_height,
            literal: None,
            misses: 0,
        });
    }
    SignInTextStep::Read {
        held: held.clone(),
        unchanged: false,
        blocks,
        state: SignInText {
            signature: Some(input.signature),
            held,
            next_id,
        },
    }
}

// ---- Diagnostics ----

fn number(key: DiagnosticKey, value: i64) -> DiagnosticField {
    DiagnosticField {
        key,
        value: DiagnosticValue::Number { value },
    }
}

fn named(key: DiagnosticKey, value: &str) -> DiagnosticField {
    DiagnosticField {
        key,
        value: DiagnosticValue::Name {
            value: value.to_owned(),
        },
    }
}

fn event(name: &str, fields: Vec<DiagnosticField>) -> String {
    diagnostic_event_line(DiagnosticTag::SignInText, name.to_owned(), fields)
}

/// `TachiaiSignInText state=RUNNING|OFF`: translation started or stopped.
#[export]
pub fn sign_in_text_state_line(running: bool) -> String {
    diagnostic_line(
        DiagnosticTag::SignInText,
        vec![named(
            DiagnosticKey::State,
            if running { "RUNNING" } else { "OFF" },
        )],
    )
}

/// `TachiaiSignInText READ ocr=RECOGNIZED|SKIPPED_UNCHANGED blocks=…
/// stable=… shown=…`: one capture's counts, never its text, sizes or
/// places.
#[export]
pub fn sign_in_text_read_line(unchanged: bool, blocks: i32, held: i32, shown: i32) -> String {
    event(
        "READ",
        vec![
            named(
                DiagnosticKey::Ocr,
                if unchanged {
                    "SKIPPED_UNCHANGED"
                } else {
                    "RECOGNIZED"
                },
            ),
            number(DiagnosticKey::Blocks, blocks.into()),
            number(DiagnosticKey::Stable, held.into()),
            number(DiagnosticKey::Shown, shown.into()),
        ],
    )
}

/// Where reading a capture failed.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignInTextFailure {
    /// No picture of the page was taken.
    Capture,
    /// Its text could not be recognized.
    Recognize,
}

/// `TachiaiSignInText CAPTURE|RECOGNIZE result=FAILED`: no error text,
/// which could describe the page.
#[export]
pub fn sign_in_text_failed_line(failure: SignInTextFailure) -> String {
    event(
        match failure {
            SignInTextFailure::Capture => "CAPTURE",
            SignInTextFailure::Recognize => "RECOGNIZE",
        },
        vec![named(DiagnosticKey::Result, "FAILED")],
    )
}

/// `TachiaiSignInText TRANSLATE result=TRANSLATED|ORIGINAL`.
#[export]
pub fn sign_in_text_translate_line(translated: bool) -> String {
    event(
        "TRANSLATE",
        vec![named(
            DiagnosticKey::Result,
            if translated { "TRANSLATED" } else { "ORIGINAL" },
        )],
    )
}

/// `TachiaiSignInText RESET cause=LOAD|MOVE`: the chips were removed.
#[export]
pub fn sign_in_text_reset_line(event_kind: SignInTextEvent) -> String {
    let cause = match event_kind {
        SignInTextEvent::LoadStarted | SignInTextEvent::Loaded => "LOAD",
        SignInTextEvent::Moved => "MOVE",
        SignInTextEvent::Started => "START",
    };
    event("RESET", vec![named(DiagnosticKey::Cause, cause)])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::viewer::ViewerRect;

    fn rect(left: i32, top: i32, width: i32, height: i32) -> ViewerRect {
        ViewerRect {
            left,
            top,
            width,
            height,
        }
    }

    fn block(text: &str, bounds: ViewerRect, line_height: i32) -> FrameTextBlock {
        FrameTextBlock {
            text: text.to_owned(),
            bounds,
            line_height,
            lines: Vec::new(),
            reading: None,
        }
    }

    fn read(state: SignInText, signature: Vec<i32>, blocks: Vec<FrameTextBlock>) -> SignInTextStep {
        match sign_in_text_read(
            state.clone(),
            SignInTextInput {
                signature: signature.clone(),
                recognized: None,
                moved: false,
            },
        ) {
            SignInTextStep::Recognize => sign_in_text_read(
                state,
                SignInTextInput {
                    signature,
                    recognized: Some(blocks),
                    moved: false,
                },
            ),
            read => read,
        }
    }

    fn held(step: &SignInTextStep) -> (SignInText, Vec<(i64, String)>) {
        match step {
            SignInTextStep::Read { state, held, .. } => (
                state.clone(),
                held.iter()
                    .map(|entry| (entry.id, entry.text.clone()))
                    .collect(),
            ),
            SignInTextStep::Recognize => panic!("not read"),
        }
    }

    #[test]
    fn the_checkbox_says_translate() {
        assert_eq!(
            sign_in_translation_text(SignInTranslationLine::Choice),
            Text::from("Translate".to_owned())
        );
    }

    #[test]
    fn captures_are_twice_the_points_up_to_the_long_edge() {
        assert_eq!(
            sign_in_text_capture_size(390, 700),
            Some(FrameTextSize {
                width: 780,
                height: 1400
            })
        );
        assert_eq!(
            sign_in_text_capture_size(1366, 1024),
            Some(FrameTextSize {
                width: 1920,
                height: 1439
            })
        );
        assert_eq!(sign_in_text_capture_size(0, 700), None);
    }

    #[test]
    fn a_page_is_captured_once_it_settles() {
        let start = sign_in_text_schedule_start();
        let started = sign_in_text_schedule_event(start, SignInTextEvent::Started, 1_000);
        assert!(!started.clear);
        assert_eq!(sign_in_text_schedule_due(started.schedule, 1_000), 500);
        let moved = sign_in_text_schedule_event(started.schedule, SignInTextEvent::Moved, 1_300);
        assert!(moved.clear);
        assert_eq!(sign_in_text_schedule_due(moved.schedule, 1_400), 400);
        let captured = sign_in_text_schedule_captured(moved.schedule, 1_800);
        // Nothing moved: again after the interval.
        assert_eq!(sign_in_text_schedule_due(captured, 1_800), 2_000);
        // A move soon after a capture waits for the throttle too.
        let moved = sign_in_text_schedule_event(captured, SignInTextEvent::Moved, 1_900);
        assert_eq!(sign_in_text_schedule_due(moved.schedule, 2_400), 400);
        assert_eq!(sign_in_text_schedule_due(moved.schedule, 3_000), 0);
    }

    #[test]
    fn a_loading_page_waits_for_its_end_or_the_load_wait() {
        let loading = sign_in_text_schedule_event(
            sign_in_text_schedule_start(),
            SignInTextEvent::LoadStarted,
            0,
        );
        assert!(loading.clear && loading.schedule.loading);
        assert_eq!(sign_in_text_schedule_due(loading.schedule, 0), 4_000);
        let loaded = sign_in_text_schedule_event(loading.schedule, SignInTextEvent::Loaded, 1_000);
        assert!(!loaded.schedule.loading);
        assert_eq!(sign_in_text_schedule_due(loaded.schedule, 1_000), 500);
    }

    #[test]
    fn only_text_with_letters_of_a_readable_size_is_held() {
        let step = read(
            sign_in_text_start(),
            vec![1],
            vec![
                block("メールアドレス", rect(10, 10, 200, 30), 30),
                block("●●●●●●", rect(10, 60, 200, 30), 30),
                block("小さい", rect(10, 100, 60, 8), 8),
                block("  ログイン  ", rect(10, 140, 100, 30), 30),
            ],
        );
        let (_, held) = held(&step);
        assert_eq!(
            held,
            [(1, "メールアドレス".to_owned()), (2, "ログイン".to_owned())]
        );
    }

    #[test]
    fn an_unchanged_page_is_not_read_again_and_ids_follow_their_text() {
        let first = read(
            sign_in_text_start(),
            vec![1],
            vec![block("メール", rect(0, 0, 100, 30), 30)],
        );
        let (state, _) = held(&first);
        let same = sign_in_text_read(
            state.clone(),
            SignInTextInput {
                signature: vec![1],
                recognized: None,
                moved: false,
            },
        );
        assert!(matches!(
            same,
            SignInTextStep::Read {
                unchanged: true,
                ..
            }
        ));
        // After a move the same-looking page is read again.
        let moved = sign_in_text_read(
            state.clone(),
            SignInTextInput {
                signature: vec![1],
                recognized: None,
                moved: true,
            },
        );
        assert_eq!(moved, SignInTextStep::Recognize);
        let changed = read(
            state,
            vec![200],
            vec![
                block("パスワード", rect(0, 50, 100, 30), 30),
                block("メール", rect(2, 1, 100, 30), 30),
            ],
        );
        let (_, held) = held(&changed);
        assert_eq!(
            held,
            [(2, "パスワード".to_owned()), (1, "メール".to_owned())]
        );
    }

    #[test]
    fn lines_carry_only_names_and_counts() {
        assert_eq!(
            sign_in_text_read_line(false, 5, 3, 2),
            "TachiaiSignInText READ ocr=RECOGNIZED blocks=5 stable=3 shown=2"
        );
        assert_eq!(
            sign_in_text_state_line(true),
            "TachiaiSignInText state=RUNNING"
        );
        assert_eq!(
            sign_in_text_failed_line(SignInTextFailure::Capture),
            "TachiaiSignInText CAPTURE result=FAILED"
        );
    }
}
