//! One feed's sampling for Translate text in video (#664), shared by every
//! host that reads frames (Android, and the iPhone for #1607): the
//! unchanged-frame signature, turning a recognizer's lines into the blocks
//! the rules work on, each sample's steps from recognition through name
//! pairing to the held text, which held texts to translate and when a
//! translation shows, the ⋯ More item, the chips' style and the
//! diagnostics' lines. Ported from Android (`FrameTextPipeline`,
//! `frameSignature`, `NativePairViewer`, `FrameTextLayer`), whose results
//! are the shared rule.
//!
//! Frames, recognized text and translations pass through here in memory
//! only. The core never logs, stores or sends them; the lines written here
//! carry counts, timings and fixed names only.

use crate::provider::kotlin_space;
use crate::viewer::ViewerRect;
use crate::{
    DiagnosticField, DiagnosticKey, DiagnosticTag, DiagnosticValue, diagnostic_event_line,
    diagnostic_line,
};
use crate::{Text, export};

use super::frame::{
    FrameTextBlock, FrameTextElement, FrameTextFeed, FrameTextHeld, FrameTextLine, FrameTextNotice,
    FrameTextPositionCheck, FrameTextRun, FrameTextStability, bottom, frame_text_block,
    frame_text_enabled, frame_text_notice_text, frame_text_stability_clear,
    frame_text_stability_start, frame_text_stability_update, frame_text_tuning,
    frame_text_unchanged, right,
};
use super::names::{
    FrameTextDetailRead, FrameTextNames, FrameTextNamesStep, FrameTextPairingStats,
    frame_text_names_pair, frame_text_names_start,
};
use super::reading::{kana, kanji};

// ---- The unchanged-frame signature ----

/// The byte order of a frame's 4-byte pixels; alpha is ignored.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameTextPixelFormat {
    Bgra,
    Rgba,
}

/// A frame's signature for `frame_text_unchanged`: the mean luminance (0 to
/// 255) of each cell of the tuning's grid, sampled every
/// `signature_stride` pixels, row by row: a cheap downscaled hash. `pixels`
/// holds `height` rows of `bytes_per_row` bytes, top row first. None when
/// the size and the buffer disagree.
#[export]
pub fn frame_text_signature(
    pixels: Vec<u8>,
    width: i32,
    height: i32,
    bytes_per_row: i32,
    format: FrameTextPixelFormat,
) -> Option<Vec<i32>> {
    let tuning = frame_text_tuning();
    let (columns, rows, stride) = (
        usize::try_from(tuning.signature_columns).ok()?,
        usize::try_from(tuning.signature_rows).ok()?,
        usize::try_from(tuning.signature_stride).ok()?,
    );
    let width = usize::try_from(width).ok().filter(|width| *width > 0)?;
    let height = usize::try_from(height).ok().filter(|height| *height > 0)?;
    let row_bytes = usize::try_from(bytes_per_row).ok()?;
    if row_bytes < width.checked_mul(4)?
        || pixels.len() < row_bytes.checked_mul(height - 1)?.checked_add(width * 4)?
    {
        return None;
    }
    let (red, blue) = match format {
        FrameTextPixelFormat::Rgba => (0, 2),
        FrameTextPixelFormat::Bgra => (2, 0),
    };
    let mut signature = Vec::with_capacity(columns * rows);
    for row in 0..rows {
        for column in 0..columns {
            let x0 = column * width / columns;
            let x1 = ((column + 1) * width / columns).max(x0 + 1).min(width);
            let y0 = row * height / rows;
            let y1 = ((row + 1) * height / rows).max(y0 + 1).min(height);
            let (mut sum, mut count) = (0u64, 0u64);
            for y in (y0..y1).step_by(stride) {
                for x in (x0..x1).step_by(stride) {
                    let at = y * row_bytes + x * 4;
                    let level = (u32::from(pixels[at + red]) * 77
                        + u32::from(pixels[at + 1]) * 150
                        + u32::from(pixels[at + blue]) * 29)
                        >> 8;
                    sum += u64::from(level);
                    count += 1;
                }
            }
            signature.push(sum.checked_div(count).unwrap_or(0) as i32);
        }
    }
    Some(signature)
}

