//! The two PP-OCRv5 models through ONNX Runtime: DB text detection, then
//! CTC text recognition of each region, as the #1751 spike measured them.

use std::collections::HashSet;
use std::sync::{Arc, OnceLock};
use std::time::Instant;

use ort::environment::Environment;
use ort::session::Session;
use ort::session::builder::GraphOptimizationLevel;
use ort::value::Tensor;

use crate::image::{Quad, Rgb, regions};
use crate::{TextRecognizerError, TextRecognizerModels, TextRecognizerOptions};

/// Detection input: ImageNet statistics in BGR order, as PaddleOCR reads
/// pictures with OpenCV.
const DETECTION_MEAN: [f32; 3] = [0.485, 0.456, 0.406];
const DETECTION_DEVIATION: [f32; 3] = [0.229, 0.224, 0.225];
/// The detector's longest side (PaddleOCR's `limit_side_len`, type `max`).
const DETECTION_LIMIT: usize = 960;
const RECOGNITION_HEIGHT: usize = 48;
const RECOGNITION_MAX_WIDTH: usize = 3200;
const RECOGNITION_BATCH: usize = 6;
/// Lines read with a lower mean confidence are dropped.
const TEXT_SCORE: f32 = 0.5;

/// The Japanese characters of PP-OCRv5's dictionary: those in Windows-31J
/// (cp932), which leaves out similar Simplified Chinese forms (Python's
/// `cp932` codec over the model's 18,383 characters).
const JAPANESE: &str = include_str!("japanese-characters.txt");

/// ONNX Runtime's one environment per process, with its logging dropped
/// (nothing it would log is kept) and telemetry off. With `load-dynamic`,
/// ONNX Runtime's shared library is loaded first from the file
/// `text_recognizer_runtime` named; without one that loads, recognition is
/// `Unsupported`.
fn environment() -> Result<&'static Environment, TextRecognizerError> {
    static ENVIRONMENT: OnceLock<Result<Environment, TextRecognizerError>> = OnceLock::new();
    ENVIRONMENT
        .get_or_init(|| {
            #[cfg(feature = "load-dynamic")]
            let builder = crate::RUNTIME
                .get()
                .and_then(|path| ort::init_from(path).ok())
                .ok_or(TextRecognizerError::Unsupported)?;
            #[cfg(not(feature = "load-dynamic"))]
            let builder = ort::init();
            builder
                .with_name("tachiai-ocr")
                .with_telemetry(false)
                .with_logger(Arc::new(|_, _, _, _, _| {}))
                .build()
                .map_err(|_| TextRecognizerError::ModelLoad)
        })
        .as_ref()
        .map_err(|error| *error)
}

pub(crate) struct Engine {
    detector: Session,
    recognizer: Session,
    /// The recognizer's classes: the CTC blank, the dictionary, a space.
    characters: Vec<String>,
    /// The classes decoding may choose; None allows every class.
    allowed: Option<Vec<bool>>,
}

/// One line read, in the frame's pixels.
pub(crate) struct Line {
    pub quad: Quad,
    pub vertical: bool,
    pub text: String,
    pub confidence: f32,
    /// Each character of `text` with the stretch of the line it covers.
    pub characters: Vec<Character>,
}

/// One character read and where along its line it is: fractions of the
/// line's length in reading order, from where its reading starts to where
/// the next character's starts.
pub(crate) struct Character {
    pub text: String,
    pub start: f32,
    pub end: f32,
}

/// One crop's reading: its text, mean confidence and characters.
struct Read {
    text: String,
    confidence: f32,
    characters: Vec<Character>,
}

pub(crate) struct Reading {
    pub lines: Vec<Line>,
    pub detection_ms: f64,
    pub recognition_ms: f64,
}

impl Engine {
    pub fn load(
        models: &TextRecognizerModels,
        options: &TextRecognizerOptions,
    ) -> Result<Self, TextRecognizerError> {
        let environment = environment()?;
        let threads = options.threads.clamp(1, 8) as usize;
        let session = |path: &str| -> Result<Session, TextRecognizerError> {
            let failed = TextRecognizerError::ModelLoad;
            let builder = Session::builder(environment).map_err(|_| failed)?;
            let builder = builder
                .with_optimization_level(GraphOptimizationLevel::All)
                .map_err(|_| failed)?;
            let builder = builder.with_intra_threads(threads).map_err(|_| failed)?;
            let builder = builder.with_inter_threads(1).map_err(|_| failed)?;
            // Worker threads sleep between runs instead of spinning, which a
            // phone pays for in battery.
            let mut builder = builder.with_intra_op_spinning(false).map_err(|_| failed)?;
            builder.commit_from_file(path).map_err(|_| failed)
        };
        let detector = session(&models.detection)?;
        let recognizer = session(&models.recognition)?;
        // The recognizer carries its dictionary as the metadata `character`.
        let dictionary = recognizer
            .metadata()
            .ok()
            .and_then(|metadata| metadata.custom("character"))
            .ok_or(TextRecognizerError::ModelLoad)?;
        let mut characters = vec![String::new()];
        characters.extend(
            dictionary
                .split('\n')
                .map(|line| line.trim_end_matches('\r').to_owned()),
        );
        if characters.last().is_some_and(String::is_empty) {
            characters.pop();
        }
        characters.push(" ".to_owned());
        let allowed = options.japanese_only.then(|| {
            let japanese: HashSet<&str> = JAPANESE.lines().collect();
            characters
                .iter()
                .enumerate()
                .map(|(index, character)| {
                    index == 0 || character == " " || japanese.contains(character.as_str())
                })
                .collect()
        });
        Ok(Self {
            detector,
            recognizer,
            characters,
            allowed,
        })
    }

