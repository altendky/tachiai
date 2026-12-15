//! PP-OCR (DB text detection, CTC text recognition) through ONNX Runtime.
//!
//! Pre- and post-processing follow PaddleOCR's defaults: detection resized
//! to multiples of 32 and normalised with ImageNet statistics in BGR order,
//! a 0.3 probability threshold, boxes scored at 0.6 or more and expanded
//! (unclipped) by 1.5 x area / perimeter; recognition at a height of 48,
//! normalised to [-1, 1], greedy CTC decoding, lines below 0.5 confidence
//! dropped. Text-line orientation classification is not used.

use std::path::Path;
use std::time::Instant;

use anyhow::{Context, Result, anyhow, bail};
use image::{GrayImage, Luma, RgbImage, imageops::FilterType};
use imageproc::contours::{BorderType, find_contours};
use imageproc::point::Point;
use ort::session::Session;
use ort::session::builder::GraphOptimizationLevel;
use ort::value::Tensor;
use serde::Serialize;

const DET_MEAN: [f32; 3] = [0.485, 0.456, 0.406];
const DET_STD: [f32; 3] = [0.229, 0.224, 0.225];
const DET_THRESHOLD: f32 = 0.3;
const BOX_THRESHOLD: f32 = 0.6;
const UNCLIP_RATIO: f32 = 1.5;
const REC_HEIGHT: usize = 48;
const REC_MAX_WIDTH: usize = 3200;
const REC_BATCH: usize = 6;
const TEXT_SCORE: f32 = 0.5;

/// A recognised line: its quadrilateral in image pixels (top-left,
/// top-right, bottom-right, bottom-left), text and confidence.
#[derive(Debug, Clone, Serialize)]
pub struct Line {
    pub quad: [[f32; 2]; 4],
    pub text: String,
    pub score: f32,
}

/// Time spent in each stage of one frame, in milliseconds.
#[derive(Debug, Clone, Default, Serialize)]
pub struct Timing {
    pub detect_ms: f64,
    pub recognise_ms: f64,
    pub total_ms: f64,
    pub boxes: usize,
}

pub struct Ocr {
    detector: Session,
    recogniser: Session,
    characters: Vec<String>,
    /// Classes the decoder may choose; None allows all. Used to keep a
    /// Chinese-and-Japanese recogniser to characters Japanese text uses.
    allowed: Option<Vec<bool>>,
    /// Long-side limit for detection input (PaddleOCR's limit_side_len,
    /// limit_type "max").
    pub det_limit: u32,
}

impl Ocr {
    pub fn new(
        detector: &Path,
        recogniser: &Path,
        dictionary: &Path,
        threads: usize,
    ) -> Result<Self> {
        let environment = ort::init().build().map_err(|e| anyhow!("ort: {e}"))?;
        let session = |path: &Path| -> Result<Session> {
            let error = |e: ort::Error<_>| anyhow!("ort: {e}");
            Session::builder(&environment)
                .map_err(|e| anyhow!("ort: {e}"))?
                .with_optimization_level(GraphOptimizationLevel::All)
                .map_err(error)?
                .with_intra_threads(threads)
                .map_err(error)?
                .with_inter_threads(1)
                .map_err(error)?
                .commit_from_file(path)
                .map_err(|e| anyhow!("ort: {e}"))
                .with_context(|| format!("loading {}", path.display()))
        };
        let mut characters = vec![String::new()]; // CTC blank
        for line in std::fs::read_to_string(dictionary)?.lines() {
            characters.push(line.trim_end_matches('\r').to_owned());
        }
        characters.push(" ".to_owned());
        Ok(Self {
            detector: session(detector)?,
            recogniser: session(recogniser)?,
            characters,
            allowed: None,
            det_limit: 960,
        })
    }

    /// Restricts decoding to the characters in `charset` (plus the blank
    /// and space).
    pub fn restrict(&mut self, charset: &str) {
        let allowed: std::collections::HashSet<&str> = charset.lines().collect();
        self.allowed = Some(
            self.characters
                .iter()
                .enumerate()
                .map(|(i, c)| i == 0 || c == " " || allowed.contains(c.as_str()))
                .collect(),
        );
    }