// ---- A recognizer's lines as blocks ----

/// One line as a line recognizer reads it (the shared `TextRecognizer`,
/// #1751), in sample pixels: its text, upright box, whether it is read top
/// to bottom, and each of its characters with its box, in reading order.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextRecognizedLine {
    pub text: String,
    pub bounds: ViewerRect,
    pub vertical: bool,
    pub characters: Vec<FrameTextElement>,
}

/// Which run of a line a character belongs to.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Script {
    Kanji,
    Kana,
    Other,
}

fn script(character: char) -> Script {
    if kanji(character) {
        Script::Kanji
    } else if kana(character) || character == 'ー' || character == '・' {
        Script::Kana
    } else {
        Script::Other
    }
}

fn union(boxes: impl Iterator<Item = ViewerRect>) -> Option<ViewerRect> {
    let boxes: Vec<ViewerRect> = boxes.collect();
    let left = boxes.iter().map(|rect| rect.left).min()?;
    let top = boxes.iter().map(|rect| rect.top).min()?;
    let right = boxes.iter().map(right).max()?;
    let bottom = boxes.iter().map(bottom).max()?;
    Some(ViewerRect {
        left,
        top,
        width: right - left,
        height: bottom - top,
    })
}

/// A line's elements, as Android's recognizer gives words: maximal runs of
/// kanji, of kana (with the long-vowel mark and middle dot) and of anything
/// else, split at white space, each with the union of its characters'
/// boxes. None when the characters do not spell the line.
fn elements(line: &FrameTextRecognizedLine) -> Vec<FrameTextElement> {
    let spelled: String = line
        .characters
        .iter()
        .map(|character| character.text.as_str())
        .collect();
    if spelled != line.text {
        return Vec::new();
    }
    let mut result = Vec::new();
    let mut run: Vec<&FrameTextElement> = Vec::new();
    let mut run_script = Script::Other;
    let mut close = |run: &mut Vec<&FrameTextElement>| {
        if let Some(bounds) = union(run.iter().map(|character| character.bounds)) {
            result.push(FrameTextElement {
                text: run
                    .iter()
                    .map(|character| character.text.as_str())
                    .collect(),
                bounds,
            });
        }
        run.clear();
    };
    for character in &line.characters {
        let mut letters = character.text.chars();
        let (Some(letter), None) = (letters.next(), letters.next()) else {
            // One character each; anything else is kept whole as its own run.
            close(&mut run);
            run.push(character);
            close(&mut run);
            continue;
        };
        if kotlin_space(letter) {
            close(&mut run);
            continue;
        }
        let kind = script(letter);
        if !run.is_empty() && kind != run_script {
            close(&mut run);
        }
        run_script = kind;
        run.push(character);
    }
    close(&mut run);
    result
}

fn line_of(line: &FrameTextRecognizedLine) -> FrameTextLine {
    FrameTextLine {
        text: line.text.clone(),
        bounds: line.bounds,
        elements: elements(line),
    }
}

/// Lines from a line recognizer, each with its words as elements, for a
/// higher-resolution read (`FrameTextDetailRead`). Blank lines are left out.
#[export]
pub fn frame_text_recognized_lines(lines: Vec<FrameTextRecognizedLine>) -> Vec<FrameTextLine> {
    lines
        .iter()
        .filter(|line| !line.text.chars().all(kotlin_space))
        .map(line_of)
        .collect()
}

/// Two lines' heights are this close (the smaller over the larger) to be
/// one block.
const BLOCK_HEIGHT_RATIO: f32 = 0.75;
/// The gap from one line's bottom to the next line's top, in the taller
/// line's heights, within which they are one block.
const BLOCK_MIN_GAP_LINES: f32 = -0.25;
const BLOCK_MAX_GAP_LINES: f32 = 0.6;
/// The next line overlaps the line above it horizontally by at least this
/// fraction of the narrower of the two.
const BLOCK_OVERLAP: f32 = 0.5;

