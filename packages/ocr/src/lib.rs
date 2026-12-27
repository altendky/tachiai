//! On-device text recognition with PaddleOCR's PP-OCRv5 mobile models
//! through ONNX Runtime (#1751), for reading text in the video (#664).
//!
//! One [`TextRecognizer`] holds the detection and recognition models and
//! reads one frame at a time on the calling thread: it finds the text lines
//! in a BGRA or RGBA buffer and returns each line's text, confidence and box
//! in the frame's pixels. PP-OCR finds lines, not ML Kit's blocks of lines;
//! a host groups or pairs them with the core's frame-text rules. Which model
//! files to fetch, how to check them and where they are kept are the core's
//! rules (`tachiai_core::frame_text_model_*`); the host downloads and stores
//! them and names the files here.
//!
//! Frames and text pass through in memory only. Nothing here logs, keeps or
//! writes them: ONNX Runtime's logger is replaced by one that drops every
//! message, and errors carry no text. ONNX Runtime is not built for tvOS,
//! where [`TextRecognizer::new`] reports [`TextRecognizerError::Unsupported`].

use std::fmt;
use std::sync::{Arc, Mutex};

mod accuracy;
#[cfg(not(target_os = "tvos"))]
mod engine;
mod image;

pub use accuracy::{TextLinesAccuracy, text_character_accuracy, text_lines_accuracy};

#[cfg(feature = "uniffi")]
uniffi::setup_scaffolding!();

/// The largest frame side read.
const MAX_SIDE: u32 = 8192;

/// The two model files, as paths on this device.
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextRecognizerModels {
    /// The text detector (PP-OCRv5 mobile DB, ONNX).
    pub detection: String,
    /// The text recognizer (PP-OCRv5 mobile, ONNX), which carries its
    /// character dictionary as the metadata `character`.
    pub recognition: String,
}

/// How a recognizer runs.
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TextRecognizerOptions {
    /// Threads each model may use, 1 to 8.
    pub threads: u32,
    /// Read only characters Japanese text uses (the model's characters in
    /// Windows-31J), which keeps out similar Simplified Chinese forms.
    pub japanese_only: bool,
}

/// The byte order of a frame's 4-byte pixels; alpha is ignored.
#[cfg_attr(feature = "uniffi", derive(uniffi::Enum))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextRecognizerPixelFormat {
    Bgra,
    Rgba,
}

/// One frame's pixels, top row first.
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
#[derive(Clone, PartialEq, Eq)]
pub struct TextRecognizerFrame {
    pub pixels: Vec<u8>,
    pub width: u32,
    pub height: u32,
    /// Bytes from one row's start to the next's, at least `width` × 4.
    pub bytes_per_row: u32,
    pub format: TextRecognizerPixelFormat,
}

impl fmt::Debug for TextRecognizerFrame {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("TextRecognizerFrame")
            .field("width", &self.width)
            .field("height", &self.height)
            .field("bytes_per_row", &self.bytes_per_row)
            .field("format", &self.format)
            .finish_non_exhaustive()
    }
}

/// A point in the frame's pixels.
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TextRecognizerPoint {
    pub x: f32,
    pub y: f32,
}

/// One line of text read.
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
#[derive(Debug, Clone, PartialEq)]
pub struct TextRecognizerLine {
    pub text: String,
    /// The mean probability of its characters, 0.5 to 1.
    pub confidence: f32,
    /// The line's rectangle, possibly rotated: top-left, top-right,
    /// bottom-right and bottom-left as the picture shows them.
    pub corners: Vec<TextRecognizerPoint>,
    /// Its upright bounding box in whole pixels.
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
    /// Read top to bottom: the region was much taller than wide.
    pub vertical: bool,
    /// Each character of `text`, in reading order, with the part of the line
    /// it covers. Places come from where the recognizer read each character,
    /// so they are close but not glyph-exact: the line's height (or width,
    /// read vertically) and the stretch from halfway after the character
    /// before to halfway before the next.
    pub characters: Vec<TextRecognizerCharacter>,
}

/// One character of a line and its upright box in whole pixels.
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextRecognizerCharacter {
    pub text: String,
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
}

/// What one frame held, in reading order, and the time each stage took.
#[cfg_attr(feature = "uniffi", derive(uniffi::Record))]
#[derive(Debug, Clone, PartialEq)]
pub struct TextRecognizerResult {
    pub lines: Vec<TextRecognizerLine>,
    /// Finding the lines, including resizing the frame.
    pub detection_ms: f64,
    /// Reading every line found.
    pub recognition_ms: f64,
}

/// Why recognition failed. It never carries text, pixels or paths.
#[cfg_attr(feature = "uniffi", derive(uniffi::Error))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextRecognizerError {
    /// This platform's library has no text recognizer (tvOS), or its ONNX
    /// Runtime could not be loaded (`load-dynamic`).
    Unsupported,
    /// The models could not be loaded from their files.
    ModelLoad,
    /// The frame's size, row length or buffer do not agree.
    Frame,
    /// A model failed on the frame.
    Recognize,
    /// The recognizer was unloaded.
    Unloaded,
}

