//! Pairing a printed reading with the name below it (#664).
//!
//! Pairing runs on recognized lines and elements before the stability and
//! minimum-height filters: a reading only has to pair, it never gets a chip
//! of its own. A name may be a whole short kanji line or a run of kanji
//! elements inside a longer line (for example beside a rank). A reading may
//! be one line or several kana lines on one row (letter-spaced characters).
//! When the reading is too small to read in the sample, a crop above the
//! name is read at a higher resolution, at most a few per sample. Ported
//! from Android's `FrameTextNames`, whose results are the shared rule.
//!
//! Recognized text passes through here in memory only, never logged, stored
//! or sent.

use std::collections::{BTreeMap, BTreeSet};

use crate::export;
use crate::provider::kotlin_space;
use crate::viewer::ViewerRect;

use super::frame::{
    FrameTextBlock, FrameTextElement, FrameTextLine, bottom, coerce, right, same_box,
};
use super::reading::{MAX_NAME_KANJI, regex_space};
use super::{japanese_kana_only, japanese_kanji_only, japanese_short_kanji_only, romanize_kana};

/// Android's tuning for pairing names with their readings.
#[export]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FrameTextNameTuning {
    /// The reading must cover at least this fraction of the narrower width
    /// of the two.
    pub reading_overlap: f64,
    /// The gap between the reading's bottom and the name's top, in name
    /// heights.
    pub min_gap_lines: f64,
    pub max_gap_lines: f64,
    /// Crops read at a higher resolution per sample.
    pub max_detail_regions: i32,
    /// Samples a remembered pairing survives without its name.
    pub max_misses: i32,
    /// The most kanji a name may have.
    pub max_name_kanji: i32,
}

const TUNING: FrameTextNameTuning = FrameTextNameTuning {
    reading_overlap: 0.6,
    min_gap_lines: -0.5,
    max_gap_lines: 1.0,
    max_detail_regions: 3,
    max_misses: 2,
    max_name_kanji: MAX_NAME_KANJI as i32,
};

/// Android's tuning for pairing names with their readings.
#[export]
pub fn frame_text_name_tuning() -> FrameTextNameTuning {
    TUNING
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

/// Horizontal overlap as a fraction of the narrower box.
fn horizontal_overlap(a: &ViewerRect, b: &ViewerRect) -> f32 {
    let overlap = right(a).min(right(b)) - a.left.max(b.left);
    let narrower = a.width.min(b.width);
    if overlap <= 0 || narrower <= 0 {
        0.0
    } else {
        overlap as f32 / narrower as f32
    }
}

/// Gap from the reading's bottom to the name's top, in name heights;
/// negative when they overlap.
fn reading_gap_lines(reading: &ViewerRect, name: &ViewerRect) -> f32 {
    (name.top - bottom(reading)) as f32 / name.height.max(1) as f32
}

/// The kana lines that form the reading directly above `name`: lines above
/// it within the allowed gap whose centres lie over the name (with a margin
/// of half its height), on the row nearest the name, left to right. None
/// when they do not cover enough of the name's width.
fn reading_lines_above<'a>(
    name: &ViewerRect,
    kana: &[&'a FrameTextLine],
) -> Option<Vec<&'a FrameTextLine>> {
    let margin = name.height / 2;
    let near: Vec<&FrameTextLine> = kana
        .iter()
        .copied()
        .filter(|line| {
            let center = line.bounds.left + line.bounds.width / 2;
            let gap = reading_gap_lines(&line.bounds, name);
            line.bounds.top < name.top
                && (name.left - margin..=right(name) + margin).contains(&center)
                && gap >= TUNING.min_gap_lines as f32
                && gap <= TUNING.max_gap_lines as f32
        })
        .collect();
    let mut anchor: Option<&FrameTextLine> = None;
    for line in &near {
        if anchor.is_none_or(|best| bottom(&line.bounds) > bottom(&best.bounds)) {
            anchor = Some(line);
        }
    }
    let anchor = anchor?;
    let mut row: Vec<&FrameTextLine> = near
        .iter()
        .copied()
        .filter(|line| {
            let shared = bottom(&line.bounds).min(bottom(&anchor.bounds))
                - line.bounds.top.max(anchor.bounds.top);
            shared >= line.bounds.height.min(anchor.bounds.height) / 2
        })
        .collect();
    row.sort_by_key(|line| line.bounds.left);
    let covered = union(row.iter().map(|line| line.bounds))?;
    (horizontal_overlap(&covered, name) >= TUNING.reading_overlap as f32).then_some(row)
}