fn horizontal_overlap(a: &ViewerRect, b: &ViewerRect) -> f32 {
    let overlap = right(a).min(right(b)) - a.left.max(b.left);
    let narrower = a.width.min(b.width);
    if overlap <= 0 || narrower <= 0 {
        0.0
    } else {
        overlap as f32 / narrower as f32
    }
}

/// Whether `next` continues the block whose last line is `above`: lines of
/// about the same height, one directly under the other, overlapping.
fn continues(above: &FrameTextRecognizedLine, next: &FrameTextRecognizedLine) -> bool {
    if above.vertical || next.vertical {
        return false;
    }
    let (a, b) = (&above.bounds, &next.bounds);
    let taller = a.height.max(b.height);
    if taller <= 0 || (a.height.min(b.height) as f32) < taller as f32 * BLOCK_HEIGHT_RATIO {
        return false;
    }
    let gap = (b.top - bottom(a)) as f32 / taller as f32;
    (BLOCK_MIN_GAP_LINES..=BLOCK_MAX_GAP_LINES).contains(&gap)
        && horizontal_overlap(a, b) >= BLOCK_OVERLAP
}

/// Blocks from a line recognizer's lines, as Android's recognizer groups
/// lines into blocks: taken from the top, a horizontal line joins the
/// earliest block whose last line is about as tall, directly above it and
/// overlapping it; otherwise it starts a block. A vertical line is a block
/// of its own, whose line height is the column's width, the size of its
/// characters, rather than its length. Each line carries its words as
/// elements, for pairing names with their readings, and blocks keep the
/// order of their first lines. Blank lines are left out.
#[export]
pub fn frame_text_recognized_blocks(lines: Vec<FrameTextRecognizedLine>) -> Vec<FrameTextBlock> {
    let mut sorted: Vec<&FrameTextRecognizedLine> = lines
        .iter()
        .filter(|line| !line.text.chars().all(kotlin_space))
        .collect();
    sorted.sort_by_key(|line| (line.bounds.top, line.bounds.left));
    let mut groups: Vec<Vec<&FrameTextRecognizedLine>> = Vec::new();
    for line in sorted {
        match groups
            .iter_mut()
            .find(|group| group.last().is_some_and(|above| continues(above, line)))
        {
            Some(group) => group.push(line),
            None => groups.push(vec![line]),
        }
    }
    groups
        .iter()
        .filter_map(|group| {
            let bounds = union(group.iter().map(|line| line.bounds))?;
            let block = frame_text_block(
                group.iter().map(|line| line.text.clone()).collect(),
                bounds,
                group.iter().map(|line| line_of(line)).collect(),
            )?;
            match group.as_slice() {
                [line] if line.vertical => Some(FrameTextBlock {
                    line_height: line.bounds.width,
                    ..block
                }),
                _ => Some(block),
            }
        })
        .collect()
}

// ---- One sample ----

/// What one feed's sampling keeps between samples (Android's
/// `FrameTextPipeline` on its worker thread). Start from
/// `frame_text_sampler_start`.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextSampler {
    /// The last frame's signature.
    pub signature: Option<Vec<i32>>,
    /// What the last recognition read, reused while the frame is unchanged.
    pub blocks: Vec<FrameTextBlock>,
    pub stability: FrameTextStability,
    pub names: FrameTextNames,
}

/// Nothing sampled yet.
#[export]
pub fn frame_text_sampler_start() -> FrameTextSampler {
    FrameTextSampler {
        signature: None,
        blocks: Vec::new(),
        stability: frame_text_stability_start(),
        names: frame_text_names_start(),
    }
}

/// Forgets every frame-derived value, as on detach and on any position
/// discontinuity: the next sample starts fresh and text must settle again.
/// Held blocks' ids keep counting.
#[export]
pub fn frame_text_sampler_clear(state: FrameTextSampler) -> FrameTextSampler {
    FrameTextSampler {
        stability: frame_text_stability_clear(state.stability),
        ..frame_text_sampler_start()
    }
}

