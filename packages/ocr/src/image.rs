//! The picture work around the two models, without ONNX Runtime: reading a
//! frame buffer, resizing, finding text regions in the detector's
//! probability map and cutting each region out upright for the recognizer.
//!
//! It follows PaddleOCR's defaults (DB post-processing: a 0.3 threshold,
//! regions scored at 0.6 or more, rectangles expanded by 1.5 × area /
//! perimeter) as the #1751 spike measured them.

/// An RGB picture, 8 bits a channel, rows packed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Rgb {
    pub width: usize,
    pub height: usize,
    pub data: Vec<u8>,
}

impl Rgb {
    pub fn pixel(&self, x: usize, y: usize) -> [u8; 3] {
        let at = (y * self.width + x) * 3;
        [self.data[at], self.data[at + 1], self.data[at + 2]]
    }

    /// Reads a 4-byte-per-pixel buffer (BGRA or RGBA, alpha ignored).
    pub fn from_frame(
        pixels: &[u8],
        width: usize,
        height: usize,
        stride: usize,
        bgra: bool,
    ) -> Self {
        let mut data = Vec::with_capacity(width * height * 3);
        for y in 0..height {
            let row = &pixels[y * stride..y * stride + width * 4];
            for pixel in row.as_chunks::<4>().0 {
                if bgra {
                    data.extend_from_slice(&[pixel[2], pixel[1], pixel[0]]);
                } else {
                    data.extend_from_slice(&[pixel[0], pixel[1], pixel[2]]);
                }
            }
        }
        Self {
            width,
            height,
            data,
        }
    }

    /// A quarter turn anticlockwise, as PaddleOCR turns vertical text.
    pub fn rotate_anticlockwise(&self) -> Self {
        let (width, height) = (self.height, self.width);
        let mut data = vec![0; width * height * 3];
        for y in 0..height {
            for x in 0..width {
                let source = self.pixel(self.width - 1 - y, x);
                let at = (y * width + x) * 3;
                data[at..at + 3].copy_from_slice(&source);
            }
        }
        Self {
            width,
            height,
            data,
        }
    }

    /// Resizes with a triangle (linear) filter whose support widens when
    /// shrinking, as the `image` crate's `FilterType::Triangle` the spike
    /// used.
    pub fn resize(&self, width: usize, height: usize) -> Self {
        let width = width.max(1);
        let height = height.max(1);
        let horizontal = weights(self.width, width);
        let vertical = weights(self.height, height);
        // Rows first, kept as floats.
        let mut rows = vec![0f32; self.height * width * 3];
        for y in 0..self.height {
            for (x, (start, taps)) in horizontal.iter().enumerate() {
                let mut sum = [0f32; 3];
                for (offset, weight) in taps.iter().enumerate() {
                    let at = (y * self.width + start + offset) * 3;
                    for (channel, total) in sum.iter_mut().enumerate() {
                        *total += self.data[at + channel] as f32 * weight;
                    }
                }
                let at = (y * width + x) * 3;
                rows[at..at + 3].copy_from_slice(&sum);
            }
        }
        let mut data = vec![0u8; width * height * 3];
        for (y, (start, taps)) in vertical.iter().enumerate() {
            for x in 0..width {
                let mut sum = [0f32; 3];
                for (offset, weight) in taps.iter().enumerate() {
                    let at = ((start + offset) * width + x) * 3;
                    for (channel, total) in sum.iter_mut().enumerate() {
                        *total += rows[at + channel] * weight;
                    }
                }
                let at = (y * width + x) * 3;
                for channel in 0..3 {
                    data[at + channel] = sum[channel].round().clamp(0.0, 255.0) as u8;
                }
            }
        }
        Self {
            width,
            height,
            data,
        }
    }