    pub fn run(&mut self, image: &RgbImage) -> Result<(Vec<Line>, Timing)> {
        let start = Instant::now();
        let quads = self.detect(image)?;
        let detect_ms = start.elapsed().as_secs_f64() * 1e3;
        let started = Instant::now();
        let crops: Vec<RgbImage> = quads.iter().map(|quad| crop(image, quad)).collect();
        let texts = self.recognise(&crops)?;
        let recognise_ms = started.elapsed().as_secs_f64() * 1e3;
        let lines: Vec<Line> = quads
            .into_iter()
            .zip(texts)
            .filter(|(_, (text, score))| *score >= TEXT_SCORE && !text.trim().is_empty())
            .map(|(quad, (text, score))| Line { quad, text, score })
            .collect();
        let timing = Timing {
            detect_ms,
            recognise_ms,
            total_ms: start.elapsed().as_secs_f64() * 1e3,
            boxes: lines.len(),
        };
        Ok((lines, timing))
    }

    fn detect(&mut self, image: &RgbImage) -> Result<Vec<[[f32; 2]; 4]>> {
        let (width, height) = image.dimensions();
        let scale = (self.det_limit as f32 / width.max(height) as f32).min(1.0);
        let round = |value: f32| ((value / 32.0).round() as u32).max(1) * 32;
        let (resized_w, resized_h) = (round(width as f32 * scale), round(height as f32 * scale));
        let resized = image::imageops::resize(image, resized_w, resized_h, FilterType::Triangle);
        let (w, h) = (resized_w as usize, resized_h as usize);
        let mut data = vec![0f32; 3 * h * w];
        for (x, y, pixel) in resized.enumerate_pixels() {
            // BGR channel order, as PaddleOCR reads images with OpenCV.
            for (channel, value) in [pixel[2], pixel[1], pixel[0]].into_iter().enumerate() {
                data[channel * h * w + y as usize * w + x as usize] =
                    (value as f32 / 255.0 - DET_MEAN[channel]) / DET_STD[channel];
            }
        }
        let input = Tensor::from_array(([1usize, 3, h, w], data))?;
        let outputs = self.detector.run(ort::inputs![input])?;
        let (shape, probabilities) = outputs[0].try_extract_tensor::<f32>()?;
        if shape.len() != 4 || shape[2] as usize != h || shape[3] as usize != w {
            bail!("unexpected detector output shape {shape:?}");
        }
        let probabilities = probabilities.to_vec();
        let mut mask = GrayImage::new(resized_w, resized_h);
        for (index, probability) in probabilities.iter().enumerate() {
            if *probability > DET_THRESHOLD {
                mask.put_pixel((index % w) as u32, (index / w) as u32, Luma([255]));
            }
        }
        let (scale_x, scale_y) = (
            width as f32 / resized_w as f32,
            height as f32 / resized_h as f32,
        );
        let mut quads = Vec::new();
        for contour in find_contours::<i32>(&mask) {
            if contour.border_type != BorderType::Outer || contour.points.len() < 4 {
                continue;
            }
            let quad = min_area_rect(&contour.points);
            let (side_a, side_b) = (distance(quad[0], quad[1]), distance(quad[1], quad[2]));
            if side_a.min(side_b) < 3.0 {
                continue;
            }
            if polygon_score(&probabilities, w, h, &contour.points) < BOX_THRESHOLD {
                continue;
            }
            let area = side_a * side_b;
            let expand = area * UNCLIP_RATIO / (2.0 * (side_a + side_b));
            let expanded = expand_rect(&quad, expand);
            let (long, short) = {
                let (a, b) = (
                    distance(expanded[0], expanded[1]),
                    distance(expanded[1], expanded[2]),
                );
                (a.max(b), a.min(b))
            };
            if short < 5.0 || long < 5.0 {
                continue;
            }
            let ordered = order_points(&expanded).map(|[x, y]| {
                [
                    (x * scale_x).clamp(0.0, width as f32 - 1.0),
                    (y * scale_y).clamp(0.0, height as f32 - 1.0),
                ]
            });
            quads.push(ordered);
        }
        // Reading order as PaddleOCR's `sorted_boxes`: top to bottom, then
        // left to right among neighbours less than 10 px apart vertically.
        // (A tolerance inside a sort comparator is not a total order.)
        quads.sort_by(|a, b| {
            a[0][1]
                .total_cmp(&b[0][1])
                .then(a[0][0].total_cmp(&b[0][0]))
        });
        for i in 0..quads.len().saturating_sub(1) {
            for j in (0..=i).rev() {
                let (upper, lower) = (quads[j][0], quads[j + 1][0]);
                if (lower[1] - upper[1]).abs() < 10.0 && lower[0] < upper[0] {
                    quads.swap(j, j + 1);
                } else {
                    break;
                }
            }
        }
        Ok(quads)
    }

