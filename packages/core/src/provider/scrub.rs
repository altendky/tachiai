//! Seek-preview sprite sheets (#673), as the providers' adapters describe
//! them to the viewer.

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