/// One captured frame, as far as the host has read it.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextSampleInput {
    /// The frame's `frame_text_signature`.
    pub signature: Vec<i32>,
    /// What recognition read in the frame, once `Recognize` asked for it.
    pub recognized: Option<Vec<FrameTextBlock>>,
    /// Names' readings are romanized: the translation target is not
    /// Japanese (`frame_text_romanizes`).
    pub romanize: bool,
    pub frame_width: i32,
    pub frame_height: i32,
    /// Each `ReadDetail` asked for so far, read in order; `lines` is None
    /// when no higher-resolution frame was captured with this one.
    pub detail_reads: Vec<FrameTextDetailRead>,
}

/// The next step of one sample. The host calls `frame_text_sample` again
/// with the same state and the input extended as asked, until `Sampled`.
// A value the bindings copy across once per step, as `FrameTextNamesStep`.
#[allow(clippy::large_enum_variant)]
#[export]
#[derive(Debug, Clone, PartialEq)]
pub enum FrameTextSampleStep {
    /// The frame changed: recognize it, then sample again with `recognized`.
    Recognize,
    /// Read this region (in sample pixels) at a higher resolution, then
    /// sample again with the read added to `detail_reads`.
    ReadDetail { region: ViewerRect },
    /// The sample's result.
    Sampled {
        state: FrameTextSampler,
        /// The held blocks, oldest first, before any glossary.
        held: Vec<FrameTextHeld>,
        /// Whether recognition was skipped for an unchanged frame.
        unchanged: bool,
        /// Blocks read (or reused) in this frame.
        blocks: i32,
        /// The pairing's diagnostics, when the frame had kana-only or short
        /// kanji lines, with the blocks dropped for their height.
        pairing: Option<FrameTextPairingStats>,
        filtered_small: i32,
        /// The next capture should include a higher-resolution frame for a
        /// name's small reading.
        wants_detail: bool,
    },
}

/// One sample (Android's `FrameTextPipeline.process`): recognition is
/// skipped for an unchanged frame, whose last reading is reused; names with
/// a printed reading are paired before the stability and height filters,
/// asking for higher-resolution reads of a changed frame; then only stable
/// text is held. The host applies the feed's glossary to `held`
/// (`frame_text_glossary`).
#[export]
pub fn frame_text_sample(
    state: FrameTextSampler,
    input: FrameTextSampleInput,
) -> FrameTextSampleStep {
    let unchanged = frame_text_unchanged(state.signature.clone(), input.signature.clone());
    let blocks = if unchanged {
        state.blocks
    } else {
        match input.recognized {
            Some(blocks) => blocks,
            None => return FrameTextSampleStep::Recognize,
        }
    };
    let (names, paired, stats) = match frame_text_names_pair(
        state.names,
        blocks.clone(),
        input.romanize,
        input.frame_width,
        input.frame_height,
        !unchanged,
        input.detail_reads,
    ) {
        FrameTextNamesStep::ReadDetail { region } => {
            return FrameTextSampleStep::ReadDetail { region };
        }
        FrameTextNamesStep::Paired {
            state,
            blocks,
            stats,
        } => (state, blocks, stats),
    };
    let update = frame_text_stability_update(state.stability, paired, input.frame_height);
    let relevant = stats.kana_only > 0 || stats.short_kanji > 0;
    FrameTextSampleStep::Sampled {
        held: update.held,
        unchanged,
        blocks: i32::try_from(blocks.len()).unwrap_or(i32::MAX),
        pairing: relevant.then_some(stats),
        filtered_small: update.filtered_small,
        wants_detail: names.wants_detail,
        state: FrameTextSampler {
            signature: Some(input.signature),
            blocks,
            stability: update.state,
            names,
        },
    }
}

// ---- Translations of held text ----

/// Which held texts wait for a translation and which keep their original
/// (Android's `FrameTextPipeline` under its lock). Start from
/// `frame_text_requests_start`.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextRequests {
    /// The held blocks, after the glossary.
    pub held: Vec<FrameTextHeld>,
    /// Texts being translated.
    pub pending: Vec<String>,
    /// Held texts that keep their original (same language, unsure,
    /// unavailable); not asked again while they are held.
    pub originals: Vec<String>,
}