/// The reading's kana: letter spacing removed, word spaces kept only when
/// the name itself has a space.
fn join_reading(lines: &[&FrameTextLine], name: &str) -> String {
    let mut sorted = lines.to_vec();
    sorted.sort_by_key(|line| line.bounds.left);
    let joined = sorted
        .iter()
        .map(|line| line.text.trim_matches(kotlin_space))
        .collect::<Vec<_>>()
        .join(" ");
    if name.chars().any(kotlin_space) {
        joined
            .split(regex_space)
            .filter(|word| !word.is_empty())
            .collect::<Vec<_>>()
            .join(" ")
    } else {
        joined
            .chars()
            .filter(|character| !kotlin_space(*character))
            .collect()
    }
}

/// Where a name's reading would be printed, in sample pixels, within the
/// frame.
fn reading_region(name: &ViewerRect, frame_width: i32, frame_height: i32) -> ViewerRect {
    let pad = (name.width / 2).max(name.height);
    let left = coerce(name.left - pad, 0, frame_width);
    let right = coerce(right(name) + pad, left, frame_width);
    let top = coerce(name.top - name.height * 8 / 5, 0, frame_height);
    let bottom = coerce(name.top + name.height / 4, top, frame_height);
    ViewerRect {
        left,
        top,
        width: right - left,
        height: bottom - top,
    }
}

/// A name remembered with its reading, or one whose higher-resolution crop
/// found none.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextName {
    pub name: String,
    pub bounds: ViewerRect,
    /// The romanized reading; None for a crop that found none.
    pub romaji: Option<String>,
    /// Samples in a row without this name.
    pub misses: i32,
}

/// A name candidate seen in the last sample.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextNameSeen {
    pub name: String,
    pub bounds: ViewerRect,
}

/// What pairing keeps between samples. Start from
/// `frame_text_names_start`.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextNames {
    /// Pairings remembered while their name stays, so a sample that misses
    /// the small reading keeps it.
    pub known: Vec<FrameTextName>,
    /// Names whose higher-resolution crop found no reading; not retried
    /// while they stay.
    pub no_reading: Vec<FrameTextName>,
    pub previous: Vec<FrameTextNameSeen>,
    /// The next capture should be at a higher resolution to read small
    /// readings.
    pub wants_detail: bool,
}

/// Nothing remembered.
#[export]
pub fn frame_text_names_start() -> FrameTextNames {
    FrameTextNames {
        known: Vec::new(),
        no_reading: Vec::new(),
        previous: Vec::new(),
        wants_detail: false,
    }
}

/// A higher-resolution read of a region the pairing asked for.
#[export]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrameTextDetailRead {
    /// The lines read, mapped back to sample pixels; None when no
    /// higher-resolution frame was captured.
    pub lines: Option<Vec<FrameTextLine>>,
    /// How long the read took.
    pub ms: i64,
}

/// Text-free pairing diagnostics: counts and geometry only.
#[export]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FrameTextPairingStats {
    pub lines: i32,
    pub kana_only: i32,
    pub short_kanji: i32,
    pub paired: i32,
    pub remembered: i32,
    pub unpaired: i32,
    pub detail: i32,
    pub detail_found: i32,
    pub detail_ms: i64,
    pub same_block: i32,
    /// The best reading's overlap and gap in thousandths, when one was
    /// above a candidate.
    pub best_overlap_permille: Option<i32>,
    pub best_gap_lines_permille: Option<i32>,
    pub reading_height_px: Option<i32>,
    pub name_height_px: Option<i32>,
}

/// One step of pairing a sample.
#[export]
#[derive(Debug, Clone, PartialEq)]
pub enum FrameTextNamesStep {
    /// Read this region (in sample pixels) at a higher resolution, then
    /// pair again with the read added to `detail_reads`.
    ReadDetail { region: ViewerRect },
    /// The sample's blocks: each paired name is its own block carrying the
    /// romanized reading; the name and reading are removed from the blocks
    /// they came from, and what remains of those blocks is split into
    /// pieces.
    Paired {
        state: FrameTextNames,
        blocks: Vec<FrameTextBlock>,
        stats: FrameTextPairingStats,
    },
}

struct LineRef {
    block: usize,
    line: usize,
    value: FrameTextLine,
}