impl fmt::Display for TextRecognizerError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(match self {
            Self::Unsupported => "TextRecognizerError.unsupported",
            Self::ModelLoad => "TextRecognizerError.modelLoad",
            Self::Frame => "TextRecognizerError.frame",
            Self::Recognize => "TextRecognizerError.recognize",
            Self::Unloaded => "TextRecognizerError.unloaded",
        })
    }
}

impl std::error::Error for TextRecognizerError {}

/// ONNX Runtime's shared library, as `text_recognizer_runtime` named it.
#[cfg(feature = "load-dynamic")]
static RUNTIME: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

/// Names ONNX Runtime's shared library, which the first recognizer loads
/// (the `load-dynamic` feature, as the desktop text engine builds it, #950).
/// Only the first call counts. Without it, or when the library cannot be
/// loaded, [`TextRecognizer::new`] reports [`TextRecognizerError::Unsupported`].
#[cfg(feature = "load-dynamic")]
pub fn text_recognizer_runtime(path: std::path::PathBuf) {
    let _ = RUNTIME.set(path);
}

/// Whether this platform's library can recognize text (not on tvOS).
#[cfg_attr(feature = "uniffi", uniffi::export)]
pub fn text_recognizer_supported() -> bool {
    cfg!(not(target_os = "tvos"))
}

#[cfg(not(target_os = "tvos"))]
type Loaded = engine::Engine;
#[cfg(target_os = "tvos")]
type Loaded = std::convert::Infallible;

/// Loaded models. Calls are serialized; each blocks while it reads.
#[cfg_attr(feature = "uniffi", derive(uniffi::Object))]
pub struct TextRecognizer {
    engine: Mutex<Option<Loaded>>,
}

impl fmt::Debug for TextRecognizer {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("TextRecognizer")
    }
}

#[cfg_attr(feature = "uniffi", uniffi::export)]
impl TextRecognizer {
    /// Loads both models from their files.
    #[cfg_attr(feature = "uniffi", uniffi::constructor)]
    pub fn new(
        models: TextRecognizerModels,
        options: TextRecognizerOptions,
    ) -> Result<Arc<Self>, TextRecognizerError> {
        #[cfg(not(target_os = "tvos"))]
        {
            let engine = engine::Engine::load(&models, &options)?;
            Ok(Arc::new(Self {
                engine: Mutex::new(Some(engine)),
            }))
        }
        #[cfg(target_os = "tvos")]
        {
            let _ = (models, options);
            Err(TextRecognizerError::Unsupported)
        }
    }

    /// Reads the text lines in one frame.
    pub fn recognize(
        &self,
        frame: TextRecognizerFrame,
    ) -> Result<TextRecognizerResult, TextRecognizerError> {
        let picture = picture(&frame)?;
        let mut guard = self
            .engine
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let engine = guard.as_mut().ok_or(TextRecognizerError::Unloaded)?;
        read(engine, &picture)
    }

    /// Frees the models now rather than when the last reference goes; later
    /// calls fail with `Unloaded`.
    pub fn unload(&self) {
        let mut guard = self
            .engine
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        guard.take();
    }
}

/// The frame as RGB, once its size and buffer agree.
fn picture(frame: &TextRecognizerFrame) -> Result<image::Rgb, TextRecognizerError> {
    let (width, height, stride) = (frame.width, frame.height, frame.bytes_per_row);
    if width == 0 || height == 0 || width > MAX_SIDE || height > MAX_SIDE {
        return Err(TextRecognizerError::Frame);
    }
    let (width, height, stride) = (width as usize, height as usize, stride as usize);
    if stride < width * 4 || frame.pixels.len() < stride * (height - 1) + width * 4 {
        return Err(TextRecognizerError::Frame);
    }
    Ok(image::Rgb::from_frame(
        &frame.pixels,
        width,
        height,
        stride,
        frame.format == TextRecognizerPixelFormat::Bgra,
    ))
}

#[cfg(not(target_os = "tvos"))]
fn read(
    engine: &mut engine::Engine,
    picture: &image::Rgb,
) -> Result<TextRecognizerResult, TextRecognizerError> {
    let reading = engine.read(picture)?;
    let lines = reading
        .lines
        .into_iter()
        .map(|line| {
            let (left, top, right, bottom) = bounds(&line.quad);
            let characters = line
                .characters
                .iter()
                .map(|character| {
                    let quad =
                        character_quad(&line.quad, line.vertical, character.start, character.end);
                    let (left, top, right, bottom) = bounds(&quad);
                    TextRecognizerCharacter {
                        text: character.text.clone(),
                        left,
                        top,
                        width: right - left,
                        height: bottom - top,
                    }
                })
                .collect();
            TextRecognizerLine {
                text: line.text,
                confidence: line.confidence,
                corners: line
                    .quad
                    .iter()
                    .map(|point| TextRecognizerPoint {
                        x: point[0],
                        y: point[1],
                    })
                    .collect(),
                left,
                top,
                width: right - left,
                height: bottom - top,
                vertical: line.vertical,
                characters,
            }
        })
        .collect();
    Ok(TextRecognizerResult {
        lines,
        detection_ms: reading.detection_ms,
        recognition_ms: reading.recognition_ms,
    })
}

