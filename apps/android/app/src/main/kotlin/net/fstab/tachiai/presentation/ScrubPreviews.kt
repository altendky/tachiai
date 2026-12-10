package net.fstab.tachiai.presentation

import net.fstab.tachiai.core.ScrubSheetGeometry
import net.fstab.tachiai.core.scrubSheetGeometryValid
import net.fstab.tachiai.core.scrubSheetsToFetch as coreScrubSheetsToFetch
import net.fstab.tachiai.core.scrubTileAt
import net.fstab.tachiai.core.scrubTileBounds as coreScrubTileBounds

// Scrub previews (#673): a provider's timeline images are sprite sheets, each a
// grid of equal tiles, one tile per interval, filled row by row. The provider
// adapter supplies the layout and each sheet's address; the viewer shows the
// target tile while scrubbing. The shared core places a position on its sheet
// and cell, and picks the sheets to fetch (#1383). Never a data class: no
// generated toString.
internal class ScrubSpriteSheets(
    val intervalMs: Long,
    val columns: Int,
    val rows: Int,
    val tileWidth: Int,
    val tileHeight: Int,
    // Tiles in all, or null when the sheets run to the item's end.
    val tileCount: Int?,
    private val sheet: (Int) -> String?,
) {
    val geometry = ScrubSheetGeometry(intervalMs, columns, rows, tileWidth, tileHeight, tileCount)

    init { require(scrubSheetGeometryValid(geometry)) }

    fun sheetUrl(index: Int): String? = if (index < 0) null else runCatching { sheet(index) }.getOrNull()

    fun tileAt(positionMs: Long, durationMs: Long): ScrubTile? {
        val cell = scrubTileAt(geometry, positionMs, durationMs) ?: return null
        val url = sheetUrl(cell.sheet) ?: return null
        return ScrubTile(url, cell.sheet, cell.column, cell.row)
    }
}

// The shared core's sheet layout (#991) with the adapter's sheet addresses.
internal fun ScrubSheetGeometry.sheets(sheet: (Int) -> String?) =
    ScrubSpriteSheets(intervalMs, columns, rows, tileWidth, tileHeight, tileCount, sheet)

// One tile: its sheet and grid cell. Pixel bounds follow the decoded sheet.
internal class ScrubTile(val sheetUrl: String, val sheet: Int, val column: Int, val row: Int) {
    override fun toString() = "ScrubTile(sheet=$sheet, column=$column, row=$row)"
}

internal data class ScrubTileBounds(val left: Int, val top: Int, val width: Int, val height: Int)

// A tile's pixels in a decoded sheet. Sheets drawn at another scale than the
// declared tile size are scaled by width. A tile past a short final sheet, or
// outside the image, has no bounds: that position shows no preview.
internal fun scrubTileBounds(sheets: ScrubSpriteSheets, tile: ScrubTile, imageWidth: Int, imageHeight: Int): ScrubTileBounds? =
    coreScrubTileBounds(sheets.geometry, tile.column, tile.row, imageWidth, imageHeight)
        ?.let { ScrubTileBounds(it.left, it.top, it.width, it.height) }

// Sheets to fetch for a scrub target, nearest first: the target's sheet, then
// its neighbours within the item. Never the whole item.
internal fun scrubSheetsToFetch(sheets: ScrubSpriteSheets, positionMs: Long, durationMs: Long): List<Int> =
    coreScrubSheetsToFetch(sheets.geometry, positionMs, durationMs)