    /// Bilinear sample at a position in pixel units (pixel centres at
    /// whole numbers), clamped at the edges.
    fn bilinear(&self, x: f32, y: f32) -> [u8; 3] {
        let (x0, y0) = (x.floor(), y.floor());
        let (fx, fy) = (x - x0, y - y0);
        let clamp = |value: f32, limit: usize| (value as i64).clamp(0, limit as i64 - 1) as usize;
        let (left, right) = (clamp(x0, self.width), clamp(x0 + 1.0, self.width));
        let (top, bottom) = (clamp(y0, self.height), clamp(y0 + 1.0, self.height));
        let (a, b) = (self.pixel(left, top), self.pixel(right, top));
        let (c, d) = (self.pixel(left, bottom), self.pixel(right, bottom));
        let mut result = [0u8; 3];
        for channel in 0..3 {
            let upper = a[channel] as f32 * (1.0 - fx) + b[channel] as f32 * fx;
            let lower = c[channel] as f32 * (1.0 - fx) + d[channel] as f32 * fx;
            result[channel] = (upper * (1.0 - fy) + lower * fy).round() as u8;
        }
        result
    }

    /// Samples a quadrilateral (top-left, top-right, bottom-right,
    /// bottom-left) into an upright picture; a crop at least 1.5 times
    /// taller than wide is turned a quarter anticlockwise and reported
    /// vertical.
    pub fn crop(&self, quad: &Quad) -> (Self, bool) {
        let width = distance(quad[0], quad[1])
            .max(distance(quad[3], quad[2]))
            .round()
            .max(1.0) as usize;
        let height = distance(quad[0], quad[3])
            .max(distance(quad[1], quad[2]))
            .round()
            .max(1.0) as usize;
        let origin = quad[0];
        let along = [quad[1][0] - quad[0][0], quad[1][1] - quad[0][1]];
        let down = [quad[3][0] - quad[0][0], quad[3][1] - quad[0][1]];
        let mut data = Vec::with_capacity(width * height * 3);
        for y in 0..height {
            for x in 0..width {
                let s = (x as f32 + 0.5) / width as f32;
                let t = (y as f32 + 0.5) / height as f32;
                let source = [
                    origin[0] + along[0] * s + down[0] * t,
                    origin[1] + along[1] * s + down[1] * t,
                ];
                data.extend_from_slice(&self.bilinear(source[0] - 0.5, source[1] - 0.5));
            }
        }
        let crop = Self {
            width,
            height,
            data,
        };
        if height as f32 >= width as f32 * 1.5 {
            (crop.rotate_anticlockwise(), true)
        } else {
            (crop, false)
        }
    }
}

/// For each output position, the first input index and the weights of the
/// inputs from there.
fn weights(input: usize, output: usize) -> Vec<(usize, Vec<f32>)> {
    let ratio = input as f32 / output as f32;
    let scale = ratio.max(1.0);
    let support = scale;
    (0..output)
        .map(|index| {
            let centre = (index as f32 + 0.5) * ratio;
            let start = ((centre - support).floor() as i64).max(0) as usize;
            let end = ((centre + support).ceil() as i64).min(input as i64) as usize;
            let mut taps: Vec<f32> = (start..end)
                .map(|source| {
                    let distance = ((source as f32 + 0.5 - centre) / scale).abs();
                    (1.0 - distance).max(0.0)
                })
                .collect();
            let total: f32 = taps.iter().sum();
            if total > 0.0 {
                for tap in &mut taps {
                    *tap /= total;
                }
                (start, taps)
            } else {
                let nearest = (centre.floor() as usize).min(input - 1);
                (nearest, vec![1.0])
            }
        })
        .collect()
}

/// Four corners, clockwise from the top left, in pixels.
pub(crate) type Quad = [[f32; 2]; 4];

const DETECTION_THRESHOLD: f32 = 0.3;
const BOX_THRESHOLD: f32 = 0.6;
const UNCLIP_RATIO: f32 = 1.5;