/// Nothing held or asked.
#[export]
pub fn frame_text_requests_start() -> FrameTextRequests {
    FrameTextRequests {
        held: Vec::new(),
        pending: Vec::new(),
        originals: Vec::new(),
    }
}

/// A sample's held blocks and what to translate now.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextRequestsHold {
    pub state: FrameTextRequests,
    /// Texts to translate, each once; the host reports each with
    /// `frame_text_requests_done`.
    pub translate: Vec<String>,
}

/// Holds a sample's blocks (after the glossary). Each held text without a
/// literal is translated once: not when `cached` (the held texts whose
/// translation the host's cache has), already asked, or kept as its
/// original while it stays held.
#[export]
pub fn frame_text_requests_hold(
    state: FrameTextRequests,
    held: Vec<FrameTextHeld>,
    cached: Vec<String>,
) -> FrameTextRequestsHold {
    let FrameTextRequests {
        mut pending,
        mut originals,
        ..
    } = state;
    let mut texts: Vec<&String> = Vec::new();
    for entry in held.iter().filter(|entry| entry.literal.is_none()) {
        if !texts.contains(&&entry.text) {
            texts.push(&entry.text);
        }
    }
    originals.retain(|text| texts.contains(&text));
    let mut translate = Vec::new();
    for text in texts {
        if cached.contains(text) || originals.contains(text) || pending.contains(text) {
            continue;
        }
        pending.push(text.clone());
        translate.push(text.clone());
    }
    FrameTextRequestsHold {
        state: FrameTextRequests {
            held,
            pending,
            originals,
        },
        translate,
    }
}

/// A finished translation's effect.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextRequestsDone {
    pub state: FrameTextRequests,
    /// The chips should be shown again: the text was translated and is
    /// still held.
    pub changed: bool,
}

/// One asked text's answer: a text still held without a translation keeps
/// its original until it is no longer held.
#[export]
pub fn frame_text_requests_done(
    state: FrameTextRequests,
    text: String,
    translated: bool,
) -> FrameTextRequestsDone {
    let FrameTextRequests {
        held,
        mut pending,
        mut originals,
    } = state;
    pending.retain(|asked| *asked != text);
    let still_held = held.iter().any(|entry| entry.text == text);
    if still_held && !translated && !originals.contains(&text) {
        originals.push(text);
    }
    FrameTextRequestsDone {
        changed: translated && still_held,
        state: FrameTextRequests {
            held,
            pending,
            originals,
        },
    }
}

/// An asked text whose translation stopped before it answered: it is no
/// longer pending, and is asked again while it is held.
#[export]
pub fn frame_text_requests_cancelled(state: FrameTextRequests, text: String) -> FrameTextRequests {
    let FrameTextRequests {
        held,
        mut pending,
        originals,
    } = state;
    pending.retain(|asked| *asked != text);
    FrameTextRequests {
        held,
        pending,
        originals,
    }
}

/// A translation from the host's cache.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextTranslated {
    pub text: String,
    pub translation: String,
}

/// A translation ready to show over its source block, in sample pixels.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextChip {
    pub id: i64,
    pub bounds: ViewerRect,
    pub line_height: i32,
    pub text: String,
}

/// The chips: each held block with a literal (a romanized reading or the
/// glossary's forms), or whose translation is ready, oldest first.
#[export]
pub fn frame_text_chips(
    held: Vec<FrameTextHeld>,
    translations: Vec<FrameTextTranslated>,
) -> Vec<FrameTextChip> {
    held.into_iter()
        .filter_map(|entry| {
            let text = entry.literal.clone().or_else(|| {
                translations
                    .iter()
                    .find(|translated| translated.text == entry.text)
                    .map(|translated| translated.translation.clone())
            })?;
            Some(FrameTextChip {
                id: entry.id,
                bounds: entry.bounds,
                line_height: entry.line_height,
                text,
            })
        })
        .collect()
}

// ---- The viewer ----

/// ⋯ More's Translate text in video item for the main pane's feed.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextChoice {
    /// Left out without a main pane's feed.
    pub visible: bool,
    pub enabled: bool,
    pub checked: bool,
    pub label: Text,
}