struct Candidate {
    block: usize,
    line: usize,
    elements: Option<std::ops::Range<usize>>,
    text: String,
    bounds: ViewerRect,
}

fn lines_of(block: &FrameTextBlock) -> Vec<FrameTextLine> {
    if !block.lines.is_empty() {
        return block.lines.clone();
    }
    let parts: Vec<&str> = super::frame::kotlin_lines(&block.text).collect();
    // A block without line boxes: a reading line over a name line splits a
    // third / two thirds.
    if let [reading, name] = parts.as_slice()
        && japanese_kana_only((*reading).to_owned())
        && japanese_short_kanji_only((*name).to_owned())
    {
        let bounds = block.bounds;
        let reading_height = bounds.height / 3;
        return vec![
            FrameTextLine {
                text: (*reading).to_owned(),
                bounds: ViewerRect {
                    height: reading_height,
                    ..bounds
                },
                elements: Vec::new(),
            },
            FrameTextLine {
                text: (*name).to_owned(),
                bounds: ViewerRect {
                    top: bounds.top + reading_height,
                    height: bounds.height - reading_height,
                    ..bounds
                },
                elements: Vec::new(),
            },
        ];
    }
    vec![FrameTextLine {
        text: block.text.clone(),
        bounds: block.bounds,
        elements: Vec::new(),
    }]
}

// A whole short kanji line, or maximal runs of two or more kanji elements
// inside a longer line.
fn candidates(reference: &LineRef) -> Vec<Candidate> {
    let line = &reference.value;
    if japanese_short_kanji_only(line.text.clone()) {
        return vec![Candidate {
            block: reference.block,
            line: reference.line,
            elements: None,
            text: line
                .text
                .chars()
                .filter(|character| !kotlin_space(*character))
                .collect(),
            bounds: line.bounds,
        }];
    }
    let mut result = Vec::new();
    let mut start: Option<usize> = None;
    let close = |start: &mut Option<usize>, end: usize, result: &mut Vec<Candidate>| {
        let Some(first) = start.take() else {
            return;
        };
        let run = &line.elements[first..end];
        let text: String = run.iter().map(|element| element.text.as_str()).collect();
        let length = text.encode_utf16().count();
        if (2..=MAX_NAME_KANJI).contains(&length)
            && let Some(bounds) = union(run.iter().map(|element| element.bounds))
        {
            result.push(Candidate {
                block: reference.block,
                line: reference.line,
                elements: Some(first..end),
                text,
                bounds,
            });
        }
    };
    for (index, element) in line.elements.iter().enumerate() {
        if japanese_kanji_only(element.text.clone()) {
            if start.is_none() {
                start = Some(index);
            }
        } else {
            close(&mut start, index, &mut result);
        }
    }
    close(&mut start, line.elements.len(), &mut result);
    result
}

fn same(name: &str, bounds: &ViewerRect, other: &FrameTextName) -> bool {
    other.name == name && same_box(&other.bounds, bounds)
}

fn romanized(lines: &[&FrameTextLine], name: &str) -> Option<String> {
    Some(romanize_kana(join_reading(lines, name))).filter(|romaji| !romaji.is_empty())
}

// A fraction in thousandths, an integer for the shared core's line (#1330).
// Kotlin's roundToInt rounds a half up, toward positive infinity.
fn permille(value: f32) -> Option<i32> {
    value.is_finite().then(|| {
        let scaled = value * 1000.0;
        let rounded = scaled.round();
        (if rounded - scaled == -0.5 {
            rounded + 1.0
        } else {
            rounded
        }) as i32
    })
}

fn rect_block(text: String, bounds: ViewerRect) -> FrameTextBlock {
    FrameTextBlock {
        text,
        bounds,
        line_height: bounds.height,
        lines: Vec::new(),
        reading: None,
    }
}