/// The text regions in a detector's probability map (`width` × `height`),
/// in reading order, scaled to a picture of `frame_width` × `frame_height`.
pub(crate) fn regions(
    probabilities: &[f32],
    width: usize,
    height: usize,
    frame_width: usize,
    frame_height: usize,
) -> Vec<Quad> {
    let scale_x = frame_width as f32 / width as f32;
    let scale_y = frame_height as f32 / height as f32;
    let mut quads = Vec::new();
    for component in components(probabilities, width, height) {
        if component.boundary.len() < 4 {
            continue;
        }
        let quad = min_area_rect(&component.boundary);
        let (side_a, side_b) = (distance(quad[0], quad[1]), distance(quad[1], quad[2]));
        if side_a.min(side_b) < 3.0 {
            continue;
        }
        if component.score < BOX_THRESHOLD {
            continue;
        }
        let expand = side_a * side_b * UNCLIP_RATIO / (2.0 * (side_a + side_b));
        let expanded = expand_rect(&quad, expand);
        let (a, b) = (
            distance(expanded[0], expanded[1]),
            distance(expanded[1], expanded[2]),
        );
        if a.min(b) < 5.0 {
            continue;
        }
        quads.push(order_points(&expanded).map(|[x, y]| {
            [
                (x * scale_x).clamp(0.0, frame_width as f32 - 1.0),
                (y * scale_y).clamp(0.0, frame_height as f32 - 1.0),
            ]
        }));
    }
    reading_order(&mut quads);
    quads
}

/// Top to bottom, then left to right among neighbours less than 10 px apart
/// vertically, as PaddleOCR's `sorted_boxes`.
fn reading_order(quads: &mut [Quad]) {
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
}

/// One 8-connected region above the threshold: its border pixels and the
/// mean probability inside its outer border (holes included).
struct Component {
    boundary: Vec<[f32; 2]>,
    score: f32,
}

fn components(probabilities: &[f32], width: usize, height: usize) -> Vec<Component> {
    let on: Vec<bool> = probabilities
        .iter()
        .map(|probability| *probability > DETECTION_THRESHOLD)
        .collect();
    let mut label = vec![0u32; on.len()];
    let mut found = Vec::new();
    let mut stack = Vec::new();
    let mut next = 0u32;
    for start in 0..on.len() {
        if !on[start] || label[start] != 0 {
            continue;
        }
        next += 1;
        label[start] = next;
        stack.push(start);
        let mut pixels = Vec::new();
        let (mut min_x, mut min_y, mut max_x, mut max_y) = (usize::MAX, usize::MAX, 0, 0);
        while let Some(index) = stack.pop() {
            pixels.push(index);
            let (x, y) = (index % width, index / width);
            (min_x, min_y, max_x, max_y) = (min_x.min(x), min_y.min(y), max_x.max(x), max_y.max(y));
            for dy in -1i64..=1 {
                for dx in -1i64..=1 {
                    let (nx, ny) = (x as i64 + dx, y as i64 + dy);
                    if nx < 0 || ny < 0 || nx >= width as i64 || ny >= height as i64 {
                        continue;
                    }
                    let neighbour = ny as usize * width + nx as usize;
                    if on[neighbour] && label[neighbour] == 0 {
                        label[neighbour] = next;
                        stack.push(neighbour);
                    }
                }
            }
        }
        // Border pixels: those with a 4-neighbour outside the region.
        let inside = |x: i64, y: i64| {
            x >= 0
                && y >= 0
                && x < width as i64
                && y < height as i64
                && label[y as usize * width + x as usize] == next
        };
        let boundary: Vec<[f32; 2]> = pixels
            .iter()
            .filter(|index| {
                let (x, y) = ((*index % width) as i64, (*index / width) as i64);
                !(inside(x - 1, y) && inside(x + 1, y) && inside(x, y - 1) && inside(x, y + 1))
            })
            .map(|index| [(index % width) as f32, (index / width) as f32])
            .collect();
        // Everything in the bounding box not reachable from its edge
        // through other pixels is inside the outer border.
        let (box_w, box_h) = (max_x - min_x + 1, max_y - min_y + 1);
        let mut outside = vec![false; box_w * box_h];
        let mut fill = Vec::new();
        for by in 0..box_h {
            for bx in 0..box_w {
                let edge = bx == 0 || by == 0 || bx == box_w - 1 || by == box_h - 1;
                let own = label[(min_y + by) * width + min_x + bx] == next;
                if edge && !own && !outside[by * box_w + bx] {
                    outside[by * box_w + bx] = true;
                    fill.push((bx, by));
                }
            }
        }
        while let Some((bx, by)) = fill.pop() {
            for (dx, dy) in [(-1i64, 0i64), (1, 0), (0, -1), (0, 1)] {
                let (nx, ny) = (bx as i64 + dx, by as i64 + dy);
                if nx < 0 || ny < 0 || nx >= box_w as i64 || ny >= box_h as i64 {
                    continue;
                }
                let (nx, ny) = (nx as usize, ny as usize);
                let own = label[(min_y + ny) * width + min_x + nx] == next;
                if !own && !outside[ny * box_w + nx] {
                    outside[ny * box_w + nx] = true;
                    fill.push((nx, ny));
                }
            }
        }
        let (mut sum, mut count) = (0f64, 0usize);
        for by in 0..box_h {
            for bx in 0..box_w {
                if !outside[by * box_w + bx] {
                    sum += probabilities[(min_y + by) * width + min_x + bx] as f64;
                    count += 1;
                }
            }
        }
        found.push(Component {
            boundary,
            score: (sum / count.max(1) as f64) as f32,
        });
    }
    found
}