    pub fn read(&mut self, frame: &Rgb) -> Result<Reading, TextRecognizerError> {
        let started = Instant::now();
        let quads = self.detect(frame)?;
        let detection_ms = started.elapsed().as_secs_f64() * 1e3;
        let started = Instant::now();
        let crops: Vec<(Rgb, bool)> = quads.iter().map(|quad| frame.crop(quad)).collect();
        let texts = self.recognize(&crops)?;
        let recognition_ms = started.elapsed().as_secs_f64() * 1e3;
        let lines = quads
            .into_iter()
            .zip(crops)
            .zip(texts)
            .filter(|(_, read)| read.confidence >= TEXT_SCORE && !read.text.trim().is_empty())
            .map(|((quad, (_, vertical)), read)| Line {
                quad,
                vertical,
                text: read.text,
                confidence: read.confidence,
                characters: read.characters,
            })
            .collect();
        Ok(Reading {
            lines,
            detection_ms,
            recognition_ms,
        })
    }

    fn detect(&mut self, frame: &Rgb) -> Result<Vec<Quad>, TextRecognizerError> {
        let scale = (DETECTION_LIMIT as f32 / frame.width.max(frame.height) as f32).min(1.0);
        let round = |value: f32| ((value / 32.0).round() as usize).max(1) * 32;
        let (width, height) = (
            round(frame.width as f32 * scale),
            round(frame.height as f32 * scale),
        );
        let resized = frame.resize(width, height);
        let plane = width * height;
        let mut data = vec![0f32; 3 * plane];
        for (index, pixel) in resized.data.as_chunks::<3>().0.iter().enumerate() {
            for (channel, value) in [pixel[2], pixel[1], pixel[0]].into_iter().enumerate() {
                data[channel * plane + index] =
                    (value as f32 / 255.0 - DETECTION_MEAN[channel]) / DETECTION_DEVIATION[channel];
            }
        }
        let input = Tensor::from_array(([1usize, 3, height, width], data))
            .map_err(|_| TextRecognizerError::Recognize)?;
        let outputs = self
            .detector
            .run(ort::inputs![input])
            .map_err(|_| TextRecognizerError::Recognize)?;
        let (shape, probabilities) = outputs[0]
            .try_extract_tensor::<f32>()
            .map_err(|_| TextRecognizerError::Recognize)?;
        if shape.len() != 4 || shape[2] as usize != height || shape[3] as usize != width {
            return Err(TextRecognizerError::Recognize);
        }
        Ok(regions(
            probabilities,
            width,
            height,
            frame.width,
            frame.height,
        ))
    }