/// A quadrilateral's upright bounding box in whole pixels: left, top, right
/// and bottom.
#[cfg(not(target_os = "tvos"))]
fn bounds(quad: &[[f32; 2]; 4]) -> (i32, i32, i32, i32) {
    let xs = quad.map(|point| point[0]);
    let ys = quad.map(|point| point[1]);
    (
        xs.iter().copied().fold(f32::MAX, f32::min).floor() as i32,
        ys.iter().copied().fold(f32::MAX, f32::min).floor() as i32,
        xs.iter().copied().fold(f32::MIN, f32::max).ceil() as i32,
        ys.iter().copied().fold(f32::MIN, f32::max).ceil() as i32,
    )
}

/// The part of a line's region from `start` to `end` along its reading
/// direction, as the crop sampled it: across from its top edge for a
/// horizontal line, down from it for a vertical one (turned a quarter
/// anticlockwise to be read).
#[cfg(not(target_os = "tvos"))]
fn character_quad(quad: &[[f32; 2]; 4], vertical: bool, start: f32, end: f32) -> [[f32; 2]; 4] {
    let origin = quad[0];
    let along = [quad[1][0] - origin[0], quad[1][1] - origin[1]];
    let down = [quad[3][0] - origin[0], quad[3][1] - origin[1]];
    let at = |s: f32, t: f32| {
        [
            origin[0] + along[0] * s + down[0] * t,
            origin[1] + along[1] * s + down[1] * t,
        ]
    };
    if vertical {
        [at(0.0, start), at(1.0, start), at(1.0, end), at(0.0, end)]
    } else {
        [at(start, 0.0), at(end, 0.0), at(end, 1.0), at(start, 1.0)]
    }
}

#[cfg(target_os = "tvos")]
fn read(
    engine: &mut std::convert::Infallible,
    _: &image::Rgb,
) -> Result<TextRecognizerResult, TextRecognizerError> {
    match *engine {}
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(pixels: usize, width: u32, height: u32, bytes_per_row: u32) -> TextRecognizerFrame {
        TextRecognizerFrame {
            pixels: vec![0; pixels],
            width,
            height,
            bytes_per_row,
            format: TextRecognizerPixelFormat::Bgra,
        }
    }

    #[test]
    fn frames_must_agree_with_their_buffer() {
        assert!(picture(&frame(64, 4, 4, 16)).is_ok());
        // The last row needs no padding.
        assert!(picture(&frame(16 * 3 + 16, 4, 4, 32)).is_err());
        assert!(picture(&frame(32 * 3 + 16, 4, 4, 32)).is_ok());
        assert_eq!(
            picture(&frame(63, 4, 4, 16)),
            Err(TextRecognizerError::Frame)
        );
        assert_eq!(
            picture(&frame(64, 4, 4, 12)),
            Err(TextRecognizerError::Frame)
        );
        assert_eq!(
            picture(&frame(0, 0, 4, 16)),
            Err(TextRecognizerError::Frame)
        );
        assert_eq!(
            picture(&frame(16, 1, 1, 16)).map(|picture| picture.width),
            Ok(1)
        );
    }

    #[test]
    fn characters_lie_along_the_reading_direction() {
        let quad = [[10.0, 20.0], [110.0, 20.0], [110.0, 40.0], [10.0, 40.0]];
        assert_eq!(
            bounds(&character_quad(&quad, false, 0.25, 0.5)),
            (35, 20, 60, 40)
        );
        let tall = [[10.0, 20.0], [30.0, 20.0], [30.0, 120.0], [10.0, 120.0]];
        assert_eq!(
            bounds(&character_quad(&tall, true, 0.5, 0.75)),
            (10, 70, 30, 95)
        );
    }

    #[test]
    fn missing_models_fail_to_load() {
        let models = TextRecognizerModels {
            detection: "/nonexistent/detection.onnx".into(),
            recognition: "/nonexistent/recognition.onnx".into(),
        };
        let options = TextRecognizerOptions {
            threads: 1,
            japanese_only: true,
        };
        // Built for the desktop text engine (a workspace build unifies its
        // `load-dynamic`), no ONNX Runtime is named here: unsupported.
        let expected = if cfg!(feature = "load-dynamic") {
            TextRecognizerError::Unsupported
        } else {
            TextRecognizerError::ModelLoad
        };
        assert_eq!(
            TextRecognizer::new(models, options).map(|_| ()),
            Err(expected)
        );
    }
}