/// The item (Android's `addFrameTextChoice`): checkable, after Quality and
/// before Layout; for a feed whose frames or surface cannot be read it is
/// disabled, unchecked and says so.
#[export]
pub fn frame_text_choice(
    feed: Option<FrameTextFeed>,
    override_on: Option<bool>,
    surface_readable: bool,
) -> FrameTextChoice {
    let Some(feed) = feed else {
        return FrameTextChoice {
            visible: false,
            enabled: false,
            checked: false,
            label: frame_text_notice_text(FrameTextNotice::Choice),
        };
    };
    let readable = feed.frames_readable && surface_readable;
    FrameTextChoice {
        visible: true,
        enabled: readable,
        checked: readable && frame_text_enabled(Some(feed), override_on),
        label: frame_text_notice_text(if readable {
            FrameTextNotice::Choice
        } else {
            FrameTextNotice::ChoiceUnavailable
        }),
    }
}

/// Choosing the item.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameTextToggle {
    /// The stream's own choice from now on, for this viewer session only.
    pub override_on: bool,
    /// The notice to show.
    pub notice: FrameTextNotice,
}

/// The item turns the feed's current state over and says which way.
#[export]
pub fn frame_text_toggle(feed: FrameTextFeed, override_on: Option<bool>) -> FrameTextToggle {
    let on = !frame_text_enabled(Some(feed), override_on);
    FrameTextToggle {
        override_on: on,
        notice: if on {
            FrameTextNotice::TurnedOn
        } else {
            FrameTextNotice::TurnedOff
        },
    }
}

/// How a chip looks (Android's `FrameTextLayer`): white text on a
/// near-opaque panel, so the source text is replaced, centred, at most
/// `max_lines` lines with the end cut off. Its text size is
/// `frame_text_chip_text_px`.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameTextChipStyle {
    /// The panel's colour as 0xAARRGGBB.
    pub background_argb: i64,
    pub text_argb: i64,
    pub corner_radius_dp: i32,
    pub padding_horizontal_dp: i32,
    pub padding_vertical_dp: i32,
    pub max_lines: i32,
}

/// Android's chip style.
#[export]
pub fn frame_text_chip_style() -> FrameTextChipStyle {
    FrameTextChipStyle {
        background_argb: 0xEB10_1418,
        text_argb: 0xFFFF_FFFF,
        corner_radius_dp: 4,
        padding_horizontal_dp: 6,
        padding_vertical_dp: 2,
        max_lines: 4,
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
    diagnostic_event_line(DiagnosticTag::FrameText, name.to_owned(), fields)
}

/// One sample's numbers; never text.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FrameTextSampleTiming {
    /// Since the last sample started; 0 for the first.
    pub interval_ms: i64,
    pub capture_ms: i64,
    /// None when the frame was unchanged and recognition was skipped.
    pub ocr_ms: Option<i64>,
    pub blocks: i32,
    pub stable: i32,
    pub shown: i32,
    /// Held blocks showing a literal rather than a translation.
    pub romanized: i32,
    /// The capture was at the higher resolution used to read small
    /// readings.
    pub high_res: bool,
}

/// `TachiaiFrameText SAMPLE intervalMs=… captureMs=… ocrMs=… blocks=…
/// stable=… shown=… romanized=…`, with `ocr=SKIPPED_UNCHANGED` in place of
/// `ocrMs` for an unchanged frame and `capture=HIGH_RES` after a
/// higher-resolution capture.
#[export]
pub fn frame_text_sample_line(timing: FrameTextSampleTiming) -> String {
    let mut fields = vec![
        number(DiagnosticKey::IntervalMs, timing.interval_ms),
        number(DiagnosticKey::CaptureMs, timing.capture_ms),
    ];
    match timing.ocr_ms {
        Some(ms) => fields.push(number(DiagnosticKey::OcrMs, ms)),
        None => fields.push(named(DiagnosticKey::Ocr, "SKIPPED_UNCHANGED")),
    }
    fields.extend([
        number(DiagnosticKey::Blocks, timing.blocks.into()),
        number(DiagnosticKey::Stable, timing.stable.into()),
        number(DiagnosticKey::Shown, timing.shown.into()),
        number(DiagnosticKey::Romanized, timing.romanized.into()),
    ]);
    if timing.high_res {
        fields.push(named(DiagnosticKey::Capture, "HIGH_RES"));
    }
    event("SAMPLE", fields)
}