/// The convex hull, anticlockwise in image coordinates (Andrew's monotone
/// chain).
fn convex_hull(points: &[[f32; 2]]) -> Vec<[f32; 2]> {
    let mut points = points.to_vec();
    points.sort_by(|a, b| a[0].total_cmp(&b[0]).then(a[1].total_cmp(&b[1])));
    points.dedup();
    if points.len() < 3 {
        return points;
    }
    let cross = |o: [f32; 2], a: [f32; 2], b: [f32; 2]| {
        (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])
    };
    let mut hull: Vec<[f32; 2]> = Vec::with_capacity(points.len() * 2);
    for pass in 0..2 {
        let start = hull.len();
        let ordered: Box<dyn Iterator<Item = &[f32; 2]>> = if pass == 0 {
            Box::new(points.iter())
        } else {
            Box::new(points.iter().rev())
        };
        for point in ordered {
            while hull.len() >= start + 2
                && cross(hull[hull.len() - 2], hull[hull.len() - 1], *point) <= 0.0
            {
                hull.pop();
            }
            hull.push(*point);
        }
        hull.pop();
    }
    hull
}

/// The minimum-area enclosing rectangle, by rotating calipers over the
/// convex hull.
fn min_area_rect(points: &[[f32; 2]]) -> Quad {
    let hull = convex_hull(points);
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

pub(crate) fn distance(a: [f32; 2], b: [f32; 2]) -> f32 {
    ((a[0] - b[0]).powi(2) + (a[1] - b[1]).powi(2)).sqrt()
}

fn unit(v: [f32; 2]) -> [f32; 2] {
    let length = (v[0] * v[0] + v[1] * v[1]).sqrt().max(1e-6);
    [v[0] / length, v[1] / length]
}

/// Moves each side of a rectangle outwards by `amount`.
fn expand_rect(quad: &Quad, amount: f32) -> Quad {
    let centre = [
        quad.iter().map(|p| p[0]).sum::<f32>() / 4.0,
        quad.iter().map(|p| p[1]).sum::<f32>() / 4.0,
    ];
    let u = unit([quad[1][0] - quad[0][0], quad[1][1] - quad[0][1]]);
    let v = unit([quad[3][0] - quad[0][0], quad[3][1] - quad[0][1]]);
    quad.map(|p| {
        let (dx, dy) = (p[0] - centre[0], p[1] - centre[1]);
        let su = (dx * u[0] + dy * u[1]).signum();
        let sv = (dx * v[0] + dy * v[1]).signum();
        [
            p[0] + (su * u[0] + sv * v[0]) * amount,
            p[1] + (su * u[1] + sv * v[1]) * amount,
        ]
    })
}

/// Orders four corners as top-left, top-right, bottom-right, bottom-left.
fn order_points(quad: &Quad) -> Quad {
    let mut points = quad.to_vec();
    points.sort_by(|a, b| a[0].total_cmp(&b[0]));
    let (mut left, mut right) = (vec![points[0], points[1]], vec![points[2], points[3]]);
    left.sort_by(|a, b| a[1].total_cmp(&b[1]));
    right.sort_by(|a, b| a[1].total_cmp(&b[1]));
    [left[0], right[0], right[1], left[1]]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_are_read_in_either_order_with_padding() {
        // 2×1 pixels, a stride of 12 bytes (4 bytes of padding).
        let pixels = [1, 2, 3, 255, 4, 5, 6, 255, 9, 9, 9, 9];
        assert_eq!(
            Rgb::from_frame(&pixels, 2, 1, 12, true).data,
            vec![3, 2, 1, 6, 5, 4]
        );
        assert_eq!(
            Rgb::from_frame(&pixels, 2, 1, 12, false).data,
            vec![1, 2, 3, 4, 5, 6]
        );
    }

    #[test]
    fn resizing_keeps_a_flat_colour() {
        let picture = Rgb {
            width: 7,
            height: 5,
            data: [10u8, 120, 240].repeat(35),
        };
        for (width, height) in [(3, 2), (14, 9), (7, 5)] {
            let resized = picture.resize(width, height);
            assert_eq!((resized.width, resized.height), (width, height));
            assert!(resized.data.chunks(3).all(|pixel| pixel == [10, 120, 240]));
        }
    }

    #[test]
    fn a_tall_crop_turns_and_is_vertical() {
        let picture = Rgb {
            width: 4,
            height: 12,
            data: vec![50; 4 * 12 * 3],
        };
        let quad = [[0.0, 0.0], [4.0, 0.0], [4.0, 12.0], [0.0, 12.0]];
        let (crop, vertical) = picture.crop(&quad);
        assert!(vertical);
        assert_eq!((crop.width, crop.height), (12, 4));
    }

    #[test]
    fn a_tilted_rectangle_is_enclosed() {
        // A thin bar rotated about 20 degrees.
        let (sin, cos) = 20f32.to_radians().sin_cos();
        let mut points = Vec::new();
        for along in 0..60 {
            for across in 0..6 {
                let (u, v) = (along as f32, across as f32);
                points.push([(u * cos - v * sin).round(), (u * sin + v * cos).round()]);
            }
        }
        let quad = min_area_rect(&points);
        let (a, b) = (distance(quad[0], quad[1]), distance(quad[1], quad[2]));
        assert!(a.max(b) > 58.0 && a.max(b) < 62.0, "{a} {b}");
        assert!(a.min(b) < 8.0, "{a} {b}");
    }

    #[test]
    fn regions_come_in_reading_order_with_their_expansion() {
        // Two bars on a 64×32 map: the lower-left first in the map, read
        // after the upper-right.
        let (width, height) = (64, 32);
        let mut map = vec![0f32; width * height];
        for y in 20..26 {
            for x in 4..30 {
                map[y * width + x] = 0.9;
            }
        }
        for y in 4..10 {
            for x in 34..60 {
                map[y * width + x] = 0.9;
            }
        }
        let quads = regions(&map, width, height, 128, 64);
        assert_eq!(quads.len(), 2);
        assert!(quads[0][0][1] < quads[1][0][1]);
        // Pixel centres 25 × 5 apart, each side moved out by
        // 25·5·1.5 / (2·30) = 3.125, then doubled to the frame.
        let first = quads[0];
        assert!((distance(first[0], first[1]) - (25.0 + 6.25) * 2.0).abs() < 0.01);
        assert!((distance(first[1], first[2]) - (5.0 + 6.25) * 2.0).abs() < 0.01);
    }

    #[test]
    fn faint_regions_are_dropped() {
        let (width, height) = (32, 16);
        let mut map = vec![0f32; width * height];
        for y in 4..10 {
            for x in 4..28 {
                map[y * width + x] = 0.4;
            }
        }
        assert!(regions(&map, width, height, 32, 16).is_empty());
    }
}
