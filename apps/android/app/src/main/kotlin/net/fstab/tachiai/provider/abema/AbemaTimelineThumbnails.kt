package net.fstab.tachiai.provider.abema

import java.net.URI
import java.net.URL
import javax.net.ssl.HttpsURLConnection
import net.fstab.tachiai.core.abemaTimelineGeometry
import net.fstab.tachiai.core.abemaTimelineLimits
import net.fstab.tachiai.core.abemaTimelinePrefix
import net.fstab.tachiai.core.abemaTimelineSheetUrl
import net.fstab.tachiai.core.abemaTimelineSpriteAllowed
import net.fstab.tachiai.platform.net.boundedHttpsGet
import net.fstab.tachiai.presentation.ScrubPreviewSource
import net.fstab.tachiai.presentation.ScrubSpriteSheets
import net.fstab.tachiai.presentation.sheets

// ABEMA timeline thumbnails (#673). Slots and video programs carry a public
// `timelineThumbComponent` whose prefix names sprites `{prefix}/{600·k}.png`,
// one per 10 minutes: 1920×648 (the last one shorter), 10×6 tiles of 192×108,
// one tile per 10 s. Verified by fetching sprites on 2026-11-24; the host
// returns them without cookies or tokens (JPEG bytes despite the extension).
// The prefix check, sheet layout and sprite allowlist are the shared core's
// (#991), and so is the most of a sheet read (#1554); the host's resizer
// query asks for a 1280-wide sheet of about 80 KB.
internal typealias AbemaTimelineKind = net.fstab.tachiai.core.AbemaTimelineKind

// The bootstrap's prefix, bound to the selected slot or program, or null.
internal fun abemaTimelineThumbnailPrefix(raw: String?, kind: AbemaTimelineKind, id: String): String? =
    runCatching { abemaTimelinePrefix(raw, kind, id) }.getOrNull()

internal fun abemaTimelineSheets(prefix: String): ScrubSpriteSheets =
    abemaTimelineGeometry().sheets { index -> abemaTimelineSheetUrl(prefix, index) }

internal fun allowedAbemaTimelineSprite(prefix: String, url: String): Boolean =
    runCatching { abemaTimelineSpriteAllowed(prefix, url) }.getOrDefault(false)

// Sprites go through the feed's own route, like its other provider traffic.
internal fun abemaScrubPreviewSource(prefix: String, open: (URL) -> HttpsURLConnection): ScrubPreviewSource {
    val sheets = abemaTimelineSheets(prefix)
    return ScrubPreviewSource("abema:$prefix", resolve = { sheets }) { url ->
        require(allowedAbemaTimelineSprite(prefix, url))
        boundedHttpsGet(open, URI(url), abemaTimelineLimits().sheetBytes, "image/*")
    }
}