/// `TachiaiFrameText SAMPLE result=FAILED`: no error text, which could
/// describe frame content.
#[export]
pub fn frame_text_sample_failed_line() -> String {
    event("SAMPLE", vec![named(DiagnosticKey::Result, "FAILED")])
}

/// `TachiaiFrameText TRANSLATE ms=… result=TRANSLATED|ORIGINAL`.
#[export]
pub fn frame_text_translate_line(ms: i64, translated: bool) -> String {
    event(
        "TRANSLATE",
        vec![
            number(DiagnosticKey::Ms, ms),
            named(
                DiagnosticKey::Result,
                if translated { "TRANSLATED" } else { "ORIGINAL" },
            ),
        ],
    )
}

/// `TachiaiFrameText PAIRING …`: the pairing's counts and geometry, with
/// the blocks the stability step dropped for their height; an unknown best
/// pairing is left out.
#[export]
pub fn frame_text_pairing_line(stats: FrameTextPairingStats, filtered_small: i32) -> String {
    let mut fields = vec![
        number(DiagnosticKey::Lines, stats.lines.into()),
        number(DiagnosticKey::KanaOnly, stats.kana_only.into()),
        number(DiagnosticKey::ShortKanji, stats.short_kanji.into()),
        number(DiagnosticKey::Paired, stats.paired.into()),
        number(DiagnosticKey::Remembered, stats.remembered.into()),
        number(DiagnosticKey::Unpaired, stats.unpaired.into()),
        number(DiagnosticKey::DetailRegions, stats.detail.into()),
        number(DiagnosticKey::DetailFound, stats.detail_found.into()),
        number(DiagnosticKey::DetailMs, stats.detail_ms),
        number(DiagnosticKey::SameBlock, stats.same_block.into()),
        number(DiagnosticKey::FilteredSmall, filtered_small.into()),
    ];
    for (key, value) in [
        (
            DiagnosticKey::BestOverlapPermille,
            stats.best_overlap_permille,
        ),
        (
            DiagnosticKey::BestGapLinesPermille,
            stats.best_gap_lines_permille,
        ),
        (DiagnosticKey::ReadingHeightPx, stats.reading_height_px),
        (DiagnosticKey::NameHeightPx, stats.name_height_px),
    ] {
        if let Some(value) = value {
            fields.push(number(key, value.into()));
        }
    }
    event("PAIRING", fields)
}

/// `TachiaiFrameText state=RUNNING widthPx=… heightPx=…`, the sample's size
/// when it has one; `state=OFF` on detach.
#[export]
pub fn frame_text_state_line(run: FrameTextRun, sample_width: i32, sample_height: i32) -> String {
    let name = match run {
        FrameTextRun::Off => "OFF",
        FrameTextRun::Running => "RUNNING",
        FrameTextRun::Unavailable => "UNAVAILABLE",
    };
    let mut fields = vec![named(DiagnosticKey::State, name)];
    if sample_width > 0 && sample_height > 0 {
        fields.push(number(DiagnosticKey::WidthPx, sample_width.into()));
        fields.push(number(DiagnosticKey::HeightPx, sample_height.into()));
    }
    diagnostic_line(DiagnosticTag::FrameText, fields)
}

/// Why held text and chips were dropped.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FrameTextResetCause {
    Discontinuity,
    PositionJump,
    PlayerChanged,
}

/// `TachiaiFrameText RESET cause=DISCONTINUITY|POSITION_JUMP|PLAYER_CHANGED`.
#[export]
pub fn frame_text_reset_line(cause: FrameTextResetCause) -> String {
    let name = match cause {
        FrameTextResetCause::Discontinuity => "DISCONTINUITY",
        FrameTextResetCause::PositionJump => "POSITION_JUMP",
        FrameTextResetCause::PlayerChanged => "PLAYER_CHANGED",
    };
    event("RESET", vec![named(DiagnosticKey::Cause, name)])
}