    /// Each crop's text, mean confidence and characters, in batches of
    /// similar shape.
    fn recognize(&mut self, crops: &[(Rgb, bool)]) -> Result<Vec<Read>, TextRecognizerError> {
        let ratio = |crop: &Rgb| crop.width as f32 / crop.height.max(1) as f32;
        let mut order: Vec<usize> = (0..crops.len()).collect();
        order.sort_by(|a, b| ratio(&crops[*a].0).total_cmp(&ratio(&crops[*b].0)));
        let mut results: Vec<Read> = (0..crops.len())
            .map(|_| Read {
                text: String::new(),
                confidence: 0.0,
                characters: Vec::new(),
            })
            .collect();
        for chunk in order.chunks(RECOGNITION_BATCH) {
            let widest = chunk
                .iter()
                .map(|index| ratio(&crops[*index].0))
                .fold(320.0 / 48.0, f32::max);
            let batch_width =
                ((RECOGNITION_HEIGHT as f32 * widest).ceil() as usize).min(RECOGNITION_MAX_WIDTH);
            let plane = RECOGNITION_HEIGHT * batch_width;
            let mut data = vec![0f32; chunk.len() * 3 * plane];
            for (slot, index) in chunk.iter().enumerate() {
                let crop = &crops[*index].0;
                let width = ((RECOGNITION_HEIGHT as f32 * ratio(crop)).ceil() as usize)
                    .clamp(1, batch_width);
                let resized = crop.resize(width, RECOGNITION_HEIGHT);
                let base = slot * 3 * plane;
                for y in 0..RECOGNITION_HEIGHT {
                    for x in 0..width {
                        let pixel = resized.pixel(x, y);
                        for (channel, value) in
                            [pixel[2], pixel[1], pixel[0]].into_iter().enumerate()
                        {
                            data[base + channel * plane + y * batch_width + x] =
                                (value as f32 / 255.0 - 0.5) / 0.5;
                        }
                    }
                }
            }
            let input =
                Tensor::from_array(([chunk.len(), 3, RECOGNITION_HEIGHT, batch_width], data))
                    .map_err(|_| TextRecognizerError::Recognize)?;
            let outputs = self
                .recognizer
                .run(ort::inputs![input])
                .map_err(|_| TextRecognizerError::Recognize)?;
            let (shape, probabilities) = outputs[0]
                .try_extract_tensor::<f32>()
                .map_err(|_| TextRecognizerError::Recognize)?;
            if shape.len() != 3 || shape[2] as usize != self.characters.len() {
                return Err(TextRecognizerError::Recognize);
            }
            let (steps, classes) = (shape[1] as usize, shape[2] as usize);
            for (slot, index) in chunk.iter().enumerate() {
                // Each step reads `batch_width / steps` columns; this crop
                // fills `width` of them, the rest is padding.
                let width = ((RECOGNITION_HEIGHT as f32 * ratio(&crops[*index].0)).ceil() as usize)
                    .clamp(1, batch_width);
                let columns = batch_width as f32 / steps.max(1) as f32 / width as f32;
                let mut text = String::new();
                let (mut total, mut count) = (0f32, 0usize);
                let mut previous = 0usize;
                // Each character's class and the steps its reading spans.
                let mut runs: Vec<(usize, usize, usize)> = Vec::new();
                for step in 0..steps {
                    let row = &probabilities[(slot * steps + step) * classes..][..classes];
                    let allowed = self.allowed.as_deref();
                    let (best, probability) =
                        row.iter()
                            .enumerate()
                            .fold((0, f32::MIN), |best, (class, probability)| {
                                if *probability > best.1
                                    && allowed.is_none_or(|allowed| allowed[class])
                                {
                                    (class, *probability)
                                } else {
                                    best
                                }
                            });
                    if best != 0 && best != previous {
                        text.push_str(&self.characters[best]);
                        total += probability;
                        count += 1;
                        runs.push((best, step, step));
                    } else if best != 0
                        && let Some(run) = runs.last_mut()
                    {
                        run.2 = step;
                    }
                    previous = best;
                }
                let confidence = if count == 0 {
                    0.0
                } else {
                    total / count as f32
                };
                let centres: Vec<f32> = runs
                    .iter()
                    .map(|(_, first, last)| (*first + *last + 1) as f32 / 2.0 * columns)
                    .collect();
                results[*index] = Read {
                    text,
                    confidence,
                    characters: runs
                        .iter()
                        .zip(character_spans(&centres))
                        .map(|((class, _, _), (start, end))| Character {
                            text: self.characters[*class].clone(),
                            start,
                            end,
                        })
                        .collect(),
                };
            }
        }
        Ok(results)
    }
}

/// Where each character lies along its line, as fractions from 0 to 1, from
/// the centres of the steps that read them: each one reaches halfway to its
/// neighbours, and the first and last as far beyond their centres, within
/// the line. A lone character takes the whole line.
pub(crate) fn character_spans(centres: &[f32]) -> Vec<(f32, f32)> {
    match centres {
        [] => Vec::new(),
        [_] => vec![(0.0, 1.0)],
        _ => {
            let last = centres.len() - 1;
            let half = (centres[last] - centres[0]) / last as f32 / 2.0;
            (0..=last)
                .map(|index| {
                    let start = if index == 0 {
                        centres[0] - half
                    } else {
                        (centres[index - 1] + centres[index]) / 2.0
                    };
                    let end = if index == last {
                        centres[last] + half
                    } else {
                        (centres[index] + centres[index + 1]) / 2.0
                    };
                    (start.clamp(0.0, 1.0), end.clamp(0.0, 1.0))
                })
                .collect()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::character_spans;

    #[test]
    fn characters_reach_halfway_to_their_neighbours() {
        assert!(character_spans(&[]).is_empty());
        assert_eq!(character_spans(&[0.3]), vec![(0.0, 1.0)]);
        assert_eq!(
            character_spans(&[0.25, 0.5, 0.75]),
            vec![(0.125, 0.375), (0.375, 0.625), (0.625, 0.875)]
        );
        // The ends stay within the line.
        assert_eq!(character_spans(&[0.0, 1.0]), vec![(0.0, 0.5), (0.5, 1.0)]);
    }
}
