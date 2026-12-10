//! Seek-preview sprite sheets (#673), as the providers' adapters describe
//! them to the viewer, and which tile and sheets a scrub position needs
//! (#1383, ported from Android's `ScrubPreviews.kt`).

use crate::export;

/// The layout of a provider's seek-preview sprite sheets: each sheet is a
/// grid of `columns` × `rows` tiles of `tile_width` × `tile_height`, one tile
/// per `interval_ms` of the item, sheets in order.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ScrubSheetGeometry {
    pub interval_ms: i64,
    pub columns: i32,
    pub rows: i32,
    pub tile_width: i32,
    pub tile_height: i32,
    /// Tiles in all, or `None` when the sheets run to the item's end.
    pub tile_count: Option<i32>,
}

/// Whether a layout can be used: a positive interval, 1 to 64 columns and
/// rows, tiles of 1 to 2048 pixels each way, and a positive tile count when
/// one is given.
#[export]
pub fn scrub_sheet_geometry_valid(geometry: ScrubSheetGeometry) -> bool {
    geometry.interval_ms > 0
        && (1..=64).contains(&geometry.columns)
        && (1..=64).contains(&geometry.rows)
        && (1..=2048).contains(&geometry.tile_width)
        && (1..=2048).contains(&geometry.tile_height)
        && geometry.tile_count.is_none_or(|count| count > 0)
}

/// One tile's place: its sheet and its grid cell.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScrubTileCell {
    pub sheet: i32,
    pub column: i32,
    pub row: i32,
}

fn tile_index(geometry: &ScrubSheetGeometry, position_ms: i64, duration_ms: i64) -> Option<i64> {
    if duration_ms <= 0 || !scrub_sheet_geometry_valid(*geometry) {
        return None;
    }
    let index = position_ms.clamp(0, duration_ms - 1) / geometry.interval_ms;
    Some(match geometry.tile_count {
        Some(count) => index.min(i64::from(count) - 1),
        None => index,
    })
}

fn tiles_per_sheet(geometry: &ScrubSheetGeometry) -> i64 {
    i64::from(geometry.columns) * i64::from(geometry.rows)
}

/// The sheet holding the tile at a position; None without a positive
/// duration or a usable layout, or past the sheets an index can count.
fn sheet_at(geometry: &ScrubSheetGeometry, position_ms: i64, duration_ms: i64) -> Option<i32> {
    let index = tile_index(geometry, position_ms, duration_ms)?;
    i32::try_from(index / tiles_per_sheet(geometry)).ok()
}

/// The tile shown at a position: clamped to the item and to the known
/// tiles. None without a positive duration or a usable layout.
#[export]
pub fn scrub_tile_at(
    geometry: ScrubSheetGeometry,
    position_ms: i64,
    duration_ms: i64,
) -> Option<ScrubTileCell> {
    let index = tile_index(&geometry, position_ms, duration_ms)?;
    let per_sheet = tiles_per_sheet(&geometry);
    let sheet = i32::try_from(index / per_sheet).ok()?;
    let within = index % per_sheet;
    let columns = i64::from(geometry.columns);
    Some(ScrubTileCell {
        sheet,
        column: (within % columns) as i32,
        row: (within / columns) as i32,
    })
}

/// A tile's pixels in a decoded sheet.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScrubTileBounds {
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
}

/// A tile's pixels in a decoded sheet of `image_width` × `image_height`.
/// Sheets drawn at another scale than the declared tile size are scaled by
/// width. A tile past a short final sheet, or outside the image, has no
/// bounds: that position shows no preview.
#[export]
pub fn scrub_tile_bounds(
    geometry: ScrubSheetGeometry,
    column: i32,
    row: i32,
    image_width: i32,
    image_height: i32,
) -> Option<ScrubTileBounds> {
    if image_width <= 0 || image_height <= 0 || !scrub_sheet_geometry_valid(geometry) {
        return None;
    }
    let scale = f64::from(image_width) / f64::from(geometry.columns * geometry.tile_width);
    let width = (f64::from(geometry.tile_width) * scale) as i32;
    let height = (f64::from(geometry.tile_height) * scale) as i32;
    if width <= 0 || height <= 0 {
        return None;
    }
    let left = (f64::from(column.wrapping_mul(geometry.tile_width)) * scale) as i32;
    let top = (f64::from(row.wrapping_mul(geometry.tile_height)) * scale) as i32;
    // Kotlin Int arithmetic wraps.
    if left.wrapping_add(width) > image_width || top.wrapping_add(height) > image_height {
        return None;
    }
    Some(ScrubTileBounds {
        left,
        top,
        width,
        height,
    })
}

/// The sheets to fetch for a scrub target, nearest first: the target's
/// sheet, then the next and the previous within the item. Never the whole
/// item.
#[export]
pub fn scrub_sheets_to_fetch(
    geometry: ScrubSheetGeometry,
    position_ms: i64,
    duration_ms: i64,
) -> Vec<i32> {
    let Some(target) = sheet_at(&geometry, position_ms, duration_ms) else {
        return Vec::new();
    };
    let last = sheet_at(&geometry, duration_ms - 1, duration_ms).unwrap_or(target);
    [target, target.wrapping_add(1), target.wrapping_sub(1)]
        .into_iter()
        .filter(|sheet| (0..=last).contains(sheet))
        .collect()
}

/// How the viewer loads scrub previews.
#[export]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScrubPreviewLimits {
    /// Decoded sheets kept in memory, in bytes.
    pub cache_bytes: i32,
    /// The largest sheet decoded, in pixels each way.
    pub max_sheet_pixels: i32,
    /// Sheets fetched at once, so a new target can start while a sheet for
    /// an older one finishes.
    pub workers: i32,
}

const SCRUB_PREVIEW_LIMITS: ScrubPreviewLimits = ScrubPreviewLimits {
    cache_bytes: 8 * 1024 * 1024,
    max_sheet_pixels: 4096,
    workers: 2,
};

/// The viewer's scrub preview loading limits.
#[export]
pub fn scrub_preview_limits() -> ScrubPreviewLimits {
    SCRUB_PREVIEW_LIMITS
}