    fn recognise(&mut self, crops: &[RgbImage]) -> Result<Vec<(String, f32)>> {
        let mut order: Vec<usize> = (0..crops.len()).collect();
        let ratio = |image: &RgbImage| image.width() as f32 / image.height().max(1) as f32;
        order.sort_by(|a, b| ratio(&crops[*a]).total_cmp(&ratio(&crops[*b])));
        let mut results = vec![(String::new(), 0.0); crops.len()];
        for chunk in order.chunks(REC_BATCH) {
            let max_ratio = chunk
                .iter()
                .map(|i| ratio(&crops[*i]))
                .fold(320.0 / 48.0, f32::max);
            let batch_w = ((REC_HEIGHT as f32 * max_ratio).ceil() as usize).min(REC_MAX_WIDTH);
            let mut data = vec![0f32; chunk.len() * 3 * REC_HEIGHT * batch_w];
            for (slot, index) in chunk.iter().enumerate() {
                let crop = &crops[*index];
                let target_w =
                    ((REC_HEIGHT as f32 * ratio(crop)).ceil() as usize).clamp(1, batch_w);
                let resized = image::imageops::resize(
                    crop,
                    target_w as u32,
                    REC_HEIGHT as u32,
                    FilterType::Triangle,
                );
                let base = slot * 3 * REC_HEIGHT * batch_w;
                for (x, y, pixel) in resized.enumerate_pixels() {
                    for (channel, value) in [pixel[2], pixel[1], pixel[0]].into_iter().enumerate() {
                        data[base
                            + channel * REC_HEIGHT * batch_w
                            + y as usize * batch_w
                            + x as usize] = (value as f32 / 255.0 - 0.5) / 0.5;
                    }
                }
            }
            let input = Tensor::from_array(([chunk.len(), 3, REC_HEIGHT, batch_w], data))?;
            let outputs = self.recogniser.run(ort::inputs![input])?;
            let (shape, probabilities) = outputs[0].try_extract_tensor::<f32>()?;
            let (steps, classes) = (shape[1] as usize, shape[2] as usize);
            if classes != self.characters.len() {
                bail!(
                    "recogniser has {classes} classes, dictionary {}",
                    self.characters.len()
                );
            }
            for (slot, index) in chunk.iter().enumerate() {
                let mut text = String::new();
                let mut confidence = Vec::new();
                let mut previous = 0usize;
                for step in 0..steps {
                    let row = &probabilities[(slot * steps + step) * classes..][..classes];
                    let allowed = self.allowed.as_deref();
                    let (best, probability) =
                        row.iter().enumerate().fold((0, f32::MIN), |acc, (i, p)| {
                            if *p > acc.1 && allowed.is_none_or(|a| a[i]) {
                                (i, *p)
                            } else {
                                acc
                            }
                        });
                    if best != 0 && best != previous {
                        text.push_str(&self.characters[best]);
                        confidence.push(probability);
                    }
                    previous = best;
                }
                let score = if confidence.is_empty() {
                    0.0
                } else {
                    confidence.iter().sum::<f32>() / confidence.len() as f32
                };
                results[*index] = (text, score);
            }
        }
        Ok(results)
    }
}