/// Finds names with their printed reading in one sample's recognized
/// blocks. With `romanize` false (the device language is Japanese) the
/// blocks pass unchanged and nothing is remembered. `detail_possible` says
/// whether the host can read a region at a higher resolution in this
/// sample (its frame changed); a steady name without a readable reading
/// then asks for one through `ReadDetail`, at most a few per sample, and
/// the host pairs again with each read added in order to `detail_reads`.
/// Without it, a steady name makes the next capture higher-resolution
/// (`wants_detail`). Moving text never asks.
#[export]
pub fn frame_text_names_pair(
    state: FrameTextNames,
    blocks: Vec<FrameTextBlock>,
    romanize: bool,
    frame_width: i32,
    frame_height: i32,
    detail_possible: bool,
    detail_reads: Vec<FrameTextDetailRead>,
) -> FrameTextNamesStep {
    let refs: Vec<LineRef> = blocks
        .iter()
        .enumerate()
        .flat_map(|(block, value)| {
            lines_of(value)
                .into_iter()
                .enumerate()
                .map(move |(line, value)| LineRef { block, line, value })
        })
        .collect();
    let kana_refs: Vec<&LineRef> = refs
        .iter()
        .filter(|reference| japanese_kana_only(reference.value.text.clone()))
        .collect();
    let candidates: Vec<Candidate> = if romanize {
        refs.iter().flat_map(candidates).collect()
    } else {
        Vec::new()
    };
    let mut stats = FrameTextPairingStats {
        lines: refs.len() as i32,
        kana_only: kana_refs.len() as i32,
        short_kanji: candidates.len() as i32,
        paired: 0,
        remembered: 0,
        unpaired: 0,
        detail: 0,
        detail_found: 0,
        detail_ms: 0,
        same_block: 0,
        best_overlap_permille: None,
        best_gap_lines_permille: None,
        reading_height_px: None,
        name_height_px: None,
    };
    if !romanize {
        return FrameTextNamesStep::Paired {
            state: FrameTextNames {
                wants_detail: false,
                ..state
            },
            blocks,
            stats,
        };
    }
    let FrameTextNames {
        mut known,
        mut no_reading,
        previous,
        ..
    } = state;

    let mut used_lines: BTreeSet<(usize, usize)> = BTreeSet::new();
    let mut used_elements: BTreeMap<(usize, usize), BTreeSet<usize>> = BTreeMap::new();
    let mut names: Vec<FrameTextBlock> = Vec::new();
    let mut seen: Vec<FrameTextNameSeen> = Vec::new();
    let mut best: Option<(ViewerRect, ViewerRect)> = None;
    let mut best_overlap = -1.0f32;
    let mut detail_used = 0usize;
    let mut want = false;
    for candidate in &candidates {
        let key = (candidate.block, candidate.line);
        if used_lines.contains(&key) {
            continue;
        }
        seen.push(FrameTextNameSeen {
            name: candidate.text.clone(),
            bounds: candidate.bounds,
        });
        for kana in &kana_refs {
            if kana.value.bounds.top < candidate.bounds.top {
                let overlap = horizontal_overlap(&kana.value.bounds, &candidate.bounds);
                if overlap > best_overlap {
                    best_overlap = overlap;
                    best = Some((kana.value.bounds, candidate.bounds));
                }
            }
        }
        let available: Vec<&LineRef> = kana_refs
            .iter()
            .copied()
            .filter(|reference| !used_lines.contains(&(reference.block, reference.line)))
            .collect();
        let available_lines: Vec<&FrameTextLine> =
            available.iter().map(|reference| &reference.value).collect();
        let reading = reading_lines_above(&candidate.bounds, &available_lines);
        let reading_refs: Vec<&LineRef> = match &reading {
            Some(lines) => available
                .iter()
                .copied()
                .filter(|reference| lines.contains(&&reference.value))
                .collect(),
            None => Vec::new(),
        };
        let remembered = known
            .iter()
            .position(|entry| same(&candidate.text, &candidate.bounds, entry));
        let mut romaji = match remembered {
            Some(index) => known[index].romaji.clone(),
            None => None,
        }
        .or_else(|| {
            reading
                .as_ref()
                .and_then(|lines| romanized(lines, &candidate.text))
        });
        let blocked = no_reading
            .iter()
            .any(|entry| same(&candidate.text, &candidate.bounds, entry));
        if romaji.is_none() && !blocked {
            // Read the area above at a higher resolution only for a name that
            // held still since the last sample.
            let steady = previous.iter().any(|seen| {
                seen.name == candidate.text && same_box(&seen.bounds, &candidate.bounds)
            });
            if detail_possible && steady && detail_used < TUNING.max_detail_regions as usize {
                let Some(read) = detail_reads.get(detail_used) else {
                    return FrameTextNamesStep::ReadDetail {
                        region: reading_region(&candidate.bounds, frame_width, frame_height),
                    };
                };
                detail_used += 1;
                stats.detail_ms += read.ms;
                romaji = read.lines.as_ref().and_then(|lines| {
                    let kana: Vec<&FrameTextLine> = lines
                        .iter()
                        .filter(|line| japanese_kana_only(line.text.clone()))
                        .collect();
                    reading_lines_above(&candidate.bounds, &kana)
                        .and_then(|found| romanized(&found, &candidate.text))
                });
                if romaji.is_some() {
                    stats.detail_found += 1;
                } else if read.lines.is_some() {
                    no_reading.push(FrameTextName {
                        name: candidate.text.clone(),
                        bounds: candidate.bounds,
                        romaji: None,
                        misses: 0,
                    });
                }
            } else if steady {
                // Moving text never asks for a higher resolution.
                want = true;
            }
        }
        let Some(romaji) = romaji else {
            stats.unpaired += 1;
            continue;
        };
        match &candidate.elements {
            None => {
                used_lines.insert(key);
            }
            Some(range) => used_elements.entry(key).or_default().extend(range.clone()),
        }
        for reference in &reading_refs {
            used_lines.insert((reference.block, reference.line));
        }
        if reading_refs
            .iter()
            .any(|reference| reference.block == candidate.block)
        {
            stats.same_block += 1;
        }
        match remembered {
            Some(index) => {
                stats.remembered += 1;
                known[index].bounds = candidate.bounds;
            }
            None => {
                stats.paired += 1;
                known.push(FrameTextName {
                    name: candidate.text.clone(),
                    bounds: candidate.bounds,
                    romaji: Some(romaji.clone()),
                    misses: 0,
                });
            }
        }
        names.push(FrameTextBlock {
            reading: Some(romaji),
            ..rect_block(candidate.text.clone(), candidate.bounds)
        });
    }
    stats.detail = detail_used as i32;
    if let Some((kana, name)) = best {
        stats.best_overlap_permille = permille(best_overlap);
        stats.best_gap_lines_permille = permille(reading_gap_lines(&kana, &name));
        stats.reading_height_px = Some(kana.height);
        stats.name_height_px = Some(name.height);
    }
    // Remembered pairings and failed crops last while their name stays.
    for list in [&mut known, &mut no_reading] {
        for entry in list.iter_mut() {
            if seen
                .iter()
                .any(|seen| same(&seen.name, &seen.bounds, entry))
            {
                entry.misses = 0;
            } else {
                entry.misses += 1;
            }
        }
        list.retain(|entry| entry.misses <= TUNING.max_misses);
    }
    let mut paired = rebuild(&blocks, &used_lines, &used_elements);
    paired.extend(names);
    FrameTextNamesStep::Paired {
        state: FrameTextNames {
            known,
            no_reading,
            previous: seen,
            wants_detail: want,
        },
        blocks: paired,
        stats,
    }
}

