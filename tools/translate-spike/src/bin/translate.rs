//! Translates a JSON test set with Bergamot and reports outputs and timings.
//!
//! translate --set SET.json --config MODEL.yml [--workers N] [--presplit]
//!           [--repeat R] --out OUT.json

use std::time::Instant;

use anyhow::{Context, Result};
use serde::Deserialize;
use serde_json::json;
use translate_spike::bergamot::Engine;
use translate_spike::{peak_rss_kib, rss_kib};

#[derive(Deserialize)]
struct Item {
    id: String,
    ja: String,
}

/// Splits after Japanese sentence-final punctuation, keeping it.
fn split_sentences(text: &str) -> Vec<String> {
    let mut parts = Vec::new();
    let mut current = String::new();
    for c in text.chars() {
        current.push(c);
        if matches!(c, '。' | '！' | '？') {
            parts.push(std::mem::take(&mut current));
        }
    }
    if !current.trim().is_empty() {
        parts.push(current);
    }
    parts
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().collect();
    let value = |name: &str| {
        args.iter()
            .position(|a| a == name)
            .map(|i| args[i + 1].clone())
    };
    let set: Vec<Item> =
        serde_json::from_str(&std::fs::read_to_string(value("--set").context("--set")?)?)?;
    let config = std::fs::read_to_string(value("--config").context("--config")?)?;
    let workers: usize = value("--workers").map_or(Ok(0), |v| v.parse())?;
    let repeat: usize = value("--repeat").map_or(Ok(3), |v| v.parse())?;
    let presplit = args.iter().any(|a| a == "--presplit");
    let out = value("--out").context("--out")?;

    let rss_before = rss_kib();
    let start = Instant::now();
    let mut engine = Engine::new(&config, workers)?;
    let load_ms = start.elapsed().as_secs_f64() * 1e3;
    let rss_loaded = rss_kib();

    let translate_one = |engine: &mut Engine, text: &str| -> Result<String> {
        if presplit {
            let parts = split_sentences(text);
            let refs: Vec<&str> = parts.iter().map(String::as_str).collect();
            Ok(engine.translate(&refs)?.join(" "))
        } else {
            Ok(engine.translate(&[text])?.remove(0))
        }
    };

    // Warm up (first call allocates the workspace).
    translate_one(&mut engine, "テスト")?;

    // One string per call, as the app translates provider text.
    let mut rows = Vec::new();
    for item in &set {
        let mut best = f64::MAX;
        let mut output = String::new();
        for _ in 0..repeat {
            let start = Instant::now();
            output = translate_one(&mut engine, &item.ja)?;
            best = best.min(start.elapsed().as_secs_f64() * 1e3);
        }
        rows.push(
            json!({"id": item.id, "ja": item.ja, "en": output, "ms": best,
            "chars": item.ja.chars().count()}),
        );
    }

    // Everything in one call (batched; parallel when workers > 1).
    let all: Vec<&str> = set.iter().map(|item| item.ja.as_str()).collect();
    let mut batch_best = f64::MAX;
    for _ in 0..repeat {
        let start = Instant::now();
        engine.translate(&all)?;
        batch_best = batch_best.min(start.elapsed().as_secs_f64() * 1e3);
    }

    let total: f64 = rows.iter().map(|r| r["ms"].as_f64().unwrap_or(0.0)).sum();
    let report = json!({
        "workers": workers,
        "presplit": presplit,
        "load_ms": load_ms,
        "rss_before_kib": rss_before,
        "rss_after_load_kib": rss_loaded,
        "peak_rss_kib": peak_rss_kib(),
        "per_string_total_ms": total,
        "per_string_mean_ms": total / rows.len() as f64,
        "batch_all_ms": batch_best,
        "strings": rows,
    });
    std::fs::write(&out, serde_json::to_string_pretty(&report)?)?;
    eprintln!(
        "load {load_ms:.0} ms, per-string mean {:.1} ms, batch {batch_best:.0} ms, peak {:?} KiB",
        total / set.len() as f64,
        peak_rss_kib()
    );
    Ok(())
}