/// Minimum-area enclosing rectangle by rotating calipers over the convex
/// hull. (imageproc's `min_area_rect` returned skewed, non-enclosing
/// rectangles for some long text regions.)
fn min_area_rect(points: &[Point<i32>]) -> [[f32; 2]; 4] {
    let hull: Vec<[f32; 2]> = imageproc::geometry::convex_hull(points.to_vec())
        .into_iter()
        .map(|p| [p.x as f32, p.y as f32])
        .collect();
    if hull.len() < 3 {
        let (min_x, max_x) = hull
            .iter()
            .fold((f32::MAX, f32::MIN), |a, p| (a.0.min(p[0]), a.1.max(p[0])));
        let (min_y, max_y) = hull
            .iter()
            .fold((f32::MAX, f32::MIN), |a, p| (a.0.min(p[1]), a.1.max(p[1])));
        return [
            [min_x, min_y],
            [max_x, min_y],
            [max_x, max_y],
            [min_x, max_y],
        ];
    }
    let mut best = (f32::MAX, [[0.0; 2]; 4]);
    for i in 0..hull.len() {
        let (a, b) = (hull[i], hull[(i + 1) % hull.len()]);
        let u = unit([b[0] - a[0], b[1] - a[1]]);
        let v = [-u[1], u[0]];
        let (mut lo_u, mut hi_u, mut lo_v, mut hi_v) = (f32::MAX, f32::MIN, f32::MAX, f32::MIN);
        for p in &hull {
            let (pu, pv) = (p[0] * u[0] + p[1] * u[1], p[0] * v[0] + p[1] * v[1]);
            (lo_u, hi_u, lo_v, hi_v) = (lo_u.min(pu), hi_u.max(pu), lo_v.min(pv), hi_v.max(pv));
        }
        let area = (hi_u - lo_u) * (hi_v - lo_v);
        if area < best.0 {
            let corner = |cu: f32, cv: f32| [u[0] * cu + v[0] * cv, u[1] * cu + v[1] * cv];
            best = (
                area,
                [
                    corner(lo_u, lo_v),
                    corner(hi_u, lo_v),
                    corner(hi_u, hi_v),
                    corner(lo_u, hi_v),
                ],
            );
        }
    }
    best.1
}

fn distance(a: [f32; 2], b: [f32; 2]) -> f32 {
    ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2)).sqrt()
}

/// Mean probability inside a contour's polygon.
fn polygon_score(probabilities: &[f32], w: usize, h: usize, points: &[Point<i32>]) -> f32 {
    let (min_x, max_x) = points.iter().fold((i32::MAX, i32::MIN), |acc, p| {
        (acc.0.min(p.x), acc.1.max(p.x))
    });
    let (min_y, max_y) = points.iter().fold((i32::MAX, i32::MIN), |acc, p| {
        (acc.0.min(p.y), acc.1.max(p.y))
    });
    let (mut sum, mut count) = (0f32, 0usize);
    for y in min_y.max(0)..=max_y.min(h as i32 - 1) {
        for x in min_x.max(0)..=max_x.min(w as i32 - 1) {
            if inside(points, x as f32 + 0.5, y as f32 + 0.5) || points.len() < 3 {
                sum += probabilities[y as usize * w + x as usize];
                count += 1;
            }
        }
    }
    if count == 0 {
        // Thin contour: score its own pixels.
        let sum: f32 = points
            .iter()
            .map(|p| probabilities[p.y as usize * w + p.x as usize])
            .sum();
        return sum / points.len() as f32;
    }
    sum / count as f32
}