// Blocks without the paired names and readings; a block that lost lines is
// split into its remaining pieces.
fn rebuild(
    blocks: &[FrameTextBlock],
    used_lines: &BTreeSet<(usize, usize)>,
    used_elements: &BTreeMap<(usize, usize), BTreeSet<usize>>,
) -> Vec<FrameTextBlock> {
    let mut result = Vec::new();
    for (b, block) in blocks.iter().enumerate() {
        let lines = lines_of(block);
        if !(0..lines.len())
            .any(|l| used_lines.contains(&(b, l)) || used_elements.contains_key(&(b, l)))
        {
            result.push(block.clone());
            continue;
        }
        for (l, line) in lines.iter().enumerate() {
            if used_lines.contains(&(b, l)) {
                continue;
            }
            let Some(used) = used_elements.get(&(b, l)) else {
                result.push(rect_block(line.text.clone(), line.bounds));
                continue;
            };
            // Contiguous runs of the elements that remain.
            let mut pieces: Vec<Vec<&FrameTextElement>> = Vec::new();
            let mut current: Vec<&FrameTextElement> = Vec::new();
            for (index, element) in line.elements.iter().enumerate() {
                if used.contains(&index) {
                    if !current.is_empty() {
                        pieces.push(std::mem::take(&mut current));
                    }
                } else {
                    current.push(element);
                }
            }
            if !current.is_empty() {
                pieces.push(current);
            }
            for piece in pieces {
                if let Some(bounds) = union(piece.iter().map(|element| element.bounds)) {
                    let text = piece
                        .iter()
                        .map(|element| element.text.as_str())
                        .collect::<Vec<_>>()
                        .join(" ");
                    result.push(rect_block(text, bounds));
                }
            }
        }
    }
    result
}
