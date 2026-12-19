//! Reads the iPhone speed check's synthetic frames (apps/apple/TestMedia/
//! frame-text-*.jpg) with the real models: a directory holding the two files the
//! core's `frame_text_model_set` names, given as `TACHIAI_OCR_MODELS`.
//! Ignored by default; run with
//! `TACHIAI_OCR_MODELS=… cargo test -p tachiai-ocr --release -- --ignored --nocapture`.

use std::path::{Path, PathBuf};

use tachiai_ocr::{
    TextRecognizer, TextRecognizerFrame, TextRecognizerModels, TextRecognizerOptions,
    TextRecognizerPixelFormat, text_lines_accuracy,
};
use zune_jpeg::JpegDecoder;
use zune_jpeg::zune_core::bytestream::ZCursor;
use zune_jpeg::zune_core::colorspace::ColorSpace;
use zune_jpeg::zune_core::options::DecoderOptions;

fn frame(path: &Path) -> TextRecognizerFrame {
    let bytes = std::fs::read(path).expect("frame");
    let options = DecoderOptions::default().jpeg_set_out_colorspace(ColorSpace::RGBA);
    let mut decoder = JpegDecoder::new_with_options(ZCursor::new(bytes.as_slice()), options);
    let pixels = decoder.decode().expect("JPEG");
    let info = decoder.info().expect("JPEG information");
    TextRecognizerFrame {
        pixels,
        width: info.width as u32,
        height: info.height as u32,
        bytes_per_row: info.width as u32 * 4,
        format: TextRecognizerPixelFormat::Rgba,
    }
}

#[test]
#[ignore = "needs the downloaded models (TACHIAI_OCR_MODELS)"]
fn reads_the_speed_check_frames() {
    let models = PathBuf::from(std::env::var("TACHIAI_OCR_MODELS").expect("TACHIAI_OCR_MODELS"));
    let recognizer = TextRecognizer::new(
        TextRecognizerModels {
            detection: models
                .join("ch_PP-OCRv5_mobile_det.onnx")
                .display()
                .to_string(),
            recognition: models
                .join("ch_PP-OCRv5_rec_mobile_infer.onnx")
                .display()
                .to_string(),
        },
        TextRecognizerOptions {
            threads: 2,
            japanese_only: true,
        },
    )
    .expect("models");
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../apps/apple/TestMedia");
    let listing: serde_like::Listing = serde_like::read(&root.join("frame-text.json"));
    let (mut total, mut exact, mut expected) = (0.0, 0, 0);
    for (image, lines) in listing.frames {
        let result = recognizer
            .recognize(frame(&root.join(&image)))
            .expect("recognize");
        for line in &result.lines {
            assert!(line.confidence >= 0.5 && line.width > 0 && line.height > 0);
            assert_eq!(line.corners.len(), 4);
            // Each character of the line, in order, inside its box and
            // following the reading direction.
            let joined: String = line.characters.iter().map(|c| c.text.as_str()).collect();
            assert_eq!(joined, line.text);
            let mut previous = i32::MIN;
            for character in &line.characters {
                assert!(character.left >= line.left - 1 && character.top >= line.top - 1);
                assert!(character.left + character.width <= line.left + line.width + 1);
                assert!(character.top + character.height <= line.top + line.height + 1);
                let along = if line.vertical {
                    character.top
                } else {
                    character.left
                };
                assert!(along >= previous, "characters out of order");
                previous = along;
            }
            if std::env::var_os("TACHIAI_OCR_CHARACTERS").is_some() {
                let boxes: Vec<String> = line
                    .characters
                    .iter()
                    .map(|c| format!("{}@{}+{}", c.text, c.left, c.width))
                    .collect();
                println!("  {} [{}]", line.text, boxes.join(" "));
            }
        }
        let score = text_lines_accuracy(
            lines.clone(),
            result.lines.iter().map(|line| line.text.clone()).collect(),
        );
        println!(
            "{image}: accuracy {:.3}, {}/{} exact, detection {:.0} ms, recognition {:.0} ms",
            score.accuracy, score.exact, score.expected, result.detection_ms, result.recognition_ms
        );
        total += score.accuracy * score.expected as f64;
        exact += score.exact;
        expected += score.expected;
    }
    let accuracy = total / expected as f64;
    println!("all: accuracy {accuracy:.3}, {exact}/{expected} exact");
    assert!(accuracy >= 0.9, "accuracy {accuracy}");
}

/// The listing's few fields, read without a JSON dependency: each frame's
/// `"image"` and its `"lines"`.
mod serde_like {
    use std::path::Path;

    pub struct Listing {
        pub frames: Vec<(String, Vec<String>)>,
    }

    fn strings(text: &str) -> Vec<String> {
        text.split('"')
            .skip(1)
            .step_by(2)
            .map(str::to_owned)
            .collect()
    }

    pub fn read(path: &Path) -> Listing {
        let text = std::fs::read_to_string(path).expect("frame-text.json");
        let frames = text
            .split("\"image\":")
            .skip(1)
            .map(|part| {
                let image = strings(part).remove(0);
                let lines = part
                    .split_once("\"lines\":")
                    .and_then(|(_, rest)| rest.split_once(']'))
                    .map(|(list, _)| strings(list))
                    .unwrap_or_default();
                (image, lines)
            })
            .collect();
        Listing { frames }
    }
}
