//! Runs PP-OCR over the images of a manifest and scores rendered captions.
//!
//! ocr --det DET.onnx --rec REC.onnx --dict DICT.txt --manifest M.json
//!     [--threads N] [--repeat R] [--det-limit PX] --out OUT.json
//!
//! The manifest is a list of {"image": path, "condition": name,
//! "items": [{"text": truth, "box": [x0, y0, x1, y1], "kind": name}]};
//! items may be empty for unlabelled frames.

use std::path::PathBuf;
use std::time::Instant;

use anyhow::{Context, Result};
use serde::Deserialize;
use serde_json::json;
use translate_spike::metrics::char_accuracy;
use translate_spike::ocr::{Line, Ocr};
use translate_spike::{peak_rss_kib, rss_kib};

#[derive(Deserialize)]
struct Entry {
    image: PathBuf,
    #[serde(default)]
    condition: String,
    #[serde(default)]
    items: Vec<Item>,
}

#[derive(Deserialize)]
struct Item {
    text: String,
    #[serde(rename = "box")]
    bounds: [f32; 4],
    #[serde(default)]
    kind: String,
}

/// The recognised text whose line centres fall inside a truth box, in
/// reading order.
fn text_in(lines: &[Line], bounds: [f32; 4]) -> String {
    let margin = 4.0;
    lines
        .iter()
        .filter(|line| {
            let cx = line.quad.iter().map(|p| p[0]).sum::<f32>() / 4.0;
            let cy = line.quad.iter().map(|p| p[1]).sum::<f32>() / 4.0;
            cx >= bounds[0] - margin
                && cx <= bounds[2] + margin
                && cy >= bounds[1] - margin
                && cy <= bounds[3] + margin
        })
        .map(|line| line.text.as_str())
        .collect::<Vec<_>>()
        .join("")
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let value = |name: &str| {
        args.iter()
            .position(|a| a == name)
            .map(|i| args[i + 1].clone())
    };
    let threads: usize = value("--threads").map_or(Ok(1), |v| v.parse())?;
    let repeat: usize = value("--repeat").map_or(Ok(1), |v| v.parse())?;
    let manifest: Vec<Entry> = serde_json::from_str(&std::fs::read_to_string(
        value("--manifest").context("--manifest")?,
    )?)?;
    let rss_before = rss_kib();
    let start = Instant::now();
    let mut ocr = Ocr::new(
        value("--det").context("--det")?.as_ref(),
        value("--rec").context("--rec")?.as_ref(),
        value("--dict").context("--dict")?.as_ref(),
        threads,
    )?;
    if let Some(charset) = value("--charset") {
        ocr.restrict(&std::fs::read_to_string(charset)?);
    }
    if let Some(limit) = value("--det-limit") {
        ocr.det_limit = limit.parse()?;
    }
    let load_ms = start.elapsed().as_secs_f64() * 1e3;
    let rss_loaded = rss_kib();

    let mut frames = Vec::new();
    for entry in &manifest {
        let image = image::open(&entry.image)
            .with_context(|| entry.image.display().to_string())?
            .to_rgb8();
        let (mut lines, mut timing) = ocr.run(&image)?;
        for _ in 1..repeat {
            let (again, t) = ocr.run(&image)?;
            if t.total_ms < timing.total_ms {
                (lines, timing) = (again, t);
            }
        }
        let items: Vec<_> = entry
            .items
            .iter()
            .map(|item| {
                let found = text_in(&lines, item.bounds);
                json!({"kind": item.kind, "truth": item.text, "found": found,
                       "accuracy": char_accuracy(&item.text, &found),
                       "chars": item.text.chars().count()})
            })
            .collect();
        frames.push(json!({
            "image": entry.image, "condition": entry.condition,
            "width": image.width(), "height": image.height(),
            "timing": timing, "lines": lines, "items": items,
        }));
    }
    let report = json!({
        "threads": threads, "load_ms": load_ms, "rss_before_kib": rss_before,
        "rss_after_load_kib": rss_loaded, "peak_rss_kib": peak_rss_kib(), "frames": frames,
    });
    std::fs::write(
        value("--out").context("--out")?,
        serde_json::to_string_pretty(&report)?,
    )?;
    eprintln!(
        "load {load_ms:.0} ms, {} frames, peak {:?} KiB",
        manifest.len(),
        peak_rss_kib()
    );
    Ok(())
}