/// The jump check's numbers, as the position-jump and discontinuity lines
/// write them.
fn check_fields(check: &FrameTextPositionCheck) -> Vec<DiagnosticField> {
    vec![
        number(DiagnosticKey::PreviousMs, check.previous_position_ms),
        number(DiagnosticKey::StreamMs, check.position_ms),
        number(DiagnosticKey::ElapsedMs, check.elapsed_ms),
        number(DiagnosticKey::MovedMs, check.moved_ms),
        number(DiagnosticKey::ExpectedMs, check.expected_ms),
        number(DiagnosticKey::DeltaMs, check.delta_ms),
    ]
}

/// `TachiaiFrameText POSITION_JUMP windowStart=KNOWN|UNKNOWN previousMs=…
/// streamMs=… elapsedMs=… movedMs=… expectedMs=… deltaMs=…`: a jump found
/// between samples.
#[export]
pub fn frame_text_position_jump_line(
    check: FrameTextPositionCheck,
    window_start_known: bool,
) -> String {
    let mut fields = vec![named(
        DiagnosticKey::WindowStart,
        if window_start_known {
            "KNOWN"
        } else {
            "UNKNOWN"
        },
    )];
    fields.extend(check_fields(&check));
    event("POSITION_JUMP", fields)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(left: i32, top: i32, width: i32, height: i32) -> ViewerRect {
        ViewerRect {
            left,
            top,
            width,
            height,
        }
    }

    fn recognized(text: &str, bounds: ViewerRect) -> FrameTextRecognizedLine {
        let count = text.chars().count() as i32;
        let step = bounds.width / count.max(1);
        FrameTextRecognizedLine {
            text: text.to_owned(),
            bounds,
            vertical: false,
            characters: text
                .chars()
                .enumerate()
                .map(|(index, character)| FrameTextElement {
                    text: character.to_string(),
                    bounds: rect(
                        bounds.left + index as i32 * step,
                        bounds.top,
                        step,
                        bounds.height,
                    ),
                })
                .collect(),
        }
    }

    #[test]
    fn a_flat_frame_has_its_level_in_every_cell() {
        let pixels: Vec<u8> = [10u8, 20, 30, 255].repeat(64 * 36);
        let rgba = frame_text_signature(pixels.clone(), 64, 36, 256, FrameTextPixelFormat::Rgba)
            .expect("signature");
        assert_eq!(rgba.len(), 32 * 18);
        assert!(
            rgba.iter()
                .all(|level| *level == (10 * 77 + 20 * 150 + 30 * 29) >> 8)
        );
        let bgra = frame_text_signature(pixels, 64, 36, 256, FrameTextPixelFormat::Bgra).unwrap();
        assert!(
            bgra.iter()
                .all(|level| *level == (30 * 77 + 20 * 150 + 10 * 29) >> 8)
        );
        assert_eq!(
            frame_text_signature(vec![0; 10], 64, 36, 256, FrameTextPixelFormat::Rgba),
            None
        );
    }

    #[test]
    fn words_are_runs_of_one_script() {
        let line = recognized("前頭七枚目 若元春8勝", rect(0, 0, 220, 20));
        let words: Vec<String> = elements(&line)
            .into_iter()
            .map(|element| element.text)
            .collect();
        assert_eq!(words, ["前頭七枚目", "若元春", "8", "勝"]);
    }

    #[test]
    fn a_caption_s_two_lines_are_one_block() {
        let blocks = frame_text_recognized_blocks(vec![
            recognized("ロンドン", rect(400, 300, 80, 20)),
            recognized("34年ぶり 大相撲", rect(100, 400, 300, 30)),
            recognized("ロンドン公演が開幕", rect(120, 436, 260, 30)),
        ]);
        let texts: Vec<&str> = blocks.iter().map(|block| block.text.as_str()).collect();
        assert_eq!(texts, ["ロンドン", "34年ぶり 大相撲\nロンドン公演が開幕"]);
    }
}