fn inside(points: &[Point<i32>], x: f32, y: f32) -> bool {
    let mut result = false;
    let mut j = points.len() - 1;
    for i in 0..points.len() {
        let (xi, yi, xj, yj) = (
            points[i].x as f32,
            points[i].y as f32,
            points[j].x as f32,
            points[j].y as f32,
        );
        if (yi > y) != (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi {
            result = !result;
        }
        j = i;
    }
    result
}

/// Moves each side of a rectangle outwards by `amount`.
fn expand_rect(quad: &[[f32; 2]; 4], amount: f32) -> [[f32; 2]; 4] {
    let center = [
        quad.iter().map(|p| p[0]).sum::<f32>() / 4.0,
        quad.iter().map(|p| p[1]).sum::<f32>() / 4.0,
    ];
    let u = unit([quad[1][0] - quad[0][0], quad[1][1] - quad[0][1]]);
    let v = unit([quad[3][0] - quad[0][0], quad[3][1] - quad[0][1]]);
    quad.map(|p| {
        let (dx, dy) = (p[0] - center[0], p[1] - center[1]);
        let su = (dx * u[0] + dy * u[1]).signum();
        let sv = (dx * v[0] + dy * v[1]).signum();
        [
            p[0] + (su * u[0] + sv * v[0]) * amount,
            p[1] + (su * u[1] + sv * v[1]) * amount,
        ]
    })
}

fn unit(v: [f32; 2]) -> [f32; 2] {
    let length = (v[0] * v[0] + v[1] * v[1]).sqrt().max(1e-6);
    [v[0] / length, v[1] / length]
}

/// Orders four corners as top-left, top-right, bottom-right, bottom-left.
fn order_points(quad: &[[f32; 2]; 4]) -> [[f32; 2]; 4] {
    let mut points = quad.to_vec();
    points.sort_by(|a, b| a[0].total_cmp(&b[0]));
    let (mut left, mut right) = (vec![points[0], points[1]], vec![points[2], points[3]]);
    left.sort_by(|a, b| a[1].total_cmp(&b[1]));
    right.sort_by(|a, b| a[1].total_cmp(&b[1]));
    [left[0], right[0], right[1], left[1]]
}

/// Samples the quadrilateral into an upright crop (affine from three
/// corners, bilinear); tall crops are rotated a quarter turn
/// anticlockwise, as PaddleOCR does for vertical text.
fn crop(image: &RgbImage, quad: &[[f32; 2]; 4]) -> RgbImage {
    let crop_w = distance(quad[0], quad[1])
        .max(distance(quad[3], quad[2]))
        .round()
        .max(1.0) as u32;
    let crop_h = distance(quad[0], quad[3])
        .max(distance(quad[1], quad[2]))
        .round()
        .max(1.0) as u32;
    let mut out = RgbImage::new(crop_w, crop_h);
    let (origin, along, down) = (
        quad[0],
        [quad[1][0] - quad[0][0], quad[1][1] - quad[0][1]],
        [quad[3][0] - quad[0][0], quad[3][1] - quad[0][1]],
    );
    for y in 0..crop_h {
        for x in 0..crop_w {
            let (s, t) = (
                (x as f32 + 0.5) / crop_w as f32,
                (y as f32 + 0.5) / crop_h as f32,
            );
            let source = [
                origin[0] + along[0] * s + down[0] * t,
                origin[1] + along[1] * s + down[1] * t,
            ];
            out.put_pixel(x, y, bilinear(image, source[0] - 0.5, source[1] - 0.5));
        }
    }
    if crop_h as f32 >= crop_w as f32 * 1.5 {
        image::imageops::rotate270(&out)
    } else {
        out
    }
}

fn bilinear(image: &RgbImage, x: f32, y: f32) -> image::Rgb<u8> {
    let (w, h) = (image.width() as i32, image.height() as i32);
    let (x0, y0) = (x.floor() as i32, y.floor() as i32);
    let (fx, fy) = (x - x0 as f32, y - y0 as f32);
    let pixel = |px: i32, py: i32| {
        image
            .get_pixel(px.clamp(0, w - 1) as u32, py.clamp(0, h - 1) as u32)
            .0
    };
    let (a, b, c, d) = (
        pixel(x0, y0),
        pixel(x0 + 1, y0),
        pixel(x0, y0 + 1),
        pixel(x0 + 1, y0 + 1),
    );
    let mut result = [0u8; 3];
    for channel in 0..3 {
        let top = a[channel] as f32 * (1.0 - fx) + b[channel] as f32 * fx;
        let bottom = c[channel] as f32 * (1.0 - fx) + d[channel] as f32 * fx;
        result[channel] = (top * (1.0 - fy) + bottom * fy).round() as u8;
    }
    image::Rgb(result)
}
